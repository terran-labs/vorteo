### Maintenance

- The connected-hosts test now expects a prompt from another host to an archived thread to be refused and to leave the thread archived. Archived threads have refused prompts on purpose since 20 December; the test still expected the prompt to revive the thread and failed in every full CI run. The refusal of a prompt arriving from another host had no test before; the existing refusal test covers only prompts sent on the same host.

## Maintenance review

Scope: one end-to-end test case in the connected-hosts suite, changed to match the behavior introduced in commit 9f67e444a. No product behavior, wire or stored-data change. README overview and onboarding are unchanged.
