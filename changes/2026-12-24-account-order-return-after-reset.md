### Fixes

- "Move threads in this order" takes a thread back to an account it left earlier as soon as a usage reading taken after it left shows room for its model, for example after a usage reset. Before, the thread stayed away until the reset time recorded when it left, and stopped with "left earlier, not back yet" although the account had its full allowance again.

## Maintenance review

`accountCooldowns` in `account-order/owner-send.ts` drops a departure when the account's reading is newer than the departure and passes the capacity test every destination passes; the move judgement and the Waiting line's reasons use it. A move the order made back onto an account ends that account's earlier departure, so a thread refused there again leaves with a new departure and needs a newer reading to return. Departures with no recorded reset, the billing rules, the strict extra-usage setting and recorded stops are unchanged. Two cases join `destinations.test.ts` and one joins `walk.test.ts`. The Account order selection entry in the inventory says when a left account takes a thread back. README unaffected.
