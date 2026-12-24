### Fixes

- A thread whose model runs under a dated name no longer waits without a reason when the next account in the order lacks its thinking level. The account is passed over, as it already was for the undated name.

## Maintenance review

Scope: `account-order/owner-send.ts` and `refused-launch.ts`. `takesModel` found no entry for a dated name and asked only `keepsRunningModel`, which checks no level, so an account that lists the undated model without the thread's level counted as able to run it; the switch then refused it. `takesModel` now finds the undated entry with `findAgentModel` and applies the same level check. A model in neither list still goes along with its level. The dated name reaches this rule from a held profile thread, whose model is read from the running session; the order's own mover skips a Claude thread whose stored name is dated. For that held thread the next-model reader also compared names exactly, so it offered the thread's own model again as the next one; it now treats the dated name as the current model. This second line goes beyond the reported defect and is needed for the first to have its effect. One case was added to the table in `refused-launch.test.ts`; it fails without the change. The account order inventory entry is updated; the README overview is unaffected.
