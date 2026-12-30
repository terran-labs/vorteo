import { z } from "zod";

/**
 * Frames on the one multiplexed link between the share gateway and the daemon
 * (docs/sharing.md, "Gateway"). Each frame is one JSON text message. The gateway
 * dials, sends `link.hello` first and may send nothing else until `link.ready`.
 *
 * The gateway is untrusted. No frame towards it carries a person ID, an email or a
 * reason for a refusal, and it never names a person towards the daemon: a channel is
 * opened with a session token and the daemon decides whose it is.
 *
 * Pure structural schemas: no transform, catch or preprocess, and every string is
 * bounded, so either side can refuse an oversized frame before acting on it.
 */

export const GATEWAY_LINK_PROTOCOL_VERSION = 1;

/** Longest text the browser side may send on a channel. A read-only session sends small requests. */
export const CHANNEL_DATA_TO_DAEMON_LIMIT = 64 * 1024;
/** Longest text the daemon may send on a channel. A larger session frame closes the channel. */
export const CHANNEL_DATA_TO_GATEWAY_LIMIT = 8 * 1024 * 1024;
/** Enough for the largest frame plus its JSON escaping; the transport's message limit. */
export const GATEWAY_LINK_MESSAGE_BYTES_LIMIT = 4 * CHANNEL_DATA_TO_GATEWAY_LIMIT;

// Secrets are short base64url values with dotted prefixes (`pvss.`, `pvsi.`). The
// daemon applies the same 128 character ceiling before it hashes one.
const SecretSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._-]+$/);

const RequestIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/);

/** Chosen by the gateway, unique among its open channels on this link. */
export const GatewayChannelIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/);

/** SHA-256 of a salted client address or network prefix. The daemon cannot reverse it. */
const BucketSchema = z.string().regex(/^[0-9a-f]{64}$/);

// Same ceiling as the daemon's verifier applies before decoding.
const IdTokenSchema = z.string().min(1).max(8192);

const TimestampSchema = z.string().min(1).max(40);

export const GATEWAY_CHANNEL_CLOSE_REASONS = [
  /** The browser went away or the session ended normally. */
  "closed",
  /** The sender refused a frame: too large, too frequent or malformed. */
  "limit",
  /** The daemon ended the session: signed out, disabled, expired or no access left. */
  "ended",
] as const;
const ChannelCloseReasonSchema = z.enum(GATEWAY_CHANNEL_CLOSE_REASONS);
export type GatewayChannelCloseReason = z.infer<typeof ChannelCloseReasonSchema>;

const LinkHelloSchema = z.object({
  type: z.literal("link.hello"),
  protocolVersion: z.literal(GATEWAY_LINK_PROTOCOL_VERSION),
  /** The gateway credential. Sent once per connection, in this frame only. */
  credential: SecretSchema,
});

const LinkPingSchema = z.object({ type: z.literal("link.ping") });
const LinkPongSchema = z.object({ type: z.literal("link.pong") });

const SignInBeginSchema = z.object({
  type: z.literal("sign_in.begin"),
  requestId: RequestIdSchema,
  bucket: BucketSchema,
});

const SignInCompleteSchema = z.object({
  type: z.literal("sign_in.complete"),
  requestId: RequestIdSchema,
  /** The nonce from `sign_in.begin.result`, as the gateway kept it in the state cookie. */
  nonce: SecretSchema,
  /** Exactly what Google's token endpoint returned. The gateway does not verify it. */
  idToken: IdTokenSchema,
  inviteToken: SecretSchema.optional(),
});

const SessionEndSchema = z.object({
  type: z.literal("session.end"),
  sessionToken: SecretSchema,
});

const ChannelOpenSchema = z.object({
  type: z.literal("channel.open"),
  requestId: RequestIdSchema,
  channelId: GatewayChannelIdSchema,
  sessionToken: SecretSchema,
});

const ChannelDataToDaemonSchema = z.object({
  type: z.literal("channel.data"),
  channelId: GatewayChannelIdSchema,
  /** One ordinary session text frame, carried opaquely. */
  data: z.string().min(1).max(CHANNEL_DATA_TO_DAEMON_LIMIT),
});

const ChannelDataToGatewaySchema = z.object({
  type: z.literal("channel.data"),
  channelId: GatewayChannelIdSchema,
  data: z.string().min(1).max(CHANNEL_DATA_TO_GATEWAY_LIMIT),
});

const ChannelCloseSchema = z.object({
  type: z.literal("channel.close"),
  channelId: GatewayChannelIdSchema,
  reason: ChannelCloseReasonSchema,
});

export const GatewayToDaemonFrameSchema = z.discriminatedUnion("type", [
  LinkHelloSchema,
  LinkPingSchema,
  SignInBeginSchema,
  SignInCompleteSchema,
  SessionEndSchema,
  ChannelOpenSchema,
  ChannelDataToDaemonSchema,
  ChannelCloseSchema,
]);
export type GatewayToDaemonFrame = z.infer<typeof GatewayToDaemonFrameSchema>;

/** The hello was accepted. A refused hello gets no frame: the daemon closes the connection. */
const LinkReadySchema = z.object({
  type: z.literal("link.ready"),
  protocolVersion: z.literal(GATEWAY_LINK_PROTOCOL_VERSION),
});

const SignInBeginResultSchema = z.object({
  type: z.literal("sign_in.begin.result"),
  requestId: RequestIdSchema,
  result: z.discriminatedUnion("status", [
    z.object({
      status: z.literal("issued"),
      nonce: SecretSchema,
      expiresAt: TimestampSchema,
    }),
    /** Too many sign-ins are under way. Nothing was issued; the person retries shortly. */
    z.object({ status: z.literal("busy") }),
  ]),
});

const SignInCompleteResultSchema = z.object({
  type: z.literal("sign_in.complete.result"),
  requestId: RequestIdSchema,
  result: z.discriminatedUnion("status", [
    z.object({
      status: z.literal("signed_in"),
      sessionToken: SecretSchema,
      expiresAt: TimestampSchema,
    }),
    /** The one refusal, whatever the cause. */
    z.object({ status: z.literal("refused") }),
  ]),
});

const ChannelOpenResultSchema = z.object({
  type: z.literal("channel.open.result"),
  requestId: RequestIdSchema,
  channelId: GatewayChannelIdSchema,
  /** `refused` covers an unknown, expired, ended or foreign session alike. */
  status: z.enum(["open", "refused"]),
});

export const DaemonToGatewayFrameSchema = z.discriminatedUnion("type", [
  LinkReadySchema,
  LinkPongSchema,
  SignInBeginResultSchema,
  SignInCompleteResultSchema,
  ChannelOpenResultSchema,
  ChannelDataToGatewaySchema,
  ChannelCloseSchema,
]);
export type DaemonToGatewayFrame = z.infer<typeof DaemonToGatewayFrameSchema>;

export type GatewaySignInBeginResult = z.infer<typeof SignInBeginResultSchema>["result"];
export type GatewaySignInCompleteResult = z.infer<typeof SignInCompleteResultSchema>["result"];
