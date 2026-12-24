### Improvements

- The preview of a folder in the sidebar is built a few rows per frame, and stops when the mouse leaves the folder.

## Maintenance review

`folder-rail-preview.tsx`: the preview starts with four rows and adds four each frame until its greatest height is full, at normal priority. Low priority was tried and dropped: React begins such work again on every store update, so a card could take seconds while a thread writes. The list keeps its expected height meanwhile. The card, its content and its place are unchanged. README unaffected.
