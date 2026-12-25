import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import {
  ArrowDown,
  ArrowUp,
  Copy,
  IndentDecrease,
  IndentIncrease,
  Trash2,
  Ungroup,
  type LucideIcon,
} from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { DropdownTrigger } from "@/components/ui/dropdown-trigger";
import { StatusBadge } from "@/components/ui/status-badge";
import {
  addItem,
  canMove,
  duplicateItem,
  innerLists,
  itemAt,
  moveItem,
  placeOf,
  removeItem,
  nameTaken,
  renameItem,
  unwrapItem,
  updateItem,
  wrapItem,
  type FlowEdit,
  type FlowPath,
  type ItemKind,
  type Move,
  type ShapeKind,
} from "../model/draft";
import type { GraphItem, SavedGraph } from "../model/engine";
import type { FlowProblem } from "../model/problems";
import { cannotRunYet } from "../model/steps";
import { problemWords } from "../words";
import { AddMenu, KindMenu } from "./add-menu";
import { NumberField, SwitchField, TextField } from "./fields";
import { ChooseFields, ForEachFields, RepeatFields, TogetherFields } from "./shape-fields";
import { StepFields } from "./step-fields";
import type { FlowEditor } from "./use-flow-editor";

const SHAPES: readonly ShapeKind[] = ["repeat", "together", "choose", "for-each"];

/** The words new items are named with. */
export function useNewItemWords() {
  const { t } = useTranslation();
  return useMemo(
    () => ({
      step: t("graphFlows.kinds.step"),
      path: t("graphFlows.fields.pathName"),
      side: t("graphFlows.fields.side"),
    }),
    [t],
  );
}

interface PanelProps {
  serverId: string;
  editor: FlowEditor;
  graph: SavedGraph;
  path: FlowPath;
  problems: readonly FlowProblem[];
  readOnly: boolean;
}

/** Everything about the selected item: where it stands, what it is, and its own fields. */
export function ItemPanel(props: PanelProps) {
  const { editor, graph, path, problems, readOnly } = props;
  const { t } = useTranslation();
  const item = itemAt(graph, path);
  const place = placeOf(path);
  const at = `${place}:${editor.epoch}`;
  const { change, edit } = editor;
  const setItem = useCallback(
    (next: GraphItem, tag?: string) =>
      change(
        updateItem(graph, path, () => next),
        tag && `${place}:${tag}`,
      ),
    [change, graph, path, place],
  );
  const restructure = useCallback(
    (next: GraphItem) => edit({ graph: updateItem(graph, path, () => next), path }),
    [edit, graph, path],
  );
  if (!item) return null;
  // A path or a side is worded on the shape it belongs to.
  const own = problems.filter(
    (problem) => problem.place === place || branchOf(problem.place, place),
  );
  const fields = { onChange: setItem, onRestructure: restructure, at, readOnly };
  return (
    <View style={styles.panel} testID="flow-item-panel">
      {readOnly ? null : <ItemActions {...props} item={item} />}
      {item.kind === "step" && cannotRunYet(item) ? (
        <View style={styles.badge}>
          <StatusBadge label={t("graphFlows.cannotRunYet")} variant="warning" />
        </View>
      ) : null}
      {own.map((problem) => (
        <Text
          key={`${problem.place}:${problem.field}:${problem.reason}`}
          style={styles.problem}
          accessibilityRole="alert"
        >
          {problemWords(problem, t)}
        </Text>
      ))}
      {item.kind === "step" || item.kind === "end" ? (
        <NameField
          key={`${at}:name`}
          editor={editor}
          graph={graph}
          path={path}
          name={item.name}
          readOnly={readOnly}
        />
      ) : (
        <Text style={styles.text}>{t(`graphFlows.kindHints.${item.kind}`)}</Text>
      )}
      {item.kind === "step" ? (
        <StepFields {...fields} serverId={props.serverId} graph={graph} value={item} />
      ) : null}
      {item.kind === "choose" ? (
        <ChooseFields {...fields} graph={graph} path={path} value={item} />
      ) : null}
      {item.kind === "repeat" ? <RepeatFields {...fields} value={item} /> : null}
      {item.kind === "together" ? <TogetherFields {...fields} value={item} /> : null}
      {item.kind === "for-each" ? <ForEachFields {...fields} value={item} /> : null}
    </View>
  );
}

/**
 * The name, applied as it is typed. While it is another step's name this item keeps the name it
 * had, so typing "Plan B" past an existing "Plan" never mixes up which step others point at.
 */
function NameField({
  editor,
  graph,
  path,
  name,
  readOnly,
}: Pick<PanelProps, "editor" | "graph" | "path" | "readOnly"> & { name: string }) {
  const { t } = useTranslation();
  const { change } = editor;
  const [before] = useState(name);
  const [taken, setTaken] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  const rename = useCallback(
    (text: string) => {
      const refused = nameTaken(graph, path, text);
      setTaken(refused ? text.trim() : null);
      change(renameItem(graph, path, refused ? before : text), `${placeOf(path)}:name`);
    },
    [before, change, graph, path],
  );
  // A refused name leaves the field with it, so the field shows the name the item really has.
  const leave = useCallback(() => {
    if (taken !== null) setRound((count) => count + 1);
  }, [taken]);
  return (
    <>
      <TextField
        key={round}
        label={t("graphFlows.fields.name")}
        value={name}
        onChange={rename}
        onBlur={leave}
        maxLength={120}
        readOnly={readOnly}
        testID="flow-item-name"
      />
      {taken === null ? null : (
        <Text style={styles.problem} accessibilityRole="alert" testID="flow-name-taken">
          {t("graphFlows.fields.nameTaken", { taken, name: before })}
        </Text>
      )}
    </>
  );
}

/** Whether a place is a path or side of the shape at `shape`, and not an item inside it. */
export function branchOf(place: string | null, shape: string): boolean {
  return (
    place !== null &&
    place.startsWith(`${shape}.`) &&
    /^[ps]:\d+$/u.test(place.slice(shape.length + 1))
  );
}

function ItemActions({ editor, graph, path, item }: PanelProps & { item: GraphItem }) {
  const { t } = useTranslation();
  const words = useNewItemWords();
  const { edit } = editor;
  const add = useCallback(
    (kind: ItemKind) =>
      edit(addItem(graph, path.slice(0, -1), Number(path.at(-1)) + 1, kind, words)),
    [edit, graph, path, words],
  );
  const wrap = useCallback(
    (kind: ShapeKind) => edit(wrapItem(graph, path, kind, words)),
    [edit, graph, path, words],
  );
  const action = { graph, path, edit };
  return (
    <View style={styles.actions}>
      <MoveAction {...action} move="up" icon={ArrowUp} label={t("graphFlows.move.up")} />
      <MoveAction {...action} move="down" icon={ArrowDown} label={t("graphFlows.move.down")} />
      <MoveAction {...action} move="in" icon={IndentIncrease} label={t("graphFlows.move.in")} />
      <MoveAction {...action} move="out" icon={IndentDecrease} label={t("graphFlows.move.out")} />
      <EditAction
        {...action}
        run={duplicateItem}
        icon={Copy}
        label={t("graphFlows.move.duplicate")}
      />
      {innerLists(item).length ? (
        <EditAction
          {...action}
          run={unwrapItem}
          icon={Ungroup}
          label={t("graphFlows.move.unwrap")}
        />
      ) : null}
      <EditAction {...action} run={removeItem} icon={Trash2} label={t("graphFlows.move.remove")} />
      <AddMenu onPick={add}>
        <DropdownTrigger size="sm" testID="flow-add-below">
          {t("graphFlows.addBelow")}
        </DropdownTrigger>
      </AddMenu>
      <KindMenu kinds={SHAPES} onPick={wrap}>
        <DropdownTrigger size="sm" testID="flow-wrap">
          {t("graphFlows.move.wrap")}
        </DropdownTrigger>
      </KindMenu>
    </View>
  );
}

interface ActionProps {
  graph: SavedGraph;
  path: FlowPath;
  edit: (edit: FlowEdit) => void;
  icon: LucideIcon;
  label: string;
}

function MoveAction({ graph, path, edit, icon, label, move }: ActionProps & { move: Move }) {
  const press = useCallback(() => edit(moveItem(graph, path, move)), [edit, graph, move, path]);
  return (
    <Button
      size="sm"
      variant="ghost"
      leftIcon={icon}
      onPress={press}
      disabled={!canMove(graph, path, move)}
      accessibilityLabel={label}
      testID={`flow-move-${move}`}
    />
  );
}

function EditAction({
  graph,
  path,
  edit,
  icon,
  label,
  run,
}: ActionProps & { run: (graph: SavedGraph, path: FlowPath) => FlowEdit }) {
  const press = useCallback(() => edit(run(graph, path)), [edit, graph, path, run]);
  return (
    <Button size="sm" variant="ghost" leftIcon={icon} onPress={press} accessibilityLabel={label} />
  );
}

/** What holds for the whole flow. */
export function FlowSettings({
  editor,
  graph,
  readOnly,
}: Omit<PanelProps, "path" | "problems" | "serverId">) {
  const { t } = useTranslation();
  const { change, epoch } = editor;
  const rename = useCallback(
    (name: string) => change({ ...graph, name }, "flow:name"),
    [change, graph],
  );
  const setChangesFiles = useCallback(
    (changesFiles: boolean) => change({ ...graph, changesFiles }),
    [change, graph],
  );
  const setLimit = useCallback(
    (limit: number | null) =>
      change({ ...graph, spendingLimitTokens: limit || null }, "flow:limit"),
    [change, graph],
  );
  return (
    <View style={styles.panel}>
      <TextField
        key={`flow:name:${epoch}`}
        label={t("graphFlows.fields.name")}
        value={graph.name}
        onChange={rename}
        maxLength={120}
        readOnly={readOnly}
        testID="flow-name"
      />
      <SwitchField
        label={t("graphFlows.fields.changesFiles")}
        value={graph.changesFiles}
        onChange={setChangesFiles}
        readOnly={readOnly}
      />
      <NumberField
        key={`flow:limit:${epoch}`}
        label={t("graphFlows.fields.spendingLimit")}
        hint={t("graphFlows.fields.spendingHint")}
        value={graph.spendingLimitTokens}
        onChange={setLimit}
        readOnly={readOnly}
      />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  panel: { gap: theme.spacing[4] },
  actions: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: theme.spacing[1] },
  badge: { flexDirection: "row" },
  text: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.base },
  problem: { color: theme.colors.statusDanger, fontSize: theme.fontSize.sm },
}));
