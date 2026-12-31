import { useEffect, useRef, useState, type ReactNode } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { getMimeTypeFromPath } from "@/attachments/file-types";
import type { PickedImageAttachmentInput } from "@/hooks/image-attachment-picker";

function resolveDroppedFileMime(file: File): string {
  const raw = file.type.trim().toLowerCase();
  if (raw === "image/jpg") return "image/jpeg";
  if (raw) return raw;
  return getMimeTypeFromPath(file.name) || "application/octet-stream";
}

function collectClipboardFiles(data: DataTransfer | null): File[] {
  if (!data) return [];
  if (data.files.length > 0) return Array.from(data.files);
  const items: File[] = [];
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== "file") continue;
    const file = item.getAsFile();
    if (file) items.push(file);
  }
  return items;
}

/**
 * Nested web event boundary keeping file/image paste and drag-and-drop scoped inside an Open
 * Question reply box so attachments never leak into the main chat composer.
 */
export function QuestionAnswerMediaInput({
  children,
  enabled,
  add,
  disabled,
}: {
  children: ReactNode;
  enabled: boolean;
  add(files: PickedImageAttachmentInput[]): void;
  disabled: boolean;
  onError?: (message: string) => void;
}) {
  const target = useRef<View>(null);
  const dragDepth = useRef(0);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    if (!enabled) {
      dragDepth.current = 0;
      setDragging(false);
      return;
    }
    const node = target.current as unknown as HTMLElement | null;
    if (!node) return;

    const accept = (files: File[]) => {
      if (disabled || files.length === 0) return;
      const accepted: PickedImageAttachmentInput[] = files.map((file) => ({
        source: { kind: "blob", blob: file },
        mimeType: resolveDroppedFileMime(file),
        fileName: file.name || undefined,
      }));
      if (accepted.length > 0) {
        add(accepted);
      }
    };

    const paste = (event: ClipboardEvent) => {
      const files = collectClipboardFiles(event.clipboardData);
      if (!files.length) return;
      event.stopPropagation();
      event.preventDefault();
      accept(files);
    };

    const dragEnter = (event: DragEvent) => {
      if (!Array.from(event.dataTransfer?.types ?? []).includes("Files")) return;
      event.stopPropagation();
      event.preventDefault();
      dragDepth.current += 1;
      if (!disabled) setDragging(true);
    };

    const dragOver = (event: DragEvent) => {
      if (!Array.from(event.dataTransfer?.types ?? []).includes("Files")) return;
      event.stopPropagation();
      event.preventDefault();
    };

    const dragLeave = (event: DragEvent) => {
      if (!Array.from(event.dataTransfer?.types ?? []).includes("Files")) return;
      event.stopPropagation();
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (dragDepth.current === 0) setDragging(false);
    };

    const drop = (event: DragEvent) => {
      dragDepth.current = 0;
      setDragging(false);
      if (!event.dataTransfer?.files.length) return;
      event.stopPropagation();
      event.preventDefault();
      accept(Array.from(event.dataTransfer.files));
    };

    node.addEventListener("paste", paste);
    node.addEventListener("dragenter", dragEnter);
    node.addEventListener("dragover", dragOver);
    node.addEventListener("dragleave", dragLeave);
    node.addEventListener("drop", drop);
    return () => {
      node.removeEventListener("paste", paste);
      node.removeEventListener("dragenter", dragEnter);
      node.removeEventListener("dragover", dragOver);
      node.removeEventListener("dragleave", dragLeave);
      node.removeEventListener("drop", drop);
    };
  }, [add, disabled, enabled]);

  return (
    <View ref={target} style={dragging ? styles.dragging : undefined}>
      {children}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  dragging: {
    borderRadius: theme.borderRadius.md,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.accent,
    backgroundColor: theme.colors.accentSubtle,
    padding: theme.spacing[1],
  },
}));
