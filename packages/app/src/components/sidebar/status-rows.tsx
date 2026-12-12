import { ModelReleaseNotices } from "@/agent-profiles/model-release-notices";
import type { ReactNode } from "react";
import { InstallationRestartBanner } from "@/execution-installation/panel";
import { MaintenanceSidebarRow } from "@/execution-installation/maintenance-status";
import { SidebarSyncNotice } from "@/sidebar-state/status";
import { SidebarGlobalCards } from "./global-cards";

/** Status and decisions that stay available when Settings replaces workspace navigation. */
export function SidebarStatusRows({
  surface = "sidebar",
  onBeforeNavigate,
  children,
}: {
  surface?: "sidebar" | "rail" | "phone-settings";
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
      {rail ? null : <SidebarGlobalCards onBeforeNavigate={onBeforeNavigate} />}
      {rail ? null : <ModelReleaseNotices />}
      <SidebarSyncNotice compact={rail} />
      {children}
      {surface === "phone-settings" ? null : (
        <MaintenanceSidebarRow rail={rail} onBeforeNavigate={onBeforeNavigate} />
      )}
    </>
  );
}
