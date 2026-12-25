import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useAgentProfiles } from "@/agent-profiles";
import { changeStep, newDoer, possibleOutcomes, visitItems } from "../model/draft";
import {
  defaultOutcome,
  type GraphStep,
  type SavedGraph,
  type StepCommand,
  type StepDoer,
} from "../model/engine";
import { doerKind, type DoerKind } from "../words";
import {
  ChoiceField,
  MarksField,
  NumberField,
  SwitchField,
  TextField,
  WordsField,
  valueName,
} from "./fields";

interface Fields<Value> {
  value: Value;
  onChange: (value: Value, tag?: string) => void;
  /** Starts every key, so fields read their text again after an undo or a move. */
  at: string;
  readOnly: boolean;
}

const DOER_KINDS: readonly DoerKind[] = [
  "agent-profile",
  "you",
  "check",
  "change",
  "action",
  "wait",
  "existing-thread",
  "graph",
];

const COMMANDS: { [Kind in StepCommand["kind"]]: StepCommand } = {
  check: { kind: "check", text: "", heavy: false },
  change: { kind: "change", text: "" },
  action: { kind: "action", action: "merge" },
  wait: { kind: "wait", signal: "named-checks", target: "" },
};

function doerOfKind(kind: DoerKind): StepDoer {
  if (kind in COMMANDS) {
    return { by: "command", command: COMMANDS[kind as StepCommand["kind"]], retries: 0 };
  }
  return newDoer(kind as StepDoer["by"]);
}

export function StepFields({
  serverId,
  graph,
  value: step,
  onChange,
  at,
  readOnly,
}: Fields<GraphStep> & { serverId: string; graph: SavedGraph }) {
  const { t } = useTranslation();
  const kind = doerKind(step);
  const kinds = useMemo(
    () => DOER_KINDS.map((value) => ({ value, label: t(`graphFlows.doers.${value}`) })),
    [t],
  );
  const setBrief = useCallback(
    (brief: string) => onChange({ ...step, brief }, "brief"),
    [onChange, step],
  );
  const setKind = useCallback(
    (next: DoerKind) => {
      if (next !== kind) onChange(changeStep(step, { doer: doerOfKind(next), outcomes: [] }));
    },
    [kind, onChange, step],
  );
  const setDoer = useCallback(
    (doer: StepDoer, tag?: string) => onChange({ ...step, doer }, tag),
    [onChange, step],
  );
  const setOutcomes = useCallback(
    (outcomes: string[]) => onChange(changeStep(step, { outcomes }), "outcomes"),
    [onChange, step],
  );
  const setAgain = useCallback((again: string[]) => onChange({ ...step, again }), [onChange, step]);
  const setLimit = useCallback(
    (limit: number | null) => onChange({ ...step, timeLimitMinutes: limit || null }, "limit"),
    [onChange, step],
  );
  const setGives = useCallback(
    (gives: string[]) => onChange({ ...step, gives }, "gives"),
    [onChange, step],
  );
  // The daemon fixes what a check, a wait and an inner flow report.
  const namesOutcomes = kind !== "check" && kind !== "wait" && kind !== "graph";
  const givesValues = kind !== "check" && kind !== "you";
  const doerFields = { at, readOnly, onChange: setDoer };
  return (
    <>
      <TextField
        key={`${at}:brief`}
        label={t("graphFlows.fields.brief")}
        hint={t("graphFlows.fields.briefHint")}
        value={step.brief}
        onChange={setBrief}
        multiline
        readOnly={readOnly}
        testID="flow-step-brief"
      />
      <ChoiceField
        label={t("graphFlows.fields.doer")}
        value={kind}
        options={kinds}
        onChange={setKind}
        readOnly={readOnly}
        testID="flow-step-doer"
      />
      {step.doer.by === "agent-profile" ? (
        <AgentFields
          {...doerFields}
          serverId={serverId}
          graph={graph}
          step={step.name}
          value={step.doer}
        />
      ) : null}
      {step.doer.by === "command" ? <CommandFields {...doerFields} value={step.doer} /> : null}
      {step.doer.by === "existing-thread" || step.doer.by === "graph" ? (
        <ReferenceFields {...doerFields} value={step.doer} />
      ) : null}
      {namesOutcomes ? (
        <WordsField
          key={`${at}:outcomes`}
          label={t("graphFlows.fields.outcomes")}
          hint={t("graphFlows.fields.outcomesHint", { outcome: defaultOutcome(step.doer) })}
          value={step.outcomes}
          onChange={setOutcomes}
          readOnly={readOnly}
          testID="flow-step-outcomes"
        />
      ) : null}
      <MarksField
        label={t("graphFlows.fields.again")}
        hint={t("graphFlows.fields.againHint")}
        words={possibleOutcomes(step)}
        marked={step.again}
        onChange={setAgain}
        readOnly={readOnly}
      />
      <NumberField
        key={`${at}:limit`}
        label={t("graphFlows.fields.timeLimit")}
        value={step.timeLimitMinutes}
        onChange={setLimit}
        placeholder={t("graphFlows.fields.noLimit")}
        readOnly={readOnly}
      />
      {givesValues ? (
        <WordsField
          key={`${at}:gives`}
          label={t("graphFlows.fields.gives")}
          hint={t("graphFlows.fields.givesHint")}
          value={step.gives}
          onChange={setGives}
          clean={valueName}
          readOnly={readOnly}
        />
      ) : null}
    </>
  );
}

type DoerBy<By extends StepDoer["by"]> = Extract<StepDoer, { by: By }>;
interface DoerFields<By extends StepDoer["by"]> {
  value: DoerBy<By>;
  onChange: (doer: StepDoer, tag?: string) => void;
  at: string;
  readOnly: boolean;
}

function AgentFields({
  serverId,
  graph,
  step,
  value: doer,
  onChange,
  readOnly,
}: DoerFields<"agent-profile"> & { serverId: string; graph: SavedGraph; step: string }) {
  const { t } = useTranslation();
  const { profiles } = useAgentProfiles(serverId);
  const options = useMemo(() => {
    const known = (profiles ?? []).map(({ id, name }) => ({ value: id, label: name }));
    if (!doer.profile || known.some((option) => option.value === doer.profile)) return known;
    // Until the profiles have loaded nothing says that this one is missing.
    const label = profiles
      ? t("graphFlows.fields.unknownProfile", { profile: doer.profile })
      : doer.profile;
    return [{ value: doer.profile, label }, ...known];
  }, [doer.profile, profiles, t]);
  const others = useMemo(() => {
    const names: { value: string; label: string }[] = [
      { value: "", label: t("graphFlows.fields.anyAccount") },
    ];
    visitItems(graph, (item) => {
      if (item.kind === "step" && item.doer.by === "agent-profile" && item.name !== step) {
        names.push({ value: item.name, label: item.name });
      }
    });
    return names;
  }, [graph, step, t]);
  const setProfile = useCallback(
    (profile: string) => onChange({ ...doer, profile }),
    [doer, onChange],
  );
  const setOther = useCallback(
    (name: string) => onChange({ ...doer, otherAccountThan: name || null }),
    [doer, onChange],
  );
  const setOneAtATime = useCallback(
    (oneAtATime: boolean) => onChange({ ...doer, oneAtATime }),
    [doer, onChange],
  );
  return (
    <>
      <ChoiceField
        label={t("graphFlows.fields.profile")}
        value={doer.profile}
        options={options}
        onChange={setProfile}
        placeholder={t("graphFlows.fields.pickProfile")}
        emptyText={t("graphFlows.fields.noProfiles")}
        readOnly={readOnly}
        testID="flow-step-profile"
      />
      <ChoiceField
        label={t("graphFlows.fields.otherAccount")}
        value={doer.otherAccountThan ?? ""}
        options={others}
        onChange={setOther}
        readOnly={readOnly}
      />
      <SwitchField
        label={t("graphFlows.fields.oneAtATime")}
        value={doer.oneAtATime}
        onChange={setOneAtATime}
        readOnly={readOnly}
      />
    </>
  );
}

const SIGNALS = [
  "named-checks",
  "workflow-run",
  "pull-request-merged",
  "pull-request-closed",
  "time",
] as const;

function CommandFields({ value: doer, onChange, at, readOnly }: DoerFields<"command">) {
  const { t } = useTranslation();
  const { command } = doer;
  const setCommand = useCallback(
    (next: StepCommand, tag?: string) => onChange({ ...doer, command: next }, tag),
    [doer, onChange],
  );
  const setText = useCallback(
    (text: string) => {
      if (command.kind === "check" || command.kind === "change") {
        setCommand({ ...command, text }, "command");
      } else if (command.kind === "wait") setCommand({ ...command, target: text }, "command");
      else {
        const action = text.toLowerCase().replace(/[^a-z0-9]+/gu, "-");
        setCommand({ kind: "action", action }, "command");
      }
    },
    [command, setCommand],
  );
  const setHeavy = useCallback(
    (heavy: boolean) => {
      if (command.kind === "check") setCommand({ ...command, heavy });
    },
    [command, setCommand],
  );
  const setSignal = useCallback(
    (signal: (typeof SIGNALS)[number]) => {
      if (command.kind === "wait") setCommand({ ...command, signal });
    },
    [command, setCommand],
  );
  const setRetries = useCallback(
    (retries: number | null) => onChange({ ...doer, retries: retries ?? 0 }, "retries"),
    [doer, onChange],
  );
  const signals = useMemo(
    () => SIGNALS.map((value) => ({ value, label: t(`graphFlows.signals.${value}`) })),
    [t],
  );
  return (
    <>
      {command.kind === "check" || command.kind === "change" ? (
        <TextField
          key={`${at}:command`}
          label={t("graphFlows.fields.commandText")}
          hint={command.kind === "check" ? t("graphFlows.fields.commandHint") : undefined}
          value={command.text}
          onChange={setText}
          mono
          readOnly={readOnly}
          testID="flow-step-command"
        />
      ) : null}
      {command.kind === "action" ? (
        <TextField
          key={`${at}:action`}
          label={t("graphFlows.fields.action")}
          hint={t("graphFlows.fields.actionHint")}
          value={command.action}
          onChange={setText}
          mono
          readOnly={readOnly}
        />
      ) : null}
      {command.kind === "wait" ? (
        <>
          <ChoiceField
            label={t("graphFlows.fields.signal")}
            value={command.signal}
            options={signals}
            onChange={setSignal}
            readOnly={readOnly}
          />
          <TextField
            key={`${at}:target`}
            label={t("graphFlows.fields.target")}
            value={command.target}
            onChange={setText}
            readOnly={readOnly}
          />
        </>
      ) : null}
      {command.kind === "check" ? (
        <SwitchField
          label={t("graphFlows.fields.heavy")}
          value={command.heavy}
          onChange={setHeavy}
          readOnly={readOnly}
        />
      ) : null}
      {command.kind === "change" ? null : (
        <NumberField
          key={`${at}:retries`}
          label={t("graphFlows.fields.retries")}
          value={doer.retries || null}
          onChange={setRetries}
          max={5}
          placeholder="0"
          readOnly={readOnly}
        />
      )}
    </>
  );
}

function ReferenceFields({
  value: doer,
  onChange,
  at,
  readOnly,
}: DoerFields<"existing-thread" | "graph">) {
  const { t } = useTranslation();
  const setId = useCallback(
    (text: string) => {
      const id = text.trim();
      onChange(
        doer.by === "graph" ? { ...doer, graph: id } : { by: "existing-thread", thread: id },
        "id",
      );
    },
    [doer, onChange],
  );
  const setShared = useCallback(
    (sharesWorktree: boolean) => {
      if (doer.by === "graph") onChange({ ...doer, sharesWorktree });
    },
    [doer, onChange],
  );
  return (
    <>
      <TextField
        key={`${at}:${doer.by}`}
        label={t(doer.by === "graph" ? "graphFlows.fields.flow" : "graphFlows.fields.thread")}
        value={doer.by === "graph" ? doer.graph : doer.thread}
        onChange={setId}
        mono
        readOnly={readOnly}
      />
      {doer.by === "graph" ? (
        <SwitchField
          label={t("graphFlows.fields.sharesWorktree")}
          value={doer.sharesWorktree}
          onChange={setShared}
          readOnly={readOnly}
        />
      ) : null}
    </>
  );
}
