### Improvements

- A refused commit names the file and line with the possible secret, never the text. The check also knows GitHub's other token kinds, Anthropic admin keys and PGP private keys. Commits on the live line always get the full type check.
- One private file beside the live checkout switches on the check for private words and the author address in every worktree of the machine. Without it, the commit says in one line what was not checked. Live edits and promotions commit with that address, whatever the checkout's Git settings say.

## Maintenance review

Extended the staged commit check and its inventory entry, and documented the machine file in publication hygiene. README overview and onboarding are unchanged.
