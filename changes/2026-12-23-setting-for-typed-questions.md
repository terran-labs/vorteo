### Improvements

- Settings, System has a new switch, **Find questions typed in a reply**. It is off by default. Switched on, a question an agent asks only in its reply is added to your open questions, at the cost of one short model call per turn at most.

## Maintenance review

Nothing could store a choice about this check. `questionExtraction` can now be patched in the live config, and the daemon keeps the choice in `question-extraction.json` beside `config.json`, as `usage-rollover.json` does, because an older daemon does not start with an unknown key in `config.json`. A missing or unreadable file means on. Clients show the switch only when the daemon reports the key, so older daemons and older clients behave as before. The compatibility note and the inventory entry are updated. README unaffected: it does not describe this check.
