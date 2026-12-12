### Fixes

- Changing profiles on the same account keeps the recovery offer when the thread resumes a failed carried session. The current switch marker owns the offer.

- Decline a Codex carry when its rollout ends with a partial record. The target keeps its saved history.

## Maintenance review

Updated the account-switching inventory. The regression checks that the offer follows the resumed session and that the daemon accepts only the current switch ID. Existing client and daemon messages already carry that ID. The existing Codex copy test checks that an interrupted append leaves a complete target unchanged.
