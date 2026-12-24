### Fixes

- Long lists appear faster: a tooltip does no work until it opens.

## Maintenance review

Scope: `packages/app/src/components/ui/tooltip.tsx`. A closed tooltip still followed the window's size, held a keyboard registration and ran its effects, twice for every sidebar row. Its content is now mounted only while it is open. Opening, placing, Escape and closing on scroll are unchanged and covered by the existing tooltip tests.

No inventory entry is affected. README overview and onboarding are unchanged.
