### Changed

- When the Host stops responding for about ten seconds, its watchdog records the server functions, relative source files and line numbers it can identify. It records at most three stalls per process.

## Maintenance review

The watchdog requests one stack per stall without pausing or restarting the Host. A long regular expression can delay the result until the match returns. The request expires after four minutes. The log excludes arguments, message text, project paths and inspector errors. Existing shutdown deadlines stay in force.
