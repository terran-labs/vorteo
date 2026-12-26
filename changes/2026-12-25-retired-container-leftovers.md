### Fixes

- A restart request left over from a retired container can be cleared. It counted under Questions and System but opened nothing; it now opens in the Host's Restart sheet with a Cancel request button.
- Removing a shared skill no longer stops a retired container from receiving later shared settings. The confirmation names the container's copy when the container is reachable and one is removed too.

## Maintenance review

Scope: two records a retired container could leave with no way to clear them. Restart requests and failures that target it now render in the Host's Restart sheet with Cancel or Dismiss only, never an approval, and their health row opens that sheet. Saving a skill selection reads removals from every environment the installation still has instead of the Host alone, so the coordinator receives the confirmation it requires for the container. The app still shows the Host as the only environment. No wire, coordinator or stored data change. README overview and onboarding are unchanged.
