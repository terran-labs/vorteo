### Maintenance

- Five tests that failed in every full CI run now match how Claude models are found since the built-in model list was retired: thinking options, context window sizes and the `provider models claude` list come from what the installed Claude Code advertises and what the daemon has observed. The tests now supply that information and start each case with nothing remembered. The model list test also checks the advertised order.

## Maintenance review

Scope: tests only, in the provider registry, Claude context window and CLI provider suites. No product behavior, wire or stored-data change. The context window cases had passed or failed depending on what an earlier case left in the process-wide observed-window memory; each case now resets it. README overview and onboarding are unchanged.
