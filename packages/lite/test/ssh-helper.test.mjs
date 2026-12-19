import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
	appendFileSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";

const hostname = "ssh-30e7c841-045f-4596-a8f4-01d2aeb30e21.example.test";
const hostKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEB";

// Use the real OpenSSH key generator, but never contact a network or an agent.
async function runHelper(
	t,
	connection,
	{ zone = "example.test", sshStatus = 0, loginStatus = 0, links = false } = {},
) {
	const dir = mkdtempSync(join(tmpdir(), "lite-helper-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const temp = mkdtempSync(join(dir, 'temp " %h ${HOME} '));
	writeFileSync(join(temp, "keep"), "");
	writeFileSync(
		join(dir, "cloudflared"),
		`#!/bin/sh
set -eu
test -f ./known_hosts
printf '%s\\n' "$@" > ./login
echo 'login invoked' >&2
echo 'sensitive-login-output'
exit ${loginStatus}
`,
		{ mode: 0o700 },
	);
	writeFileSync(
		join(dir, "ssh"),
		`#!/bin/sh
set -eu
test "$3" = -i
test "$4" = ./key
test -s "$4"
test -f ../keep
test -f ./login
cat ./login
mkdir leftover
printf '%s\\n' "$@"
cat ./known_hosts
exit ${sshStatus}
`,
		{ mode: 0o700 },
	);
	const child = spawn(
		"./bin/nixstasis-lite-ssh",
		zone === null ? [] : links ? ["--links", zone] : [zone],
		{
			env: { HOME: dir, TMPDIR: temp, PATH: dir + ":/usr/bin:/bin" },
			signal: AbortSignal.timeout(10000),
		},
	);
	const end = once(child, "close");
	let error = "";
	child.stderr.setEncoding("utf8").on("data", (chunk) => {
		error += chunk;
		if (links && chunk.includes("Press Enter when done")) {
			const lease = hostname.split(".")[0].slice(4);
			const root = join(dir, ".ssh", "nixstasis-lite", lease);
			const config = join(root, "config");
			assert.equal(
				readFileSync(join(root, "known_hosts"), "utf8").trim(),
				hostname + " " + hostKey,
			);
			appendFileSync(config, "  ForwardAgent yes\n  ForwardX11 yes\n");
			const result = execFileSync(
				"ssh",
				["-G", "-F", config, "ssh://nixstasis-support@" + hostname],
				{ encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
			);
			assert.match(result, /stricthostkeychecking (yes|true)/);
			assert.match(result, /identityagent none/);
			assert.match(result, /forwardagent (no|false)/);
			assert.match(result, /forwardx11 (no|false)/);
			assert.ok(result.includes("identityfile ~/.ssh/nixstasis-lite/" + lease + "/key"));
			assert.match(result, /proxycommand cloudflared access ssh --hostname %h/);
			child.stdin.end("\n");
		}
	});
	if (!connection) child.stdin.end();
	const lines = createInterface({ input: child.stdout });
	const output = [];
	lines.on("line", (line) => {
		if (connection && output.length === 0) {
			const fingerprint = createHash("sha256")
				.update(Buffer.from(line.split(" ")[1], "base64"))
				.digest("base64")
				.replace(/=+$/, "");
			const lineToSend = connection("SHA256:" + fingerprint);
			if (links) child.stdin.write(lineToSend + "\n");
			else child.stdin.end(lineToSend === null ? "" : lineToSend + "\n");
		}
		output.push(line);
	});
	const [code] = await end;
	assert.deepEqual(readdirSync(temp), ["keep"]);
	if (links) assert.deepEqual(readdirSync(join(dir, ".ssh", "nixstasis-lite")), []);
	if (connection) assert.match(output.shift(), /^ssh-ed25519 [a-zA-Z0-9+/]{68}$/);
	assert.doesNotMatch(output.join("\n") + error, /sensitive-login-output/);
	return { code, output, error };
}

void test("technician helper pins the host, uses the isolated identity, and cleans up", async (t) => {
	const { code, output } = await runHelper(t, (fp) => [hostname, hostKey, fp].join(" "));
	assert.equal(code, 0);
	assert.deepEqual(output.slice(0, 4), ["access", "login", "--quiet", "https://" + hostname + "/"]);
	assert.equal(output.at(-1), hostname + " " + hostKey);
	assert.equal(output.at(-2), "nixstasis-support@" + hostname);
	for (const arg of [
		"UserKnownHostsFile=./known_hosts",
		"GlobalKnownHostsFile=/dev/null",
		"StrictHostKeyChecking=yes",
		"IdentityAgent=none",
		"IdentitiesOnly=yes",
		"ProxyCommand=cloudflared access ssh --hostname %h",
	]) {
		assert.ok(output.includes(arg));
	}
});

void test("a failed Access login cleans up without starting SSH", async (t) => {
	const { code, output, error } = await runHelper(t, (fp) => [hostname, hostKey, fp].join(" "), {
		loginStatus: 1,
	});
	assert.equal(code, 1);
	assert.deepEqual(output, []);
	assert.match(error, /login invoked/);
	assert.match(error, /sign-in failed/);
});

for (const [reason, line] of [
	["another helper", () => [hostname, hostKey, "SHA256:other"].join(" ")],
	["another zone", (fp) => [hostname + ".other", hostKey, fp].join(" ")],
	["another protocol", (fp) => [hostname.replace("ssh-", "web-"), hostKey, fp].join(" ")],
	["extra input", (fp) => [hostname, hostKey, fp, "extra"].join(" ")],
	["invalid host key", (fp) => [hostname, "ssh-ed25519 truncated", fp].join(" ")],
]) {
	void test("technician helper rejects " + reason + " before running SSH", async (t) => {
		const { code, output, error } = await runHelper(t, line);
		assert.doesNotMatch(error, /login invoked/);
		assert.equal(code, 1);
		assert.deepEqual(output, []);
	});
}

const maxZone = "a".repeat(63) + "." + "b.".repeat(70) + "a-b.test";
void test("technician helper accepts a 253-byte hostname and preserves SSH failure", async (t) => {
	const host = hostname.replace("example.test", maxZone);
	assert.equal(host.length, 253);
	const { code, output } = await runHelper(t, (fp) => [host, hostKey, fp].join(" "), {
		zone: maxZone,
		sshStatus: 42,
	});
	assert.equal(code, 42);
	assert.equal(output.at(-1), host + " " + hostKey);
});

for (const zone of [
	"test",
	"example.t",
	"example.123",
	"example.te-st",
	"example.test ",
	"example..test",
	".example.test",
	"example.test.",
	"-example.test",
	"example-.test",
	"example.-test",
	"example.test-",
	"example.test\nother.test",
	"a".repeat(64) + ".test",
	maxZone + "a",
]) {
	void test("rejects invalid zone before key generation " + JSON.stringify(zone), async (t) => {
		const { code, output, error } = await runHelper(t, null, { zone });
		assert.equal(code, 1);
		assert.deepEqual(output, []);
		assert.match(error, /Invalid tunnel zone/);
	});
}

void test("EOF at either prompt cancels without starting SSH", async (t) => {
	for (const [zone, connection] of [
		[null, null],
		["example.test", () => null],
	]) {
		const { code, output, error } = await runHelper(t, connection, { zone });
		assert.equal(code, 1);
		assert.deepEqual(output, []);
		assert.match(error, /Connection cancelled/);
	}
});

void test("profile links use the throwaway identity, pin and Cloudflare proxy until the helper exits", async (t) => {
	const { code, output, error } = await runHelper(t, (fp) => [hostname, hostKey, fp].join(" "), {
		links: true,
	});
	assert.equal(code, 0);
	assert.deepEqual(output, []);
	assert.match(error, /Ready. Use Open in Terminal/);
});
