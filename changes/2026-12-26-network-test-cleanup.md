### Maintenance

- The test that starts a real Host with a proxy it can't use retries the deletion of its folder. A provider helper that the Host had just started could still write there for a moment after the Host stopped.

## Maintenance review

Test clean-up only. Measured with an empty home on macOS: a Host stopped as soon as it is ready exits in about 0.2 seconds, and a helper started just before was gone within two seconds. No app or server change. README overview and onboarding are unchanged.
