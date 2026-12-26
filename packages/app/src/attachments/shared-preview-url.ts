import { releaseAttachmentPreviewUrl, resolveAttachmentPreviewUrl } from "@/attachments/service";
import type { AttachmentMetadata } from "@/attachments/types";

/**
 * How long a picture nobody shows stays loaded. A new thread's first message moves from the draft
 * to the thread, and that thread can take a moment to appear.
 */
const KEEP_UNUSED_MS = 5_000;

interface SharedPreview {
  attachment: AttachmentMetadata;
  users: number;
  url: string | null;
  loaded: Promise<string>;
  expiry: ReturnType<typeof setTimeout> | null;
}

const previews = new Map<string, SharedPreview>();

function previewKey(attachment: AttachmentMetadata): string {
  const { storageType, storageKey, id, mimeType } = attachment;
  return JSON.stringify([storageType, storageKey, id, mimeType]);
}

function startPreview(key: string, attachment: AttachmentMetadata): SharedPreview {
  const preview: SharedPreview = {
    attachment,
    users: 0,
    url: null,
    loaded: resolveAttachmentPreviewUrl(attachment),
    expiry: null,
  };
  previews.set(key, preview);
  void rememberUrl(key, preview);
  return preview;
}

async function rememberUrl(key: string, preview: SharedPreview): Promise<void> {
  try {
    preview.url = await preview.loaded;
  } catch {
    // The next view to ask for this picture tries again.
    forgetPreview(key, preview);
  }
}

function forgetPreview(key: string, preview: SharedPreview): void {
  if (previews.get(key) === preview) previews.delete(key);
}

async function releasePreview(preview: SharedPreview): Promise<void> {
  try {
    const url = await preview.loaded;
    await releaseAttachmentPreviewUrl({ attachment: preview.attachment, url });
  } catch {
    // A picture that never loaded has nothing to release, and its view reported the failure.
  }
}

/** The picture's address if a view has already loaded it, so another can draw it at once. */
export function peekAttachmentPreviewUrl(
  attachment: AttachmentMetadata | null | undefined,
): string | null {
  if (!attachment) return null;
  return previews.get(previewKey(attachment))?.url ?? null;
}

/** Views of one picture share its address. Call `release` once the view is done with it. */
export function shareAttachmentPreviewUrl(attachment: AttachmentMetadata): {
  loaded: Promise<string>;
  release: () => void;
} {
  const key = previewKey(attachment);
  const preview = previews.get(key) ?? startPreview(key, attachment);
  preview.users += 1;
  if (preview.expiry !== null) {
    clearTimeout(preview.expiry);
    preview.expiry = null;
  }
  return {
    loaded: preview.loaded,
    release: () => {
      preview.users -= 1;
      if (preview.users > 0) return;
      preview.expiry = setTimeout(() => {
        forgetPreview(key, preview);
        void releasePreview(preview);
      }, KEEP_UNUSED_MS);
    },
  };
}
