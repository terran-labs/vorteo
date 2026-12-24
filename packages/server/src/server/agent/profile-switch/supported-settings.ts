import type { ProfileSwitchSettingNotKept } from "@getpaseo/protocol/agent-types";
import { COMPUTER_USE_FEATURE_ID } from "../../computer-use/feature.js";
import type { AgentFeature, AgentMode, AgentSessionConfig } from "../agent-sdk-types.js";

export type SettingNotKept = ProfileSwitchSettingNotKept;

/**
 * Features that hold a thread back. A move never drops one that is on: a thread that may only
 * plan would otherwise start acting on the new account.
 */
const RESTRICTING_FEATURE_IDS: ReadonlySet<string> = new Set(["plan_mode"]);

/** The thread's own settings in force when it moves, with the names its account gave them. */
export interface ThreadSwitchSettings {
  modeId?: string;
  modeLabel?: string;
  /**
   * The mode is rated read-only and the thread has tools. A move may not trade it for the
   * target's default, which can write.
   */
  modeMustStay?: boolean;
  thinkingOptionId?: string;
  featureValues: Record<string, unknown>;
  /** The source account's definitions: names, and which choice is the default. */
  features: readonly AgentFeature[];
}

/** What the account a thread moves to offers for the model it will run. */
export interface SwitchTargetOffer {
  modes: readonly Pick<AgentMode, "id">[];
  thinkingOptions: readonly { id: string }[];
  /** Null when the provider can list features only from a running session: unknown, not none. */
  features: readonly AgentFeature[] | null;
}

/** A feature that is on, cannot be kept, and may not be dropped. */
export interface FeatureRefusal {
  id: string;
  label: string;
  value: boolean | string;
  /** `restricts`: dropping it would loosen the thread. `strict`: the caller asked to keep all. */
  why: "restricts" | "strict";
}

export interface FittedFeatures {
  featureValues: Record<string, boolean | string>;
  notKept: SettingNotKept[];
  refusal?: FeatureRefusal;
}

export interface KeptSwitchSettings {
  settings: Pick<AgentSessionConfig, "modeId" | "thinkingOptionId" | "featureValues">;
  notKept: SettingNotKept[];
  refusal?: FeatureRefusal;
  /** The thread's read-only mode, which the target does not offer: the move is refused. */
  refusedMode?: string;
}

/** The refusal's sentence for a read-only mode the target account does not offer. */
export function modeRefusalMessage(mode: string): string {
  return (
    `Incompatible target: this thread runs in the read-only mode ${mode}, and the target account does not offer it, ` +
    `so moving would let the thread change files. Choose another mode on the thread first, or an account that offers this one.`
  );
}

export function offersFeatureValue(
  feature: AgentFeature | undefined,
  value: unknown,
): value is boolean | string {
  if (!feature) return false;
  if (feature.type === "toggle") return typeof value === "boolean";
  return typeof value === "string" && feature.options.some((option) => option.id === value);
}

/** Off, or the choice an account starts with: a value that asks nothing of another account. */
function asksNothing(definition: AgentFeature | undefined, value: boolean | string): boolean {
  if (value === false) return true;
  if (definition?.type !== "select") return false;
  return definition.options.some((option) => option.id === value && option.isDefault === true);
}

function named(kind: SettingNotKept["kind"], id: string, label: string | undefined) {
  return label ? { kind, id, label } : { kind, id };
}

/** What happens to one value the target cannot run: nothing lost, a refusal, or a named loss. */
function unkept(
  definition: AgentFeature | undefined,
  id: string,
  value: boolean | string,
  strict: boolean,
): { notKept?: SettingNotKept; refusal?: FeatureRefusal } {
  if (asksNothing(definition, value)) return {};
  const refusal = { id, label: definition?.label ?? id, value };
  if (RESTRICTING_FEATURE_IDS.has(id)) return { refusal: { ...refusal, why: "restricts" } };
  if (strict) return { refusal: { ...refusal, why: "strict" } };
  return { notKept: named("feature", id, definition?.label) };
}

/**
 * The one rule for a thread's features when it moves to another account of its provider family.
 *
 * A value the target offers is kept. A value that is off, empty or the default choice never
 * stops a move and is never reported: nothing was lost. A value that is on and not offered is
 * named as not kept, unless it restricts the thread or the caller asked for strict preservation;
 * then the move is refused. A feature the target offers and the thread has no value for starts
 * off (a toggle) or at the target's own value (a choice), so a move never turns anything on.
 * The daemon's Computer Use toggle is no provider feature and keeps its value.
 *
 * When the provider cannot list features without a session (`offered` is null), every value is
 * carried as it is and `carriedFeaturesNotKept` judges it against the session that starts.
 */
export function fitFeatureValues(input: {
  values: Readonly<Record<string, unknown>> | undefined;
  sourceFeatures: readonly AgentFeature[];
  offered: readonly AgentFeature[] | null;
  strict?: boolean;
}): FittedFeatures {
  const { sourceFeatures, offered, strict = false } = input;
  const featureValues: Record<string, boolean | string> = {};
  const notKept: SettingNotKept[] = [];
  for (const [id, value] of Object.entries(input.values ?? {})) {
    if (typeof value !== "boolean" && typeof value !== "string") continue;
    const hostOwned = id === COMPUTER_USE_FEATURE_ID && typeof value === "boolean";
    const kept =
      hostOwned || offered === null || offersFeatureValue(findFeature(offered, id), value);
    if (kept) {
      featureValues[id] = value;
      continue;
    }
    const outcome = unkept(findFeature(sourceFeatures, id), id, value, strict);
    if (outcome.refusal) return { featureValues, notKept, refusal: outcome.refusal };
    if (outcome.notKept) notKept.push(outcome.notKept);
  }
  for (const feature of offered ?? []) {
    if (Object.hasOwn(featureValues, feature.id)) continue;
    if (feature.type === "toggle") featureValues[feature.id] = false;
    else if (offersFeatureValue(feature, feature.value)) featureValues[feature.id] = feature.value;
  }
  return { featureValues, notKept };
}

function findFeature(features: readonly AgentFeature[], id: string): AgentFeature | undefined {
  return features.find((feature) => feature.id === id);
}

/**
 * Values that were carried unchecked, judged against the features the new session reports: the
 * same outcomes as `fitFeatureValues`, for a provider that lists features only from a session.
 */
export function carriedFeaturesNotKept(input: {
  carried: Readonly<Record<string, unknown>> | undefined;
  sourceFeatures: readonly AgentFeature[];
  session: readonly AgentFeature[];
  strict?: boolean;
}): Pick<FittedFeatures, "notKept" | "refusal"> {
  const notKept: SettingNotKept[] = [];
  for (const [id, value] of Object.entries(input.carried ?? {})) {
    if (typeof value !== "boolean" && typeof value !== "string") continue;
    if (id === COMPUTER_USE_FEATURE_ID) continue;
    if (findFeature(input.session, id)?.value === value) continue;
    const definition = findFeature(input.sourceFeatures, id);
    const outcome = unkept(definition, id, value, input.strict === true);
    if (outcome.refusal) return { notKept, refusal: outcome.refusal };
    if (outcome.notKept) notKept.push(outcome.notKept);
  }
  return { notKept };
}

/**
 * A thread's features that a saved profile's resolved settings no longer hold. A value the
 * profile sets itself is the owner's choice and is not a loss.
 */
export function profileFeaturesNotKept(input: {
  thread: Readonly<Record<string, unknown>> | undefined;
  sourceFeatures: readonly AgentFeature[];
  resolved: Readonly<Record<string, unknown>>;
  setByProfile: Readonly<Record<string, unknown>>;
  strict?: boolean;
}): Pick<FittedFeatures, "notKept" | "refusal"> {
  const notKept: SettingNotKept[] = [];
  for (const [id, value] of Object.entries(input.thread ?? {})) {
    if (typeof value !== "boolean" && typeof value !== "string") continue;
    if (input.resolved[id] === value || Object.hasOwn(input.setByProfile, id)) continue;
    const definition = findFeature(input.sourceFeatures, id);
    const outcome = unkept(definition, id, value, input.strict === true);
    if (outcome.refusal) return { notKept, refusal: outcome.refusal };
    if (outcome.notKept) notKept.push(outcome.notKept);
  }
  return { notKept };
}

/** The refusal's sentence, with the ways out that apply to the feature's kind. */
export function featureRefusalMessage(refusal: FeatureRefusal): string {
  const targetAccount = "the target account";
  const { id, label, value, why } = refusal;
  if (why === "restricts") {
    return (
      `Incompatible target: ${label} is on for this thread and keeps it from acting, and ${targetAccount} does not offer it, ` +
      `so moving would lift that limit. Turn ${label} off on the thread first, or choose an account or model that offers it.`
    );
  }
  const turnOff =
    typeof value === "boolean"
      ? `turn it off on the thread first (update_agent settings.features {"${id}": false})`
      : `choose another value for it on the thread first (update_agent settings.features)`;
  return (
    `Incompatible target: feature '${id}' is on for this thread and ${targetAccount} does not offer it. ` +
    `Switch again without strict preservation to drop it, ${turnOff}, or choose an account or model that offers it.`
  );
}

/**
 * The settings a thread keeps when the owner moves it to another account of its provider family:
 * each one the destination offers, unchanged. A permission mode or thinking level it does not
 * offer is left to the destination's default and named, so the owner can be told; features follow
 * `fitFeatureValues`. Only the thread's own values are carried, and a read-only mode that cannot be
 * kept refuses the move, so the move does not widen what the thread may do. A thinking level the request names wins.
 */
export function keepSupportedSettings(
  thread: ThreadSwitchSettings,
  requestedThinkingOptionId: string | undefined,
  offer: SwitchTargetOffer,
): KeptSwitchSettings {
  const notKept: SettingNotKept[] = [];
  const settings: KeptSwitchSettings["settings"] = {};

  if (thread.modeId) {
    if (offer.modes.some((mode) => mode.id === thread.modeId)) settings.modeId = thread.modeId;
    else if (thread.modeMustStay)
      return { settings, notKept, refusedMode: thread.modeLabel ?? thread.modeId };
    else notKept.push(named("mode", thread.modeId, thread.modeLabel));
  }

  const threadThinking = thread.thinkingOptionId;
  if (requestedThinkingOptionId) settings.thinkingOptionId = requestedThinkingOptionId;
  else if (threadThinking) {
    if (offer.thinkingOptions.some((option) => option.id === threadThinking))
      settings.thinkingOptionId = threadThinking;
    else notKept.push(named("thinking", threadThinking, undefined));
  }

  const fitted = fitFeatureValues({
    values: thread.featureValues,
    sourceFeatures: thread.features,
    offered: offer.features,
  });
  if (Object.keys(fitted.featureValues).length > 0) settings.featureValues = fitted.featureValues;
  return { settings, notKept: [...notKept, ...fitted.notKept], refusal: fitted.refusal };
}
