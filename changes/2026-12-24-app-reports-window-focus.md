### Improvements

- The app now tells the Host whether its window has focus, so a new question notifies you when its thread is only visible beside another app you are working in.

## Maintenance review

Scope: the heartbeat in `client-activity-tracker.ts` and `use-client-activity.ts`. It reads the existing focus check for every heartbeat and sends one when the window gains or loses focus. A Host without the field ignores it. One tracker case covers it. No settings, theme or stored-data change; the inventory entry already describes the behavior and the README overview is unaffected.
