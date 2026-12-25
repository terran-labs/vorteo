### Fixes

- Deleting a live preview works again on a busy Host. A preview broker that had not reported for a minute was treated as one that cannot delete, and the button answered "does not support retiring reservations". That message now appears only for a broker that really lacks the feature. If the broker has been silent for ten minutes, the message says so and asks you to try again. A broker that takes longer than 90 seconds to reach the request still ends in "not confirmed".
- When the broker is too busy to confirm a delete, or the Host does not answer it, the message says so in plain words instead of "TimeoutExpired" or "DaemonUnavailable". Deleting a preview that is already gone says that too.
- A failed delete no longer shows as "Couldn't start" with a Retry that starts the preview.

## Maintenance review

`previewBrokerRetireSupport` in `preview-broker-status.ts` replaces the yes-or-no check with supported, unsupported or unknown, judged from the last published status up to ten minutes old. The 60-second rule for the health shown on previews, and for the cleanup when a workspace is archived, is unchanged. A status read that meets the broker's file replacement is repeated up to three times with every safety check, and otherwise the last good status stands until it is ten minutes old; `readBoundedRegularFile` itself is unchanged. Archiving a workspace can therefore go on where a failed read used to make it keep everything, if the last status is under a minute old. `brokerSupportsRetire` on `previews.list.response` was already optional and is now left out when unknown, so apps do not remember a refusal the broker never gave. `currentRestart` in the app's `preview-status/describe.ts` ignores a delete's outcome. No stored data changes, so reverting the change is a complete rollback.

Tests: `preview-broker.test.ts` covers a late broker that keeps the feature, a status replaced during its read, and refusals for a broker without the feature; `describe.test.ts` covers the failed delete. The inventory entry "Private workspace previews and host folders" and the compatibility reference are updated. README unaffected.
