### Improvements

- The notifications guide now names a limit: clicking into a page in the desktop app's built-in browser counts as leaving Vorteo's window, so a question in the thread beside it still notifies you.

## Maintenance review

Scope: documentation only, from the independent read of the app's window focus report. The limit was found by reading and has not been tried in the desktop app. Closing it needs the desktop main process to report its window's focus. The inventory entry and the notifications guide are updated; no code, wire or stored-data change, and the README overview is unaffected.
