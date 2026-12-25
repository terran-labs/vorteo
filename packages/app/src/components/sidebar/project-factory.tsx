import { FormTextInput } from "@/components/ui/form-field";
import { useIsCompactFormFactor } from "@/constants/layout";
import { StyleSheet } from "react-native-unistyles";
import { useCallback, useMemo, useRef, useState } from "react";
import { Text } from "react-native";
import { create } from "zustand";
import { useTranslation } from "react-i18next";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { ActionFooter, ActionFooterLeading } from "@/components/ui/action-footer";
import { Button } from "@/components/ui/button";
import { LeanSetupPolicy, type ApprovedSetupPolicy } from "./lean-setup-policy";

export type { ProjectFactoryState } from "./factory-state";
import type { ProjectFactoryState } from "./factory-state";
export {
  validFactoryRepository,
  factoryActions,
  factoryOffActions,
  leanEnablePlacement,
  factoryRepositoryFromRemote,
} from "./project-factory-model";
import { validFactoryRepository, factoryRepositoryFromRemote } from "./project-factory-model";
interface Request {
  serverId: string;
  action: "enable" | "disable";
  repository: string;
  invoke: (method: string, input: unknown) => Promise<unknown>;
  projectId: string;
  onResult: (state: ProjectFactoryState) => void;
  /** Turn on Factory with this thread adopted as the Foreman (#360). Enable only. */
  adoptForeman?: string;
  /**
   * Enable only. Lean must be sent explicitly: the daemon accepts it only from the owner's app
   * (owner-writes.ts), and absent keeps the project's mode, or crew for a new one.
   */
  mode?: "lean";
  policySetup?: boolean;
  /** The project's display name, shown in the Lean confirmation; the path's last part if absent. */
  projectName?: string;
  /**
   * Lean only: the server that receives the enable and its verified placement. Only the
   * installation's Host is named as the Mac; a standalone daemon runs Builders on its computer.
   */
  leanServer?: { label: string; placement: "host" | "standalone" };
  /** Which open this is. The dialog keys on it and closes the store only while it still owns it. */
  openId: number;
}
// Named as a hook: the React Compiler memoizes calls to anything else, which cached this read
// and the dialog's first empty render, so the dialog never opened in production builds.
const useFactoryDialog = create<{ request: Request | null }>(() => ({ request: null }));
// Each open takes a number; a slow remote lookup for an earlier open never replaces a later one.
let latestOpen = 0;
export async function openFactoryDialog(
  request: Omit<Request, "repository" | "openId"> & {
    serverId: string;
    projectPath: string;
    repository: string | null;
  },
) {
  const open = ++latestOpen;
  let repository = request.repository ?? "";
  // A blank path would make the daemon read its own working directory's remote, so skip it.
  if (request.action === "enable" && !repository && request.projectPath.trim()) {
    try {
      const status = await getHostRuntimeStore()
        .getClient(request.serverId)
        ?.getCheckoutStatus(request.projectPath);
      repository = factoryRepositoryFromRemote(status?.remoteUrl);
    } catch {
      /* Manual entry remains available. */
    }
  }
  if (open !== latestOpen) return;
  const projectName = request.projectName ?? request.projectPath.split(/[\\/]/).findLast(Boolean);
  const client = getHostRuntimeStore().getClient(request.serverId);
  const policySetup =
    request.mode === "lean" &&
    client?.getLastServerInfoMessage?.()?.features?.factoryLeanSetup === true;
  useFactoryDialog.setState({
    request: {
      ...request,
      repository,
      policySetup,
      openId: open,
      ...(projectName ? { projectName } : {}),
    },
  });
}
/** Closes the dialog only if this open still owns it; a later open is left alone. */
function closeIfOwned(openId: number) {
  if (useFactoryDialog.getState().request?.openId === openId)
    useFactoryDialog.setState({ request: null });
}
export function ProjectFactoryDialog() {
  const request = useFactoryDialog((s) => s.request);
  return request ? <FactoryDialog key={request.openId} request={request} /> : null;
}
function FactoryDialog({ request }: { request: Request }) {
  const compact = useIsCompactFormFactor();
  const { t } = useTranslation();
  const [repository, setRepository] = useState(request.repository);
  const [approvedPolicy, setApprovedPolicy] = useState<ApprovedSetupPolicy | null>(null);
  const policyBlocked =
    request.policySetup && approvedPolicy?.repository.toLowerCase() !== repository.toLowerCase();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // State lags within one render batch; the ref stops a second press sending a second request.
  const submitting = useRef(false);
  const close = useCallback(() => {
    if (!pending) closeIfOwned(request.openId);
  }, [pending, request.openId]);
  const submit = useCallback(async () => {
    if (
      submitting.current ||
      policyBlocked ||
      (request.action === "enable" && !validFactoryRepository(repository))
    )
      return;
    submitting.current = true;
    setPending(true);
    setError(null);
    try {
      const state = await request.invoke(`factory.project.${request.action}`, {
        projectId: request.projectId,
        ...(request.action === "enable" ? { repository } : {}),
        ...(request.action === "enable" && request.mode === "lean" ? { mode: "lean" } : {}),
        ...(request.policySetup && approvedPolicy
          ? { approvedPolicy: { branch: approvedPolicy.branch, commit: approvedPolicy.commit } }
          : {}),
        ...(request.action === "enable" && request.adoptForeman
          ? { adopt: { "factory-intake": request.adoptForeman } }
          : {}),
      });
      request.onResult(state as ProjectFactoryState);
      closeIfOwned(request.openId);
    } catch (e) {
      setError(e instanceof Error ? e.message : t("projectFactory.failed"));
      submitting.current = false;
      setPending(false);
    }
  }, [approvedPolicy, policyBlocked, request, repository, t]);
  const onSubmit = useCallback(() => void submit(), [submit]);
  const adopting = request.action === "enable" && !!request.adoptForeman;
  const lean = request.action === "enable" && request.mode === "lean";
  const labels = dialogLabels(request.action, adopting, lean);
  const confirmLabel = t(labels.confirm);
  const header = useMemo(
    () => ({ title: t(labels.title), closeBusy: pending }),
    [t, labels.title, pending],
  );
  const footer = useMemo(
    () => (
      <ActionFooter>
        <ActionFooterLeading>
          <Button variant="secondary" onPress={close} disabled={pending}>
            {t("common.actions.cancel")}
          </Button>
        </ActionFooterLeading>
        <Button
          onPress={onSubmit}
          disabled={
            pending ||
            policyBlocked ||
            (request.action === "enable" && !validFactoryRepository(repository))
          }
        >
          {confirmLabel}
        </Button>
      </ActionFooter>
    ),
    [close, pending, policyBlocked, t, onSubmit, request.action, repository, confirmLabel],
  );
  return (
    <AdaptiveModalSheet
      // Setting up a project is a form with a policy to read; the other actions are short confirms.
      compactFullScreen={request.action === "enable"}
      visible
      onClose={close}
      header={header}
      footer={footer}
    >
      {adopting ? (
        <Text style={textStyles.text}>{t("projectFactory.makeForemanMessage")}</Text>
      ) : null}
      {request.action === "enable" ? (
        <>
          <Text style={textStyles.text}>{t("projectFactory.repository")}</Text>
          <FormTextInput
            size={compact ? "md" : "sm"}
            initialValue={request.repository}
            onChangeText={setRepository}
            autoCapitalize="none"
            autoCorrect={false}
            placeholder="owner/name"
            accessibilityLabel={t("projectFactory.repository")}
          />
          {repository && !validFactoryRepository(repository) ? (
            <Text style={textStyles.text}>{t("projectFactory.invalid")}</Text>
          ) : null}
          {lean && request.projectName ? (
            <Text style={textStyles.text} testID="factory-lean-project">
              {t("projectFactory.leanProject", { project: request.projectName })}
            </Text>
          ) : null}
          {request.policySetup ? (
            <LeanSetupPolicy
              serverId={request.serverId}
              projectId={request.projectId}
              invoke={request.invoke}
              onReady={setApprovedPolicy}
            />
          ) : null}
          {lean ? (
            <Text style={textStyles.text} testID="factory-lean-where">
              {t(
                request.leanServer?.placement === "standalone"
                  ? "projectFactory.leanWhereStandalone"
                  : "projectFactory.leanWhereHost",
                {
                  server: request.leanServer?.label ?? "",
                  repository: validFactoryRepository(repository) ? repository : "owner/name",
                },
              )}
            </Text>
          ) : null}
        </>
      ) : (
        <Text style={textStyles.text}>{t("projectFactory.retained")}</Text>
      )}
      {error ? (
        <Text style={textStyles.text} accessibilityRole="alert">
          {error}
        </Text>
      ) : null}
    </AdaptiveModalSheet>
  );
}

/** Title and confirm keys: adopting a Foreman, turning on Lean, or the plain action. */
function dialogLabels(
  action: Request["action"],
  adopting: boolean,
  lean: boolean,
): { title: string; confirm: string } {
  if (adopting)
    return {
      title: "projectFactory.makeForemanTitle",
      confirm: "projectFactory.makeForemanConfirm",
    };
  if (lean) return { title: "projectFactory.enableLean", confirm: "projectFactory.enableLean" };
  return { title: `projectFactory.${action}`, confirm: `projectFactory.${action}` };
}

const textStyles = StyleSheet.create((theme) => ({
  text: { color: theme.colors.foreground, fontSize: theme.fontSize.sm },
}));
