import { useMemo, useState, type ReactNode } from "react";
import { Folder, Plus } from "lucide-react-native";
import { withUnistyles } from "react-native-unistyles";
import {
  sidebarTrailingActionStyles,
  useSidebarRowActionFill,
} from "@/components/sidebar/trailing-actions";
import { useSidebarActionSize } from "@/components/sidebar/use-sidebar-action-size";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { PressHighlight } from "@/components/ui/press-highlight";
import { Tooltip, TooltipContent, TooltipText, TooltipTrigger } from "@/components/ui/tooltip";
import type { Theme } from "@/styles/theme";
import { NEW_FOLDER_LABEL, NEW_LABEL, NEW_THREAD_LABEL } from "./words";

const ThemedPlus = withUnistyles(Plus);
const ThemedFolder = withUnistyles(Folder);
const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const newThreadMenuIcon = <ThemedPlus size={14} uniProps={mutedColorMapping} />;
const newFolderMenuIcon = <ThemedFolder size={14} uniProps={mutedColorMapping} />;

export interface NewRequest {
  kind: "folder" | "thread";
  parentId: string | null;
}

interface NewButtonProps {
  parentId: string | null;
  onNew: (request: NewRequest) => void;
  /** False where no dialog would answer a new folder. */
  offersFolder?: boolean;
  testID?: string;
}

interface NewButtonHandlers {
  folder: () => void;
  thread: () => void;
}

export function newButtonHandlers({
  parentId,
  onNew,
}: Pick<NewButtonProps, "parentId" | "onNew">): NewButtonHandlers {
  return {
    folder() {
      onNew({ kind: "folder", parentId });
    },
    thread() {
      onNew({ kind: "thread", parentId });
    },
  };
}

/**
 * Inside a folder row (`parentId !== null`), pressing `+` creates a new thread directly; creating a
 * subfolder lives in the row's `⋮` menu. At top level (`parentId === null`), it offers both.
 */
export function NewButton({
  parentId,
  onNew,
  offersFolder = true,
  testID = `folder-sidebar-new-${parentId ?? "top"}`,
}: NewButtonProps): ReactNode {
  const [open, setOpen] = useState(false);
  const actionSize = useSidebarActionSize();
  const fillRow = useSidebarRowActionFill();
  const style = useMemo(
    () =>
      fillRow
        ? sidebarTrailingActionStyles.kebabFullHeight
        : [sidebarTrailingActionStyles.kebab, actionSize],
    [actionSize, fillRow],
  );
  const handlers = useMemo(() => newButtonHandlers({ parentId, onNew }), [onNew, parentId]);
  if (parentId !== null) {
    return (
      <Tooltip delayDuration={300} enabledOnMobile={false}>
        <TooltipTrigger asChild>
          <PressHighlight
            style={style}
            accessibilityRole="button"
            accessibilityLabel={NEW_THREAD_LABEL}
            testID={testID}
            onPress={handlers.thread}
          >
            <ThemedPlus size={14} uniProps={mutedColorMapping} />
          </PressHighlight>
        </TooltipTrigger>
        <TooltipContent>
          <TooltipText label={NEW_THREAD_LABEL} />
        </TooltipContent>
      </Tooltip>
    );
  }
  return (
    <DropdownMenu compactMode="sheet" open={open} onOpenChange={setOpen}>
      <Tooltip delayDuration={300} enabledOnDesktop={!open} enabledOnMobile={false}>
        <TooltipTrigger asChild passive>
          <DropdownMenuTrigger
            style={style}
            accessibilityRole="button"
            accessibilityLabel={NEW_LABEL}
            testID={testID}
          >
            <ThemedPlus size={14} uniProps={mutedColorMapping} />
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent>
          <TooltipText label={NEW_LABEL} />
        </TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" width={220} sheetTitle={NEW_LABEL}>
        <DropdownMenuItem
          leading={newThreadMenuIcon}
          onSelect={handlers.thread}
          testID={`${testID}-thread`}
        >
          {NEW_THREAD_LABEL}
        </DropdownMenuItem>
        {offersFolder ? (
          <DropdownMenuItem
            leading={newFolderMenuIcon}
            onSelect={handlers.folder}
            testID={`${testID}-folder`}
          >
            {NEW_FOLDER_LABEL}
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
