import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { getIsElectron, isWeb } from "@/constants/platform";

/** Served from `public/`; the name is a hash of the file, checked by browser.test.ts. */
export const WEB_PUSH_WORKER_URL = "/push-worker-4b9606a047649c75.js";
const QUESTION_TAG_PREFIX = "question:";

/**
 * - `unsupported`: this browser has no Web Push.
 * - `needs_install`: iPhone and iPad offer Web Push only to a web app on the Home Screen.
 * - `blocked`: the person or a browser policy denied notifications for this site.
 */
export type WebPushStatus = "unsupported" | "needs_install" | "blocked" | "off" | "on";

export class WebPushError extends Error {
  constructor(
    /** `blocked`, `dismissed`, `worker_unavailable`, or the Host's refusal code. */
    readonly code: string,
  ) {
    super(`Browser notifications could not be turned on: ${code}`);
    this.name = "WebPushError";
  }
}

type WebPushClient = Pick<
  DaemonClient,
  "webPushPublicKey" | "subscribeWebPush" | "unsubscribeWebPush"
>;

function isAppleTouchDevice(): boolean {
  return (
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
  );
}

function hasWebPush(): boolean {
  return "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
}

function decodeKey(key: string): Uint8Array<ArrayBuffer> {
  const padded = key.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function encodeKey(buffer: ArrayBuffer | null): string | null {
  if (!buffer) return null;
  const binary = String.fromCharCode(...new Uint8Array(buffer));
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

async function currentSubscription(): Promise<PushSubscription | null> {
  const registration = await navigator.serviceWorker.getRegistration("/");
  return (await registration?.pushManager.getSubscription()) ?? null;
}

function belongsTo(subscription: PushSubscription, hostPublicKey: string): boolean {
  return encodeKey(subscription.options.applicationServerKey) === hostPublicKey;
}

interface WireSubscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

function toWire(subscription: PushSubscription): WireSubscription {
  const { endpoint, keys } = subscription.toJSON();
  if (!endpoint || !keys?.p256dh || !keys.auth) throw new WebPushError("invalid_keys");
  return { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } };
}

/** What this browser can do, and whether it is subscribed to the Host with this public key. */
export async function readWebPushStatus(hostPublicKey: string | null): Promise<WebPushStatus> {
  if (!isWeb || getIsElectron()) return "unsupported";
  if (!hasWebPush()) return isAppleTouchDevice() ? "needs_install" : "unsupported";
  if (Notification.permission === "denied") return "blocked";
  if (Notification.permission !== "granted" || !hostPublicKey) return "off";
  const subscription = await currentSubscription();
  return subscription && belongsTo(subscription, hostPublicKey) ? "on" : "off";
}

/** Call synchronously from the tap: browsers show the prompt only for a direct user gesture. */
export function requestWebPushPermission(): Promise<NotificationPermission> {
  return Notification.requestPermission();
}

export async function enableWebPush(
  client: WebPushClient,
  permission: Promise<NotificationPermission>,
): Promise<void> {
  const answer = await permission;
  if (answer !== "granted") throw new WebPushError(answer === "denied" ? "blocked" : "dismissed");
  const hostPublicKey = client.webPushPublicKey();
  if (!hostPublicKey) throw new WebPushError("owner_app_only");

  // Fails when the served interface predates the worker file: the page then gets HTML back.
  await navigator.serviceWorker.register(WEB_PUSH_WORKER_URL, { scope: "/" }).catch(() => {
    throw new WebPushError("worker_unavailable");
  });
  const registration = await navigator.serviceWorker.ready;
  let subscription = await registration.pushManager.getSubscription();
  // A browser holds one subscription per site; one made for another Host's key is replaced.
  if (subscription && !belongsTo(subscription, hostPublicKey)) {
    await subscription.unsubscribe();
    subscription = null;
  }
  subscription ??= await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: decodeKey(hostPublicKey),
  });
  const refusal = await client.subscribeWebPush(toWire(subscription));
  if (refusal) {
    await subscription.unsubscribe();
    throw new WebPushError(refusal);
  }
}

/** The browser stops receiving first, so a failed Host call cannot leave pushes arriving. */
export async function disableWebPush(client: WebPushClient | null): Promise<void> {
  const subscription = await currentSubscription();
  if (!subscription) return;
  const { endpoint } = subscription;
  await subscription.unsubscribe();
  const hostPublicKey = client?.webPushPublicKey();
  if (client && hostPublicKey) await client.unsubscribeWebPush(endpoint);
}

/**
 * Run when a Host connects. Re-sends this browser's subscription, which restores a record the
 * Host lost and tells it which app install owns the subscription, and moves an existing
 * registration to the current worker file. It never subscribes a browser that has not opted in.
 */
export async function syncWebPush(client: WebPushClient): Promise<void> {
  if (!isWeb || getIsElectron() || !hasWebPush()) return;
  const hostPublicKey = client.webPushPublicKey();
  if (!hostPublicKey || Notification.permission !== "granted") return;
  const registration = await navigator.serviceWorker.getRegistration("/");
  const subscription = await registration?.pushManager.getSubscription();
  if (!registration || !subscription || !belongsTo(subscription, hostPublicKey)) return;
  const workerUrl = registration.active?.scriptURL;
  if (workerUrl && new URL(workerUrl).pathname !== WEB_PUSH_WORKER_URL)
    await navigator.serviceWorker.register(WEB_PUSH_WORKER_URL, { scope: "/" });
  await client.subscribeWebPush(toWire(subscription));
}

/** Clears cached question and preview images on Host removal or sign-out. */
export async function clearCachedMedia(): Promise<void> {
  if (!isWeb || getIsElectron()) return;
  if (typeof caches !== "undefined") {
    await caches.delete("vorteo-media-v1").catch(() => {});
  }
  if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
    try {
      navigator.serviceWorker.controller?.postMessage({ type: "vorteo:clear-media-cache" });
      const registration = await navigator.serviceWorker.getRegistration("/");
      registration?.active?.postMessage({ type: "vorteo:clear-media-cache" });
    } catch {
      /* Cache Storage was already deleted directly above when available. */
    }
  }
}

/** Clears question notifications once the app is on screen, where the questions are listed. */
export async function clearQuestionNotifications(): Promise<void> {
  if (!isWeb || getIsElectron() || !("serviceWorker" in navigator)) return;
  const registration = await navigator.serviceWorker.getRegistration("/");
  const notifications = (await registration?.getNotifications()) ?? [];
  for (const notification of notifications) {
    if (notification.tag.startsWith(QUESTION_TAG_PREFIX)) notification.close();
  }
}

function isLocalDevOrigin(): boolean {
  const hostname = globalThis.location?.hostname;
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]" ||
    Boolean(hostname?.endsWith(".localhost"))
  );
}

function isRunningLiveDevDocument(): boolean {
  if (typeof document === "undefined") return false;
  return Boolean(
    document.querySelector('meta[name="vorteo-live-revision"]') ||
    document.querySelector('#vorteo-live-dev-marker[data-state="live"]'),
  );
}

/**
 * Registers the published PWA app-shell + Web Push service worker on non-localhost static
 * deployments so Android PWA resumes paint immediately even after Chrome evicts the tab.
 * Skips localhost and Live Dev pages so local development never serves a cached static shell.
 */
export async function registerAppShellServiceWorker(): Promise<void> {
  if (
    !isWeb ||
    getIsElectron() ||
    typeof navigator === "undefined" ||
    !("serviceWorker" in navigator)
  )
    return;
  if (isLocalDevOrigin() || isRunningLiveDevDocument()) return;
  try {
    await navigator.serviceWorker.register(WEB_PUSH_WORKER_URL, { scope: "/" });
  } catch {
    // Best-effort: older coordinators or restricted browsers may reject worker registration.
  }
}
