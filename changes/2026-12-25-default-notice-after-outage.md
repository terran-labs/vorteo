### Fixes

- A thread is told again that its question's default time passed when its provider was briefly unavailable the first time. Before, the message counted as delivered and the thread stayed idle. A thread that had already replied or used a tool is not told twice.

## Maintenance review

Scope: how `questions/default-time.ts` reads the end of the turn it starts. Only a `provider_unavailable` failure before any reply or tool call makes the message due again: that failure leaves the thread idle with nothing else to start it. A usage limit is left out because the Host queues its own continuation, and any other failure leaves the thread in error for someone to look at; both still have the message in the conversation. Failures in a row now double the wait from 10 minutes to two hours, also for a turn that never started. The waits are kept in memory, so a Host restart starts them over. While the message is due again, the question counts as still waiting on the owner. A Host crash between recording the message and starting the turn can still lose it, as documented. README overview and onboarding are unchanged.
