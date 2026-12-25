### Improvements

- Three server tests now expect the name of the project settings file in a settings answer. Nothing changes in use.

## Maintenance review

Tests only: `session.test.ts` expected answers without `configFileName`, which the vorteo.json change added. The Host's answer is unchanged.
