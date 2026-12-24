### Maintenance

- A graph run begins no step on a lock that ran out while the computer slept, and does nothing more outside the machine once it was told that its lock is lost. After a gap, such as a sleep or a paused virtual machine, the lock is written anew before the next step begins, and the run then goes on by itself.
- The clock that measures a job lock now counts sleep on Linux too. No Host supplies locks to runs yet, so none of this can run today.

## Maintenance review

A second independent review of the shared lock confirmed the earlier fixes and found three smaller faults, all confirmed and fixed here, each with a test that was seen failing without its fix. One more was found and closed on the way: a renewal that was under way while the computer stood still no longer counts as new. Which clock counts sleep was checked in the source of the library Node uses and in the Linux and Windows documentation, and on macOS by a computer that had slept. It was not tried on Linux or Windows. Three Hosts with random clocks, outages, restarts and pauses never had two that could begin a step in 1,747 random runs. Factory's claim code matched the code from before this work over 821,989 random calls. The guide lists what must be decided or tried before a Host supplies locks, and idea 32 now covers what is left of it, Factory's issue locks. The "Graph engine, first step" inventory entry says that the clock counts sleep. No wire message, setting or app change. README is unchanged because nothing a user can see changed.
