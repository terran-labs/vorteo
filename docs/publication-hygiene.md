# Publication hygiene

Public source contains reusable code and examples. Keep installation state outside the checkout: actual environment files, populated credential directories, Tailscale identity state, hostnames and device IDs, machine paths, account inventories, workspace IDs, deployment receipts and backups. An ignored file is not protected if it was already tracked, copied into another file or included in an earlier commit.

Before publishing, verify the repository's current visibility and destination. Review the staged files and all outgoing history. Run `npm run security:secrets` with Gitleaks 8.30.1 installed. This checks reachable history using the repository rules. The pre-push hook runs the same check and fails if the scanner is unavailable. CI runs it independently on a complete checkout: pull requests, merge groups and main pushes scan the commits they add, and a nightly run scans all reachable history. Set `SECRET_SCAN_LOG_OPTS` to a `git log` range to scan only that range; it defaults to `--all --full-history`. Findings are redacted. The only exceptions are exact public test vectors, one historical generated-code expression and five pre-existing upstream address examples limited to their original files and commits; do not add broad file or commit exclusions to silence a finding.

The pre-commit hook checks staged additions before they enter history. It needs no scanner, so it works where Gitleaks is not installed. It refuses common access tokens and private keys, and it can check for private words and the author address this machine requires.

Those two rules live outside Git, in `commit-check.json` in the folder that holds the live checkout (`~/vorteo/host/live` by default):

```json
{
  "authorEmail": "you@example.com",
  "privatePatterns": ["\\bexample-machine\\b"],
  "exactPatterns": ["\\bExample\\b"]
}
```

- `privatePatterns` are regular expressions for text that must not be committed. They ignore case. The optional `exactPatterns` do not. A line may keep a word that a removed line of the same file had. A renamed file counts as new, so its old words are refused.
- `authorEmail` is the only address a commit may carry, as author and as committer. Commits are public, so put your Git host's no-reply address there, not a private one. `live-dev.mjs` uses it for its own commits and leaves the Git settings alone.
- `VORTEO_PRECOMMIT_PRIVACY_REGEX_FILE` (a file with one case-sensitive expression per line) and `VORTEO_REQUIRED_AUTHOR_EMAIL` replace one rule each for a single environment.
- Without a file or variable the hook prints one line naming what it did not check, and the commit goes on. An unreadable file refuses the commit.
- In a merge commit, private words are checked only in lines that neither side had. Text from the merged branch is not checked again.

A refusal names the file, line and rule, never the matched text. Test fixtures use tokens of the form `ghp_synthetic_fixture_1234567890`. A private-key header has no test form: a test that needs one builds the line from parts, so the source never holds it whole. The check also reads the lines a merge brings in, so a branch or upstream merge that adds a real-looking token or key header is refused until that line changes. The check runs before formatting and lint, which can print the lines they reject. The hook adds an early warning; it does not replace the Gitleaks scan.

The normal workflow checks credentials, not every kind of personal information. Review documentation and configuration examples manually. Never print a token to investigate a match, run live credential verification against third parties, or upload a private scan report to a public issue or CI artifact.

## Generated post attribution

Ordinary generated external posts start with the exact line `(AI Generated)`, then an empty line and the body. Readers also accept the legacy `(AI Generated).` line with the same separator, using LF or CRLF line endings. Changed case, indentation, trailing spaces, suffixes, whitespace-only separators and headers quoted later in a body are not valid attribution headers.

Recorded Factory verdicts must be the first non-empty line after the exact header separator. Attribution does not grant review or merge authority. Author identity, exact-head approvals, claim and installation ownership, and all other gates still apply. [Public release summaries](release.md#public-release-summaries) omit attribution; their publisher strips consecutive exact leading forms with empty separator lines, then refuses remaining leading attribution lookalikes and standalone attribution lines. Ordinary inline prose remains unchanged.

## If data was committed

Preserve active work and a private backup first. Remove the material from every affected branch and tag, including historical versions. Use an isolated rewrite rather than resetting an active checkout. Re-scan both the candidate tree and rewritten history, then publish with explicit expected-old-revision checks. Retain unrelated work and upstream history.

If a real credential was published, revoke or rotate it through its provider. Rewriting Git history does not revoke a credential or erase other clones, forks, cached commits, pull-request views, build artifacts or registry layers. Follow the hosting provider's sensitive-data removal process for those surfaces. Do not claim a scan proves that no possible secret exists or that previously published information has been erased everywhere.

Keep audit evidence privately: tool versions, scope, redacted findings and their disposition, rewritten ref mapping, validation results and any remaining hosting-provider action. Do not copy an installation incident report into public documentation.
