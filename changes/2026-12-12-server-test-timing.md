### Maintenance

- Shorten the retained-reader timeout test and allow cold Git and observation tests more time on loaded runners. Hub unit fixtures skip built-in plugin and provider startup when they use test clients.

## Maintenance review

The retained reader keeps its two-minute production deadline. Its signal regression exercises the same child process with a shorter bounded deadline. The real-provider Hub test path keeps its normal startup. README overview, onboarding and the production behavior described in the inventory remain accurate.
