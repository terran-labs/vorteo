### Improvements

- The Host offers Node release 26.12.25-beta.30. With it, a linked Node reports how long its shell takes to open, so a slow start-up file on that computer shows in Settings and System needs attention.

## Maintenance review

One constant on the Host. Compared with 26.12.25-beta.29, the release adds only the shell timing check. Its files match the published checksums, its manifest signature is valid under the key a beta.29 Node trusts, and its Mac program reads the signed histories of both linked Nodes. The Linux and Intel programs were not run. It has no Mac menu bar app, because that job was cancelled before it finished; an installed menu bar app stays as it is. A linked Node that follows the Host installs it when it is idle, or after holding new jobs back for up to 15 minutes. README overview and onboarding are unchanged.
