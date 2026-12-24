### Improvements

- On an installation that runs from its live checkout (Lab), agents are told to use the quick checks while they work and to leave full builds and test suites for the final checks. Stable installations are unchanged.

## Maintenance review

`detectReleaseInstallationType` reads the `lab` entry that Lab updates already write to the release's `.installer-release.json`; the daemon reads it once at startup and passes it to the agent manager, which adds `labRuntimeGuidance` to launches and resumes. Nothing new is stored or sent, and no protocol field is added. A missing or broken marker counts as Stable, so the daemon always starts. Internal sessions and Factory's sealed review and Codex sessions do not get the lines. Tests: a table for the marker, one launch test, and an added check in the existing Factory Reviewer test. The inventory entry is added; the README overview is unaffected.
