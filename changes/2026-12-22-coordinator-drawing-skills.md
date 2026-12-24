### Features

- Two more skills come with Vorteo: `/paseo-coordinator` for leading work across several threads, and `/vorteo-drawing` for option pictures, mockups and Before/After comparisons. Hosts that install all skills get both automatically.

## Maintenance review

Adds `skills/paseo-coordinator` and `skills/vorteo-drawing`, text only. The bundle folder is the catalog, so no code changes: installations that follow all skills add them at the next daemon start. The existing skill budget test covers both files (frontmatter, length, links). Returning to a release without them leaves the two folders in the agent skill homes until they are removed; an older release that ships skills of the same names replaces them at its next start. The public skills page (English and Chinese) and the inventory are updated; the README overview is unaffected.
