### Improvements

- Long thread and project names in Questions fade at the edge instead of ending in an ellipsis.

## Maintenance review

Scope: the question list in `packages/app/src/open-questions/global-card.tsx`, the rail in `expanded-modal.tsx` and the working directory of an approval in `approval-item.tsx` use the existing `FadeText`. The question itself still wraps to two lines in the rail. The expanded window around it keeps the size and header it has on main.

No test is added: the change is only how a cut name looks. No inventory entry describes how a cut name looks, so none changes. README overview and onboarding are unchanged.
