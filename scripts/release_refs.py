"""Plan and publish validated dev prereleases and approved stable releases."""

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path


GIT = shutil.which("git")
GH = shutil.which("gh")
COG = shutil.which("cog")

STABLE_TAG_RE = re.compile(r"^v\d+\.\d+\.\d+$")


def git(*args: str, cwd: str | Path | None = None) -> str:
    """Return Git output, propagating command failures."""
    return subprocess.check_output([GIT, *args], cwd=cwd, text=True).strip()


def release_state(tag: str) -> str:
    """Look up one exact tag, including drafts visible to the caller.

    Args:
        tag: Full version tag, including the leading v.

    Returns:
        The release state, one of absent, draft or published.

    Raises:
        subprocess.CalledProcessError: GitHub could not complete the lookup.
    """
    query = """
        query($owner: String!, $repo: String!, $tag: String!) {
          repository(owner: $owner, name: $repo) {
            release(tagName: $tag) { isDraft }
          }
        }
    """
    repository = ["-F", "owner={owner}", "-F", "repo={repo}"]
    result = subprocess.check_output([GH, "api", "graphql", *repository, "-f", f"query={query}", "-f", f"tag={tag}"])
    release = json.loads(result)["data"]["repository"]["release"]
    if release is None:
        return "absent"
    return "draft" if release["isDraft"] else "published"


def release_run(tag: str) -> str:
    """Return the workflow run ID recorded on the tag, or an empty string."""
    return git("for-each-ref", "--format=%(trailers:key=Release-Run,valueonly)", f"refs/tags/{tag}")


def require_published(tag: str) -> None:
    """Keep an incomplete tag from becoming the next changelog boundary."""
    if tag and release_state(tag) != "published":
        owner = release_run(tag)
        action = f"Check Release run {owner}" if owner else "Reconcile the tag with a maintainer"
        sys.exit(f"Incomplete release {tag}. {action} before planning another version.")


def latest_stable_tag(merged_ref: str | None = None) -> str:
    """Return the highest stable vX.Y.Z tag, optionally restricted to ancestors of merged_ref."""
    args = ["tag", "--sort=-version:refname", "--list", "v[0-9]*.[0-9]*.[0-9]*"]
    if merged_ref is not None:
        args.extend(["--merged", merged_ref])
    for tag in git(*args).splitlines():
        if STABLE_TAG_RE.match(tag):
            return tag
    return ""


def latest_dev_tag(base_tag: str) -> str:
    """Return the vX.Y.Z-dev.N tag with the highest numeric N for base_tag, or empty string."""
    pattern = re.compile(rf"^{re.escape(base_tag)}-dev\.(\d+)$")
    best_num = -1
    best_tag = ""
    for tag in git("tag", "--list", f"{base_tag}-dev.[0-9]*").splitlines():
        match = pattern.match(tag)
        if match:
            num = int(match.group(1))
            if num > best_num:
                best_num = num
                best_tag = tag
    return best_tag


def next_dev_tag(base_tag: str, current_dev: str) -> str:
    """Return the next sequential vX.Y.Z-dev.N tag after current_dev."""
    if not current_dev:
        return f"{base_tag}-dev.1"
    return f"{base_tag}-dev.{int(current_dev.rsplit('-dev.', 1)[1]) + 1}"


def tag_exists(tag: str, cwd: str | Path | None = None) -> bool:
    """Return True when refs/tags/<tag> exists in the repository."""
    return (
        subprocess.run(
            [GIT, "show-ref", "--verify", "--quiet", f"refs/tags/{tag}"],
            cwd=cwd,
            check=False,
        ).returncode
        == 0
    )


def strip_first_line(text: str) -> str:
    """Remove the Cocogitto section header line from rendered release notes."""
    lines = text.splitlines(keepends=True)
    return "".join(lines[1:])


def compute_version_and_notes(event_name: str, sha: str, last_stable: str, dev_tag: str | None) -> tuple[str, str]:
    """Compute the release tag and clean Markdown notes without dev prerelease noise."""
    if not COG:
        sys.exit("Release planning requires cog on PATH.")
    with tempfile.TemporaryDirectory() as tmp:
        scratch = Path(tmp) / "repo"
        git("clone", "--quiet", "--shared", "--no-checkout", ".", str(scratch))
        git("checkout", "--quiet", "--detach", sha, cwd=scratch)
        dev_tags = [t for t in git("tag", "--list", "v*-dev.*", cwd=scratch).splitlines() if t]
        if dev_tags:
            git("tag", "-d", *dev_tags, cwd=scratch)

        if event_name == "push":
            assert dev_tag is not None
            tag = dev_tag
            changelog_args = [COG, "changelog"]
            if last_stable and tag_exists(last_stable, cwd=scratch):
                changelog_args.append(f"{last_stable}..HEAD")
            notes = strip_first_line(subprocess.check_output(changelog_args, cwd=scratch, text=True))
            if not notes.strip():
                notes = f"Build from `{sha[:12]}`.\n"
        else:
            tag = subprocess.check_output([COG, "bump", "--auto", "--dry-run"], cwd=scratch, text=True).strip()
            if not STABLE_TAG_RE.match(tag):
                sys.exit(f"No stable version computed: {tag}")
            git("tag", tag, sha, cwd=scratch)
            notes = strip_first_line(subprocess.check_output([COG, "changelog", "--at", tag], cwd=scratch, text=True))
            if not notes.strip():
                notes = f"Release {tag} from `{sha[:12]}`.\n"
        return tag, notes


def write_summary(heading: str, notes: str) -> None:
    """Append the planned version and release notes to the Actions step summary."""
    summary_path = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary_path:
        with open(summary_path, "a", encoding="utf-8") as handle:
            handle.write(f"## {heading}\n\n{notes}")


def plan(sha: str, event_name: str) -> None:
    """Validate release baseline, compute version and notes, and emit plan outputs."""
    if event_name == "push":
        last_stable = latest_stable_tag(sha) or "v0.0.0"
        current_dev = latest_dev_tag(last_stable)
        require_published(current_dev)
        baseline = f"{last_stable}:{current_dev}"
        planned_dev = next_dev_tag(last_stable, current_dev)
        tag, notes = compute_version_and_notes(event_name, sha, last_stable, planned_dev)
        heading = f"Prerelease {tag} from `{sha[:12]}`"
    else:
        # A successful empty lookup is possible before the first release.
        main_sha = git("ls-remote", "--refs", "origin", "refs/heads/main").partition("\t")[0]
        latest_stable = latest_stable_tag()
        if main_sha:
            git("merge-base", "--is-ancestor", main_sha, sha)
        require_published(latest_stable)
        baseline = f"{main_sha}:{latest_stable}"
        tag, notes = compute_version_and_notes(event_name, sha, latest_stable, None)
        heading = f"Release {tag} from `{sha[:12]}`"

    Path("release-notes.md").write_text(notes, encoding="utf-8")
    write_summary(heading, notes)
    print(f"baseline={baseline}")
    print(f"sha={sha}")
    print(f"version={tag.removeprefix('v')}")


def publish_stable(sha: str) -> None:
    """Validate approved baseline and atomically fast-forward main and push vX.Y.Z."""
    if sha != os.environ["SHA"]:
        sys.exit("The checkout differs from the approved commit.")

    tag = f"v{os.environ['VERSION']}"
    run_id = os.environ["GITHUB_RUN_ID"]
    state = release_state(tag)
    if state != "absent":
        sys.exit(f"{tag} already has a {state} release. Leaving image tags unchanged.")

    main_sha = git("ls-remote", "--refs", "origin", "refs/heads/main").partition("\t")[0]
    latest_stable = latest_stable_tag()
    baseline = f"{main_sha}:{latest_stable}"

    if latest_stable == tag:
        # A job retry retains its run ID. A separate build of the same SHA does not.
        if main_sha != sha or git("rev-parse", f"refs/tags/{tag}^{{commit}}") != sha or release_run(tag) != run_id:
            sys.exit(f"Only the original run can resume {tag} while main points to its commit.")
        return

    if baseline != os.environ["BASELINE"]:
        sys.exit("Release history changed. Start a new run to regenerate the version and notes.")
    require_published(latest_stable)
    git("tag", "-a", tag, "-m", f"release: {tag}\n\nRelease-Run: {run_id}", sha)
    git("push", "--atomic", "origin", f"{sha}:refs/heads/main", f"refs/tags/{tag}")


def publish_prerelease(sha: str) -> None:
    """Validate dev prerelease baseline and push vX.Y.Z-dev.N without touching main."""
    if sha != os.environ["SHA"]:
        sys.exit("The checkout differs from the planned commit.")

    tag = f"v{os.environ['VERSION']}"
    run_id = os.environ["GITHUB_RUN_ID"]
    state = release_state(tag)
    if state != "absent":
        sys.exit(f"{tag} already has a {state} release. Leaving image tags unchanged.")

    last_stable = latest_stable_tag(sha) or "v0.0.0"
    current_dev = latest_dev_tag(last_stable)
    baseline = f"{last_stable}:{current_dev}"

    if tag_exists(tag):
        if git("rev-parse", f"refs/tags/{tag}^{{commit}}") != sha or release_run(tag) != run_id:
            sys.exit(f"Only the original run can resume {tag}.")
        return

    if baseline != os.environ["BASELINE"]:
        sys.exit("Prerelease history changed. Start a new run to regenerate the version and notes.")
    require_published(current_dev)
    git("tag", "-a", tag, "-m", f"prerelease: {tag}\n\nRelease-Run: {run_id}", sha)
    git("push", "origin", f"refs/tags/{tag}")


def main() -> None:
    """Dispatch plan, publish, or publish-prerelease subcommands."""
    if not GIT or not GH:
        sys.exit("Release checks require git and gh on PATH.")
    if len(sys.argv) != 2 or sys.argv[1] not in {"plan", "publish", "publish-prerelease"}:
        sys.exit("Usage: release_refs.py plan|publish|publish-prerelease")

    sha = git("rev-parse", "HEAD")
    command = sys.argv[1]
    if command == "plan":
        plan(sha, os.environ.get("GITHUB_EVENT_NAME", "workflow_dispatch"))
    elif command == "publish":
        publish_stable(sha)
    else:
        publish_prerelease(sha)


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as error:
        sys.exit(f"Release check failed running {error.cmd[0]} {error.cmd[1]} (exit {error.returncode}).")
