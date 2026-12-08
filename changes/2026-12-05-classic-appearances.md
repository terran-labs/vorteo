### Features

- Added Classic and Classic Light appearances with upstream Paseo's palette, system font, compact desktop tabs and toolbar controls, and status-colored diff stats, CI and service footnotes, merged pull-request glyphs, context meter and project icons. Touch and compact layouts keep their 44px targets, and the six existing themes are unchanged.

## Maintenance review

Interface only; no protocol, daemon or storage change. Added the "Classic appearances" inventory entry and the appearance token rules in the design guide. The fixed corner, toolbar and tab sizes moved from constants into `theme.shape`, and seven quiet status marks moved to signal tokens; the six Vorton themes resolve both to their previous values, checked by one case in the existing theme test, which also covers touch layouts keeping the Vorton shape. The Vorton reference comparison skips the Classic pair, which is upstream Paseo's palette, not a Vorton theme. Task card headings, the floating panel inset and the sidebar's calm-row status dots and rings are unchanged in every appearance. Browser, Electron and native verification had not run when this was committed. README overview and onboarding are unchanged. Source only; not published or installed.
