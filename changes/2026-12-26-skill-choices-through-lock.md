### Fixes

- When owner access expires while Choose skills is open, the window stays open with your unsaved choices and says why a save was refused. It used to close and lose them.

## Maintenance review

Scope: the orchestration skills section in Skills library. Locking replaced the section, open picker included, with the locked card. The picker now sits beside either one. Saving still sends the ordinary owner request, which the server refuses while locked. The packaged installation test for shared skill selection covers it. No wire or stored data change. README overview and onboarding are unchanged.
