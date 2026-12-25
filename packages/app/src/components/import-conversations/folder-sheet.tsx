import { useCallback, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import type {
  DaemonClient,
  HostSourceFound,
  HostSourceImportInput,
} from "@getpaseo/client/internal/daemon-client";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { Field, FormTextInput } from "@/components/ui/form-field";
import {
  SelectField,
  type SelectFieldDisplay,
  type SelectFieldOption,
} from "@/components/ui/select-field";
import { Switch } from "@/components/ui/switch";
import { StepHeading } from "@/components/import-conversations/parts";
import { styles } from "@/components/import-conversations/styles";
import { en } from "@/i18n/resources/en";
import { settingsStyles } from "@/styles/settings";
import { confirmDialog } from "@/utils/confirm-dialog";
import {
  checkSummary,
  chosenDestinations,
  folderImportOutcome,
  formatSize,
  omissionCounts,
  planSummary,
  requestForBringIn,
  verifyThroughDaemon,
  type ImportProblem,
  type ProjectChoice,
  type ReviewedFolderImport,
  type VerifiedThread,
} from "@/components/import-conversations/folder-model";

/**
 * Bring in Claude Code chats from a folder on the host, such as a copy of another computer's
 * `projects` folder. Owner only on the host. Nothing changes before "Bring in"; every chat that
 * comes in is held in Always Ask until the owner lifts the hold.
 */

type Step = "name" | "where" | "check" | "run" | "retry" | "done";

interface Listing {
  client: DaemonClient;
  found: HostSourceFound;
}

interface ImportProgress {
  completed: number;
  total: number;
}

interface CompletedImport {
  verified: VerifiedThread[];
  problems: ImportProblem[];
}

const folderCopy = en.importSession.folder;

function knownKey<Keys extends string>(
  labels: Record<Keys, string>,
  key: string,
  fallback: Keys,
): Keys {
  return Object.keys(labels).find((candidate): candidate is Keys => candidate === key) ?? fallback;
}

export function FolderImportSheet({
  visible,
  client,
  onClose,
}: {
  visible: boolean;
  client: DaemonClient | null | undefined;
  onClose: () => void;
}) {
  const { t } = useTranslation(undefined, { keyPrefix: "importSession.folder" });
  const [step, setStep] = useState<Step>("name");
  const [folder, setFolder] = useState("");
  const [listing, setListing] = useState<Listing | null>(null);
  const [choices, setChoices] = useState<ProjectChoice[]>([]);
  const [ownSettings, setOwnSettings] = useState(false);
  const [reviewed, setReviewed] = useState<ReviewedFolderImport | null>(null);
  const [progress, setProgress] = useState<ImportProgress | null>(null);
  const [completed, setCompleted] = useState<CompletedImport | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const [message, setMessage] = useState<string | null>(null);
  const [lifted, setLifted] = useState(0);
  const found = listing?.found;
  const destinations = useMemo(() => chosenDestinations(choices), [choices]);

  const start = useCallback(function start() {
    inFlight.current = true;
    setBusy(true);
    setMessage(null);
  }, []);

  const finish = useCallback(function finish() {
    inFlight.current = false;
    setBusy(false);
  }, []);

  const retry = useCallback(function retry(reason: string) {
    setReviewed(null);
    setProgress(null);
    setStep("retry");
    setMessage(reason);
  }, []);

  const editFolder = useCallback(function editFolder(value: string) {
    if (inFlight.current) return;
    setReviewed(null);
    setFolder(value);
    setStep((current) => (current === "retry" ? "retry" : "name"));
  }, []);

  const editChoices = useCallback(function editChoices(value: ProjectChoice[]) {
    if (inFlight.current) return;
    setReviewed(null);
    setChoices(value);
    setStep("where");
  }, []);

  const editSettings = useCallback(function editSettings(value: boolean) {
    if (inFlight.current) return;
    setReviewed(null);
    setOwnSettings(value);
    setStep("where");
  }, []);

  const goBack = useCallback(
    function goBack() {
      if (inFlight.current) return;
      setReviewed(null);
      setMessage(null);
      setStep(step === "check" ? "where" : "name");
    },
    [step],
  );

  const close = useCallback(
    function close() {
      if (inFlight.current) return;
      setReviewed(null);
      setStep("name");
      setMessage(null);
      onClose();
    },
    [onClose],
  );

  const look = useCallback(
    async function look() {
      const path = folder.trim();
      if (!client || !path || inFlight.current) return;
      start();
      setReviewed(null);
      setCompleted(null);
      setLifted(0);
      try {
        const response = await client.findHostSourceConversations(path);
        if (response.code || !response.listingId) {
          const code = response.code === "failed" ? "searchFailed" : response.code;
          const key = knownKey(folderCopy.refusal, code ?? "searchFailed", "searchFailed");
          setMessage(t(`refusal.${key}`));
          return;
        }
        setListing({ client, found: response });
        // Every project starts with no folder and no account.
        setChoices(
          response.projects.map((project) => ({
            sourceCwd: project.sourceCwd,
            destination: "",
            providerId: null,
          })),
        );
        setStep("where");
      } catch {
        setMessage(t("refusal.searchFailed"));
      } finally {
        finish();
      }
    },
    [client, folder, start, t, finish],
  );

  const check = useCallback(
    async function check() {
      if (inFlight.current || !client || !listing) return;
      if (client !== listing.client || !listing.found.listingId) {
        retry(t("refusal.hostChanged"));
        return;
      }
      const request: HostSourceImportInput = {
        listingId: listing.found.listingId,
        dryRun: true,
        conversationIds: listing.found.conversations.map(({ id }) => id),
        destinations,
        settings: ownSettings ? "own" : "account_default",
      };
      start();
      try {
        const dry = await client.importHostSourceConversations(request);
        if (dry.code || dry.error) {
          const code = dry.code === "failed" ? "checkFailed" : dry.code;
          const key = knownKey(folderCopy.refusal, code ?? "checkFailed", "checkFailed");
          retry(t(`refusal.${key}`));
          return;
        }
        setReviewed({ request, plan: planSummary(dry.items) });
        setStep("check");
      } catch {
        retry(t("refusal.checkFailed"));
      } finally {
        finish();
      }
    },
    [client, listing, destinations, ownSettings, start, retry, t, finish],
  );

  const bringIn = useCallback(
    async function bringIn() {
      if (inFlight.current || !client || !reviewed) return;
      if (client !== listing?.client) {
        retry(t("refusal.hostChanged"));
        return;
      }
      const request = requestForBringIn(reviewed);
      if (request.conversationIds.length === 0) return;
      start();
      setProgress(null);
      setStep("run");
      try {
        const run = await client.importHostSourceConversations(request, {
          onItem: (_item, done, total) => setProgress({ completed: done, total }),
        });
        const outcome = folderImportOutcome(run);
        if (outcome.kind === "refused") {
          const key = knownKey(folderCopy.refusal, outcome.code, "failed");
          retry(t(`refusal.${key}`));
          return;
        }
        // Confirm the import using the host's ordinary thread read.
        const verified = await verifyThroughDaemon(client, run.items);
        setCompleted({ verified, problems: outcome.problems });
        setReviewed(null);
        setStep("done");
      } catch {
        retry(t("refusal.interrupted"));
      } finally {
        finish();
      }
    },
    [client, reviewed, listing, retry, t, start, finish],
  );

  const liftAll = useCallback(
    async function liftAll() {
      if (!client || client !== listing?.client || !completed || inFlight.current) return;
      const threads = completed.verified.filter((thread) => thread.confirmed);
      start();
      try {
        const confirmed = await confirmDialog({
          title: t("hold.liftAllTitle", { count: threads.length }),
          message: t("hold.liftAllWarning"),
          confirmLabel: t("hold.lift"),
        });
        if (!confirmed) return;
        let count = 0;
        for (const thread of threads) {
          const answer = await client.liftImportHold(thread.agentId).catch(() => null);
          if (answer?.lifted) count += 1;
        }
        setLifted(count);
      } finally {
        finish();
      }
    },
    [client, listing, completed, start, t, finish],
  );

  const number = { name: 1, where: 2, check: 3, run: 4, retry: 1, done: 4 }[step];
  const canGoBack = !busy && (step === "where" || step === "check" || step === "retry");
  const header = useMemo<SheetHeader>(
    () => ({
      title: t("title", { step: number }),
      progress: number / 4,
      closeBusy: busy,
      ...(canGoBack ? { back: { onPress: goBack } } : {}),
    }),
    [busy, canGoBack, goBack, number, t],
  );
  const footer = useMemo(
    () => (
      <FolderFooter
        step={step}
        message={message}
        busy={busy}
        canLook={Boolean(folder.trim() && client)}
        canCheck={destinations.length > 0}
        coming={reviewed?.plan.coming.length ?? 0}
        onLook={look}
        onCheck={check}
        onBringIn={bringIn}
        onClose={close}
      />
    ),
    [
      step,
      message,
      busy,
      folder,
      client,
      destinations.length,
      reviewed,
      look,
      check,
      bringIn,
      close,
    ],
  );

  return (
    <AdaptiveModalSheet
      compactFullScreen
      visible={visible}
      onClose={close}
      header={header}
      footer={footer}
      testID="folder-import-sheet"
    >
      {step === "name" || step === "retry" ? (
        <NameStep folder={folder} onChange={editFolder} busy={busy} />
      ) : null}
      {step === "where" && found ? (
        <WhereStep
          found={found}
          choices={choices}
          onChoices={editChoices}
          ownSettings={ownSettings}
          onOwnSettings={editSettings}
          busy={busy}
        />
      ) : null}
      {step === "check" && found && reviewed ? (
        <CheckStep found={found} reviewed={reviewed} />
      ) : null}
      {step === "run" ? (
        <StepHeading
          title={t("run.title")}
          lead={progress ? t("run.progress", { ...progress }) : t("run.starting")}
        />
      ) : null}
      {step === "done" && completed ? (
        <DoneStep completed={completed} lifted={lifted} busy={busy} onLiftAll={liftAll} />
      ) : null}
    </AdaptiveModalSheet>
  );
}

function FolderFooter({
  step,
  message,
  busy,
  canLook,
  canCheck,
  coming,
  onLook,
  onCheck,
  onBringIn,
  onClose,
}: {
  step: Step;
  message: string | null;
  busy: boolean;
  canLook: boolean;
  canCheck: boolean;
  coming: number;
  onLook: () => void;
  onCheck: () => void;
  onBringIn: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation(undefined, { keyPrefix: "importSession.folder" });
  if (step === "run") return null;
  const action = {
    name: {
      label: t("actions.look"),
      onPress: onLook,
      disabled: !canLook,
      testID: "folder-import-look",
    },
    retry: {
      label: t("actions.lookAgain"),
      onPress: onLook,
      disabled: !canLook,
      testID: "folder-import-look-again",
    },
    where: {
      label: t("actions.check"),
      onPress: onCheck,
      disabled: !canCheck,
      testID: "folder-import-check",
    },
    check: {
      label: t("actions.bringIn", { count: coming }),
      onPress: onBringIn,
      disabled: coming === 0,
      testID: "folder-import-bring-in",
    },
    done: {
      label: t("actions.done"),
      onPress: onClose,
      disabled: false,
      testID: "folder-import-close",
    },
  }[step];
  return (
    <View>
      {message ? (
        <Text style={styles.errorText} testID="folder-import-message">
          {message}
        </Text>
      ) : null}
      <Button
        variant="default"
        onPress={action.onPress}
        loading={busy && step !== "done"}
        disabled={busy || action.disabled}
        testID={action.testID}
      >
        {action.label}
      </Button>
    </View>
  );
}

function NameStep({
  folder,
  onChange,
  busy,
}: {
  folder: string;
  onChange: (value: string) => void;
  busy: boolean;
}) {
  const { t } = useTranslation(undefined, { keyPrefix: "importSession.folder.name" });
  const label = t("folder");
  return (
    <>
      <StepHeading title={t("title")} lead={t("lead")} />
      <Field label={label}>
        <FormTextInput
          testID="folder-import-path"
          accessibilityLabel={label}
          editable={!busy}
          initialValue={folder}
          resetKey="folder-import-path"
          onChangeText={onChange}
          placeholder="/home/you/Imports/other-computer"
          autoCapitalize="none"
          autoCorrect={false}
          spellCheck={false}
        />
      </Field>
      <Text style={styles.footnote}>{t("copyOnlyProjects")}</Text>
    </>
  );
}

function WhereStep({
  found,
  choices,
  onChoices,
  ownSettings,
  onOwnSettings,
  busy,
}: {
  found: HostSourceFound;
  choices: ProjectChoice[];
  onChoices: (choices: ProjectChoice[]) => void;
  ownSettings: boolean;
  onOwnSettings: (value: boolean) => void;
  busy: boolean;
}) {
  const { t } = useTranslation(undefined, { keyPrefix: "importSession.folder.where" });
  const useRecorded = t("useRecorded");
  const accounts = useMemo<SelectFieldOption<string>[]>(
    () =>
      found.accounts.map((account) => ({
        id: account.providerId,
        value: account.providerId,
        label: account.label,
      })),
    [found.accounts],
  );
  const update = useCallback(
    (index: number, change: Partial<ProjectChoice>) =>
      onChoices(
        choices.map((choice, at) => (at === index ? Object.assign({}, choice, change) : choice)),
      ),
    [choices, onChoices],
  );
  const models = useMemo(() => {
    const counts = new Map<string, number>();
    for (const conversation of found.conversations) {
      if (conversation.status !== "ready") continue;
      const key = `${conversation.recordedModel ?? t("noModel")} · ${
        conversation.recordedLevel ?? t("noLevel")
      }`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return [...counts];
  }, [found.conversations, t]);
  return (
    <>
      <StepHeading title={t("title")} lead={t("lead")} />
      {found.signInFiles ? (
        <Text style={styles.errorText} testID="folder-import-sign-in-files">
          {t("signInFiles")}
        </Text>
      ) : null}
      {found.projects.map((project, index) => (
        <ProjectRow
          key={project.sourceCwd}
          index={index}
          project={project}
          choice={choices[index]!}
          accounts={found.accounts}
          accountOptions={accounts}
          onChange={update}
          busy={busy}
        />
      ))}
      <View style={styles.programRow}>
        <Text style={styles.programLabel}>{useRecorded}</Text>
        <Switch
          value={ownSettings}
          onValueChange={onOwnSettings}
          accessibilityLabel={useRecorded}
          disabled={busy}
          testID="folder-import-own-settings"
        />
      </View>
      <Text style={styles.footnote}>{ownSettings ? t("recordedHint") : t("defaultHint")}</Text>
      {ownSettings
        ? models.map(([key, count]) => (
            <Text key={key} style={styles.knowLine}>
              {t("modelCount", { model: key, count })}
            </Text>
          ))
        : null}
    </>
  );
}

function ProjectRow({
  index,
  project,
  choice,
  accounts,
  accountOptions,
  onChange,
  busy,
}: {
  index: number;
  project: HostSourceFound["projects"][number];
  choice: ProjectChoice;
  accounts: HostSourceFound["accounts"];
  accountOptions: SelectFieldOption<string>[];
  onChange: (index: number, change: Partial<ProjectChoice>) => void;
  busy: boolean;
}) {
  const { t } = useTranslation(undefined, { keyPrefix: "importSession.folder.where" });
  const folderLabel = t("folder");
  const display = useMemo<SelectFieldDisplay | null>(() => {
    const account = accounts.find((entry) => entry.providerId === choice.providerId);
    return account ? { label: account.label } : null;
  }, [accounts, choice.providerId]);
  const setDestination = useCallback(
    (value: string) => onChange(index, { destination: value }),
    [index, onChange],
  );
  const pickSameFolder = useCallback(
    () => onChange(index, { destination: project.sameFolderOnHost ?? "" }),
    [index, onChange, project.sameFolderOnHost],
  );
  const setAccount = useCallback(
    (value: string) => onChange(index, { providerId: value }),
    [index, onChange],
  );
  const cardStyle = useMemo(() => [settingsStyles.card, styles.inset], []);
  return (
    <View style={cardStyle} testID={`folder-import-project-${index}`}>
      <Text style={styles.cardTitle} numberOfLines={2}>
        {project.sourceCwd}
      </Text>
      <Text style={styles.cardSubtitle}>{t("threads", { count: project.conversations })}</Text>
      <Field label={folderLabel}>
        <FormTextInput
          accessibilityLabel={folderLabel}
          editable={!busy}
          initialValue={choice.destination}
          resetKey={`folder-import-destination-${index}-${choice.destination === ""}`}
          onChangeText={setDestination}
          placeholder={t("emptyFolder")}
          autoCapitalize="none"
          autoCorrect={false}
          spellCheck={false}
        />
      </Field>
      {project.sameFolderOnHost && choice.destination !== project.sameFolderOnHost ? (
        <Button variant="ghost" size="sm" onPress={pickSameFolder} disabled={busy}>
          {t("useFolder", { path: project.sameFolderOnHost })}
        </Button>
      ) : null}
      <SelectField
        label={t("account")}
        disabled={busy}
        value={choice.providerId}
        selectedDisplay={display}
        options={accountOptions}
        onChange={setAccount}
        placeholder={t("chooseAccount")}
        emptyText={t("noAccount")}
        searchable={false}
      />
    </View>
  );
}

function CheckStep({
  found,
  reviewed,
}: {
  found: HostSourceFound;
  reviewed: ReviewedFolderImport;
}) {
  const { t } = useTranslation(undefined, { keyPrefix: "importSession.folder" });
  const { request, plan } = reviewed;
  const byId = new Map(found.conversations.map((thread) => [thread.id, thread]));
  const summary = checkSummary(found.conversations, request.conversationIds, request.destinations);
  const coming = new Set(plan.coming);
  const untested = summary.untestedVersion.filter((id) => coming.has(id));
  const versions = [
    ...new Set(untested.map((id) => byId.get(id)?.claudeCodeVersion ?? t("check.unknownVersion"))),
  ];
  const sized = new Set(summary.tooLarge.map(({ id }) => id));
  const leftOut = plan.notComing.filter(
    ({ id, reason }) => reason !== "too_large" || !sized.has(id),
  );
  const omissions = omissionCounts(plan.leftOutKinds);
  return (
    <>
      <StepHeading title={t("actions.check")} lead={t("check.lead")} />
      {Object.entries(plan.perAccount).map(([providerId, count]) => {
        const account =
          found.accounts.find((entry) => entry.providerId === providerId)?.label ?? providerId;
        return (
          <Text key={providerId} style={styles.knowLine} testID="folder-import-receiver">
            {t("check.receiver", { account, count })}
          </Text>
        );
      })}
      <Text style={styles.knowLine}>
        {request.settings === "own" ? t("check.recorded") : t("where.defaultHint")}
      </Text>
      <Text style={styles.knowLine}>{t("check.contents")}</Text>
      {omissions.size > 0 ? (
        <View testID="folder-import-left-out-kinds">
          <Text style={styles.sectionLabel}>{t("check.omissions")}</Text>
          {[...omissions].map(([kind, count]) => (
            <Text key={kind} style={styles.footnote}>
              {t("labelValue", { label: t(`omission.${kind}`), value: count })}
            </Text>
          ))}
        </View>
      ) : null}
      <Text style={styles.knowLine}>{t("check.hold")}</Text>
      {versions.length > 0 ? (
        <Text style={styles.errorText} testID="folder-import-untested-version">
          {t("check.untested", { count: untested.length, versions: versions.join(", ") })}
        </Text>
      ) : null}
      {summary.tooLarge.length > 0 ? (
        <View testID="folder-import-too-large">
          <Text style={styles.sectionLabel}>{t("check.tooLarge")}</Text>
          {summary.tooLarge.map(({ id, sizeBytes }) => (
            <Text key={id} style={styles.knowLine}>
              {t("labelValue", { label: byId.get(id)?.title ?? id, value: formatSize(sizeBytes) })}
            </Text>
          ))}
        </View>
      ) : null}
      <LeftOut
        problems={leftOut.map(({ id, reason }) => ({
          id,
          title: byId.get(id)?.title ?? null,
          reason,
        }))}
      />
      {found.notShown > 0 ? (
        <Text style={styles.footnote}>{t("check.notShown", { count: found.notShown })}</Text>
      ) : null}
    </>
  );
}

function LeftOut({ problems }: { problems: readonly ImportProblem[] }) {
  const { t } = useTranslation(undefined, { keyPrefix: "importSession.folder" });
  if (problems.length === 0) return null;
  return (
    <View testID="folder-import-left-out">
      <Text style={styles.sectionLabel}>{t("leftOut")}</Text>
      {problems.map(({ id, title, reason }) => {
        const key = knownKey(folderCopy.reason, reason, "unknown");
        return (
          <Text key={id} style={styles.knowLine}>
            {t("labelValue", { label: title ?? id, value: t(`reason.${key}`) })}
          </Text>
        );
      })}
    </View>
  );
}

function DoneStep({
  completed,
  lifted,
  busy,
  onLiftAll,
}: {
  completed: CompletedImport;
  lifted: number;
  busy: boolean;
  onLiftAll: () => void;
}) {
  const { t } = useTranslation(undefined, { keyPrefix: "importSession.folder" });
  const confirmed = completed.verified.filter((thread) => thread.confirmed);
  const unconfirmed = completed.verified.filter((thread) => !thread.confirmed);
  return (
    <>
      <StepHeading title={t("done.title", { count: confirmed.length })} lead={t("done.lead")} />
      {unconfirmed.map((thread) => {
        const reasons = thread.failed.map((code) =>
          t(`verify.${knownKey(folderCopy.verify, code, "unknown")}`),
        );
        return (
          <Text key={thread.id} style={styles.errorText}>
            {t("done.unconfirmed", { thread: thread.id, reasons: reasons.join(", ") })}
          </Text>
        );
      })}
      <LeftOut problems={completed.problems} />
      {confirmed.length > 0 && lifted === 0 ? (
        <Button
          variant="outline"
          onPress={onLiftAll}
          disabled={busy}
          loading={busy}
          testID="folder-import-lift-all"
        >
          {t("hold.liftAll", { count: confirmed.length })}
        </Button>
      ) : null}
      {lifted > 0 ? (
        <Text style={styles.knowLine}>{t("hold.lifted", { count: lifted })}</Text>
      ) : null}
      {lifted === 0 && confirmed.length > 0 ? (
        <Text style={styles.footnote}>{t("hold.stays")}</Text>
      ) : null}
    </>
  );
}
