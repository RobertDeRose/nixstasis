/** @fileoverview Exercise the installed OpenSSH proxy without a network or a real user profile. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const alias = "477714ad-9443-4333-b33d-44774ae0dc28.lite-ssh.invalid";
const cf = String.raw`#!/usr/bin/env python3
from pathlib import Path
import base64,hashlib,json,os,sys
root=Path.home()
def fp(key):
    return "SHA256:"+base64.b64encode(hashlib.sha256(base64.b64decode(key.split()[1])).digest()).decode().rstrip("=")
lease="7e3e4a4b-f8c0-4b17-a4e5-bc37a1a16aa8"
device="602cc68a-5ef0-439a-8476-e4cdf3c10daa"
host="ssh-"+lease+".example.test"
if sys.argv[1:3]==["access","login"]:
    assert sys.argv[-1]=="https://"+host+"/"
    print("do-not-expose-test-signin")
elif sys.argv[1:3]==["access","ssh"]:
    assert sys.argv[3:]==["--hostname",host]
    assert not (root/".ssh/config").exists()
    print("MOCK STREAM")
elif sys.argv[1:3]==["access","curl"]:
    path=sys.argv[3]
    assert path.startswith("https://find.example.test/api/operator/devices")
    if path.endswith("/connect"):
        body=json.load(sys.stdin)
        assert list(body)==["publicKey"] and body["publicKey"].startswith("ssh-ed25519 ")
        (root/"submitted").write_text(body["publicKey"])
        data=dict(device=device,lease=lease)
    elif path.endswith("/close"):
        assert path.endswith("/"+device+"/close") and json.load(sys.stdin)==dict(lease=lease)
        (root/"closed").touch()
        data={"ok":True}
    else:
        key=" ".join((root/"host.pub").read_text().split()[:2])
        pub=(root/"submitted").read_text()
        mode=os.environ.get("FIXTURE_MODE")
        if mode=="zone":host="ssh-"+lease+".unexpected.test"
        s=dict(id=lease,kind="ssh",native=True,state="ready",expires=3900000,sshConnection=host+" "+key+" "+(fp(pub) if mode!="identity" else "bad"))
        pin=dict(pinned=True,changed=False,fingerprint=fp(key) if mode!="pin" else "bad")
        data=dict(ssh=True,now=2,devices=[dict(id=device,session=s,online=True,pending=False,ssh=pin)])
    print(json.dumps(dict(data=data)))
else:
    sys.exit(1)`;

/** @param {import("node:test").TestContext} t Disposable technician home. */
function fixture(t) {
	const home = mkdtempSync(join(tmpdir(), "lite-native-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const directory = join(home, ".ssh/nixstasis-lite");
	const tool = "./bin/nixstasis-lite-native";
	const run = (cmd, args, mode = "") =>
		spawnSync(cmd, args, {
			encoding: "utf8",
			timeout: 15000,
			env: { HOME: home, PATH: home + ":/usr/bin:/bin", FIXTURE_MODE: mode },
		});
	writeFileSync(join(home, "cloudflared"), cf, { mode: 0o700 });
	assert.equal(
		run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "", "-f", join(home, "host")]).status,
		0,
	);
	assert.notEqual(run(tool, ["--install", "other.example/arg", "example.test"]).status, 0);
	const longest = ("a".repeat(63) + ".").repeat(3) + "b".repeat(20);
	assert.equal(run(tool, ["--install", "find.example.test", longest]).status, 0);
	assert.notEqual(run(tool, ["--install", "find.example.test", longest + "b"]).status, 0);
	const setup = run(tool, ["--install", "find.example.test", "example.test"]);
	assert.equal(setup.status, 0, setup.stderr);
	const launch = (mode = "", host = alias) =>
		run("python3", ["-I", join(directory, "proxy"), host], mode);
	return { home, directory, launch, run };
}

void test("opens a one-use alias, pins the host and cleans up its own session and identity", (t) => {
	const { home, directory, launch, run } = fixture(t);
	const config = join(directory, "openssh.conf");
	const profile = run("ssh", ["-G", "-F", config, "ssh://nixstasis-support@" + alias]);
	assert.equal(profile.status, 0, profile.stderr);
	assert.match(profile.stdout, /identityagent none/);
	assert.match(profile.stdout, /stricthostkeychecking (yes|true)/);
	assert.match(profile.stdout, /proxycommand .*nixstasis-lite\/proxy/);
	assert.doesNotMatch(
		run("ssh", ["-G", "-F", config, "other.example.test"]).stdout,
		/nixstasis-lite/,
	);
	assert.equal(existsSync(join(home, ".ssh/config")), false);
	const first = launch();
	assert.equal(first.status, 0, first.stderr);
	assert.equal(first.stdout.trim(), "MOCK STREAM");
	assert.doesNotMatch(first.stderr, /do-not-expose-test-signin|PRIVATE KEY/);
	assert.equal(existsSync(join(directory, alias)), false);
	assert.ok(existsSync(join(home, "closed")));
	const getKey = () => readFileSync(join(home, "submitted"), "utf8");
	const key = getKey();
	assert.match(key, /^ssh-ed25519 /);
	assert.equal(launch().status, 0);
	assert.notEqual(key, getKey());
});

void test("refuses unknown hosts before network use", (t) => {
	const { launch, home } = fixture(t);
	for (const host of [alias + ".example.test", "../" + alias, "unknown.lite-ssh.invalid"])
		assert.notEqual(launch("", host).status, 0);
	assert.ok(!existsSync(join(home, "submitted")));
});

for (const mode of ["zone", "identity", "pin"]) {
	void test("aborts a mismatched " + mode + " and closes the allocated lease", (t) => {
		const { launch, home, directory } = fixture(t);
		const result = launch(mode);
		assert.equal(result.status, 1);
		assert.equal(result.stdout, "");
		assert.match(result.stderr, /Unexpected SSH/);
		assert.ok(existsSync(join(home, "closed")));
		assert.equal(existsSync(join(directory, alias)), false);
	});
}
