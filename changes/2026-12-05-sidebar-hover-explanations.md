### Features

- Sidebar marks explain themselves on hover: workspace status marks, counts, the last-activity time, pull request, checks and service marks, the Focus arrows, the folder menu button, fold arrows and the installation name now say what they mean and whether clicking does anything.

### Fixes

- Hover explanations now appear for a mouse or trackpad on touchscreen devices and in narrow windows, where every tooltip was switched off.

## Maintenance review

Added the Sidebar hover explanations entry under Projects, devices and interface. Interface only; no server or protocol changes, and no change to marks, colours or status words. Tooltip behaviour is covered by the tooltip unit tests; the sidebar hovers were checked in a temporary browser scenario against an isolated test daemon that is not committed. The new descriptions are English only. Found and left alone: the service mark's accessible label uses a translation key that does not exist. README overview and onboarding are unchanged.
