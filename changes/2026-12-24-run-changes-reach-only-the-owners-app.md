### Fixes

- Changes to a graph run reach only your own app, signed in with this computer's password, also when another connection asks for them.

## Maintenance review

An independent read found that the event delivery kept for older clients did not check who may see runs, so a local tool that subscribed could still hear a run's summary. Run changes now end before that fallback; no older client knows of runs. The existing owner-only case covers it and names the one connection that hears a change. README overview and onboarding are unchanged.
