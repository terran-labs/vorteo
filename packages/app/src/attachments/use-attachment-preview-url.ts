import { useEffect, useRef, useState } from "react";
import {
  peekAttachmentPreviewUrl,
  shareAttachmentPreviewUrl,
} from "@/attachments/shared-preview-url";
import type { AttachmentMetadata } from "@/attachments/types";

export function useAttachmentPreviewUrl(
  attachment: AttachmentMetadata | null | undefined,
): string | null {
  const [url, setUrl] = useState(() => peekAttachmentPreviewUrl(attachment));
  const attachmentRef = useRef(attachment);
  attachmentRef.current = attachment;

  const id = attachment?.id;
  const storageType = attachment?.storageType;
  const storageKey = attachment?.storageKey;
  const mimeType = attachment?.mimeType;

  useEffect(() => {
    const current = attachmentRef.current;
    if (!current) {
      setUrl(null);
      return;
    }

    let disposed = false;
    const preview = shareAttachmentPreviewUrl(current);
    void (async () => {
      try {
        const loaded = await preview.loaded;
        if (!disposed) setUrl(loaded);
      } catch (error) {
        console.error("[attachments] Failed to resolve preview URL", {
          attachmentId: current.id,
          error,
        });
        if (!disposed) setUrl(null);
      }
    })();

    return () => {
      disposed = true;
      preview.release();
    };
  }, [id, storageType, storageKey, mimeType]);

  return url;
}
