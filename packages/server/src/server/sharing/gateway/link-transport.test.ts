import { randomBytes } from "node:crypto";
import { mkdtempSync, renameSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import {
  hashGatewayCredential,
  ShareLinkEndpoint,
  type ShareLinkAdmission,
  type ShareLinkEvent,
} from "./daemon-link.js";
import {
  forwardedAddress,
  GatewayProcessConfigError,
  readGatewayProcessConfig,
} from "./gateway-process.js";
import { GatewayLinkClient, systemTimers } from "./gateway-server.js";
import { connectShareLink, ShareLinkListener } from "./link-transport.js";

const CREDENTIAL = "gateway-credential-0123456789abcdefghij";
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

/** A short path: a Unix socket path is limited to about a hundred bytes. */
function socketHome(): string {
  const home = mkdtempSync("/tmp/vsl-");
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function gatewayClient(socketPath: string, credential: string): GatewayLinkClient {
  const client = new GatewayLinkClient({
    connect: () => connectShareLink(socketPath),
    credential,
    timers: systemTimers,
    now: Date.now,
  });
  cleanups.push(() => client.stop());
  client.start();
  return client;
}

// The link is a Unix socket file with a mode; a Windows Host cannot run sharing.
const unixOnly = test.skipIf(process.platform === "win32");

unixOnly(
  "the link over a real Unix socket admits the gateway credential and closes any other",
  async () => {
    const socketPath = join(socketHome(), "link.sock");
    // A daemon that died left its socket file behind: bound, renamed aside so closing
    // cannot unlink it, and put back with nothing listening.
    const dead = createServer();
    await new Promise<void>((resolve) => dead.listen(socketPath, resolve));
    renameSync(socketPath, `${socketPath}.kept`);
    await new Promise((resolve) => dead.close(resolve));
    renameSync(`${socketPath}.kept`, socketPath);

    const events: ShareLinkEvent[] = [];
    const admission: ShareLinkAdmission = {
      beginSignIn: () => ({
        status: "issued",
        nonce: "pvsn.nonce",
        expiresAt: "2030-01-01T00:00:00Z",
      }),
      completeSignIn: async () => ({ status: "refused", code: "sign_in_refused" }),
      resolveSession: async () => ({ status: "refused", code: "sign_in_refused" }),
      endSession: () => false,
      dropLink: () => {},
    };
    const endpoint = new ShareLinkEndpoint({
      admission,
      credentialHash: hashGatewayCredential(CREDENTIAL),
      attach: async () => {},
      now: Date.now,
      timers: systemTimers,
      randomBytes,
      onEvent: (event) => events.push(event),
    });
    const listener = new ShareLinkListener({ socketPath, socketMode: 0o600, endpoint });
    cleanups.push(async () => {
      endpoint.close();
      await listener.close();
    });
    await listener.start();
    expect(statSync(socketPath).mode & 0o777).toBe(0o600);

    // A second listener finds this one answering and leaves its socket alone.
    await expect(
      new ShareLinkListener({ socketPath, socketMode: 0o600, endpoint }).start(),
    ).rejects.toThrow("Another process is listening");

    const gateway = gatewayClient(socketPath, CREDENTIAL);
    await vi.waitFor(() => expect(gateway.isUp()).toBe(true));
    await expect(gateway.beginSignIn("a".repeat(64))).resolves.toMatchObject({ status: "issued" });

    const stranger = gatewayClient(socketPath, "not-the-gateway-credential-0123456789");
    await vi.waitFor(() =>
      expect(events).toContainEqual(
        expect.objectContaining({ kind: "link_closed", reason: "bad_credential", wasReady: false }),
      ),
    );
    expect(stranger.isUp()).toBe(false);
    // The stranger's attempt did not disturb the gateway's link.
    expect(gateway.isUp()).toBe(true);

    endpoint.close();
    await listener.close();
    expect(() => statSync(socketPath)).toThrow();
  },
);

test("the gateway process refuses to start without its secrets and names no value", async () => {
  const env = {
    VORTEO_SHARE_PUBLIC_ORIGIN: "https://share.example.com",
    VORTEO_SHARE_GOOGLE_CLIENT_ID: "client.apps.googleusercontent.com",
    VORTEO_SHARE_GOOGLE_CLIENT_SECRET: "google-secret-value",
    VORTEO_SHARE_LINK_SOCKET: "/run/vorteo/link.sock",
  };
  const refusal: unknown = await readGatewayProcessConfig(env).catch((error: unknown) => error);
  expect(refusal).toBeInstanceOf(GatewayProcessConfigError);
  expect((refusal as Error).message).toContain("linkCredential");
  expect((refusal as Error).message).not.toContain("google-secret-value");

  // On loopback a tunnel or proxy is in front. Without a trusted address header every
  // visitor would share one rate limit, so the operator must say which it is.
  const complete = { ...env, VORTEO_SHARE_LINK_CREDENTIAL: CREDENTIAL };
  const unsaid: unknown = await readGatewayProcessConfig(complete).catch((error: unknown) => error);
  expect(unsaid).toBeInstanceOf(GatewayProcessConfigError);
  expect((unsaid as Error).message).toContain("VORTEO_SHARE_TRUST_CF_CONNECTING_IP");
  expect(
    await readGatewayProcessConfig({ ...complete, VORTEO_SHARE_TRUST_CF_CONNECTING_IP: "1" }),
  ).toMatchObject({
    listenHost: "127.0.0.1",
    listenPort: 8787,
    clientAddressHeader: "cf-connecting-ip",
  });
  expect(
    await readGatewayProcessConfig({
      ...complete,
      VORTEO_SHARE_CLIENT_ADDRESS_HEADER: "X-Real-IP",
    }),
  ).toMatchObject({ clientAddressHeader: "x-real-ip" });
  expect(
    await readGatewayProcessConfig({ ...complete, VORTEO_SHARE_DIRECT_NO_PROXY: "1" }),
  ).toMatchObject({ clientAddressHeader: null });

  // The header is believed from a loopback peer only, so off loopback it would be ignored.
  const exposed: unknown = await readGatewayProcessConfig({
    ...complete,
    VORTEO_SHARE_LISTEN: "0.0.0.0:8787",
    VORTEO_SHARE_CLIENT_ADDRESS_HEADER: "X-Real-IP",
  }).catch((error: unknown) => error);
  expect(exposed).toBeInstanceOf(GatewayProcessConfigError);
  expect(forwardedAddress("203.0.113.7:51234")).toBe("203.0.113.7");
  expect(forwardedAddress("[2001:db8::1]:443")).toBe("2001:db8::1");
  expect(forwardedAddress("203.0.113.7, evil")).toBeNull();
});
