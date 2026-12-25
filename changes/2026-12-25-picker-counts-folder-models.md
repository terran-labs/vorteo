### Fixes

- The composer's profile picker no longer greys out a profile whose model is defined only in the project's own provider config, such as an OpenCode or Pi project file.

## Maintenance review

Scope: App only. The picker's "no account can run this" check now reads the model lists for the thread's own folder, which the composer already loads and the Host uses to start a thread. It read the host-wide lists before. Profile labels still come from the host-wide lists. The New workspace page shares these controls and gets the same check. While the folder's lists load, no profile is greyed out for its model. No protocol, daemon or stored-data change. README overview and onboarding are unaffected.
