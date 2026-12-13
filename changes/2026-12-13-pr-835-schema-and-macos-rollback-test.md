### Fixes

- Include the optional Claude `memoryPool` provider setting in the generated config JSON schema.
- Resolve the temporary test root through `realpath` in the Claude session-carry rollback test so checkpoint fault injection matches canonical paths on macOS.

## Maintenance review

Regenerated the published config JSON schema to cover `memoryPool` and canonicalized the rollback test temp directory for macOS parity.
