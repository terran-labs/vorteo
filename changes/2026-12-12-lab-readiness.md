### Fixes

- A Lab that cannot serve the live interface now says why. General settings show "Lab is not live yet" with the first thing to fix, and the Live development card and System health report it too.
- A new live checkout starts from the installed build instead of `main`, so the live interface matches the running daemon. A build whose commit cannot be found is refused with the reason, and the checkout starts by itself once the commit is there.
- The Live development card notes when an existing live checkout does not contain the installed build.
- An installer upgrade built from another checkout records its commit in the installation's source folder, without shortening that folder's history.

## Maintenance review

Lab readiness: the live dev status gains an ordered `requirements` list and the installation type status gains `liveBlocker`, both optional additions. The Live dev mode entry describes them. README overview and onboarding are unchanged.
