import type { IncomingMessage } from "node:http";
import { expect, test } from "vitest";
import { WebSocket, type RawData } from "ws";
import { createTestPaseoDaemon } from "./test-utils/index.js";
import { WSOutboundMessageSchema, type WSOutboundMessage } from "./messages.js";

const TEST_TIMEOUT_MS = 30_000;
const LARGE_PAYLOAD = "payload-".repeat(512);

test(
  "negotiates permessage-deflate for capable clients and serves uncompressed clients cleanly",
  async () => {
    const daemon = await createTestPaseoDaemon();
    let compressedSocket: WebSocket | null = null;
    let plainSocket: WebSocket | null = null;
    try {
      const compressed = await connectAndRecordUpgrade(daemon.port, "compressed-client", true);
      compressedSocket = compressed.socket;
      expect(compressed.extensions).toContain("permessage-deflate");
      expect(compressed.extensions).toContain("server_no_context_takeover");
      expect(compressed.extensions).toContain("client_no_context_takeover");

      const compressedRequestId = `compressed-${LARGE_PAYLOAD}`;
      const compressedPong = await sendAndWait(
        compressed.socket,
        {
          type: "session",
          message: { type: "ping", requestId: compressedRequestId, clientSentAt: 1 },
        },
        (message) =>
          message.type === "session" &&
          message.message.type === "pong" &&
          message.message.payload.requestId === compressedRequestId,
      );
      expect(compressedPong.type).toBe("session");

      const plain = await connectAndRecordUpgrade(daemon.port, "plain-client", false);
      plainSocket = plain.socket;
      expect(plain.extensions).not.toContain("permessage-deflate");

      const plainRequestId = `plain-${LARGE_PAYLOAD}`;
      const plainPong = await sendAndWait(
        plain.socket,
        {
          type: "session",
          message: { type: "ping", requestId: plainRequestId, clientSentAt: 2 },
        },
        (message) =>
          message.type === "session" &&
          message.message.type === "pong" &&
          message.message.payload.requestId === plainRequestId,
      );
      expect(plainPong.type).toBe("session");
    } finally {
      compressedSocket?.terminate();
      plainSocket?.terminate();
      await daemon.close();
    }
  },
  TEST_TIMEOUT_MS,
);

async function connectAndRecordUpgrade(
  port: number,
  clientId: string,
  perMessageDeflate: boolean,
): Promise<{ socket: WebSocket; extensions: string }> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { perMessageDeflate });
  let extensions = "";
  socket.once("upgrade", (response: IncomingMessage) => {
    const header = response.headers["sec-websocket-extensions"];
    extensions = Array.isArray(header) ? header.join(", ") : (header ?? "");
  });
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    await sendAndWait(
      socket,
      {
        type: "hello",
        clientId,
        clientType: "browser",
        protocolVersion: 1,
      },
      (message) =>
        message.type === "session" &&
        message.message.type === "status" &&
        message.message.payload.status === "server_info",
    );
    return { socket, extensions };
  } catch (err) {
    socket.terminate();
    throw err;
  }
}

function sendAndWait(
  socket: WebSocket,
  message: unknown,
  matches: (message: WSOutboundMessage) => boolean,
): Promise<WSOutboundMessage> {
  const response = new Promise<WSOutboundMessage>((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error("Timed out waiting for WebSocket message"));
    }, TEST_TIMEOUT_MS);
    const onMessage = (data: RawData) => {
      const parsed = WSOutboundMessageSchema.safeParse(JSON.parse(data.toString()));
      if (!parsed.success || !matches(parsed.data)) return;
      cleanup();
      resolve(parsed.data);
    };
    const onClose = () => {
      cleanup();
      reject(new Error("WebSocket closed before the expected message arrived"));
    };
    const cleanup = () => {
      clearTimeout(timeout);
      socket.off("message", onMessage);
      socket.off("close", onClose);
    };
    socket.on("message", onMessage);
    socket.on("close", onClose);
  });
  socket.send(JSON.stringify(message));
  return response;
}
