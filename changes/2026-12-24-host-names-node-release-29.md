### Improvements

- The Host offers Node release 26.12.25-beta.29. With it, a Node on a Mac without a desktop login can update itself, a busy Node finishes its jobs and then updates, and a Node refuses an update that cannot read its own signed history.

## Maintenance review

One constant on the Host. Release 26.12.25-beta.29 also starts again on a signed history that holds a command shortened in the middle of a character; 26.12.25-beta.27 does not and must never be named here. The release's checksums match, its manifest signature is trusted by the Node installed on the Lab Mac, and the binary reports its version. It has no Mac menu bar app, because GitHub had no Mac free within 15 minutes; the menu bar app already on a Mac stays as it is. A linked Node that follows the Host installs it when it is idle, or after holding new jobs back for a short while. A Node of an earlier release that runs as a system service still needs one supervised update by hand. README overview and onboarding are unchanged.
