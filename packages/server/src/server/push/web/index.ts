import type pino from "pino";
import { createHash } from "node:crypto";
import { join } from "node:path";

import {
  assertUsablePushKeys,
  encryptPushMessage,
  InvalidPushKeysError,
  MAX_PUSH_PLAINTEXT_BYTES,
  type PushSubscriptionKeys,
} from "./encryption.js";
import {
  isAllowedPushEndpoint,
  WebPushSubscriptionStore,
  type WebPushSubscription,
} from "./subscriptions.js";
import { loadVapidIdentity } from "./vapid.js";

const REQUEST_TIMEOUT_MS = 10_000;
/** A push service drops a notification its device has not collected within a day. */
const TIME_TO_LIVE_SECONDS = 24 * 60 * 60;

export type WebPushRefusalCode = "endpoint_not_allowed" | "invalid_keys";

export interface WebPushSubscribeInput {
  endpoint: string;
  keys: PushSubscriptionKeys;
  clientId: string;
}

/** Shortens text for a notification, on a character boundary. */
export function clipNotificationText(text: string, maxCharacters: number): string {
  const characters = Array.from(text);
  return characters.length <= maxCharacters
    ? text
    : `${characters.slice(0, maxCharacters - 1).join("")}…`;
}

/** A push topic for any subject: 32 URL-safe base64 characters, the most RFC 8030 allows. */
export function pushTopicFor(subject: string): string {
  return createHash("sha256").update(subject).digest("base64url").slice(0, 32);
}

/** What the service worker receives. No credential or address travels in it. */
export interface WebPushMessage {
  title: string;
  body: string;
  /** Notifications with the same tag replace each other on the device. */
  tag: string;
  data: Record<string, string>;
  /** Keeps the notification on screen until the owner acts on it, where the browser allows. */
  requireInteraction?: boolean;
}

export interface WebPushSendOptions {
  /**
   * Lets the push service replace an undelivered message about the same subject. At most 32
   * URL-safe base64 characters (RFC 8030).
   */
  topic: string;
}

export interface WebPush {
  publicKey: string;
  subscribe(input: WebPushSubscribeInput): WebPushRefusalCode | null;
  unsubscribe(endpoint: string): void;
  send(message: WebPushMessage, options: WebPushSendOptions): Promise<void>;
}

export function createWebPush(options: {
  logger: pino.Logger;
  directory: string;
  now?: () => number;
  fetch?: typeof fetch;
}): WebPush {
  const logger = options.logger.child({ component: "web-push" });
  const now = options.now ?? Date.now;
  const post = options.fetch ?? fetch;
  const vapid = loadVapidIdentity(join(options.directory, "web-push-vapid.json"));
  const store = new WebPushSubscriptionStore(
    logger,
    join(options.directory, "web-push-subscriptions.json"),
  );

  async function deliver(
    target: WebPushSubscription,
    plaintext: Buffer,
    topic: string,
  ): Promise<void> {
    const response = await post(target.endpoint, {
      method: "POST",
      // A push service has no reason to send the Host elsewhere.
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: {
        Authorization: vapid.authorization(target.endpoint, now()),
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        TTL: String(TIME_TO_LIVE_SECONDS),
        Topic: topic,
        Urgency: "high",
      },
      body: new Uint8Array(encryptPushMessage(plaintext, target)),
    });
    if (response.status === 404 || response.status === 410) {
      // The browser unsubscribed or the subscription expired.
      store.remove(target.endpoint);
      return;
    }
    if (!response.ok) {
      logger.warn(
        { status: response.status, pushService: new URL(target.endpoint).hostname },
        "Push service refused a notification",
      );
    }
  }

  return {
    publicKey: vapid.publicKey,
    subscribe(input) {
      if (!isAllowedPushEndpoint(input.endpoint)) return "endpoint_not_allowed";
      try {
        assertUsablePushKeys(input.keys);
      } catch (error) {
        if (error instanceof InvalidPushKeysError) return "invalid_keys";
        throw error;
      }
      store.save({
        endpoint: input.endpoint,
        p256dh: input.keys.p256dh,
        auth: input.keys.auth,
        clientId: input.clientId,
        createdAt: new Date(now()).toISOString(),
      });
      return null;
    },
    unsubscribe(endpoint) {
      store.remove(endpoint);
    },
    async send(message, sendOptions) {
      const plaintext = Buffer.from(JSON.stringify(message));
      if (plaintext.length > MAX_PUSH_PLAINTEXT_BYTES) {
        logger.warn({ bytes: plaintext.length }, "Push message is too large to send");
        return;
      }
      await Promise.all(
        store.list().map((target) =>
          deliver(target, plaintext, sendOptions.topic).catch((err) => {
            logger.warn(
              { err, pushService: new URL(target.endpoint).hostname },
              "Failed to reach push service",
            );
          }),
        ),
      );
    },
  };
}
