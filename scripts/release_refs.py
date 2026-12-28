"""Check the release baseline and reserve a version for one approved run."""

import json
import os
import shutil
import subprocess
import sys


GIT = shutil.which("git")
GH = shutil.which("gh")


def git(*args: str) -> str:
    """Return Git output, propagating command failures."""
    return subprocess.check_output([GIT, *args], text=True).strip()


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


def main() -> None:
    """Save the plan's starting refs or validate them before an atomic push."""
    if not GIT or not GH:
        sys.exit("Release checks require git and gh on PATH.")
    if len(sys.argv) != 2 or sys.argv[1] not in {"plan", "publish"}:
        sys.exit("Usage: release_refs.py plan|publish")

    # A successful empty lookup is possible before the first release.
    main_sha = git("ls-remote", "--refs", "origin", "refs/heads/main").partition("\t")[0]
    latest = git(
        "for-each-ref", "--sort=-version:refname", "--count=1", "--format=%(refname:strip=2)", "refs/tags/v[0-9]*"
    )
    baseline = f"{main_sha}:{latest}"
    sha = git("rev-parse", "HEAD")

    if sys.argv[1] == "plan":
        if main_sha:
            git("merge-base", "--is-ancestor", main_sha, sha)
        require_published(latest)
        print(f"baseline={baseline}")
        print(f"sha={sha}")
        return

    if sha != os.environ["SHA"]:
        sys.exit("The checkout differs from the approved commit.")

    tag = f"v{os.environ['VERSION']}"
    run_id = os.environ["GITHUB_RUN_ID"]
    state = release_state(tag)
    if state != "absent":
        sys.exit(f"{tag} already has a {state} release. Leaving image tags unchanged.")

    if latest == tag:
        # A job retry retains its run ID. A separate build of the same SHA does not.
        if main_sha != sha or git("rev-parse", f"refs/tags/{tag}^{{commit}}") != sha or release_run(tag) != run_id:
            sys.exit(f"Only the original run can resume {tag} while main points to its commit.")
        return

    if baseline != os.environ["BASELINE"]:
        sys.exit("Release history changed. Start a new run to regenerate the version and notes.")
    require_published(latest)
    git("tag", "-a", tag, "-m", f"release: {tag}\n\nRelease-Run: {run_id}", sha)
    git("push", "--atomic", "origin", f"{sha}:refs/heads/main", f"refs/tags/{tag}")


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as error:
        sys.exit(f"Release check failed running {error.cmd[0]} {error.cmd[1]} (exit {error.returncode}).")
