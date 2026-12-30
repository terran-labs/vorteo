import { randomBytes } from "node:crypto";
import type {
  SharingManagementRequest,
  SharingManagementResponse,
} from "@getpaseo/protocol/sharing-management";
import { createAdmission, type Admission } from "./admission.js";
import {
  ShareLinkEndpoint,
  type ShareLinkAttach,
  type ShareLinkEvent,
} from "./gateway/daemon-link.js";
import { systemTimers } from "./gateway/gateway-server.js";
import { ShareLinkListener } from "./gateway/link-transport.js";
import { createGoogleKeyCache } from "./google-identity.js";
import { handleSharingManagementRequest } from "./owner-operations.js";
import type { SharingState } from "./person-session-wiring.js";
import type { SharingConfig } from "./sharing-config.js";

/**
 * Sharing switched on (docs/sharing.md, "Running it"): the admission service on the
 * daemon's one store handle, the gateway link endpoint, and its Unix socket listener.
 *
 * None of this exists unless the owner wrote a valid sharing configuration with
 * `enabled` true. Without one the daemon's start reads no configuration,
 * `createSharingRuntime` returns null, and the daemon listens on nothing and advertises
 * nothing. The socket server still builds its `SharingState` and an empty budget table.
 * That state holds the store object, which only records paths: it reads no file and
 * creates nothing on disk until a guest session or a management request asks.
 */

interface RuntimeLogger {
  info(fields: object, message: string): void;
  warn(fields: object, message: string): void;
}

const REFUSAL_LOG_WINDOW_MS = 60_000;
const REFUSAL_LOG_LIMIT = 20;

export interface SharingRuntimeOptions {
  paseoHome: string;
  /** The daemon's one sharing state. Admission and management use its store handle. */
  state: SharingState;
  /** The socket server's `attachExternalSocket`. */
  attach: ShareLinkAttach;
  logger: RuntimeLogger;
}

/** What a session needs to answer the owner's `sharing.*` requests. */
export interface SharingManagement {
  answer(
    principalId: string | null | undefined,
    request: SharingManagementRequest,
  ): Promise<SharingManagementResponse>;
}

/** Null when sharing is off, which is what `loadSharingConfig` answers by default. */
export function createSharingRuntime(
  config: SharingConfig | null | undefined,
  options: SharingRuntimeOptions,
): SharingRuntime | null {
  return config ? new SharingRuntime(config, options) : null;
}

export class SharingRuntime implements SharingManagement {
  private readonly admission: Admission;
  private readonly endpoint: ShareLinkEndpoint;
  private readonly listener: ShareLinkListener;
  private readonly state: SharingState;
  private readonly logger: RuntimeLogger;
  private readonly publicOrigin: string | null;
  private isClosed = false;

  constructor(config: SharingConfig, options: SharingRuntimeOptions) {
    this.state = options.state;
    this.publicOrigin = config.publicOrigin;
    this.logger = options.logger;
    this.admission = createAdmission({
      clientId: config.googleClientId,
      keys: createGoogleKeyCache({
        fetch: (url, request) => fetch(url, request),
        now: Date.now,
      }),
      store: options.state.store,
      now: Date.now,
      randomBytes,
      // The event holds a reason and at most a person ID: no nonce, token or email.
      onRefusal: (event) => this.logRefusal(event),
    });
    // No socket metadata: a channel is neither a relay nor a Hub socket, and without
    // metadata the socket server records it as local IPC, which is how it arrives.
    this.endpoint = new ShareLinkEndpoint({
      admission: this.admission,
      credentialHash: config.gatewayCredentialHash,
      attach: options.attach,
      now: Date.now,
      timers: systemTimers,
      randomBytes,
      onEvent: (event) => this.report(event),
    });
    this.listener = new ShareLinkListener({
      socketPath: config.linkSocketPath,
      socketMode: config.linkSocketMode,
      endpoint: this.endpoint,
    });
  }

  /**
   * Opens the link listener. A failure leaves the gateway unable to connect, so nobody
   * can sign in, and is logged; it never stops the daemon.
   */
  async start(): Promise<void> {
    if (this.isClosed) return;
    try {
      await this.listener.start();
      // Closed while the listener was opening.
      if (this.isClosed) await this.listener.close();
      else this.logger.info({}, "Sharing is on: the gateway link is listening");
    } catch (error) {
      this.logger.warn({ err: error }, "Sharing gateway link could not start; nobody can sign in");
    }
  }

  /** Ends every link, and with it every person's channel, then stops listening. */
  async close(): Promise<void> {
    if (this.isClosed) return;
    this.isClosed = true;
    this.endpoint.close();
    await this.listener.close();
  }

  async answer(
    principalId: string | null | undefined,
    request: SharingManagementRequest,
  ): Promise<SharingManagementResponse> {
    const response = await handleSharingManagementRequest(
      {
        store: this.state.store,
        policyInput: (snapshot) => this.state.policyInputFor(snapshot),
        principalId,
        publicOrigin: this.publicOrigin,
      },
      request,
    );
    // The link asks again every few seconds; a person the owner just disabled or
    // signed out should not keep an admission session until then.
    if (response.payload.error === null) this.endSessionsAfter(request);
    return response;
  }

  private endSessionsAfter(request: SharingManagementRequest): void {
    if (
      request.type === "sharing.disable_person.request" ||
      request.type === "sharing.end_sign_ins.request"
    )
      this.admission.endSessionsOfPerson(request.personId);
  }

  private refusalWindowStart = 0;
  private refusalsLogged = 0;
  private refusalsSuppressed = 0;

  /**
   * A flood of forged sign-ins or session tokens produces one refusal each, so the log
   * keeps the first few per minute and then one line saying how many it left out.
   */
  private logRefusal(event: object): void {
    const now = Date.now();
    if (now - this.refusalWindowStart >= REFUSAL_LOG_WINDOW_MS) {
      if (this.refusalsSuppressed > 0) {
        this.logger.warn(
          { suppressed: this.refusalsSuppressed },
          "Sharing sign-in refusals not logged in the last window",
        );
      }
      this.refusalWindowStart = now;
      this.refusalsLogged = 0;
      this.refusalsSuppressed = 0;
    }
    if (this.refusalsLogged >= REFUSAL_LOG_LIMIT) {
      this.refusalsSuppressed += 1;
      return;
    }
    this.refusalsLogged += 1;
    this.logger.info({ ...event }, "Sharing sign-in refused");
  }

  private report(event: ShareLinkEvent): void {
    if (event.kind === "fault") {
      // Only the error's name: its message could quote a frame, and frames hold tokens.
      const error = event.error instanceof Error ? event.error.name : "unknown";
      this.logger.warn(
        { linkId: event.linkId, operation: event.operation, error },
        "Sharing gateway link fault",
      );
      return;
    }
    this.logger.info({ ...event }, "Sharing gateway link changed");
  }
}
