### Fixes

- Private Factory Acceptance recognizes a compatible Session Host when launching the acceptance thread.
- OpenCode draft slash commands use the provider’s direct command lookup without opening a session.

## Maintenance review

The provider registry forwards the Session Host capability and the direct draft command lookup. Draft commands and features use the same provider and options rewriting. TypeScript checks that the wrapper accounts for every client member. The provider management inventory records the two workflows. The README overview and onboarding still apply.
