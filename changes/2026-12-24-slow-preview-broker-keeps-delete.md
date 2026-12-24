### Fixes

- Deleting a live preview works again on a busy Host. A preview broker that had not reported for a minute was treated as one that cannot delete, and the button answered "does not support retiring reservations". That message now appears only for a broker that really lacks the feature. If the broker has been silent for ten minutes, the message says so and asks you to try again.
- When the broker is too busy to confirm a delete, the message says so in plain words instead of "TimeoutExpired".

## Maintenance review

`previewBrokerRetireSupport` in `preview-broker-status.ts` replaces the yes-or-no check with supported, unsupported or unknown, judged from the last published status up to ten minutes old. The 60-second rule for the health shown on previews, and for the cleanup when a workspace is archived, is unchanged. A status read that meets the broker's file replacement is repeated up to three times with every safety check, and otherwise the last good status stands until it is ten minutes old; `readBoundedRegularFile` itself is unchanged. `brokerSupportsRetire` on `previews.list.response` was already optional and is now left out when unknown, so apps do not remember a refusal the broker never gave. No stored data changes, so reverting this commit is a complete rollback.

Tests: `preview-broker.test.ts` covers a late broker that keeps the feature, a status replaced during its read, and refusals for a broker without the feature. The inventory entry "Private workspace previews and host folders" and the compatibility reference are updated. README unaffected.
