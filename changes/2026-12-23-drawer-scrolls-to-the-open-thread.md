### Fixes

- Opening the phone's drawer scrolls to the open thread in the native apps too, and with reduced motion.

## Maintenance review

Scope: the virtual folder list, which the native apps and the Demo draw. It asked for the scroll before its rows were measured and went by an average that leaves out the top of the sidebar, so the list went to its top instead. It now waits for the measurement, and tries again until the row is in view. It no longer glides on wide screens. The web's plain rows are unchanged. A browser test opens the drawer on a row below the edge in both kinds of list. README overview and onboarding are unchanged.
