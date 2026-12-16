import type { Stream } from "./stream.js";
import type {
  SessionNotFoundErrorData,
  UnsupportedProtocolVersionErrorData,
} from "../v2/schema/types.gen.js";

/**
 * Any JSON-RPC message that can pass through an ACP stream.
 */
export type AnyMessage = AnyRequest | AnyResponse | AnyNotification;

/**
 * Raw JSON-RPC request message.
 */
export type AnyRequest = {
  /**
   * JSON-RPC protocol version.
   */
  jsonrpc: "2.0";
  /**
   * Request identifier echoed by the response.
   */
  id: string | number | null;
  /**
   * Method name to invoke.
   */
  method: string;
  /**
   * Optional method params.
   */
  params?: unknown;
};

/**
 * Raw JSON-RPC response message.
 */
export type AnyResponse = {
  /**
   * JSON-RPC protocol version.
   */
  jsonrpc: "2.0";
  /**
   * Request identifier this response resolves.
   */
  id: string | number | null;
} & Result<unknown>;

/**
 * Raw JSON-RPC notification message.
 */
export type AnyNotification = {
  /**
   * JSON-RPC protocol version.
   */
  jsonrpc: "2.0";
  /**
   * Notification method name.
   */
  method: string;
  /**
   * Optional notification params.
   */
  params?: unknown;
};

const CANCEL_REQUEST_METHOD = "$/cancel_request";

/**
 * JSON-RPC request identifier.
 */
export type JsonRpcId = string | number | null;

/**
 * Options for sending a JSON-RPC request.
 */
export type SendRequestOptions = {
  /**
   * Aborting this signal sends `$/cancel_request` for the outgoing request.
   * Cancellation is cooperative: the returned promise is still settled by the
   * peer's eventual response. That response is a successful result only where
   * the method defines one for cancellation, such as `session/request_permission`
   * with the `cancelled` outcome; otherwise it is a `-32800` error
   * (`RequestError.requestCancelled()`). A response the peer sent before it
   * received the cancellation may still be a normal result.
   *
   * Set `stopWaitingOnCancel` to also stop waiting for that response.
   */
  cancellationSignal?: AbortSignal;
  /**
   * When `true`, aborting `cancellationSignal` sends `$/cancel_request` and
   * rejects the returned promise right away with a `-32800` `RequestError`
   * (`RequestError.requestCancelled()`), whose `data` is the signal's reason.
   * A `RequestError` with code `-32800` used as the reason is passed through
   * unchanged. With an already-aborted signal, the request and
   * `$/cancel_request` are still sent and the promise rejects immediately.
   *
   * The peer still sends one response. The connection matches it to the
   * request and drops it. It is never surfaced, logged, or reported as an
   * unhandled rejection. Closing the connection first also releases the
   * request.
   *
   * ACP v2 Agents use this to stop waiting for pending
   * `session/request_permission` requests on `session/cancel` and
   * `session/close`. The default, `false`, keeps the request pending until
   * the peer answers.
   */
  stopWaitingOnCancel?: boolean;
};

/**
 * JSON-RPC result payload, either a successful result or an error.
 */
export type Result<T> =
  | {
      /**
       * Successful result value.
       */
      result: T;
    }
  | {
      /**
       * JSON-RPC error result.
       */
      error: ErrorResponse;
    };

/**
 * Treats a `-32002` (Resource not found) response to `session/close` or
 * `session/delete` as success, as ACP recommends: closing or deleting a
 * session that does not exist or is not active leaves the same end state.
 *
 * @internal
 */
export function treatSessionNotFoundAsSuccess<T>(
  method: string,
  response: Promise<T>,
  success: () => T,
): Promise<T> {
  if (method !== "session/close" && method !== "session/delete") {
    return response;
  }
  return response.catch((error: unknown) => {
    if (error instanceof RequestError && error.code === -32002) {
      return success();
    }
    throw error;
  });
}

/**
 * JSON-RPC error response payload.
 */
export type ErrorResponse = {
  /**
   * JSON-RPC error code.
   */
  code: number;
  /**
   * Human-readable error message.
   */
  message: string;
  /**
   * Optional structured error data.
   */
  data?: unknown;
};

/**
 * Legacy request dispatcher callback.
 */
export type RequestHandler = (
  method: string,
  params: unknown,
  cx: ConnectionContext,
) => MaybePromise<unknown>;

/**
 * Legacy notification dispatcher callback.
 *
 * The connection dispatches one message per event-loop task, in the order it
 * received them, so this handler is called for a notification before any
 * later message is dispatched. The connection does not wait for an async
 * handler to settle. A handler that awaits a timer, I/O, or a message from the
 * peer can still be running when the next message is dispatched. Handlers
 * whose effects must be applied in order, such as a session's `session/update`
 * notifications, apply them before the first such wait or serialize that work
 * themselves.
 */
export type NotificationHandler = (
  method: string,
  params: unknown,
  cx: ConnectionContext,
) => MaybePromise<void>;

export function isJsonRpcMessage(value: unknown): value is AnyMessage {
  return (
    isRequestMessage(value) ||
    isResponseMessage(value) ||
    isNotificationMessage(value)
  );
}

export function isRequestMessage(value: unknown): value is AnyRequest {
  return (
    isJsonRpcEnvelope(value) &&
    "id" in value &&
    typeof value["method"] === "string" &&
    isJsonRpcId(value["id"])
  );
}

export function isResponseMessage(value: unknown): value is AnyResponse {
  if (!isJsonRpcEnvelope(value) || "method" in value) {
    return false;
  }

  if (!("id" in value) || !isJsonRpcId(value["id"])) {
    return false;
  }

  const hasResult = Object.hasOwn(value, "result");
  const hasError = Object.hasOwn(value, "error");

  if (hasResult === hasError) {
    return false;
  }

  return !hasError || isErrorResponse(value["error"]);
}

export function isNotificationMessage(
  value: unknown,
): value is AnyNotification {
  return (
    isJsonRpcEnvelope(value) &&
    !("id" in value) &&
    typeof value["method"] === "string"
  );
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isJsonRpcEnvelope(
  value: unknown,
): value is Record<string, unknown> & { jsonrpc: "2.0" } {
  return isRecord(value) && value["jsonrpc"] === "2.0";
}

function isJsonRpcId(value: unknown): value is string | number | null {
  return (
    value === null ||
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

/**
 * Detects response-shaped objects, including malformed responses, so they are
 * never handled as calls that require a JSON-RPC response.
 *
 * @internal
 */
export function isResponseShapedMessage(
  value: unknown,
): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    !("method" in value) &&
    ("id" in value || "result" in value || "error" in value)
  );
}

function cancelRequestId(params: unknown): JsonRpcId | undefined {
  if (!isRecord(params) || !isJsonRpcId(params["requestId"])) {
    return undefined;
  }

  return params["requestId"];
}

function isErrorResponse(value: unknown): value is ErrorResponse {
  return (
    isRecord(value) &&
    typeof value["code"] === "number" &&
    Number.isInteger(value["code"]) &&
    typeof value["message"] === "string"
  );
}

type ConnectionPendingResponse = {
  resolve: (response: unknown) => void;
  reject: (error: unknown) => void;
  cleanup?: () => void;
  cancellationSent?: boolean;
  /**
   * The caller stopped waiting. The response is still matched by ID and then
   * dropped.
   */
  abandoned?: boolean;
};

type PreparedRequest<Output> = {
  message: AnyRequest;
  response: Promise<Output>;
  cancel(): void;
};

/**
 * Value that may be returned synchronously or through a promise.
 */
export type MaybePromise<T> = T | Promise<T>;

/**
 * Allocates IDs for JSON-RPC requests sent by this connection.
 *
 * The default generator is a per-connection numeric sequence starting at `0`.
 * HTTP server integrations can inject a custom generator so server-originated
 * request IDs remain unique across distributed server instances.
 */
export type JsonRpcRequestIdGenerator = () => string | number;

/**
 * Incoming request passed to JSON-RPC handlers.
 */
export type IncomingRequest = {
  /**
   * Discriminates incoming requests from notifications.
   */
  kind: "request";
  /**
   * Request method name.
   */
  method: string;
  /**
   * Raw request params.
   */
  params: unknown;
  /**
   * Original wire request.
   */
  raw: AnyRequest;
  /**
   * AbortSignal that aborts when the peer sends `$/cancel_request` for this
   * request or when the connection closes.
   */
  signal: AbortSignal;
  /**
   * Responder used to complete the request.
   */
  responder: RequestResponder<unknown>;
};

/**
 * Incoming notification passed to JSON-RPC handlers.
 */
export type IncomingNotification = {
  /**
   * Discriminates incoming notifications from requests.
   */
  kind: "notification";
  /**
   * Notification method name.
   */
  method: string;
  /**
   * Raw notification params.
   */
  params: unknown;
  /**
   * Original wire notification.
   */
  raw: AnyNotification;
};

/**
 * Incoming request or notification.
 */
export type IncomingMessage = IncomingRequest | IncomingNotification;

/**
 * Result returned by a JSON-RPC handler.
 */
export type HandleResult =
  | {
      /**
       * Indicates that no later handlers should see the message.
       */
      handled: true;
    }
  | {
      /**
       * Indicates that later handlers may try to handle the message.
       */
      handled: false;
      /**
       * Optional replacement message to pass to later handlers.
       */
      message?: IncomingMessage;
      /**
       * Requeue this message if it remains unhandled.
       */
      retry?: boolean;
    };

/**
 * Helpers for constructing `HandleResult` values.
 */
export const Handled = {
  /**
   * Marks a message as handled.
   */
  yes(): HandleResult {
    return { handled: true };
  },

  /**
   * Leaves a message unhandled so later handlers can process it.
   */
  no(message?: IncomingMessage, retry = false): HandleResult {
    return { handled: false, message, retry };
  },
};

/**
 * Handler in the lower-level JSON-RPC dispatch chain.
 */
export interface JsonRpcHandler {
  /**
   * Handles or passes through one incoming request or notification.
   *
   * A handler that passes a message on returns `Handled.no(...)` without
   * first waiting for a timer or I/O. The connection dispatches the next
   * message in the next event-loop task, so a message passed on later than
   * that can reach its handler after a message received after it.
   */
  handleMessage(
    message: IncomingMessage,
    cx: ConnectionContext,
  ): MaybePromise<HandleResult | void>;
  /**
   * Optional label used for diagnostics.
   */
  describe?(): string;
}

/**
 * Typed request callback registered with `ConnectionBuilder.onReceiveRequest`.
 */
export type RequestCallback<Req, Resp> = (
  request: Req,
  responder: RequestResponder<Resp>,
  cx: ConnectionContext,
) => MaybePromise<HandleResult | void>;

/**
 * Typed notification callback registered with
 * `ConnectionBuilder.onReceiveNotification`.
 */
export type NotificationCallback<Notif> = (
  notification: Notif,
  cx: ConnectionContext,
) => MaybePromise<HandleResult | void>;

type TaskChannel = {
  sender: MessagePort;
  // Node.js and Bun can stop a port from keeping the process alive.
  receiver: MessagePort & { ref?: () => void; unref?: () => void };
};

let taskChannel: TaskChannel | undefined;
// The pending `nextTask()` calls, in call order. Each one posted a message.
const tasksAwaited: Array<() => void> = [];

function openTaskChannel(): TaskChannel {
  const { port1: receiver, port2: sender } = new MessageChannel();
  const channel: TaskChannel = { sender, receiver };
  receiver.onmessage = () => {
    tasksAwaited.shift()?.();
    if (tasksAwaited.length > 0) {
      return;
    }

    // An open port keeps a Node.js process alive. Where the port can be told
    // not to, the channel is kept, because a message on an open channel costs
    // a fraction of opening one. Elsewhere it is closed until the next call.
    if (channel.receiver.unref) {
      channel.receiver.unref();
    } else {
      channel.receiver.close();
      taskChannel = undefined;
    }
  };
  return channel;
}

/**
 * Resolves in a later event-loop task, after the promise callbacks that are
 * queued now, and the ones they queue in turn, have run.
 *
 * The task is a message on a `MessageChannel`. Unlike a timer callback, it is
 * not slowed down in background tabs and not replaced by fake timers in
 * tests. A runtime without `MessageChannel` gets `setImmediate`, which has no
 * minimum delay, and one without that gets `setTimeout`.
 *
 * @internal
 */
export function nextTask(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof MessageChannel !== "function") {
      if (typeof setImmediate === "function") {
        setImmediate(resolve);
      } else {
        setTimeout(resolve, 0);
      }
      return;
    }

    taskChannel ??= openTaskChannel();
    if (tasksAwaited.push(resolve) === 1) {
      taskChannel.receiver.ref?.();
    }
    taskChannel.sender.postMessage(undefined);
  });
}

function rejectedPromise<T>(error: unknown): Promise<T> {
  const promise = Promise.reject<T>(error);
  promise.catch(() => {});
  return promise;
}

function errorDetails(error: unknown): unknown {
  if (error instanceof Error) {
    return error.message;
  }

  if (
    typeof error === "object" &&
    error != null &&
    "message" in error &&
    typeof error.message === "string"
  ) {
    return error.message;
  }

  return undefined;
}

function isZodError(error: unknown): error is { format(): unknown } {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    error.name === "ZodError" &&
    "issues" in error &&
    Array.isArray(error.issues) &&
    "format" in error &&
    typeof error.format === "function"
  );
}

/**
 * Describe a message that is not valid JSON-RPC without echoing its values.
 *
 * Messages can carry credentials, such as MCP server `env` and `headers`
 * values in `session/new`, so console output names only the value's type and
 * top-level keys.
 */
function describeInvalidMessage(message: unknown): {
  type: string;
  keys?: string[];
} {
  if (Array.isArray(message)) {
    return { type: "array" };
  }
  if (isRecord(message)) {
    return { type: "object", keys: Object.keys(message) };
  }
  return { type: message === null ? "null" : typeof message };
}

function errorToResult<T>(error: unknown): Result<T> {
  if (error instanceof RequestError) {
    return error.toResult();
  }

  if (isZodError(error)) {
    return RequestError.invalidParams(error.format()).toResult();
  }

  const details = errorDetails(error);

  try {
    return RequestError.internalError(
      details ? JSON.parse(details as string) : {},
    ).toResult();
  } catch {
    return RequestError.internalError({ details }).toResult();
  }
}

function requestCancelledError(reason?: unknown): RequestError {
  if (reason instanceof RequestError && reason.code === -32800) {
    return reason;
  }

  return RequestError.requestCancelled(reason);
}

function errorToRequestResult<T>(
  error: unknown,
  signal: AbortSignal,
): Result<T> {
  const requestCancelled = abortErrorToRequestCancelled(error, signal);
  return requestCancelled ? requestCancelled.toResult() : errorToResult(error);
}

function abortErrorToRequestCancelled(
  error: unknown,
  signal: AbortSignal,
): RequestError | undefined {
  if (!signal.aborted || !isAbortError(error)) {
    return undefined;
  }

  return requestCancelledError(signal.reason);
}

function isAbortError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }

  const maybeAbortError = error as { code?: unknown; name?: unknown };
  return (
    maybeAbortError.name === "AbortError" ||
    maybeAbortError.code === "ABORT_ERR"
  );
}

/**
 * Responder for one incoming JSON-RPC request.
 *
 * Handlers may use this when they need to decide exactly when or how the
 * response is sent.
 */
export class RequestResponder<Resp = unknown> {
  private didRespond = false;

  constructor(
    /**
     * Request ID to include in the response.
     */
    public readonly id: string | number | null,
    private sendResult: (result: Result<Resp>) => Promise<void>,
    /**
     * AbortSignal for this incoming request.
     */
    public readonly signal: AbortSignal = new AbortController().signal,
    private finishRequest?: () => void,
  ) {}

  /**
   * Whether this request has already received a response.
   */
  get responded(): boolean {
    return this.didRespond;
  }

  /**
   * Sends a successful JSON-RPC response.
   */
  respond(response: Resp): Promise<void> {
    return this.respondWithResult({ result: (response ?? null) as Resp });
  }

  /**
   * Sends an error JSON-RPC response.
   */
  respondWithError(error: RequestError | ErrorResponse): Promise<void> {
    const errorResponse =
      error instanceof RequestError ? error.toErrorResponse() : error;
    return this.respondWithResult({ error: errorResponse });
  }

  /**
   * Sends a complete JSON-RPC result payload.
   */
  respondWithResult(result: Result<Resp>): Promise<void> {
    if (this.didRespond) {
      return rejectedPromise(new Error("JSON-RPC request already responded"));
    }

    this.didRespond = true;
    return this.sendResult(result).finally(() => {
      this.finishRequest?.();
    });
  }
}

const nullIdResponders = new WeakSet<RequestResponder<unknown>>();

/**
 * Returns whether a request ID is valid under ACP v2, which forbids `null`
 * and non-integer numeric IDs.
 *
 * @internal
 */
export function isV2RequestId(value: unknown): value is string | number {
  return typeof value === "string" || Number.isInteger(value);
}

/**
 * Rejects an incoming request whose ID cannot be used, answering with
 * `id: null` as JSON-RPC requires when the request ID cannot be determined.
 *
 * @internal
 */
export function respondWithNullId(
  responder: RequestResponder<unknown>,
  error: RequestError,
): Promise<void> {
  nullIdResponders.add(responder);
  return responder.respondWithError(error);
}

/**
 * Disposable handle returned when a handler is registered dynamically.
 */
export class HandlerRegistration {
  private active = true;

  constructor(private disposeHandler: () => void) {}

  /**
   * Unregisters the associated handler.
   */
  dispose(): void {
    if (!this.active) {
      return;
    }

    this.active = false;
    this.disposeHandler();
  }

  /**
   * Supports explicit resource management with `using`.
   */
  [Symbol.dispose](): void {
    this.dispose();
  }

  /**
   * Returns this registration for call sites that intentionally keep it active.
   */
  runIndefinitely(): this {
    return this;
  }
}

/**
 * Per-connection context passed to low-level JSON-RPC handlers.
 */
export class ConnectionContext {
  constructor(private connection: Connection) {}

  /**
   * Sends a request over the connection.
   */
  sendRequest<Req, Resp, Output = Resp>(
    method: string,
    params?: Req,
    mapResponse?: (response: Resp) => Output,
    options?: SendRequestOptions,
  ): Promise<Output> {
    return this.connection.sendRequest(method, params, mapResponse, options);
  }

  /**
   * Sends a notification over the connection.
   */
  sendNotification<N>(method: string, params?: N): Promise<void> {
    return this.connection.sendNotification(method, params);
  }

  /**
   * Sends a protocol-level request cancellation notification.
   */
  sendCancelRequest(requestId: JsonRpcId): Promise<void> {
    return this.connection.sendCancelRequest(requestId);
  }

  /**
   * Registers a handler that can be disposed independently.
   */
  addDynamicHandler(handler: JsonRpcHandler): HandlerRegistration {
    return this.connection.addDynamicHandler(handler);
  }

  /**
   * AbortSignal that aborts when the connection closes.
   *
   * Unless `close()` closed the connection, notifications received before it
   * closed can still reach their handlers after the signal aborts.
   */
  get signal(): AbortSignal {
    return this.connection.signal;
  }

  /**
   * Promise that resolves when the connection closes.
   *
   * Unless `close()` closed the connection, notifications received before it
   * closed can still reach their handlers after this resolves.
   */
  get closed(): Promise<void> {
    return this.connection.closed;
  }
}

/**
 * Options for constructing a lower-level JSON-RPC connection.
 */
export type ConnectionOptions = {
  /**
   * Extra handlers to prepend to the connection's handler chain.
   */
  handlers?: JsonRpcHandler[];
  /**
   * Handlers to run after both static and dynamically registered handlers.
   */
  fallbackHandlers?: JsonRpcHandler[];

  /**
   * Allocates IDs for outbound JSON-RPC requests.
   *
   * Defaults to the existing per-connection numeric sequence: 0, 1, 2, ...
   */
  requestIdGenerator?: JsonRpcRequestIdGenerator;
};

/**
 * Lower-level JSON-RPC connection over an ACP `Stream`.
 *
 * Most ACP integrations should use `agent(...)` or `client(...)`. Use this
 * class when building generic JSON-RPC middleware or custom dispatch behavior.
 *
 * Incoming messages are read and dispatched one per event-loop task, in the
 * order received. Before the next message is dispatched, the handler of a
 * request or notification has been called, and the code awaiting a response
 * has continued. The connection does not wait for an async handler to settle,
 * so a request handler that is still running does not hold back later
 * messages.
 */
export class Connection {
  private pendingResponses: Map<JsonRpcId, ConnectionPendingResponse> =
    new Map();
  private incomingRequests: Map<JsonRpcId, AbortController> = new Map();
  private nextRequestId = 0;
  private requestIdGenerator: JsonRpcRequestIdGenerator = () =>
    this.nextRequestId++;
  private staticHandlers: JsonRpcHandler[] = [];
  private dynamicHandlers: Set<JsonRpcHandler> = new Set();
  private fallbackHandlers: JsonRpcHandler[] = [];
  private stream!: Stream;
  private writeQueue: Promise<void> = Promise.resolve();
  private abortController = new AbortController();
  private closedPromise!: Promise<void>;
  private retryQueue: IncomingMessage[] = [];
  private context = new ConnectionContext(this);
  private receiveReader?: ReadableStreamDefaultReader<AnyMessage>;
  // Whether `close()` closed the connection. Otherwise the peer ended its
  // stream, or reading or writing failed, and the notifications received
  // before then are still dispatched: the peer sent them before it went away.
  private closedLocally = false;

  constructor(
    requestHandler: RequestHandler,
    notificationHandler: NotificationHandler,
    stream: Stream,
    options?: ConnectionOptions,
  );
  constructor(
    stream: Stream,
    handlers: JsonRpcHandler[],
    options?: ConnectionOptions,
  );
  constructor(
    requestHandlerOrStream: RequestHandler | Stream,
    notificationHandlerOrHandlers: NotificationHandler | JsonRpcHandler[],
    streamOrOptions?: Stream | ConnectionOptions,
    options?: ConnectionOptions,
  ) {
    if (typeof requestHandlerOrStream === "function") {
      const requestHandler = requestHandlerOrStream;
      const notificationHandler =
        notificationHandlerOrHandlers as NotificationHandler;
      const stream = streamOrOptions as Stream;
      this.initialize(
        stream,
        [
          ...(options?.handlers ?? []),
          this.legacyHandler(requestHandler, notificationHandler),
        ],
        options,
      );
      return;
    }

    const stream = requestHandlerOrStream;
    const handlers = notificationHandlerOrHandlers as JsonRpcHandler[];
    const connectionOptions = streamOrOptions as ConnectionOptions | undefined;
    this.initialize(
      stream,
      [...(connectionOptions?.handlers ?? []), ...handlers],
      connectionOptions,
    );
  }

  /**
   * Creates a builder for configuring a handler-based connection.
   */
  static builder(): ConnectionBuilder {
    return new ConnectionBuilder();
  }

  /**
   * Runs an operation while the connection is open, then closes the connection.
   *
   * If the stream closes before `op` settles, the returned promise rejects with
   * the connection close reason.
   */
  runUntil<T>(op: (cx: ConnectionContext) => MaybePromise<T>): Promise<T> {
    let opSettled = false;
    const opPromise = Promise.resolve()
      .then(() => op(this.context))
      .finally(() => {
        opSettled = true;
      });
    const closedPromise = this.closed.then(() => {
      if (opSettled) {
        return new Promise<never>(() => {});
      }

      throw this.closedReason();
    });

    return Promise.race([opPromise, closedPromise]).finally(() => {
      opSettled = true;
      this.close();
    });
  }

  /**
   * Adds a handler after the connection has started.
   *
   * Any messages queued with `Handled.no(message, true)` are retried after the
   * handler is added.
   */
  addDynamicHandler(handler: JsonRpcHandler): HandlerRegistration {
    this.dynamicHandlers.add(handler);
    if (this.retryQueue.length > 0) {
      for (const message of this.retryQueue.splice(0)) {
        void this.processIncomingMessage(message).catch((error) =>
          this.shutdown(error),
        );
      }
    }
    return new HandlerRegistration(() => {
      this.dynamicHandlers.delete(handler);
    });
  }

  /**
   * AbortSignal that aborts when the connection closes.
   *
   * Unless `close()` closed the connection, notifications received before it
   * closed can still reach their handlers after the signal aborts.
   */
  get signal(): AbortSignal {
    return this.abortController.signal;
  }

  /**
   * Promise that resolves when the connection closes.
   *
   * Unless `close()` closed the connection, notifications received before it
   * closed can still reach their handlers after this resolves.
   */
  get closed(): Promise<void> {
    return this.closedPromise;
  }

  /** @internal */
  getContext(): ConnectionContext {
    return this.context;
  }

  /**
   * Sends a JSON-RPC request.
   *
   * `mapResponse` can convert the raw result before the returned promise
   * resolves.
   */
  sendRequest<Req, Resp, Output = Resp>(
    method: string,
    params?: Req,
    mapResponse?: (response: Resp) => Output,
    options: SendRequestOptions = {},
  ): Promise<Output> {
    if (this.abortController.signal.aborted) {
      return rejectedPromise(this.closedReason());
    }

    const request = this.prepareRequest(method, params, mapResponse, options);
    const requestSent = this.sendMessage(request.message);
    void requestSent.catch(() => {});
    if (options.cancellationSignal?.aborted) {
      request.cancel();
    }
    return request.response;
  }

  /**
   * Sends a protocol-level request cancellation notification.
   */
  sendCancelRequest(requestId: JsonRpcId): Promise<void> {
    return this.sendNotification(CANCEL_REQUEST_METHOD, { requestId });
  }

  /**
   * Sends a JSON-RPC notification.
   */
  sendNotification<N>(method: string, params?: N): Promise<void> {
    if (this.abortController.signal.aborted) {
      return rejectedPromise(this.closedReason());
    }

    return this.sendMessage({ jsonrpc: "2.0", method, params });
  }

  private prepareRequest<Req, Resp, Output>(
    method: string,
    params: Req | undefined,
    mapResponse: ((response: Resp) => Output) | undefined,
    options: SendRequestOptions = {},
  ): PreparedRequest<Output> {
    const id = this.requestIdGenerator();
    let cancel = () => {};
    const response = new Promise<Output>((resolve, reject) => {
      const pendingResponse: ConnectionPendingResponse = {
        resolve: (value) => {
          try {
            resolve(
              mapResponse ? mapResponse(value as Resp) : (value as Output),
            );
          } catch (error) {
            reject(error);
          }
        },
        reject,
      };

      cancel = () => {
        if (pendingResponse.cancellationSent) {
          return;
        }

        pendingResponse.cancellationSent = true;
        pendingResponse.cleanup?.();
        void this.sendCancelRequest(id).catch(() => {});
        if (options.stopWaitingOnCancel) {
          // Stays in `pendingResponses` so the peer's response is matched and
          // dropped quietly. `close()` clears it if no response arrives.
          pendingResponse.abandoned = true;
          reject(requestCancelledError(options.cancellationSignal?.reason));
        }
      };

      options.cancellationSignal?.addEventListener("abort", cancel, {
        once: true,
      });
      pendingResponse.cleanup = () => {
        options.cancellationSignal?.removeEventListener("abort", cancel);
      };
      this.pendingResponses.set(id, pendingResponse);
    });
    response.catch(() => {});

    return {
      message: { jsonrpc: "2.0", id, method, params },
      response,
      cancel: () => cancel(),
    };
  }

  /**
   * Closes the connection and rejects pending requests. Messages received but
   * not yet dispatched are dropped. Does nothing once the connection is closed.
   */
  close(error?: unknown): void {
    if (this.abortController.signal.aborted) {
      return;
    }

    this.closedLocally = true;
    this.shutdown(error);
  }

  /**
   * Closes the connection because its peer closed, as when the peer ends its
   * stream: notifications already received are still dispatched.
   *
   * @internal
   */
  closeFromPeer(error?: unknown): void {
    this.shutdown(error);
  }

  private shutdown(error?: unknown): void {
    if (this.abortController.signal.aborted) {
      return;
    }

    const closeError: unknown = error ?? new Error("ACP connection closed");
    this.abortController.abort(closeError);
    for (const pendingResponse of this.pendingResponses.values()) {
      pendingResponse.cleanup?.();
      pendingResponse.reject(closeError);
    }
    this.pendingResponses.clear();
    for (const controller of this.incomingRequests.values()) {
      controller.abort(closeError);
    }
    this.incomingRequests.clear();
    void this.receiveReader?.cancel(closeError).catch(() => {});
  }

  private initialize(
    stream: Stream,
    handlers: JsonRpcHandler[],
    options?: ConnectionOptions,
  ): void {
    this.stream = stream;
    this.staticHandlers = handlers;
    this.fallbackHandlers = [...(options?.fallbackHandlers ?? [])];
    this.requestIdGenerator =
      options?.requestIdGenerator ?? (() => this.nextRequestId++);
    this.closedPromise = new Promise((resolve) => {
      this.abortController.signal.addEventListener("abort", () => resolve());
    });
    // The first message channel of a Node.js process takes about 10 ms to
    // deliver. Using one now keeps that wait off the first messages.
    void nextTask();
    void this.receive();
  }

  private legacyHandler(
    requestHandler: RequestHandler,
    notificationHandler: NotificationHandler,
  ): JsonRpcHandler {
    return {
      handleMessage: async (message, cx) => {
        if (message.kind === "request") {
          const result = await requestHandler(
            message.method,
            message.params,
            cx,
          );
          await message.responder.respond(result);
        } else {
          await notificationHandler(message.method, message.params, cx);
        }

        return Handled.yes();
      },
    };
  }

  private async receive(): Promise<void> {
    let closeError: unknown = undefined;

    try {
      const reader = this.stream.readable.getReader();
      this.receiveReader = reader;
      try {
        while (!this.abortController.signal.aborted) {
          const { value: message, done } = await reader.read();
          if (this.abortController.signal.aborted) {
            break;
          }
          if (done) {
            break;
          }

          this.receiveUnvalidatedMessage(message);
          // One message per event-loop task. A message reaches its handler
          // through the promise callbacks of the handlers ahead of it, and
          // the code awaiting a response continues in a promise callback.
          // Both run before the next task, so the next message is read and
          // dispatched after this one took effect.
          await nextTask();
        }
      } finally {
        if (this.receiveReader === reader) {
          this.receiveReader = undefined;
        }
        reader.releaseLock();
      }
    } catch (error) {
      closeError = error;
    } finally {
      this.shutdown(closeError);
    }
  }

  private receiveUnvalidatedMessage(message: unknown): void {
    if (Array.isArray(message)) {
      // ACP does not use JSON-RPC batches: reject any array with a single
      // -32600 response with `id: null`, without processing its entries.
      void this.sendMessage(
        protocolErrorResponse(
          RequestError.invalidRequest(
            undefined,
            "JSON-RPC batches are not supported",
          ),
        ),
      ).catch(() => {});
      return;
    }

    if (
      !isRequestMessage(message) &&
      !isNotificationMessage(message) &&
      !isResponseShapedMessage(message)
    ) {
      void this.sendMessage(
        protocolErrorResponse(RequestError.invalidRequest(message)),
      ).catch(() => {});
      return;
    }

    this.receiveMessage(message as AnyMessage);
  }

  private receiveMessage(message: AnyMessage): Promise<void> {
    if (this.abortController.signal.aborted) {
      return Promise.resolve();
    }

    // Guard against transports that deliver non-object values; the `in`
    // checks below would throw and tear down the connection.
    if (!isRecord(message)) {
      console.error("Invalid message", describeInvalidMessage(message));
      return Promise.resolve();
    }

    if ("method" in message) {
      if (!("id" in message)) {
        this.handleProtocolNotification(message);
      }
      return this.processIncomingMessage(this.toIncomingMessage(message)).catch(
        (error) => this.shutdown(error),
      );
    } else if ("id" in message) {
      this.handleResponse(message);
    } else {
      console.error("Invalid message", describeInvalidMessage(message));
    }

    return Promise.resolve();
  }

  // Once the connection is closed, a request can no longer be answered, so
  // only notifications are still dispatched, unless `close()` closed it.
  private dispatchStopped(message: IncomingMessage): boolean {
    return (
      this.abortController.signal.aborted &&
      (this.closedLocally || message.kind === "request")
    );
  }

  private async processIncomingMessage(
    message: IncomingMessage,
  ): Promise<void> {
    if (this.dispatchStopped(message)) {
      return;
    }

    let current = message;
    let retry = false;

    try {
      for (const handler of [
        ...this.staticHandlers,
        ...this.dynamicHandlers.values(),
        ...this.fallbackHandlers,
      ]) {
        if (this.dispatchStopped(current)) {
          return;
        }

        const result = (await handler.handleMessage(current, this.context)) ?? {
          handled: true,
        };
        if (result.handled) {
          return;
        }

        current = result.message ?? current;
        retry = retry || Boolean(result.retry);
      }

      if (retry) {
        this.retryQueue.push(current);
      } else if (current.kind === "request") {
        await current.responder.respondWithError(
          RequestError.methodNotFound(current.method),
        );
      }
    } catch (error) {
      if (this.dispatchStopped(current)) {
        return;
      }

      if (current.kind === "request" && !current.responder.responded) {
        await current.responder.respondWithResult(
          errorToRequestResult(error, current.responder.signal),
        );
      } else {
        const response = errorToResult(error);
        if ("error" in response) {
          // Params and error data can carry credentials (such as MCP server
          // `env` and `headers` values), so log only identifying metadata.
          console.error("Error handling notification", {
            method: message.method,
            code: response.error.code,
            message: response.error.message,
          });
        }
      }
    }
  }

  private toIncomingMessage(
    message: AnyRequest | AnyNotification,
  ): IncomingMessage {
    if ("id" in message) {
      const abortController = new AbortController();
      this.incomingRequests.set(message.id, abortController);
      const finishRequest = () => {
        if (this.incomingRequests.get(message.id) === abortController) {
          this.incomingRequests.delete(message.id);
        }
      };

      const responder: RequestResponder<unknown> = new RequestResponder(
        message.id,
        (result) => {
          const response: AnyResponse = {
            jsonrpc: "2.0",
            id: nullIdResponders.has(responder) ? null : message.id,
            ...result,
          };
          return this.sendMessage(response);
        },
        abortController.signal,
        finishRequest,
      );

      return {
        kind: "request",
        method: message.method,
        params: message.params,
        raw: message,
        signal: abortController.signal,
        responder,
      };
    }

    return {
      kind: "notification",
      method: message.method,
      params: message.params,
      raw: message,
    };
  }

  private handleResponse(response: AnyResponse): void {
    const pendingResponse = this.pendingResponses.get(response.id);
    if (pendingResponse) {
      this.pendingResponses.delete(response.id);
      pendingResponse.cleanup?.();

      if (pendingResponse.abandoned) {
        return;
      }

      if (!isResponseMessage(response)) {
        pendingResponse.reject(RequestError.invalidRequest(response));
      } else if ("result" in response) {
        pendingResponse.resolve(response.result);
      } else {
        const { code, message, data } = response.error;
        pendingResponse.reject(new RequestError(code, message, data));
      }
    } else {
      console.error("Got response to unknown request", response.id);
    }
  }

  private handleProtocolNotification(message: AnyNotification): void {
    if (message.method !== CANCEL_REQUEST_METHOD) {
      return;
    }

    const requestId = cancelRequestId(message.params);
    if (requestId === undefined) {
      return;
    }

    const controller = this.incomingRequests.get(requestId);
    if (!controller || controller.signal.aborted) {
      return;
    }

    controller.abort(RequestError.requestCancelled({ requestId }));
  }

  private closedReason(): unknown {
    return (
      this.abortController.signal.reason ?? new Error("ACP connection closed")
    );
  }

  private async sendMessage(message: AnyMessage): Promise<void> {
    if (this.abortController.signal.aborted) {
      return rejectedPromise(this.closedReason());
    }

    this.writeQueue = this.writeQueue
      .then(async () => {
        if (this.abortController.signal.aborted) {
          throw this.closedReason();
        }

        const writer = this.stream.writable.getWriter();
        try {
          await writer.write(message);
        } finally {
          writer.releaseLock();
        }
      })
      .catch((error) => {
        this.shutdown(error);
        throw error;
      });
    return this.writeQueue;
  }
}

/**
 * Builder for a lower-level handler-based JSON-RPC connection.
 */
export class ConnectionBuilder {
  private handlers: JsonRpcHandler[] = [];
  private fallbackHandlers: JsonRpcHandler[] = [];
  private connectionName?: string;

  /**
   * Sets a diagnostic name used by handlers created from this builder.
   */
  name(name: string): this {
    this.connectionName = name;
    return this;
  }

  /**
   * Adds a raw JSON-RPC handler to the handler chain.
   */
  withHandler(handler: JsonRpcHandler): this {
    this.handlers.push(handler);
    return this;
  }

  /**
   * Adds a fallback after static and dynamic handlers. Each connection snapshots
   * this registration alongside the builder's other handlers.
   */
  withFallbackHandler(handler: JsonRpcHandler): this {
    this.fallbackHandlers.push(handler);
    return this;
  }

  /**
   * Adds a handler that can inspect every incoming request or notification.
   *
   * Observer callbacks that return void pass the message through to later
   * handlers. Return `Handled.yes()` to stop dispatch explicitly.
   */
  onReceiveMessage(
    handler: (
      message: IncomingMessage,
      cx: ConnectionContext,
    ) => MaybePromise<HandleResult | void>,
  ): this {
    return this.withHandler({
      handleMessage: async (message, cx) =>
        (await handler(message, cx)) ?? Handled.no(message),
      describe: () => this.connectionName ?? "onReceiveMessage",
    });
  }

  /**
   * Adds a typed request handler for one method.
   */
  onReceiveRequest<Req, Resp = unknown>(
    method: string,
    parse: (params: unknown) => Req,
    handler: RequestCallback<Req, Resp>,
  ): this {
    return this.withHandler({
      handleMessage: async (message, cx) => {
        if (message.kind !== "request" || message.method !== method) {
          return Handled.no(message);
        }

        const request = parse(message.params);
        return (
          (await handler(
            request,
            message.responder as RequestResponder<Resp>,
            cx,
          )) ?? Handled.yes()
        );
      },
      describe: () => `${this.connectionName ?? "request"}:${method}`,
    });
  }

  /**
   * Adds a typed notification handler for one method.
   */
  onReceiveNotification<Notif>(
    method: string,
    parse: (params: unknown) => Notif,
    handler: NotificationCallback<Notif>,
  ): this {
    return this.withHandler({
      handleMessage: async (message, cx) => {
        if (message.kind !== "notification" || message.method !== method) {
          return Handled.no(message);
        }

        const notification = parse(message.params);
        return (await handler(notification, cx)) ?? Handled.yes();
      },
      describe: () => `${this.connectionName ?? "notification"}:${method}`,
    });
  }

  /**
   * Connects the configured handlers to a stream.
   */
  connect(stream: Stream, options?: ConnectionOptions): Connection {
    return new Connection(stream, this.handlers, {
      ...options,
      fallbackHandlers: [
        ...(options?.fallbackHandlers ?? []),
        ...this.fallbackHandlers,
      ],
    });
  }

  /**
   * Connects to a stream for the lifetime of `op`, then closes the connection.
   */
  connectWith<T>(
    stream: Stream,
    op: (cx: ConnectionContext) => MaybePromise<T>,
    options?: ConnectionOptions,
  ): Promise<T> {
    return this.connect(stream, options).runUntil(op);
  }
}

/**
 * JSON-RPC error object.
 *
 * Represents an error that occurred during method execution, following the
 * JSON-RPC 2.0 error object specification with optional additional data.
 *
 * See protocol docs: [JSON-RPC Error Object](https://www.jsonrpc.org/specification#error_object)
 */
export class RequestError extends Error {
  /**
   * Additional JSON-RPC error data.
   */
  data?: unknown;

  constructor(
    /**
     * JSON-RPC error code.
     */
    public code: number,
    message: string,
    data?: unknown,
  ) {
    super(message);
    this.name = "RequestError";
    this.data = data;
  }

  /**
   * Invalid JSON was received by the server. An error occurred on the server while parsing the JSON text.
   */
  static parseError(data?: unknown, additionalMessage?: string): RequestError {
    return new RequestError(
      -32700,
      `Parse error${additionalMessage ? `: ${additionalMessage}` : ""}`,
      data,
    );
  }

  /**
   * The JSON sent is not a valid Request object.
   */
  static invalidRequest(
    data?: unknown,
    additionalMessage?: string,
  ): RequestError {
    return new RequestError(
      -32600,
      `Invalid request${additionalMessage ? `: ${additionalMessage}` : ""}`,
      data,
    );
  }

  /**
   * The method does not exist / is not available.
   */
  static methodNotFound(method: string): RequestError {
    return new RequestError(-32601, `"Method not found": ${method}`, {
      method,
    });
  }

  /**
   * Invalid method parameter(s).
   */
  static invalidParams(
    data?: unknown,
    additionalMessage?: string,
  ): RequestError {
    return new RequestError(
      -32602,
      `Invalid params${additionalMessage ? `: ${additionalMessage}` : ""}`,
      data,
    );
  }

  /**
   * Internal JSON-RPC error.
   */
  static internalError(
    data?: unknown,
    additionalMessage?: string,
  ): RequestError {
    return new RequestError(
      -32603,
      `Internal error${additionalMessage ? `: ${additionalMessage}` : ""}`,
      data,
    );
  }

  /**
   * Execution of the request was aborted.
   */
  static requestCancelled(
    data?: unknown,
    additionalMessage?: string,
  ): RequestError {
    return new RequestError(
      -32800,
      `Request cancelled${additionalMessage ? `: ${additionalMessage}` : ""}`,
      data,
    );
  }

  /**
   * Authentication required.
   */
  static authRequired(
    data?: unknown,
    additionalMessage?: string,
  ): RequestError {
    return new RequestError(
      -32000,
      `Authentication required${additionalMessage ? `: ${additionalMessage}` : ""}`,
      data,
    );
  }

  /**
   * A referenced resource, such as a session or file, does not exist.
   *
   * For an unknown or inactive session, prefer
   * {@link RequestError.sessionNotFound}, which sets `data.sessionId` as the
   * protocol expects.
   */
  static resourceNotFound(uri?: string): RequestError {
    return new RequestError(
      -32002,
      `Resource not found${uri ? `: ${uri}` : ""}`,
      uri && { uri },
    );
  }

  /**
   * The session named by a session-scoped request does not exist or is not
   * active on this connection.
   *
   * Produces a `-32002` (Resource not found) error with `data.sessionId` set
   * to the requested session ID.
   */
  static sessionNotFound(sessionId: string): RequestError {
    return new RequestError(-32002, "Resource not found", {
      sessionId,
    } satisfies SessionNotFoundErrorData);
  }

  /**
   * No supported protocol version is at or below the requested version.
   *
   * Produces a `-32022` error whose data lists the `requested` version and the
   * `supported` versions.
   */
  static unsupportedProtocolVersion(
    requested: number,
    supported: readonly number[],
  ): RequestError {
    return new RequestError(-32022, "Unsupported protocol version", {
      requested,
      supported: [...supported],
    } satisfies UnsupportedProtocolVersionErrorData);
  }

  /**
   * Converts this error to a JSON-RPC result object.
   */
  toResult<T>(): Result<T> {
    return {
      error: {
        code: this.code,
        message: this.message,
        data: this.data,
      },
    };
  }

  /**
   * Converts this error to a JSON-RPC error response payload.
   */
  toErrorResponse(): ErrorResponse {
    return {
      code: this.code,
      message: this.message,
      data: this.data,
    };
  }
}

/**
 * Creates a JSON-RPC error response for a request whose ID cannot be known.
 *
 * @internal
 */
export function protocolErrorResponse(error: RequestError): AnyResponse {
  return {
    jsonrpc: "2.0",
    id: null,
    error: error.toErrorResponse(),
  };
}
