import { useCallback, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { z } from "zod";
import { resolveProviderType } from "@getpaseo/protocol/provider-preferences";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { SettingsSelect } from "@/components/settings";
import { ActionFooter } from "@/components/ui/action-footer";
import { Button } from "@/components/ui/button";
import { FormTextInput } from "@/components/ui/form-field";
import type { EditingTextInputHandle } from "@/components/ui/text-input";
import { OwnerUnlockDialog } from "@/components/settings/owner-lock";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { useOwnerAccess } from "@/execution-installation/owner-access";
import { requestInstallationOwner } from "@/execution-installation/client";
import {
  installationHostServerId,
  readExecutionInstallation,
} from "@/execution-installation/policy";
import { isWeb } from "@/constants/platform";
import { openExternalUrl } from "@/utils/open-external-url";
import {
  FACTORY_CONFIG_PATH,
  FactoryConfigV1Schema,
  InstallationSchema,
  type FactoryPresence,
  factoryLeanConfigRead,
  factoryLeanConfigPropose,
} from "../../../../../../plugins/factory/shared/lean";
import { editPolicy, parsePolicy, policyDiff } from "./policy-model";

type Policy = ReturnType<typeof factoryLeanConfigRead.output.parse>;
interface PolicyEditorProps {
  serverId: string;
  projectId: string;
  policy: Policy;
  readFailed: boolean;
  presence: FactoryPresence[] | undefined;
}

function canPropose(serverId: string, policy: Policy) {
  return (
    isWeb &&
    installationHostServerId(readExecutionInstallation()) === serverId &&
    policy.proposalMode === "app" &&
    !!policy.commit
  );
}

export function FactoryPolicyEditor(props: PolicyEditorProps) {
  const { serverId, policy, readFailed } = props;
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  const edit = useCallback(() => setEditing(true), []);
  const close = useCallback(() => setEditing(false), []);
  const github = useCallback(() => {
    if (policy.repository && policy.defaultBranch)
      void openExternalUrl(
        `https://github.com/${policy.repository}/edit/${encodeURIComponent(
          policy.defaultBranch,
        )}/${FACTORY_CONFIG_PATH}`,
      );
  }, [policy.repository, policy.defaultBranch]);
  if (editing) return <PolicyForm {...props} onClose={close} />;
  if (!policy.repository || !policy.defaultBranch || policy.file === null || readFailed)
    return null;
  if (!canPropose(serverId, policy))
    return (
      <Button variant="outline" onPress={github}>
        {t("factorySetup.openGitHubEditor")}
      </Button>
    );
  return (
    <Button onPress={edit} variant="outline">
      {t("projectFactory.lean.editPolicy")}
    </Button>
  );
}

function PolicyForm({
  serverId,
  projectId,
  policy,
  readFailed,
  presence,
  onClose,
}: PolicyEditorProps & { onClose: () => void }) {
  const { t } = useTranslation();
  const access = useOwnerAccess();
  const client = useQueryClient();
  const [unlock, setUnlock] = useState(false);
  const closeUnlock = useCallback(() => setUnlock(false), []);
  const openUnlock = useCallback(() => setUnlock(true), []);
  // A refetch may change the repository head while the owner is typing. Preserve the draft
  // and its original comparison, but never send those edits against a different base.
  const [base] = useState(policy);
  const original = base.file ?? "";
  const [draft, setDraft] = useState(original);
  const input = useRef<EditingTextInputHandle>(null);
  const stale =
    readFailed ||
    !canPropose(serverId, policy) ||
    base.commit !== policy.commit ||
    base.repository !== policy.repository ||
    base.defaultBranch !== policy.defaultBranch ||
    base.file !== policy.file;
  const initialFields = useMemo(() => parsePolicy(original), [original]);
  const fields = useMemo(() => parsePolicy(draft), [draft]);
  const changes = useMemo(
    () =>
      policyDiff(original, draft).map((line, position) => ({
        kind: line.kind,
        text: line.text,
        key: line.kind + position,
      })),
    [original, draft],
  );
  const [editFailed, setEditFailed] = useState(false);
  const proposing = useRef(false);
  const save = useMutation({
    networkMode: "always",
    retry: false,
    mutationFn: async (content: string) => {
      if (stale || !base.commit || !base.defaultBranch || !base.repository || base.file === null)
        throw new Error(t("projectFactory.lean.policyStale"));
      if (!canPropose(serverId, policy) || access.status !== "unlocked")
        throw new Error(t("factorySetup.unlockOwner"));
      FactoryConfigV1Schema.parse(JSON.parse(content));
      const { output } = z.object({ output: factoryLeanConfigPropose.output }).parse(
        await requestInstallationOwner("factory/lean", "", {
          method: factoryLeanConfigPropose.name,
          input: {
            projectId,
            repository: base.repository,
            defaultBranch: base.defaultBranch,
            baseCommit: base.commit,
            content,
          },
        }),
      );
      if ("refused" in output) throw new Error(output.refused);
      return output;
    },
    onError: () => {
      // The default branch may have advanced. Keep the draft while the parent reloads the base.
      void client.invalidateQueries({ queryKey: ["factoryLeanConfig", serverId, projectId] });
    },
    onSettled: () => {
      proposing.current = false;
    },
  });
  const locked = save.isPending || save.isSuccess;
  const change = useCallback(
    (text: string) => {
      if (locked) return;
      if (save.isError) save.reset();
      setEditFailed(false);
      setDraft(text);
    },
    [locked, save],
  );
  const choose = useCallback(
    (edit: Parameters<typeof editPolicy>[1]) => {
      if (locked || stale) return;
      try {
        const next = editPolicy(input.current?.getText() ?? draft, edit);
        input.current?.replaceText(next);
        change(next);
      } catch {
        setEditFailed(true);
      }
    },
    [change, draft, locked, stale],
  );
  const close = useCallback(() => {
    if (!save.isPending) onClose();
  }, [onClose, save.isPending]);
  const disabled = locked || stale || !fields || editFailed || !changes.length;
  const propose = useCallback(() => {
    if (disabled || proposing.current) return;
    // Do not send a late input event that the comparison has not yet shown.
    const current = input.current?.getText() ?? draft;
    if (current !== draft) {
      change(current);
      return;
    }
    proposing.current = true;
    save.mutate(draft);
  }, [disabled, draft, change, save]);
  const review = useCallback(() => {
    if (save.data) void openExternalUrl(save.data.url);
  }, [save.data]);
  const header = useMemo(
    () => ({ title: t("projectFactory.lean.editPolicy"), closeBusy: save.isPending }),
    [save.isPending, t],
  );
  const footer = useMemo(
    () => (
      <ActionFooter>
        <Button variant="ghost" onPress={close} disabled={save.isPending}>
          {t("common.actions.close")}
        </Button>
        {save.data ? (
          <Button onPress={review}>
            {t("factorySetup.reviewProposal", { number: save.data.pullRequest })}
          </Button>
        ) : null}
        {!save.data && access.status === "unlocked" ? (
          <Button onPress={propose} disabled={disabled} testID="factory-lean-config-propose">
            {t(save.isPending ? "factorySetup.proposing" : "projectFactory.lean.proposePolicy")}
          </Button>
        ) : null}
        {!save.data && access.status !== "unlocked" ? (
          <Button variant="outline" onPress={openUnlock} disabled={stale || locked}>
            {t("projectFactory.lean.privateFollowUps.unlock")}
          </Button>
        ) : null}
      </ActionFooter>
    ),
    [
      access.status,
      close,
      disabled,
      locked,
      openUnlock,
      propose,
      review,
      save.data,
      save.isPending,
      stale,
      t,
    ],
  );
  return (
    <>
      <AdaptiveModalSheet
        compactFullScreen
        visible
        onClose={close}
        header={header}
        footer={footer}
        desktopMaxWidth={720}
      >
        <View style={styles.editor} testID="factory-lean-config">
          <Text style={styles.text}>
            {t("projectFactory.lean.policyScope", { branch: base.defaultBranch })}
          </Text>
          {stale && !save.data ? (
            <Text accessibilityRole="alert" style={styles.error}>
              {t("projectFactory.lean.policyStale")}
            </Text>
          ) : null}
          <PolicyFields
            serverId={serverId}
            installations={policy.installations}
            presence={presence}
            fields={fields}
            initialFields={initialFields}
            disabled={locked || stale || !fields}
            onEdit={choose}
          />
          <FormTextInput
            ref={input}
            initialValue={original}
            onChangeText={change}
            multiline
            autoCapitalize="none"
            autoCorrect={false}
            editable={!locked}
            accessibilityLabel={FACTORY_CONFIG_PATH}
            style={styles.input}
          />
          {!fields || editFailed ? (
            <Text accessibilityRole="alert" style={styles.error}>
              {t("projectFactory.lean.policyInvalid")}
            </Text>
          ) : null}
          {changes.length ? (
            <View testID="factory-lean-config-diff">
              <Text style={styles.text}>{t("projectFactory.lean.policyChanges")}</Text>
              {changes.map((line) => (
                <Text
                  key={line.key}
                  selectable
                  style={line.kind === "add" ? styles.added : styles.removed}
                >
                  {`${line.kind === "add" ? "+" : "-"} ${line.text}`}
                </Text>
              ))}
            </View>
          ) : null}
          {save.error ? (
            <Text accessibilityRole="alert" style={styles.error}>
              {save.error.message}
            </Text>
          ) : null}
        </View>
      </AdaptiveModalSheet>
      <OwnerUnlockDialog visible={unlock} onClose={closeUnlock} />
    </>
  );
}

function PolicyFields({
  serverId,
  installations,
  presence,
  fields,
  initialFields,
  disabled,
  onEdit,
}: {
  serverId: string;
  installations: Policy["installations"];
  presence: FactoryPresence[] | undefined;
  fields: ReturnType<typeof parsePolicy>;
  initialFields: ReturnType<typeof parsePolicy>;
  disabled: boolean;
  onEdit: (edit: Parameters<typeof editPolicy>[1]) => void;
}) {
  const { t } = useTranslation();
  const machines =
    fields?.roster ??
    machineChoices(installations, presence, initialFields?.primary, fields?.primary);
  const types = useProviderTypes(serverId, fields?.host === true);
  const providers = Array.from(types, (value) => ({ value, label: value }));
  const current = fields?.builderProvider;
  if (current && !types.has(current)) {
    providers.push({
      value: current,
      label: t("projectFactory.lean.policyUnavailable", { name: current }),
    });
  }
  const setPrimary = useCallback((primary: string) => onEdit({ primary }), [onEdit]);
  const setProvider = useCallback(
    (builderProvider: string) => onEdit({ builderProvider }),
    [onEdit],
  );
  return (
    <>
      <SettingsSelect
        label={t("projectFactory.lean.policyPrimary")}
        hint={t("projectFactory.lean.policyPrimaryHint")}
        value={fields?.primary ?? t("common.actions.select")}
        options={machines}
        onValueChange={setPrimary}
        disabled={disabled || machines.length === 0}
      />
      <SettingsSelect
        label={t("projectFactory.lean.policyBuilder")}
        hint={t(
          fields?.scratch
            ? "projectFactory.lean.policyScratch"
            : "projectFactory.lean.policyBuilderHint",
        )}
        value={current ?? t("common.actions.select")}
        options={providers}
        onValueChange={setProvider}
        disabled={disabled || fields?.scratch || types.size === 0}
      />
    </>
  );
}

// Config reads may list only this Host. Presence supplies the other machines in this Factory.
function machineChoices(
  installations: Policy["installations"],
  presence: FactoryPresence[] | undefined,
  ...selected: (string | null | undefined)[]
) {
  const names = new Map<string, string>();
  for (const { id, friendlyName } of installations) {
    if (InstallationSchema.safeParse(id).success) names.set(id, friendlyName || id);
  }
  for (const machine of presence ?? []) {
    const id = machine.installation;
    if (
      machine.mode !== "lean" ||
      machine.factory === "off" ||
      !InstallationSchema.safeParse(id).success
    )
      continue;
    names.set(id, machine.friendlyName || names.get(id) || id);
  }
  for (const id of selected) {
    if (id && !names.has(id)) names.set(id, id);
  }
  return Array.from(names, ([value, label]) => ({ value, label }));
}

function useProviderTypes(serverId: string, host: boolean) {
  const { config } = useDaemonConfig(serverId);
  const { entries } = useProvidersSnapshot(serverId, { cwd: null });
  const types = new Set<string>();
  // Only provider types belong in the shared policy. Wait for ancestry before resolving
  // account-specific ids and skip malformed inheritance chains.
  if (config)
    for (const entry of entries ?? []) {
      if (!entry.enabled || entry.status === "unavailable") continue;
      try {
        const provider = resolveProviderType(entry.provider, config.providers ?? {});
        if (!host || provider === "codex") types.add(provider);
      } catch {
        continue;
      }
    }
  return types;
}

const styles = StyleSheet.create((theme) => ({
  editor: { padding: theme.spacing[3], gap: theme.spacing[2] },
  input: {
    minHeight: 220,
    maxHeight: 420,
    textAlignVertical: "top",
    fontFamily: theme.fontFamily.mono,
  },
  text: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  error: { color: theme.colors.statusDanger },
  added: {
    color: theme.colors.diffAddition,
    fontSize: theme.fontSize.sm,
    fontFamily: theme.fontFamily.mono,
  },
  removed: {
    color: theme.colors.diffDeletion,
    fontSize: theme.fontSize.sm,
    fontFamily: theme.fontFamily.mono,
  },
}));
