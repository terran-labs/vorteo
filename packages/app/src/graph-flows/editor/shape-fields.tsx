import { useCallback, useMemo } from "react";
import { View } from "react-native";
import { Plus, Trash2 } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { outcomesAbove, type FlowPath } from "../model/draft";
import type {
  GraphChoose,
  GraphForEach,
  GraphItem,
  GraphRepeat,
  GraphTogether,
  SavedGraph,
  StopOthers,
} from "../model/engine";
import { ChoiceField, NumberField, TextField, valueName } from "./fields";

interface Fields<Value> {
  value: Value;
  onChange: (value: GraphItem, tag?: string) => void;
  /** For a change that adds or removes fields, which then read their text again. */
  onRestructure: (value: GraphItem) => void;
  at: string;
  readOnly: boolean;
}

/** One named path or side with its own Delete. */
function BranchField({
  index,
  label,
  name,
  removeLabel,
  rename,
  remove,
  readOnly,
}: {
  index: number;
  label: string;
  name: string;
  removeLabel: string;
  rename: (index: number, name: string) => void;
  remove: ((index: number) => void) | null;
  readOnly: boolean;
}) {
  const change = useCallback((text: string) => rename(index, text), [index, rename]);
  const drop = useCallback(() => remove?.(index), [index, remove]);
  return (
    <View style={styles.branch}>
      <View style={styles.grow}>
        <TextField
          label={`${label} ${index + 1}`}
          value={name}
          onChange={change}
          maxLength={60}
          readOnly={readOnly}
        />
      </View>
      {remove && !readOnly ? (
        <Button
          variant="ghost"
          size="md"
          leftIcon={Trash2}
          onPress={drop}
          accessibilityLabel={removeLabel}
        />
      ) : null}
    </View>
  );
}

export function ChooseFields({
  graph,
  path,
  value: choose,
  onChange,
  onRestructure,
  at,
  readOnly,
}: Fields<GraphChoose> & { graph: SavedGraph; path: FlowPath }) {
  const { t } = useTranslation();
  const { paths } = choose;
  const missing = useMemo(() => {
    const present = new Set(paths.map((entry) => entry.outcome));
    return outcomesAbove(graph, path).filter((outcome) => !present.has(outcome));
  }, [graph, path, paths]);
  const rename = useCallback(
    (index: number, outcome: string) =>
      onChange(
        { ...choose, paths: paths.with(index, { items: paths[index]?.items ?? [], outcome }) },
        `path-${index}`,
      ),
    [choose, onChange, paths],
  );
  const remove = useCallback(
    (index: number) => onRestructure({ ...choose, paths: paths.toSpliced(index, 1) }),
    [choose, onRestructure, paths],
  );
  const add = useCallback(() => {
    const outcomes = missing.length
      ? missing
      : [`${t("graphFlows.fields.pathName")} ${paths.length + 1}`];
    const added = outcomes.map((outcome) => ({ outcome, items: [] }));
    onRestructure({ ...choose, paths: [...paths, ...added] });
  }, [choose, missing, onRestructure, paths, t]);
  return (
    <>
      {paths.map((entry, index) => (
        <BranchField
          // Paths have no name of their own while one is typed, so the position tells them apart.
          key={`${at}:path-${index + 1}`}
          index={index}
          label={t("graphFlows.rows.path", { outcome: "" }).trim()}
          name={entry.outcome}
          removeLabel={t("graphFlows.fields.removePath")}
          rename={rename}
          remove={paths.length > 1 ? remove : null}
          readOnly={readOnly}
        />
      ))}
      {readOnly ? null : (
        <Button size="sm" variant="secondary" leftIcon={Plus} onPress={add} style={styles.add}>
          {t(missing.length ? "graphFlows.fields.addMissing" : "graphFlows.fields.addPath")}
        </Button>
      )}
    </>
  );
}

export function RepeatFields({ value: repeat, onChange, at, readOnly }: Fields<GraphRepeat>) {
  const { t } = useTranslation();
  const setLimit = useCallback(
    // An empty field is a limit still to be given, which the format refuses.
    (limit: number | null) => onChange({ ...repeat, tryLimit: limit ?? 0 }, "tryLimit"),
    [onChange, repeat],
  );
  return (
    <NumberField
      key={`${at}:tryLimit`}
      label={t("graphFlows.fields.tryLimit")}
      value={repeat.tryLimit || null}
      onChange={setLimit}
      max={99}
      readOnly={readOnly}
      testID="flow-repeat-limit"
    />
  );
}

const STOP_OTHERS = ["never", "on-trouble", "on-first-finish"] as const;

function StopOthersField({
  value,
  onChange,
  readOnly,
}: {
  value: StopOthers;
  onChange: (value: StopOthers) => void;
  readOnly: boolean;
}) {
  const { t } = useTranslation();
  const options = useMemo(
    () =>
      STOP_OTHERS.map((entry) => ({ value: entry, label: t(`graphFlows.stopOthers.${entry}`) })),
    [t],
  );
  return (
    <ChoiceField
      label={t("graphFlows.fields.stopOthers")}
      value={value}
      options={options}
      onChange={onChange}
      readOnly={readOnly}
    />
  );
}

export function TogetherFields({
  value: together,
  onChange,
  onRestructure,
  at,
  readOnly,
}: Fields<GraphTogether>) {
  const { t } = useTranslation();
  const { sides } = together;
  const rename = useCallback(
    (index: number, name: string) =>
      onChange(
        { ...together, sides: sides.with(index, { items: sides[index]?.items ?? [], name }) },
        `side-${index}`,
      ),
    [onChange, sides, together],
  );
  const remove = useCallback(
    (index: number) => onRestructure({ ...together, sides: sides.toSpliced(index, 1) }),
    [onRestructure, sides, together],
  );
  const add = useCallback(() => {
    const name = `${t("graphFlows.fields.side")} ${sides.length + 1}`;
    onRestructure({ ...together, sides: [...sides, { name, items: [] }] });
  }, [onRestructure, sides, t, together]);
  const setStop = useCallback(
    (stopOthers: StopOthers) => onChange({ ...together, stopOthers }),
    [onChange, together],
  );
  return (
    <>
      {sides.map((side, index) => (
        <BranchField
          key={`${at}:side-${index + 1}`}
          index={index}
          label={t("graphFlows.fields.side")}
          name={side.name}
          removeLabel={t("graphFlows.fields.removeSide")}
          rename={rename}
          remove={sides.length > 2 ? remove : null}
          readOnly={readOnly}
        />
      ))}
      {readOnly ? null : (
        <Button size="sm" variant="secondary" leftIcon={Plus} onPress={add} style={styles.add}>
          {t("graphFlows.fields.addSide")}
        </Button>
      )}
      <StopOthersField value={together.stopOthers} onChange={setStop} readOnly={readOnly} />
    </>
  );
}

export function ForEachFields({ value: forEach, onChange, at, readOnly }: Fields<GraphForEach>) {
  const { t } = useTranslation();
  const setOver = useCallback(
    (text: string) => onChange({ ...forEach, over: valueName(text) }, "over"),
    [forEach, onChange],
  );
  const setAs = useCallback(
    (text: string) => onChange({ ...forEach, as: valueName(text) }, "as"),
    [forEach, onChange],
  );
  const setStop = useCallback(
    (stopOthers: StopOthers) => onChange({ ...forEach, stopOthers }),
    [forEach, onChange],
  );
  return (
    <>
      <TextField
        key={`${at}:over`}
        label={t("graphFlows.fields.over")}
        hint={t("graphFlows.fields.overHint")}
        value={forEach.over}
        onChange={setOver}
        mono
        readOnly={readOnly}
      />
      <TextField
        key={`${at}:as`}
        label={t("graphFlows.fields.as")}
        value={forEach.as}
        onChange={setAs}
        mono
        readOnly={readOnly}
      />
      <StopOthersField value={forEach.stopOthers} onChange={setStop} readOnly={readOnly} />
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  branch: { flexDirection: "row", alignItems: "flex-end", gap: theme.spacing[2] },
  grow: { flex: 1, minWidth: 0 },
  add: { alignSelf: "flex-start" },
}));
