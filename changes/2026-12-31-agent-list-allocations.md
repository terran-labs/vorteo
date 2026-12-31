### Changed

- The Host uses less temporary memory when it prepares agent lists and sidebar updates.

## Maintenance review

The server makes one copy of each summary and checks client support for queued answers once per page. It compares timestamps only for agents with updates waiting behind the initial list. Clients receive the same fields and update ordering.
