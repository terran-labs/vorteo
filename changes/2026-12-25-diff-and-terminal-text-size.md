### Fixes

- Diff and Terminal now draw code at the same size as the file editor and chat. With a built-in theme they were about a tenth smaller.
- The samples in Appearance settings show text at the size it will have in the app.

## Maintenance review

Scope: Diff, Terminal and the two samples in Appearance settings. Built-in themes draw text at 1.1 times the chosen size since 2026-12-23, but these four still used the number from Settings. Diff and Terminal now read `theme.fontSize.code`, and the diff takes it where it already takes its colors, so callers no longer pass a size. The samples scale the size being typed with `themeFontScale`, which `applyAppearance` uses too. Plugin themes keep a scale of 1 and look the same as before. A terminal fits slightly fewer columns at the same setting. App only; no wire or stored data change. README overview is unaffected.
