/**
 * @vitest-environment jsdom
 */
import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AttachmentMetadata, AttachmentStore } from "@/attachments/types";
import { __setAttachmentStoreForTests } from "./store";
import { useAttachmentPreviewUrl } from "./use-attachment-preview-url";

let loads = 0;
let failNextLoad = false;
const released: string[] = [];

const store: AttachmentStore = {
  storageType: "web-indexeddb",
  save: () => Promise.reject(new Error("unused")),
  encodeBase64: () => Promise.reject(new Error("unused")),
  async resolvePreviewUrl({ attachment }) {
    if (failNextLoad) {
      failNextLoad = false;
      throw new Error("storage is busy");
    }
    loads += 1;
    return `blob:${attachment.id}:${loads}`;
  },
  async releasePreviewUrl({ url }) {
    released.push(url);
  },
  async delete() {},
  async garbageCollect() {},
};

function picture(id: string): AttachmentMetadata {
  return { id, mimeType: "image/png", storageType: "web-indexeddb", storageKey: id, createdAt: 1 };
}

beforeEach(() => {
  loads = 0;
  released.length = 0;
  __setAttachmentStoreForTests(store);
});

afterEach(() => {
  vi.useRealTimers();
  __setAttachmentStoreForTests(null);
});

it("shows a sent picture at once when its message moves to the new thread", async () => {
  const draft = renderHook(() => useAttachmentPreviewUrl(picture("first")));
  await waitFor(() => expect(draft.result.current).toBe("blob:first:1"));

  vi.useFakeTimers();
  draft.unmount();
  const shown: (string | null)[] = [];
  const thread = renderHook(() => {
    const url = useAttachmentPreviewUrl(picture("first"));
    shown.push(url);
    return url;
  });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(new Set(shown)).toEqual(new Set(["blob:first:1"]));
  expect(released).toEqual([]);

  // Once no view shows it, the picture's memory is given back.
  thread.unmount();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(released).toEqual(["blob:first:1"]);
});

it("tries a picture again in the next view after a failed load", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  failNextLoad = true;
  const first = renderHook(() => useAttachmentPreviewUrl(picture("retry")));
  await waitFor(() => expect(error).toHaveBeenCalled());
  expect(first.result.current).toBeNull();

  const second = renderHook(() => useAttachmentPreviewUrl(picture("retry")));
  await waitFor(() => expect(second.result.current).toBe("blob:retry:1"));
  error.mockRestore();
});
