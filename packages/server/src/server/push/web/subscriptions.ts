import type pino from "pino";
import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";

import { ensurePrivateFile, writePrivateFileAtomicSync } from "../../private-files.js";

/** A person has a handful of browsers; the cap bounds what one Host will ever post to. */
export const MAX_WEB_PUSH_SUBSCRIPTIONS = 16;

/**
 * Hosts of the push services browsers hand out: Chrome and Chromium browsers, Firefox, Safari
 * and Edge. The Host posts only to these, so a subscription cannot aim it at another address.
 */
const PUSH_SERVICE_HOSTS = [
  /^fcm\.googleapis\.com$/,
  /^[a-z0-9-]+\.push\.services\.mozilla\.com$/,
  /^[a-z0-9-]+\.push\.apple\.com$/,
  /^[a-z0-9-]+\.notify\.windows\.com$/,
];

const subscription = z.object({
  endpoint: z.string(),
  p256dh: z.string(),
  auth: z.string(),
  /** The app install that subscribed. Sending ignores it; stored subscriptions carry it. */
  clientId: z.string(),
  createdAt: z.string(),
});
export type WebPushSubscription = z.infer<typeof subscription>;

const storedSubscriptions = z.object({ subscriptions: z.array(subscription) });

export function isAllowedPushEndpoint(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  const plainHttps =
    url.protocol === "https:" && url.port === "" && url.username === "" && url.password === "";
  return plainHttps && PUSH_SERVICE_HOSTS.some((host) => host.test(url.hostname));
}

/** Browser push subscriptions, persisted so pushes survive a daemon restart. */
export class WebPushSubscriptionStore {
  private subscriptions: WebPushSubscription[] = [];

  constructor(
    private readonly logger: pino.Logger,
    private readonly filePath: string,
  ) {
    this.load();
  }

  list(): readonly WebPushSubscription[] {
    return this.subscriptions;
  }

  /**
   * Replaces the same endpoint; past the cap the oldest subscription makes room. A browser
   * re-sends its subscription on every connect, so an unchanged one writes nothing.
   */
  save(next: WebPushSubscription): void {
    const current = this.subscriptions.find((item) => item.endpoint === next.endpoint);
    const isUnchanged =
      current?.p256dh === next.p256dh &&
      current.auth === next.auth &&
      current.clientId === next.clientId;
    if (isUnchanged) return;
    const others = this.subscriptions.filter((item) => item.endpoint !== next.endpoint);
    this.persist([...others, next].slice(-MAX_WEB_PUSH_SUBSCRIPTIONS));
  }

  remove(endpoint: string): void {
    const remaining = this.subscriptions.filter((item) => item.endpoint !== endpoint);
    if (remaining.length !== this.subscriptions.length) this.persist(remaining);
  }

  private load(): void {
    if (!existsSync(this.filePath)) return;
    try {
      ensurePrivateFile(this.filePath);
      const parsed = storedSubscriptions.parse(JSON.parse(readFileSync(this.filePath, "utf-8")));
      // A file edited by hand must not widen where the Host posts.
      this.subscriptions = parsed.subscriptions
        .filter((item) => isAllowedPushEndpoint(item.endpoint))
        .slice(-MAX_WEB_PUSH_SUBSCRIPTIONS);
    } catch (err) {
      this.logger.warn({ err }, "Failed to load web push subscriptions");
    }
  }

  private persist(subscriptions: WebPushSubscription[]): void {
    writePrivateFileAtomicSync(this.filePath, JSON.stringify({ subscriptions }, null, 2) + "\n");
    this.subscriptions = subscriptions;
  }
}
