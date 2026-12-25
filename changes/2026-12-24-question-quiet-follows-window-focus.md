### Improvements

- The Host now times the three quiet minutes for question notifications itself, so a device with a wrong clock cannot hold a notification back. Once the app reports whether its window has focus, a thread left visible while you work in another app no longer keeps notifications quiet; until then it does in the desktop app.

## Maintenance review

Scope: the presence rule for question notifications in `websocket-server.ts` and the heartbeat handling in `session.ts`. The quiet period runs on the Host's clock from the last heartbeat that showed new use; a repeated heartbeat, and the first one after connecting, are not use. A device clock that is corrected while connected can count as use once. `client_heartbeat` gains an optional `windowFocused`. An absent field counts as focused, and an older Host strips it, so it has no feature flag. This change does not make the app send it. Finished and permission notices still read the reported time. No stored-data change. The daemon smoke case covers an old app, an unfocused window, a hidden tab, and the end of the quiet with a device clock an hour ahead. Reverting this one commit restores the rule from before it. The inventory entry, notifications guide and protocol compatibility guide are updated; the README overview is unaffected.
