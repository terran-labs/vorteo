### Improvements

- Commits on `lab/` and `exp/` trial branches skip the full type check, which still runs on every other branch and before release. Script files (`.mjs`) are formatted and linted at commit like other code.

## Maintenance review

Added the Fast pre-commit checks entry to the inventory. Protected branches, detached HEAD and an explicit graduation setting always take the full gate. README overview and onboarding are unchanged.
