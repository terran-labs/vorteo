### Fixes

- Fast mode and similar settings on a new thread are kept when you send before the app has loaded what the model supports. This affected forked threads, and drafts where you changed another setting right after choosing a profile.

## Maintenance review

Scope: App only. A draft sent only the settings the Host had already listed for its model, and cleared them when a profile changed the provider. Settings made on the draft now belong to a provider and are sent as they are until that list arrives; the list then removes any the model does not have. Saved settings still wait for the list, because they may come from another model. A launch on a profile was not affected on the Host, which reads those settings from the profile and ignores the ones in the request. No protocol or stored-data change. README overview and onboarding are unaffected.
