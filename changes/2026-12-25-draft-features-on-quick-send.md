### Fixes

- Fast mode and similar settings on a new thread are kept when you send before the app has loaded what the model supports. This affected forked threads, and drafts where you changed another setting right after choosing a profile.
- Forking a thread that has Computer Use on, or starting fresh from it, no longer turns it on in the new thread. You turn it on for each thread.

## Maintenance review

Scope: App only. A draft sent only the settings the Host had already listed for its model, and cleared them when a profile changed the provider. Settings made on the draft now belong to a provider and are sent as they are until that list arrives; the list then removes any the model does not have. Leaving a provider drops only that provider's settings, so a profile applied in the same step keeps its own. Computer Use is left out of what a new draft takes over from a thread; a fork into a new workspace could already carry it. Saved settings still wait for the list, because they may come from another model. A launch on a profile was not affected on the Host, which reads those settings from the profile and ignores the ones in the request. No protocol or stored-data change. README overview and onboarding are unaffected.
