### Fixes

- Classic Light now shows its own palette on web and loads again after a reload. An apostrophe in the two Classic descriptions had broken the shared theme stylesheet, so Classic Light fell back to Starship Light's colors and a saved Classic Light choice left the startup screen in place.

## Maintenance review

Interface only; no protocol, daemon or storage change. Unistyles on web writes every string in every registered theme into one stylesheet as a custom property, so the apostrophe in "Paseo's" opened a CSS string in the Classic rule that ran to the apostrophe in the Classic Light rule and swallowed it. Reworded both descriptions and noted the constraint beside the appearance definition. One new case in the existing theme test builds that stylesheet for every registered theme and checks each rule declares the theme's own tokens; it failed before the rewording. The "Classic appearances" inventory entry is unchanged. Checked in a browser against the isolated demo at 1440x900 and 390x844: both Classic appearances apply their own palette, Classic Light survives a reload, and compact layouts keep the Vorton control sizes. Electron and native builds were not run. README overview and onboarding are unchanged. Source only; not published or installed.
