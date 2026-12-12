import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { z } from "zod";

// Loose objects keep every field Claude Code sent, so a test reads the body as the service saw it.
const MessagesRequestBodySchema = z.looseObject({
  model: z.string(),
  messages: z.array(
    z.looseObject({
      role: z.enum(["user", "assistant"]),
      content: z.union([z.string(), z.array(z.looseObject({ type: z.string() }))]),
    }),
  ),
});

export type MessagesRequestBody = z.infer<typeof MessagesRequestBodySchema>;

export interface MessagesRequest {
  /** The bearer token or API key the request carried; each account's key is its identity. */
  readonly identity: string | null;
  readonly body: MessagesRequestBody;
}

export interface RecordedMessagesRequest extends MessagesRequest {
  readonly outcome: "replied" | "refused";
}

export interface ClaudeMessagesFixtureOptions {
  /** The assistant text for each request; `index` is its position in `requests`. */
  readonly reply?: (request: MessagesRequest, index: number) => string;
}

export interface Refusal {
  readonly match?: (request: MessagesRequest) => boolean;
  readonly message?: string;
}

export interface ClaudeMessagesFixture {
  readonly baseUrl: string;
  readonly requests: readonly RecordedMessagesRequest[];
  /**
   * From now on, refuses every matching request with a 400, as a service rejecting a carried
   * conversation; a later call replaces the refusal. It stands rather than refusing one request
   * because Claude Code re-sends a refused request several times, reshaping it on the way,
   * before it fails the turn.
   */
  refuse(refusal?: Refusal): void;
  close(): Promise<void>;
}

const COUNTED_INPUT_TOKENS = 20_236;

/** A local stand-in for the Anthropic Messages API that the real Claude Code binary can talk to. */
export async function startClaudeMessagesFixture(
  options: ClaudeMessagesFixtureOptions = {},
): Promise<ClaudeMessagesFixture> {
  const reply = options.reply ?? (() => "hello");
  const requests: RecordedMessagesRequest[] = [];
  let refusal: Refusal | null = null;

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const { pathname } = new URL(request.url ?? "/", "http://fixture");
    if (pathname === "/v1/messages/count_tokens") {
      sendJson(response, 200, { input_tokens: COUNTED_INPUT_TOKENS });
      return;
    }
    if (request.method !== "POST" || pathname !== "/v1/messages") {
      sendJson(response, 200, {});
      return;
    }
    const parsed = MessagesRequestBodySchema.safeParse(
      JSON.parse(Buffer.concat(chunks).toString("utf8")),
    );
    if (!parsed.success) {
      sendError(response, 500, { type: "api_error", message: parsed.error.message });
      return;
    }
    const received: MessagesRequest = { identity: readIdentity(request), body: parsed.data };
    const standing = refusal;
    const index = requests.length;
    if (standing && (standing.match?.(received) ?? true)) {
      requests.push({ ...received, outcome: "refused" });
      sendError(response, 400, {
        type: "invalid_request_error",
        message: standing.message ?? "The stand-in service refused this request.",
      });
      return;
    }
    requests.push({ ...received, outcome: "replied" });
    streamReply(response, {
      id: `msg_fixture_${index + 1}`,
      model: parsed.data.model,
      text: reply(received, index),
    });
  }

  const server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      sendError(response, 500, { type: "api_error", message: String(error) });
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The fixture has no TCP address");
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    refuse(next = {}) {
      refusal = next;
    },
    async close() {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
}

function readIdentity(request: IncomingMessage): string | null {
  const bearer = request.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
  if (bearer) return bearer;
  const apiKey = request.headers["x-api-key"];
  return typeof apiKey === "string" && apiKey ? apiKey : null;
}

function sendJson(response: ServerResponse, status: number, body: object): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

interface ServiceError {
  readonly type: "invalid_request_error" | "api_error";
  readonly message: string;
}

function sendError(response: ServerResponse, status: number, error: ServiceError): void {
  sendJson(response, status, { type: "error", error });
}

interface StreamedReply {
  readonly id: string;
  readonly model: string;
  readonly text: string;
}

function streamReply(response: ServerResponse, { id, model, text }: StreamedReply): void {
  response.writeHead(200, { "content-type": "text/event-stream" });
  const events = [
    {
      type: "message_start",
      message: {
        id,
        type: "message",
        role: "assistant",
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: COUNTED_INPUT_TOKENS,
          output_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 64 },
    },
    { type: "message_stop" },
  ];
  for (const event of events)
    response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  response.end();
}
