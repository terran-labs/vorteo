### Maintenance

- A slow connection to GitHub no longer stops a graph run that holds a lock, and no longer causes extra writes. Only a computer that really stood still makes the run wait for its lock to be renewed.
- After a computer wakes, that renewal is tried again within seconds at first, then every five minutes. A paused machine whose clock was set back is noticed too. No Host supplies locks to runs yet, so none of this can run today.

## Maintenance review

A final independent review of the shared lock found one fault and two smaller gaps, all confirmed and fixed here, each with a test that was seen failing without its fix. A renewal that took over two minutes counted as a sleep, so a healthy run over a slow connection stood still for good and kept writing. Two or three Hosts with random clocks, outages, slow connections, restarts and pauses never had two that could begin a step in 447 random runs, and none of the 111 slow but healthy ones among them stood still. The code before stopped all 21 of those it was given. Factory's claim code is not touched. The "Graph engine, first step" inventory entry says that a slow connection stops no run. No wire message, setting or app change, and nothing was tried on real GitHub, on Linux or on Windows. README is unchanged because nothing a user can see changed.
