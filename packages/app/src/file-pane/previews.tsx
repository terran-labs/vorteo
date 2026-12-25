import { useCallback, useMemo } from "react";
import { RetainedPanel } from "@/components/retained-panel";
import type { FilePreview, OpenFilePreviews } from "./open-files";
import { FilePane } from "./pane";

interface FilePreviewsProps {
  serverId: string;
  workspaceRoot: string;
  previews: OpenFilePreviews;
  onModifiedChange: (path: string, modified: boolean) => void;
}

/**
 * The Files tab's preview. A file left with unsaved changes stays mounted out of sight, so its
 * autosave still runs, and an edit that cannot be saved is still there, with its notice, on return.
 */
export function FilePreviews({ previews, ...props }: FilePreviewsProps) {
  return previews.files.map((file) => (
    <RetainedPanel key={file.path} active={file.path === previews.selectedPath}>
      <PreviewedFile file={file} {...props} />
    </RetainedPanel>
  ));
}

function PreviewedFile({
  file: { path, revision },
  serverId,
  workspaceRoot,
  onModifiedChange,
}: Omit<FilePreviewsProps, "previews"> & { file: FilePreview }) {
  const location = useMemo(() => ({ path }), [path]);
  const handleModifiedChange = useCallback(
    (modified: boolean) => onModifiedChange(path, modified),
    [onModifiedChange, path],
  );
  return (
    <FilePane
      serverId={serverId}
      workspaceRoot={workspaceRoot}
      location={location}
      navigationRevision={revision}
      onModifiedChange={handleModifiedChange}
    />
  );
}
