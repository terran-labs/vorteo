### Fixes

- A Copilot thread starts on the default agent when its saved custom agent isn't available in the project. The launch used to fail.

## Maintenance review

Scope: Host only, for agents that connect through ACP: Copilot's custom agent and Cursor's fast setting. At launch and resume, a saved setting the session doesn't have already fell back to the default, but a setting without the saved choice stopped the launch. Both now fall back and are logged. Choosing such a value on a running thread still shows the error. No protocol or stored-data change. README overview and onboarding are unaffected.
