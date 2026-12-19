### Improvements

- Approved Host web builds reuse unchanged Metro transforms across source revisions and report the exact commit and version of the page in use.

## Maintenance review

The Host export retains the private cache lease, filesystem checks and cold retry. The page supplies build identity for browser update and connection checks, with Expo metadata as the fallback. README overview and onboarding are unaffected.
