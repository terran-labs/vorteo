### Changed

- The Host now logs the size, used bytes and physical memory of each V8 heap space alongside its existing process memory figures.

## Maintenance review

The extra counters appear only in the existing Host log. Client diagnostics, the reporting interval and the WebSocket protocol stay unchanged.
