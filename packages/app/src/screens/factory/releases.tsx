import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { SettingsCard, SettingsRow } from "@/components/settings";
import { ActionFooter, ActionFooterLeading } from "@/components/ui/action-footer";
import { Button } from "@/components/ui/button";
import { LinkedText } from "@/components/ui/linked-text";
import { ExternalLink } from "@/components/ui/external-link";
import { useToast } from "@/contexts/toast-context";
import { useFetchQuery } from "@/data/query";
import { requestInstallationOwner } from "@/execution-installation/client";
import { useInstallationOwnerAccess } from "@/execution-installation/panel";
import {
  installationHostServerId,
  readExecutionInstallation,
} from "@/execution-installation/policy";
import type { FactoryReleaseEvent } from "../../../../../plugins/factory/shared/lean";
import { Panel } from "./overview-kit";
import type { FactoryInvoke } from "./queue";
import {
  afterRecipeGrantError,
  afterResolveError,
  approveRecipeGrant,
  holdLeanBeta,
  inspectRecipeGrant,
  loadLeanReleases,
  recipeText,
  releaseAction,
  resolveLeanDelivery,
  submitLeanRelease,
  type DeliveryResolveAction,
  type DeliveryResolveFailure,
  type RecipeGrantFailure,
  type RecipePreview,
  type ReleaseAction,
} from "./releases-model";
import { pollingInterval } from "@/runtime/polling";

interface LeanReleasesProps {
  serverId: string;
  projectId: string;
  invoke: FactoryInvoke;
}

export function LeanReleases({ serverId, projectId, invoke }: LeanReleasesProps) {
  const { t } = useTranslation();
  const toast = useToast();
  const owner = useInstallationOwnerAccess();
  const ownerHost = installationHostServerId(readExecutionInstallation()) === serverId;
  const [selected, select] = useState<ReleaseAction | null>(null);
  const releases = useFetchQuery({
    dataShape: "value",
    staleTimeMs: 30_000,
    queryKey: ["factoryLeanReleases", serverId, projectId],
    queryFn: () => loadLeanReleases(invoke, projectId),
    refetchInterval: pollingInterval({ activeMs: 60_000, idleMs: 300_000 }),
  });
  const history = releases.data;
  const ready = ownerHost && history?.actionsReady === true;
  const canAct = ready && owner.status === "unlocked";
  const blockedReason = ready
    ? t("projectFactory.releases.unlock")
    : t("projectFactory.releases.unavailable");

  const submit = useMutation({
    mutationFn: async (action: ReleaseAction) => {
      if (!canAct) throw new Error(blockedReason);
      const words = t(`projectFactory.releases.${action.kind}.confirm`, {
        version: action.event.version,
      });
      await submitLeanRelease(requestInstallationOwner, projectId, action, words);
    },
    onSuccess: (_result, action) => {
      select(null);
      toast.show(
        t(`projectFactory.releases.${action.kind}.queued`, { version: action.event.version }),
        { variant: "success" },
      );
      void releases.refetch();
    },
  });
  const { isPending, reset, mutate } = submit;
  const { refetch } = releases;
  const close = useCallback(() => {
    if (isPending) return;
    reset();
    select(null);
  }, [isPending, reset]);
  const confirm = useCallback(() => {
    if (selected) mutate(selected);
  }, [mutate, selected]);
  const retry = useCallback(() => void refetch(), [refetch]);
  if (!history || releases.error) {
    return (
      <Panel title={t("projectFactory.releases.title")}>
        {releases.error ? (
          <View>
            <Text style={styles.text} accessibilityRole="alert">
              {releases.error.message}
            </Text>
            <Button disabled={releases.isFetching} onPress={retry}>
              {t("common.actions.retry")}
            </Button>
          </View>
        ) : (
          <Text style={styles.text}>{t("projectFactory.loading")}</Text>
        )}
      </Panel>
    );
  }

  return (
    <View style={styles.panels}>
      {history.pendingBeta ? (
        <PendingBeta
          key={JSON.stringify([serverId, projectId, history.pendingBeta.eventId])}
          serverId={serverId}
          projectId={projectId}
          beta={history.pendingBeta}
          ready={ready}
        />
      ) : null}
      <Panel title={t("projectFactory.releases.production")}>
        <SettingsCard>
          {history.production ? (
            <ReleaseRow event={history.production} />
          ) : (
            <SettingsRow label={t("projectFactory.releases.noProduction")} />
          )}
        </SettingsCard>
      </Panel>
      {history.deliveryRecovery ? <DeliveryRecovery detail={history.deliveryRecovery} /> : null}
      {history.failedDelivery ? (
        <StoppedDelivery
          key={history.failedDelivery.jobId}
          projectId={projectId}
          failure={history.failedDelivery}
          canAct={canAct}
          blockedReason={blockedReason}
          onSettled={retry}
        />
      ) : null}
      {ownerHost && history.recipeGrantReady ? (
        <RecipeGrant
          key={`${serverId}:${projectId}`}
          projectId={projectId}
          canAct={owner.status === "unlocked"}
          onApproved={retry}
        />
      ) : null}
      <Panel title={t("projectFactory.releases.title")}>
        {!canAct ? <Text style={styles.text}>{blockedReason}</Text> : null}
        {history.recipe.error ? <Text style={styles.text}>{history.recipe.error}</Text> : null}
        <SettingsCard>
          {history.events.length === 0 ? (
            <SettingsRow label={t("projectFactory.releases.empty")} />
          ) : null}
          {history.events
            .filter((event) => event.id !== history.production?.id)
            .map((event) => {
              const action = releaseAction(event, history.production, history.productionBetaAt);
              return (
                <ReleaseHistoryRow
                  key={event.id}
                  event={event}
                  action={action}
                  canAct={canAct && !isPending}
                  onSelect={select}
                />
              );
            })}
        </SettingsCard>
      </Panel>
      <Panel title={t("projectFactory.releases.previews")}>
        <SettingsCard>
          {history.previews.length === 0 ? (
            <SettingsRow label={t("projectFactory.releases.noPreviews")} />
          ) : null}
          {history.previews.map((preview) => (
            <SettingsRow
              key={`${preview.workspaceId}:${preview.title}`}
              label={preview.title}
              hint={preview.state}
            >
              {preview.url ? (
                <ExternalLink href={preview.url}>{t("projectFactory.releases.open")}</ExternalLink>
              ) : null}
            </SettingsRow>
          ))}
        </SettingsCard>
      </Panel>
      <ReleaseConfirmation
        selected={selected}
        canAct={canAct}
        pending={isPending}
        error={submit.error}
        onClose={close}
        onConfirm={confirm}
      />
    </View>
  );
}

function PendingBeta({
  serverId,
  projectId,
  beta,
  ready,
}: {
  serverId: string;
  projectId: string;
  beta: NonNullable<Awaited<ReturnType<typeof loadLeanReleases>>["pendingBeta"]>;
  ready: boolean;
}) {
  const { t, i18n } = useTranslation();
  const owner = useInstallationOwnerAccess();
  const client = useQueryClient();
  const toast = useToast();
  const canHold = ready && owner.status === "unlocked" && !beta.held;
  const [confirming, setConfirming] = useState(false);
  const [problem, setProblem] = useState<DeliveryResolveFailure | null>(null);
  const hold = useMutation({
    mutationFn: async () => {
      if (!canHold) throw new Error("Beta hold is unavailable.");
      await holdLeanBeta(requestInstallationOwner, projectId, beta.eventId);
    },
    // A time-sensitive cancellation must not queue for a later owner session.
    networkMode: "always",
    retry: false,
    onMutate: () => setProblem(null),
    onSuccess: () => {
      toast.show(t("projectFactory.lean.betaCancelled"), { variant: "success" });
    },
    onError: (error) => setProblem(afterResolveError(error, owner)),
    onSettled: () => {
      setConfirming(false);
      void client.invalidateQueries({ queryKey: ["factoryLeanView", serverId, projectId] });
      void client.invalidateQueries({ queryKey: ["factoryLeanReleases", serverId, projectId] });
    },
  });
  const { mutate, isPending, isSuccess } = hold;
  useEffect(() => {
    if (!canHold) setConfirming(false);
  }, [canHold]);
  const press = useCallback(() => {
    if (!canHold || isPending || isSuccess) return;
    if (confirming) mutate();
    else setConfirming(true);
  }, [canHold, confirming, isPending, isSuccess, mutate]);
  const back = useCallback(() => setConfirming(false), []);

  let notice: string | null = null;
  if (problem?.kind === "refused") notice = problem.message;
  else if (problem) notice = t(`projectFactory.releases.stopped.${problem.kind}`);
  else if (!ready) notice = t("projectFactory.releases.unavailable");
  else if (!canHold) notice = t("projectFactory.lean.unlockBeta");

  let label: string = t("projectFactory.lean.holdBeta");
  if (isPending) label = t("projectFactory.lean.holdingBeta");
  else if (confirming) label = t("projectFactory.lean.confirmHoldBeta");
  const time = new Date(beta.shipsAt).toLocaleString(i18n.language);
  const status = isSuccess
    ? t("projectFactory.lean.betaCancelled")
    : t("projectFactory.lean.betaHeld");
  return (
    <Panel title={t("projectFactory.lean.pendingBeta")}>
      <View style={styles.sections}>
        {beta.version ? (
          <Text selectable style={styles.label}>
            {beta.version}
          </Text>
        ) : null}
        <Text selectable style={styles.text}>
          {t("projectFactory.releases.deliveryRecovery.run", { id: beta.eventId })}
        </Text>
        {isSuccess || beta.held ? (
          <Text style={styles.text}>{status}</Text>
        ) : (
          <>
            <Text style={styles.text}>{t("projectFactory.lean.betaWindow", { time })}</Text>
            <Text style={styles.text}>{t("projectFactory.lean.holdBetaHint")}</Text>
            {notice ? (
              <Text style={styles.text} accessibilityRole="alert">
                {notice}
              </Text>
            ) : null}
            <Button
              variant={confirming ? "destructive" : "outline"}
              disabled={!canHold || isPending}
              onPress={press}
            >
              {label}
            </Button>
            {confirming && !isPending ? (
              <Button variant="ghost" onPress={back}>
                {t("common.actions.back")}
              </Button>
            ) : null}
          </>
        )}
      </View>
    </Panel>
  );
}

function DeliveryRecovery({
  detail,
}: {
  detail: NonNullable<Awaited<ReturnType<typeof loadLeanReleases>>["deliveryRecovery"]>;
}) {
  const { t } = useTranslation();
  const labels: Readonly<Record<string, string>> = {
    "cut-beta": t("projectFactory.releases.kinds.beta"),
    promote: t("projectFactory.releases.promote.label"),
    rollback: t("projectFactory.releases.rollback.label"),
  };
  const action = labels[detail.action] ?? detail.action;
  return (
    <Panel title={t("projectFactory.releases.deliveryRecovery.title", { action })}>
      <Text style={styles.text}>
        {t(`projectFactory.releases.deliveryRecovery.${detail.stage}`)}
      </Text>
      <Text selectable style={styles.text}>
        {t("projectFactory.releases.deliveryRecovery.run", { id: detail.jobId })}
      </Text>
      <Text selectable style={styles.text}>
        {t("projectFactory.releases.deliveryRecovery.commit", { sha: detail.commit })}
      </Text>
    </Panel>
  );
}

type StoppedDeliveryDetail = NonNullable<
  Awaited<ReturnType<typeof loadLeanReleases>>["failedDelivery"]
>;

/**
 * A stopped delivery the owner settles through the verified owner channel, pinned to its run.
 * Abandon takes a second press. The server decides each action and refuses in its own words.
 */
function StoppedDelivery({
  projectId,
  failure,
  canAct,
  blockedReason,
  onSettled,
}: {
  projectId: string;
  failure: StoppedDeliveryDetail;
  canAct: boolean;
  blockedReason: string;
  onSettled: () => void;
}) {
  const { t } = useTranslation();
  const owner = useInstallationOwnerAccess();
  const [confirmingAbandon, setConfirmingAbandon] = useState(false);
  const [problem, setProblem] = useState<DeliveryResolveFailure | null>(null);
  const resolve = useMutation({
    mutationFn: (action: DeliveryResolveAction) =>
      resolveLeanDelivery(requestInstallationOwner, projectId, failure.jobId, action),
    onMutate: () => setProblem(null),
    onError: (error) => setProblem(afterResolveError(error, owner)),
    onSettled: () => {
      setConfirmingAbandon(false);
      onSettled();
    },
  });
  const { mutate, isPending } = resolve;
  const rerun = useCallback(() => mutate("rerun"), [mutate]);
  const verify = useCallback(() => mutate("verify-only"), [mutate]);
  const abandon = useCallback(() => {
    if (!confirmingAbandon) setConfirmingAbandon(true);
    else mutate("abandon");
  }, [confirmingAbandon, mutate]);
  const disabled = !canAct || isPending;
  let problemText: string | null = null;
  if (problem?.kind === "refused") problemText = problem.message;
  else if (problem) problemText = t(`projectFactory.releases.stopped.${problem.kind}`);
  return (
    <Panel title={t("projectFactory.releases.stopped.title")}>
      <View style={styles.sections}>
        {failure.reason ? <LinkedText style={styles.text}>{failure.reason}</LinkedText> : null}
        <Text selectable style={styles.text}>
          {t("projectFactory.releases.deliveryRecovery.run", { id: failure.jobId })}
        </Text>
        {!canAct ? <Text style={styles.text}>{blockedReason}</Text> : null}
        {problemText ? (
          <Text style={styles.text} accessibilityRole="alert">
            {problemText}
          </Text>
        ) : null}
        {failure.actions.length === 0 ? (
          <Text style={styles.text}>{t("projectFactory.releases.stopped.none")}</Text>
        ) : null}
        {failure.actions.includes("rerun") ? (
          <Button disabled={disabled} onPress={rerun}>
            {t("projectFactory.releases.stopped.rerun")}
          </Button>
        ) : null}
        {failure.actions.includes("verify-only") ? (
          <Button variant="outline" disabled={disabled} onPress={verify}>
            {t("projectFactory.releases.stopped.verify")}
          </Button>
        ) : null}
        {failure.actions.includes("abandon") ? (
          <Button variant="destructive" disabled={disabled} onPress={abandon}>
            {confirmingAbandon
              ? t("projectFactory.releases.stopped.confirmAbandon")
              : t("projectFactory.releases.stopped.abandon")}
          </Button>
        ) : null}
      </View>
    </Panel>
  );
}

/**
 * Owner review of the delivery recipe the Host resolved at one commit: first enrollment, or a
 * fresh approval after the recipe changed. Approve sends exactly the proposal on screen. Any
 * failure drops the proposal, so a second attempt starts from a fresh review. Mount it keyed by
 * server and project.
 */
function RecipeGrant({
  projectId,
  canAct,
  onApproved,
}: {
  projectId: string;
  canAct: boolean;
  onApproved: () => void;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const owner = useInstallationOwnerAccess();
  const [preview, setPreview] = useState<RecipePreview | null>(null);
  const [problem, setProblem] = useState<RecipeGrantFailure | null>(null);
  const [pending, setPending] = useState<"inspect" | "approve" | null>(null);
  // Closing, locking or a newer request starts a new generation; older replies are discarded.
  const generation = useRef(0);
  const ownerRef = useRef(owner);
  ownerRef.current = owner;

  const reset = useCallback(() => {
    generation.current += 1;
    setPreview(null);
    setPending(null);
  }, []);
  useEffect(() => {
    if (!canAct) reset();
  }, [canAct, reset]);
  useEffect(() => reset, [reset]);

  const fail = useCallback(
    (current: number, error: unknown) => {
      if (current !== generation.current) return;
      reset();
      setProblem(afterRecipeGrantError(error, ownerRef.current));
    },
    [reset],
  );
  const inspect = useCallback(async () => {
    const current = ++generation.current;
    setProblem(null);
    setPreview(null);
    setPending("inspect");
    try {
      const next = await inspectRecipeGrant(requestInstallationOwner, projectId);
      if (current !== generation.current) return;
      setPreview(next);
      setPending(null);
    } catch (error) {
      fail(current, error);
    }
  }, [fail, projectId]);
  const approve = useCallback(async () => {
    if (!preview || pending) return;
    const viewed = preview;
    const current = ++generation.current;
    setPending("approve");
    try {
      await approveRecipeGrant(requestInstallationOwner, projectId, viewed);
      if (current !== generation.current) return;
      reset();
      toast.show(t("projectFactory.releases.recipeGrant.approved"), { variant: "success" });
      onApproved();
    } catch (error) {
      fail(current, error);
    }
  }, [fail, onApproved, pending, preview, projectId, reset, t, toast]);
  const review = useCallback(() => void inspect(), [inspect]);
  const confirm = useCallback(() => void approve(), [approve]);
  const close = useCallback(() => {
    if (pending !== "approve") reset();
  }, [pending, reset]);

  let problemText: string | null = null;
  if (problem?.kind === "refused") problemText = problem.message;
  else if (problem) problemText = t(`projectFactory.releases.recipeGrant.${problem.kind}`);
  return (
    <Panel title={t("projectFactory.releases.recipeGrant.title")}>
      <View style={styles.sections}>
        <Text style={styles.text}>{t("projectFactory.releases.recipeGrant.hint")}</Text>
        {!canAct ? <Text style={styles.text}>{t("projectFactory.releases.unlock")}</Text> : null}
        {problemText ? (
          <Text style={styles.text} accessibilityRole="alert">
            {problemText}
          </Text>
        ) : null}
        <Button variant="outline" disabled={!canAct || pending !== null} onPress={review}>
          {pending === "inspect"
            ? t("projectFactory.releases.recipeGrant.reading")
            : t("projectFactory.releases.recipeGrant.review")}
        </Button>
      </View>
      <RecipeGrantConfirmation
        preview={preview}
        disabled={!canAct || pending !== null}
        approving={pending === "approve"}
        onClose={close}
        onConfirm={confirm}
      />
    </Panel>
  );
}

function RecipeGrantConfirmation({
  preview,
  disabled,
  approving,
  onClose,
  onConfirm,
}: {
  preview: RecipePreview | null;
  disabled: boolean;
  approving: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation();
  const replacing = preview?.expectedGrantId != null;
  const title = replacing
    ? t("projectFactory.releases.recipeGrant.rebaselineTitle")
    : t("projectFactory.releases.recipeGrant.enrollTitle");
  const header = useMemo(() => ({ title, closeBusy: approving }), [approving, title]);
  const footer = useMemo(
    () => (
      <ActionFooter>
        <ActionFooterLeading>
          <Button variant="secondary" disabled={approving} onPress={onClose}>
            {t("common.actions.cancel")}
          </Button>
        </ActionFooterLeading>
        <Button disabled={disabled || !preview} onPress={onConfirm}>
          {approving
            ? t("projectFactory.releases.recipeGrant.approving")
            : t("projectFactory.releases.recipeGrant.approve")}
        </Button>
      </ActionFooter>
    ),
    [approving, disabled, onClose, onConfirm, preview, t],
  );
  return (
    <AdaptiveModalSheet
      compactFullScreen
      visible={preview !== null}
      onClose={onClose}
      header={header}
      footer={footer}
    >
      {preview ? <RecipePreviewDetail preview={preview} /> : null}
    </AdaptiveModalSheet>
  );
}

function RecipePreviewDetail({ preview }: { preview: RecipePreview }) {
  const { t } = useTranslation();
  const { binding } = preview;
  const key = "projectFactory.releases.recipeGrant";
  return (
    <View style={styles.sections} testID="factory-recipe-grant-preview">
      {preview.expectedGrantId ? (
        <Text selectable style={styles.text}>
          {t(`${key}.replaces`, { id: preview.expectedGrantId })}
        </Text>
      ) : null}
      <Text selectable style={styles.text}>
        {t(`${key}.repository`, { repository: binding.repository, branch: binding.branch })}
      </Text>
      <Text selectable style={styles.text}>
        {t(`${key}.commit`, { sha: binding.revision })}
      </Text>
      <Text selectable style={styles.text}>
        {t(`${key}.primary`, { primary: binding.primary })}
      </Text>
      <Text selectable style={styles.text}>
        {t(`${key}.recipeDigest`, { digest: binding.recipeDigest })}
      </Text>
      <Text selectable style={styles.text}>
        {t(`${key}.checkoutDigest`, { digest: binding.checkoutDigest })}
      </Text>
      <Text style={styles.label}>{t(`${key}.recipe`)}</Text>
      <Text selectable style={styles.code} testID="factory-recipe-grant-recipe">
        {recipeText(preview)}
      </Text>
      <Text style={styles.label}>{t(`${key}.files`)}</Text>
      {preview.files.length === 0 ? (
        <Text style={styles.text} accessibilityRole="alert">
          {t(`${key}.noFiles`)}
        </Text>
      ) : null}
      {preview.files.map((file) => (
        <Text key={file.path} selectable style={styles.code}>
          {t(`${key}.file`, { path: file.path, mode: file.mode, sha: file.sha })}
        </Text>
      ))}
    </View>
  );
}

function ReleaseHistoryRow({
  event,
  action,
  canAct,
  onSelect,
}: {
  event: FactoryReleaseEvent;
  action: ReleaseAction | null;
  canAct: boolean;
  onSelect: (action: ReleaseAction) => void;
}) {
  const { t } = useTranslation();
  const select = useCallback(() => {
    if (action) onSelect(action);
  }, [action, onSelect]);
  return (
    <ReleaseRow event={event}>
      {action ? (
        <Button variant="outline" disabled={!canAct} onPress={select}>
          {t(`projectFactory.releases.${action.kind}.label`)}
        </Button>
      ) : null}
    </ReleaseRow>
  );
}

function ReleaseConfirmation({
  selected,
  canAct,
  pending,
  error,
  onClose,
  onConfirm,
}: {
  selected: ReleaseAction | null;
  canAct: boolean;
  pending: boolean;
  error: Error | null;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation();
  const title = selected
    ? t(`projectFactory.releases.${selected.kind}.confirm`, { version: selected.event.version })
    : "";
  const destructive = selected?.kind === "rollback";
  const disabled = pending || !canAct || !selected;
  const header = useMemo(() => ({ title }), [title]);
  const footer = useMemo(
    () => (
      <ActionFooter>
        <ActionFooterLeading>
          <Button variant="secondary" disabled={pending} onPress={onClose}>
            {t("common.actions.cancel")}
          </Button>
        </ActionFooterLeading>
        <Button
          variant={destructive ? "destructive" : "default"}
          disabled={disabled}
          onPress={onConfirm}
        >
          {pending ? t("projectFactory.releases.submitting") : title}
        </Button>
      </ActionFooter>
    ),
    [destructive, disabled, onClose, onConfirm, pending, t, title],
  );
  return (
    <AdaptiveModalSheet
      visible={selected !== null}
      onClose={onClose}
      header={header}
      footer={footer}
    >
      <View style={styles.sections}>
        {selected ? <Text style={styles.text}>{selected.event.commit}</Text> : null}
        {error ? (
          <Text style={styles.text} accessibilityRole="alert">
            {error.message}
          </Text>
        ) : null}
      </View>
    </AdaptiveModalSheet>
  );
}

function ReleaseRow({ event, children }: { event: FactoryReleaseEvent; children?: ReactNode }) {
  const { t, i18n } = useTranslation();
  const date = new Date(event.at).toLocaleString(i18n.language);
  return (
    <View>
      <SettingsRow
        label={event.version}
        hint={`${t(`projectFactory.releases.kinds.${event.kind}`, { defaultValue: event.kind })} · ${date} · ${event.commit.slice(0, 12)}`}
      >
        {children}
      </SettingsRow>
      {event.contents.map((change) => (
        <SettingsRow key={change.pr} label={`#${change.pr} ${change.title}`} />
      ))}
      {event.gates.map((gate) => (
        <SettingsRow key={`${gate.tier}:${gate.name}`} label={gate.name} hint={gate.result}>
          {gate.evidenceUrl ? (
            <ExternalLink href={gate.evidenceUrl}>
              {t("projectFactory.releases.evidence")}
            </ExternalLink>
          ) : null}
        </SettingsRow>
      ))}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  panels: { gap: theme.spacing[6] },
  sections: { gap: theme.spacing[3] },
  text: { color: theme.colors.foreground, fontSize: theme.fontSize.sm },
  label: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  code: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.code,
    fontFamily: theme.fontFamily.mono,
  },
}));
