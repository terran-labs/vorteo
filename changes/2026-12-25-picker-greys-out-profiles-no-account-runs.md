### Fixes

- The composer's profile picker greys out a saved profile when no connected account offers its model or reasoning level. Before, you could pick one whose saved settings no account could use. A profile with several models stays available while any account can run one of them.

## Maintenance review

Scope: App only. The composer's profile rows are marked unavailable from the accounts' model lists as well as their status, over every model line of the profile and every account of that line's type. An account whose list is still loading or failed is not ruled out. The older account menu already hid such profiles and is unchanged; Manage profiles still says why one cannot run. Unavailable rows now show at half strength. No protocol, daemon or stored-data change. README overview and onboarding are unaffected.
