### Changed

- The freeze recorder now recognizes helpers across the server and Vorteo workspace packages, even after an asynchronous call drops the original caller from the stack.

## Maintenance review

The recorder keeps file names relative to the release and excludes dependency paths and arguments. When no application frame remains, it reports how many frames it saw and how many came from Node or dependencies. A timeout or failed capture has its own status. The watchdog's shutdown rules and recording limits stay the same.
