### Fixes

- Imported Claude Code and Codex threads resume with their recorded model and reasoning level when the provider still offers them. If the recorded model is missing or unavailable, the thread uses the destination provider’s default model.

## Maintenance review

The customizations inventory describes which saved settings can be restored. The protocol guide documents the optional default-model ID in agent snapshots. The change leaves the existing composer configuration in place. README overview and onboarding are unchanged.
