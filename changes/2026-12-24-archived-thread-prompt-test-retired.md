### Maintenance

- The connected-hosts test no longer expects a prompt from another host to revive an archived thread. Archived threads have refused prompts on purpose since 20 December, and that refusal has its own test. The case for a closed thread that is not archived stays.

## Maintenance review

Scope: one end-to-end test case in the connected-hosts suite, removed because the behavior it covered was removed in commit 9f67e444a. No product behavior, wire or stored-data change. README overview and onboarding are unchanged.
