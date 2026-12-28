# /// script
# requires-python = ">=3.11"
# dependencies = ["pyyaml==6.0.3"]
# ///
"""Exercise the release jobs with disposable Git remotes and local service doubles."""

import hashlib
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import yaml


ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS = ROOT / ".github/workflows"
JOBS = yaml.safe_load((WORKFLOWS / "release.yml").read_text())["jobs"]
BASH = shutil.which("bash")
GIT = shutil.which("git")


class WorkflowTest(unittest.TestCase):
    """Check the release gate and its required client payload."""

    def test_publish_requires_approval_and_every_job(self):
        """Publication must depend on each successful job and the release environment."""
        publish = JOBS["publish"]
        assert publish["environment"] == "release"
        assert set(publish["needs"]) == {"plan", "validate", "server-image", "caddy-image", "frps-image", "client"}
        assert publish.get("if", "success()") == "success()"

    def test_collection_requires_both_architectures_and_checksums(self):
        """Even a consistent checksum file cannot excuse a missing package."""
        steps = yaml.safe_load((WORKFLOWS / "release_client.yml").read_text())["jobs"]["release"]["steps"]
        collect = next(step["run"] for step in steps if step.get("name") == "Collect release artifacts")
        packages = ["nixstasis-0.6.0-1.aarch64.rpm", "nixstasis-0.6.0-1.x86_64.rpm"]
        for arch in ("amd64", "arm64"):
            packages.extend(
                [
                    f"nixstasis_0.6.0_{arch}.deb",
                    f"nixstasis_0.6.0_linux_{arch}.tar.gz",
                    f"makeself/installer/{arch}/nixstasis-0.6.0-linux-{arch}.run",
                ]
            )
        manifest = "nixstasis_0.6.0_checksums.txt"
        for fault in [None, manifest, *packages, "bad-digest", "missing-digest"]:
            with self.subTest(fault=fault), tempfile.TemporaryDirectory() as tmp:
                dist = Path(tmp) / "dist"
                checksums = []
                for package in packages:
                    if package == fault:
                        continue
                    path = dist / package
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.touch()
                    checksums.append(f"{hashlib.sha256(b'').hexdigest()}  {path.name}\n")
                if fault == "bad-digest":
                    (dist / packages[0]).write_text("corrupt")
                if fault == "missing-digest":
                    checksums.pop()
                if fault != manifest:
                    (dist / manifest).write_text("".join(checksums))
                result = subprocess.run(
                    [BASH, "-e", "-c", collect],
                    cwd=tmp,
                    capture_output=True,
                    text=True,
                    env={"PATH": os.environ["PATH"], "RELEASE_VERSION": "0.6.0"},
                )
                if fault:
                    assert result.returncode != 0, f"Collector accepted {fault}"
                    continue
                assert result.returncode == 0, result.stderr
                staged = {p.name for p in (dist / "release").iterdir()}
                assert staged == {Path(p).name for p in [manifest, *packages]}


class ReleaseTest(unittest.TestCase):
    """Replay the workflow's shell steps with fresh checkouts for every job."""

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.env = dict(
            HOME=str(self.root),
            PATH=f"{self.root}{os.pathsep}{os.environ['PATH']}",
            GIT_ALLOW_PROTOCOL="file",
            GIT_AUTHOR_NAME="Test",
            GIT_AUTHOR_EMAIL="test@example.org",
            GIT_COMMITTER_NAME="Test",
            GIT_COMMITTER_EMAIL="test@example.org",
            GITHUB_REPOSITORY_OWNER="Owner",
            GITHUB_STEP_SUMMARY=os.devnull,
            SERVICE=str(self.root),
        )
        self.executable("mise", 'shift 2; exec "$@"')
        self.executable(
            "gh",
            """
if [ "$1" = api ]; then
  [ ! -e "$SERVICE/offline" ] || exit 1
  tag=${!#}
  state="$SERVICE/${tag#tag=}"
  release=null
  if [ -f "$state" ]; then release=$(cat "$state"); fi
  printf '{"data":{"repository":{"release":%s}}}\\n' "$release"
else
  echo "$*" >> "$SERVICE/calls"
  [ "$1 $2" = "release create" ] && [ ! -e "$SERVICE/$3" ]
  echo '{"isDraft":false}' > "$SERVICE/$3"
fi""",
        )
        self.executable(
            "docker",
            """
echo "$*" >> "$SERVICE/calls"
if [[ $* == *nixstasis-caddy* && -f "$SERVICE/fail-caddy" ]]; then exit 1; fi""",
        )
        self.calls = self.root / "calls"
        self.calls.touch()
        self.remote = self.root / "origin"
        self.git("init", "--bare", "-q", str(self.remote))
        self.git("init", "-q", "-b", "dev")
        self.git("remote", "add", "origin", str(self.remote))
        shutil.copy(ROOT / "cog.toml", self.root)
        (self.root / ".config").mkdir()
        shutil.copy(ROOT / ".config/cog-changelog.tera", self.root / ".config")
        (self.root / "scripts").mkdir()
        shutil.copy(ROOT / "scripts/release_refs.py", self.root / "scripts")
        self.git("add", "cog.toml", ".config", "scripts")
        self.commit("feat(repo): initial release")
        self.git("tag", "-a", "v0.5.2", "-m", "initial")
        self.git("push", "-q", "origin", "HEAD:main", "v0.5.2")
        (self.root / "v0.5.2").write_text('{"isDraft":false}')

    def executable(self, name, body):
        """Install a local command in the test PATH."""
        path = self.root / name
        path.write_text("#!/usr/bin/env bash\nset -eu\n" + body + "\n")
        path.chmod(0o700)

    def git(self, *args):
        """Run Git in the disposable repository."""
        return subprocess.check_output([GIT, *args], cwd=self.root, env=self.env, text=True).strip()

    def commit(self, message):
        """Advance the simulated dev branch."""
        self.git("commit", "-q", "--allow-empty", "-m", message)
        self.git("push", "-q", "origin", "dev")

    def job(self, name, env, *, error=None):
        """Run the job's shell steps in a fresh checkout.

        Args:
            name: Either plan or publish.
            env: Run inputs, updated in place with the plan outputs and notes.
            error: Expected failure message, or None for a successful job.
        """
        work = Path(tempfile.mkdtemp(dir=self.root))
        self.git("clone", "-q", "-b", "dev", str(self.remote), str(work))
        self.git("-C", str(work), "checkout", "-q", env["SHA"])
        if name == "publish":
            (work / "release-client").mkdir()
            (work / "release-client/client.deb").touch()
            (work / "release-notes.md").write_text(env["NOTES"])
        output = self.root / f"outputs-{work.name}"
        for step in JOBS[name]["steps"]:
            if "run" not in step or step["name"] == "Install cocogitto":
                continue
            result = subprocess.run(
                [BASH, "-e", "-c", step["run"]],
                cwd=work,
                capture_output=True,
                text=True,
                env={**self.env, **env, "GITHUB_OUTPUT": str(output)},
                timeout=20,
            )
            if result.returncode:
                message = f"{step['name']}: {result.stderr}"
                assert error is not None, message
                assert error in message, message
                return
        assert error is None, f"{name} unexpectedly succeeded"
        if name == "plan":
            for line in output.read_text().splitlines():
                key, value = line.split("=", 1)
                env[key.upper()] = value
            env["NOTES"] = (work / "release-notes.md").read_text()

    def plan(self, run_id, *, error=None):
        """Save one plan and its build outputs for later retries."""
        env = dict(
            GITHUB_RUN_ID=str(run_id),
            SHA=self.git("rev-parse", "HEAD"),
            SERVER=f"sha256:{run_id}",
            CADDY="sha256:caddy",
            FRPS="sha256:frps",
        )
        self.job("plan", env, error=error)
        return env

    def test_publish_promotes_each_build_digest(self):
        """Each image must receive all three release tags from its own build."""
        self.commit("fix(repo): first patch")
        plan = self.plan(1)
        self.job("publish", plan)

        promotions = {}
        for call in self.calls.read_text().splitlines():
            if call.startswith("buildx "):
                options, source = call.rsplit(" ", 1)
                command, *tags = options.split(" --tag ")
                assert command == "buildx imagetools create", call
                assert source not in promotions, call
                promotions[source] = set(tags)

        # The local runner supplies digests directly, so also check which build feeds each variable.
        bindings = next(step["env"] for step in JOBS["publish"]["steps"] if step["name"] == "Tag the images")
        images = ("server", "caddy", "frps")
        assert len(promotions) == len(images), promotions
        for name in images:
            key = name.upper()
            assert bindings[key] == "${{ needs." + name + "-image.outputs.digest }}", key
            image = f"ghcr.io/owner/nixstasis-{name}"
            source = f"{image}@{plan[key]}"
            expected = {f"{image}:{tag}" for tag in ("0.5.3", "0.5", "latest")}
            actual = promotions.get(source)
            assert actual == expected, f"Unexpected tags for {source}: {actual}"

    def test_same_commit_cannot_replace_a_published_release(self):
        """Rebuilding the same commit can yield different image digests."""
        self.commit("fix(repo): first patch")
        older, newer = self.plan(1), self.plan(2)
        self.job("publish", newer)
        calls = self.calls.read_text()
        assert "release create v0.5.3" in calls
        for plan in older, newer:
            self.job("publish", plan, error="already has a published release")
            assert self.calls.read_text() == calls

    def test_partial_release_requires_its_own_retry(self):
        """A failed promotion blocks new plans until the originating run finishes."""
        self.commit("fix(repo): first patch")
        owner, other = self.plan(1), self.plan(2)
        failure = self.root / "fail-caddy"
        failure.touch()
        self.job("publish", owner, error="Tag the images")
        failure.unlink()
        calls = self.calls.read_text()
        assert "nixstasis-caddy" in calls
        self.job("publish", other, error="Only the original run")
        assert self.calls.read_text() == calls
        self.commit("fix(repo): second patch")
        self.plan(3, error="Check Release run 1")
        self.job("publish", owner)
        assert self.plan(4)["VERSION"] == "0.5.4"

    def test_intervening_patch_invalidates_feature_notes(self):
        """A version can still be free even though its planned notes are stale."""
        self.commit("fix(repo): first patch")
        patch = self.plan(1)
        self.commit("feat(repo): new capability")
        feature = self.plan(2)
        assert "First patch" in feature["NOTES"]
        self.job("publish", patch)
        calls = self.calls.read_text()
        self.job("publish", feature, error="Release history changed")
        assert self.calls.read_text() == calls
        assert "First patch" not in self.plan(3)["NOTES"]

    def test_lookup_failure_or_draft_blocks_publication(self):
        """Fail before writing either Git ref or promoting an image."""
        self.commit("fix(repo): first patch")
        plan = self.plan(1)
        before = self.git("ls-remote", "origin")
        for name, error in (
            ("offline", "Release check failed"),
            ("v0.5.3", "already has a draft release"),
            ("v0.5.2", "Reconcile the tag with a maintainer"),
        ):
            marker = self.root / name
            marker.write_text('{"isDraft":true}')
            if name != "v0.5.3":  # A draft for the proposed version is checked at publication.
                self.plan(2, error=error)
            self.job("publish", plan, error=error)
            assert self.git("ls-remote", "origin") == before
            assert not self.calls.read_text()
            marker.unlink()

    def test_unreachable_remote_is_not_an_empty_main(self):
        """Only a successful lookup can establish that main does not exist."""
        self.git("remote", "set-url", "origin", str(self.root / "missing"))
        result = subprocess.run(
            [sys.executable, "scripts/release_refs.py", "plan"], cwd=self.root, env=self.env, capture_output=True
        )
        assert result.returncode != 0
        assert not result.stdout


if __name__ == "__main__":
    unittest.main()
