### Features

- Standardized non-destructive **Archive** wording and a collapsed **`Archived (N)`** accordion with inline **`Restore`** (matching Open Questions' `Answered` accordion and Tasks' `Archived` accordion) across all four remaining core cards:
  - **Artifacts (`previews/card.tsx`):** `Archive artifact`, `Archive thread artifacts`, `Archive all`, plus a collapsed `Archived` accordion with one-click `Restore` and full preview inspection.
  - **Sub-agents (`subagents/track.tsx`):** `Archive finished`, `Archive finished sub-agents`, `Archive failed sub-agents`, plus a collapsed `Archived` accordion where archived sub-agents remain clickable and restorable.
  - **Journal (`journal/card.tsx`):** `Archive journal` plus a collapsed `Archived` accordion with inline `Restore all`, replacing the old `Clear journal` / `Show history` wording.
  - **Thread Goals (`goals/goal-bar.tsx`):** `Archive goal` persisting archived objectives per thread plus a collapsed `Archived` past-goals history accordion with one-click `Restore`.
- Preserved `"Clear"` strictly for ephemeral UI/input/filter resets (`Clear filter`, etc.) and kept v3 Graph Engine code untouched.

## Maintenance review

Added optional `archivedAt` to `PreviewVersionSchema`, `{ kind: "archive" }` to `PreviewsActionSchema`, and `artifactsArchive` capability advertisement across `@getpaseo/protocol`, `@getpaseo/server`, and `@getpaseo/app`. Added `PreviewStore.archiveVersions` with server test coverage, `restoreToTrack` on `useProviderSubagentStore`, and durable per-thread `useArchivedGoals` (`AsyncStorage`) in `packages/app/src/goals/goal-history.ts`. Updated `docs/protocol-compatibility.md`; README overview and onboarding are unaffected.
