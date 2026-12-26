### Fixes

- Adding an account no longer leaves an old Dev container unfinished. Settings kept saying an account was not available in every environment, and nothing in the app could clear it.

## Maintenance review

Scope: the rule that decides when an environment has every shared account. The app sets new accounts up on the Host alone since the container was retired, while the coordinator still required each one in the container. An account never set up in a legacy container no longer counts as missing there. The Host still needs every account, an account set up in both must be ready in both, and an owner exclusion works as before. This change copies nothing itself. As before, signing in to a Claude or Codex account through the installation also sets it up in a container that is still installed, and from then on the container needs it too. No wire or stored data change. README overview and onboarding are unchanged.
