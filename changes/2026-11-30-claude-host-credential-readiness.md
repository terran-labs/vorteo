### Fixes

- A managed Claude account now reports when the coordinator can read its current credential but the Host cannot. These accounts stay out of the bulk reconnect list. On macOS, the message points to the Host LaunchAgent’s home and Keychain search list.

## Maintenance review

Reviewed managed Claude full sign-in. The Host still requires a locally readable grant before it will run Claude.
