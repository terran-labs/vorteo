### Improvements

- Pinned no longer redraws all its rows each time a pinned thread reports something, so the sidebar has less to do while threads work.

## Maintenance review

Scope: `packages/app/src/components/sidebar/pinned-rows.tsx`. The list followed each pinned thread's whole labels to find its folder. Every message brings new labels with the same content, so all places and rows were drawn again. It now follows the folder label alone, by the protocol's own reader. The browser test covers a message that changes nothing and a move to another folder, on a session made by the store itself and a complete thread.

No inventory entry changes: a pinned thread was already meant to redraw only when it changes itself. README overview and onboarding are unchanged.
