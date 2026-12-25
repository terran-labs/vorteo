import { plan } from "./dispatcher.js";
import { deriveStages } from "./issue-state.js";
import type { PracticeObserver } from "./practice/observer.js";
import { takePassSighting } from "./practice/sighting.js";
import type {
  DispatchAction,
  DispatchContext,
  GitHubFacts,
  LeanStateStore,
  MergeGate,
} from "./types.js";

export interface LeanReconcilePorts {
  projectId: string;
  state: LeanStateStore;
  facts(): Promise<GitHubFacts>;
  context(): Promise<DispatchContext>;
  mergeGate: MergeGate;
  execute(action: Exclude<DispatchAction, { kind: "merge" }>): Promise<void>;
  recordMerge(issue: number, head: string, mergeSha: string): Promise<void>;
  now(): Date;
  /** Shadow passes publish only the simulated actions to a separate activity sink. */
  shadow?: { record(actions: readonly DispatchAction[]): Promise<void> };
  /** Exercise real runners but hold irreversible merge and delivery actions for shadow review. */
  shadowReview?: { record(action: DispatchAction): Promise<void> };
  /** Practice mode looks on. A pass never waits for it, and goes on the same when it fails. */
  practice?: { issue: number; observer: PracticeObserver };
}

/** Re-read facts after each action. A concurrent wake gets another pass after the current one. */
export function createLeanReconciler(ports: LeanReconcilePorts) {
  let tail = Promise.resolve();
  async function pass(): Promise<void> {
    const [facts, ledger, context] = await Promise.all([
      ports.facts(),
      ports.state.read(ports.projectId),
      ports.context(),
    ]);
    const stages = deriveStages(facts, ledger, context.here);
    const actions = plan(stages, ledger, context);
    if (ports.practice) {
      const { issue, observer } = ports.practice;
      const { here, config } = context;
      const sensitivePaths = config?.sensitivePaths ?? [];
      try {
        // Copied here, since the actions still to be done share their plans with these facts.
        observer.look((at) =>
          takePassSighting({ issue, here, facts, ledger, stages, sensitivePaths, at }),
        );
      } catch {
        // Whoever looks on tells of its own failures. A pass has nothing to do with them.
      }
    }
    if (ports.shadow) {
      await ports.shadow.record(actions);
      return;
    }
    for (const action of actions) {
      if (ports.shadowReview && (action.kind === "merge" || action.kind === "start-delivery")) {
        await ports.shadowReview.record(action);
        continue;
      }
      if (action.kind === "merge") {
        const gate = await ports.mergeGate.evaluate(action.issue);
        if (
          !gate.ready ||
          gate.pr.number !== action.pr.number ||
          gate.pr.headSha !== action.pr.headSha
        )
          continue;
        const result = await ports.mergeGate.merge(
          action.issue,
          gate.pr,
          gate.verdict,
          gate.acceptance,
        );
        if ("refused" in result) continue;
        await ports.recordMerge(action.issue, gate.pr.headSha, result.mergeSha);
      } else {
        await ports.execute(action);
      }
      break;
    }
    await ports.state.mutate(ports.projectId, (current) => {
      current.loopBeat = ports.now().toISOString();
    });
  }
  return {
    reconcile(): Promise<void> {
      const result = tail.then(pass);
      tail = result.catch(() => {});
      return result;
    },
  };
}
