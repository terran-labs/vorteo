import equal from "fast-deep-equal";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isWeb } from "@/constants/platform";
import { Text, useWindowDimensions, View, type LayoutChangeEvent } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import {
  profileModels,
  withProfileModels,
  type AgentProfile,
  type ProfileLibrary,
  type ProfileModelEntry,
  type ProfileNodeAccess,
} from "@getpaseo/protocol/agent-profile";
import type { ProviderSnapshotEntry } from "@getpaseo/protocol/agent-types";
import { resolveProviderType } from "@getpaseo/protocol/provider-preferences";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { useOptionalToast } from "@/contexts/toast-api-context";
import { ActionFooter } from "@/components/ui/action-footer";
import { Button } from "@/components/ui/button";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { ScrollView } from "@/components/ui/scroll-view";
import { useOwnerAccess } from "@/execution-installation/owner-access";
import {
  ProfileLibraryChanged,
  type useProfileLibrary,
} from "@/execution-installation/profile-library";
import {
  PROFILE_LIST,
  PROFILE_SPLIT,
  useCombinedSettings,
} from "@/screens/settings/combined-layout";
import { settingsStyles } from "@/styles/settings";
import { confirmDialog } from "@/utils/confirm-dialog";
import { toErrorMessage } from "@/utils/error-messages";
import { generateAgentProfileId } from "../internal/profile-id";
import { ProfileNodeAccessField } from "../settings/profile-node-access-field";
import {
  deleteProfile,
  findProfile,
  makeDefault,
  moveRow,
  matchingProfiles,
  removeModelBlocker,
  replaceProfile,
  withoutWorkerLink,
  withWorkerLink,
  workerLinkCandidates,
  workerLinks,
  workerLinkTarget,
  type ProfileWideFields,
} from "./library-edits";
import {
  openProfileDetails,
  ProfileAvailabilitySection,
  ProfileDetailsSections,
  withDetailEdits,
} from "./profiles-flow-details";
import { previewProfileDeletion } from "@/execution-installation/profile-library-request";
import { DeleteProfileDialog } from "./delete-profile-dialog";
import { useWorkerFreeChoice, WorkerLinksCard } from "./worker-links-card";
import { FlowList, type FlowRow } from "./profiles-flow-list";
import {
  deletionDetails,
  effortDisplay,
  findCatalogModel,
  findProviderCatalog,
  linkedProfiles,
  profileReferences,
  modelDisplay,
  providerDisplay,
} from "./profiles-flow-model";
import { ModelTask } from "./profiles-flow-pickers";
import {
  buildUnifiedProviderCatalogs,
  createUnifiedProfile,
  resolveCatalogEntryForProvider,
  validateUnifiedNewProfile,
} from "./unified-model-picker-model";
import { ProfilePermissionsRow } from "./profile-permissions-row";
import { ProfileLeadGlyph } from "../internal/profile-lead-glyph";
import {
  linesForSave,
  PERMISSION_LEVEL_WORDS,
  permissionLineDisplay,
  permissionRowState,
  type PermissionCatalogFor,
} from "./profile-permissions";
import type { ProfilePermissionLevel } from "@getpaseo/protocol/profile-permission-level";

interface Props extends Pick<ReturnType<typeof useProfileLibrary>, "save" | "unlink"> {
  serverId: string;
  library: ProfileLibrary;
  revision: number;
  preserveWorkerSettings: boolean;
  /** The Host can move a deleted profile's references to another profile in the same save. */
  reassign?: boolean;
}

/**
 * Why Save is off. A model that cannot run at the chosen level blocks the save: a Host or app
 * that ignores the level would launch its wider saved mode.
 */
function profileProblem(
  name: string,
  modelThatCannotRun: string | undefined,
  models: ProfileModelEntry[],
  existing: boolean,
): string | undefined {
  if (!name.trim()) return "Enter an agent profile name.";
  if (modelThatCannotRun)
    return `${modelThatCannotRun} cannot run at this permission level. Remove it or choose another level.`;
  return existing ? undefined : validateUnifiedNewProfile({ name, models }).reason;
}

/** The editor's own fields, and the profile's optional worker links. */
type DraftFields = Partial<
  ProfileWideFields &
    Pick<AgentProfile, "workerProfileId" | "workerProfileIds"> & {
      /** "off" stops the profile's threads from starting workers; anything else allows it. */
      delegation: string;
    }
>;

interface Draft {
  base?: AgentProfile;
  fields: DraftFields;
  models: ProfileModelEntry[];
  workflow: string;
  /** Counts discards, so the form is rebuilt from the saved profile. */
  discards?: number;
}
type Step = number | null;

function edit(profile?: AgentProfile): Draft {
  return {
    base: profile,
    fields: {},
    models: profile ? profileModels(profile) : [],
    workflow: profile?.id ?? generateAgentProfileId(),
  };
}

function same(left?: AgentProfile, right?: AgentProfile) {
  // The default belongs to the list. Moving the default doesn't change anyone's draft.
  return equal({ ...left, isDefault: undefined }, { ...right, isDefault: undefined });
}

function hasEdits(draft: Draft) {
  return (
    !draft.base ||
    !equal(draft.models, profileModels(draft.base)) ||
    !equal(profileForDraft(draft), draft.base)
  );
}

function isEdited(draft?: Draft) {
  return draft !== undefined && hasEdits(draft);
}

/** A discard rebuilds the form, so its fields show the saved profile again. */
function formKey(draft: Draft) {
  return `${draft.workflow}:${draft.discards ?? 0}`;
}

/** The search field above the list; without `onChange`, the note that nothing matched. */
function ProfileSearch({ shown, onChange }: { shown: boolean; onChange?: (text: string) => void }) {
  if (!shown) return null;
  if (!onChange) return <Text style={settingsStyles.rowHint}>No profiles match that search.</Text>;
  return (
    <FormTextInput
      initialValue=""
      onChangeText={onChange}
      placeholder="Search profiles"
      accessibilityLabel="Search agent profiles"
      testID="profile-library-search"
    />
  );
}

function legacyEffects(library: ProfileLibrary, target: AgentProfile, next?: ProfileLibrary) {
  if (!next || library.defaultProfileId !== target.id) return "";
  const fallback = next.profiles.find((item) => item.id === next.defaultProfileId);
  return fallback
    ? `${fallback.name} becomes the default agent profile.`
    : "No default agent profile will remain.";
}

function deletionPrompt(name: string, effects: string, unsaved: boolean, linked: boolean) {
  return confirmDialog({
    title: `Delete ${name}?`,
    message: [
      effects,
      unsaved ? "Unsaved changes will be lost." : "",
      `New threads can no longer use ${name}. Existing threads keep their settings.`,
    ]
      .filter(Boolean)
      .join("\n"),
    cancelLabel: "Cancel",
    confirmLabel: linked ? "Delete and unlink" : "Delete agent profile",
    destructive: true,
  });
}

/**
 * The dialog that deletes a profile and moves what pointed at it to another one. One Host save
 * does both, so nothing is left dangling if it fails: the preview and the commit name the same
 * revision and replacement.
 */
function useProfileDeletion(input: {
  library: ProfileLibrary;
  revision: number;
  unlink: Props["unlink"];
  reassign: boolean | undefined;
  write: (operation: () => Promise<boolean>) => Promise<boolean>;
  busy: boolean;
  /** Whether the open profile has unsaved edits, which deleting it would lose. */
  unsaved: boolean;
  selected: AgentProfile | undefined;
  onDeleted: (id: string) => void;
}) {
  const { library, revision, unlink, write, busy, onDeleted } = input;
  const [deleting, setDeleting] = useState<{ id: string; removesLinksFor?: string }>();
  const movable = Boolean(unlink && input.reassign);
  const target = deleting ? findProfile(library, deleting.id) : undefined;
  // Moving references needs a profile to move them to, which the dialog asks for. An older
  // Host refuses a profile with earlier ids; the dialog says so instead of trying.
  const ask = useCallback(
    (profile: AgentProfile) => {
      if (!movable && !profileReferences(library, profile).earlierIds.length) return false;
      setDeleting({ id: profile.id });
      return true;
    },
    [library, movable],
  );
  const cancel = useCallback(() => setDeleting(undefined), []);
  const confirm = useCallback(
    (replacementId: string, warned: boolean) => {
      if (!target || !unlink) return;
      void write(async () => {
        const impact = await previewProfileDeletion(target.id, revision, fetch, replacementId);
        if (impact.helperLinksRemoved && !warned) {
          setDeleting({ id: target.id, removesLinksFor: replacementId });
          return false;
        }
        await unlink.remove(impact);
        setDeleting(undefined);
        onDeleted(target.id);
        return true;
      });
    },
    [target, unlink, write, revision, onDeleted],
  );
  const dialog = target ? (
    <DeleteProfileDialog
      key={target.id}
      library={library}
      target={target}
      canMove={movable}
      unsaved={input.unsaved && input.selected?.id === target.id}
      busy={busy}
      removesLinksFor={deleting?.removesLinksFor}
      onCancel={cancel}
      onConfirm={confirm}
    />
  ) : null;
  return { ask, dialog };
}

function profileForDraft(draft: Draft, current?: AgentProfile): AgentProfile {
  return {
    ...(current ?? draft.base ?? { id: draft.workflow, name: "", provider: "" }),
    ...draft.fields,
  };
}

/** Only a narrow layout or a new profile needs a bar: the way back, or what is being made. */
function EditorBar({
  base,
  wide,
  disabled,
  onBack,
}: {
  base?: AgentProfile;
  wide: boolean;
  disabled: boolean;
  onBack: () => void;
}) {
  if (wide && base) return null;
  return (
    <View style={styles.bar}>
      <Button
        style={styles.touch}
        variant="ghost"
        onPress={onBack}
        disabled={disabled}
        testID="profile-library-back"
      >
        {base ? "All agent profiles" : "Cancel"}
      </Button>
      {!base ? <Text style={styles.heading}>New agent profile</Text> : null}
    </View>
  );
}

/**
 * The detail fields are edited in line. Their form reopens when the saved profile is replaced
 * (a save or Load latest), never while typing: edits live in the draft, not in `base`.
 */
function useDetailsForm(draft: Draft, onEdit: (next: Draft) => void) {
  const { base } = draft;
  const open = () =>
    openProfileDetails(base, {
      ...profileForDraft(draft),
      provider: draft.models[0]?.provider ?? "",
    });
  const [details, setDetails] = useState(open);
  if (details.base !== base) setDetails(open());
  useEffect(
    () =>
      details.model.subscribe(() => {
        const fields = withDetailEdits(draft.fields, details);
        if (!equal(fields, draft.fields)) onEdit({ ...draft, fields });
      }),
    [details, draft, onEdit],
  );
  return details;
}

/** Make default sits beside Save changes, so every action on the profile is in one place. */
function EditorActions({
  dock,
  stale,
  existing,
  isDefault,
  disabled,
  canSave,
  dirty,
  onReload,
  onDiscard,
  onDefault,
  onSave,
}: {
  dock: boolean;
  stale: boolean;
  existing: boolean;
  isDefault: boolean;
  disabled: boolean;
  canSave: boolean;
  dirty: boolean;
  onReload: () => void;
  onDiscard: () => void;
  onDefault: () => void;
  onSave: () => void;
}) {
  return (
    <ActionFooter style={dock ? styles.footer : undefined}>
      {stale ? (
        <Button
          variant="outline"
          style={styles.touch}
          onPress={onReload}
          testID="profile-library-load-latest"
        >
          Load latest
        </Button>
      ) : null}
      {existing && isDefault ? <Text style={styles.badge}>Default</Text> : null}
      {existing && !isDefault ? (
        <Button
          style={styles.touch}
          onPress={onDefault}
          variant="outline"
          disabled={disabled || stale}
          testID="profile-library-make-default"
        >
          Make default
        </Button>
      ) : null}
      {existing && dirty && !stale ? (
        <Button
          style={styles.touch}
          onPress={onDiscard}
          variant="ghost"
          disabled={disabled}
          testID="profile-library-discard"
        >
          Discard
        </Button>
      ) : null}
      <Button
        style={styles.touch}
        testID="profile-library-save"
        onPress={onSave}
        disabled={!canSave}
      >
        Save changes
      </Button>
    </ActionFooter>
  );
}

function AgentProfileEditor({
  serverId,
  entries,
  typeOf,
  catalogFor,
  draft,
  step,
  disabled,
  wide,
  dock,
  isDefault,
  stale,
  message,
  workerName,
  workerCandidates,
  onEdit,
  onStep,
  onBack,
  onSave,
  onDiscard,
  onDefault,
  onReload,
}: {
  serverId: string;
  entries: readonly ProviderSnapshotEntry[] | undefined;
  typeOf: (provider: string) => string;
  catalogFor: PermissionCatalogFor;
  draft: Draft;
  step: Step;
  disabled: boolean;
  wide: boolean;
  dock: boolean;
  isDefault: boolean;
  stale: boolean;
  message?: string;
  workerName: (reference: string) => string | undefined;
  workerCandidates: (profile: AgentProfile) => AgentProfile[];
  onEdit: (next: Draft) => void;
  onStep: (next: Step) => void;
  onBack: () => void;
  onSave: () => void;
  onDiscard: () => void;
  onDefault: () => void;
  onReload: () => void;
}) {
  const { base, models } = draft;
  const profile = profileForDraft(draft);
  const details = useDetailsForm(draft, onEdit);
  const list = useRef<ScrollView>(null);
  const revealLast = useRef(false);
  const viewportHeight = useRef(0);
  const measureViewport = useCallback((event: LayoutChangeEvent) => {
    viewportHeight.current = event.nativeEvent.layout.height;
  }, []);
  const catalogs = useMemo(() => buildUnifiedProviderCatalogs(entries, typeOf), [entries, typeOf]);
  const accountFor = useCallback(
    (provider: string) =>
      resolveCatalogEntryForProvider(entries, provider, typeOf)?.provider ?? provider,
    [entries, typeOf],
  );
  const permissions = useMemo(
    () => permissionRowState(profile, models, typeOf, catalogFor),
    [profile, models, typeOf, catalogFor],
  );
  const rows = useMemo(() => {
    const active = base ? withProfileModels(base, models) : undefined;
    const seen = new Map<string, number>();
    return models.map((entry, index): FlowRow => {
      const catalog = findProviderCatalog(catalogs, entry.provider);
      const model = findCatalogModel(catalog, entry.model);
      const key = JSON.stringify([entry.provider, entry.model]);
      const count = seen.get(key) ?? 0;
      seen.set(key, count + 1);
      const provider = typeOf(entry.provider);
      const { runsAs, reason, mark } = permissionLineDisplay(
        permissions.lines[index],
        provider,
        providerDisplay(catalogs, provider).label,
        permissions.level,
        catalogFor(entry.provider),
      );
      const detail = [
        providerDisplay(catalogs, entry.provider).label,
        entry.thinkingOptionId ? effortDisplay(model, entry.thinkingOptionId).label : undefined,
        !wide ? runsAs : undefined,
        reason,
        mark,
      ];
      return {
        key: key + count,
        title: modelDisplay(catalog, entry.model).label,
        detail: detail.filter(Boolean).join(" · "),
        runsAs: wide ? runsAs : undefined,
        testID: `profile-model-${index}`,
        restriction: active
          ? removeModelBlocker(active, index, catalog?.label ?? entry.provider)
          : undefined,
      };
    });
  }, [base, models, catalogs, permissions, typeOf, catalogFor, wide]);
  const patch = useCallback(
    (fields: DraftFields) => {
      onEdit({ ...draft, fields: { ...draft.fields, ...fields } });
    },
    [draft, onEdit],
  );
  const setName = useCallback((name: string) => patch({ name }), [patch]);
  const setNodes = useCallback((nodeAccess: ProfileNodeAccess) => patch({ nodeAccess }), [patch]);
  const links = useMemo(() => workerLinks(profile), [profile]);
  const removeLink = useCallback(
    (reference: string) => patch(withoutWorkerLink(profile, reference)),
    [patch, profile],
  );
  const addLink = useCallback(
    (profileId: string) => patch(withWorkerLink(profile, profileId)),
    [patch, profile],
  );
  const setDelegation = useCallback(
    (allowed: boolean) => patch({ delegation: allowed ? "on" : "off" }),
    [patch],
  );
  const linkCandidates = useMemo(() => workerCandidates(profile), [workerCandidates, profile]);
  const freeChoice = useWorkerFreeChoice(serverId);
  const setLevel = useCallback(
    (permissionLevel: ProfilePermissionLevel) =>
      onEdit({
        ...draft,
        fields: { ...draft.fields, permissionLevel },
        models: linesForSave({ permissionLevel }, models, typeOf, catalogFor, true),
      }),
    [draft, models, typeOf, catalogFor, onEdit],
  );
  const cancel = useCallback(() => onStep(null), [onStep]);
  const add = useCallback(() => onStep(models.length), [onStep, models.length]);
  const done = useCallback(
    (entry: ProfileModelEntry) => {
      if (typeof step !== "number") return;
      const next = [...models];
      revealLast.current = step === models.length;
      next[step] = entry;
      onEdit({ ...draft, models: next });
      onStep(null);
    },
    [step, draft, models, onEdit, onStep],
  );
  const reveal = useCallback((event: LayoutChangeEvent) => {
    if (!revealLast.current) return;
    revealLast.current = false;
    const { y, height } = event.nativeEvent.layout;
    // The final Add row sits just below the new model. Only scroll when the list grows past the fold.
    const offset = y + height - viewportHeight.current;
    if (viewportHeight.current && offset > 0)
      list.current?.scrollTo({ y: offset, animated: false });
  }, []);
  const reorder = useCallback(
    async (from: number, to: number) => {
      onEdit({ ...draft, models: moveRow(models, from, to) });
      return true;
    },
    [draft, models, onEdit],
  );
  const remove = useCallback(
    async (index: number) => {
      const row = rows[index];
      if (!row || row.restriction || disabled) return;
      const approved = await confirmDialog({
        title: `Delete ${row.title}?`,
        message: `Remove ${row.title} (${row.detail}) from ${profile.name || "the new agent profile"} when you save changes? Existing threads keep their settings.`,
        cancelLabel: "Cancel",
        confirmLabel: "Delete model",
        destructive: true,
      });
      if (approved) onEdit({ ...draft, models: models.filter((_, i) => i !== index) });
    },
    [disabled, rows, models, draft, onEdit, profile.name],
  );
  const blocked = rows.find((_, index) => permissions.lines[index]?.kind === "cannot-run");
  const problem = profileProblem(profile.name, blocked?.title, models, Boolean(base));
  const dirty = hasEdits(draft);
  const actions = (
    <EditorActions
      dock={dock}
      stale={stale}
      existing={Boolean(base)}
      isDefault={isDefault}
      disabled={disabled}
      canSave={dirty && !disabled && !problem && !permissions.unknownLevel && !stale}
      dirty={dirty}
      onDiscard={onDiscard}
      onReload={onReload}
      onDefault={onDefault}
      onSave={onSave}
    />
  );
  return (
    <View style={styles.pane} testID="profile-library-editor">
      <ScrollView
        key={step ?? "main"}
        ref={list}
        onLayout={measureViewport}
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
        contentContainerStyle={dock ? styles.body : styles.inline}
      >
        {typeof step === "number" ? (
          <ModelTask
            serverId={serverId}
            accountFor={accountFor}
            catalogs={catalogs}
            models={models}
            index={step}
            onDone={done}
            onCancel={cancel}
            disabled={disabled}
          />
        ) : null}
        {step === null ? (
          <>
            <EditorBar base={base} wide={wide} disabled={disabled} onBack={onBack} />
            <Field label="Name">
              <FormTextInput
                initialValue={profile.name}
                onChangeText={setName}
                editable={!disabled}
                accessibilityLabel="Agent profile name"
                testID="flow-name"
              />
            </Field>
            <View style={styles.group} onLayout={reveal}>
              <Text style={styles.label} accessibilityRole="header">
                Models
              </Text>
              <FlowList
                rows={rows}
                showRunMode={wide}
                addLabel="Add model"
                addID="profile-library-add-model"
                disabled={disabled}
                onOpen={onStep}
                onMove={reorder}
                onAdd={add}
                onRemove={remove}
              />
            </View>
            <ProfilePermissionsRow state={permissions} onChange={setLevel} disabled={disabled} />
            <View style={styles.group}>
              <Text style={styles.label} accessibilityRole="header">
                Nodes
              </Text>
              <ProfileNodeAccessField
                serverId={serverId}
                value={profile.nodeAccess}
                onChange={setNodes}
                disabled={disabled}
              />
            </View>
            <WorkerLinksCard
              links={links}
              nameOf={workerName}
              candidates={linkCandidates}
              emptyListSaved={profile.workerProfileIds !== undefined}
              freeChoice={freeChoice}
              delegationOff={profile.delegation === "off"}
              disabled={disabled}
              onDelegationChange={setDelegation}
              onAdd={addLink}
              onRemove={removeLink}
            />
            <ProfileDetailsSections
              key={details.id}
              serverId={serverId}
              provider={models[0]?.provider ?? ""}
              form={details}
              disabled={disabled}
            />
            <ProfileAvailabilitySection form={details} />
            {problem ? <Text style={settingsStyles.rowHint}>{problem}</Text> : null}
            {stale ? (
              <Text accessibilityRole="alert" style={settingsStyles.rowError}>
                Someone changed the saved agent profile. Load the latest version before saving.
              </Text>
            ) : null}
            {message ? (
              <Text accessibilityRole="alert" style={settingsStyles.rowError}>
                {message}
              </Text>
            ) : null}
            {!dock ? actions : null}
          </>
        ) : null}
      </ScrollView>
      {dock && step === null ? actions : null}
    </View>
  );
}

/** How far the frame sits below the top of its settings section, on web. */
function useSpaceAboveFrame(): [(node: unknown) => void, number] {
  const [above, setAbove] = useState(0);
  const [frame, setFrame] = useState<HTMLElement | null>(null);
  const ref = useCallback((node: unknown) => {
    if (isWeb) setFrame(node instanceof HTMLElement ? node : null);
  }, []);
  useEffect(() => {
    const section = frame?.closest('[id^="settings-page-section-"]');
    if (!frame || !section) return;
    const measure = () =>
      setAbove(
        Math.max(0, frame.getBoundingClientRect().top - section.getBoundingClientRect().top),
      );
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(section);
    return () => observer.disconnect();
  }, [frame]);
  return [ref, above];
}

function useFlowBounds() {
  const layout = useCombinedSettings();
  const viewport = useWindowDimensions();
  return {
    wide: layout ? layout.width >= PROFILE_SPLIT : viewport.width >= 900,
    height: layout?.height ?? viewport.height,
  };
}

/** An account's provider type, from the daemon's account settings. */
function useProviderTypeOf(serverId: string): (provider: string) => string {
  const { config } = useDaemonConfig(serverId);
  return useCallback(
    (provider: string) => {
      try {
        return resolveProviderType(provider, config?.providers ?? {});
      } catch {
        // A loop in the account settings: show the account as its own type, as the daemon does.
        return provider;
      }
    },
    [config],
  );
}

export function ProfileLibraryEditor({
  serverId,
  library,
  revision,
  save,
  unlink,
  preserveWorkerSettings,
  reassign,
}: Props) {
  const { entries } = useProvidersSnapshot(serverId, { cwd: null });
  const typeOf = useProviderTypeOf(serverId);
  const catalogFor = useCallback<PermissionCatalogFor>(
    (provider) => resolveCatalogEntryForProvider(entries, provider, typeOf),
    [entries, typeOf],
  );
  const { wide, height: pageHeight } = useFlowBounds();
  const [frameRef, above] = useSpaceAboveFrame();
  // The frame starts under its section's title, so it gives that room back to end at the bottom
  // of the page, where Save changes stays in view.
  const height = Math.max(pageHeight - above, 320);
  const frame = useMemo(() => [styles.frame, { height }], [height]);
  const [draft, setDraft] = useState<Draft | undefined>(() =>
    wide && library.profiles[0] ? edit(library.profiles[0]) : undefined,
  );
  const [step, setStep] = useState<Step>(null);
  const [query, setQuery] = useState("");
  const [message, setMessage] = useState<string>();
  const [saving, setSaving] = useState(false);
  const toast = useOptionalToast();
  const pending = useRef(false);
  const { status } = useOwnerAccess();
  const locked = status === "locked" || status === "checking";
  const selected = draft?.base;
  const current = selected ? findProfile(library, selected.id) : undefined;
  const stale = !!selected && !same(selected, current);
  const unsaved = step !== null || Boolean(draft && hasEdits(draft));
  const visibleList = wide || !draft;

  useEffect(() => {
    if (!draft && wide && library.profiles[0]) setDraft(edit(library.profiles[0]));
    else if (stale && !unsaved) setDraft(current ? edit(current) : undefined);
  }, [current, draft, library, stale, unsaved, wide]);

  const changeStep = useCallback((next: Step) => {
    setMessage(undefined);
    setStep(next);
  }, []);
  const change = useCallback(
    async (next?: Draft) => {
      if (
        unsaved &&
        !(await confirmDialog({
          title: `Discard changes to ${draft?.fields.name || selected?.name || "the new agent profile"}?`,
          message: "Unsaved changes will be lost.",
          cancelLabel: "Cancel",
          confirmLabel: "Discard changes",
          destructive: true,
        }))
      )
        return;
      changeStep(null);
      setDraft(next);
    },
    [draft, selected, unsaved, changeStep],
  );
  // The list shows the profiles that match the search; its positions map back to the library's.
  const shown = useMemo(() => matchingProfiles(library.profiles, query), [library, query]);
  const searchable = library.profiles.length > 4;
  const open = useCallback(
    (row: number) => {
      const profile = library.profiles[shown[row] ?? -1];
      if (profile && profile.id !== selected?.id) void change(edit(profile));
    },
    [change, library, selected, shown],
  );
  // Discard is its own confirmation: it puts the saved profile back without asking again.
  const discard = useCallback(() => {
    if (!draft || !current) return;
    changeStep(null);
    setDraft({ ...edit(current), discards: (draft.discards ?? 0) + 1 });
  }, [draft, current, changeStep]);
  const workerName = useCallback(
    (reference: string) => workerLinkTarget(library, reference)?.name,
    [library],
  );
  const workerCandidates = useCallback(
    (profile: AgentProfile) => workerLinkCandidates(library, profile),
    [library],
  );
  const add = useCallback(() => void change(edit()), [change]);
  const back = useCallback(() => void change(), [change]);
  const reload = useCallback(
    () => void change(current ? edit(current) : undefined),
    [change, current],
  );

  // Keep the same revision through preview, confirmation and commit. Never replay on conflict.
  const write = useCallback(
    async (operation: () => Promise<boolean>) => {
      if (pending.current || locked) return false;
      pending.current = true;
      setSaving(true);
      setMessage(undefined);
      try {
        return await operation();
      } catch (error) {
        const text =
          error instanceof ProfileLibraryChanged
            ? "Agent profiles changed elsewhere. Review the current list and try again."
            : toErrorMessage(error);
        // A failed save is reported in a toast; the page keeps it only where no toast can show.
        if (toast) toast.error(text);
        else setMessage(text);
        return false;
      } finally {
        pending.current = false;
        setSaving(false);
      }
    },
    [locked, toast],
  );
  const saveDraft = useCallback(
    () =>
      void write(async () => {
        if (!draft || stale) return false;
        const { fields, models } = draft;
        const name = profileForDraft(draft).name.trim();
        const created = current
          ? undefined
          : createUnifiedProfile(library, draft.workflow, { name, models });
        const source = created ? findProfile(created.library, created.id) : current;
        if (!source) return false;
        const merged: AgentProfile = { ...source, ...fields, name };
        // Unleveled drafts keep their saved modes. A leveled profile preserves valid tighter
        // modes and repairs a wider mode saved by an older writer before storing it again.
        const lines = linesForSave(merged, models, typeOf, catalogFor);
        const next = withProfileModels(merged, lines);
        // Removing a worker link is a worker edit, which the Host otherwise puts back.
        const result = await save(
          revision,
          replaceProfile(created?.library ?? library, next),
          preserveWorkerSettings && fields.workerProfileIds === undefined,
        );
        setDraft(edit(findProfile(result.profileLibrary ?? library, next.id) ?? next));
        return true;
      }),
    [
      draft,
      current,
      library,
      revision,
      save,
      preserveWorkerSettings,
      stale,
      write,
      typeOf,
      catalogFor,
    ],
  );
  const makePrimary = useCallback(
    () =>
      void write(async () => {
        if (!selected) return false;
        await save(revision, makeDefault(library, selected.id), preserveWorkerSettings);
        return true;
      }),
    [selected, library, revision, save, preserveWorkerSettings, write],
  );
  const reorder = useCallback(
    (from: number, to: number) =>
      write(async () => {
        await save(
          revision,
          { ...library, profiles: moveRow(library.profiles, from, to) },
          preserveWorkerSettings,
        );
        return true;
      }),
    [write, revision, library, save, preserveWorkerSettings],
  );
  const closeDeleted = useCallback(
    (id: string) => {
      if (selected?.id !== id) return;
      setDraft(undefined);
      changeStep(null);
    },
    [selected, changeStep],
  );
  const deletion = useProfileDeletion({
    library,
    revision,
    unlink,
    reassign,
    write,
    busy: saving,
    unsaved,
    selected,
    onDeleted: closeDeleted,
  });
  const restrictions = useMemo(
    () =>
      library.profiles.map((profile) => {
        // The one profile left stays: new threads need a profile to start with.
        if (library.profiles.length === 1) return "Keep at least one agent profile.";
        const incoming = unlink ? [] : linkedProfiles(library, profile);
        return incoming.length
          ? `${profile.name} is linked from ${incoming.join(", ")}. The current server cannot remove the link.`
          : undefined;
      }),
    [library, unlink],
  );
  const remove = useCallback(
    async (row: number) => {
      const index = shown[row] ?? -1;
      const target = library.profiles[index];
      if (!target || restrictions[index]) return;
      if (deletion.ask(target)) return;
      await write(async () => {
        const impact = await unlink?.preview(target.id, revision);
        const next = impact ? undefined : deleteProfile(library, target.id);
        const effects = impact ? deletionDetails(impact) : legacyEffects(library, target, next);
        const linked = Boolean(
          impact &&
          (impact.affected.length ||
            impact.outgoingHelpers?.length ||
            impact.providerDefaults.length),
        );
        const approved = await deletionPrompt(
          impact?.target.name ?? target.name,
          effects,
          unsaved && selected?.id === target.id,
          linked,
        );
        if (!approved) return false;
        if (impact && unlink) await unlink.remove(impact);
        else if (next) await save(revision, next);
        if (selected?.id === target.id) {
          setDraft(undefined);
          changeStep(null);
        }
        return true;
      });
    },
    [
      library,
      revision,
      unlink,
      deletion,
      restrictions,
      save,
      write,
      selected,
      unsaved,
      changeStep,
      shown,
    ],
  );
  const catalogs = useMemo(() => buildUnifiedProviderCatalogs(entries, typeOf), [entries, typeOf]);
  const edited = isEdited(draft);
  const rows = useMemo(
    () =>
      shown.map((index): FlowRow => {
        const profile = library.profiles[index]!;
        const models = profileModels(profile);
        const first = models[0];
        const level = profile.permissionLevel as keyof typeof PERMISSION_LEVEL_WORDS | undefined;
        const detail = [
          library.defaultProfileId === profile.id ? "Default" : undefined,
          first
            ? modelDisplay(findProviderCatalog(catalogs, first.provider), first.model).label
            : undefined,
          models.length > 1 ? `+${models.length - 1} more` : undefined,
          level ? PERMISSION_LEVEL_WORDS[level]?.label : undefined,
        ];
        const isSelected = profile.id === selected?.id;
        return {
          key: profile.id,
          title: profile.name,
          detail: detail.filter(Boolean).join(" · "),
          testID: `profile-library-row-${profile.id}`,
          restriction: restrictions[index],
          selected: isSelected,
          leading: (
            <ProfileLeadGlyph
              icon={profile.icon}
              color={profile.color}
              providerId={first?.provider ?? profile.provider}
              serverId={serverId}
            />
          ),
          mark: isSelected && edited ? "Unsaved changes" : undefined,
        };
      }),
    [library, shown, restrictions, selected, catalogs, edited, serverId],
  );

  if (locked)
    return <Text style={settingsStyles.rowHint}>Unlock Settings to edit agent profiles.</Text>;
  return (
    <View ref={frameRef} testID="profile-library" style={frame}>
      {visibleList ? (
        <ScrollView
          testID="profile-library-list"
          style={wide ? styles.rail : styles.pane}
          contentContainerStyle={styles.list}
          keyboardShouldPersistTaps="handled"
        >
          <Text accessibilityRole="header" style={styles.heading}>
            Agent profiles
          </Text>
          <ProfileSearch shown={searchable} onChange={setQuery} />
          <FlowList
            rows={rows}
            addLabel="Add agent profile"
            addID="profile-library-add-profile"
            disabled={saving}
            reorderable={shown.length === library.profiles.length}
            onOpen={open}
            onAdd={add}
            onMove={reorder}
            onRemove={remove}
          />
          <ProfileSearch shown={searchable && rows.length === 0} />
          {message && (!draft || wide) ? (
            <Text accessibilityRole="alert" style={settingsStyles.rowError}>
              {message}
            </Text>
          ) : null}
        </ScrollView>
      ) : null}
      {draft ? (
        <AgentProfileEditor
          key={formKey(draft)}
          serverId={serverId}
          entries={entries}
          typeOf={typeOf}
          catalogFor={catalogFor}
          draft={draft}
          step={step}
          onEdit={setDraft}
          onStep={changeStep}
          wide={wide}
          dock={wide && height >= 450}
          disabled={saving}
          message={wide ? undefined : message}
          isDefault={!!selected && library.defaultProfileId === selected.id}
          stale={stale}
          onBack={back}
          onReload={reload}
          onDiscard={discard}
          workerName={workerName}
          workerCandidates={workerCandidates}
          onDefault={makePrimary}
          onSave={saveDraft}
        />
      ) : null}
      {deletion.dialog}
    </View>
  );
}

const styles = StyleSheet.create((theme) => {
  const body = { padding: theme.spacing[4], gap: theme.spacing[4] };
  return {
    frame: { flexDirection: "row", minHeight: 0, minWidth: 0 },
    pane: { flex: 1, minHeight: 0, minWidth: 0 },
    rail: {
      width: PROFILE_LIST,
      flexGrow: 0,
      flexShrink: 0,
      borderRightColor: theme.colors.border,
      borderRightWidth: 1,
    },
    list: { padding: theme.spacing[3], gap: theme.spacing[3], paddingBottom: theme.spacing[8] * 4 },
    body,
    inline: { ...body, paddingBottom: theme.spacing[8] * 4 },
    heading: {
      color: theme.colors.foreground,
      fontSize: theme.fontSize.lg,
      fontWeight: theme.fontWeight.medium,
    },
    // Matches a form field's label, so Models and Nodes read like Name and Permissions.
    label: {
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.base,
      fontWeight: theme.fontWeight.normal,
    },
    bar: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: theme.spacing[2],
      flexWrap: "wrap",
    },
    group: { gap: theme.spacing[2] },
    badge: {
      color: theme.colors.accentText ?? theme.colors.accent,
      fontSize: theme.fontSize.sm,
      fontWeight: theme.fontWeight.medium,
    },
    touch: { minHeight: 44 },
    footer: {
      paddingHorizontal: theme.spacing[4],
      paddingBottom: theme.spacing[3],
      borderTopWidth: 1,
      borderTopColor: theme.colors.border,
    },
  };
});
