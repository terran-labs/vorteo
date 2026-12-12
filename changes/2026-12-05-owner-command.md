### Features

- Run a shell command from a thread by starting a line with `!`. The daemon runs it in the thread's folder, shows the output live as "You ran", and gives the command and its output to the agent, which answers. The composer says which machine and account it runs on, and a running command can be stopped. Only a direct connection signed in with the daemon password can run one.

## Maintenance review

Added the owner command entry under Projects, devices and interface, marked as source awaiting publication. It covers where the command runs, what the agent receives, who may run one and the remaining limit tracked in #525. README overview and onboarding are unchanged until the feature is published.
