import type { ReactNode } from "react";
import { InstallationRestartBanner } from "@/execution-installation/panel";
import { MaintenanceSidebarRow } from "@/execution-installation/maintenance-status";
import { FolderTidyMaintenanceNotice } from "@/folders-view/dialogs/tidy-notice";
import { SidebarSyncNotice } from "@/sidebar-state/status";
import { SidebarGlobalCards } from "./global-cards";
import { SidebarReconnectingNotice } from "./reconnecting-notice";

/** Status and decisions that stay available when Settings replaces workspace navigation. */
export function SidebarStatusRows({
  surface = "sidebar",
  includeGlobalCards = true,
  includeFolderMaintenance = false,
  onBeforeNavigate,
  children,
}: {
  surface?: "sidebar" | "rail" | "phone-settings";
  /** False while the sidebar lists the global cards in its Home panel instead. */
  includeGlobalCards?: boolean;
  /** True in the main workspace sidebar where folder tidy dialogs are hosted. */
  includeFolderMaintenance?: boolean;
  onBeforeNavigate?: () => void;
  children?: ReactNode;
}) {
  const rail = surface === "rail";
  return (
    <>
      <InstallationRestartBanner
        placement={rail ? "rail" : "sidebar"}
        onBeforeNavigate={onBeforeNavigate}
      />
      {rail || !includeGlobalCards ? null : (
        <SidebarGlobalCards onBeforeNavigate={onBeforeNavigate} />
      )}
      {!rail && includeFolderMaintenance ? <FolderTidyMaintenanceNotice /> : null}
      <SidebarReconnectingNotice compact={rail} />
      <SidebarSyncNotice compact={rail} />
      {children}
      {surface === "phone-settings" ? null : (
        <MaintenanceSidebarRow rail={rail} onBeforeNavigate={onBeforeNavigate} />
      )}
    </>
  );
}
