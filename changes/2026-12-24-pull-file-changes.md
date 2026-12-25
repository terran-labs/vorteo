### Maintenance

- Factory's reading of a pull request now keeps what happened to each file, such as added, edited or removed, so that practice mode can tell a changed test from a new one.

## Maintenance review

Fifth step of practice mode. GitHub's list of a pull request's files already said what happened to each, and Lean Factory dropped it. `lean/github.ts` now keeps it in an optional field beside the list of paths, from the same request. The list of paths, and everything that decides by it, is as before. `practice/test-files.ts` finds the existing tests a pull request edits, removes or renames, and one table covers it. That Factory carries the new field over is checked by types and by no test of its own. The graph engine guide is updated and no inventory entry changes. No wire message, setting or stored format changes. README is unchanged.
