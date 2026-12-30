import { useCallback, useState, useEffect, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import {
  Factory,
  FileText,
  Pause,
  Play,
  Power,
  PowerOff,
  SlidersHorizontal,
} from "lucide-react-native";
import { withUnistyles } from "react-native-unistyles";
import type { Theme } from "@/styles/theme";
import { useToast } from "@/contexts/toast-context";
import { useInstalledPlugins } from "@/plugins/registry";
import { useMenuContext } from "@/components/ui/menu";
import { useHostFeature } from "@/runtime/host-features";
import { useHosts } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { normalizeHostLabel } from "@/types/host-connection";
import { factoryListQueryKey } from "@/screens/factory/factory-reads";
import { checkProjectResume, projectResume } from "@/screens/factory/resume-confirm";
import { openFactoryInstructions } from "./factory-instructions";
import {
  openFactoryDialog,
  factoryActions,
  factoryOffActions,
  leanEnablePlacement,
  type ProjectFactoryState,
} from "./project-factory";
import { readExecutionInstallation } from "@/execution-installation/policy";
import { ProjectMenuItem, type ProjectMenuSurface } from "./project-menu-item";

type FactoryMenuAction = "enable" | "enableLean" | "pause" | "resume" | "disable";

const ThemedFactory = withUnistyles(Factory);
const ThemedFileText = withUnistyles(FileText);
const ThemedSlidersHorizontal = withUnistyles(SlidersHorizontal);
const ThemedPower = withUnistyles(Power);
const ThemedPause = withUnistyles(Pause);
const ThemedPlay = withUnistyles(Play);
const ThemedPowerOff = withUnistyles(PowerOff);
const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

const factoryStatusIcon = <ThemedFactory size={14} uniProps={mutedIconMapping} />;
const instructionsIcon = <ThemedFileText size={14} uniProps={mutedIconMapping} />;
const workerModelsIcon = <ThemedSlidersHorizontal size={14} uniProps={mutedIconMapping} />;
const FACTORY_ACTION_ICONS: Record<FactoryMenuAction, ReactElement> = {
  enable: <ThemedPower size={14} uniProps={mutedIconMapping} />,
  enableLean: <ThemedPower size={14} uniProps={mutedIconMapping} />,
  pause: <ThemedPause size={14} uniProps={mutedIconMapping} />,
  resume: <ThemedPlay size={14} uniProps={mutedIconMapping} />,
  disable: <ThemedPowerOff size={14} uniProps={mutedIconMapping} />,
};

interface FactoryProjectActionsProps {
  surface: ProjectMenuSurface;
  /** `projectPath` is the project's folder on that server; the remote lookup reads only it. */
  settingsTarget: { serverId: string; projectId: string; projectPath?: string } | null;
  /** Named in the Lean confirmation, so the owner sees which project they are turning on. */
  projectName?: string;
}

/**
 * Keyed by the exact server and project, so a menu that switches project starts empty: an
 * earlier project's state, error or late result lands only on its own unmounted instance.
 */
export function FactoryProjectActions(props: FactoryProjectActionsProps) {
  const target = props.settingsTarget;
  return (
    <ProjectFactoryActions
      key={target ? `${target.serverId}/${target.projectId}` : "none"}
      {...props}
    />
  );
}

function ProjectFactoryActions({
  surface,
  settingsTarget,
  projectName,
}: FactoryProjectActionsProps) {
  const { t } = useTranslation();
  const toast = useToast();
  const plugins = useInstalledPlugins();
  const factoryPlugin = plugins.find(
    (plugin) => plugin.id === "factory" && plugin.serverId === settingsTarget?.serverId,
  );
  const factoryScreenAvailable = !!factoryPlugin;
  // Lean is offered where its daemon advertises it and enabling may claim the repository's
  // Factory home: the installation's Host, or a standalone daemon. Where Builders run is the
  // repository's runner placement, which the confirmation explains. The dialog reads the
  // repository from this same server and project path. Reads, pause, resume and turn off stay
  // available everywhere.
  const leanAdvertised = useHostFeature(settingsTarget?.serverId, "factoryLean");
  const desktopManaged = useSessionStore(
    (state) =>
      !!settingsTarget &&
      state.sessions[settingsTarget.serverId]?.serverInfo?.desktopManaged === true,
  );
  const leanPlacement = leanAdvertised
    ? leanEnablePlacement(readExecutionInstallation(), settingsTarget?.serverId, desktopManaged)
    : "not-host";
  const leanEligible = leanPlacement === "host" || leanPlacement === "standalone";
  const hosts = useHosts();
  const serverLabel = settingsTarget
    ? normalizeHostLabel(
        hosts.find((host) => host.serverId === settingsTarget.serverId)?.label,
        settingsTarget.serverId,
      )
    : "";
  const { open: factoryMenuOpen } = useMenuContext("ProjectMenuItems");
  const factoryQueryClient = useQueryClient();
  const [factoryState, setFactoryState] = useState<ProjectFactoryState | null>(null);
  const [factoryError, setFactoryError] = useState<string | null>(null);
  const [factoryPending, setFactoryPending] = useState(false);
  useEffect(() => {
    if (!factoryMenuOpen || !factoryScreenAvailable || !factoryPlugin || !settingsTarget) return;
    setFactoryError(null);
    let active = true;
    void factoryPlugin
      .invoke("factory.project.get", { projectId: settingsTarget.projectId })
      .then((state) => {
        if (active) setFactoryState(state as ProjectFactoryState);
        return state;
      })
      .catch((error) => {
        if (active)
          setFactoryError(error instanceof Error ? error.message : t("projectFactory.failed"));
      });
    return () => {
      active = false;
    };
  }, [factoryMenuOpen, factoryScreenAvailable, factoryPlugin, settingsTarget, t]);
  const applyFactoryState = useCallback(
    (state: ProjectFactoryState) => {
      setFactoryState(state);
      if (!settingsTarget) return;
      factoryQueryClient.setQueryData(
        ["projectFactory", settingsTarget.serverId, settingsTarget.projectId],
        state,
      );
      // The list carries pause and drain state for the All Factories card and overview.
      void factoryQueryClient.invalidateQueries({
        queryKey: factoryListQueryKey(settingsTarget.serverId),
      });
    },
    [settingsTarget, factoryQueryClient],
  );
  const factoryAction = useCallback(
    (action: FactoryMenuAction) => {
      if (!factoryPlugin || !settingsTarget || factoryPending) return;
      if (action === "enable" || action === "enableLean" || action === "disable") {
        void openFactoryDialog({
          action: action === "disable" ? "disable" : "enable",
          ...(action === "enableLean" &&
          (leanPlacement === "host" || leanPlacement === "standalone")
            ? {
                mode: "lean" as const,
                leanServer: { label: serverLabel, placement: leanPlacement },
              }
            : {}),
          ...settingsTarget,
          projectPath: settingsTarget.projectPath ?? "",
          ...(projectName ? { projectName } : {}),
          repository: factoryState?.repository ?? null,
          invoke: factoryPlugin.invoke,
          onResult: applyFactoryState,
        });
        return;
      }
      setFactoryPending(true);
      // Resume decides from a fresh read, as the overview does: a project another process now
      // holds is not resumed, and one stopped by Stop all asks first.
      const check =
        action === "resume"
          ? checkProjectResume({
              client: factoryQueryClient,
              ...settingsTarget,
              invoke: factoryPlugin.invoke,
              t,
            })
          : Promise.resolve({ resume: true, message: null });
      void check
        .then(async ({ resume: allowed, message }) => {
          if (!allowed) {
            const fresh = factoryQueryClient.getQueryData<ProjectFactoryState>([
              "projectFactory",
              settingsTarget.serverId,
              settingsTarget.projectId,
            ]);
            if (fresh) setFactoryState(fresh);
            if (message) setFactoryError(message);
            return undefined;
          }
          const state = await factoryPlugin.invoke(`factory.project.${action}`, {
            projectId: settingsTarget.projectId,
          });
          applyFactoryState(state as ProjectFactoryState);
          return state;
        })
        .catch((error) =>
          toast.error(error instanceof Error ? error.message : t("projectFactory.failed")),
        )
        .finally(() => setFactoryPending(false));
    },
    [
      factoryPlugin,
      settingsTarget,
      factoryPending,
      projectName,
      serverLabel,
      leanPlacement,
      factoryState,
      factoryQueryClient,
      toast,
      t,
      applyFactoryState,
    ],
  );
  const held = projectResume(factoryState?.drain) === "hidden";
  let actions: FactoryMenuAction[] = [];
  if (factoryState)
    actions =
      factoryState.state === "off"
        ? factoryOffActions(factoryState.mode, leanEligible)
        : factoryActions(factoryState.state);
  const openInstructions = useCallback(() => {
    if (settingsTarget) openFactoryInstructions(settingsTarget);
  }, [settingsTarget]);
  const openModels = useCallback(() => {
    if (settingsTarget) openFactoryInstructions({ ...settingsTarget, modelsOnly: true });
  }, [settingsTarget]);
  return (
    <>
      {factoryState ? (
        <FactoryStateItems
          surface={surface}
          state={factoryState}
          held={held}
          leanUnverified={leanPlacement === "unverified"}
          onInstructions={settingsTarget ? openInstructions : null}
          onModels={settingsTarget ? openModels : null}
        />
      ) : null}
      {actions
        // Another process holds this project, so it offers no Resume, as in the overview.
        .filter((action) => !(held && action === "resume"))
        .map((action) => (
          <FactoryActionItem
            key={action}
            surface={surface}
            action={action}
            pending={factoryPending}
            onAction={factoryAction}
          />
        ))}
      {factoryError || !factoryState || factoryState.state === "unavailable" ? (
        <ProjectMenuItem surface={surface} leading={factoryStatusIcon} disabled>
          {factoryError ?? factoryState?.reason ?? t("projectFactory.loading")}
        </ProjectMenuItem>
      ) : null}
    </>
  );
}
/**
 * What the menu says about a project's Factory before its actions. A Lean project reads back its
 * mode and paused state; the crew-only Instructions and Worker models do not apply to it.
 */
function FactoryStateItems({
  surface,
  state,
  held,
  leanUnverified,
  onInstructions,
  onModels,
}: {
  surface: ProjectMenuSurface;
  state: ProjectFactoryState;
  held: boolean;
  /** Lean is advertised but nothing proves this daemon may claim the repository's home. */
  leanUnverified: boolean;
  onInstructions: (() => void) | null;
  onModels: (() => void) | null;
}) {
  const { t } = useTranslation();
  const lean = state.mode === "lean";
  const running = state.state === "on" || state.state === "paused";
  const configured = state.state !== "off" && state.state !== "unavailable";
  return (
    <>
      {leanUnverified && state.state === "off" ? (
        <ProjectMenuItem surface={surface} leading={factoryStatusIcon} disabled>
          {t("projectFactory.leanUnverified")}
        </ProjectMenuItem>
      ) : null}
      {lean && running ? (
        <ProjectMenuItem surface={surface} leading={factoryStatusIcon} disabled>
          {t(state.state === "paused" ? "projectFactory.leanPaused" : "projectFactory.leanOn")}
        </ProjectMenuItem>
      ) : null}
      {onInstructions && !lean && running ? (
        <ProjectMenuItem surface={surface} leading={instructionsIcon} onSelect={onInstructions}>
          {t("projectFactory.instructions")}
        </ProjectMenuItem>
      ) : null}
      {onModels && !lean && configured ? (
        <ProjectMenuItem surface={surface} leading={workerModelsIcon} onSelect={onModels}>
          {t("projectFactory.workerModels")}
        </ProjectMenuItem>
      ) : null}
      {held ? (
        <ProjectMenuItem surface={surface} leading={factoryStatusIcon} disabled>
          {t("sidebar.factoryCard.heldReason", { reason: state.drain!.reason })}
        </ProjectMenuItem>
      ) : null}
    </>
  );
}

function FactoryActionItem({
  surface,
  action,
  pending,
  onAction,
}: {
  surface: ProjectMenuSurface;
  action: FactoryMenuAction;
  pending: boolean;
  onAction: (action: FactoryMenuAction) => void;
}) {
  const { t } = useTranslation();
  const select = useCallback(() => onAction(action), [onAction, action]);
  return (
    <ProjectMenuItem
      surface={surface}
      leading={FACTORY_ACTION_ICONS[action]}
      disabled={pending}
      onSelect={select}
    >
      {t(`projectFactory.${action}Menu`)}
    </ProjectMenuItem>
  );
}
