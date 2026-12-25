import { useCallback, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import type { ItemKind } from "../model/draft";

const ALL_KINDS: readonly ItemKind[] = ["step", "choose", "repeat", "together", "for-each", "end"];

/** A menu of the kinds of item, opened by the trigger given as its child. */
export function KindMenu<Kind extends ItemKind>({
  kinds,
  onPick,
  children,
}: {
  kinds: readonly Kind[];
  onPick: (kind: Kind) => void;
  children: ReactElement;
}) {
  return (
    <DropdownMenu>
      {children}
      <DropdownMenuContent side="bottom" align="start" width={280}>
        {kinds.map((kind) => (
          <KindOption key={kind} kind={kind} onPick={onPick} />
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function AddMenu({
  onPick,
  children,
}: {
  onPick: (kind: ItemKind) => void;
  children: ReactElement;
}) {
  return (
    <KindMenu kinds={ALL_KINDS} onPick={onPick}>
      {children}
    </KindMenu>
  );
}

function KindOption<Kind extends ItemKind>({
  kind,
  onPick,
}: {
  kind: Kind;
  onPick: (kind: Kind) => void;
}) {
  const { t } = useTranslation();
  const pick = useCallback(() => onPick(kind), [kind, onPick]);
  return (
    <DropdownMenuItem
      onSelect={pick}
      description={t(`graphFlows.kindHints.${kind}`)}
      testID={`flow-kind-${kind}`}
    >
      {t(`graphFlows.kinds.${kind}`)}
    </DropdownMenuItem>
  );
}
