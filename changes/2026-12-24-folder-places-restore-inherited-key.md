### Fixes

- Bringing back a removed folder works whatever its id is.

## Maintenance review

A folder whose id is a name every object inherits (`constructor`) could not be restored after the per-machine directory change; the restore now reads own keys only. Found by the existing L5 test, before release. The customizations inventory and the README are unchanged.
