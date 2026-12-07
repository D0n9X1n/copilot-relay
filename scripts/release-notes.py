#!/usr/bin/env python3
"""Render deterministic GitHub release notes after validating history and assets."""
import argparse
import hashlib
import html
import importlib.util
import json
import os
from pathlib import Path
import re
import sys
import unicodedata

# The hyphenated filename is not a valid module name, so the sibling script is
# loaded from its path.
SPEC = importlib.util.spec_from_file_location("release_issues", Path(__file__).with_name("release-issues.py"))
issues = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = issues
SPEC.loader.exec_module(issues)

# SemVer identifiers are also safe to include in a filename, URL, and npm command.
NUMERIC = r"(?:0|[1-9][0-9]*)"
PRERELEASE = rf"(?:{NUMERIC}|[0-9]*[A-Za-z-][0-9A-Za-z-]*)"
TAG = re.compile(rf"v{NUMERIC}\.{NUMERIC}\.{NUMERIC}(?:-{PRERELEASE}(?:\.{PRERELEASE})*)?"
                 r"(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?")


def markdown_line(value):
    """Untrusted subjects and tag names cannot add HTML, Markdown, or controls."""
    value = "".join(" " if unicodedata.category(character).startswith("C") else character
                    for character in value)
    value = " ".join(value.split())
    return re.sub(r"([\\`*_{}\[\]()#+.!|~-])", r"\\\1", html.escape(value, quote=False))


# GitHub's merge-commit subject for a pull request; the PR title is the first line of its body.
PULL_REQUEST_MERGE = re.compile(r"Merge pull request #([0-9]+) from \S+")


def change_lines(git, base, head):
    """One line per change that landed on the release line: a merged pull request or a direct push.

    Only the first-parent history of the release line is walked, so the commits a pull request
    brought in, and any "Merge main into ..." commits inside its branch, are not listed; the
    pull request appears once, under its title.
    """
    # Commit messages may contain any byte except NUL, which Git forbids, so fields and records are
    # NUL-terminated: -z ends each record with NUL and every field is terminated by one too.
    # --encoding re-encodes each message to UTF-8 from the encoding its commit declares.
    log = git("log", "-z", "--first-parent", "--no-color", "--encoding=UTF-8",
              "--format=%H%x00%h%x00%P%x00%s%x00%b%x00",
              f"{base}..{head}" if base else head)
    # Each record is five NUL-terminated fields followed by the empty field -z leaves, so the
    # stream is a whole number of six-field records, with one more empty field at its end.
    fields = log.split("\x00") if log else []
    if fields and fields[-1] == "":
        fields.pop()

    issues.require(len(fields) % 6 == 0, "invalid Git log record count")
    lines = []
    for start in range(0, len(fields), 6):
        full_sha, short_sha, parents, subject, body, separator = fields[start:start + 6]
        issues.require(separator == "", "invalid Git log record separator")
        issues.require(re.fullmatch(r"[0-9a-f]{40,64}", full_sha) and re.fullmatch(r"[0-9a-f]{4,40}", short_sha),
                       "invalid Git log commit identifier")
        merge = PULL_REQUEST_MERGE.fullmatch(subject)
        if len(parents.split()) > 1 and merge:
            # Git ends a line with LF only; str.splitlines() would also break at 0x1c-0x1e and others.
            title = next((line for line in body.split("\n") if line.strip()), subject)
            lines.append(f"- {markdown_line(title)} (#{merge.group(1)})")
        else:
            lines.append(f"- {markdown_line(subject)} ({short_sha})")

    return lines


def preview(head_ref, previous, *, api=None, cwd=None, environ=None):
    """The resolved-issues and changes sections for a commit that has no tag or assets yet."""
    environ = os.environ if environ is None else environ
    cwd = Path.cwd() if cwd is None else Path(cwd)
    issues.require(TAG.fullmatch(previous) is not None, "previous release must be a safe v-prefixed SemVer tag")
    repo = issues.repository(environ.get("GITHUB_REPOSITORY", "D0n9X1n/copilot-relay"))
    api = api or issues.Api()

    def git(*args, allow_failure=False):
        # Commit text that is not UTF-8 shows as U+FFFD rather than stopping the notes.
        code, output, _ = issues.capture(["git", *args], min(15, api.remaining()),
                                        api.limits.max_output, cwd, errors="replace")
        issues.require(code == 0 or allow_failure, f"Git release validation failed: {args[0]}")
        return output.strip() if code == 0 else None

    issues.require(git("rev-parse", "--is-shallow-repository") == "false",
                   "release notes require complete history; shallow repositories are not supported")
    head = issues.oid(git("rev-parse", "--verify", "--end-of-options", f"{head_ref}^{{commit}}"))
    base = issues.oid(git("rev-parse", "--verify", "--end-of-options", f"refs/tags/{previous}^{{commit}}"))
    resolved = issues.collect(repo, head, base, api=api, cwd=cwd)
    changes = change_lines(git, base, head)
    return (f"{resolved}\n## Changes since {previous}\n\n"
            + ("\n".join(changes) or "No changes in this release range.") + "\n")


def render(tag, assetdir="release", *, api=None, cwd=None, environ=None):
    environ = os.environ if environ is None else environ
    cwd = Path.cwd() if cwd is None else Path(cwd)
    issues.require(TAG.fullmatch(tag) is not None, "release tag must be a safe v-prefixed SemVer")
    repo = issues.repository(environ.get("GITHUB_REPOSITORY", "D0n9X1n/copilot-relay"))
    api = api or issues.Api()

    def git(*args, allow_failure=False):
        # Commit text that is not UTF-8 shows as U+FFFD rather than stopping the notes.
        code, output, _ = issues.capture(["git", *args], min(15, api.remaining()),
                                        api.limits.max_output, cwd, errors="replace")
        issues.require(code == 0 or allow_failure, f"Git release validation failed: {args[0]}")
        return output.strip() if code == 0 else None

    issues.require(git("rev-parse", "--is-shallow-repository") == "false",
                   "release notes require complete history; shallow repositories are not supported")

    # Fully qualify the ref: a similarly named branch is not a release tag.
    head = issues.oid(git("rev-parse", "--verify", "--end-of-options", f"refs/tags/{tag}^{{commit}}"))
    first = environ.get("RELEASE_FIRST") == "1"
    issues.require(not (first and "PREVIOUS_TAG" in environ), "RELEASE_FIRST=1 conflicts with PREVIOUS_TAG")
    previous = environ.get("PREVIOUS_TAG", "")
    if not first and not previous:
        # Describing the parent finds the previous release, not the tag being released.
        previous = git("describe", "--tags", "--abbrev=0", f"{head}^", allow_failure=True)
        issues.require(previous, "release predecessor lookup failed; fetch complete tags or explicitly "
                       "set RELEASE_FIRST=1 for the first release")

    base = (
        issues.oid(git("rev-parse", "--verify", "--end-of-options", f"{previous}^{{commit}}"))
        if previous
        else ""
    )

    package = json.loads(git("show", f"{head}:package.json"))
    issues.require(isinstance(package, dict) and package.get("name") == "copilot-relay",
                   "tagged package name must be copilot-relay")
    version = tag[1:]
    issues.require(package.get("version") == version,
                   "release tag does not match tagged package.json version")

    assets = cwd / assetdir
    tarball_name = f"copilot-relay-{version}.tgz"
    expected = {tarball_name, "SHA256SUMS"}
    issues.require(assets.is_dir(), f"release asset directory is missing: {assets}")
    issues.require({entry.name for entry in assets.iterdir()} == expected,
                   "release assets must contain exactly the expected npm tarball and SHA256SUMS")
    tarball, sums = assets / tarball_name, assets / "SHA256SUMS"
    issues.require(all(path.is_file() and not path.is_symlink() for path in (tarball, sums)),
                   "release assets must be regular files, not symlinks")

    # One bounded, exact checksum entry; never accept traversal, duplicate entries,
    # another package, or unverified extra files in the publication directory.
    # Reading one byte past the limit detects an oversized file without loading it.
    with sums.open("rb") as stream:
        checksum = stream.read(4097)

    issues.require(len(checksum) <= 4096, "SHA256SUMS exceeds the expected single checksum line")
    digest = hashlib.sha256()
    with tarball.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)

    issues.require(checksum == f"{digest.hexdigest()}  {tarball_name}\n".encode("utf-8"),
                   "SHA-256 checksum mismatch or invalid SHA256SUMS entry")

    # The unchanged collector validates ancestry and all closure provenance. Keep
    # its merge-aware selection separate from the human-readable change list.
    resolved = issues.collect(repo, head, base, api=api, cwd=cwd)
    changes = change_lines(git, base, head)

    # A release may add hand-written sections in release-notes/<tag>.md. They are read from the tagged
    # commit, never the checkout, so every rerun of the workflow reproduces the same body.
    supplement_path = f"{head}:release-notes/{tag}.md"
    supplement = ""
    if git("cat-file", "-e", supplement_path, allow_failure=True) is not None:
        supplement = git("show", supplement_path)

    download =f"https://github.com/{repo}/releases/download/{tag}"
    previous_label = previous if TAG.fullmatch(previous) else markdown_line(previous)
    heading = f"## Changes since {previous_label}" if previous else "## Changes"
    return (
        f"# copilot-relay {tag}\n\n"
        "## Downloads\n\n"
        f"- Install from npm: `npm install copilot-relay@{version}`.\n"
        f"- npm tarball: [`{tarball_name}`]({download}/{tarball_name}).\n"
        f"- Integrity metadata: [`SHA256SUMS`]({download}/SHA256SUMS).\n\n"
        f"{resolved}\n"
        f"{heading}\n\n"
        + ("\n".join(changes) or "No changes in this release range.")
        + "\n\n"
        "## Verification\n\n"
        "- Release workflow gate on Ubuntu: `npm run typecheck`, `npm run test:unit`, "
        "`npm run test:integration` (mocked upstream), and `npm run build`.\n"
        "- Separate pull-request CI runs on Linux, macOS, and Windows.\n"
        "- Release notes validate the tag against its committed package version and verify "
        "the npm tarball against its SHA-256 checksum in `SHA256SUMS`.\n"
        + (f"\n{supplement}\n" if supplement else "")
    )


def main(argv=None, *, api=None, cwd=None, environ=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--preview", metavar="COMMIT",
                        help="print the resolved issues and changes for COMMIT since the previous tag, "
                             "without a release tag or assets; pass that tag as the positional argument")
    parser.add_argument("tag", help="existing release tag, e.g. v0.3.9; with --preview, the previous release tag")
    parser.add_argument("assetdir", nargs="?", default="release",
                        help="directory containing the npm tarball and SHA256SUMS")
    args = parser.parse_args(argv)

    try:
        if args.preview:
            notes = preview(args.preview, args.tag, api=api, cwd=cwd, environ=environ)
        else:
            notes = render(args.tag, args.assetdir, api=api, cwd=cwd, environ=environ)
    except (issues.Failure, OSError, KeyError, TypeError, ValueError,
            TimeoutError, RecursionError) as error:
        print(f"release notes failed: {error}", file=sys.stderr)
        return 1

    print(notes, end="")
    return 0


if __name__ == "__main__":
    sys.exit(main())
