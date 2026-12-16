import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";

const hostname = "ssh-30e7c841-045f-4596-a8f4-01d2aeb30e21.example.test";
const hostKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEB";

// Use the real OpenSSH key generator, but never contact a network or an agent.
async function runHelper(t, connection) {
	const dir = mkdtempSync(join(tmpdir(), "mini-helper-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "cloudflared"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
	writeFileSync(
		join(dir, "ssh"),
		`#!/bin/sh
set -eu
test "$3" = -i
test -s "$4"
printf '%s\\n' "$@"
cat "$(dirname "$4")/known_hosts"
`,
		{ mode: 0o700 },
	);
	const child = spawn("./bin/nixstasis-mini-ssh", ["example.test"], {
		env: { PATH: dir + ":/usr/bin:/bin" },
		signal: AbortSignal.timeout(10000),
	});
	const end = once(child, "close");
	const lines = createInterface({ input: child.stdout });
	const output = [];
	lines.on("line", (line) => {
		if (output.length === 0) {
			const fingerprint = createHash("sha256")
				.update(Buffer.from(line.split(" ")[1], "base64"))
				.digest("base64")
				.replace(/=+$/, "");
			child.stdin.end(connection("SHA256:" + fingerprint) + "\n");
		}
		output.push(line);
	});
	const [code] = await end;
	assert.match(output.shift(), /^ssh-ed25519 [a-zA-Z0-9+/]{68}$/);
	return { code, output };
}

void test("technician helper pins the host, uses the isolated identity, and cleans up", async (t) => {
	const { code, output } = await runHelper(t, (fp) => [hostname, hostKey, fp].join(" "));
	assert.equal(code, 0);
	assert.equal(output.at(-1), hostname + " " + hostKey);
	assert.equal(output.at(-2), "nixstasis-support@" + hostname);
	for (const arg of [
		"StrictHostKeyChecking=yes",
		"IdentityAgent=none",
		"IdentitiesOnly=yes",
		"ProxyCommand=cloudflared access ssh --hostname %h",
	]) {
		assert.ok(output.includes(arg));
	}
	assert.equal(existsSync(output[3]), false);
});

for (const [reason, line] of [
	["another helper", () => [hostname, hostKey, "SHA256:other"].join(" ")],
	["another zone", (fp) => [hostname + ".other", hostKey, fp].join(" ")],
	["another protocol", (fp) => [hostname.replace("ssh-", "web-"), hostKey, fp].join(" ")],
	["extra input", (fp) => [hostname, hostKey, fp, "extra"].join(" ")],
	["invalid host key", (fp) => [hostname, "ssh-ed25519 truncated", fp].join(" ")],
]) {
	void test("technician helper rejects " + reason + " before running SSH", async (t) => {
		const { code, output } = await runHelper(t, line);
		assert.equal(code, 1);
		assert.deepEqual(output, []);
	});
}
