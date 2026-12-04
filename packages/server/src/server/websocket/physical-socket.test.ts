import { expect, test } from "vitest";
import {
  APPLICATION_SOCKET_LEASE_MS,
  ApplicationSocketLease,
  MAX_PHYSICAL_SOCKET_BUFFERED_BYTES,
  OutboundFrameQueue,
  sendBoundedPhysicalFrame,
  sendBoundedPhysicalFrameAndWait,
  sendBoundedPhysicalFrameOrWait,
} from "./physical-socket.js";

test("sockets remain exempt until they send an application ping", () => {
  let now = 0;
  const lease = new ApplicationSocketLease<object>(() => now);
  const legacySocket = {};
  now = APPLICATION_SOCKET_LEASE_MS * 10;

  expect(lease.listExpired()).toEqual([]);
  lease.renew(legacySocket);
  expect(lease.listExpired()).toEqual([]);
});

test("inbound activity renews a claimed lease", () => {
  let now = 0;
  const lease = new ApplicationSocketLease<object>(() => now);
  const applicationSocket = {};
  lease.claim(applicationSocket);

  now = APPLICATION_SOCKET_LEASE_MS - 1;
  lease.renew(applicationSocket);
  now += APPLICATION_SOCKET_LEASE_MS - 1;
  expect(lease.listExpired()).toEqual([]);

  now += 1;
  expect(lease.listExpired()).toEqual([applicationSocket]);
  lease.release(applicationSocket);
  expect(lease.listExpired()).toEqual([]);
});

test("an application ping claims a socket lease", () => {
  let now = 0;
  const lease = new ApplicationSocketLease<object>(() => now);
  const rawSocket = {};

  lease.claim(rawSocket);
  now = APPLICATION_SOCKET_LEASE_MS;

  expect(lease.listExpired()).toEqual([rawSocket]);
});

test("the shared physical send boundary rejects binary above the hard bound", () => {
  const sent: Array<string | Uint8Array | ArrayBuffer> = [];
  let terminated = false;
  const socket = {
    readyState: 1,
    bufferedAmount: MAX_PHYSICAL_SOCKET_BUFFERED_BYTES - 1,
    send: (data: string | Uint8Array | ArrayBuffer) => sent.push(data),
  };

  const accepted = sendBoundedPhysicalFrame({
    socket,
    frame: new Uint8Array(2),
    onHighWater: () => {
      terminated = true;
    },
  });

  expect(accepted).toBe(false);
  expect(sent).toEqual([]);
  expect(terminated).toBe(true);
});

test("the awaitable physical send resolves only when that frame send completes", async () => {
  const sent: Array<string | Uint8Array | ArrayBuffer> = [];
  let completeSend: (() => void) | undefined;
  const socket = {
    readyState: 1,
    bufferedAmount: 0,
    send: (_data: string | Uint8Array | ArrayBuffer, callback?: (error?: Error) => void) => {
      sent.push(_data);
      if (callback) completeSend = () => callback();
    },
  };
  let completed = false;

  const sending = sendBoundedPhysicalFrameAndWait({
    socket,
    frame: new Uint8Array([1, 2, 3]),
    onHighWater: () => undefined,
  }).then(() => {
    return (completed = true);
  });

  await Promise.resolve();
  expect(completed).toBe(false);
  expect(
    sendBoundedPhysicalFrame({
      socket,
      frame: "unrelated",
      onHighWater: () => undefined,
    }),
  ).toBe(true);
  expect(sent).toEqual([new Uint8Array([1, 2, 3]), "unrelated"]);
  completeSend?.();
  await sending;
  expect(completed).toBe(true);
});

test("the awaitable physical send rejects callback errors", async () => {
  const socket = {
    readyState: 1,
    bufferedAmount: 0,
    send: (_data: string | Uint8Array | ArrayBuffer, callback?: (error?: Error) => void) =>
      callback?.(new Error("send failed")),
  };

  await expect(
    sendBoundedPhysicalFrameAndWait({
      socket,
      frame: new Uint8Array([1]),
      onHighWater: () => undefined,
    }),
  ).rejects.toThrow("send failed");
});

test("ordinary frames expose a paused real socket's backlog and terminate at the physical backstop", async () => {
  const { once } = await import("node:events");
  const { WebSocket, WebSocketServer } = await import("ws");
  const { ChunkedTransport } = await import("@getpaseo/protocol/chunked-transport");
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const connected = once(server, "connection");
  const address = server.address();
  if (typeof address === "string" || !address) throw new Error("Missing server address");
  const client = new WebSocket(`ws://127.0.0.1:${address.port}`);
  await once(client, "open");
  const [socket] = (await connected) as [InstanceType<typeof WebSocket>];
  const tcp = (socket as unknown as { _socket: import("node:net").Socket })._socket;
  let terminated = false;
  const transport = new ChunkedTransport({
    frameBytes: 32 * 1024 * 1024,
    deliver: () => {},
    send: (frame, wait) => {
      const options = {
        socket,
        frame,
        onHighWater: () => {
          terminated = true;
          socket.terminate();
        },
      };
      if (wait) return sendBoundedPhysicalFrameAndWait(options).then(() => undefined);
      sendBoundedPhysicalFrame(options);
    },
  });
  try {
    client.pause();
    tcp.cork();
    const frame = new Uint8Array(256 * 1024);
    for (let count = 0; count < 200; count++) await transport.send(frame);
    expect(socket.bufferedAmount).toBeGreaterThan(4 * 1024 * 1024);
    expect(transport.queuedByteLength).toBe(0);
    for (let count = 0; count < 100; count++) {
      if (terminated) break;
      await transport.send(frame);
    }
    expect(terminated).toBe(true);
  } finally {
    transport.close();
    client.terminate();
    socket.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("an awaited framing failure terminates its real socket immediately", async () => {
  const { once } = await import("node:events");
  const { WebSocket, WebSocketServer } = await import("ws");
  const { ChunkedTransport } = await import("@getpaseo/protocol/chunked-transport");
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const connected = once(server, "connection");
  const address = server.address();
  if (typeof address === "string" || !address) throw new Error("Missing server address");
  const client = new WebSocket(`ws://127.0.0.1:${address.port}`);
  await once(client, "open");
  const [socket] = (await connected) as [InstanceType<typeof WebSocket>];
  const tcp = (socket as unknown as { _socket: import("node:net").Socket })._socket;
  const transport = new ChunkedTransport({
    frameBytes: 32 * 1024 * 1024,
    deliver: () => {},
    onFailure: () => socket.terminate(),
    send: (frame) =>
      sendBoundedPhysicalFrameAndWait({
        socket,
        frame,
        onHighWater: () => socket.terminate(),
      }).then(() => undefined),
  });
  transport.enabled = true;
  try {
    client.pause();
    tcp.cork();
    const closed = once(socket, "close");
    const first = transport.send(new Uint8Array(100 * 1024 * 1024), { waitForDrain: true });
    const overflow = transport.send(new Uint8Array([1]), { waitForDrain: true });
    const settled = Promise.allSettled([first, overflow]);
    await closed;
    expect(socket.readyState).toBe(WebSocket.CLOSED);
    expect((await settled).map((result) => result.status)).toEqual(["rejected", "rejected"]);
  } finally {
    transport.close();
    client.terminate();
    socket.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("server fan-out accounts each recipient and separates routed frames at the burst boundary", async () => {
  const { VoiceAssistantWebSocketServer } = await import("../websocket-server.js");
  const { VirtualHostSocket } = await import("../connected-hosts/link.js");
  const { WebSocketRuntimeMetricsWindow } = await import("./runtime-metrics.js");
  let now = 0;
  let clockThrows = false;
  const metrics = new WebSocketRuntimeMetricsWindow(() => {
    if (clockThrows) throw new Error("observer clock failed");
    return now;
  });
  const sent: Array<string | Uint8Array | ArrayBuffer> = [];
  const direct = {
    readyState: 1,
    bufferedAmount: 0,
    send: (frame: string | Uint8Array | ArrayBuffer) => {
      sent.push(frame);
    },
  };
  const routed = new VirtualHostSocket(
    async (frame) => {
      sent.push(frame);
    },
    () => undefined,
    () => 0,
    (hello) => hello,
  );
  const identities = new Map([
    [direct, { connectionId: "direct" }],
    [routed, { connectionId: "routed" }],
  ]);
  for (const [socket, { connectionId }] of identities) {
    metrics.traffic.open({
      connectionId,
      transport: "direct",
      peer: "external",
      browserOrigin: true,
    });
    metrics.traffic.hello({
      connectionId,
      continuityKey: connectionId,
      clientType: "browser",
      resumed: false,
      routed: socket === routed,
    });
  }
  // Use the actual public broadcast and send methods without constructing a listening daemon.
  const server: InstanceType<typeof VoiceAssistantWebSocketServer> = Object.create(
    VoiceAssistantWebSocketServer.prototype,
  );
  Object.assign(server, {
    runtimeMetrics: metrics,
    chunkedSockets: new WeakMap(),
    socketIdentities: identities,
    sessions: new Map(
      [...identities.keys()].map((socket) => [
        socket,
        { session: { supportsForSource: () => true } },
      ]),
    ),
    logger: { warn: () => undefined },
  });
  now = 1000;
  server.broadcast({ type: "pong" });
  await new Promise<void>((resolve) => setImmediate(resolve));
  const bytes = Buffer.byteLength(JSON.stringify({ type: "pong" }));
  const snapshot = metrics.traffic.snapshotAndReset();
  if (!("totals" in snapshot)) throw new Error("accounting failed");
  expect(sent).toHaveLength(2);
  expect(snapshot.totals.logicalAttempts).toEqual([2, bytes * 2]);
  expect(snapshot.totals.publications).toBe(1);
  expect(snapshot.totals.physicalFrames.attempted).toEqual([1, bytes]);
  expect(snapshot.totals.routedFrames.attempted).toEqual([1, bytes]);
  expect(snapshot.burstConnections[0]).toContainEqual([
    [0, 0],
    [bytes, bytes],
    [bytes, bytes],
  ]);
  clockThrows = true;
  expect(() => server.broadcast({ type: "pong" })).not.toThrow();
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(sent).toHaveLength(4);
  expect(metrics.traffic.snapshotAndReset().accountingErrors).toBeGreaterThan(0);
  clockThrows = false;
  metrics.traffic.dispose();
});

test("throwing observers cannot change send success or transport failure", async () => {
  const failure = new Error("transport failed");
  const observe = () => {
    throw new Error("observer failed");
  };
  for (const error of [undefined, failure]) {
    const callbackSocket = {
      readyState: 1,
      send: (_frame: string | Uint8Array | ArrayBuffer, callback?: (error?: Error) => void) => {
        queueMicrotask(() => callback?.(error));
      },
    };
    const promisedSocket = {
      readyState: 1,
      send: () => (error ? Promise.reject(error) : Promise.resolve()),
    };
    for (const socket of [callbackSocket, promisedSocket]) {
      const result = sendBoundedPhysicalFrameAndWait({
        socket,
        frame: "é🌊",
        observe,
        onHighWater: () => undefined,
      });
      if (error) await expect(result).rejects.toBe(error);
      else await expect(result).resolves.toBe(true);
    }
    expect(
      sendBoundedPhysicalFrame({
        socket: promisedSocket,
        frame: "é🌊",
        observe,
        onHighWater: () => undefined,
      }),
    ).toBe(true);
  }
  const socket = {
    readyState: 1,
    send: () => {
      throw failure;
    },
  };
  expect(() =>
    sendBoundedPhysicalFrame({ socket, frame: "x", observe, onHighWater: () => undefined }),
  ).toThrow(failure);
  await expect(
    sendBoundedPhysicalFrameAndWait({ socket, frame: "x", observe, onHighWater: () => undefined }),
  ).rejects.toBe(failure);
  // Vitest reports any observer exception or derived-promise rejection left unhandled here.
  await new Promise<void>((resolve) => setImmediate(resolve));
});

test("OutboundFrameQueue lets a control frame overtake queued normal bulk frames", async () => {
  const queue = new OutboundFrameQueue();
  const order: string[] = [];
  let releaseInFlight: (() => void) | undefined;

  const first = queue.enqueue({
    priority: "normal",
    frameBytes: 100_000,
    send: () =>
      new Promise<void>((resolve) => {
        order.push("normal-1");
        releaseInFlight = resolve;
      }),
  });
  const second = queue.enqueue({
    priority: "normal",
    frameBytes: 100_000,
    send: () => {
      order.push("normal-2");
    },
  });
  const third = queue.enqueue({
    priority: "normal",
    frameBytes: 100_000,
    send: () => {
      order.push("normal-3");
    },
  });
  const pong = queue.enqueue({
    priority: "control",
    frameBytes: 15,
    send: () => {
      order.push("control-pong");
    },
  });

  expect(order).toEqual(["normal-1"]);
  expect(queue.isDraining).toBe(true);
  expect(queue.queuedByteLength).toBe(200_015);

  releaseInFlight?.();
  await Promise.all([first, second, third, pong]);

  expect(order).toEqual(["normal-1", "control-pong", "normal-2", "normal-3"]);
  expect(queue.isDraining).toBe(false);
  expect(queue.queuedByteLength).toBe(0);
});

test("OutboundFrameQueue dispose rejects queued entries and clears queued byte accounting", async () => {
  const queue = new OutboundFrameQueue();
  let releaseInFlight: (() => void) | undefined;

  const active = queue.enqueue({
    priority: "normal",
    frameBytes: 1024,
    send: () =>
      new Promise<void>((resolve) => {
        releaseInFlight = resolve;
      }),
  });
  const waitingNormal = queue.enqueue({
    priority: "normal",
    frameBytes: 2048,
    send: () => undefined,
  });
  const waitingControl = queue.enqueue({
    priority: "control",
    frameBytes: 15,
    send: () => undefined,
  });

  expect(queue.queuedByteLength).toBe(2063);
  queue.dispose(new Error("socket closed"));
  expect(queue.queuedByteLength).toBe(0);

  await expect(waitingNormal).rejects.toThrow("socket closed");
  await expect(waitingControl).rejects.toThrow("socket closed");
  await expect(
    queue.enqueue({ priority: "control", frameBytes: 15, send: () => undefined }),
  ).rejects.toThrow("socket closed");

  releaseInFlight?.();
  await active;
});

test("server control frames (pong) overtake queued normal frames on a backpressured socket", async () => {
  const { VoiceAssistantWebSocketServer } = await import("../websocket-server.js");
  const { WebSocketRuntimeMetricsWindow } = await import("./runtime-metrics.js");
  const metrics = new WebSocketRuntimeMetricsWindow(() => 0);
  const sent: string[] = [];
  const callbacks: Array<() => void> = [];
  const socket = {
    readyState: 1,
    bufferedAmount: 0,
    send: (frame: string | Uint8Array | ArrayBuffer, callback?: (error?: Error) => void) => {
      sent.push(typeof frame === "string" ? frame : Buffer.from(frame).toString("utf8"));
      if (callback) {
        callbacks.push(() => callback());
      }
    },
  };
  const identities = new Map([[socket, { connectionId: "conn-priority" }]]);
  metrics.traffic.open({
    connectionId: "conn-priority",
    transport: "direct",
    peer: "external",
    browserOrigin: true,
  });
  metrics.traffic.hello({
    connectionId: "conn-priority",
    continuityKey: "conn-priority",
    clientType: "browser",
    resumed: false,
    routed: false,
  });
  const server: InstanceType<typeof VoiceAssistantWebSocketServer> = Object.create(
    VoiceAssistantWebSocketServer.prototype,
  );
  Object.assign(server, {
    runtimeMetrics: metrics,
    chunkedSockets: new WeakMap(),
    socketIdentities: identities,
    sessions: new Map([
      [
        socket,
        {
          session: {
            supportsForSource: () => true,
            delivery: { permits: () => true, permitsBinary: () => true },
          },
        },
      ],
    ]),
    logger: { warn: () => undefined },
  });

  const makeSessionMessage = (id: string) => ({
    type: "session" as const,
    message: {
      type: "rpc_error" as const,
      payload: { requestId: id, requestType: "test", error: "bulk", code: "test" },
    },
  });

  const sendToClient = (
    server as unknown as {
      sendToClient(ws: unknown, message: unknown): void;
    }
  ).sendToClient.bind(server);

  sendToClient(socket, makeSessionMessage("bulk-1"));
  sendToClient(socket, makeSessionMessage("bulk-2"));
  sendToClient(socket, makeSessionMessage("bulk-3"));
  sendToClient(socket, { type: "pong" });
  sendToClient(socket, { type: "session", message: { type: "pong", payload: { timestamp: 123 } } });

  // Only the first bulk frame has entered the socket so far; the rest wait in the priority queue.
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("bulk-1");

  // Flush the in-flight frame and drain subsequent frames.
  while (callbacks.length > 0) {
    const next = callbacks.shift();
    next?.();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  expect(sent).toHaveLength(5);
  expect(sent[0]).toContain("bulk-1");
  expect(sent[1]).toBe(JSON.stringify({ type: "pong" }));
  expect(sent[2]).toBe(
    JSON.stringify({ type: "session", message: { type: "pong", payload: { timestamp: 123 } } }),
  );
  expect(sent[3]).toContain("bulk-2");
  expect(sent[4]).toContain("bulk-3");
  metrics.traffic.dispose();
});

test("sendBoundedPhysicalFrameOrWait completes synchronously for sync sockets and awaits async callbacks", async () => {
  const { ChunkedTransport } = await import("@getpaseo/protocol/chunked-transport");
  const syncSent: string[] = [];
  const oneArgEvents: string[] = [];
  const oneArgSocket = {
    readyState: 1,
    bufferedAmount: 0,
    send: (frame: string | Uint8Array | ArrayBuffer) => {
      syncSent.push(String(frame));
    },
  };
  const oneArgResult = sendBoundedPhysicalFrameOrWait({
    socket: oneArgSocket,
    frame: "hello",
    onHighWater: () => undefined,
    observe: (outcome) => oneArgEvents.push(outcome),
  });
  expect(oneArgResult).toBeUndefined();
  expect(syncSent).toEqual(["hello"]);
  expect(oneArgEvents).toEqual(["attempted", "accepted", "completionUnknown"]);

  const syncCbEvents: string[] = [];
  const syncCallbackSocket = {
    readyState: 1,
    bufferedAmount: 0,
    send: (frame: string | Uint8Array | ArrayBuffer, cb?: (error?: Error) => void) => {
      syncSent.push(String(frame));
      cb?.();
    },
  };
  const syncCallbackResult = sendBoundedPhysicalFrameOrWait({
    socket: syncCallbackSocket,
    frame: "immediate",
    onHighWater: () => undefined,
    observe: (outcome) => syncCbEvents.push(outcome),
  });
  expect(syncCallbackResult).toBeUndefined();
  expect(syncSent).toEqual(["hello", "immediate"]);
  expect(syncCbEvents).toEqual(["attempted", "accepted", "completed"]);

  const syncErrEvents: string[] = [];
  const syncErr = new Error("sync write failed");
  const failures: unknown[] = [];
  const syncErrorSocket = {
    readyState: 1,
    bufferedAmount: 0,
    send: (_frame: string | Uint8Array | ArrayBuffer, cb?: (error?: Error) => void) => {
      cb?.(syncErr);
    },
  };
  const transport = new ChunkedTransport({
    frameBytes: 1024,
    onFailure: (error) => failures.push(error),
    send: (frame) =>
      sendBoundedPhysicalFrameOrWait({
        socket: syncErrorSocket,
        frame,
        onHighWater: () => undefined,
        observe: (outcome) => syncErrEvents.push(outcome),
      }),
    deliver: () => undefined,
  });
  await expect(transport.send("boom", { waitForDrain: true })).rejects.toThrow("sync write failed");
  expect(syncErrEvents).toEqual(["attempted", "accepted", "failed"]);
  expect(failures).toEqual([syncErr]);

  const closedEvents: string[] = [];
  expect(() =>
    sendBoundedPhysicalFrameOrWait({
      socket: { readyState: 3, bufferedAmount: 0, send: () => undefined },
      frame: "closed",
      onHighWater: () => undefined,
      observe: (outcome) => closedEvents.push(outcome),
    }),
  ).toThrow("Source is closed");
  expect(closedEvents).toEqual(["attempted", "rejected"]);

  let highWaterTrips = 0;
  const highWaterEvents: string[] = [];
  expect(() =>
    sendBoundedPhysicalFrameOrWait({
      socket: {
        readyState: 1,
        bufferedAmount: MAX_PHYSICAL_SOCKET_BUFFERED_BYTES,
        send: () => undefined,
      },
      frame: "overflow",
      onHighWater: () => {
        highWaterTrips += 1;
      },
      observe: (outcome) => highWaterEvents.push(outcome),
    }),
  ).toThrow("Source is closed");
  expect(highWaterTrips).toBe(1);
  expect(highWaterEvents).toEqual(["attempted", "rejected"]);

  const promiseEvents: string[] = [];
  const promiseResult = sendBoundedPhysicalFrameOrWait({
    socket: {
      readyState: 1,
      bufferedAmount: 0,
      send: async () => undefined,
    },
    frame: "promise",
    onHighWater: () => undefined,
    observe: (outcome) => promiseEvents.push(outcome),
  });
  expect(promiseResult).toBeInstanceOf(Promise);
  await expect(promiseResult).resolves.toBeUndefined();
  expect(promiseEvents).toEqual(["attempted", "accepted", "completed"]);

  let release: ((error?: Error) => void) | null = null;
  const asyncEvents: string[] = [];
  const asyncSocket = {
    readyState: 1,
    bufferedAmount: 0,
    send: (_frame: string | Uint8Array | ArrayBuffer, cb?: (error?: Error) => void) => {
      release = cb ?? null;
    },
  };
  const pending = sendBoundedPhysicalFrameOrWait({
    socket: asyncSocket,
    frame: "async",
    onHighWater: () => undefined,
    observe: (outcome) => asyncEvents.push(outcome),
  });
  expect(pending).toBeInstanceOf(Promise);
  release?.();
  await expect(pending).resolves.toBeUndefined();
  expect(asyncEvents).toEqual(["attempted", "accepted", "completed"]);
});
