### Fixes

- A Codex thread fails at once, with a reason, when its Codex process stops listening but keeps running. Its requests used to wait for their time limit, and the stuck process stayed behind.

## Maintenance review

`CodexAppServerClient` gives a process that closed its input one second to exit, which reports a better reason, then ends the session the way an oversized stream does and stops the process. A turn that was still streaming ends too, because nothing could approve or stop it any more. One case joins `app-server-transport.test.ts`. README overview and onboarding are unchanged.
