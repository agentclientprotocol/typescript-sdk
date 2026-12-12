import { isRecord, isResponseMessage, RequestError } from "../core/jsonrpc.js";
import { AGENT_METHODS } from "../v1/unstable/schema/index.js";
import {
  EVENT_STREAM_MIME_TYPE,
  HEADER_CONNECTION_ID,
  HEADER_SESSION_ID,
  JSON_MIME_TYPE,
  isInitializeRequest,
  messageIdKey,
  sessionIdFromMessageParams,
  sessionIdFromResponseResult,
} from "./protocol.js";
import { MemoryAcpCookieStore } from "./cookie-store.js";
import {
  MessageBuffer,
  MessageTooLargeError,
  resolveMaxMessageBytes,
} from "../core/stream-limits.js";
import { parseSseStream, parseSseEvents, SseProtocolError } from "./sse.js";

import type { AcpCookieStore } from "./cookie-store.js";
import type { AnyMessage, AnyRequest, JsonRpcId } from "../core/jsonrpc.js";
import { failureAfterQueued } from "../core/stream.js";
import type { Stream } from "../core/stream.js";

interface SseLifecycle {
  readonly onOpen?: () => void;
  readonly onError?: (error: unknown) => void;
  readonly onClose?: () => void;
}

export interface HttpReconnectOptions {
  readonly maxRetries?: number;
  readonly initialDelayMs?: number;
  readonly maxDelayMs?: number;
}

/** Where an SSE stream resumes from when it reconnects. */
interface SseCursor {
  cursor?: string;
}

interface SessionSse extends SseCursor {
  readonly ready: Promise<void>;
  readonly abortController: AbortController;
  /** Settles once the stream has stopped reading and reconnecting. */
  task?: Promise<void>;
}

interface PendingSessionRequest {
  readonly sessionId: string;
  readonly id: string | number | null;
}

/**
 * A message written to `writable`, as it was when written: the caller may
 * reuse the message once the write resolves, before it is POSTed.
 */
type QueuedMessage = {
  /** The POST body. */
  readonly body: string;
  readonly sessionId: string | undefined;
} & (
  | {
      readonly kind: "request";
      readonly method: string;
      readonly id: JsonRpcId;
    }
  | { readonly kind: "notification"; readonly method: string }
  | { readonly kind: "response"; readonly id: JsonRpcId }
);

/** Lane for messages that are not scoped to a session. */
const CONNECTION_LANE = Symbol("connection");

/** Messages in the same lane are POSTed one at a time, in write order. */
type WriteLaneKey = string | typeof CONNECTION_LANE;

/** Notification that cancels an in-flight JSON-RPC request. */
const CANCEL_REQUEST_METHOD = "$/cancel_request";

/** Requests that ask the agent to reattach a session after it was lost. */
const SESSION_REATTACH_METHODS: ReadonlySet<string> = new Set([
  AGENT_METHODS.session_load,
  AGENT_METHODS.session_resume,
]);

/**
 * POST statuses that mean the whole connection is unusable: credentials were
 * rejected, or the server no longer knows the `Acp-Connection-Id`.
 */
const CONNECTION_FAILURE_STATUSES: ReadonlySet<number> = new Set([
  401, 403, 404, 410,
]);

/**
 * How long closing waits for the queued notifications and responses to be
 * sent before it gives up on them and closes the connection anyway.
 */
const CLOSE_TIMEOUT_MS = 10_000;

/** Error bodies are diagnostic text, so they are capped well below ACP messages. */
const MAX_HTTP_ERROR_BODY_BYTES = 8 * 1024;

export interface HttpStreamOptions {
  /** Opt-in GET recovery. Requires backend cursor replay; POSTs are never retried. */
  readonly reconnect?: boolean | HttpReconnectOptions;
  /** Fetch implementation to use. Defaults to `globalThis.fetch`. */
  readonly fetch?: typeof globalThis.fetch;
  /** Headers to include on every HTTP/SSE request. */
  readonly headers?: Record<string, string>;
  /** Cookie handling policy for transport requests. Defaults to `include`. */
  readonly cookies?: "include" | "omit";
  /**
   * Caller-owned affinity cookie store to reuse across reconnects.
   *
   * If omitted, the SDK creates an ephemeral per-stream store and clears it
   * when the stream closes/errors.
   */
  readonly cookieStore?: AcpCookieStore;
  readonly maxMessageBytes?: number;
}

export { MemoryAcpCookieStore } from "./cookie-store.js";
export type { AcpCookieStore } from "./cookie-store.js";
export {
  DEFAULT_MAX_MESSAGE_BYTES,
  MessageTooLargeError,
} from "../core/stream-limits.js";

/**
 * Creates an ACP Stream over Streamable HTTP.
 *
 * Uses POST for client messages and SSE GET streams for server messages.
 * Cookies are included by default. Pass a caller-owned `AcpCookieStore` to
 * retain affinity cookies across fresh streams during reconnect.
 *
 * Messages for one session are POSTed one at a time, in the order they were
 * written, and so are the messages that belong to no session. Different
 * sessions do not wait for each other, so a slow POST or a session stream
 * that is still opening delays only its own session. There is no ordering
 * between sessions, or between a session and session-less messages, except
 * that `$/cancel_request` is never sent ahead of the request it cancels.
 *
 * Apart from `initialize`, a write to `writable` resolves once the message
 * is queued, not once the agent has accepted it, and nothing limits how many
 * messages can be queued. The message is serialized when written, so changing
 * it afterwards has no effect. A message that cannot be serialized rejects its
 * write and closes the transport. A delivery failure is reported on
 * `readable`, as described below, and later writes reject with it.
 *
 * Closing `writable` or cancelling `readable` sends the queued notifications
 * and responses before closing the connection, and rejects if a failure
 * discarded some of them. Closing gives up on them after 10 seconds, which
 * counts as such a failure, and gives up on the connection's DELETE after
 * another 10. Requests that are still queued or being POSTed are dropped
 * instead, because their responses could no longer be received. Writing a
 * request once closing has started rejects, and like any rejected write,
 * leaves `writable` errored. Messages that arrive after `readable` is
 * cancelled are dropped. Aborting `writable` discards every queued message
 * and aborts the POSTs in flight, even while a close is waiting for them. If
 * the DELETE fails, the close or abort that sent it rejects, as does an abort
 * that waited for that close; closing again resolves.
 *
 * Without opt-in GET recovery, reconnect creates a new transport connection;
 * callers should save the ACP `sessionId`, create a new stream with the same
 * auth headers/cookie store,
 * call `initialize`, verify `agentCapabilities.loadSession`, then call
 * `session/load`. Agents must authorize `session/load`, and ACP v1 does not
 * replay in-flight transport messages emitted while disconnected by default.
 *
 * Failures scoped to a single session do not tear down the shared transport.
 * If a session's SSE stream or POST is rejected with HTTP 409, that session's
 * requests fail with JSON-RPC errors until the client reattaches it with
 * `session/load` or `session/resume`. If a session's SSE stream closes while
 * requests are in flight, those requests fail and the next message for the
 * session reopens its stream.
 *
 * If a request's POST is rejected with any other HTTP error, only that request
 * fails: it receives a JSON-RPC error whose `data` is `{ status, body }`, with
 * the body truncated to 8 KiB. HTTP 401, 403, 404, and 410 instead mean the
 * connection is unusable or gone, and close the transport, as do network
 * errors and failed POSTs of notifications or responses. A request failed
 * this way may still have been processed by the agent (e.g. a gateway 502
 * after the agent accepted it).
 */
export function createHttpStream(
  serverUrl: string,
  options: HttpStreamOptions = {},
): Stream {
  return new HttpStreamTransport(serverUrl, options).stream;
}

class HttpStreamTransport {
  readonly stream: Stream;

  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly headers: Record<string, string>;
  private readonly maxMessageBytes: number;
  private readonly cookiePolicy: RequestCredentials;
  private readonly cookieStore: AcpCookieStore;
  private readonly ownsCookieStore: boolean;
  private readonly abortController = new AbortController();
  private readonly reconnect: Required<HttpReconnectOptions> | undefined;
  private readonly knownSessions = new Set<string>();
  private readonly sessionSse = new Map<string, SessionSse>();
  private readonly pendingResponseSessions = new Map<string, string>();
  private readonly pendingSessionRequests = new Map<
    string,
    PendingSessionRequest
  >();
  private readonly sessionErrors = new Map<string, HttpResponseError>();
  /** Session-less requests whose responses the connection stream delivers. */
  private readonly pendingConnectionRequests = new Map<string, JsonRpcId>();
  /** Set once the connection stream is lost while session streams carry on. */
  private connectionSseError: RequestError | undefined;
  /** Tail of each lane that still has messages queued or in flight. */
  private readonly writeLanes = new Map<WriteLaneKey, Promise<void>>();
  /** Lane of each outbound request that has not finished its POST yet. */
  private readonly outboundRequestLanes = new Map<string, WriteLaneKey>();

  private readableController:
    ReadableStreamDefaultController<AnyMessage> | undefined;
  private readonly readableFailure = failureAfterQueued<AnyMessage>();
  private connectionId: string | undefined;
  /** Aborts for the request POSTs in flight, which closing drops. */
  private readonly requestPostAborts = new Set<AbortController>();
  /** Set once nothing more is sent or received. */
  private isClosed = false;
  /** The connection's DELETE, once the transport has sent it. */
  private closing: Promise<void> | undefined;
  /** Aborted once the caller starts closing: queued requests are dropped. */
  private readonly drainController = new AbortController();
  /** Set once `readable` is cancelled: nothing reads inbound messages. */
  private isReadableCancelled = false;
  /** Set once a written notification or response was not sent. */
  private hasDiscardedMessages = false;
  /** Set once a failure, rather than the caller, closed the transport. */
  private failure: { readonly error: unknown } | undefined;

  constructor(
    private readonly serverUrl: string,
    options: HttpStreamOptions,
  ) {
    this.maxMessageBytes = resolveMaxMessageBytes(options.maxMessageBytes);
    this.fetchImpl = resolveFetch(options.fetch);
    this.reconnect = resolveReconnect(options.reconnect);
    this.headers = options.headers ?? {};
    this.cookiePolicy = options.cookies ?? "include";
    this.cookieStore = options.cookieStore ?? new MemoryAcpCookieStore();
    this.ownsCookieStore = options.cookieStore === undefined;

    this.stream = {
      readable: new ReadableStream<AnyMessage>({
        start: (controller) => {
          this.readableController = controller;
        },
        pull: (controller) => {
          this.readableFailure.pull(controller);
        },
        cancel: () => {
          this.isReadableCancelled = true;
          return this.closeAfterDraining();
        },
      }),
      writable: new WritableStream<AnyMessage>({
        start: (controller) => {
          // While a close is in flight, `abort()` waits for it instead of
          // calling `abort` below, so a drain that hangs could not be
          // interrupted. The controller's signal is aborted right away.
          // Stopping ends the drain, and the close then sends the DELETE.
          controller.signal?.addEventListener("abort", () => this.stop(), {
            once: true,
          });
        },
        write: (message) => this.writeMessage(message),
        close: () => this.closeAfterDraining(),
        abort: () => this.close(),
      }),
    };
  }

  private get isDraining(): boolean {
    return this.drainController.signal.aborted;
  }

  private async writeMessage(message: AnyMessage): Promise<void> {
    if (this.isClosed) {
      throw this.failure?.error ?? new Error("ACP HTTP stream is closed");
    }

    // Closing drops requests, since their responses could not be received.
    if (this.isDraining && isOutgoingRequest(message)) {
      throw new Error("ACP HTTP stream is closing");
    }

    if (!this.connectionId) {
      await this.postInitialize(message);
      return;
    }

    this.queueConnectedMessage(message);
  }

  /**
   * Queues a message on its lane and returns without waiting for the POST, so
   * that neither the writable stream nor the JSON-RPC write queue holds back
   * messages for other lanes.
   */
  private queueConnectedMessage(message: AnyMessage): void {
    let body: string;
    try {
      body = JSON.stringify(message);
    } catch (error) {
      // A message that cannot be sent fails the transport, like a failed POST.
      this.errorReadable(error);
      throw error;
    }

    const sessionId = this.sessionIdForOutboundMessage(message);
    const queued = toQueuedMessage(message, body, sessionId);
    const lane = sessionId ?? this.laneForSessionlessMessage(message);
    const requestKey =
      queued.kind === "request" ? messageIdKey(queued.id) : undefined;

    if (requestKey) {
      this.outboundRequestLanes.set(requestKey, lane);
    }

    const previous = this.writeLanes.get(lane) ?? Promise.resolve();
    const next = previous.then(async () => {
      try {
        await this.postConnectedMessage(queued);
      } catch (error) {
        // Closing drops requests anyway; anything else was meant to be sent.
        if (queued.kind !== "request") {
          this.hasDiscardedMessages = true;
        }
        // The write already resolved, so the readable side reports the error.
        this.errorReadable(error);
      } finally {
        if (requestKey) {
          this.outboundRequestLanes.delete(requestKey);
        }
        if (this.writeLanes.get(lane) === next) {
          this.writeLanes.delete(lane);
        }
      }
    });

    this.writeLanes.set(lane, next);
  }

  /**
   * A cancellation follows the request it cancels while that request is still
   * queued or being POSTed, so it cannot reach the agent first.
   */
  private laneForSessionlessMessage(message: AnyMessage): WriteLaneKey {
    if (
      !("method" in message) ||
      "id" in message ||
      message.method !== CANCEL_REQUEST_METHOD ||
      !isRecord(message.params)
    ) {
      return CONNECTION_LANE;
    }

    const requestId: unknown = message.params["requestId"];
    const requestKey =
      typeof requestId === "string" ||
      typeof requestId === "number" ||
      requestId === null
        ? messageIdKey(requestId)
        : undefined;

    return (
      (requestKey && this.outboundRequestLanes.get(requestKey)) ??
      CONNECTION_LANE
    );
  }

  private async postInitialize(message: AnyMessage): Promise<void> {
    let cleanupConnectionId: string | undefined;

    try {
      if (!isInitializeRequest(message)) {
        throw new Error("ACP HTTP stream first message must be initialize");
      }

      const response = await this.fetchRequest({
        method: "POST",
        headers: {
          "Content-Type": JSON_MIME_TYPE,
        },
        body: JSON.stringify(message),
        signal: this.abortController.signal,
      });

      if (!response.ok) {
        throw await httpError(
          "ACP initialize failed",
          response,
          this.maxMessageBytes,
        );
      }

      const connectionId = response.headers.get(HEADER_CONNECTION_ID);
      if (!connectionId) {
        throw new Error("ACP initialize response missing Acp-Connection-Id");
      }

      cleanupConnectionId = connectionId;
      this.throwIfClosed();

      const body: unknown = JSON.parse(
        await readResponseText(response, this.maxMessageBytes),
      );
      this.throwIfClosed();

      if (!isResponseMessage(body)) {
        throw new Error("ACP initialize response was not a JSON-RPC response");
      }

      const responseIdKey = messageIdKey(body.id);
      const requestIdKey =
        "id" in message ? messageIdKey(message.id) : undefined;
      if (responseIdKey !== requestIdKey) {
        throw new Error(
          "ACP initialize response id did not match initialize request",
        );
      }

      this.connectionId = connectionId;
      this.openConnectionSse();
      this.enqueue(body);
    } catch (error) {
      if (this.isClosed && cleanupConnectionId) {
        await this.deleteConnection(cleanupConnectionId).catch(() => undefined);
        this.clearOwnedCookieStore();
      } else {
        this.errorReadable(error, cleanupConnectionId);
      }

      throw error;
    }
  }

  private throwIfClosed(): void {
    if (this.isClosed) {
      throw new Error("ACP HTTP stream is closed");
    }
  }

  private async postConnectedMessage(queued: QueuedMessage): Promise<void> {
    const { body, sessionId } = queued;
    const isRequest = queued.kind === "request";

    // Nothing is sent once the transport has closed or failed.
    this.throwIfClosed();

    const connectionId = this.connectionId;
    if (!connectionId) {
      throw new Error("ACP HTTP stream is not initialized");
    }

    if (isRequest && this.isDraining) {
      return;
    }

    if (this.reconnect && !sessionId && queued.kind === "request") {
      if (this.connectionSseError) {
        this.enqueue({
          jsonrpc: "2.0",
          id: queued.id,
          ...this.connectionSseError.toResult(),
        });
        return;
      }

      const key = messageIdKey(queued.id);
      if (key) {
        this.pendingConnectionRequests.set(key, queued.id);
      }
    }

    if (sessionId) {
      if (
        queued.kind !== "response" &&
        SESSION_REATTACH_METHODS.has(queued.method)
      ) {
        this.sessionErrors.delete(sessionId);
      }

      if (
        this.reconnect &&
        queued.kind !== "response" &&
        queued.method === AGENT_METHODS.session_load
      ) {
        // A load replays the session from the start, so its stream is reopened
        // without the previous stream's cursor.
        const previous = this.sessionSse.get(sessionId);
        previous?.abortController.abort();
        await previous?.task;
        this.knownSessions.delete(sessionId);
        this.throwIfClosed();
      }

      try {
        const ready = this.openSessionSse(sessionId);
        // Closing drops a request, so it stops waiting for the stream then.
        await (isRequest ? this.untilReadyOrDraining(ready) : ready);
      } catch (error) {
        if (!isSessionConflict(error)) {
          throw error;
        }

        this.dropSessionMessage(queued, error);
        return;
      }

      // Closing or a failure may have started while the session stream was
      // opening. Past this point, both abort the POST.
      this.throwIfClosed();
      if (isRequest && this.isDraining) {
        return;
      }
    }

    const pendingSessionRequestKey =
      sessionId && queued.kind === "request"
        ? messageIdKey(queued.id)
        : undefined;

    if (sessionId && pendingSessionRequestKey && queued.kind === "request") {
      this.pendingSessionRequests.set(pendingSessionRequestKey, {
        sessionId,
        id: queued.id,
      });
    }

    // A request's POST can be dropped on its own when the caller closes.
    const requestPostAbort = isRequest ? new AbortController() : undefined;
    if (requestPostAbort) {
      this.requestPostAborts.add(requestPostAbort);
    }

    try {
      const response = await this.fetchRequest({
        method: "POST",
        headers: {
          "Content-Type": JSON_MIME_TYPE,
          [HEADER_CONNECTION_ID]: connectionId,
          ...(sessionId ? { [HEADER_SESSION_ID]: sessionId } : {}),
        },
        body,
        signal: requestPostAbort?.signal ?? this.abortController.signal,
      });

      if (!response.ok) {
        throw await httpError(
          "ACP POST failed",
          response,
          Math.min(this.maxMessageBytes, MAX_HTTP_ERROR_BODY_BYTES),
          { truncate: true },
        );
      }
      void response.body?.cancel().catch(() => {});

      if (queued.kind === "response") {
        const key = messageIdKey(queued.id);
        if (key) {
          this.pendingResponseSessions.delete(key);
        }
      }
    } catch (error) {
      // A session request may already have been settled while its POST was in
      // flight (its response arrived or its session stream closed).
      const isStillPending = pendingSessionRequestKey
        ? this.pendingSessionRequests.delete(pendingSessionRequestKey)
        : true;

      // The request was dropped because the transport is closing or closed.
      if (requestPostAbort?.signal.aborted) {
        return;
      }

      if (sessionId && isSessionConflict(error)) {
        this.failSession(sessionId, error);
        this.dropSessionMessage(queued, error);
        return;
      }

      if (
        error instanceof HttpResponseError &&
        !CONNECTION_FAILURE_STATUSES.has(error.status) &&
        queued.kind === "request"
      ) {
        // Reject only this request without poisoning the shared writable stream.
        if (isStillPending) {
          this.enqueueRequestError(queued.id, error);
        }
        return;
      }

      this.errorReadable(error);
      throw error;
    } finally {
      if (requestPostAbort) {
        this.requestPostAborts.delete(requestPostAbort);
      }
    }
  }

  /**
   * Waits for `ready`, but only until closing starts, which drops the request
   * that is waiting. The listener is removed again, since a transport can
   * send many requests before it closes.
   */
  private untilReadyOrDraining(ready: Promise<void>): Promise<void> {
    const { signal } = this.drainController;
    if (signal.aborted) {
      return Promise.resolve();
    }

    return new Promise((resolve, reject) => {
      const onDrain = (): void => resolve();
      signal.addEventListener("abort", onDrain, { once: true });
      void ready.then(resolve, reject).finally(() => {
        signal.removeEventListener("abort", onDrain);
      });
    });
  }

  private sessionIdForOutboundMessage(message: AnyMessage): string | undefined {
    const paramsSessionId = sessionIdFromMessageParams(message);
    if (paramsSessionId) {
      return paramsSessionId;
    }

    if (!("id" in message) || "method" in message) {
      return undefined;
    }

    const key = messageIdKey(message.id);
    return key ? this.pendingResponseSessions.get(key) : undefined;
  }

  private openConnectionSse(): void {
    const connectionId = this.connectionId;
    if (!connectionId) {
      return;
    }

    void this.openSse(
      {
        [HEADER_CONNECTION_ID]: connectionId,
      },
      this.abortController.signal,
    );
  }

  private openSessionSse(sessionId: string): Promise<void> {
    const failure = this.sessionErrors.get(sessionId);
    if (failure) {
      return Promise.reject(failure);
    }

    const existing = this.sessionSse.get(sessionId);
    if (existing) {
      return existing.ready;
    }

    if (this.knownSessions.has(sessionId)) {
      return Promise.resolve();
    }

    const connectionId = this.connectionId;
    if (!connectionId) {
      return Promise.resolve();
    }

    let isReadySettled = false;
    let resolveReady: () => void = () => {};
    let rejectReady: (error: unknown) => void = () => {};
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    const settleReady = (callback: () => void): void => {
      if (isReadySettled) {
        return;
      }

      isReadySettled = true;
      callback();
    };

    ready.catch(() => undefined);

    // Each session stream gets its own abort so a failed session can be
    // detached without tearing down the shared connection.
    const abortController = new AbortController();
    const abortSessionSse = () => abortController.abort();
    this.abortController.signal.addEventListener("abort", abortSessionSse, {
      once: true,
    });
    const entry: SessionSse = { ready, abortController };

    this.knownSessions.add(sessionId);
    this.sessionSse.set(sessionId, entry);

    entry.task = this.openSse(
      {
        [HEADER_CONNECTION_ID]: connectionId,
        [HEADER_SESSION_ID]: sessionId,
      },
      abortController.signal,
      {
        onOpen: () => {
          settleReady(resolveReady);
        },
        onError: (error) => {
          settleReady(() => {
            rejectReady(error);
          });
        },
        onClose: () => {
          this.abortController.signal.removeEventListener(
            "abort",
            abortSessionSse,
          );
          if (this.sessionSse.get(sessionId) === entry) {
            this.sessionSse.delete(sessionId);
          }
          settleReady(() => {
            rejectReady(
              new Error("ACP session SSE stream closed before opening"),
            );
          });
        },
      },
      entry,
    );

    return ready;
  }

  private async openSse(
    headers: Record<string, string>,
    signal: AbortSignal,
    lifecycle: SseLifecycle = {},
    state: SseCursor = {},
  ): Promise<void> {
    const streamSessionId = headers[HEADER_SESSION_ID];
    let retries = 0;

    try {
      while (!signal.aborted) {
        try {
          const response = await this.fetchRequest({
            method: "GET",
            headers: {
              Accept: EVENT_STREAM_MIME_TYPE,
              ...headers,
              ...(streamSessionId && state.cursor
                ? { "Last-Event-ID": state.cursor }
                : {}),
            },
            signal,
          });

          if (signal.aborted) {
            await response.body?.cancel().catch(() => undefined);
            return;
          }

          if (!response.ok) {
            throw await httpError(
              "ACP SSE connection failed",
              response,
              this.maxMessageBytes,
            );
          }

          if (!response.body) {
            throw new SseProtocolError("ACP SSE response missing body");
          }

          lifecycle.onOpen?.();

          if (this.reconnect) {
            for await (const event of parseSseEvents(
              response.body,
              signal,
              this.maxMessageBytes,
            )) {
              if (this.isClosed || signal.aborted) {
                return;
              }

              // Nothing reads inbound messages once `readable` is cancelled.
              if (this.isReadableCancelled) {
                continue;
              }

              if (
                event.message &&
                !this.acceptSseMessage(event.message, streamSessionId)
              ) {
                return;
              }

              // A checkpoint is ordered with messages by the backend's lease.
              // Commit only after successful acceptance, never after a failed enqueue.
              const progressed =
                event.id !== undefined
                  ? event.id !== state.cursor
                  : event.message !== undefined;
              if (event.id !== undefined) {
                state.cursor = event.id;
              }
              if (progressed) {
                retries = 0;
              }
            }

            if (signal.aborted) {
              return;
            }
            throw new Error("ACP SSE stream closed unexpectedly");
          }

          for await (const message of parseSseStream(
            response.body,
            this.maxMessageBytes,
          )) {
            if (this.isClosed || signal.aborted) {
              return;
            }

            // Nothing reads inbound messages once `readable` is cancelled.
            if (this.isReadableCancelled) {
              continue;
            }

            if (!this.acceptSseMessage(message, streamSessionId)) {
              return;
            }
          }

          if (!signal.aborted) {
            this.handleSseEof(streamSessionId);
          }
          return;
        } catch (error) {
          if (this.isClosed || signal.aborted) {
            return;
          }

          if (
            !this.reconnect ||
            error instanceof SseProtocolError ||
            error instanceof MessageTooLargeError ||
            (error instanceof HttpResponseError && error.status !== 503) ||
            retries >= this.reconnect.maxRetries
          ) {
            throw error;
          }

          const delay = Math.min(
            this.reconnect.maxDelayMs,
            this.reconnect.initialDelayMs * 2 ** Math.min(retries, 30),
          );
          retries++;
          await waitForRetry(delay, signal);
        }
      }
    } catch (error) {
      if (this.isClosed || signal.aborted) {
        return;
      }

      lifecycle.onError?.(error);
      if (this.reconnect && !streamSessionId && this.sessionSse.size > 0) {
        // The connection reader has no replay guarantee. Fail its requests,
        // but allow independent session readers and their pending RPCs to finish.
        this.connectionSseError = RequestError.internalError(
          { details: error instanceof Error ? error.message : String(error) },
          "ACP connection SSE stream unavailable",
        );
        for (const id of this.pendingConnectionRequests.values()) {
          this.enqueue({
            jsonrpc: "2.0",
            id,
            ...this.connectionSseError.toResult(),
          });
        }
        this.pendingConnectionRequests.clear();
        return;
      }

      if (streamSessionId && isSessionConflict(error)) {
        this.failSession(streamSessionId, error);
      } else {
        this.errorReadable(error);
      }
    } finally {
      lifecycle.onClose?.();
    }
  }

  /** Returns whether the message was handed to `readable`. */
  private acceptSseMessage(
    message: AnyMessage,
    streamSessionId: string | undefined,
  ): boolean {
    if (!this.enqueue(message)) {
      return false;
    }

    this.trackServerRequestRoute(message, streamSessionId);
    this.trackInboundResponse(message);

    const sessionId = sessionIdFromResponseResult(message);
    if (sessionId) {
      void this.openSessionSse(sessionId).catch(() => {});
    }

    return true;
  }

  private handleSseEof(streamSessionId: string | undefined): void {
    if (this.isClosed || this.abortController.signal.aborted) {
      return;
    }

    if (!streamSessionId) {
      this.errorReadable(new Error("ACP connection SSE stream closed"));
      return;
    }

    // Responses for this session's in-flight requests can no longer arrive.
    // Fail just those requests; the next session message reopens the stream.
    this.knownSessions.delete(streamSessionId);
    this.rejectPendingSessionRequests(
      streamSessionId,
      new Error("ACP session SSE stream closed"),
    );
  }

  private trackServerRequestRoute(
    message: AnyMessage,
    streamSessionId: string | undefined,
  ): void {
    if (!streamSessionId || !("method" in message) || !("id" in message)) {
      return;
    }

    const key = messageIdKey(message.id);
    if (key) {
      this.pendingResponseSessions.set(key, streamSessionId);
    }
  }

  private trackInboundResponse(message: AnyMessage): void {
    if (!isResponseMessage(message)) {
      return;
    }

    const key = messageIdKey(message.id);
    if (key) {
      this.pendingSessionRequests.delete(key);
      this.pendingConnectionRequests.delete(key);
    }
  }

  /**
   * Marks a session as failed after a session-scoped conflict, detaching its
   * SSE stream and failing its in-flight requests while leaving the shared
   * connection and other sessions untouched. The failure sticks until the
   * client reattaches the session with `session/load` or `session/resume`.
   */
  private failSession(sessionId: string, error: HttpResponseError): void {
    this.sessionErrors.set(sessionId, error);
    this.knownSessions.delete(sessionId);

    const stream = this.sessionSse.get(sessionId);
    if (stream) {
      this.sessionSse.delete(sessionId);
      stream.abortController.abort();
    }

    this.rejectPendingSessionRequests(sessionId, error);
  }

  private rejectPendingSessionRequests(sessionId: string, error: Error): void {
    for (const [key, pending] of this.pendingSessionRequests) {
      if (pending.sessionId === sessionId) {
        this.pendingSessionRequests.delete(key);
        this.enqueueRequestError(pending.id, error);
      }
    }
  }

  /**
   * Settles an outbound message that cannot be delivered because its session
   * failed. Requests get a JSON-RPC error response; notifications and
   * responses to server requests have nowhere to report an error, and the
   * session they belong to is already gone, so they are discarded.
   */
  private dropSessionMessage(
    queued: QueuedMessage,
    error: HttpResponseError,
  ): void {
    if (queued.kind === "notification") {
      return;
    }

    if (queued.kind === "request") {
      this.enqueueRequestError(queued.id, error);
      return;
    }

    const key = messageIdKey(queued.id);
    if (key) {
      this.pendingResponseSessions.delete(key);
    }
  }

  private enqueueRequestError(id: string | number | null, error: Error): void {
    this.enqueue({
      jsonrpc: "2.0",
      id,
      error: {
        code: -32603,
        message: error.message,
        ...(error instanceof HttpResponseError
          ? { data: { status: error.status, body: parseErrorBody(error.body) } }
          : {}),
      },
    });
  }

  private async fetchRequest(init: RequestInit): Promise<Response> {
    const response = await this.fetchImpl(this.serverUrl, {
      ...init,
      credentials: this.cookiePolicy,
      headers: this.createRequestHeaders(init.headers),
    });

    if (this.cookiePolicy === "include") {
      this.cookieStore.store(response.headers);
    }

    return response;
  }

  private createRequestHeaders(headers: HeadersInit | undefined): Headers {
    const requestHeaders = new Headers(this.headers);
    const transportHeaders = new Headers(headers);
    if (
      this.reconnect &&
      transportHeaders.get("Accept") === EVENT_STREAM_MIME_TYPE
    ) {
      requestHeaders.delete("Last-Event-ID");
    }

    transportHeaders.forEach((value, key) => {
      requestHeaders.set(key, value);
    });

    if (this.cookiePolicy === "include") {
      this.cookieStore.apply(requestHeaders);
    }

    return requestHeaders;
  }

  /**
   * Sends the notifications and responses that are still queued, then closes.
   * Requests are dropped: nothing would be left to receive their responses.
   */
  private async closeAfterDraining(): Promise<void> {
    this.drainController.abort();
    this.abortRequestPosts();

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), CLOSE_TIMEOUT_MS);
    });
    try {
      // Once the transport closes or fails, the remaining messages are
      // discarded without being sent, so this ends promptly then.
      while (this.writeLanes.size > 0) {
        const sent = Promise.all(this.writeLanes.values()).then(() => true);
        if (!(await Promise.race([sent, timedOut]))) {
          // Failing the transport aborts the POSTs that are still in flight.
          this.errorReadable(
            new Error(
              `ACP HTTP stream did not send its queued messages within ${CLOSE_TIMEOUT_MS} ms of closing`,
            ),
          );
          this.hasDiscardedMessages = true;
          break;
        }
      }
    } finally {
      clearTimeout(timer);
    }

    // Closing stops writes in the same step that found the queue empty, so a
    // message written after that is rejected rather than discarded.
    await this.close();

    if (this.failure && this.hasDiscardedMessages) {
      throw this.failure.error;
    }
  }

  private abortRequestPosts(): void {
    for (const requestPostAbort of this.requestPostAborts) {
      requestPostAbort.abort();
    }
  }

  /**
   * Closes the connection with a DELETE. Only the call that sends the DELETE
   * reports its failure: later calls wait for it and resolve, since the
   * transport is closed either way.
   */
  private close(): Promise<void> {
    if (this.closing) {
      return this.closing.catch(() => undefined);
    }

    this.stop();
    this.closing = this.deleteConnection().finally(() => {
      this.clearOwnedCookieStore();
      this.closeReadable();
    });
    return this.closing;
  }

  /** Stops sending and receiving, aborting the SSE streams and POSTs. */
  private stop(): void {
    this.isClosed = true;
    this.abortController.abort();
    this.abortRequestPosts();
  }

  private async deleteConnection(
    connectionId: string | undefined = this.connectionId,
  ): Promise<void> {
    if (!connectionId) {
      return;
    }

    // A DELETE that never finishes would keep the close waiting forever.
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), CLOSE_TIMEOUT_MS);
    try {
      const response = await this.fetchRequest({
        method: "DELETE",
        headers: {
          [HEADER_CONNECTION_ID]: connectionId,
        },
        signal: timeout.signal,
      });

      if (!response.ok) {
        throw await httpError(
          "ACP DELETE failed",
          response,
          this.maxMessageBytes,
        );
      }
      void response.body?.cancel().catch(() => {});
    } catch (error) {
      if (timeout.signal.aborted) {
        throw new Error(
          `ACP DELETE did not finish within ${CLOSE_TIMEOUT_MS} ms`,
          { cause: error },
        );
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private clearOwnedCookieStore(): void {
    if (this.ownsCookieStore) {
      this.cookieStore.clear();
    }
  }

  /** Returns false once the transport can no longer deliver messages. */
  private enqueue(message: AnyMessage): boolean {
    // Enqueueing on a cancelled readable throws, and nothing would read it.
    if (this.isReadableCancelled) {
      return true;
    }

    if (this.isClosed || !this.readableController) {
      return false;
    }

    try {
      this.readableController.enqueue(message);
      return true;
    } catch (error) {
      this.errorReadable(error);
      return false;
    }
  }

  private errorReadable(
    error: unknown,
    connectionId: string | undefined = this.connectionId,
  ): void {
    if (this.isClosed) {
      return;
    }

    this.failure = { error };
    this.stop();
    // The failure is reported instead of a failed DELETE.
    this.closing = this.deleteConnection(connectionId)
      .catch(() => undefined)
      .finally(() => {
        this.clearOwnedCookieStore();
      });

    // The messages received before the failure are read first.
    try {
      if (this.readableController) {
        this.readableFailure.fail(this.readableController, error);
      }
    } catch {
      // The readable side may already be closed or cancelled.
    }
  }

  private closeReadable(): void {
    try {
      this.readableController?.close();
    } catch {
      // The readable side may already be closed, cancelled, or errored.
    }
  }
}

function resolveFetch(
  fetchImpl: typeof globalThis.fetch | undefined,
): typeof globalThis.fetch {
  if (fetchImpl) {
    return fetchImpl;
  }

  if (typeof globalThis.fetch === "function") {
    return (input, init) => globalThis.fetch(input, init);
  }

  throw new Error(
    "createHttpStream requires globalThis.fetch or options.fetch",
  );
}

async function readResponseText(
  response: Response,
  maxMessageBytes: number,
  { truncate = false }: { truncate?: boolean } = {},
): Promise<string> {
  if (!response.body) {
    return "";
  }

  const buffer = new MessageBuffer(maxMessageBytes);
  const reader = response.body.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        return new TextDecoder().decode(buffer.take());
      }
      if (truncate && value.byteLength >= maxMessageBytes - buffer.byteLength) {
        buffer.append(value.subarray(0, maxMessageBytes - buffer.byteLength));
        void reader.cancel().catch(() => {});
        // Streaming decode drops a multi-byte character split by the cut.
        return new TextDecoder().decode(buffer.take(), { stream: true });
      }
      buffer.append(value);
    }
  } catch (error) {
    void reader.cancel(error).catch(() => {});
    throw error;
  } finally {
    buffer.clear();
    reader.releaseLock();
  }
}

/**
 * A 409 on a session-scoped request means the server rejected that session's
 * stream (e.g. it already has a receiver or must be reloaded), not the
 * connection, so only that session is failed.
 */
function isSessionConflict(error: unknown): error is HttpResponseError {
  return error instanceof HttpResponseError && error.status === 409;
}

/** Requests need their responses to be received, unlike other messages. */
function isOutgoingRequest(message: AnyMessage): message is AnyRequest {
  return "method" in message && "id" in message;
}

function toQueuedMessage(
  message: AnyMessage,
  body: string,
  sessionId: string | undefined,
): QueuedMessage {
  if (isOutgoingRequest(message)) {
    const { method, id } = message;
    return { kind: "request", method, id, body, sessionId };
  }

  if ("method" in message) {
    return { kind: "notification", method: message.method, body, sessionId };
  }

  return { kind: "response", id: message.id, body, sessionId };
}

function parseErrorBody(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return body;
  }
}

class HttpResponseError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: string,
  ) {
    super(message);
  }
}

/** An HTTP error response from the server, with its `code` when it has one. */
export class AcpHttpStreamError extends HttpResponseError {
  constructor(
    message: string,
    status: number,
    body: string,
    readonly code?: string | number,
  ) {
    super(message, status, body);
    this.name = "AcpHttpStreamError";
  }
}

async function httpError(
  prefix: string,
  response: Response,
  maxMessageBytes: number,
  options: { truncate?: boolean } = {},
): Promise<AcpHttpStreamError> {
  let text = "";
  try {
    text = await readResponseText(response, maxMessageBytes, options);
  } catch (error) {
    if (error instanceof MessageTooLargeError) {
      throw error;
    }
  }

  let code: string | number | undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    if (isRecord(parsed)) {
      const candidate =
        parsed.code ?? (isRecord(parsed.error) ? parsed.error.code : undefined);
      if (typeof candidate === "string" || typeof candidate === "number") {
        code = candidate;
      }
    }
  } catch {
    // Non-JSON error bodies are preserved verbatim.
  }

  return new AcpHttpStreamError(
    `${prefix}: ${response.status} ${response.statusText}${text ? `: ${text}` : ""}`,
    response.status,
    text,
    code,
  );
}

function resolveReconnect(
  option: HttpStreamOptions["reconnect"],
): Required<HttpReconnectOptions> | undefined {
  if (option === undefined || option === false) {
    return undefined;
  }

  const config = option === true ? {} : option;
  const result = {
    maxRetries: config.maxRetries ?? 5,
    initialDelayMs: config.initialDelayMs ?? 250,
    maxDelayMs: config.maxDelayMs ?? 5_000,
  };
  for (const [key, value] of Object.entries(result)) {
    if (!Number.isSafeInteger(value) || value < 0 || value > 2_147_483_647) {
      throw new RangeError(`Invalid HTTP reconnect ${key}`);
    }
  }
  return result;
}

function waitForRetry(delay: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, delay);
    signal.addEventListener("abort", finish, { once: true });
    if (signal.aborted) {
      finish();
    }
  });
}
