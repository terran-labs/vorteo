### Added

- History search now matches the text of a conversation, not only its session title, workspace, branch and project name. A row that matched on text shows the excerpt it matched, with the query marked.
- History says how many sessions it could not search by text — another provider family, no readable transcript, or only the most recent part of a very long one — so a short result list no longer implies the whole history was searched.

### Maintenance

- Added a daemon transcript text index that reads each session's messages from its provider's own append-only transcript, incrementally and in memory, in that account's own home, with per-session and shared memory caps and a per-request scan budget. Claude Code is the only provider family covered so far.
- Added the optional `searchScope` request field, the `agentHistoryMessageSearch` capability, and the optional `messageMatch` and `messageSearchSkipped` reply fields to the agent history protocol, all gated so older clients and daemons are unaffected.

## Maintenance review

Message text had no searchable home: a running agent's timeline lives in memory and the persisted agent record holds metadata only, so the daemon reads the providers' own transcripts instead of introducing a second place that message text rests. Nothing is written to disk and the index is rebuilt on demand after a restart. Matching is literal for message text while names stay typo-tolerant, because fuzzy matching across megabytes of transcript matches nearly everything. Results keep the existing chronological order rather than re-ranking by relevance, which would have made the next cursor page unreachable. Coverage gaps are counted and reported rather than presented as absence of matches, which is the reason the original name-only matcher refused to search "an incomplete subset of transcripts". Message text is conversation content, so a service session is refused the wider scope outright: history needs only daemon-wide workspace access, while reading a conversation needs an agent grant. A new Session message search inventory entry describes the feature and its limits. README overview and onboarding are unchanged. Not installed: this is implemented and tested in source only.
