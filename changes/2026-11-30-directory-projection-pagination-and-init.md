### Improvements

- Add optional `projection: "summary"` support to agent directory reads and subscriptions so the app loads lightweight thread metadata in the sidebar while lazily hydrating full journals, closed questions, and task details for the viewed thread.
- Add optional `includeAgent: false` on older timeline page requests so scrolling back through thread history skips resending the full agent snapshot on every page.
- Add server-side cursor pagination to sequenced agent directory sync responses and prioritize outbound WebSocket control frames (`pong`, `server_info`, and `hello.rejected`) ahead of queued bulk frames.
- Keep cold startup directory fetches for projects, workspaces, and lightweight agent summaries concurrent.

## Maintenance review

Protocol schemas add only optional fields and capability flags (`agentDirectorySummary`, `directorySyncPagination`, and `timelineOmitAgent`), preserving wire compatibility with older clients and older daemons. Targeted protocol, server, and app tests verify summary projection, hydrated-detail preservation, paginated directory sync, control-frame priority overtaking queued bulk frames, and concurrent cold startup.
