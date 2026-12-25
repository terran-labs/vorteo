import {
  createDecipheriv,
  createECDH,
  createPublicKey,
  hkdfSync,
  randomBytes,
  verify,
} from "node:crypto";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { expect, test } from "vitest";

import { createWebPush, type WebPushMessage } from "./index.js";
import { MAX_WEB_PUSH_SUBSCRIPTIONS } from "./subscriptions.js";

const logger = pino({ level: "silent" });
const NOW = Date.parse("2026-12-15T12:00:00.000Z");
const MESSAGE: WebPushMessage = {
  title: "Thread",
  body: "Ship it?",
  tag: "question:1",
  data: { serverId: "srv", agentId: "agent", questionId: "1" },
};
const SEND = { topic: "topic" };

interface Browser {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  decrypt(body: Uint8Array): unknown;
}

/** A browser's half of RFC 8291: its key pair, its secret and its decryption. */
function createBrowser(endpoint: string): Browser {
  const ecdh = createECDH("prime256v1");
  const publicKey = ecdh.generateKeys();
  const authSecret = randomBytes(16);
  return {
    endpoint,
    keys: { p256dh: publicKey.toString("base64url"), auth: authSecret.toString("base64url") },
    decrypt(body) {
      const message = Buffer.from(body);
      const salt = message.subarray(0, 16);
      const keyLength = message[20];
      const senderPublicKey = message.subarray(21, 21 + keyLength);
      const sealed = message.subarray(21 + keyLength);
      const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), publicKey, senderPublicKey]);
      const inputKey = Buffer.from(
        hkdfSync("sha256", ecdh.computeSecret(senderPublicKey), authSecret, keyInfo, 32),
      );
      const derive = (label: string, length: number) =>
        Buffer.from(hkdfSync("sha256", inputKey, salt, Buffer.from(`${label}\0`), length));
      const decipher = createDecipheriv(
        "aes-128-gcm",
        derive("Content-Encoding: aes128gcm", 16),
        derive("Content-Encoding: nonce", 12),
      );
      decipher.setAuthTag(sealed.subarray(-16));
      const record = Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]);
      expect(record.at(-1)).toBe(0x02);
      return JSON.parse(record.subarray(0, -1).toString());
    },
  };
}

interface Posted {
  url: string;
  init: RequestInit;
}

function harness(status: (url: string) => number = () => 201) {
  const directory = mkdtempSync(join(tmpdir(), "web-push-"));
  const posted: Posted[] = [];
  const open = () =>
    createWebPush({
      logger,
      directory,
      now: () => NOW,
      fetch: async (url, init) => {
        posted.push({ url: String(url), init: init ?? {} });
        return new Response(null, { status: status(String(url)) });
      },
    });
  return { directory, posted, open, webPush: open() };
}

test("a subscribed browser can decrypt a push the Host signed for its push service", async () => {
  const { webPush, posted } = harness();
  const browser = createBrowser("https://fcm.googleapis.com/fcm/send/abc");
  expect(webPush.subscribe({ ...browser, clientId: "phone" })).toBeNull();

  await webPush.send(MESSAGE, SEND);

  expect(posted).toHaveLength(1);
  const { url, init } = posted[0];
  expect(url).toBe(browser.endpoint);
  expect(init.redirect).toBe("error");
  expect(browser.decrypt(init.body as Uint8Array)).toEqual(MESSAGE);

  const headers = init.headers as Record<string, string>;
  expect(headers["Content-Encoding"]).toBe("aes128gcm");
  const [, token, key] = /^vapid t=([^,]+), k=(.+)$/.exec(headers.Authorization) ?? [];
  expect(key).toBe(webPush.publicKey);
  const [header, claims, signature] = token.split(".");
  expect(JSON.parse(Buffer.from(claims, "base64url").toString())).toMatchObject({
    aud: "https://fcm.googleapis.com",
    exp: NOW / 1000 + 12 * 60 * 60,
  });
  const point = Buffer.from(key, "base64url");
  const publicKey = createPublicKey({
    format: "jwk",
    key: {
      kty: "EC",
      crv: "P-256",
      x: point.subarray(1, 33).toString("base64url"),
      y: point.subarray(33).toString("base64url"),
    },
  });
  const signed = verify(
    "sha256",
    Buffer.from(`${header}.${claims}`),
    { key: publicKey, dsaEncoding: "ieee-p1363" },
    Buffer.from(signature, "base64url"),
  );
  expect(signed).toBe(true);
});

test("the Host posts only to known push services and refuses unusable keys", () => {
  const { webPush, directory } = harness();
  const { keys } = createBrowser("unused");
  for (const endpoint of [
    "http://fcm.googleapis.com/fcm/send/abc",
    "https://fcm.googleapis.com:8443/fcm/send/abc",
    "https://user:pass@fcm.googleapis.com/fcm/send/abc",
    "https://fcm.googleapis.com.example.com/fcm/send/abc",
    "https://example.com/fcm.googleapis.com",
    "https://127.0.0.1/hook",
    "https://localhost/hook",
    "not a url",
  ]) {
    expect(webPush.subscribe({ endpoint, keys, clientId: "phone" })).toBe("endpoint_not_allowed");
  }
  for (const endpoint of [
    "https://fcm.googleapis.com/fcm/send/abc",
    "https://updates.push.services.mozilla.com/wpush/v2/abc",
    "https://web.push.apple.com/abc",
    "https://wns2-by3p.notify.windows.com/w/?token=abc",
  ]) {
    expect(
      webPush.subscribe({
        endpoint,
        keys: { p256dh: Buffer.alloc(65, 4).toString("base64url"), auth: keys.auth },
        clientId: "phone",
      }),
    ).toBe("invalid_keys");
    expect(webPush.subscribe({ endpoint, keys, clientId: "phone" })).toBeNull();
  }
  const stored = JSON.parse(readFileSync(join(directory, "web-push-subscriptions.json"), "utf-8"));
  expect(stored.subscriptions).toHaveLength(4);
});

test("an expired subscription is forgotten, and keys and the others persist", async () => {
  const gone = "https://fcm.googleapis.com/fcm/send/gone";
  const { webPush, posted, open, directory } = harness((url) => (url === gone ? 410 : 500));
  webPush.subscribe({ ...createBrowser(gone), clientId: "old-phone" });
  webPush.subscribe({
    ...createBrowser("https://web.push.apple.com/kept"),
    clientId: "tablet",
  });

  await webPush.send(MESSAGE, SEND);
  expect(posted.map((item) => item.url).toSorted()).toEqual([
    gone,
    "https://web.push.apple.com/kept",
  ]);

  // A restart keeps the identity and the surviving subscriptions; a 500 is not a removal.
  const reopened = open();
  expect(reopened.publicKey).toBe(webPush.publicKey);
  posted.length = 0;
  await reopened.send(MESSAGE, SEND);
  expect(posted.map((item) => item.url)).toEqual(["https://web.push.apple.com/kept"]);
  if (process.platform !== "win32") {
    expect(statSync(join(directory, "web-push-vapid.json")).mode & 0o777).toBe(0o600);
  }
});

test("the subscription list is capped, dropping the oldest", async () => {
  const { webPush, posted } = harness();
  for (let index = 0; index <= MAX_WEB_PUSH_SUBSCRIPTIONS; index += 1) {
    webPush.subscribe({
      ...createBrowser(`https://fcm.googleapis.com/fcm/send/${index}`),
      clientId: `device-${index}`,
    });
  }
  await webPush.send(MESSAGE, SEND);
  expect(posted).toHaveLength(MAX_WEB_PUSH_SUBSCRIPTIONS);
  expect(posted.map((item) => item.url)).not.toContain("https://fcm.googleapis.com/fcm/send/0");

  // A message past the push services' size limit is not sent at all.
  posted.length = 0;
  await webPush.send({ ...MESSAGE, body: "x".repeat(5000) }, SEND);
  expect(posted).toEqual([]);
});

test("a browser re-sending its subscription on reconnect writes nothing", () => {
  const { webPush, directory } = harness();
  const file = join(directory, "web-push-subscriptions.json");
  const browser = createBrowser("https://fcm.googleapis.com/fcm/send/abc");
  webPush.subscribe({ ...browser, clientId: "phone" });
  const saved = statSync(file, { bigint: true }).mtimeNs;
  writeFileSync(file, readFileSync(file));
  const touched = statSync(file, { bigint: true }).mtimeNs;
  expect(webPush.subscribe({ ...browser, clientId: "phone" })).toBeNull();
  expect(statSync(file, { bigint: true }).mtimeNs).toBe(touched);
  expect(touched).toBeGreaterThanOrEqual(saved);
});
