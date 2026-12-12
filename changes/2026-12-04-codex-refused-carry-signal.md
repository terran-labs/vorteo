### Maintenance

- A local test records what a Codex thread does when it is copied to another account with its sealed reasoning still in place: resuming succeeds, and each turn fails once with the service's refusal.

## Maintenance review

One test case in `codex-custom-provider-import.local.e2e.test.ts`, reusing the sealing endpoint; no shipped behavior changes. It pins the observable signal a later recovery would act on: resume sends no request, each turn sends exactly one request that is refused, the turn ends in `turn_failed` whose error is the service's reply, the failed prompt joins the thread's history, and Codex only appends to the copied rollout. The refusal body moves to one shared constant. No inventory entry changes. README overview and onboarding are unchanged.
