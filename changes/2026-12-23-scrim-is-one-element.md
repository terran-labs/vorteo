### Fixes

- Folders with many threads unfold faster: the fade behind each row's hover buttons is one element instead of twelve.

## Maintenance review

Scope: `packages/app/src/components/ui` (`trailing-action-scrim.web.tsx`, `trailing-action-scrim-stops.ts`). On the web the fade is the surface color under a CSS mask with the same eased stops the drawn gradient used, so it looks the same. Native keeps the drawn gradient and both read one list of stops. The folder sidebar's rows and the workspace tabs use it.

No inventory entry is affected. README overview and onboarding are unchanged.
