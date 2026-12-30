import {
  clearCachedMedia,
  clearQuestionNotifications,
  disableWebPush,
  readWebPushStatus,
  syncWebPush,
} from "@/web-push/browser";
import type { RevokePushNotificationsInput, StartPushNotificationsInput } from "./internal/types";

function clearWhenVisible(): void {
  if (document.visibilityState === "visible") void clearQuestionNotifications().catch(() => {});
}

/** Keeps an opted-in browser's Web Push subscription registered with its Host. */
export function startPushNotifications(input: StartPushNotificationsInput): () => void {
  const sync = () => {
    void syncWebPush(input.client).catch((error) =>
      console.warn("[PushNotifications] Failed to sync browser subscription", error),
    );
  };
  if (input.client.isConnected) sync();
  const unsubscribe = input.client.subscribeConnectionStatus((state) => {
    if (state.status === "connected") sync();
  });
  clearWhenVisible();
  document.addEventListener("visibilitychange", clearWhenVisible);
  return () => {
    unsubscribe();
    document.removeEventListener("visibilitychange", clearWhenVisible);
  };
}

export async function revokePushNotifications(input: RevokePushNotificationsInput): Promise<void> {
  // Removing a Host clears cached preview/question media even if Web Push was never enabled.
  await clearCachedMedia().catch(() => {});
  const hostPublicKey = input.client?.webPushPublicKey() ?? null;
  // Only the Host being removed loses its subscription; another Host's stays.
  if (!input.client || !hostPublicKey) return;
  if ((await readWebPushStatus(hostPublicKey)) !== "on") return;
  await disableWebPush(input.client).catch((error) =>
    console.warn("[PushNotifications] Failed to remove browser subscription", error),
  );
}
