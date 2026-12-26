### Tests

- The chat scroll tests no longer leave animation frames running after they finish, which could fail the app test job at random.

## Maintenance review

Scope: one line in the setup of `packages/app/src/agent-stream/strategy-web.test.tsx`. The test environment mocks frames as timeouts, and jsdom's own cancel ignores those, so a frame the chat had cancelled when it closed still ran for up to a second and could outlive the test file's window. Cancelling now stops them: 71 frames ran after the last test before, none do now. Browsers cancel frames properly, so the app is unchanged. The feature inventory and README overview are unaffected.
