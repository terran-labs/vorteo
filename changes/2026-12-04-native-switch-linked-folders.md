### Fixes

- A native session carry between two accounts whose session folders are one linked folder recognises the session as already shared and copies nothing.

## Maintenance review

The Claude and Codex carries compare the real paths of the source and target files before copying, so homes that link their project or session folders into one store are a no-op and not a copy onto the same file. Each copy test gains that case. No inventory entry changes: the documented behavior is the same. README overview and onboarding are unchanged.
