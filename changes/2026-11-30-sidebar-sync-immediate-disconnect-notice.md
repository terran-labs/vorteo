### Fixes

- Triggered immediate `SidebarSync` disconnect reconciliation in `useSidebarSync` when host connectivity drops so the sidebar notice switches to Host unavailable right away instead of waiting for the 60-second fallback poll or stalling on an in-flight transport close error.

## Maintenance review

Internal sidebar sync hook fix only; preserves push-driven sidebar updates and avoids extra polling while connected or disconnected.
