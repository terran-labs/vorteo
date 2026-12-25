### Maintenance

- Practice mode checks its log again whenever something else has changed it, so a damaged log never counts toward the 20 matches.

## Maintenance review

Two more fixes from the independent review of practice mode. Links in place of its directories are refused before every reading and writing, also when an issue has nothing new to tell. The log is recognized by its identity, size and times: one that is no longer as practice mode left it is read and checked again before the next count or entry, and an append or a replacement refuses it. New entries are checked before they are written, the end that a crash cut short is removed only from a log that is sound, and two runs of one issue never share an identifier. Nine regression tests cover these. The graph engine guide is updated. The inventory was reviewed and no entry changes, since practice mode does what its entry says. No wire message or setting changes. README is unchanged because no screen shows practice mode.
