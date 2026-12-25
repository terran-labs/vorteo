### Fixes

- Setting the Host computer's clock back no longer keeps question notifications quiet for longer.

## Maintenance review

Scope: two follow-ups from the independent read of the window focus change. Setting the Host's own clock back no longer lengthens the quiet period for question notifications in `websocket-server.ts`, and the daemon smoke case waits for the question asked on screen before it moves the clock. No protocol or stored-data change. The customizations inventory, guides and README overview are unaffected.
