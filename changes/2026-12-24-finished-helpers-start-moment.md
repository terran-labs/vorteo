### Internal

- One place in the code now decides when a finished helper's 24 quiet hours start. Nothing changes yet: they still start once its result was read.

## Maintenance review

Scope: `finished-helpers/facts.ts` and `rule.ts`. One function, `resultHandled`, now decides when a finished helper's quiet hours start, for both the rule and the count of quiet time. Behavior is unchanged: the hours start once the result was read. A later record that the starting thread handled the result can replace that in one place. The inventory entry and the graph engine document are updated; the README overview is unaffected.
