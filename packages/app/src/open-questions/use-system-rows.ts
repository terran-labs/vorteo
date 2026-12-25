import { useRouter } from "expo-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import { healthCardAnchorId, revealHealthCard } from "@/execution-installation/health-cards";
import { upgradesStillOpen } from "@/execution-installation/installation-upgrades-model";
import { useOwnerAccess } from "@/execution-installation/owner-access";
import {
  useInstallationOwnerClient,
  useInstallationSystemModel,
  useOpenSystemHealth,
  useSystemAttention,
} from "@/execution-installation/panel";
import { useInstallationUpgradeStatus } from "@/execution-installation/use-installation-upgrades";
import { requestSettingsJump } from "@/screens/settings/settings-jump";
import { useHealthExtrasCount } from "@/screens/settings/system/health-extras";
import { upgradesNeedingReview } from "@/screens/settings/system/health-model";
import type { InstallationUpdateState } from "./installation-update";
import { readExecutionInstallation } from "@/execution-installation/policy";
import { useInstallationSettings } from "@/execution-installation/settings";
import {
  collectSystemRows,
  skillReviewComputers,
  systemRowsSummary,
  type SystemRow,
} from "./system-rows";

/** A row pressed while locked is followed for this long after the unlock, then dropped. */
const UNLOCK_FOLLOW_MS = 10_000;

/**
 * The installation's own items as rows of the Questions list: what the System button counted,
 * by the same rules, minus the update when the list already shows it as its own row.
 */
export function useSystemRows(update: InstallationUpdateState | null): {
  rows: SystemRow[];
  count: number;
  fault: boolean;
  /** Every source has loaded, so an item that is not listed has gone. */
  settled: boolean;
} {
  const model = useInstallationSystemModel();
  const { items, locked, loaded } = useSystemAttention(model);
  const extras = useHealthExtrasCount();
  const upgrades = useInstallationUpgradeStatus(useInstallationOwnerClient());
  const listedUpgradeId = update?.entry.upgrade.id ?? null;
  // The update row stands in for the "upgrades" item only when it is every update needing review.
  const updateListed = useMemo(() => {
    if (!listedUpgradeId) return false;
    return upgradesNeedingReview(upgradesStillOpen(upgrades.data)).every(
      (upgrade) => upgrade.id === listedUpgradeId,
    );
  }, [listedUpgradeId, upgrades.data]);
  const sources = useInstallationSettings().data?.sources;
  const settled = loaded && upgrades.data !== undefined && sources !== undefined;
  return useMemo(() => {
    const skillReviews = skillReviewComputers(sources, readExecutionInstallation()?.environments);
    const rows = collectSystemRows({ items, extras, locked, updateListed, skillReviews });
    return { rows, ...systemRowsSummary(rows), settled };
  }, [extras, items, locked, settled, sources, updateListed]);
}

/**
 * Opens what a row stands for. With Settings on screen it goes where the item's Fix goes: the
 * card that resolves it, expanded and focused. From anywhere else it opens the System health
 * list, as the System button did, with the item's section already expanding.
 *
 * A row that needs owner access asks to unlock first and then carries on to the same item.
 */
export function useOpenSystemRow(
  rows: readonly SystemRow[],
  onBeforeNavigate?: () => void,
): {
  open: (row: SystemRow) => void;
  unlockVisible: boolean;
  closeUnlock: () => void;
} {
  const router = useRouter();
  const openHealth = useOpenSystemHealth(onBeforeNavigate);
  const locked = useOwnerAccess().status === "locked";
  const [awaiting, setAwaiting] = useState<SystemRow | null>(null);
  const [unlockVisible, setUnlockVisible] = useState(false);
  const closeUnlock = useCallback(() => setUnlockVisible(false), []);

  const go = useCallback(
    (row: SystemRow) => {
      const item = row.item;
      if (row.setting) {
        onBeforeNavigate?.();
        if (requestSettingsJump(row.setting)) return;
        router.push(`/settings/skills?setting=${row.setting.settingId}`);
        return;
      }
      if (!item) {
        openHealth();
        return;
      }
      if (item.card && item.cardHost) {
        revealHealthCard(item.card, item.cardHost);
        const target = {
          pane: item.pane,
          anchorId: healthCardAnchorId(item.cardHost, item.card),
          focus: true,
        };
        onBeforeNavigate?.();
        // A sheet takes focus itself; the open page must not scroll under it.
        if (item.cardInSheet && requestSettingsJump({ pane: item.pane })) return;
        if (!requestSettingsJump(target)) openHealth();
        return;
      }
      onBeforeNavigate?.();
      if (requestSettingsJump({ pane: item.pane, settingId: item.settingId })) return;
      if (item.settingId) router.push(`/settings/system?setting=${item.settingId}`);
      else openHealth();
    },
    [onBeforeNavigate, openHealth, router],
  );

  const open = useCallback(
    (row: SystemRow) => {
      if (row.needsUnlock && locked) {
        setAwaiting(row);
        setUnlockVisible(true);
        return;
      }
      go(row);
    },
    [go, locked],
  );

  useEffect(() => {
    if (unlockVisible || !awaiting) return;
    // The dialog closes itself once access unlocks; any other close is a cancel.
    if (locked) {
      setAwaiting(null);
      return;
    }
    // Locked rows know only public counts. Follow the unlocked row for the same card once it
    // loads; one that never appears no longer needs the owner, and the timer below drops it.
    const card = awaiting.item?.card;
    const current = card ? rows.find((row) => !row.needsUnlock && row.item?.card === card) : null;
    if (card && !current) return;
    setAwaiting(null);
    go(current ?? { ...awaiting, item: undefined });
  }, [awaiting, go, locked, rows, unlockVisible]);

  useEffect(() => {
    if (!awaiting || unlockVisible) return;
    const timer = setTimeout(() => setAwaiting(null), UNLOCK_FOLLOW_MS);
    return () => clearTimeout(timer);
  }, [awaiting, unlockVisible]);

  return { open, unlockVisible, closeUnlock };
}
