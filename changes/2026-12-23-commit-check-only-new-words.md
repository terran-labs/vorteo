### Improvements

- The private-word check refuses only what a commit adds: a line that already held the word can be edited, and a merge answers for its own resolved lines. Words that must match exactly have their own list, which also works on Node 22. A refused address says which variables to set.
- The secret check knows Claude refresh and session tokens. A promotion reads the private rules before its browser check.

## Maintenance review

Refined the staged commit check; its inventory entry still describes it. Publication hygiene is updated. README overview and onboarding are unchanged.
