### Maintenance

- The test that stops the Host while an agent hangs waits for that agent's last save before it deletes its folder. The save could land during the deletion and fail the whole server test run on Linux.
- The release rules say how to treat the Windows server tests, which report for information only, and Mac test jobs that GitHub cancels without a machine.

## Maintenance review

Scope: one server test's clean-up and the promotion rules in the release guide. With the agent still hanging, a stopped Host saves nothing; the late save happens only because the test releases the agent afterwards, when a real Host has already exited. No app or server change. README overview and onboarding are unchanged.
