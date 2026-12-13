### Fixes

- A lab self-update is refused while the live checkout does not contain the installed build, because it would rebuild the daemon from older code. Rollbacks are still accepted, and the refusal names how to bring the build in.
- On a source folder with short history, the Live development card says when the live checkout may not contain the installed build.

## Maintenance review

Lab self-update guard: the runtime adds a build-only blocker and readiness distinguishes "not contained" from "probably not" in a shallow clone. The Live dev mode guide describes both. README overview and onboarding are unchanged.
