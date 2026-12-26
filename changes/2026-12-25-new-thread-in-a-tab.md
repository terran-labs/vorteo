### Fixes

- Command Center and the keyboard shortcuts list no longer show two different entries called "New thread". The one that opens a thread beside the current one (Cmd+Shift+A, or Ctrl+Shift+A) is now "New thread in a tab". "New thread" still opens the New thread page (Cmd+N, or Ctrl+N).

## Maintenance review

Scope: one interface label in every language, and its English fallback in `keyboard-shortcuts.ts`. Both actions, their shortcuts and saved custom shortcuts are unchanged. The names matched since "workspace" and "agent" both became "thread" in English on 2026-12-23. The tab bar's + menu and the phone tab sheet use other labels and keep "New thread". A test now checks that no two shortcut actions share a name in any language. App only; no wire or stored data change. The feature inventory and README overview are unaffected.
