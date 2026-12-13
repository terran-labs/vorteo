### Fixes

- Provider checks reuse matching executable probes and detect changes on PATH. Claude refreshes catalog and launch versions when a version manager switches the installation behind a shim.

## Maintenance review

Provider executable searches and successful checks share matching work while file identities remain current. Version output expires after one minute so a shim’s unchanged file cannot hide a Claude upgrade indefinitely. The provider diagnostics inventory describes the cache and refresh behavior. The README overview and onboarding still apply.
