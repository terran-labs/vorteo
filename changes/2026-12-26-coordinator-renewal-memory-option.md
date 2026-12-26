### Fixes

- A reviewed coordinator renewal no longer refuses a healthy Host on computers with more than about 16 GB of memory, where the Host's worker starts with a larger memory limit.

## Maintenance review

The renewal check accepts the worker's plain start command, or the same command with exactly the memory limit the supervisor computes for this computer, as the Host update check already did. Both checks now share that rule. A finished renewal's saved record may name any limit up to the 12 GB cap, because it was computed by its own release and computer. Any other option is still refused. README overview and onboarding are unchanged.
