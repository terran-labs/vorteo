import { usePathname } from "expo-router";
import { useCloseCommandCenterOnSettingsNavigation } from "@/command-center/settings-navigation";
import { DeferredOverlay } from "./deferred-overlay";
import { useKeyboardShortcutsStore } from "@/stores/keyboard-shortcuts-store";
import { useAddProjectFlowStore } from "@/stores/add-project-flow-store";
import { useImportConversationsStore } from "@/stores/import-conversations-store";
import { useProviderSettingsStore } from "@/stores/provider-settings-store";
import { useWorkspaceSetupStore } from "@/stores/workspace-setup-store";
import { useAppDiagnosticStore } from "@/diagnostics/store";
import { useProjectMoveRequest } from "@/workspace/project-move/request";
import { useSidebarFolderDialog } from "@/sidebar-folders/actions";

export { PartsPreload } from "./parts-preload.web";

async function loadCommandCenter() {
  const module = await import("@/command-center/command-center");
  return { default: module.CommandCenter };
}

function closeCommandCenter() {
  useKeyboardShortcutsStore.getState().setCommandCenterOpen(false);
}

export function CommandCenter() {
  const open = useKeyboardShortcutsStore((state) => state.commandCenterOpen);
  // This host is mounted from startup, so it sees a move into Settings that happens while the
  // Command Center's code is still downloading; the loaded component then never opens over it.
  useCloseCommandCenterOnSettingsNavigation(usePathname(), closeCommandCenter);
  return <DeferredOverlay open={open} load={loadCommandCenter} onClose={closeCommandCenter} />;
}

async function loadAddProjectFlowHost() {
  const module = await import("@/components/add-project-flow-host");
  return { default: module.AddProjectFlowHost };
}

function closeAddProjectFlowHost() {
  useAddProjectFlowStore.getState().close();
}

export function AddProjectFlowHost() {
  const open = useAddProjectFlowStore((state) => state.request !== null);
  return (
    <DeferredOverlay open={open} load={loadAddProjectFlowHost} onClose={closeAddProjectFlowHost} />
  );
}

async function loadImportConversationsHost() {
  const module = await import("@/components/import-conversations/host");
  return { default: module.ImportConversationsHost };
}

function closeImportConversationsHost() {
  useImportConversationsStore.getState().hide();
}

export function ImportConversationsHost() {
  const open = useImportConversationsStore((state) => state.visible);
  return (
    <DeferredOverlay
      open={open}
      load={loadImportConversationsHost}
      onClose={closeImportConversationsHost}
    />
  );
}

// The host confirmation answers a connection request that is waiting for it, so it stays in the
// startup bundle: a stalled download would leave that request with nothing to show or cancel.
export { HostConfirmationSheet } from "@/hosts/host-confirmation-sheet";

async function loadProviderSettingsHost() {
  const module = await import("@/components/provider-settings-host");
  return { default: module.ProviderSettingsHost };
}

function closeProviderSettingsHost() {
  useProviderSettingsStore.getState().close();
}

export function ProviderSettingsHost() {
  const open = useProviderSettingsStore((state) => state.visible);
  return (
    <DeferredOverlay
      open={open}
      load={loadProviderSettingsHost}
      onClose={closeProviderSettingsHost}
    />
  );
}

async function loadWorkspaceSetupDialog() {
  const module = await import("@/components/workspace-setup-dialog");
  return { default: module.WorkspaceSetupDialog };
}

function closeWorkspaceSetupDialog() {
  useWorkspaceSetupStore.getState().clearWorkspaceSetup();
}

export function WorkspaceSetupDialog() {
  const open = useWorkspaceSetupStore((state) => state.pendingWorkspaceSetup !== null);
  return (
    <DeferredOverlay
      open={open}
      load={loadWorkspaceSetupDialog}
      onClose={closeWorkspaceSetupDialog}
    />
  );
}

async function loadKeyboardShortcutsDialog() {
  const module = await import("@/components/keyboard-shortcuts-dialog");
  return { default: module.KeyboardShortcutsDialog };
}

function closeKeyboardShortcutsDialog() {
  useKeyboardShortcutsStore.getState().setShortcutsDialogOpen(false);
}

export function KeyboardShortcutsDialog() {
  const open = useKeyboardShortcutsStore((state) => state.shortcutsDialogOpen);
  return (
    <DeferredOverlay
      open={open}
      load={loadKeyboardShortcutsDialog}
      onClose={closeKeyboardShortcutsDialog}
    />
  );
}

async function loadAppDiagnosticHost() {
  const module = await import("@/components/app-diagnostic-host");
  return { default: module.AppDiagnosticHost };
}

function closeAppDiagnosticHost() {
  useAppDiagnosticStore.getState().close();
}

export function AppDiagnosticHost() {
  const open = useAppDiagnosticStore((state) => state.visible);
  return (
    <DeferredOverlay open={open} load={loadAppDiagnosticHost} onClose={closeAppDiagnosticHost} />
  );
}

async function loadProjectMoveModalHost() {
  const module = await import("@/workspace/project-move/modal");
  return { default: module.ProjectMoveModalHost };
}

function closeProjectMoveModalHost() {
  useProjectMoveRequest.getState().close();
}

export function ProjectMoveModalHost() {
  const open = useProjectMoveRequest((state) => state.request !== null);
  return (
    <DeferredOverlay
      open={open}
      load={loadProjectMoveModalHost}
      onClose={closeProjectMoveModalHost}
    />
  );
}

async function loadSidebarFolderDialogHost() {
  const module = await import("@/sidebar-folders/dialogs");
  return { default: module.SidebarFolderDialogHost };
}

function closeSidebarFolderDialogHost() {
  useSidebarFolderDialog.getState().close();
}

export function SidebarFolderDialogHost() {
  const open = useSidebarFolderDialog((state) => state.request !== null);
  return (
    <DeferredOverlay
      open={open}
      load={loadSidebarFolderDialogHost}
      onClose={closeSidebarFolderDialogHost}
    />
  );
}
