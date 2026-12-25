import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { DropdownTrigger } from "@/components/ui/dropdown-trigger";

/** Picks which version is on screen. The newest is the one being edited, shown as null. */
export function VersionMenu({
  versions,
  viewing,
  onView,
}: {
  versions: readonly number[];
  viewing: number | null;
  onView: (version: number | null) => void;
}) {
  const { t } = useTranslation();
  const newest = versions.at(-1);
  if (newest === undefined) return null;
  const words = (version: number) =>
    t(version === newest ? "graphFlows.newest" : "graphFlows.version", { version });
  return (
    <DropdownMenu>
      <DropdownTrigger size="sm" testID="flow-versions">
        {words(viewing ?? newest)}
      </DropdownTrigger>
      <DropdownMenuContent side="bottom" align="start" width={220}>
        {versions.toReversed().map((version) => (
          <VersionOption
            key={version}
            version={version}
            newest={version === newest}
            label={words(version)}
            selected={version === (viewing ?? newest)}
            onView={onView}
          />
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function VersionOption({
  version,
  newest,
  label,
  selected,
  onView,
}: {
  version: number;
  newest: boolean;
  label: string;
  selected: boolean;
  onView: (version: number | null) => void;
}) {
  const view = useCallback(() => onView(newest ? null : version), [newest, onView, version]);
  return (
    <DropdownMenuItem onSelect={view} selected={selected}>
      {label}
    </DropdownMenuItem>
  );
}
