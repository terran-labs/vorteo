### Maintenance

- A Host can name the saved graph that a Factory project practices with, in a file of its own. Nothing reads it yet.

## Maintenance review

Fourth step of practice mode. `factory/lean/practice/binding.ts` reads `$PASEO_HOME/factory/graph-bindings.json`, which names a graph and its version for a project. The only mode it accepts is "practice". Another mode, an unknown field, another repository, a version nobody saved, or a graph without one of Factory's steps or outcomes is refused with the reason, and practice mode stays off. The file is the Host's own: Factory's policy in Git is unchanged, and an older Vorteo ignores it. Nothing writes the file and nothing calls the reader yet. The graph engine guide is updated and no inventory entry changes. No wire message or setting changes. README is unchanged.
