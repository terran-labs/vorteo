### Maintenance

- A graph run's briefs, reminders and stop notices queued on an existing thread now count as automatic messages, so an account's usage floor holds them until usage allows or the owner writes. Graph runs stay off unless a Host turns them on.

## Maintenance review

Adds `"graph-run:"` to `AUTOMATIC_ID_PREFIXES` in `packages/server/src/server/message-queue/automatic-items.ts`, matching `stepMessageId` in `runs/daemon/labels.ts`. Without it, queued graph briefs counted as the owner's own words and bypassed a connection's `floor-wait`. One case joins the existing floor test in `message-queue/delivery.test.ts`. Updated `docs/graph-engine.md` and the "Graph engine, first step" entry in `docs/vorteo-customizations.md`. No stored format, wire message or setting changed. Not tried on an installed daemon. README is unchanged because graph runs stay off unless a Host turns them on.
