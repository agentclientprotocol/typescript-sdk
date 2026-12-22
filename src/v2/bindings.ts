import * as schema from "./unstable/schema/index.js";
import * as validate from "./unstable/schema/zod.gen.js";
import * as guards from "./unstable/schema/guards.gen.js";
import type { Stream } from "./acp.js";
import {
  parseParams,
  registerAppNotification,
  registerAppRequest,
  sharedParamsParser,
} from "../core/app-handlers.js";
import type { ParamsParser } from "../core/app-handlers.js";
import {
  Connection,
  Handled,
  HandlerRegistration,
  isV2RequestId,
  RequestError,
  respondWithNullId,
  treatSessionNotFoundAsSuccess,
} from "../core/jsonrpc.js";
import { connectionContextOf } from "../core/connection-access.js";
import type {
  AnyMessage,
  ConnectionBuilder,
  ConnectionContext,
  HandleResult,
  IncomingMessage,
  JsonRpcId,
  JsonRpcHandler,
  MaybePromise,
  SendRequestOptions,
} from "../core/jsonrpc.js";

/**
 * ACP v2 extension method name.
 *
 * New custom methods should begin with `_` so they cannot collide with present
 * or future protocol methods.
 *
 * @experimental
 */
export type ExtensionMethod = `_${string}`;

/**
 * A method name that is not part of the current ACP v2 draft.
 *
 * This compatibility type permits methods from older or newer unstable ACP
 * revisions while preventing current built-in method literals from falling
 * through the untyped overloads. Prefer {@link ExtensionMethod} for new custom
 * methods.
 *
 * @experimental
 */
export type UnrecognizedMethod<Method extends string> = string extends Method
  ? Method
  : Method extends
        | AgentRequestMethod
        | AgentNotificationMethod
        | ClientRequestMethod
        | ClientNotificationMethod
        | typeof schema.PROTOCOL_METHODS.cancel_request
    ? never
    : Method;

function emptyObjectResponse<T>(response: T | null | undefined | void): T {
  return response ?? ({} as T);
}

const knownProtocolMethods = new Set<string>([
  ...Object.values(schema.AGENT_METHODS),
  ...Object.values(schema.CLIENT_METHODS),
  ...Object.values(schema.PROTOCOL_METHODS),
]);

function assertV2MethodDirection(
  method: string,
  builtIns: Record<string, unknown>,
  kind: "request" | "notification",
  allowProtocolNotification = false,
): void {
  if (
    Object.hasOwn(builtIns, method) ||
    (allowProtocolNotification &&
      method === schema.PROTOCOL_METHODS.cancel_request)
  ) {
    return;
  }
  if (knownProtocolMethods.has(method)) {
    throw new TypeError(
      `ACP v2 ${kind} method '${method}' is not valid in this direction`,
    );
  }
}

function assertUnrecognizedV2Method(
  method: string,
  kind: "request" | "notification",
): void {
  if (knownProtocolMethods.has(method)) {
    throw new TypeError(
      `Cannot replace the built-in ACP v2 ${kind} parser for '${method}'`,
    );
  }
}

/**
 * Client info substituted when an `initialize` request written for a newer
 * protocol version has a missing or malformed `info`.
 */
const UNKNOWN_IMPLEMENTATION: schema.Implementation = {
  name: "unknown",
  version: "unknown",
};

function readInitializeProtocolVersion(
  params: unknown,
): schema.ProtocolVersion {
  return received<schema.ProtocolVersion>(validate.zProtocolVersion).parse(
    isPlainObject(params) ? params["protocolVersion"] : undefined,
  );
}

function parseV2InitializeRequest(params: unknown): schema.InitializeRequest {
  const protocolVersion = readInitializeProtocolVersion(params);
  if (protocolVersion < schema.PROTOCOL_VERSION) {
    throw RequestError.unsupportedProtocolVersion(protocolVersion, [
      schema.PROTOCOL_VERSION,
    ]);
  }
  // A request for a newer version was written for a schema this endpoint does
  // not know, so keep whatever parses under v2 instead of rejecting it.
  // Capabilities and `_meta` already drop malformed values field by field;
  // only the required `info` needs a substitute.
  const lenient =
    protocolVersion > schema.PROTOCOL_VERSION && isPlainObject(params);
  const request = received<schema.InitializeRequest>(
    validate.zInitializeRequest,
  ).parse(
    lenient && !validate.zImplementation.safeParse(params["info"]).success
      ? { ...params, info: UNKNOWN_IMPLEMENTATION }
      : params,
  );
  return structuredClone({
    ...request,
    protocolVersion: schema.PROTOCOL_VERSION,
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeOutgoingV2InitializeRequest(params: unknown): {
  wire: schema.InitializeRequest;
  parsed: schema.InitializeRequest;
} {
  const request =
    typeof params === "object" && params !== null && !Array.isArray(params)
      ? (params as Record<string, unknown>)
      : {};
  const outgoing = {
    ...request,
    protocolVersion: schema.PROTOCOL_VERSION,
  };
  // Parsing supplies a validated local view, not the payload to transmit.
  // In particular, Zod strips future capability fields from that view.
  const parsed = parseV2InitializeRequest(outgoing);
  return {
    wire: structuredClone(outgoing) as schema.InitializeRequest,
    parsed,
  };
}

function mapV2InitializeResponse(response: unknown): schema.InitializeResponse {
  const parsed = received<schema.InitializeResponse>(
    validate.zInitializeResponse,
  ).parse(response);
  if (parsed.protocolVersion !== schema.PROTOCOL_VERSION) {
    throw RequestError.invalidRequest(
      {
        expectedProtocolVersion: schema.PROTOCOL_VERSION,
        receivedProtocolVersion: parsed.protocolVersion,
      },
      `The v2 API only supports protocol version ${schema.PROTOCOL_VERSION}`,
    );
  }
  return structuredClone(parsed);
}

function serializeV2InitializeResponse(
  response: schema.InitializeResponse,
): schema.InitializeResponse {
  // Keep validation separate from serialization, as for outgoing requests.
  mapV2InitializeResponse(response);
  return structuredClone(response);
}

/**
 * Validated initialize request and response for one ACP v2 connection.
 *
 * The snapshot becomes available only after the initialize response has been
 * validated and sent or received successfully. When the Client repeats
 * `initialize`, the latest successful exchange replaces the snapshot.
 *
 * @experimental
 */
export type InitializationSnapshot = Readonly<{
  request: schema.InitializeRequest;
  response: schema.InitializeResponse;
}>;

type InitializationPhase =
  "uninitialized" | "initializing" | "initialized" | "failed";

function cloneInitialization(
  initialization: InitializationSnapshot,
): InitializationSnapshot {
  return structuredClone(initialization);
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
  reject(reason?: unknown): void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

/**
 * Initialization lifecycle of one ACP v2 connection side.
 *
 * The Client may repeat `initialize` after a previous one completed, as long
 * as it has not sent any other request. A repeat that fails leaves the
 * previous initialization in effect. A first `initialize` that fails leaves
 * the connection uninitialized, so the Client may send `initialize` again.
 */
class InitializationState {
  private phase: InitializationPhase = "uninitialized";
  private request?: schema.InitializeRequest;
  private snapshot?: InitializationSnapshot;
  private otherRequestSeen = false;
  private attempt = deferred<void>();
  private readonly barrier = deferred<InitializationSnapshot>();

  constructor() {
    void this.barrier.promise.catch(() => {});
    this.attempt.resolve();
  }

  get status(): InitializationPhase {
    return this.phase;
  }

  get initialized(): Promise<InitializationSnapshot> {
    return this.barrier.promise
      .then(() => this.attempt.promise)
      .then(() => cloneInitialization(this.snapshot!));
  }

  /**
   * Returns why `initialize` cannot start now, or `undefined` if it can.
   */
  beginError(): RequestError | undefined {
    if (this.phase === "initializing") {
      return RequestError.invalidRequest(
        "ACP v2 initialize is already in progress",
      );
    }
    if (this.phase === "failed") {
      return RequestError.invalidRequest(
        "ACP v2 connection initialization failed",
      );
    }
    if (this.phase === "initialized" && this.otherRequestSeen) {
      return RequestError.invalidRequest(
        "ACP v2 initialize must not be repeated after other requests",
      );
    }
    return undefined;
  }

  begin(request: schema.InitializeRequest): void {
    const error = this.beginError();
    if (error) {
      throw error;
    }

    const requestSnapshot = structuredClone(request);
    this.request = requestSnapshot;
    this.phase = "initializing";
    this.attempt = deferred<void>();
  }

  complete(response: schema.InitializeResponse): void {
    if (this.phase !== "initializing" || !this.request) {
      throw RequestError.invalidRequest(
        "ACP v2 initialization is not in progress",
      );
    }

    const initialization = {
      request: structuredClone(this.request),
      response: structuredClone(response),
    };
    this.snapshot = initialization;
    this.request = undefined;
    this.phase = "initialized";
    this.barrier.resolve(initialization);
    this.attempt.resolve();
  }

  /**
   * Whether an `initialize` exchange has completed, including while a repeat
   * is in progress.
   */
  get hasInitialized(): boolean {
    return this.snapshot !== undefined && this.phase !== "failed";
  }

  /**
   * Fails the initialize attempt in progress. A failed repeat keeps the
   * previous initialization; a failed first attempt leaves the connection
   * uninitialized so `initialize` can be sent again.
   */
  failAttempt(): void {
    if (this.phase !== "initializing") {
      return;
    }
    this.phase = this.snapshot ? "initialized" : "uninitialized";
    this.request = undefined;
    this.attempt.resolve();
  }

  /**
   * Fails initialization for good, such as when the connection closes before
   * it was initialized. A failed repeat keeps the previous initialization.
   */
  fail(error?: unknown): void {
    if (this.phase === "initializing" && this.snapshot) {
      this.failAttempt();
      return;
    }
    if (this.phase === "uninitialized" || this.phase === "initializing") {
      this.phase = "failed";
      this.request = undefined;
      this.barrier.reject(
        error ??
          RequestError.invalidRequest(
            "ACP v2 connection initialization failed",
          ),
      );
      this.attempt.resolve();
    }
  }

  /**
   * Records a request other than `initialize`, after which `initialize` may
   * no longer be repeated.
   */
  noteRequest(): void {
    if (this.phase === "initializing" || this.phase === "initialized") {
      this.otherRequestSeen = true;
    }
  }

  waitUntilInitialized(method: string): Promise<void> {
    if (this.phase === "initialized") {
      return Promise.resolve();
    }
    if (this.phase === "initializing") {
      // Settles with the attempt: a failed first attempt rejects, since the
      // connection is uninitialized again.
      return this.attempt.promise.then(() => this.waitUntilInitialized(method));
    }
    if (this.phase === "failed") {
      return this.barrier.promise.then(() => {});
    }
    return Promise.reject(initializationUnavailable(method));
  }
}

const initializationStates = new WeakMap<
  ConnectionContext,
  InitializationState
>();

function initializationState(cx: ConnectionContext): InitializationState {
  let state = initializationStates.get(cx);
  if (!state) {
    state = new InitializationState();
    initializationStates.set(cx, state);
    if (cx.signal.aborted) {
      state.fail(cx.signal.reason);
    } else {
      cx.signal.addEventListener("abort", () => state?.fail(cx.signal.reason), {
        once: true,
      });
    }
  }
  return state;
}

function initializationUnavailable(method: string): RequestError {
  return RequestError.invalidRequest(
    `ACP v2 connection must be initialized before '${method}'`,
  );
}

/**
 * Rejects a request received before initialization with `-32600` and ignores
 * a notification. Neither changes the initialization state, so the peer can
 * still initialize the connection.
 */
async function blockUninitializedIncoming(
  message: IncomingMessage,
): Promise<HandleResult> {
  return rejectIncoming(message, initializationUnavailable(message.method));
}

async function rejectIncoming(
  message: IncomingMessage,
  error: RequestError,
): Promise<HandleResult> {
  if (message.kind === "request") {
    await message.responder.respondWithError(error);
  }
  return Handled.yes();
}

/**
 * Rejects requests whose ID is `null` or a non-integer number, which ACP v2
 * does not allow. The error response uses `id: null` because the request ID
 * is unusable.
 */
async function rejectInvalidRequestId(
  message: IncomingMessage,
): Promise<HandleResult | undefined> {
  if (message.kind !== "request" || isV2RequestId(message.raw.id)) {
    return undefined;
  }
  await respondWithNullId(
    message.responder,
    RequestError.invalidRequest(
      undefined,
      "ACP v2 request IDs must be strings or integers",
    ),
  );
  return Handled.yes();
}

async function waitUntilInitializedIncoming(
  message: IncomingMessage,
  state: InitializationState,
): Promise<HandleResult> {
  if (state.status === "initialized") {
    return Handled.no(message);
  }
  if (state.status === "initializing") {
    try {
      await state.waitUntilInitialized(message.method);
    } catch {
      return blockUninitializedIncoming(message);
    }
    return Handled.no(message);
  }
  return blockUninitializedIncoming(message);
}

function agentInitializationGuard(): JsonRpcHandler {
  return {
    async handleMessage(message, cx) {
      const invalidId = await rejectInvalidRequestId(message);
      if (invalidId) {
        return invalidId;
      }

      const state = initializationState(cx);
      if (message.kind === "notification") {
        // The connection already applied `$/cancel_request`. Agents ignore
        // other notifications that arrive before initialization completes.
        if (
          message.method === schema.PROTOCOL_METHODS.cancel_request ||
          !state.hasInitialized
        ) {
          return Handled.yes();
        }
        return waitUntilInitializedIncoming(message, state);
      }

      if (message.method === schema.AGENT_METHODS.initialize) {
        // The Client may repeat initialize after the previous one completed
        // and before any other request. A repeat that fails leaves the
        // previous initialization in effect.
        const beginError = state.beginError();
        if (beginError) {
          return rejectIncoming(message, beginError);
        }

        // A malformed initialize throws before `begin`, so it leaves the
        // connection as it was: uninitialized, or with the previous
        // initialization in effect. That includes a repeat that requests a
        // lower version, which the Client may send after this Agent selected
        // v2. It is negotiated like a first `initialize` and gets `-32022`,
        // because this implementation serves v2 only.
        state.begin(parseV2InitializeRequest(message.params));
        return Handled.no(message);
      }

      // Requests other than initialize must not wait for an in-flight
      // initialize: the spec requires rejecting them until it completes.
      if (state.status === "initialized") {
        state.noteRequest();
        return Handled.no(message);
      }
      return blockUninitializedIncoming(message);
    },
    describe: () => "agent-initialization",
  };
}

function clientInitializationGuard(): JsonRpcHandler {
  return {
    async handleMessage(message, cx) {
      const invalidId = await rejectInvalidRequestId(message);
      if (invalidId) {
        return invalidId;
      }

      const state = initializationState(cx);
      if (
        message.kind === "notification" &&
        message.method === schema.PROTOCOL_METHODS.cancel_request
      ) {
        // The connection already applied it.
        return Handled.yes();
      }
      return waitUntilInitializedIncoming(message, state);
    },
    describe: () => "client-initialization",
  };
}

function parseRequestResponse(
  spec: { response?: ParamsParser<unknown> },
  response: unknown,
): unknown {
  return parseParams(spec.response, response);
}

function isStream(value: unknown): value is Stream {
  return (
    typeof value === "object" &&
    value !== null &&
    "readable" in value &&
    "writable" in value
  );
}

function memoryStreamPair(): [Stream, Stream] {
  const leftToRight = new TransformStream<AnyMessage>();
  const rightToLeft = new TransformStream<AnyMessage>();
  return [
    {
      readable: rightToLeft.readable,
      writable: leftToRight.writable,
    },
    {
      readable: leftToRight.readable,
      writable: rightToLeft.writable,
    },
  ];
}

type McpTransportCapability = Exclude<keyof schema.McpCapabilities, "_meta">;

// Transport keys of `session.mcp`: `stdio` and `http`, plus `acp` with the
// unstable schema. Read from the schema so each entrypoint checks only the
// transports its own `McpCapabilities` type can advertise.
const MCP_TRANSPORT_CAPABILITIES: ReadonlyArray<string> = Object.keys(
  validate.zMcpCapabilities.shape,
).filter((key) => key !== "_meta");

/**
 * Whether `path` is absolute in POSIX or Windows syntax: it starts with `/` or
 * `\`, which includes a UNC path such as `\\host\share`, or with a drive and a
 * separator, such as `C:\` or `C:/`. `C:server.exe` has no separator after the
 * drive, so it is relative.
 */
function isAbsolutePath(path: string): boolean {
  return /^(?:[\\/]|[A-Za-z]:[\\/])/.test(path);
}

/**
 * Throws `-32602` (Invalid params) for the first MCP server the agent cannot
 * accept: one whose `name` repeats an earlier server's, whose transport the
 * agent did not advertise in `session.mcp`, or whose stdio `command` is not an
 * absolute path.
 *
 * Call it from `session/new`, `session/resume`, or `session/fork` handlers with
 * the `capabilities.session.mcp` value the agent sent in its `initialize`
 * response. Each server `name` must be unique within the list; a duplicate is
 * rejected with error data `{ name }`. A server is accepted only when its
 * `type` is a transport key in that object with a non-null value, for example
 * `stdio` with `{ stdio: {} }`. Everything else is rejected, including v1's
 * `sse`, unknown types, and custom `_`-prefixed types; agents that support a
 * custom transport should handle those servers before calling this. The error
 * data for a transport is `{ type }` with the rejected server's transport.
 *
 * The `command` of a stdio server must be an absolute path. A relative one,
 * such as `npx` or `./server`, is rejected with error data
 * `{ name, command }`. This function does not know which machine the agent
 * runs on, so it accepts a path that is absolute in POSIX or in Windows
 * syntax: `/usr/bin/server`, `C:\tools\server.exe`, or
 * `\\host\share\server.exe`. An agent that needs the native syntax of its own
 * machine, for example to reject `C:\tools\server.exe` on Linux, checks that
 * itself.
 *
 * @experimental
 */
export function assertSupportedMcpServers(
  mcpServers: ReadonlyArray<schema.McpServer> | null | undefined,
  capabilities: schema.McpCapabilities | null | undefined,
): void {
  const names = new Set<string>();
  for (const server of mcpServers ?? []) {
    const { name, type } = server;
    if (typeof name === "string") {
      if (names.has(name)) {
        throw RequestError.invalidParams(
          { name },
          `Duplicate MCP server name ${name}`,
        );
      }
      names.add(name);
    }
    if (
      !MCP_TRANSPORT_CAPABILITIES.includes(type) ||
      capabilities?.[type as McpTransportCapability] == null
    ) {
      throw RequestError.invalidParams(
        { type },
        `Unsupported MCP server transport ${type}`,
      );
    }
    if (type === "stdio") {
      const { command } = server as { command?: unknown };
      if (typeof command !== "string" || !isAbsolutePath(command)) {
        throw RequestError.invalidParams(
          { name, command },
          `MCP server command must be an absolute path: ${String(command)}`,
        );
      }
    }
  }
}

const startActiveSession = Symbol("startActiveSession");
const routeActiveSessionUpdate = Symbol("routeActiveSessionUpdate");

/**
 * Experimental draft ACP v2 connection returned by `AgentApp.connect(...)` and
 * `ClientApp.connect(...)`.
 *
 * Use this handle when you need a connection to stay open independently of a
 * single `connectWith(...)` operation.
 *
 * @experimental
 */
export interface AcpConnection {
  /**
   * Resolves with the validated initialize exchange once initialization
   * succeeds, or rejects if initialization or the connection fails.
   *
   * After a repeated `initialize` completes, reading this again resolves with
   * the latest exchange.
   */
  readonly initialized: Promise<InitializationSnapshot>;

  /**
   * AbortSignal that aborts when the connection closes.
   *
   * Unless `close()` closed the connection, notifications received before it
   * closed can still reach their handlers after the signal aborts.
   */
  readonly signal: AbortSignal;

  /**
   * Promise that resolves when the connection closes.
   *
   * Unless `close()` closed the connection, notifications received before it
   * closed can still reach their handlers after this resolves.
   */
  readonly closed: Promise<void>;

  /**
   * Closes the connection and rejects pending requests. Messages received but
   * not yet dispatched are dropped. Does nothing once the connection is closed.
   */
  close(error?: unknown): void;
}

/**
 * Experimental draft ACP v2 agent-side connection returned by
 * `AgentApp.connect(...)`.
 *
 * Use `client` to call client-side ACP methods for the lifetime of the
 * connection.
 *
 * @experimental
 */
export interface AgentConnection extends AcpConnection {
  /**
   * Context for calling client-side ACP methods.
   */
  readonly client: AgentContext;
}

/**
 * Experimental draft ACP v2 client-side connection returned by
 * `ClientApp.connect(...)`.
 *
 * Use `agent` to call agent-side ACP methods and session helpers for the
 * lifetime of the connection.
 *
 * @experimental
 */
export interface ClientConnection extends AcpConnection {
  /**
   * Context for calling agent-side ACP methods.
   */
  readonly agent: ClientContext;
}

class AcpContext {
  /** @internal */
  constructor(
    private readonly cx: ConnectionContext,
    private readonly currentRequestId?: JsonRpcId,
  ) {}

  /**
   * Validated initialize exchange, once this connection is initialized.
   */
  get initialized(): Promise<InitializationSnapshot> {
    return initializationState(this.cx).initialized;
  }

  /** @internal */
  protected get initializationLifecycle(): InitializationState {
    return initializationState(this.cx);
  }

  /**
   * JSON-RPC id of the request currently being handled.
   *
   * This is `undefined` for notification handlers and for contexts created
   * outside an inbound request, such as `connect(...)` and `connectWith(...)`.
   */
  get requestId(): JsonRpcId | undefined {
    return this.currentRequestId;
  }

  /** @internal */
  protected get connectionContext(): ConnectionContext {
    return this.cx;
  }

  /** @hidden SDK helpers use this to identify the connection. */
  [connectionContextOf](): ConnectionContext {
    return this.cx;
  }

  /** @internal */
  protected sendRequest<Req, Resp, Output = Resp>(
    method: string,
    params?: Req,
    mapResponse?: (response: Resp) => Output,
    options?: SendRequestOptions,
  ): Promise<Output> {
    return this.cx.sendRequest(method, params, mapResponse, options);
  }

  /** @internal */
  protected sendNotification<N>(method: string, params?: N): Promise<void> {
    return this.cx.sendNotification(method, params);
  }

  /** @internal */
  protected addDynamicHandler(handler: JsonRpcHandler): HandlerRegistration {
    return this.cx.addDynamicHandler(handler);
  }
}

/**
 * Experimental draft ACP v2 context passed to agent-side handlers.
 *
 * Agents use this context to call client-side ACP methods while handling
 * requests such as `session/prompt`.
 *
 * @experimental
 */
export class AgentContext extends AcpContext {
  private constructor(cx: ConnectionContext, requestId?: JsonRpcId) {
    super(cx, requestId);
  }

  /** @internal */
  static create(cx: ConnectionContext, requestId?: JsonRpcId): AgentContext {
    return new AgentContext(cx, requestId);
  }

  /**
   * Sends a request to the client by ACP method name.
   *
   * Built-in method literals infer their params and response types. Custom
   * methods can specify their response and params types with generics.
   */
  request<Method extends ClientRequestMethod>(
    method: Method,
    params: ClientRequestParamsByMethod[Method],
    options?: SendRequestOptions,
  ): Promise<ClientRequestResponsesByMethod[Method]>;
  request<Response = unknown, Params = unknown>(
    method: ExtensionMethod,
    params?: Params,
    options?: SendRequestOptions,
  ): Promise<Response>;
  request<
    Response = unknown,
    Params = unknown,
    const Method extends string = never,
  >(
    method: UnrecognizedMethod<Method>,
    params?: Params,
    options?: SendRequestOptions,
  ): Promise<Response>;
  request(
    method: string,
    params?: unknown,
    options?: SendRequestOptions,
  ): Promise<unknown> {
    assertV2MethodDirection(method, clientRequestSpecsByMethod, "request");
    const spec = clientRequestSpecsByMethod[method] as
      AcpRequestSpec<unknown, unknown, unknown> | undefined;
    return this.initializationLifecycle
      .waitUntilInitialized(method)
      .then(() =>
        this.sendRequest(
          method,
          params,
          spec ? (response) => parseRequestResponse(spec, response) : undefined,
          options,
        ),
      );
  }

  /**
   * Sends a notification to the client by ACP method name.
   *
   * Built-in method literals infer their params type. Custom notifications can
   * specify their params type with a generic.
   */
  notify<Method extends ClientNotificationMethod>(
    method: Method,
    params: ClientNotificationParamsByMethod[Method],
  ): Promise<void>;
  notify(
    method: typeof schema.PROTOCOL_METHODS.cancel_request,
    params: schema.CancelRequestNotification,
  ): Promise<void>;
  notify<Params = unknown>(
    method: ExtensionMethod,
    params?: Params,
  ): Promise<void>;
  notify<Params = unknown, const Method extends string = never>(
    method: UnrecognizedMethod<Method>,
    params?: Params,
  ): Promise<void>;
  notify(method: string, params?: unknown): Promise<void> {
    assertV2MethodDirection(
      method,
      clientNotificationSpecsByMethod,
      "notification",
      true,
    );
    return this.initializationLifecycle
      .waitUntilInitialized(method)
      .then(() => this.sendNotification(method, params));
  }
}

/**
 * Experimental draft ACP v2 context used by clients to call agent-side ACP
 * methods.
 *
 * `connectWith` passes a `ClientContext` to the callback. Client handlers also
 * receive one as `ctx.agent` when they need to call back into the agent.
 *
 * @experimental
 */
export class ClientContext extends AcpContext {
  private constructor(
    cx: ConnectionContext,
    requestId?: JsonRpcId,
    private readonly closeOnInitializationFailure?: (error: unknown) => void,
  ) {
    super(cx, requestId);
  }

  /** @internal */
  static create(
    cx: ConnectionContext,
    requestId?: JsonRpcId,
    closeOnInitializationFailure?: (error: unknown) => void,
  ): ClientContext {
    return new ClientContext(cx, requestId, closeOnInitializationFailure);
  }

  /** @internal */
  [startActiveSession](
    params: schema.NewSessionRequest,
    options?: SendRequestOptions,
  ): Promise<ActiveSession> {
    return this.request(schema.AGENT_METHODS.session_new, params, options).then(
      (response) => this.attachSession(response),
    );
  }

  /** Creates a {@link SessionBuilder} for an absolute working directory. */
  buildSession(cwd: schema.AbsolutePath): SessionBuilder;
  /**
   * Creates a {@link SessionBuilder} from a full `session/new` request.
   *
   * Use this overload to pass MCP servers, `_meta` or initial `configOptions`.
   * The builder copies the request, including the option values.
   */
  buildSession(request: schema.NewSessionRequest): SessionBuilder;
  buildSession(
    cwdOrRequest: schema.AbsolutePath | schema.NewSessionRequest,
  ): SessionBuilder {
    if (typeof cwdOrRequest === "string") {
      return SessionBuilder.create(this, {
        cwd: cwdOrRequest,
        mcpServers: [],
      });
    }

    return SessionBuilder.create(this, cwdOrRequest);
  }

  /**
   * Builds active-session helpers around a `session/new` response.
   */
  private attachSession(response: schema.NewSessionResponse): ActiveSession {
    const updates = new AsyncQueue<ActiveSessionMessage>();
    const closeSignal = this.connectionContext.signal;
    const failUpdatesOnClose = () => {
      updates.fail(closeSignal.reason ?? new Error("ACP connection closed"));
    };
    if (closeSignal.aborted) {
      failUpdatesOnClose();
    } else {
      closeSignal.addEventListener("abort", failUpdatesOnClose);
    }
    const registrations: HandlerRegistration[] = [];
    const session = ActiveSession.create(
      this,
      response,
      updates,
      registrations,
    );
    registrations.push(
      sessionUpdateRouter(this.connectionContext).attach(response, {
        enqueue: (message) => session[routeActiveSessionUpdate](message),
      }),
      new HandlerRegistration(() => {
        closeSignal.removeEventListener("abort", failUpdatesOnClose);
      }),
    );

    return session;
  }

  /**
   * Sends a request to the agent by ACP method name.
   *
   * Built-in method literals infer their params and response types. Custom
   * methods can specify their response and params types with generics.
   *
   * Other requests wait until `initialize` has completed. `initialize` may be
   * repeated once the previous one completed and before any other request has
   * been sent; otherwise it throws `-32600` synchronously. A repeat that fails
   * leaves the previous initialization in effect, and a first `initialize`
   * that gets an error response leaves the connection uninitialized, so it can
   * be sent again.
   *
   * Closing or deleting a session is idempotent: a `-32002` (Resource not
   * found) response to `session/close` or `session/delete` resolves with an
   * empty result instead of rejecting.
   */
  request<Method extends AgentRequestMethod>(
    method: Method,
    params: AgentRequestParamsByMethod[Method],
    options?: SendRequestOptions,
  ): Promise<AgentRequestResponsesByMethod[Method]>;
  request<Response = unknown, Params = unknown>(
    method: ExtensionMethod,
    params?: Params,
    options?: SendRequestOptions,
  ): Promise<Response>;
  request<
    Response = unknown,
    Params = unknown,
    const Method extends string = never,
  >(
    method: UnrecognizedMethod<Method>,
    params?: Params,
    options?: SendRequestOptions,
  ): Promise<Response>;
  request(
    method: string,
    params?: unknown,
    options?: SendRequestOptions,
  ): Promise<unknown> {
    assertV2MethodDirection(method, agentRequestSpecsByMethod, "request");
    const spec = agentRequestSpecsByMethod[method] as
      AcpRequestSpec<unknown, unknown, unknown> | undefined;
    const state = this.initializationLifecycle;
    if (method === schema.AGENT_METHODS.initialize) {
      const { wire: request, parsed } =
        normalizeOutgoingV2InitializeRequest(params);
      state.begin(parsed);

      let response: Promise<unknown>;
      // Set when the agent answered with a response this client cannot use,
      // as opposed to an error response.
      let unusableResponse = false;
      try {
        response = this.sendRequest(
          method,
          request,
          (value) => {
            try {
              const parsed = parseRequestResponse(spec!, value);
              state.complete(parsed as schema.InitializeResponse);
              return parsed;
            } catch (error) {
              unusableResponse = true;
              throw error;
            }
          },
          options,
        );
      } catch (error) {
        this.failInitialization(error);
        throw error;
      }
      void response.catch((error) => {
        if (state.status === "initializing") {
          if (unusableResponse) {
            this.failInitialization(error);
          } else {
            // An error response leaves the connection as it was, so the
            // client may send initialize again.
            state.failAttempt();
          }
        }
      });
      return response;
    }

    state.noteRequest();
    const mapResponse = spec
      ? (response: unknown) => parseRequestResponse(spec, response)
      : undefined;
    return state
      .waitUntilInitialized(method)
      .then(() =>
        treatSessionNotFoundAsSuccess(
          method,
          this.sendRequest(method, params, mapResponse, options),
          () => (mapResponse ? mapResponse({}) : {}),
        ),
      );
  }

  /**
   * Fails an initialize attempt. Closes the connection unless a previous
   * initialization remains in effect.
   */
  private failInitialization(error: unknown): void {
    const state = this.initializationLifecycle;
    state.fail(error);
    if (state.status === "failed") {
      this.closeOnInitializationFailure?.(error);
    }
  }

  /**
   * Sends a notification to the agent by ACP method name.
   *
   * Built-in method literals infer their params type. Custom notifications can
   * specify their params type with a generic.
   */
  notify<Method extends AgentNotificationMethod>(
    method: Method,
    params: AgentNotificationParamsByMethod[Method],
  ): Promise<void>;
  notify(
    method: typeof schema.PROTOCOL_METHODS.cancel_request,
    params: schema.CancelRequestNotification,
  ): Promise<void>;
  notify<Params = unknown>(
    method: ExtensionMethod,
    params?: Params,
  ): Promise<void>;
  notify<Params = unknown, const Method extends string = never>(
    method: UnrecognizedMethod<Method>,
    params?: Params,
  ): Promise<void>;
  notify(method: string, params?: unknown): Promise<void> {
    assertV2MethodDirection(
      method,
      agentNotificationSpecsByMethod,
      "notification",
      true,
    );
    return this.initializationLifecycle
      .waitUntilInitialized(method)
      .then(() => this.sendNotification(method, params));
  }
}

class AcpConnectionHandle implements AcpConnection {
  constructor(private readonly connection: Connection) {}

  get initialized(): Promise<InitializationSnapshot> {
    return initializationState(this.connection.getContext()).initialized;
  }

  get signal(): AbortSignal {
    return this.connection.signal;
  }

  get closed(): Promise<void> {
    return this.connection.closed;
  }

  close(error?: unknown): void {
    this.connection.close(error);
  }
}

class AgentConnectionHandle
  extends AcpConnectionHandle
  implements AgentConnection
{
  readonly client: AgentContext;
  private didStartConnectHandlers = false;

  constructor(
    connection: Connection,
    private readonly connectHandlers: readonly AgentConnectHandler[] = [],
  ) {
    super(connection);
    this.client = AgentContext.create(connection.getContext());
  }

  /** @internal */
  startConnectHandlers(): void {
    if (this.didStartConnectHandlers) {
      return;
    }

    this.didStartConnectHandlers = true;
    runConnectHandlers(this, this.connectHandlers);
  }
}

class ClientConnectionHandle
  extends AcpConnectionHandle
  implements ClientConnection
{
  readonly agent: ClientContext;
  private didStartConnectHandlers = false;

  constructor(
    connection: Connection,
    private readonly connectHandlers: readonly ClientConnectHandler[] = [],
  ) {
    super(connection);
    this.agent = ClientContext.create(
      connection.getContext(),
      undefined,
      (error) => connection.close(error),
    );
  }

  /** @internal */
  startConnectHandlers(): void {
    if (this.didStartConnectHandlers) {
      return;
    }

    this.didStartConnectHandlers = true;
    runConnectHandlers(this, this.connectHandlers);
  }
}

function agentConnection(
  connection: Connection,
  connectHandlers: readonly AgentConnectHandler[] = [],
): AgentConnection {
  return new AgentConnectionHandle(connection, connectHandlers);
}

function clientConnection(
  connection: Connection,
  connectHandlers: readonly ClientConnectHandler[] = [],
): ClientConnection {
  return new ClientConnectionHandle(connection, connectHandlers);
}

class AsyncQueue<T> {
  private values: Array<T> = [];
  private waiters: Array<{
    resolve: (value: T) => void;
    reject: (error: unknown) => void;
  }> = [];
  private failed = false;
  private failure: unknown;

  enqueue(value: T): void {
    if (this.failed) {
      return;
    }

    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve(value);
    } else {
      this.values.push(value);
    }
  }

  fail(error: unknown): void {
    if (this.failed) {
      return;
    }

    this.failed = true;
    this.failure = error;
    for (const waiter of this.waiters.splice(0)) {
      waiter.reject(error);
    }
  }

  next(signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason);
    }

    if (this.values.length > 0) {
      return Promise.resolve(this.values.shift() as T);
    }

    if (this.failed) {
      return Promise.reject(this.failure);
    }

    return new Promise((resolve, reject) => {
      const cleanup = (): void => {
        signal?.removeEventListener("abort", onAbort);
      };
      const waiter = {
        resolve: (value: T): void => {
          cleanup();
          resolve(value);
        },
        reject: (error: unknown): void => {
          cleanup();
          reject(error);
        },
      };
      const onAbort = (): void => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) {
          this.waiters.splice(index, 1);
        }
        waiter.reject(signal?.reason);
      };

      this.waiters.push(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();
      }
    });
  }
}

/**
 * Applies a `capabilities` patch from a `tool_call_update` or
 * `terminal_update`: omission leaves it unchanged, `null` clears it, and an
 * object replaces it, so `cancel` is supported only when the latest object
 * carries a non-null `cancel`.
 */
function applyCancelCapability<Id>(
  cancellable: Set<Id>,
  id: Id,
  capabilities: { cancel?: unknown } | null | undefined,
): void {
  if (capabilities === undefined) {
    return;
  }
  if (capabilities?.cancel != null) {
    cancellable.add(id);
  } else {
    cancellable.delete(id);
  }
}

/**
 * Experimental draft ACP v2 options for `ActiveSession.prompt(...)`.
 *
 * @experimental
 */
export type ActiveSessionPromptOptions = SendRequestOptions & {
  /**
   * Identifies this submission. It is sent as `idempotencyKey` on
   * `session/prompt`.
   *
   * Create one key when the user submits the input, for example with
   * `crypto.randomUUID()`, and store it with the pending input. Send the same
   * key on every attempt for that submission. While the agent recognizes the
   * key, a retry inserts no second user message and is answered with the
   * `messageId` of the message already inserted. An error response leaves the
   * key unused.
   *
   * The agent recognizes a key for as long as it retains the inserted
   * message. For a message it does not retain, such as a locally handled
   * command, it may forget the key once the session is no longer active on a
   * connection. A prompt with a forgotten key is a new submission, and a
   * successful `session/resume` does not show which keys survived. After a
   * lost connection, do not resend an unanswered prompt automatically when a
   * duplicate would matter and you cannot rule one out. Tell the user that
   * the prompt might already have run and let them decide whether to retry.
   *
   * The key is a string of 1 to 255 characters. Use a new key for a new
   * submission. Do not send a key with a different prompt, derive it from the
   * prompt's content, or put sensitive data in it. Without a key, sending the
   * prompt again can insert a second user message.
   */
  idempotencyKey?: schema.IdempotencyKey;
};

/**
 * Experimental draft ACP v2 `session/set_config_option` params for
 * `ActiveSession.setConfigOption(...)`; the session ID is filled in.
 *
 * @experimental
 */
export type ActiveSessionSetConfigOptionRequest =
  schema.SetSessionConfigOptionRequest extends infer Request
    ? Request extends unknown
      ? {
          [
            Key in keyof Request as Key extends "sessionId" ? never : Key
          ]: Request[Key];
        }
      : never
    : never;

type ActiveSessionQueue = Pick<
  AsyncQueue<ActiveSessionMessage>,
  "enqueue" | "fail" | "next"
>;

/**
 * Experimental draft ACP v2 message produced by an `ActiveSession`.
 *
 * `session_update` messages expose the typed `session/update` notification and
 * `stop` messages report an idle `state_update`. Both are session-scoped:
 * a `stop` message does not acknowledge processing or completion of any prompt.
 *
 * @experimental
 */
export type ActiveSessionMessage =
  | {
      /**
       * Indicates that this message came from a `session/update` notification.
       */
      kind: "session_update";
      /**
       * Full notification sent by the agent.
       */
      notification: schema.UpdateSessionNotification;
      /**
       * Convenience alias for `notification.update`.
       */
      update: schema.SessionUpdate;
    }
  | {
      /**
       * Indicates an idle foreground snapshot, not necessarily a new completion.
       */
      kind: "stop";
      /**
       * Full notification containing the idle state update.
       */
      notification: schema.UpdateSessionNotification;
      /**
       * Convenience alias for `notification.update`.
       */
      update: schema.SessionUpdate;
      /**
       * Stop reason reported by the idle state, when provided.
       *
       * `refusal` only reports that the agent refused to continue. The idle
       * update names no message, so do not remove or mark messages because
       * of it.
       */
      stopReason: schema.IdleStateUpdate["stopReason"];
    };

/**
 * Builds an {@link ActiveSession} for ACP v2.
 *
 * Call {@link ClientContext.buildSession} with an absolute working directory
 * or a {@link NewSessionRequest}. If the Agent advertises
 * `capabilities.session.options`, you can preview options and commands with
 * `methods.agent.session.options`. Send choices in the order the Agent listed
 * them. Each entry needs a `type`, such as `"id"` or `"boolean"`.
 *
 * The response replaces both lists from the preview. Read
 * {@link ActiveSession.configOptions} for the current options and
 * `newSessionResponse.availableCommands` for the initial commands.
 *
 * @example
 * Enable brief greetings if the Agent offers them. Here `agent` is the
 * {@link ClientContext} and `init` is the {@link InitializeResponse}.
 *
 * ```ts
 * const request: NewSessionRequest = { cwd: "/workspace" };
 * if (init.capabilities?.session?.options) {
 *   const preview = await agent.request(methods.agent.session.options, {
 *     cwd: request.cwd,
 *   });
 *   const briefOption = preview.configOptions?.find(
 *     (option) =>
 *       option.configId === "brief" && SessionConfigOption.isBoolean(option),
 *   );
 *   if (briefOption) {
 *     request.configOptions = [
 *       { configId: briefOption.configId, type: "boolean", value: true },
 *     ];
 *   }
 * }
 * await agent.buildSession(request).withSession((session) => {
 *   console.log(session.configOptions);
 * });
 * ```
 *
 * @experimental
 */
export class SessionBuilder {
  private request: schema.NewSessionRequest;

  private constructor(
    private cx: ClientContext,
    request: schema.NewSessionRequest,
  ) {
    this.request = structuredClone(request);
  }

  /** @internal */
  static create(
    cx: ClientContext,
    request: schema.NewSessionRequest,
  ): SessionBuilder {
    return new SessionBuilder(cx, request);
  }

  /**
   * Returns a copy of the `session/new` request. Editing the copy, including
   * its nested options, leaves the builder unchanged.
   */
  toRequest(): schema.NewSessionRequest {
    return structuredClone(this.request);
  }

  /**
   * Replaces the additional workspace roots for this session.
   *
   * Use only when the Agent advertises
   * `capabilities.session.additionalDirectories`. Pass absolute paths.
   * The working directory stays the same.
   */
  withAdditionalDirectories(
    additionalDirectories: schema.AbsolutePath[],
  ): this {
    this.request = {
      ...this.request,
      additionalDirectories: [...additionalDirectories],
    };
    return this;
  }

  /**
   * Adds one MCP server to the `session/new` request.
   */
  withMcpServer(mcpServer: schema.McpServer): this {
    this.request = {
      ...this.request,
      mcpServers: [
        ...(this.request.mcpServers ?? []),
        structuredClone(mcpServer),
      ],
    };
    return this;
  }

  /**
   * Starts the session and returns an `ActiveSession` for prompting and reading
   * updates.
   *
   * Call `dispose()` on the returned session when you no longer need update
   * routing, or use `withSession(...)` to scope disposal automatically.
   */
  async start(options?: SendRequestOptions): Promise<ActiveSession> {
    return this.cx[startActiveSession](this.toRequest(), options);
  }

  /**
   * Starts the session, runs `op`, and disposes the active-session update
   * routing when `op` finishes or throws.
   */
  async withSession<T>(
    op: (session: ActiveSession) => MaybePromise<T>,
  ): Promise<T> {
    const session = await this.start();
    try {
      return await op(session);
    } finally {
      session.dispose();
    }
  }
}

/**
 * Experimental draft ACP v2 convenience wrapper for an active session.
 *
 * An active session routes `session/update` notifications for one session ID
 * into an async queue. Use `prompt(...)` to submit user content and
 * `nextUpdate()` to observe the session independently of prompt requests.
 * A `stop` message reports idle foreground work, not per-prompt completion.
 *
 * @experimental
 */
export class ActiveSession {
  private currentConfigOptions: Array<schema.SessionConfigOption> | undefined;
  private latestBackground: Array<schema.BackgroundWork> | undefined;
  private readonly cancellableToolCalls = new Set<schema.ToolCallId>();
  private readonly cancellableTerminals = new Set<schema.TerminalId>();

  private constructor(
    private cx: ClientContext,
    private sessionResponse: schema.NewSessionResponse,
    private updates: ActiveSessionQueue,
    private registrations: HandlerRegistration[],
  ) {
    this.currentConfigOptions = sessionResponse.configOptions ?? undefined;
  }

  /** @internal */
  static create(
    cx: ClientContext,
    sessionResponse: schema.NewSessionResponse,
    updates: ActiveSessionQueue,
    registrations: HandlerRegistration[],
  ): ActiveSession {
    return new ActiveSession(cx, sessionResponse, updates, registrations);
  }

  /**
   * Session ID returned by `session/new`.
   */
  get sessionId(): schema.SessionId {
    return this.sessionResponse.sessionId;
  }

  /**
   * The options the Agent currently offers, including their selected values.
   *
   * Starts with the options from `session/new`. Each `config_option_update`
   * replaces the list as soon as it arrives, before {@link nextUpdate}
   * returns it. Each {@link setConfigOption} response also replaces the list.
   * Updates stop after {@link dispose}. Read `newSessionResponse.configOptions`
   * for the original settings.
   */
  get configOptions(): Array<schema.SessionConfigOption> | undefined {
    return this.currentConfigOptions;
  }

  /**
   * Metadata returned when the session was created.
   */
  get meta(): { [key: string]: unknown } | null | undefined {
    return this.sessionResponse._meta;
  }

  /**
   * The `background` list from the latest `state_update` routed to this
   * session, or `undefined` while background work is not reported.
   *
   * Each `state_update` replaces it, applied when the notification arrives,
   * before it is read with `nextUpdate()`. `[]` means no background work is
   * running. A snapshot that omits the list, carries `null` or a malformed
   * list, or reports a state this SDK does not know resets it to `undefined`:
   * background work is unknown until a list arrives, and nothing should be
   * treated as abandoned. Updates stop after `dispose()`.
   */
  get background(): ReadonlyArray<schema.BackgroundWork> | undefined {
    return this.latestBackground;
  }

  /**
   * Whether `request` is for work in the latest `background` list of this
   * session. For a request of this session, that is a listed tool call (by
   * the subject's `toolCall.toolCallId`, or a command subject's `toolCallId`)
   * or a listed terminal (by a command subject's `terminalId`). A request of
   * another session is for listed work when that session is a listed
   * `subagent`: tool call and terminal IDs are scoped to the session that
   * reports them, so its subject is not compared with this session's items.
   *
   * `session/cancel` does not cover listed work, so permission requests for
   * it stay open. For the cancelled foreground work, the Agent stops waiting
   * on its permission requests and cancels them with `$/cancel_request`, and
   * the Client dismisses each cancelled request and answers it with the
   * `cancelled` outcome. A Client may also answer a request with `cancelled`
   * right after sending `session/cancel`, without waiting for
   * `$/cancel_request`, but only when it knows the request belongs to the
   * cancelled work. A `false` result alone does not establish that: it is
   * also returned for requests without a `subject`, custom subjects, a
   * request of a child session that is not listed, such as a listed child's
   * own child, and any request while `background` is not reported. On
   * `session/close`, the Agent
   * cancels every pending permission request in the session with
   * `$/cancel_request`. When an Agent sends a permission request with
   * `cancellationSignal` and `stopWaitingOnCancel: true`, aborting the signal
   * sends `$/cancel_request` and stops waiting for the answer.
   */
  isForBackgroundWork(request: schema.RequestPermissionRequest): boolean {
    const background = this.latestBackground;
    if (!background) {
      return false;
    }
    if (request.sessionId !== this.sessionId) {
      return background.some(
        (work) =>
          guards.BackgroundWork.isSubagent(work) &&
          work.sessionId === request.sessionId,
      );
    }
    const subject = request.subject;
    if (!subject) {
      return false;
    }
    let toolCallId: schema.ToolCallId | null | undefined;
    let terminalId: schema.TerminalId | null | undefined;
    if (guards.RequestPermissionSubject.isToolCall(subject)) {
      toolCallId = subject.toolCall.toolCallId;
    } else if (guards.RequestPermissionSubject.isCommand(subject)) {
      toolCallId = subject.toolCallId;
      terminalId = subject.terminalId;
    }
    return background.some(
      (work) =>
        (toolCallId != null &&
          guards.BackgroundWork.isToolCall(work) &&
          work.toolCallId === toolCallId) ||
        (terminalId != null &&
          guards.BackgroundWork.isTerminal(work) &&
          work.terminalId === terminalId),
    );
  }

  /**
   * Whether the tool call currently advertises `capabilities.cancel`, from
   * the `tool_call_update` patches routed to this session.
   */
  canCancelToolCall(toolCallId: schema.ToolCallId): boolean {
    return this.cancellableToolCalls.has(toolCallId);
  }

  /**
   * Whether the terminal currently advertises `capabilities.cancel`, from the
   * `terminal_update` patches routed to this session.
   */
  canCancelTerminal(terminalId: schema.TerminalId): boolean {
    return this.cancellableTerminals.has(terminalId);
  }

  /**
   * Cancels one tool call with `tool_call/cancel`.
   *
   * Rejects with a `TypeError`, without sending the request, unless the tool
   * call currently advertises `capabilities.cancel` (see
   * `canCancelToolCall`). The response means the Agent accepted the
   * cancellation, not that the work stopped. The Agent confirms it with a
   * `tool_call_update` to a final status.
   *
   * This only covers tool calls reported in this session. A subagent's tool
   * call is reported in its child session, so send
   * `methods.agent.toolCall.cancel` through `ClientContext.request` with the
   * child's `sessionId`. The tool call's own `capabilities.cancel` enables
   * that even when the child session doesn't advertise `cancel`.
   *
   * The Agent answers `-32602` once the tool call has a final status. This
   * includes a request sent again after the first one was accepted. The
   * `tool_call_update` with that status reports the outcome.
   */
  cancelToolCall(
    toolCallId: schema.ToolCallId,
    options?: SendRequestOptions,
  ): Promise<schema.CancelToolCallResponse> {
    if (!this.canCancelToolCall(toolCallId)) {
      return Promise.reject(
        new TypeError(
          `Tool call ${JSON.stringify(toolCallId)} does not advertise cancel`,
        ),
      );
    }
    return this.cx.request(
      schema.AGENT_METHODS.tool_call_cancel,
      { sessionId: this.sessionId, toolCallId },
      options,
    );
  }

  /**
   * Stops a terminal's process with `terminal/cancel`.
   *
   * Rejects with a `TypeError`, without sending the request, unless the
   * terminal currently advertises `capabilities.cancel` (see
   * `canCancelTerminal`). The response means the Agent accepted the
   * cancellation, not that the process stopped. The Agent confirms it with a
   * `terminal_update` that sets `exitStatus`. The terminal is not released.
   *
   * This only covers terminals reported in this session. A subagent's
   * terminal is reported in its child session, so send
   * `methods.agent.terminal.cancel` through `ClientContext.request` with the
   * child's `sessionId`. The terminal's own `capabilities.cancel` enables
   * that even when the child session doesn't advertise `cancel`.
   *
   * The Agent answers `-32602` once the process has exited. This includes a
   * request sent again after the first one was accepted. The
   * `terminal_update` that sets `exitStatus` reports the outcome.
   */
  cancelTerminal(
    terminalId: schema.TerminalId,
    options?: SendRequestOptions,
  ): Promise<schema.CancelTerminalResponse> {
    if (!this.canCancelTerminal(terminalId)) {
      return Promise.reject(
        new TypeError(
          `Terminal ${JSON.stringify(terminalId)} does not advertise cancel`,
        ),
      );
    }
    return this.cx.request(
      schema.AGENT_METHODS.terminal_cancel,
      { sessionId: this.sessionId, terminalId },
      options,
    );
  }

  /**
   * The original `session/new` response. Its `configOptions` show the values
   * the Agent applied at startup. For later changes, read
   * {@link ActiveSession.configOptions}.
   */
  get newSessionResponse(): schema.NewSessionResponse {
    return this.sessionResponse;
  }

  /**
   * Sends a prompt to this session.
   *
   * Strings are converted to one text content block. A single content block is
   * wrapped in an array. A prompt must contain at least one block. The returned
   * promise resolves with the inserted user message's ID once the agent
   * inserts it into the ACP conversation, not when processing finishes.
   *
   * A prompt may be sent while the agent is working. The agent inserts it
   * right away or holds it and inserts it later, in the order received; the
   * promise stays pending until then. `session/cancel` and `session/close`
   * drop the prompts the agent has received but not inserted, and the agent
   * answers each with `-32800`. `session/cancel` does not affect a prompt
   * sent after it: the agent does not reject that prompt because a
   * cancellation is in progress, and starts its work only after it reported
   * `idle` with `stopReason: "cancelled"` for the cancelled work.
   * Aborting `options.cancellationSignal` sends `$/cancel_request` for the
   * prompt, which is best effort. An agent that honors it answers `-32800`
   * and does not insert the message. Otherwise the prompt is inserted and the
   * promise resolves with its `messageId`. An inserted prompt cannot be
   * withdrawn. Stop the work it started with `session/cancel`.
   *
   * If the response is lost, for example because the connection ended, the
   * session does not show whether the message was inserted. Pass
   * `options.idempotencyKey` to identify retries of the same submission:
   * while the agent recognizes the key, a retry resolves with the original
   * `messageId` and inserts no second message. A retry with a key the agent
   * has forgotten is a new submission. See {@link ActiveSessionPromptOptions}.
   *
   * Session updates remain independent of this request and have no fixed
   * order relative to its response; an idle `state_update` does not establish
   * that this message was processed. Rejection is reported only by this
   * promise, not by the session update queue. The agent reports the inserted
   * message with a `user_message` update that carries the same `messageId`.
   * The agent owns that message, so its content can differ from the prompt
   * you sent.
   */
  prompt(
    prompt: string | schema.ContentBlock | Array<schema.ContentBlock>,
    options?: ActiveSessionPromptOptions,
  ): Promise<schema.PromptResponse> {
    const blocks = this.promptBlocks(prompt);
    if (blocks.length === 0) {
      // Clients must not send an empty prompt.
      return Promise.reject(
        new TypeError("A prompt must contain at least one content block"),
      );
    }
    const { idempotencyKey, ...requestOptions } = options ?? {};
    return this.cx.request(
      schema.AGENT_METHODS.session_prompt,
      {
        sessionId: this.sessionId,
        prompt: blocks,
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      },
      requestOptions,
    );
  }

  /**
   * Sets a configuration option for this session with
   * `session/set_config_option`.
   *
   * The response carries the agent's complete `configOptions` list, which
   * replaces `configOptions` on this session. For example,
   * `session.setConfigOption({ configId: "model", type: "id", value: "fast" })`.
   */
  async setConfigOption(
    request: ActiveSessionSetConfigOptionRequest,
    options?: SendRequestOptions,
  ): Promise<schema.SetSessionConfigOptionResponse> {
    const response = await this.cx.request(
      schema.AGENT_METHODS.session_set_config_option,
      { ...request, sessionId: this.sessionId },
      options,
    );
    this.currentConfigOptions = response.configOptions;
    return response;
  }

  /**
   * Reads the next update or stop message for this session.
   *
   * Idle updates are always returned as `stop` messages, whether or not a prompt
   * is pending. Queued updates are consumed in arrival order. An abort signal
   * cancels this read without cancelling session work or discarding updates.
   */
  nextUpdate(signal?: AbortSignal): Promise<ActiveSessionMessage> {
    return this.updates.next(signal);
  }

  /**
   * Collects agent text from the session queue until the next idle update.
   *
   * This consumes the same queue as `nextUpdate()`, including already queued
   * updates. It does not associate output or idle with any submitted prompt,
   * skip updates when a prompt is sent, or wait for a prompt to be inserted.
   * Use one reader at a time to avoid splitting the session's updates.
   * An abort signal cancels the read without cancelling session work.
   *
   * Full `agent_message` updates replace content for their `messageId`, while
   * `agent_message_chunk` updates append to it. Non-text content and other
   * update types are ignored; use `nextUpdate()` when you need them.
   */
  async readTextUntilIdle(signal?: AbortSignal): Promise<string> {
    const messageOrder: schema.MessageId[] = [];
    const messageContent = new Map<
      schema.MessageId,
      Array<schema.ContentBlock>
    >();
    const ensureMessage = (
      messageId: schema.MessageId,
    ): Array<schema.ContentBlock> => {
      let content = messageContent.get(messageId);
      if (!content) {
        content = [];
        messageOrder.push(messageId);
        messageContent.set(messageId, content);
      }
      return content;
    };

    for (;;) {
      const message = await this.nextUpdate(signal);
      if (message.kind === "stop") {
        return messageOrder
          .flatMap((messageId) => messageContent.get(messageId) ?? [])
          .filter(guards.ContentBlock.isText)
          .map((content) => content.text)
          .join("");
      }

      const { update } = message;
      if (guards.SessionUpdate.isAgentMessage(update)) {
        ensureMessage(update.messageId);
        if (update.content !== undefined) {
          messageContent.set(update.messageId, update.content ?? []);
        }
      } else if (guards.SessionUpdate.isAgentMessageChunk(update)) {
        ensureMessage(update.messageId).push(update.content);
      }
    }
  }

  /** @internal */
  [routeActiveSessionUpdate](message: ActiveSessionMessage): void {
    const { update } = message;
    if (guards.SessionUpdate.isConfigOptionUpdate(update)) {
      this.currentConfigOptions = update.configOptions;
    } else if (guards.SessionUpdate.isStateUpdate(update)) {
      this.latestBackground =
        !guards.StateUpdate.isCustom(update) && Array.isArray(update.background)
          ? update.background
          : undefined;
    } else if (guards.SessionUpdate.isToolCallUpdate(update)) {
      applyCancelCapability(
        this.cancellableToolCalls,
        update.toolCallId,
        update.capabilities,
      );
    } else if (guards.SessionUpdate.isTerminalUpdate(update)) {
      applyCancelCapability(
        this.cancellableTerminals,
        update.terminalId,
        update.capabilities,
      );
    }
    this.updates.enqueue(message);
  }

  /**
   * Stops routing updates to this active-session helper.
   *
   * This does not close the ACP session on the agent. Use `ClientContext`
   * session lifecycle methods when the protocol session itself should be closed
   * or deleted.
   */
  dispose(): void {
    for (const registration of this.registrations.splice(0)) {
      registration.dispose();
    }
    this.updates.fail(new Error("Active session disposed"));
  }

  /**
   * Supports explicit resource management with `using`.
   */
  [Symbol.dispose](): void {
    this.dispose();
  }

  private promptBlocks(
    prompt: string | schema.ContentBlock | Array<schema.ContentBlock>,
  ): Array<schema.ContentBlock> {
    if (typeof prompt === "string") {
      return [{ type: "text", text: prompt }];
    }

    if (Array.isArray(prompt)) {
      return prompt;
    }

    return [prompt];
  }
}

/**
 * Options used when creating an ACP app.
 */
export type AppOptions = {
  /**
   * Human-readable name used in JSON-RPC handler descriptions and diagnostics.
   */
  name?: string;
};

/**
 * Common context passed to agent-side handlers.
 */
export type AgentHandlerContext<Params> = {
  /** The method being handled, including the actual name in fallback handlers. */
  method: string;
  /**
   * Parsed request or notification params.
   */
  params: Params;
  /**
   * AbortSignal for the current request, or the connection signal for
   * notifications.
   */
  signal: AbortSignal;
  /**
   * Typed client context for calling client-side ACP methods.
   */
  client: AgentContext;
};

/**
 * Context passed to agent-side request handlers.
 */
export type AgentRequestContext<Params> = AgentHandlerContext<Params> & {
  /**
   * JSON-RPC id of the request currently being handled.
   */
  requestId: JsonRpcId;
};

/**
 * Context passed to agent-side notification handlers.
 *
 * Notifications do not have JSON-RPC request ids.
 */
export type AgentNotificationContext<Params> = AgentHandlerContext<Params>;

/**
 * Common context passed to client-side handlers.
 */
export type ClientHandlerContext<Params> = {
  /** The method being handled, including the actual name in fallback handlers. */
  method: string;
  /**
   * Parsed request or notification params.
   */
  params: Params;
  /**
   * AbortSignal for the current request, or the connection signal for
   * notifications.
   */
  signal: AbortSignal;
  /**
   * Typed agent context for calling agent-side ACP methods.
   */
  agent: ClientContext;
};

/**
 * Context passed to client-side request handlers.
 */
export type ClientRequestContext<Params> = ClientHandlerContext<Params> & {
  /**
   * JSON-RPC id of the request currently being handled.
   */
  requestId: JsonRpcId;
};

/**
 * Context passed to client-side notification handlers.
 *
 * Notifications do not have JSON-RPC request ids.
 */
export type ClientNotificationContext<Params> = ClientHandlerContext<Params>;

/**
 * Request handler registered on an `AgentApp`.
 */
export type AgentRequestHandler<Params, Response> = (
  context: AgentRequestContext<Params>,
) => MaybePromise<Response>;

/**
 * Notification handler registered on an `AgentApp`.
 */
export type AgentNotificationHandler<Params> = (
  context: AgentNotificationContext<Params>,
) => MaybePromise<void>;

/**
 * Request handler registered on a `ClientApp`.
 */
export type ClientRequestHandler<Params, Response> = (
  context: ClientRequestContext<Params>,
) => MaybePromise<Response>;

/**
 * Notification handler registered on a `ClientApp`.
 */
export type ClientNotificationHandler<Params> = (
  context: ClientNotificationContext<Params>,
) => MaybePromise<void>;

/**
 * Handler called when an `AgentApp` opens a connection.
 */
export type AgentConnectHandler = (
  connection: AgentConnection,
) => MaybePromise<void>;

/**
 * Handler called when a `ClientApp` opens a connection.
 */
export type ClientConnectHandler = (
  connection: ClientConnection,
) => MaybePromise<void>;

type AcpRequestSpec<Params, HandlerResponse, Response = HandlerResponse> = {
  method: string;
  params?: ParamsParser<Params>;
  response?: ParamsParser<Response>;
  serializeResponse?: (response: HandlerResponse) => Response;
};

type AcpNotificationSpec<Params> = {
  method: string;
  params?: ParamsParser<Params>;
};

/**
 * A generated validator as the parser of received values.
 *
 * The validators type the tag of an unknown variant as a plain string, while
 * the protocol types brand it as an `UnknownVariant`, which only received
 * values have. Everything a validator parses is received, so its output has
 * the protocol type.
 */
function received<T>(validator: { parse(value: unknown): unknown }): {
  parse(value: unknown): T;
} {
  return validator as { parse(value: unknown): T };
}

function requestSpec<Params, HandlerResponse, Response = HandlerResponse>(
  method: string,
  params: ParamsParser<Params>,
  response: ParamsParser<Response>,
  serializeResponse?: (response: HandlerResponse) => Response,
): AcpRequestSpec<Params, HandlerResponse, Response> {
  return {
    method,
    // Match Rust's empty-payload handling without bypassing required fields.
    params: (value) => parseParams(params, value ?? {}),
    response,
    serializeResponse,
  };
}

function notificationSpec<Params>(
  method: string,
  params: ParamsParser<Params>,
): AcpNotificationSpec<Params> {
  return { method, params };
}

function specsByMethod<T extends Record<string, { method: string }>>(
  specs: T,
): Record<string, T[keyof T]> {
  const byMethod = Object.create(null) as Record<string, T[keyof T]>;
  for (const spec of Object.values(specs) as Array<T[keyof T]>) {
    byMethod[spec.method] = spec;
  }
  return byMethod;
}

const agentRequestSpecs = {
  initialize: requestSpec<schema.InitializeRequest, schema.InitializeResponse>(
    schema.AGENT_METHODS.initialize,
    parseV2InitializeRequest,
    mapV2InitializeResponse,
    serializeV2InitializeResponse,
  ),
  loginAuth: requestSpec<
    schema.LoginAuthRequest,
    schema.LoginAuthResponse | void,
    schema.LoginAuthResponse
  >(
    schema.AGENT_METHODS.auth_login,
    validate.zLoginAuthRequest,
    validate.zLoginAuthResponse,
    emptyObjectResponse,
  ),
  unstable_listProviders: requestSpec<
    schema.ListProvidersRequest,
    schema.ListProvidersResponse
  >(
    schema.AGENT_METHODS.providers_list,
    validate.zListProvidersRequest,
    validate.zListProvidersResponse,
  ),
  unstable_setProvider: requestSpec<
    schema.SetProviderRequest,
    schema.SetProviderResponse | void,
    schema.SetProviderResponse
  >(
    schema.AGENT_METHODS.providers_set,
    validate.zSetProviderRequest,
    validate.zSetProviderResponse,
    emptyObjectResponse,
  ),
  unstable_disableProvider: requestSpec<
    schema.DisableProviderRequest,
    schema.DisableProviderResponse | void,
    schema.DisableProviderResponse
  >(
    schema.AGENT_METHODS.providers_disable,
    validate.zDisableProviderRequest,
    validate.zDisableProviderResponse,
    emptyObjectResponse,
  ),
  newSession: requestSpec<schema.NewSessionRequest, schema.NewSessionResponse>(
    schema.AGENT_METHODS.session_new,
    received(validate.zNewSessionRequest),
    received(validate.zNewSessionResponse),
  ),
  setSessionConfigOption: requestSpec<
    schema.SetSessionConfigOptionRequest,
    schema.SetSessionConfigOptionResponse
  >(
    schema.AGENT_METHODS.session_set_config_option,
    received(validate.zSetSessionConfigOptionRequest),
    received(validate.zSetSessionConfigOptionResponse),
  ),
  prompt: requestSpec<schema.PromptRequest, schema.PromptResponse>(
    schema.AGENT_METHODS.session_prompt,
    received(validate.zPromptRequest),
    received(validate.zPromptResponse),
  ),
  listSessions: requestSpec<
    schema.ListSessionsRequest,
    schema.ListSessionsResponse
  >(
    schema.AGENT_METHODS.session_list,
    validate.zListSessionsRequest,
    validate.zListSessionsResponse,
  ),
  deleteSession: requestSpec<
    schema.DeleteSessionRequest,
    schema.DeleteSessionResponse | void,
    schema.DeleteSessionResponse
  >(
    schema.AGENT_METHODS.session_delete,
    validate.zDeleteSessionRequest,
    validate.zDeleteSessionResponse,
    emptyObjectResponse,
  ),
  unstable_forkSession: requestSpec<
    schema.ForkSessionRequest,
    schema.ForkSessionResponse
  >(
    schema.AGENT_METHODS.session_fork,
    received(validate.zForkSessionRequest),
    received(validate.zForkSessionResponse),
  ),
  unstable_rewindSession: requestSpec<
    schema.RewindSessionRequest,
    schema.RewindSessionResponse | void,
    schema.RewindSessionResponse
  >(
    schema.AGENT_METHODS.session_rewind,
    validate.zRewindSessionRequest,
    validate.zRewindSessionResponse,
    emptyObjectResponse,
  ),
  unstable_archiveSession: requestSpec<
    schema.ArchiveSessionRequest,
    schema.ArchiveSessionResponse | void,
    schema.ArchiveSessionResponse
  >(
    schema.AGENT_METHODS.session_archive,
    validate.zArchiveSessionRequest,
    validate.zArchiveSessionResponse,
    emptyObjectResponse,
  ),
  unstable_unarchiveSession: requestSpec<
    schema.UnarchiveSessionRequest,
    schema.UnarchiveSessionResponse | void,
    schema.UnarchiveSessionResponse
  >(
    schema.AGENT_METHODS.session_unarchive,
    validate.zUnarchiveSessionRequest,
    validate.zUnarchiveSessionResponse,
    emptyObjectResponse,
  ),
  unstable_sessionStatus: requestSpec<
    schema.SessionStatusRequest,
    schema.SessionStatusResponse
  >(
    schema.AGENT_METHODS.session_status,
    validate.zSessionStatusRequest,
    received(validate.zSessionStatusResponse),
  ),
  sessionOptions: requestSpec<
    schema.SessionOptionsRequest,
    schema.SessionOptionsResponse
  >(
    schema.AGENT_METHODS.session_options,
    validate.zSessionOptionsRequest,
    received(validate.zSessionOptionsResponse),
  ),
  setSessionTitle: requestSpec<
    schema.SetSessionTitleRequest,
    schema.SetSessionTitleResponse
  >(
    schema.AGENT_METHODS.session_set_title,
    validate.zSetSessionTitleRequest,
    validate.zSetSessionTitleResponse,
  ),
  resumeSession: requestSpec<
    schema.ResumeSessionRequest,
    schema.ResumeSessionResponse
  >(
    schema.AGENT_METHODS.session_resume,
    received(validate.zResumeSessionRequest),
    received(validate.zResumeSessionResponse),
  ),
  closeSession: requestSpec<
    schema.CloseSessionRequest,
    schema.CloseSessionResponse | void,
    schema.CloseSessionResponse
  >(
    schema.AGENT_METHODS.session_close,
    validate.zCloseSessionRequest,
    validate.zCloseSessionResponse,
    emptyObjectResponse,
  ),
  cancelToolCall: requestSpec<
    schema.CancelToolCallRequest,
    schema.CancelToolCallResponse | void,
    schema.CancelToolCallResponse
  >(
    schema.AGENT_METHODS.tool_call_cancel,
    validate.zCancelToolCallRequest,
    validate.zCancelToolCallResponse,
    emptyObjectResponse,
  ),
  cancelTerminal: requestSpec<
    schema.CancelTerminalRequest,
    schema.CancelTerminalResponse | void,
    schema.CancelTerminalResponse
  >(
    schema.AGENT_METHODS.terminal_cancel,
    validate.zCancelTerminalRequest,
    validate.zCancelTerminalResponse,
    emptyObjectResponse,
  ),
  logoutAuth: requestSpec<
    schema.LogoutAuthRequest,
    schema.LogoutAuthResponse | void,
    schema.LogoutAuthResponse
  >(
    schema.AGENT_METHODS.auth_logout,
    validate.zLogoutAuthRequest,
    validate.zLogoutAuthResponse,
    emptyObjectResponse,
  ),
  authStatus: requestSpec<schema.AuthStatusRequest, schema.AuthStatusResponse>(
    schema.AGENT_METHODS.auth_status,
    validate.zAuthStatusRequest,
    validate.zAuthStatusResponse,
  ),
  unstable_quotaStatus: requestSpec<
    schema.QuotaStatusRequest,
    schema.QuotaStatusResponse
  >(
    schema.AGENT_METHODS.quota_status,
    validate.zQuotaStatusRequest,
    validate.zQuotaStatusResponse,
  ),
};

const agentNotificationSpecs = {
  cancelSession: notificationSpec<schema.CancelSessionNotification>(
    schema.AGENT_METHODS.session_cancel,
    validate.zCancelSessionNotification,
  ),
  unstable_messageMcp: notificationSpec<schema.MessageMcpNotification>(
    schema.AGENT_METHODS.mcp_message,
    validate.zMessageMcpNotification,
  ),
};

const clientRequestSpecs = {
  requestPermission: requestSpec<
    schema.RequestPermissionRequest,
    schema.RequestPermissionResponse
  >(
    schema.CLIENT_METHODS.session_request_permission,
    received(validate.zRequestPermissionRequest),
    received(validate.zRequestPermissionResponse),
  ),
  unstable_messageMcp: requestSpec<
    schema.MessageMcpRequest,
    schema.MessageMcpResponse
  >(
    schema.CLIENT_METHODS.mcp_message,
    validate.zMessageMcpRequest,
    validate.zMessageMcpResponse,
  ),
  createElicitation: requestSpec<
    schema.CreateElicitationRequest,
    schema.CreateElicitationResponse
  >(
    schema.CLIENT_METHODS.elicitation_create,
    received(validate.zCreateElicitationRequest),
    received(validate.zCreateElicitationResponse),
  ),
};

/**
 * Parses `session/update` params once per notification. The session update
 * router parses every `session/update` before the app's handlers run, and a
 * typed `session/update` handler reuses that result.
 */
const sessionUpdateParser = sharedParamsParser(
  received<schema.UpdateSessionNotification>(
    validate.zUpdateSessionNotification,
  ),
);

const clientNotificationSpecs = {
  sessionUpdate: notificationSpec<schema.UpdateSessionNotification>(
    schema.CLIENT_METHODS.session_update,
    sessionUpdateParser,
  ),
  completeElicitation: notificationSpec<schema.CompleteElicitationNotification>(
    schema.CLIENT_METHODS.elicitation_complete,
    validate.zCompleteElicitationNotification,
  ),
  authStatusUpdate: notificationSpec<schema.AuthStatusUpdateNotification>(
    schema.CLIENT_METHODS.auth_status_update,
    validate.zAuthStatusUpdateNotification,
  ),
  unstable_quotaStatusUpdate:
    notificationSpec<schema.QuotaStatusUpdateNotification>(
      schema.CLIENT_METHODS.quota_status_update,
      validate.zQuotaStatusUpdateNotification,
    ),
};

const agentRequestSpecsByMethod = specsByMethod(agentRequestSpecs);
const agentNotificationSpecsByMethod = specsByMethod(agentNotificationSpecs);
const clientRequestSpecsByMethod = specsByMethod(clientRequestSpecs);
const clientNotificationSpecsByMethod = specsByMethod(clientNotificationSpecs);

/**
 * Agent request handlers keyed by ACP protocol method name.
 */
export type AgentRequestHandlersByMethod = {
  /**
   * Handles `initialize`.
   *
   * Runs again for each repeated `initialize`, which the Client may send after
   * a previous one completed and before any other request; the latest
   * successful exchange is authoritative. Other requests that arrive while
   * `initialize` is in flight are rejected with `-32600`. A repeat is
   * negotiated like the first `initialize`: one that requests a version
   * below v2 gets `-32022` without reaching this handler, and the previous
   * initialization stays in effect.
   *
   * When the Client requests a newer protocol version than v2, params that do
   * not parse under v2 are dropped instead of rejected, and a missing or
   * malformed `info` is replaced with `{ name: "unknown", version: "unknown" }`.
   */
  [schema.AGENT_METHODS.initialize]: AgentRequestHandler<
    schema.InitializeRequest,
    schema.InitializeResponse
  >;
  [schema.AGENT_METHODS.auth_login]: AgentRequestHandler<
    schema.LoginAuthRequest,
    schema.LoginAuthResponse | void
  >;
  [schema.AGENT_METHODS.providers_list]: AgentRequestHandler<
    schema.ListProvidersRequest,
    schema.ListProvidersResponse
  >;
  [schema.AGENT_METHODS.providers_set]: AgentRequestHandler<
    schema.SetProviderRequest,
    schema.SetProviderResponse | void
  >;
  [schema.AGENT_METHODS.providers_disable]: AgentRequestHandler<
    schema.DisableProviderRequest,
    schema.DisableProviderResponse | void
  >;
  /**
   * Handles `session/new`. Return the session's `configOptions` and
   * `availableCommands` in the response when it has any. The response
   * replaces the lists the Client holds, including lists from updates that
   * arrived before it, and an omitted list means none.
   *
   * If you advertise `capabilities.session.options`, accept initial
   * `configOptions` on every session setup method you support. Apply them
   * in order. A model choice, for example, can change the reasoning levels
   * available for the next option.
   *
   * Throw {@link RequestError.invalidParams} for duplicate `configId` values
   * or a value `type` you do not support, even if the option is unknown. For
   * supported types, skip unknown options, unavailable values and choices
   * whose type no longer matches the option. Return the resulting options in
   * the response. Avoid sending a separate `config_option_update` to the
   * requesting Client.
   *
   * If the new session is not idle, send its `state_update` after the
   * response. Clients may drop updates for a session they do not know yet.
   * The app sends the response once this handler's promise settles, so a
   * notification sent inside the handler goes out before it.
   *
   * Throw `-32602`, without creating the session, for a relative `cwd` or for
   * a `systemPrompt` whose value the Agent cannot apply. Do the same for an
   * MCP server with a relative stdio `command`, a repeated `name`, or an
   * unadvertised transport. {@link assertSupportedMcpServers} makes these
   * three server checks for you. If a server fails to start or connect,
   * continue without it and tell the user, for example with a `notice`.
   */
  [schema.AGENT_METHODS.session_new]: AgentRequestHandler<
    schema.NewSessionRequest,
    schema.NewSessionResponse
  >;
  /**
   * Handles `session/set_config_option`. Do not reject a change only because
   * foreground work is active. You decide whether the change applies to that
   * work or only to later work.
   *
   * Throw {@link RequestError.invalidParams} for an unknown `configId` or an
   * invalid value, and leave the configuration unchanged. Otherwise return
   * every option with the value that is in effect when you respond. Another
   * change can apply first, so this can differ from the requested value.
   */
  [schema.AGENT_METHODS.session_set_config_option]: AgentRequestHandler<
    schema.SetSessionConfigOptionRequest,
    schema.SetSessionConfigOptionResponse
  >;
  /**
   * Handles `session/prompt`. Respond with the `messageId` of the inserted
   * user message once it is inserted. Do not reject a prompt only because
   * foreground work is active: insert it or hold it, and insert held prompts
   * in the order received. On `session/cancel` and `session/close`, answer
   * every prompt that was received before it and is not inserted with
   * `-32800`. Do not reject a prompt only because a cancellation is in
   * progress either. Insert it, or hold it when inserting it would start its
   * work before the cancelled work reported `idle`. Honoring
   * `$/cancel_request` for a held prompt is optional. An inserted prompt is
   * answered with its `messageId` and cannot be withdrawn.
   *
   * Reject a prompt that contains a content block type other than `text`,
   * `resource_link`, and the types the Agent advertised with `-32602`,
   * without inserting it.
   *
   * An Agent that advertises `capabilities.session` supports
   * `idempotencyKey`. The app rejects a key that is not a string of 1 to 255
   * characters with `-32602` before this handler runs. Look the key up in the
   * session:
   *
   * - Nothing recorded: handle the prompt as usual and record the key with
   *   the user message when it is inserted.
   * - A message inserted with this key: insert nothing and respond with that
   *   message's `messageId`. Do not start a second round of work.
   * - A prompt with this key that is not inserted yet, such as a held prompt:
   *   do not hold a second one. Answer this request when the first one is
   *   answered, with the same outcome.
   *
   * An error response leaves the key unused. Never insert a second message
   * for a recorded key. When a request carries a recorded key with a
   * different prompt, answer it as a retry or reject it with `-32602`.
   * Comparing prompts is optional. If you honor `$/cancel_request` for a
   * pending request with the key, withdraw the prompt when it is not
   * inserted yet and answer every pending request for the key with `-32800`.
   *
   * How long a key lasts depends on its message. For a message that is
   * retained, recognize the key for as long as the message is, across
   * connections and Agent restarts. For a message that is not retained, such
   * as a locally handled command, recognize the key while the session stays
   * active on a connection. After that the key may be forgotten, and a prompt
   * with a forgotten key is a new submission. Store the key in the same step
   * as the message, for example by deriving the `messageId` from the key
   * with a one-way function such as UUIDv5. Do not echo keys in session
   * updates, `session/list` results, or replayed history.
   */
  [schema.AGENT_METHODS.session_prompt]: AgentRequestHandler<
    schema.PromptRequest,
    schema.PromptResponse
  >;
  /**
   * Handles `session/list`. Do not return child sessions. The Agent
   * announces them on their parent session with `subagent_update`. Throw
   * `-32602` for an invalid `cursor` or a relative `cwd`.
   */
  [schema.AGENT_METHODS.session_list]: AgentRequestHandler<
    schema.ListSessionsRequest,
    schema.ListSessionsResponse
  >;
  /**
   * Handles `session/delete`. Cancel the session's ongoing work and free its
   * resources before deleting it, as `session/close` would when the session
   * is active on a connection. Deleting a session that does not exist
   * succeeds. A child session cannot be deleted on its own: reject its
   * `sessionId` with `-32602`.
   */
  [schema.AGENT_METHODS.session_delete]: AgentRequestHandler<
    schema.DeleteSessionRequest,
    schema.DeleteSessionResponse | void
  >;
  /**
   * Forks a session (`session/fork`). Apply initial `configOptions` to the
   * copy as for `session/new` and return the resulting options. Leave the
   * source session and its cursors unchanged. The source session does not
   * have to be active on the connection. Throw `-32002` if it does not exist.
   *
   * With a `cursorId`, copy all of the source session's history before the
   * cursor and nothing after it. Use the position the cursor had when you
   * announced it, even if the source session has newer messages. Throw
   * `-32602` for a `cursorId` the Agent did not announce on the source
   * session, no longer accepts, or whose `capabilities` do not include `fork`.
   * Do not fork at another position in that case.
   *
   * Without a `cursorId`, you choose the position. Fork at the latest
   * position you can, and do not reject the request only because it has no
   * `cursorId`. You can reject it while foreground work is running on the
   * source session. If you accept it then, the new session can contain all,
   * part, or none of that work.
   *
   * Announce a cursor for the end of the session, so that the Client can fork
   * there. Give it `capabilities.fork` and anchor it `after` the session's
   * last entity. Announce it each time foreground work ends, before the
   * `state_update` that reports `idle`, and at the end of a replay.
   *
   * The new session does not inherit the source session's cursors, or the
   * `idempotencyKey`s of its prompts: the same key in the new session names
   * an unrelated submission. The new session starts with no background
   * work. The response carries none of the copied history. A Client that
   * shows that history calls `session/resume` with `replayFrom` for the new
   * session.
   */
  [schema.AGENT_METHODS.session_fork]: AgentRequestHandler<
    schema.ForkSessionRequest,
    schema.ForkSessionResponse
  >;
  /**
   * Permanently removes history after a cursor (`session/rewind`).
   *
   * Only offer `capabilities.rewind` on cursors to Clients that advertised
   * `capabilities.session.rewind`. Throw {@link RequestError.sessionNotFound}
   * for an unknown or inactive session. Throw {@link RequestError.invalidParams}
   * if the cursor is unknown, expired, belongs to another session or lacks
   * `capabilities.rewind`.
   *
   * Cancel foreground work as for `session/cancel`. Stop background work
   * started by items you remove. Report the end of all work you stop,
   * including `idle` with `stopReason: "cancelled"` for cancelled foreground
   * work. Even a failed request can stop work.
   *
   * Send `session_rewound` after these updates and before the success
   * response on every active connection whose Client opted in. It invalidates
   * the named cursor and every cursor anchored to a removed item. Send no
   * further updates for those items. Replays and forks include only the
   * remaining history. The session keeps its ID, files, title, configuration,
   * plan and usage.
   *
   * If you initiate a rewind, send the same update with a cursor you already
   * announced. Only Client requests require `capabilities.rewind` on the cursor.
   * See [Session rewind](https://agentclientprotocol.com/protocol/v2/draft/session-rewind).
   */
  [schema.AGENT_METHODS.session_rewind]: AgentRequestHandler<
    schema.RewindSessionRequest,
    schema.RewindSessionResponse | void
  >;
  /**
   * Handles `session/archive`. Archiving an active or loaded session first
   * cancels its work and frees its resources as `session/close` would.
   * Archiving an archived session succeeds. An unknown session gets `-32002`.
   */
  [schema.AGENT_METHODS.session_archive]: AgentRequestHandler<
    schema.ArchiveSessionRequest,
    schema.ArchiveSessionResponse | void
  >;
  /**
   * Handles `session/unarchive`. It does not resume the session. Unarchiving
   * a session that is not archived succeeds. An unknown session gets
   * `-32002`.
   */
  [schema.AGENT_METHODS.session_unarchive]: AgentRequestHandler<
    schema.UnarchiveSessionRequest,
    schema.UnarchiveSessionResponse | void
  >;
  /**
   * Handles `session/status`. It must not resume, create, close, or change
   * the session. An unknown session gets `-32002`. Include the current
   * `state` snapshot when the session is `open`.
   */
  [schema.AGENT_METHODS.session_status]: AgentRequestHandler<
    schema.SessionStatusRequest,
    schema.SessionStatusResponse
  >;
  /**
   * Previews a session's options and commands (`session/options`).
   *
   * Advertise `capabilities.session.options` to support both previews and
   * initial values. Without a `sessionId`, return the defaults for the
   * requested workspace. With one, return the settings a resume would use,
   * even for an inactive session. Throw {@link RequestError.sessionNotFound}
   * for an unknown ID.
   *
   * You can omit commands you only discover once the session starts.
   * The preview may start a process. Avoid connecting to MCP servers.
   * Leave sessions and `session/list` unchanged and send no `session/update`.
   */
  [schema.AGENT_METHODS.session_options]: AgentRequestHandler<
    schema.SessionOptionsRequest,
    schema.SessionOptionsResponse
  >;
  /**
   * Handles `session/set_title`.
   *
   * The session does not have to be active on the connection, so Clients can
   * rename sessions they found through `session/list`. Throw `-32002` for a
   * session that does not exist.
   *
   * Store the title, then respond with the title you stored. If you cannot
   * store it, throw an error. You can normalize the title first, for example
   * by trimming whitespace or truncating it. Throw `-32602`, with a message
   * that says why, for a title you do not accept. A title that is empty after
   * normalization always gets `-32602`.
   *
   * Send a `session_info_update` with the stored title on each connection
   * where the session is active. On the requesting connection, send it before
   * you respond.
   *
   * After a successful response, do not replace the title with one you
   * generate, and discard a title you were generating. A later
   * `session/set_title` replaces the title as usual. The request can arrive
   * while the session has foreground work, and it does not affect that work.
   */
  [schema.AGENT_METHODS.session_set_title]: AgentRequestHandler<
    schema.SetSessionTitleRequest,
    schema.SetSessionTitleResponse
  >;
  /**
   * Resumes a session (`session/resume`). Apply initial `configOptions` in
   * request order to the restored configuration before replay.
   * Report changes with `config_option_update` on other active connections.
   * The requesting Client gets the applied values in the response.
   *
   * Accept a session that is already active on the connection, and let its
   * foreground work continue.
   *
   * With a `replayFrom` cursor, replay the history as `session/update`
   * notifications, then send `replay_complete` exactly once, also when the
   * replay is empty. From the time the request arrives until then, send only
   * replayed history for the session and hold its other updates. Requests such
   * as `session/request_permission` should wait too. If a message is still
   * streaming, replay its content so far. Send the later chunks with the same
   * `messageId` after `replay_complete`. Do not replay past `usage_update`,
   * `session_info_update`, `config_option_update`, or
   * `available_commands_update` notifications, which describe earlier values.
   * With `/experimental/v2/unstable`, also skip `token_usage` and
   * `session_rewound`. Replay only the history that remains after a rewind.
   *
   * Omit `replay_complete` when `replayFrom` is absent or `null`, or when
   * the replay cannot finish. Throw `-32602` for an unsupported cursor
   * without replaying anything.
   *
   * A replay can include the history of child sessions. Each child that the
   * replay announces with `subagent_update` gets its own `replay_complete`
   * exactly once, on its own `sessionId`, after its announcement and its
   * last replayed update, also when it has no replayed history. The same
   * rules then apply to each session separately, and no session waits for
   * another. A `subagent_update` is an update of the parent session, so the
   * parent's `replay_complete` separates a replayed one from a current one.
   *
   * To replay an entity from its beginning as chunks, first send that
   * entity's update with the same ID and the chunked field emptied:
   * `content: []` on `user_message`, `agent_message`, `agent_thought`,
   * `session_message`, and `tool_call_update`, `output: { data: "" }` on
   * `terminal_update`, and `summary: []` on `compaction_update`. An update
   * that carries the whole content needs no such update first.
   *
   * For every successful resume, send the current `state_update` before
   * responding, after `replay_complete` when a replay was requested. Before
   * it, send a current `terminal_update`, `tool_call_update`, or
   * `subagent_update` for each item in its `background` list that the replay
   * did not deliver at its current state. A replayed `subagent_update` never
   * delivers a child's current `capabilities` or `state`, so send one for
   * each listed child after the parent's `replay_complete`. A resume without
   * `replayFrom` synchronizes the session's state, not its conversation:
   * messages and foreground tool calls in progress continue with their next
   * live update.
   *
   * Return the session's `configOptions` and `availableCommands` in the
   * response when it has any. The response replaces the lists the Client
   * holds.
   *
   * Throw `-32602`, without resuming the session, for a relative `cwd` or for
   * a `systemPrompt` whose value the Agent cannot apply. Do the same for the
   * `sessionId` of a child session. The Client reaches a child through the
   * session it created or resumed.
   */
  [schema.AGENT_METHODS.session_resume]: AgentRequestHandler<
    schema.ResumeSessionRequest,
    schema.ResumeSessionResponse
  >;
  /**
   * Handles `session/close`. Before responding, cancel every pending
   * `session/request_permission` request and elicitation in the session and
   * in its child sessions with `$/cancel_request`, for example by aborting
   * the `cancellationSignal` passed to `AgentContext.request`. Pass
   * `stopWaitingOnCancel: true` with it so the pending request promise
   * rejects with `-32800` right away instead of waiting for the Client's
   * answer. Closing also stops the session's background work and its child
   * sessions, at any depth.
   *
   * After the response, send no notifications or requests for the session on
   * this connection. A `session/prompt` request that is still pending is
   * answered all the same: with `-32800` when closing kept its message from
   * being inserted, and with its `messageId` when the message was inserted.
   * A child session is closed with its root session: reject a child's
   * `sessionId` with `-32602`.
   */
  [schema.AGENT_METHODS.session_close]: AgentRequestHandler<
    schema.CloseSessionRequest,
    schema.CloseSessionResponse | void
  >;
  /**
   * Handles `tool_call/cancel`.
   *
   * Respond once the cancellation is accepted, then confirm it with a
   * `tool_call_update` to a final status. Throw `-32602` for a tool call
   * that is unknown, already final, or not cancellable. This includes a
   * request the Client sends again after the first one was accepted and the
   * tool call has since reached a final status. If the session is unknown
   * or inactive, throw `-32002` with `data.sessionId`. A child session that
   * the Agent announced with `subagent_update` is not unknown: `sessionId`
   * names the child for a tool call that the child reports. Without this
   * handler or a `"*"` request fallback the app answers with `-32601`.
   */
  [schema.AGENT_METHODS.tool_call_cancel]: AgentRequestHandler<
    schema.CancelToolCallRequest,
    schema.CancelToolCallResponse | void
  >;
  /**
   * Handles `terminal/cancel`.
   *
   * Respond once the cancellation is accepted, then confirm it with a
   * `terminal_update` that sets `exitStatus`. Cancelling does not release the
   * terminal. Throw `-32602` for a terminal that is unknown, has already
   * exited, or is not cancellable. This includes a request the Client sends
   * again after the first one was accepted and the process has since exited.
   * If the session is unknown or inactive, throw `-32002` with
   * `data.sessionId`. A child session that the Agent announced with
   * `subagent_update` is not unknown: `sessionId` names the child for a
   * terminal that the child reports. Without this handler or a `"*"` request
   * fallback the app answers with `-32601`.
   */
  [schema.AGENT_METHODS.terminal_cancel]: AgentRequestHandler<
    schema.CancelTerminalRequest,
    schema.CancelTerminalResponse | void
  >;
  /**
   * Handles `auth/logout`. Logging out is idempotent: respond with the same
   * empty result when there is no authenticated state to end, for example
   * because the Client already logged out.
   */
  [schema.AGENT_METHODS.auth_logout]: AgentRequestHandler<
    schema.LogoutAuthRequest,
    schema.LogoutAuthResponse | void
  >;
  /**
   * Handles `auth/status`, which a Client can send at any time after
   * `initialize`. Handling it must not change any Agent state, and it must not
   * fail with `-32000` (Authentication required). If a check would take long,
   * answer `state: "unknown"` and send `auth/status_update` when it completes.
   * Skip the notification if your last `auth/status` response or
   * `auth/status_update` on the connection already reported the same status.
   */
  [schema.AGENT_METHODS.auth_status]: AgentRequestHandler<
    schema.AuthStatusRequest,
    schema.AuthStatusResponse
  >;
  /**
   * Handles `quota/status`. Answer with every pool the Agent knows about, or
   * an empty `pools` list when it has no quota data. The snapshot must be at
   * least as recent as the last `quota/status_update` sent on the connection.
   * Skip that notification if your last `quota/status` response or
   * `quota/status_update` on the connection already reported the same snapshot.
   */
  [schema.AGENT_METHODS.quota_status]: AgentRequestHandler<
    schema.QuotaStatusRequest,
    schema.QuotaStatusResponse
  >;
};

/**
 * ACP request methods that can be handled by an `AgentApp`.
 */
export type AgentRequestMethod = keyof AgentRequestHandlersByMethod & string;

/**
 * Agent notification handlers keyed by ACP protocol method name.
 */
export type AgentNotificationHandlersByMethod = {
  /**
   * Handles `session/cancel`. Stop waiting on the pending
   * `session/request_permission` requests of the cancelled foreground work,
   * treat them as not approved, and cancel each with `$/cancel_request`, for
   * example by aborting the `cancellationSignal` passed to
   * `AgentContext.request`. Cancel the pending elicitations that the
   * cancelled work no longer needs the same way. The Agent decides which
   * requests belong to the cancelled work, and it must cancel each of them.
   * With `stopWaitingOnCancel: true`, aborting the signal does both: it sends
   * `$/cancel_request` and rejects the request promise with `-32800` without
   * waiting for the Client's answer. Work in the latest `background` list
   * keeps running.
   *
   * When the cancellation stops active foreground work, send that work's
   * final updates and then `idle` with `stopReason: "cancelled"`, before
   * starting new foreground work in the session. Do not wait for listed
   * background work or for answers to the cancelled requests. If the work
   * had already ended, its stop reason stands and no further idle update is
   * needed.
   *
   * `sessionId` can name a child session. Cancel the child's foreground
   * work only while the child advertises `capabilities.cancel`, and ignore
   * the notification otherwise. Cancelling a session, parent or child, also
   * cancels the descendant work that the cancelled work is waiting on, and
   * the pending requests of the descendants it stops are cancelled with
   * `$/cancel_request` too. A child that keeps running keeps its requests.
   * A child whose work is cancelled reports `idle` with
   * `stopReason: "cancelled"`, also when its parent cancelled it.
   */
  [schema.AGENT_METHODS
    .session_cancel]: AgentNotificationHandler<schema.CancelSessionNotification>;
  [schema.AGENT_METHODS
    .mcp_message]: AgentNotificationHandler<schema.MessageMcpNotification>;
};

/**
 * ACP notification methods that can be handled by an `AgentApp`.
 */
export type AgentNotificationMethod = keyof AgentNotificationHandlersByMethod &
  string;

/**
 * Client request handlers keyed by ACP protocol method name.
 */
export type ClientRequestHandlersByMethod = {
  /**
   * Handles `session/request_permission`.
   *
   * Return the `selected` outcome with the `optionId` the user chose, also
   * when they chose a `reject_once` or `reject_always` option. The Agent
   * matches the `optionId` against the options it offered and does not
   * perform the operation for a rejection. Return `cancelled` when no option
   * was selected. An error response is not approval either.
   *
   * The handler's `signal` aborts when the Agent cancels the request with
   * `$/cancel_request`, for example after `session/cancel` or before it
   * responds to `session/close`. The Agent has stopped waiting for the
   * user's choice, so dismiss the prompt and return the `cancelled` outcome.
   * Sending `session/cancel` does not require answering every pending
   * permission request: the Agent cancels the ones it stops waiting for.
   */
  [schema.CLIENT_METHODS.session_request_permission]: ClientRequestHandler<
    schema.RequestPermissionRequest,
    schema.RequestPermissionResponse
  >;
  [schema.CLIENT_METHODS.mcp_message]: ClientRequestHandler<
    schema.MessageMcpRequest,
    schema.MessageMcpResponse
  >;
  /**
   * Handles `elicitation/create`.
   *
   * The handler's `signal` aborts when the Agent cancels the request with
   * `$/cancel_request`, for example because the work that needed it was
   * cancelled or the session is closing. Dismiss the elicitation and return
   * the `cancel` action.
   *
   * `decline` and `cancel` report the user's choice. A Client that cannot
   * render a requested form throws `-32602` instead, for example for a
   * required property of a type it does not know.
   */
  [schema.CLIENT_METHODS.elicitation_create]: ClientRequestHandler<
    schema.CreateElicitationRequest,
    schema.CreateElicitationResponse
  >;
};

/**
 * ACP request methods that can be handled by a `ClientApp`.
 */
export type ClientRequestMethod = keyof ClientRequestHandlersByMethod & string;

/**
 * Client notification handlers keyed by ACP protocol method name.
 */
export type ClientNotificationHandlersByMethod = {
  /**
   * Handles `session/update`. Updates can arrive even while the session
   * is idle. Use {@link SessionUpdate} guards to identify each update.
   *
   * The `/experimental/v2/unstable` entrypoint also supports token counts
   * and rewind.
   *
   * - `token_usage` reports newly measured tokens. Use
   *   `usage_update.cumulativeUsage` for the running total, which already
   *   includes subagents. Neither report requires a Client capability.
   * - If you advertise `capabilities.session.rewind`, apply `session_rewound`
   *   when it arrives, even if the Agent initiated it. Remove history after
   *   the cursor, including the anchored item for a `before` position.
   *   Discard that cursor and every cursor anchored to a removed item.
   */
  [schema.CLIENT_METHODS
    .session_update]: ClientNotificationHandler<schema.UpdateSessionNotification>;
  [schema.CLIENT_METHODS
    .elicitation_complete]: ClientNotificationHandler<schema.CompleteElicitationNotification>;
  /**
   * Handles `auth/status_update`. Each notification is a complete snapshot
   * that replaces the status you hold for the whole connection. Treat a
   * `state` you do not recognize as `unknown`. `accounts` is for display
   * only: do not use it to decide whether to sign in, and do not log `name`,
   * `email`, or `organization`.
   */
  [schema.CLIENT_METHODS
    .auth_status_update]: ClientNotificationHandler<schema.AuthStatusUpdateNotification>;
  /**
   * Handles `quota/status_update`. Each notification is a complete snapshot
   * that replaces the one you hold for the whole connection. A pool or meter
   * missing from it no longer applies. Agents never replay it, so call
   * `quota/status` on a new connection.
   */
  [schema.CLIENT_METHODS
    .quota_status_update]: ClientNotificationHandler<schema.QuotaStatusUpdateNotification>;
};

/**
 * ACP notification methods that can be handled by a `ClientApp`.
 */
export type ClientNotificationMethod =
  keyof ClientNotificationHandlersByMethod & string;

/**
 * Agent request params keyed by ACP protocol method name.
 */
export type AgentRequestParamsByMethod = {
  [Method in AgentRequestMethod]: AgentRequestHandlersByMethod[Method] extends (
    context: infer Context,
  ) => MaybePromise<unknown>
    ? Context extends { params: infer Params }
      ? Params
      : never
    : never;
};

/**
 * Agent request responses keyed by ACP protocol method name.
 */
export type AgentRequestResponsesByMethod = {
  [Method in AgentRequestMethod]: AgentRequestHandlersByMethod[Method] extends (
    context: infer _Context,
  ) => MaybePromise<infer Response>
    ? Exclude<Response, void>
    : never;
};

/**
 * Agent notification params keyed by ACP protocol method name.
 */
export type AgentNotificationParamsByMethod = {
  [
    Method in AgentNotificationMethod
  ]: AgentNotificationHandlersByMethod[Method] extends (
    context: infer Context,
  ) => MaybePromise<void>
    ? Context extends { params: infer Params }
      ? Params
      : never
    : never;
};

/**
 * Client request params keyed by ACP protocol method name.
 */
export type ClientRequestParamsByMethod = {
  [
    Method in ClientRequestMethod
  ]: ClientRequestHandlersByMethod[Method] extends (
    context: infer Context,
  ) => MaybePromise<unknown>
    ? Context extends { params: infer Params }
      ? Params
      : never
    : never;
};

/**
 * Client request responses keyed by ACP protocol method name.
 */
export type ClientRequestResponsesByMethod = {
  [
    Method in ClientRequestMethod
  ]: ClientRequestHandlersByMethod[Method] extends (
    context: infer _Context,
  ) => MaybePromise<infer Response>
    ? Exclude<Response, void>
    : never;
};

/**
 * Client notification params keyed by ACP protocol method name.
 */
export type ClientNotificationParamsByMethod = {
  [
    Method in ClientNotificationMethod
  ]: ClientNotificationHandlersByMethod[Method] extends (
    context: infer Context,
  ) => MaybePromise<void>
    ? Context extends { params: infer Params }
      ? Params
      : never
    : never;
};

function agentRequestContext<Params>(
  params: Params,
  client: AgentContext,
  signal: AbortSignal,
  requestId: JsonRpcId,
  method: string,
): AgentRequestContext<Params> {
  return {
    method,
    params,
    requestId,
    signal,
    client,
  };
}

function agentNotificationContext<Params>(
  params: Params,
  client: AgentContext,
  signal: AbortSignal,
  method: string,
): AgentNotificationContext<Params> {
  return {
    method,
    params,
    signal,
    client,
  };
}

function clientRequestContext<Params>(
  params: Params,
  agent: ClientContext,
  signal: AbortSignal,
  requestId: JsonRpcId,
  method: string,
): ClientRequestContext<Params> {
  return {
    method,
    params,
    requestId,
    signal,
    agent,
  };
}

function clientNotificationContext<Params>(
  params: Params,
  agent: ClientContext,
  signal: AbortSignal,
  method: string,
): ClientNotificationContext<Params> {
  return {
    method,
    params,
    signal,
    agent,
  };
}

type ActiveSessionUpdateQueue = Pick<ActiveSessionQueue, "enqueue">;

class SessionUpdateRouter {
  private readonly activeSessions = new Map<
    string,
    Set<ActiveSessionUpdateQueue>
  >();

  handleMessage(message: IncomingMessage): HandleResult {
    if (
      message.kind !== "notification" ||
      message.method !== schema.CLIENT_METHODS.session_update
    ) {
      return Handled.no(message);
    }

    const notification = sessionUpdateParser.parseAndShare(message.params);
    const { update } = notification;
    const isIdle =
      guards.SessionUpdate.isStateUpdate(update) &&
      guards.StateUpdate.isIdle(update);
    const activeSessions = this.activeSessions.get(notification.sessionId);
    if (activeSessions && activeSessions.size > 0) {
      for (const session of activeSessions) {
        if (isIdle) {
          session.enqueue({
            kind: "stop",
            notification,
            update,
            stopReason: update.stopReason,
          });
        } else {
          session.enqueue({
            kind: "session_update",
            notification,
            update,
          });
        }
      }
    }

    return Handled.no(message);
  }

  attach(
    response: schema.NewSessionResponse,
    updates: ActiveSessionUpdateQueue,
  ): HandlerRegistration {
    const sessions =
      this.activeSessions.get(response.sessionId) ??
      new Set<ActiveSessionUpdateQueue>();
    sessions.add(updates);
    this.activeSessions.set(response.sessionId, sessions);

    return new HandlerRegistration(() => {
      sessions.delete(updates);
      if (sessions.size === 0) {
        this.activeSessions.delete(response.sessionId);
      }
    });
  }
}

const sessionUpdateRouters = new WeakMap<
  ConnectionContext,
  SessionUpdateRouter
>();

function sessionUpdateRouter(cx: ConnectionContext): SessionUpdateRouter {
  let router = sessionUpdateRouters.get(cx);
  if (!router) {
    router = new SessionUpdateRouter();
    sessionUpdateRouters.set(cx, router);
  }
  return router;
}

function runConnectHandlers<ConnectionHandle extends AcpConnection>(
  connection: ConnectionHandle,
  handlers: ReadonlyArray<(connection: ConnectionHandle) => MaybePromise<void>>,
): void {
  for (const handler of handlers) {
    let result: MaybePromise<void>;
    try {
      result = handler(connection);
    } catch (error) {
      connection.close(error);
      throw error;
    }

    void Promise.resolve(result).catch((error) => {
      connection.close(error);
    });
  }
}

const appBuilder = Symbol("appBuilder");
const runAgentConnectHandlers = Symbol("runAgentConnectHandlers");
const runClientConnectHandlers = Symbol("runClientConnectHandlers");

type AppConnectOptions = {
  readonly deferConnectHandlers?: boolean;
};

type AgentConnectionState = {
  rawConnection: Connection;
  connection: AgentConnection;
};

type ClientConnectionState = {
  rawConnection: Connection;
  connection: ClientConnection;
};

function bridgeConnectionClose(source: Connection, peer: Connection): void {
  void source.closed.then(async () => {
    if (initializationState(source.getContext()).status === "initialized") {
      await initializationState(peer.getContext()).initialized.catch(() => {});
    }
    peer.closeFromPeer(source.signal.reason);
  });
}

/**
 * Creates an agent-side app for the experimental draft ACP v2 API.
 *
 * Register request and notification handlers by ACP method name, then call
 * `connect(stream)` to serve an ACP client.
 *
 * @experimental
 */
export function agent(options?: AppOptions): AgentApp {
  return new AgentApp(options);
}

/**
 * Agent-side app builder for the experimental draft ACP v2 API.
 *
 * Methods on this class register typed request or notification handlers and
 * return `this`, so apps can be built with a fluent chain. Handler params are
 * parsed with the generated ACP schemas before your handler runs, and thrown
 * errors are converted to JSON-RPC errors by the connection layer.
 *
 * @experimental
 */
export class AgentApp {
  private readonly builder = Connection.builder();
  private readonly connectHandlers: AgentConnectHandler[] = [];
  private readonly fallbackKinds = new Set<"request" | "notification">();
  private hasInitializeHandler = false;

  constructor(options: AppOptions = {}) {
    this.builder.withHandler(agentInitializationGuard());
    if (options.name) {
      this.builder.name(options.name);
    }
  }

  /** @internal */
  [appBuilder](): ConnectionBuilder {
    this.assertInitializeHandler();
    return this.builder;
  }

  /** @internal */
  [runAgentConnectHandlers](connection: AgentConnection): void {
    runConnectHandlers(connection, this.connectHandlers);
  }

  /**
   * Connects this agent app to a transport stream.
   */
  connect(stream: Stream): AgentConnection;
  /** @internal */
  connect(stream: Stream, options: AppConnectOptions): AgentConnection;
  /**
   * Connects this agent app directly to a client app.
   *
   * This is useful for tests and in-process examples that do not need a
   * transport.
   */
  connect(client: ClientApp): AgentConnection;
  connect(
    target: Stream | ClientApp,
    options: AppConnectOptions = {},
  ): AgentConnection {
    return this.connectConnection(target, options).connection;
  }

  /**
   * Connects this agent app to a stream or client app for the lifetime of `op`.
   *
   * The callback receives an `AgentContext` for calling client-side methods.
   * When `op` resolves or rejects, the connection is closed.
   */
  connectWith<T>(
    target: Stream | ClientApp,
    op: (context: AgentContext) => MaybePromise<T>,
  ): Promise<T> {
    const { rawConnection, connection } = this.connectConnection(target);
    return rawConnection.runUntil(() => op(connection.client));
  }

  /**
   * Registers a handler that runs when this agent app opens a connection.
   *
   * Use this for connection-scoped work that needs to call client-side ACP
   * methods outside an inbound request handler, or to set up per-connection
   * state that the request handlers use. Requests and notifications sent
   * through `connection.client` wait until `initialize` has completed.
   *
   * Handlers are called synchronously in registration order and are not
   * awaited. A handler that throws or rejects closes the connection. When they
   * are called depends on who opens the connection:
   *
   * - `connect(...)` and `connectWith(...)` call them before the connection
   *   handles its first inbound message, and so does
   *   {@link AgentProtocolRouter.connect} when it routes to this app. Only the
   *   work a handler does before its first `await` is guaranteed to come first.
   * - The experimental `AcpServer` calls them after the client has completed
   *   `initialize`. Request handlers, including `initialize`, can run before
   *   them.
   */
  onConnect(handler: AgentConnectHandler): this {
    this.connectHandlers.push(handler);
    return this;
  }

  /**
   * Registers a request handler by ACP method name.
   *
   * Built-in method literals infer their params and response types from
   * `method`. Pass a parser as the second argument to register custom extension
   * methods.
   * Use `"*"` without a parser for a raw fallback after normal dispatch.
   */
  onRequest(method: "*", handler: AgentRequestHandler<unknown, unknown>): this;
  onRequest<Method extends AgentRequestMethod>(
    method: Method,
    handler: AgentRequestHandlersByMethod[Method],
  ): this;
  onRequest<Params, Response>(
    method: ExtensionMethod,
    params: ParamsParser<Params>,
    handler: AgentRequestHandler<Params, Response>,
  ): this;
  onRequest<Params, Response, const Method extends string = never>(
    method: UnrecognizedMethod<Method>,
    params: ParamsParser<Params>,
    handler: AgentRequestHandler<Params, Response>,
  ): this;
  onRequest<Params, Response>(
    method: string,
    handlerOrParams:
      | AgentRequestHandlersByMethod[AgentRequestMethod]
      | AgentRequestHandler<unknown, unknown>
      | ParamsParser<Params>,
    handler?: AgentRequestHandler<Params, Response>,
  ): this {
    if (method === "*") {
      if (handler)
        throw new Error(
          "Wildcard handlers receive raw params; omit the parser.",
        );
      if (this.fallbackKinds.has("request"))
        throw new Error("A request fallback is already registered.");
      this.fallbackKinds.add("request");
      return this.request(
        { method },
        handlerOrParams as AgentRequestHandler<unknown, unknown>,
      );
    }
    if (handler) {
      assertUnrecognizedV2Method(method, "request");
      return this.request(
        { method, params: handlerOrParams as ParamsParser<Params> },
        handler,
      );
    }

    const spec = agentRequestSpecsByMethod[method];
    if (!spec) {
      throw new Error(
        `Unknown ACP request method '${method}'. Pass a params parser for custom methods.`,
      );
    }

    if (method === schema.AGENT_METHODS.initialize) {
      this.hasInitializeHandler = true;
    }
    return this.request(
      spec as AcpRequestSpec<unknown, unknown, unknown>,
      handlerOrParams as AgentRequestHandler<unknown, unknown>,
    );
  }

  /**
   * Registers a notification handler by ACP method name.
   *
   * Built-in method literals infer their params type from `method`. Pass a
   * parser as the second argument to register custom extension notifications.
   * Use `"*"` without a parser for a raw fallback after normal dispatch.
   *
   * The connection dispatches one message per event-loop task, in the order
   * received, so handlers start in that order across all methods. It does not
   * wait for an async handler to settle before dispatching the next message,
   * so async handlers can run concurrently. Serialize work yourself when its
   * effects must be applied in order.
   */
  onNotification(method: "*", handler: AgentNotificationHandler<unknown>): this;
  onNotification<Method extends AgentNotificationMethod>(
    method: Method,
    handler: AgentNotificationHandlersByMethod[Method],
  ): this;
  onNotification<Params>(
    method: ExtensionMethod,
    params: ParamsParser<Params>,
    handler: AgentNotificationHandler<Params>,
  ): this;
  onNotification<Params, const Method extends string = never>(
    method: UnrecognizedMethod<Method>,
    params: ParamsParser<Params>,
    handler: AgentNotificationHandler<Params>,
  ): this;
  onNotification<Params>(
    method: string,
    handlerOrParams:
      | AgentNotificationHandlersByMethod[AgentNotificationMethod]
      | AgentNotificationHandler<unknown>
      | ParamsParser<Params>,
    handler?: AgentNotificationHandler<Params>,
  ): this {
    if (method === "*") {
      if (handler)
        throw new Error(
          "Wildcard handlers receive raw params; omit the parser.",
        );
      if (this.fallbackKinds.has("notification"))
        throw new Error("A notification fallback is already registered.");
      this.fallbackKinds.add("notification");
      return this.notification(
        { method },
        handlerOrParams as AgentNotificationHandler<unknown>,
      );
    }
    if (handler) {
      assertUnrecognizedV2Method(method, "notification");
      return this.notification(
        { method, params: handlerOrParams as ParamsParser<Params> },
        handler,
      );
    }

    const spec = agentNotificationSpecsByMethod[method];
    if (!spec) {
      throw new Error(
        `Unknown ACP notification method '${method}'. Pass a params parser for custom methods.`,
      );
    }

    return this.notification(
      spec as AcpNotificationSpec<unknown>,
      handlerOrParams as AgentNotificationHandler<unknown>,
    );
  }

  private request<Params, Response, WireResponse = Response>(
    spec: AcpRequestSpec<Params, Response, WireResponse>,
    handler: AgentRequestHandler<Params, Response>,
  ): this {
    registerAppRequest(
      this.builder,
      spec,
      (params, cx, signal, requestId, method) =>
        agentRequestContext(
          params,
          AgentContext.create(cx, requestId),
          signal,
          requestId,
          method,
        ),
      handler,
      spec.serializeResponse,
      spec.method === schema.AGENT_METHODS.initialize
        ? {
            beforeResponse: (_params, response, cx) => {
              initializationState(cx).complete(
                mapV2InitializeResponse(response),
              );
            },
            onError: (cx) => initializationState(cx).failAttempt(),
          }
        : undefined,
    );
    return this;
  }

  private notification<Params>(
    spec: AcpNotificationSpec<Params>,
    handler: AgentNotificationHandler<Params>,
  ): this {
    registerAppNotification(
      this.builder,
      spec,
      (params, cx, signal, method) =>
        agentNotificationContext(
          params,
          AgentContext.create(cx),
          signal,
          method,
        ),
      handler,
    );
    return this;
  }

  private connectConnection(
    target: Stream | ClientApp,
    options: AppConnectOptions = {},
  ): AgentConnectionState {
    this.assertInitializeHandler();
    if (isStream(target)) {
      const state = this.openStreamConnection(target);
      if (!options.deferConnectHandlers) {
        this[runAgentConnectHandlers](state.connection);
      }
      return state;
    }

    const [thisStream, peerStream] = memoryStreamPair();
    const peerRawConnection = target[appBuilder]().connect(peerStream);
    const peerConnection = clientConnection(peerRawConnection);
    const state = this.openStreamConnection(thisStream);
    bridgeConnectionClose(state.rawConnection, peerRawConnection);
    bridgeConnectionClose(peerRawConnection, state.rawConnection);
    try {
      target[runClientConnectHandlers](peerConnection);
      this[runAgentConnectHandlers](state.connection);
    } catch (error) {
      peerConnection.close(error);
      state.connection.close(error);
      throw error;
    }
    return state;
  }

  private openStreamConnection(stream: Stream): AgentConnectionState {
    const rawConnection = this.builder.connect(stream);
    return {
      rawConnection,
      connection: agentConnection(rawConnection, this.connectHandlers),
    };
  }

  private assertInitializeHandler(): void {
    if (!this.hasInitializeHandler) {
      throw new Error(
        "AgentApp requires an initialize request handler before connecting",
      );
    }
  }
}

/**
 * Creates a client-side app for the experimental draft ACP v2 API.
 *
 * Register request and notification handlers by ACP method name, then use
 * `connectWith(...)` to run the workflow that calls agent-side methods.
 *
 * @experimental
 */
export function client(options?: AppOptions): ClientApp {
  return new ClientApp(options);
}

/**
 * Client-side app builder for the experimental draft ACP v2 API.
 *
 * Methods on this class register typed client handlers and return `this`, so
 * apps can be built with a fluent chain. `connectWith(...)` is the usual entry
 * point for clients because it provides a `ClientContext` for calling
 * agent-side requests and session helpers.
 *
 * @experimental
 */
export class ClientApp {
  private readonly builder = Connection.builder();
  private readonly connectHandlers: ClientConnectHandler[] = [];
  private readonly fallbackKinds = new Set<"request" | "notification">();

  constructor(options: AppOptions = {}) {
    if (options.name) {
      this.builder.name(options.name);
    }
    this.builder.withHandler(clientInitializationGuard());
    this.builder.withHandler({
      handleMessage: (message, cx) =>
        sessionUpdateRouter(cx).handleMessage(message),
      describe: () => "client-session-update-router",
    });
  }

  /** @internal */
  [appBuilder](): ConnectionBuilder {
    return this.builder;
  }

  /** @internal */
  [runClientConnectHandlers](connection: ClientConnection): void {
    runConnectHandlers(connection, this.connectHandlers);
  }

  /**
   * Connects this client app to a transport stream.
   */
  connect(stream: Stream): ClientConnection;
  /**
   * Connects this client app directly to an agent app.
   *
   * This is useful for tests and in-process examples that do not need a
   * transport.
   */
  connect(agent: AgentApp): ClientConnection;
  connect(target: Stream | AgentApp): ClientConnection {
    return this.connectConnection(target).connection;
  }

  /**
   * Connects this client app to a stream or agent app for the lifetime of `op`.
   *
   * The callback receives a `ClientContext` for calling agent-side methods.
   * When `op` resolves or rejects, the connection is closed.
   */
  connectWith<T>(
    target: Stream | AgentApp,
    op: (context: ClientContext) => MaybePromise<T>,
  ): Promise<T> {
    const { rawConnection, connection } = this.connectConnection(target);
    return rawConnection.runUntil(() => op(connection.agent));
  }

  /**
   * Registers a handler that runs when this client app opens a connection.
   *
   * Use this for connection-scoped work that needs to call agent-side ACP
   * methods outside an inbound request handler.
   */
  onConnect(handler: ClientConnectHandler): this {
    this.connectHandlers.push(handler);
    return this;
  }

  /**
   * Registers a client request handler by ACP method name.
   *
   * Built-in method literals infer their params and response types from
   * `method`. Pass a parser as the second argument to register custom extension
   * methods.
   * Use `"*"` without a parser for a raw fallback after normal dispatch.
   */
  onRequest(method: "*", handler: ClientRequestHandler<unknown, unknown>): this;
  onRequest<Method extends ClientRequestMethod>(
    method: Method,
    handler: ClientRequestHandlersByMethod[Method],
  ): this;
  onRequest<Params, Response>(
    method: ExtensionMethod,
    params: ParamsParser<Params>,
    handler: ClientRequestHandler<Params, Response>,
  ): this;
  onRequest<Params, Response, const Method extends string = never>(
    method: UnrecognizedMethod<Method>,
    params: ParamsParser<Params>,
    handler: ClientRequestHandler<Params, Response>,
  ): this;
  onRequest<Params, Response>(
    method: string,
    handlerOrParams:
      | ClientRequestHandlersByMethod[ClientRequestMethod]
      | ClientRequestHandler<unknown, unknown>
      | ParamsParser<Params>,
    handler?: ClientRequestHandler<Params, Response>,
  ): this {
    if (method === "*") {
      if (handler)
        throw new Error(
          "Wildcard handlers receive raw params; omit the parser.",
        );
      if (this.fallbackKinds.has("request"))
        throw new Error("A request fallback is already registered.");
      this.fallbackKinds.add("request");
      return this.request(
        { method },
        handlerOrParams as ClientRequestHandler<unknown, unknown>,
      );
    }
    if (handler) {
      assertUnrecognizedV2Method(method, "request");
      return this.request(
        { method, params: handlerOrParams as ParamsParser<Params> },
        handler,
      );
    }

    const spec = clientRequestSpecsByMethod[method];
    if (!spec) {
      throw new Error(
        `Unknown ACP request method '${method}'. Pass a params parser for custom methods.`,
      );
    }

    return this.request(
      spec as AcpRequestSpec<unknown, unknown, unknown>,
      handlerOrParams as ClientRequestHandler<unknown, unknown>,
    );
  }

  /**
   * Registers a client notification handler by ACP method name.
   *
   * Built-in method literals infer their params type from `method`. Pass a
   * parser as the second argument to register custom extension notifications.
   * Use `"*"` without a parser for a raw fallback after normal dispatch.
   *
   * The connection dispatches one message per event-loop task, in the order
   * received, so handlers start in that order across all methods. It does not
   * wait for an async handler to settle before dispatching the next message,
   * so async handlers can run concurrently. ACP requires a session's
   * `session/update` notifications to be applied in the order they are
   * received, so a `session/update` handler that awaits before applying an
   * update must serialize that work itself, for example by chaining it onto a
   * per-session promise. {@link ActiveSession} already queues updates in
   * arrival order.
   */
  onNotification(
    method: "*",
    handler: ClientNotificationHandler<unknown>,
  ): this;
  onNotification<Method extends ClientNotificationMethod>(
    method: Method,
    handler: ClientNotificationHandlersByMethod[Method],
  ): this;
  onNotification<Params>(
    method: ExtensionMethod,
    params: ParamsParser<Params>,
    handler: ClientNotificationHandler<Params>,
  ): this;
  onNotification<Params, const Method extends string = never>(
    method: UnrecognizedMethod<Method>,
    params: ParamsParser<Params>,
    handler: ClientNotificationHandler<Params>,
  ): this;
  onNotification<Params>(
    method: string,
    handlerOrParams:
      | ClientNotificationHandlersByMethod[ClientNotificationMethod]
      | ClientNotificationHandler<unknown>
      | ParamsParser<Params>,
    handler?: ClientNotificationHandler<Params>,
  ): this {
    if (method === "*") {
      if (handler)
        throw new Error(
          "Wildcard handlers receive raw params; omit the parser.",
        );
      if (this.fallbackKinds.has("notification"))
        throw new Error("A notification fallback is already registered.");
      this.fallbackKinds.add("notification");
      return this.notification(
        { method },
        handlerOrParams as ClientNotificationHandler<unknown>,
      );
    }
    if (handler) {
      assertUnrecognizedV2Method(method, "notification");
      return this.notification(
        { method, params: handlerOrParams as ParamsParser<Params> },
        handler,
      );
    }

    const spec = clientNotificationSpecsByMethod[method];
    if (!spec) {
      throw new Error(
        `Unknown ACP notification method '${method}'. Pass a params parser for custom methods.`,
      );
    }

    return this.notification(
      spec as AcpNotificationSpec<unknown>,
      handlerOrParams as ClientNotificationHandler<unknown>,
    );
  }

  private request<Params, Response, WireResponse = Response>(
    spec: AcpRequestSpec<Params, Response, WireResponse>,
    handler: ClientRequestHandler<Params, Response>,
  ): this {
    registerAppRequest(
      this.builder,
      spec,
      (params, cx, signal, requestId, method) =>
        clientRequestContext(
          params,
          ClientContext.create(cx, requestId),
          signal,
          requestId,
          method,
        ),
      handler,
      spec.serializeResponse,
    );
    return this;
  }

  private notification<Params>(
    spec: AcpNotificationSpec<Params>,
    handler: ClientNotificationHandler<Params>,
  ): this {
    registerAppNotification(
      this.builder,
      spec,
      (params, cx, signal, method) =>
        clientNotificationContext(
          params,
          ClientContext.create(cx),
          signal,
          method,
        ),
      handler,
    );
    return this;
  }

  private connectConnection(target: Stream | AgentApp): ClientConnectionState {
    if (isStream(target)) {
      const state = this.openStreamConnection(target);
      this[runClientConnectHandlers](state.connection);
      return state;
    }

    const [thisStream, peerStream] = memoryStreamPair();
    const peerRawConnection = target[appBuilder]().connect(peerStream);
    const peerConnection = agentConnection(peerRawConnection);
    const state = this.openStreamConnection(thisStream);
    bridgeConnectionClose(state.rawConnection, peerRawConnection);
    bridgeConnectionClose(peerRawConnection, state.rawConnection);
    try {
      target[runAgentConnectHandlers](peerConnection);
      this[runClientConnectHandlers](state.connection);
    } catch (error) {
      peerConnection.close(error);
      state.connection.close(error);
      throw error;
    }
    return state;
  }

  private openStreamConnection(stream: Stream): ClientConnectionState {
    const rawConnection = this.builder.connect(stream);
    return {
      rawConnection,
      connection: clientConnection(rawConnection, this.connectHandlers),
    };
  }
}
