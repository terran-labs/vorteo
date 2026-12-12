### Fixes

- Reconciled `useModelBrowser` to its resolved initial view once providers finish loading if the model picker opened before providers arrived, while cancelling deferred resolution if the user searches, navigates, or closes the picker first.

## Maintenance review

Internal model picker state fix only; preserves user navigation and search precedence when providers load asynchronously.
