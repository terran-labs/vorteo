### Fixes

- When a restart or update decision is refused, such as one for a request that changed meanwhile, the reason shows at once and stays in the Restart Host window. It used to disappear before it could be read.

## Maintenance review

Scope: restart decisions in Installation controls. A refusal went to the shared background error, which waits 1.2 seconds before it shows, and the refresh that follows every decision cleared it first. A refusal is now reported the way an accepted decision is: a short notice and the window's status line, which a refresh leaves alone. An expired owner session still locks the controls. The existing decision test also covers a refusal followed by a refresh. No approval rule, wire or stored data change. README overview and onboarding are unchanged.
