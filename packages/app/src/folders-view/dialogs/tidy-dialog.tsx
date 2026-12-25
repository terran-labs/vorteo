import { useCallback, useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { CheckSquare, Square } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { AdaptiveModalSheet, AdaptiveTextInput } from "@/components/adaptive-modal-sheet";
import { useSidebarActionSize } from "@/components/sidebar/use-sidebar-action-size";
import { ActionFooter, ActionFooterLeading } from "@/components/ui/action-footer";
import { Button } from "@/components/ui/button";
import { PressHighlight } from "@/components/ui/press-highlight";
import { SegmentedControl, type SegmentedControlOption } from "@/components/ui/segmented-control";
import type { FolderTree, FolderViewThread } from "@/folders-view/model/rows";
import {
  findTidyCandidates,
  planTidy,
  type TidyCandidate,
  type TidyChoices,
  type TidyPlan,
} from "@/folders-view/model/tidy";
import type { TreeState } from "@/folders-view/model/tree-wire";
import type { Theme } from "@/styles/theme";
import {
  afterTidy,
  afterTidyAnswer,
  blankNameRows,
  canApplyTidy,
  initialTidyState,
  namePlaceholder,
  shownName,
  tidyChoices,
  type TidyDialogState,
} from "./tidy-dialog-model";
import {
  TIDY_BLOCKED_RUNNING,
  TIDY_ITS_FOLDER,
  TIDY_ITS_THREAD,
  TIDY_NAME_BLANK,
  TIDY_NAME_SOURCE,
  TIDY_TITLE,
  TIDY_NOW,
  TIDY_SENT_SETTLING,
  TIDY_SKIPPED,
} from "./words";
import { newEditId } from "@/folders-view/state/edit-id";

const ThemedCheckSquare = withUnistyles(CheckSquare);
const ThemedSquare = withUnistyles(Square);
const mutedIcon = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const accentIcon = (theme: Theme) => ({ color: theme.colors.accent });
const CHECKED = { checked: true };
const UNCHECKED = { checked: false };
const HEADER = { title: TIDY_TITLE };
const NAMING_CHOICES: SegmentedControlOption<TidyDialogState["naming"]>[] = [
  { value: "folder", label: TIDY_ITS_FOLDER },
  { value: "thread", label: TIDY_ITS_THREAD },
];

// The older base ignores the readiness arguments. Keep the gate local until
// the newer model can check readiness and stored entries as well.
const findCandidates: (
  tree: FolderTree<FolderViewThread>,
  treeState: TreeState,
  scope: { complete: boolean },
) => TidyCandidate[] = findTidyCandidates;

const buildPlan: (
  tree: FolderTree<FolderViewThread>,
  treeState: TreeState,
  choices: TidyChoices & { complete: boolean },
) => TidyPlan = planTidy;

interface TidyDialogProps {
  tree: FolderTree<FolderViewThread>;
  treeState: TreeState;
  complete: boolean;
  /** Why Tidy cannot decide now, shown while it cannot. */
  blockedReason: string;
  /** Starts the tidy, or answers "busy" at once when another was still settling and nothing was sent. */
  onApply: (plan: TidyPlan) => "started" | "busy";
  onClose: () => void;
}

/**
 * Always drawn, so it can always be closed. Opened while tidy cannot decide, it lists nothing and
 * says why; once tidy can decide, it lists the folders then.
 */
export function TidyDialog(props: TidyDialogProps) {
  return <TidyDraft {...props} />;
}

function TidyDraft({
  tree,
  treeState,
  complete,
  blockedReason,
  onApply,
  onClose,
}: TidyDialogProps) {
  const { t } = useTranslation();
  const [state, setState] = useState(() =>
    initialTidyState(findCandidates(tree, treeState, { complete })),
  );
  const [skipped, setSkipped] = useState<TidyPlan["skipped"]>([]);
  // Opened before tidy could decide: the list is filled once, when it can.
  const [listWhenReady, setListWhenReady] = useState(!complete);
  useEffect(() => {
    if (!listWhenReady || !complete) return;
    setListWhenReady(false);
    setState(initialTidyState(findCandidates(tree, treeState, { complete })));
  }, [complete, listWhenReady, tree, treeState]);

  const changeNaming = useCallback((naming: TidyDialogState["naming"]) => {
    setState((current) => ({ ...current, naming }));
  }, []);

  const toggle = useCallback((folderId: string) => {
    setState((current) => {
      const keep = new Set(current.keep);
      if (keep.has(folderId)) keep.delete(folderId);
      else keep.add(folderId);
      return { ...current, keep };
    });
  }, []);

  const rename = useCallback((folderId: string, name: string) => {
    setState((current) => ({ ...current, names: { ...current.names, [folderId]: name } }));
  }, []);

  const canApply = canApplyTidy(state, complete);
  const blank = useMemo(() => new Set(blankNameRows(state)), [state]);

  const apply = useCallback(() => {
    if (!canApply) return;
    const choices = {
      ...tidyChoices(state, new Date().toISOString()),
      complete,
      editId: newEditId(),
    };
    const plan = buildPlan(tree, treeState, choices);
    const next = afterTidyAnswer(onApply(plan), plan);
    if (next === "review") {
      setSkipped(plan.skipped);
      // The folded rows leave the list; the rest are shown as they are now, for review.
      setState(afterTidy(state, plan, findCandidates(tree, treeState, { complete })));
    } else if (next === "close") onClose();
  }, [canApply, complete, onApply, onClose, state, tree, treeState]);

  const footer = useMemo(
    () => (
      <ActionFooter>
        <ActionFooterLeading>
          <Button variant="ghost" onPress={onClose}>
            {t("sidebar.folders.dialogs.cancel")}
          </Button>
        </ActionFooterLeading>
        <Button onPress={apply} disabled={!canApply} testID="folder-sidebar-tidy-apply">
          {TIDY_NOW}
        </Button>
      </ActionFooter>
    ),
    [apply, canApply, onClose, t],
  );

  return (
    <AdaptiveModalSheet
      compactFullScreen
      visible
      header={HEADER}
      footer={footer}
      onClose={onClose}
      testID="folder-sidebar-tidy-modal"
    >
      <View style={styles.body}>
        <View style={styles.naming}>
          <Text style={styles.caption}>{TIDY_NAME_SOURCE}</Text>
          <SegmentedControl
            options={NAMING_CHOICES}
            value={state.naming}
            onValueChange={changeNaming}
            accessibilityLabel={TIDY_NAME_SOURCE}
          />
        </View>
        {state.listed.map((candidate) => (
          <TidyRow
            key={candidate.folderId}
            candidate={candidate}
            checked={!state.keep.has(candidate.folderId)}
            name={shownName(candidate, state)}
            placeholder={namePlaceholder(candidate, state.naming) ?? t("sidebar.threads.untitled")}
            blank={blank.has(candidate.folderId)}
            naming={state.naming}
            onToggle={toggle}
            onRename={rename}
          />
        ))}
        {!complete ? (
          <Text role="status" style={styles.status}>
            {/* Once rows were skipped, the tidy still settling is the one this dialog sent. */}
            {skipped.length > 0 && blockedReason === TIDY_BLOCKED_RUNNING
              ? TIDY_SENT_SETTLING
              : blockedReason}
          </Text>
        ) : null}
        {skipped.length > 0 ? (
          <Text role="alert" style={styles.status}>
            {TIDY_SKIPPED.replace("{names}", () =>
              skipped.map(({ folderName }) => folderName).join(", "),
            )}
          </Text>
        ) : null}
      </View>
    </AdaptiveModalSheet>
  );
}

interface TidyRowProps {
  candidate: TidyCandidate;
  checked: boolean;
  name: string | null;
  /** The name the row keeps when its field is empty. */
  placeholder: string;
  blank: boolean;
  naming: TidyDialogState["naming"];
  onToggle: (folderId: string) => void;
  onRename: (folderId: string, name: string) => void;
}

function TidyRow({
  candidate,
  checked,
  name,
  placeholder,
  blank,
  naming,
  onToggle,
  onRename,
}: TidyRowProps) {
  const { folderId, folderName, sameName } = candidate;
  const actionSize = useSidebarActionSize();
  const toggle = useCallback(() => onToggle(folderId), [folderId, onToggle]);
  const rename = useCallback((value: string) => onRename(folderId, value), [folderId, onRename]);

  return (
    <View style={styles.row}>
      <PressHighlight
        accessibilityRole="checkbox"
        accessibilityLabel={folderName}
        accessibilityState={checked ? CHECKED : UNCHECKED}
        aria-checked={checked}
        onPress={toggle}
        style={[styles.check, actionSize]}
        testID={`folder-sidebar-tidy-include-${folderId}`}
      >
        {checked ? (
          <ThemedCheckSquare size={18} uniProps={accentIcon} />
        ) : (
          <ThemedSquare size={18} uniProps={mutedIcon} />
        )}
      </PressHighlight>
      {sameName ? (
        <Text style={styles.name}>{name ?? placeholder}</Text>
      ) : (
        <View style={styles.field}>
          <AdaptiveTextInput
            initialValue={name ?? ""}
            placeholder={placeholder}
            resetKey={naming}
            onChangeText={rename}
            accessibilityLabel={folderName}
            style={styles.input}
            testID={`folder-sidebar-tidy-name-${folderId}`}
          />
          {blank ? (
            <Text role="alert" style={styles.error}>
              {TIDY_NAME_BLANK}
            </Text>
          ) : null}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  body: { gap: theme.spacing[3], padding: theme.spacing[4] },
  row: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  check: { alignItems: "center", justifyContent: "center" },
  name: { color: theme.colors.foreground, fontSize: theme.fontSize.base, flex: 1 },
  field: { flex: 1, minWidth: 0, gap: theme.spacing[1] },
  error: { color: theme.colors.destructive, fontSize: theme.fontSize.sm },
  input: {
    minWidth: 0,
    backgroundColor: theme.colors.surface0,
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: theme.borderRadius.md,
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    fontSize: theme.fontSize.base,
  },
  status: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.base },
  naming: { gap: theme.spacing[1] },
  caption: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));
