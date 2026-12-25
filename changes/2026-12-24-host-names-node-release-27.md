### Improvements

- The Host offers Node release 26.12.25-beta.27, with which a Node on a Mac without a desktop login can update itself.

## Maintenance review

One constant on the Host. The release's checksums match, its manifest signature is trusted by the Node installed on the Lab Mac, and the binary reports its version. A linked Node that follows the Host installs it when it is idle. A Node of an earlier release that runs as a system service still needs one supervised update by hand. README overview and onboarding are unchanged.
