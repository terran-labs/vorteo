export interface FilePreview {
  path: string;
  revision: number;
  /** The file has changes that are not on disk: waiting to save, failed or in conflict. */
  modified: boolean;
}

/** The files the Files tab keeps open: the selected one, and every other with unsaved changes. */
export interface OpenFilePreviews {
  selectedPath: string | null;
  files: readonly FilePreview[];
}

export const NO_FILE_PREVIEWS: OpenFilePreviews = { selectedPath: null, files: [] };

/** Shows a file. Files keep their order, so showing one never moves another's editor. */
export function selectFilePreview(current: OpenFilePreviews, path: string): OpenFilePreviews {
  const opened = current.files.some((file) => file.path === path)
    ? current.files.map((file) =>
        file.path === path ? { ...file, revision: file.revision + 1 } : file,
      )
    : [...current.files, { path, revision: 1, modified: false }];
  return dropSavedPreviews({ selectedPath: path, files: opened });
}

export function setFilePreviewModified(
  current: OpenFilePreviews,
  path: string,
  modified: boolean,
): OpenFilePreviews {
  if (!current.files.some((file) => file.path === path && file.modified !== modified)) {
    return current;
  }
  return dropSavedPreviews({
    ...current,
    files: current.files.map((file) => (file.path === path ? { ...file, modified } : file)),
  });
}

function dropSavedPreviews(previews: OpenFilePreviews): OpenFilePreviews {
  return {
    ...previews,
    files: previews.files.filter((file) => file.modified || file.path === previews.selectedPath),
  };
}
