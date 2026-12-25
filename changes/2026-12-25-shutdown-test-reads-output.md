### Maintenance

- The test that shuts the Host down while Claude's start is stuck runs again. It waited forever for output that nothing read.

## Maintenance review

Scope: one test fixture in `bootstrap.smoke.test.ts`. Since a hook's own question is read from Claude Code's output, the session pauses that output until the SDK starts to read it. The fixture stands in for the SDK and never read, so both cases timed out before the shutdown they check. It now starts the output as the SDK does. No product code, protocol or stored data changes. README overview and onboarding are unchanged.
