import { labPageDescription } from "@/execution-installation/lab-page-status";
import type {
  InstallationType,
  InstallationTypeStatus,
} from "@getpaseo/protocol/installation-type";
import { useCallback, useEffect, useState } from "react";
import { SettingsRow } from "@/components/settings";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { DropdownTrigger } from "@/components/ui/dropdown-trigger";
import { useInstallationOwnerClient } from "@/execution-installation/panel";
import { readExecutionInstallation } from "@/execution-installation/policy";
import { toErrorMessage } from "@/utils/error-messages";

const TYPES: readonly { value: InstallationType; label: string; description: string }[] = [
  {
    value: "stable",
    label: "Stable",
    description:
      "Serves the published interface and installs tagged releases through tracked updates you approve.",
  },
  {
    value: "lab",
    label: "Lab",
    description:
      "Serves the live checkout to signed-in browsers. Host interface edits appear through Fast Refresh.",
  },
];

const BLOCKER_REFRESH_MS = 5_000;

/** Stable or Lab, shared by the installation and shown beside its name. */
export function InstallationTypeRow() {
  const client = useInstallationOwnerClient();
  // Failures show under the row, beside the choice, rather than in a toast.
  const [problem, setProblem] = useState<string | null>(null);
  const [status, setStatus] = useState<InstallationTypeStatus | null>(null);
  const [supported, setSupported] = useState(true);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (!client) return;
    let current = true;
    const load = async () => {
      try {
        const next = await client.installationType();
        if (!current) return;
        setStatus(next);
        setSupported(next !== null);
      } catch (error) {
        if (current) setProblem(toErrorMessage(error));
      }
    };
    void load();
    return () => {
      current = false;
    };
  }, [client]);
  // The blocker changes by itself while a Lab starts, so the row follows it until it clears.
  const waitingRevision = status?.type === "lab" && status.liveBlocker ? status.revision : null;
  useEffect(() => {
    if (!client || !waitingRevision || saving) return;
    let current = true;
    const refresh = async () => {
      try {
        const next = await client.installationType();
        if (current && next) {
          setStatus((previous) => (previous?.revision === waitingRevision ? next : previous));
        }
      } catch {
        // The next refresh tries again; a failed load already shows under the row.
      }
    };
    const timer = setInterval(() => void refresh(), BLOCKER_REFRESH_MS);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [client, waitingRevision, saving]);
  const choose = useCallback(
    async (type: InstallationType) => {
      if (!client || !status || type === status.type) return;
      setSaving(true);
      setProblem(null);
      try {
        setStatus(await client.changeInstallationType(status, type));
      } catch (error) {
        setProblem(toErrorMessage(error));
      } finally {
        setSaving(false);
      }
    },
    [client, status],
  );
  if (!readExecutionInstallation()) return null;
  const selected = TYPES.find((type) => type.value === status?.type);
  let hint = selected?.description ?? "Stable installs tagged releases; Lab evolves itself.";
  if (selected?.value === "lab") {
    hint = status?.liveBlocker
      ? `Lab is not live yet. ${status.liveBlocker}`
      : (labPageDescription() ?? hint);
  }
  if (!client) hint = "Unlock these settings to change the installation type.";
  else if (!supported) hint = "Available after the next System services update.";
  return (
    <SettingsRow
      label="Installation type"
      hint={hint}
      error={problem}
      testID="settings-installation-type"
    >
      <DropdownMenu>
        <DropdownTrigger
          accessibilityRole="button"
          accessibilityLabel={`Installation type: ${selected?.label ?? "unknown"}`}
          disabled={!status || saving}
          testID="settings-installation-type-trigger"
        >
          {selected?.label ?? "Stable"}
        </DropdownTrigger>
        <DropdownMenuContent side="bottom" align="end" width={320}>
          {TYPES.map((type) => (
            <InstallationTypeOption
              key={type.value}
              option={type}
              selected={status?.type === type.value}
              onChoose={choose}
            />
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </SettingsRow>
  );
}

function InstallationTypeOption({
  option,
  selected,
  onChoose,
}: {
  option: (typeof TYPES)[number];
  selected: boolean;
  onChoose: (type: InstallationType) => Promise<void>;
}) {
  const select = useCallback(() => void onChoose(option.value), [onChoose, option.value]);
  return (
    <DropdownMenuItem
      selected={selected}
      description={option.description}
      onSelect={select}
      testID={`settings-installation-type-${option.value}`}
    >
      {option.label}
    </DropdownMenuItem>
  );
}
