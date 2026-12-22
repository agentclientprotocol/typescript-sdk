import { connectionOf } from "../core/connection-access.js";
import type { HasConnectionContext } from "../core/connection-access.js";
import { RequestError } from "../core/jsonrpc.js";
import type { ConnectionContext, MaybePromise } from "../core/jsonrpc.js";

/**
 * ACP method that carries MCP requests and request-scoped notifications.
 */
export const MCP_MESSAGE_METHOD = "mcp/message";

/**
 * The only MCP revision this binding supports.
 */
export const MCP_PROTOCOL_VERSION = "2026-07-28";

/**
 * Inner MCP `_meta` key carrying the request's MCP protocol version.
 */
export const MCP_META_PROTOCOL_VERSION =
  "io.modelcontextprotocol/protocolVersion";

/**
 * Inner MCP `_meta` key carrying the caller's MCP client capabilities.
 */
export const MCP_META_CLIENT_CAPABILITIES =
  "io.modelcontextprotocol/clientCapabilities";

/**
 * Inner MCP `_meta` key carrying the caller's MCP client info.
 */
export const MCP_META_CLIENT_INFO = "io.modelcontextprotocol/clientInfo";

/**
 * The error codes that an `mcp/message` request can fail with.
 *
 * These are ACP error codes. The MCP-over-ACP binding has none of its own, so
 * each code keeps its usual ACP meaning. The comments below say what the code
 * means for `mcp/message`.
 *
 * These are never inner MCP error codes. An inner MCP error travels inside a
 * successful ACP response's `error` carrier instead.
 */
export const McpBindingErrorCode = {
  /**
   * Malformed envelope, a duplicate active `(serverId, requestId)`, or a
   * `sessionId` the provider rejects or needs and did not get.
   */
  invalidParams: -32602,
  /** The ACP operation was cancelled. */
  requestCancelled: -32800,
  /**
   * The receiver has reached a capacity limit, such as its number of active
   * requests. A later attempt can succeed.
   */
  overloaded: -32004,
  /** No registration is available for the requested server ID. */
  resourceNotFound: -32002,
  /** The backend or transport failed without a valid MCP outcome. */
  internalError: -32603,
} as const;

/**
 * An inner MCP error object.
 *
 * Its code is an MCP code and must never be interpreted as an ACP error code.
 */
export type McpErrorObject = {
  code: number;
  message: string;
  data?: unknown;
  [key: string]: unknown;
};

/**
 * The single inner MCP outcome carried by a successful `mcp/message` response.
 *
 * Exactly one of `result` or `error` is present. `result` may be any JSON
 * value, including `null`.
 */
export type McpOutcome =
  | { result: unknown; _meta?: Record<string, unknown> | null }
  | { error: McpErrorObject; _meta?: Record<string, unknown> | null };

/**
 * A request-scoped MCP notification received for an in-flight request.
 */
export type McpNotification = {
  /** Inner MCP notification method, such as `notifications/progress`. */
  method: string;
  /** Inner MCP notification params, if any. */
  params?: Record<string, unknown> | null;
  /** Optional outer ACP metadata from the envelope. */
  _meta?: Record<string, unknown> | null;
};

/**
 * MCP client identity sent in each request's inner `_meta`.
 */
export type McpClientInfo = {
  name: string;
  version: string;
  [key: string]: unknown;
};

/**
 * Defaults used by an MCP-over-ACP caller.
 */
export type McpCallerOptions = {
  /**
   * MCP client capabilities included in every request whose params do not
   * already supply them. Defaults to `{}`.
   */
  clientCapabilities?: Record<string, unknown>;
  /**
   * MCP client info included in every request whose params do not already
   * supply it.
   */
  clientInfo?: McpClientInfo;
};

/**
 * Options for a single MCP-over-ACP request.
 */
export type McpRequestOptions = {
  /**
   * Logical MCP request ID. Defaults to a fresh random ID. Never reuse an ID
   * that is still active for the same server on this connection.
   */
  requestId?: string;
  /**
   * Aborting this signal sends `$/cancel_request` for the outer ACP request.
   * Cancellation is best effort: the provider may still return a result.
   */
  signal?: AbortSignal;
  /**
   * Receives MCP notifications belonging to this request, such as progress
   * or subscription events. Notifications that arrive after the request
   * settles are dropped.
   */
  onNotification?: (notification: McpNotification) => void;
  /**
   * The ACP session whose work caused this request: the `sessionId` the agent
   * uses on `session/update` for that work. For a child session's work, pass
   * the child's ID, even when the server was declared to its parent.
   *
   * Pass it whenever the session is known, because a provider can reject a
   * request without it. Leave it out when the session is not known, and never
   * pass the root session's ID or another guess in its place. The session has
   * to be active on the connection, or an announced child of an active
   * session, so a request sent before the session's setup response has none.
   */
  sessionId?: string;
  /**
   * The tool call in that session that this request is part of: the
   * `toolCallId` the agent reports in `session/update`. Report the tool call
   * before sending the request when possible. Leave it out for a tool call
   * the agent does not report. Needs `sessionId`.
   */
  toolCallId?: string;
  /**
   * Optional outer ACP metadata for the `mcp/message` envelope. This is
   * separate from the inner MCP `_meta` inside `params`.
   */
  _meta?: Record<string, unknown>;
};

/**
 * Context passed to an MCP-over-ACP server handler for one operation.
 */
export type McpOperationContext = {
  /** The declared server receiving this request. */
  serverId: string;
  /** The caller's logical MCP request ID, also the inner JSON-RPC ID. */
  requestId: string;
  /** Inner MCP method, such as `tools/call` or `server/discover`. */
  method: string;
  /** Inner MCP params. `null` and omission are both `undefined`. */
  params: Record<string, unknown> | undefined;
  /** MCP protocol version from the inner `_meta`. */
  protocolVersion: string;
  /** MCP client capabilities from the inner `_meta`. */
  clientCapabilities: Record<string, unknown>;
  /** MCP client info from the inner `_meta`, if supplied. */
  clientInfo: unknown;
  /**
   * The ACP session whose work caused this request, if the caller named one.
   * For a child session's work it is the child's ID. `undefined` means the
   * caller named no session, not that there is none.
   *
   * It is a statement by the caller, not a credential. Before a request acts
   * on a session by it, check that the session is active on this connection,
   * or an announced child of an active session, and that this server was
   * declared to it or to one of its ancestors. Make that check, and the
   * decision that a request needs a session at all, in
   * {@link McpServerOptions.admit}, which runs before the handler.
   */
  sessionId: string | undefined;
  /**
   * The tool call in that session that this request is part of, if the caller
   * named one: the `toolCallId` of a tool call it reports in `session/update`.
   * The report can arrive after this request. Only set with `sessionId`.
   */
  toolCallId: string | undefined;
  /** Optional outer ACP metadata from the envelope. */
  envelopeMeta: Record<string, unknown> | undefined;
  /**
   * Aborts when the caller cancels this request, the server registration is
   * disposed, or the ACP connection closes.
   */
  signal: AbortSignal;
  /**
   * Sends an MCP notification scoped to this request. Notifications sent
   * after the request has completed are dropped.
   */
  notify(
    method: string,
    params?: Record<string, unknown> | null,
  ): Promise<void>;
};

/**
 * Handles one MCP request for a registered server.
 *
 * Return the MCP outcome. Throw an {@link McpProtocolError} to answer with an
 * inner MCP error. Any other thrown error, including a `RequestError`, is
 * reported as an outer binding failure (`-32603`), or as `-32800` when the
 * request was cancelled.
 *
 * Whether a request is served at all is decided before the handler runs, by
 * {@link McpServerOptions.admit}. A handler can still throw an
 * {@link McpSessionError} before it does any of the request's work, and the
 * caller gets an outer `-32602`.
 */
export type McpRequestHandler = (
  context: McpOperationContext,
) => MaybePromise<McpOutcome>;

/**
 * One `mcp/message` request, as {@link McpServerOptions.admit} sees it before
 * the server's handler runs.
 */
export type McpAdmissionRequest = {
  /** The declared server the request is addressed to. */
  serverId: string;
  /** The caller's logical MCP request ID. */
  requestId: string;
  /** Inner MCP method, such as `tools/call` or `server/discover`. */
  method: string;
  /** Inner MCP params. `null` and omission are both `undefined`. */
  params: Record<string, unknown> | undefined;
  /**
   * The tool a `tools/call` request names: its `params.name`. `undefined` for
   * every other method, and for a `tools/call` without a string `name`.
   */
  toolName: string | undefined;
  /**
   * The ACP session whose work caused this request, if the caller named one.
   * See {@link McpOperationContext.sessionId}.
   */
  sessionId: string | undefined;
  /**
   * The tool call in that session that this request is part of, if the caller
   * named one. See {@link McpOperationContext.toolCallId}.
   */
  toolCallId: string | undefined;
  /**
   * Aborts when the caller cancels this request, the server registration is
   * disposed, or the ACP connection closes. It is the signal the handler would
   * get as {@link McpOperationContext.signal}. An asynchronous check can stop
   * early on it. The request then ends as cancelled, whatever the check does.
   */
  signal: AbortSignal;
  /**
   * Returns {@link sessionId}. If the caller named none, throws an
   * {@link McpSessionError} that says this server needs to know the session
   * and the agent did not say.
   */
  requireSession(): string;
  /**
   * Throws an {@link McpSessionError} with `message`, for a session that the
   * server's own check refuses: for example, one that is not active on this
   * connection, or one the server was not declared to. Without a `message`,
   * the error names the rejected `sessionId`, or says what
   * {@link requireSession} says when the request has none.
   */
  rejectSession(message?: string): never;
};

/**
 * Options for registering an MCP server on an ACP connection.
 */
export type McpServerOptions = {
  /** Human-readable server name used in the ACP declaration. */
  name: string;
  /** Handles MCP requests addressed to this server. */
  handler: McpRequestHandler;
  /**
   * Decides whether a request to this server is served. The provider calls it
   * for every `mcp/message` request to the server, before `handler`. Without
   * it, every request reaches the handler.
   *
   * Throw an {@link McpSessionError}, or call
   * {@link McpAdmissionRequest.requireSession} or
   * {@link McpAdmissionRequest.rejectSession}, which throw it, to reject the
   * request. The handler is then not called, and the caller gets an outer ACP
   * `-32602` (Invalid params) with the error's message and
   * `data: { serverId, sessionId }` (`sessionId` only if the request has one).
   * Return, or resolve, to admit the request. The handler and its tools then
   * read the session from {@link McpOperationContext.sessionId}.
   *
   * Rules can differ by request. A server whose tools are registered with the
   * MCP SDK tells them apart by {@link McpAdmissionRequest.toolName}:
   *
   * ```ts
   * provider.registerServer(connection.agent, {
   *   name: "project-tools",
   *   handler: tools.handler,
   *   admit: (request) => {
   *     // `word_count` works on a session's files. `echo` and discovery do not.
   *     if (request.toolName !== "word_count") return;
   *     if (!openSessions.has(request.requireSession())) request.rejectSession();
   *   },
   * });
   * ```
   *
   * It runs after the binding's own checks: the server is registered, the
   * request ID is not in use, the server is under `maxActiveRequests`, and the
   * inner request carries valid MCP metadata. A request whose metadata is
   * missing or unsupported gets its inner MCP error without reaching `admit`.
   * While `admit` runs, the request holds its request ID and counts toward
   * `maxActiveRequests`. Both are released when `admit` rejects it. If the
   * caller cancels the request or the registration is disposed while an
   * asynchronous `admit` is pending, the handler is not called and the
   * request ends as cancelled (`-32800`). {@link McpAdmissionRequest.signal}
   * aborts at that moment. A check that ignores it keeps running: the
   * `-32800` answer, and the registration's `dispose()`, wait until the check
   * settles.
   *
   * Any other error thrown from `admit` is a failure of the check, not a
   * rejection: the handler is not called, and the caller gets `-32603` with
   * the message "MCP server admission check failed".
   */
  admit?: (request: McpAdmissionRequest) => MaybePromise<void>;
  /**
   * Opaque server ID. Defaults to a fresh random ID. An ID can be registered
   * at most once per ACP connection, even after it is disposed.
   *
   * If the server's tools depend on the session, register it separately for
   * each session. {@link McpOverAcpProvider} explains why.
   */
  serverId?: string;
  /**
   * Maximum concurrently active requests for this server. Requests over the
   * limit fail with `-32004` (Overloaded). Defaults to 64.
   */
  maxActiveRequests?: number;
};

/**
 * ACP declaration for an MCP server provided over the ACP connection.
 *
 * Pass it in `mcpServers` when creating or loading a session.
 */
export type McpServerAcpDeclaration = {
  type: "acp";
  name: string;
  serverId: string;
};

/**
 * Whether a session's `mcpServers` entry is a server provided over ACP.
 */
export function isMcpServerAcp(
  server: unknown,
): server is McpServerAcpDeclaration {
  return (
    isJsonObject(server) &&
    server.type === "acp" &&
    typeof server.name === "string" &&
    typeof server.serverId === "string"
  );
}

/**
 * An inner MCP protocol error thrown by an MCP-over-ACP server handler.
 *
 * It is returned in the response's `error` carrier rather than as an outer
 * ACP error.
 */
export class McpProtocolError extends Error {
  constructor(
    public readonly code: number,
    message: string,
    public readonly data?: unknown,
  ) {
    super(message);
    this.name = "McpProtocolError";
  }

  /** Converts this error to an inner MCP error object. */
  toMcpError(): McpErrorObject {
    return this.data === undefined
      ? { code: this.code, message: this.message }
      : { code: this.code, message: this.message, data: this.data };
  }
}

/**
 * Rejects an MCP-over-ACP request because of its `sessionId`: the request has
 * none and the server needs one, or the server's own check refuses the one it
 * has.
 *
 * Throw it from a server's {@link McpServerOptions.admit} check, where
 * {@link McpAdmissionRequest.requireSession} and
 * {@link McpAdmissionRequest.rejectSession} throw it for you. The caller gets
 * an outer ACP `-32602` (Invalid params) with this error's message. It is not
 * an inner MCP error, and not a binding failure (`-32603`).
 *
 * A {@link McpRequestHandler} can also throw it, before doing any of the
 * request's work, with the same result. It has to reach the provider: the MCP
 * SDK catches what a tool throws, so an `McpSessionError` thrown inside a tool
 * registered through `fromMcpServer` becomes an ordinary tool error result.
 */
export class McpSessionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpSessionError";
  }
}

/** @hidden */
export function generateId(prefix: string): string {
  return `${prefix}:${globalThis.crypto.randomUUID()}`;
}

function routeKey(serverId: string, requestId: string): string {
  return JSON.stringify([serverId, requestId]);
}

/**
 * Like `isRecord` from the JSON-RPC core, but rejects arrays.
 *
 * @hidden
 */
export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalObject(
  value: unknown,
): Record<string, unknown> | undefined | false {
  if (value === undefined || value === null) return undefined;
  return isJsonObject(value) ? value : false;
}

type Envelope = {
  serverId: string;
  requestId: string;
  method: string;
  params: Record<string, unknown> | undefined;
  sessionId: string | undefined;
  toolCallId: string | undefined;
  meta: Record<string, unknown> | undefined;
};

function envelopeOf(params: McpMessageParams): Envelope {
  return {
    serverId: params.serverId,
    requestId: params.requestId,
    method: params.method,
    params: params.params ?? undefined,
    sessionId: params.sessionId ?? undefined,
    toolCallId: params.toolCallId ?? undefined,
    meta: params._meta ?? undefined,
  };
}

function isMcpErrorObject(value: unknown): value is McpErrorObject {
  return (
    isJsonObject(value) &&
    Number.isInteger(value.code) &&
    typeof value.message === "string"
  );
}

/**
 * Validates an outcome before it is sent: exactly one of a defined `result`
 * or a valid `error`, as the binding requires of senders.
 */
function validOutgoingOutcome(outcome: unknown): McpOutcome | undefined {
  if (!isJsonObject(outcome)) return undefined;
  const hasResult = Object.hasOwn(outcome, "result");
  const hasError = Object.hasOwn(outcome, "error");
  if (hasResult === hasError) return undefined;
  if (hasResult && outcome.result === undefined) return undefined;
  if (hasError && !isMcpErrorObject(outcome.error)) return undefined;
  return parseMcpOutcome(outcome);
}

/**
 * Parses a received `mcp/message` response carrier.
 *
 * Returns `undefined` if the value is not a valid carrier. When both `result`
 * and `error` are present, `result` wins.
 */
export function parseMcpOutcome(value: unknown): McpOutcome | undefined {
  if (!isJsonObject(value)) return undefined;
  const meta = optionalObject(value._meta);
  const carrierMeta =
    meta === false || meta === undefined ? {} : { _meta: meta };
  if (Object.hasOwn(value, "result")) {
    return { result: value.result, ...carrierMeta };
  }
  if (isMcpErrorObject(value.error)) {
    return { error: value.error, ...carrierMeta };
  }
  return undefined;
}

/**
 * Adds the per-request MCP metadata required by MCP 2026-07-28, without
 * overriding values the caller already supplied.
 */
export function withMcpRequestMeta(
  params: Record<string, unknown> | null | undefined,
  options: McpCallerOptions = {},
): Record<string, unknown> {
  const base = params ?? {};
  const existing = optionalObject(base._meta);
  const meta: Record<string, unknown> = { ...(existing || {}) };
  if (!Object.hasOwn(meta, MCP_META_PROTOCOL_VERSION)) {
    meta[MCP_META_PROTOCOL_VERSION] = MCP_PROTOCOL_VERSION;
  }
  if (!Object.hasOwn(meta, MCP_META_CLIENT_CAPABILITIES)) {
    meta[MCP_META_CLIENT_CAPABILITIES] = options.clientCapabilities ?? {};
  }
  if (options.clientInfo && !Object.hasOwn(meta, MCP_META_CLIENT_INFO)) {
    meta[MCP_META_CLIENT_INFO] = options.clientInfo;
  }
  return { ...base, _meta: meta };
}

/**
 * Wire params of an `mcp/message` request or notification.
 */
export type McpMessageParams = {
  serverId: string;
  requestId: string;
  method: string;
  params?: Record<string, unknown> | null;
  /** Requests only: the ACP session whose work caused the request. */
  sessionId?: string | null;
  /** Requests only: the tool call in that session the request is part of. */
  toolCallId?: string | null;
  _meta?: Record<string, unknown> | null;
};

/**
 * The parts of an incoming `mcp/message` request context that
 * {@link McpOverAcpProvider.handleRequest} uses. ACP v1 and v2
 * `ClientRequestContext` values both satisfy it.
 */
export type McpMessageRequestContext = {
  params: McpMessageParams;
  signal: AbortSignal;
  agent: HasConnectionContext;
};

/**
 * The parts of an incoming `mcp/message` notification context that
 * {@link McpOverAcpCaller.handleNotification} uses. ACP v1 and v2
 * `AgentNotificationContext` values both satisfy it.
 */
export type McpMessageNotificationContext = {
  params: McpMessageParams;
  client: HasConnectionContext;
};

/**
 * Per-connection state, dropped when the connection is garbage collected.
 */
class ConnectionState<T> {
  private readonly states = new WeakMap<ConnectionContext, T>();

  constructor(private readonly create: () => T) {}

  get(cx: ConnectionContext): T {
    let state = this.states.get(cx);
    if (!state) {
      state = this.create();
      this.states.set(cx, state);
    }
    return state;
  }

  peek(cx: ConnectionContext): T | undefined {
    return this.states.get(cx);
  }
}

type ActiveOperation = {
  settled: Promise<unknown>;
};

type ServerEntry = {
  serverId: string;
  handler: McpRequestHandler;
  admit: McpServerOptions["admit"];
  maxActiveRequests: number;
  active: Map<string, ActiveOperation>;
  controller: AbortController;
};

type ProviderConnection = {
  servers: Map<string, ServerEntry>;
  /** Server IDs ever registered on this connection; never rebound. */
  usedIds: Set<string>;
};

/**
 * Serves MCP servers to an ACP peer over `mcp/message`.
 *
 * Create one provider per app, register {@link handleRequest} for
 * `mcp/message` requests, then register servers on each connection:
 *
 * ```ts
 * const mcp = new McpOverAcpProvider();
 * const app = client().onRequest(methods.client.mcp.message, mcp.handleRequest);
 * const connection = app.connect(stream);
 * const tools = mcp.registerServer(connection.agent, { name: "tools", handler });
 * await connection.agent.buildSession(cwd).withMcpServer(tools.declaration).start();
 * ```
 *
 * Several servers can be registered on the same connection; requests are
 * dispatched by `serverId`. A server's {@link McpServerOptions.admit} check
 * decides, before its handler runs, which requests it serves.
 *
 * Share one registration between sessions only if the server works the same
 * way in every session. If its tools depend on the session, register it
 * separately for each session, for two reasons:
 *
 * - Agents often send `server/discover` and `tools/list` during session setup,
 *   without a `sessionId`. The `serverId` then tells the handler which session
 *   these requests are for.
 * - Agents can cache the tool list for each `serverId`. Sessions that share a
 *   registration can then get the same list.
 *
 * You can pass the same handler to each registration.
 *
 * A child session can inherit its parent's servers, and its requests then
 * carry the same `serverId`. To limit what a child can do, check the
 * `sessionId` of each `tools/call` request. Do not rely on the tool list for
 * this, because the child might never request its own. See
 * [Choosing a server ID](https://agentclientprotocol.com/rfds/mcp-over-acp#choosing-a-server-id).
 */
export class McpOverAcpProvider {
  private readonly connections = new ConnectionState<ProviderConnection>(
    () => ({ servers: new Map(), usedIds: new Set() }),
  );

  /**
   * Registers an MCP server on the connection behind `context`.
   *
   * The server is ready to serve requests as soon as this returns, so publish
   * its {@link McpServerRegistration.declaration} only afterwards.
   */
  registerServer(
    context: HasConnectionContext,
    options: McpServerOptions,
  ): McpServerRegistration {
    const connection = this.connections.get(connectionOf(context));
    const serverId = options.serverId ?? generateId(options.name);
    if (connection.usedIds.has(serverId)) {
      throw new Error(
        `MCP server ID ${serverId} was already registered on this connection`,
      );
    }
    const maxActiveRequests = options.maxActiveRequests ?? 64;
    if (!Number.isInteger(maxActiveRequests) || maxActiveRequests < 1) {
      throw new RangeError("maxActiveRequests must be a positive integer");
    }
    connection.usedIds.add(serverId);
    const entry: ServerEntry = {
      serverId,
      handler: options.handler,
      admit: options.admit,
      maxActiveRequests,
      active: new Map(),
      controller: new AbortController(),
    };
    connection.servers.set(serverId, entry);
    return new McpServerRegistration(options.name, serverId, async () => {
      if (connection.servers.get(serverId) !== entry) return;
      connection.servers.delete(serverId);
      entry.controller.abort(
        new Error(`MCP server ${serverId} registration was disposed`),
      );
      // Wait for cleanup only; each request reports its own failure.
      await Promise.allSettled(
        [...entry.active.values()].map((operation) => operation.settled),
      );
    });
  }

  /**
   * Handles an incoming `mcp/message` request. Register it with
   * `onRequest(methods.client.mcp.message, provider.handleRequest)`.
   *
   * Resolves with the inner MCP outcome. Binding failures reject with a
   * `RequestError` carrying the binding's outer error code.
   */
  readonly handleRequest = async (
    context: McpMessageRequestContext,
  ): Promise<McpOutcome> => {
    const envelope = envelopeOf(context.params);
    const server = this.connections
      .peek(connectionOf(context.agent))
      ?.servers.get(envelope.serverId);
    if (!server) {
      throw new RequestError(
        McpBindingErrorCode.resourceNotFound,
        "MCP server registration unavailable",
        { serverId: envelope.serverId },
      );
    }
    if (server.active.has(envelope.requestId)) {
      throw RequestError.invalidParams(
        { serverId: envelope.serverId, requestId: envelope.requestId },
        "duplicate active MCP request ID",
      );
    }
    if (server.active.size >= server.maxActiveRequests) {
      throw new RequestError(
        McpBindingErrorCode.overloaded,
        "MCP-over-ACP active request limit exceeded",
        { serverId: envelope.serverId },
      );
    }

    // Link caller cancellation and registration disposal for this request
    // only, so the long-lived registration signal keeps no per-request state.
    const controller = new AbortController();
    const abortFrom = (source: AbortSignal) => () =>
      controller.abort(source.reason);
    const onCancel = abortFrom(context.signal);
    const onDispose = abortFrom(server.controller.signal);
    if (context.signal.aborted) onCancel();
    context.signal.addEventListener("abort", onCancel, { once: true });
    server.controller.signal.addEventListener("abort", onDispose, {
      once: true,
    });

    let done = false;
    const settled = runServerHandler(
      server,
      envelope,
      connectionOf(context.agent),
      controller.signal,
      () => done,
    );
    server.active.set(envelope.requestId, { settled });
    try {
      return await settled;
    } catch (error) {
      throw toOuterError(error, controller.signal, envelope);
    } finally {
      // Stop forwarding notifications before the final response is sent.
      done = true;
      context.signal.removeEventListener("abort", onCancel);
      server.controller.signal.removeEventListener("abort", onDispose);
      server.active.delete(envelope.requestId);
    }
  };
}

async function runServerHandler(
  server: ServerEntry,
  envelope: Envelope,
  cx: ConnectionContext,
  signal: AbortSignal,
  isDone: () => boolean,
): Promise<McpOutcome> {
  // Yield so the operation is recorded as active before the handler starts.
  await Promise.resolve();
  const meta = optionalObject(envelope.params?._meta);
  const protocolVersion = meta ? meta[MCP_META_PROTOCOL_VERSION] : undefined;
  const clientCapabilities = meta
    ? meta[MCP_META_CLIENT_CAPABILITIES]
    : undefined;
  if (typeof protocolVersion !== "string") {
    return invalidMcpParams(
      `missing ${MCP_META_PROTOCOL_VERSION} in params._meta`,
    );
  }
  if (protocolVersion !== MCP_PROTOCOL_VERSION) {
    return {
      error: {
        code: -32022,
        message: "Unsupported protocol version",
        data: {
          supported: [MCP_PROTOCOL_VERSION],
          requested: protocolVersion,
        },
      },
    };
  }
  if (!isJsonObject(clientCapabilities)) {
    return invalidMcpParams(
      `missing ${MCP_META_CLIENT_CAPABILITIES} in params._meta`,
    );
  }
  if (signal.aborted) {
    // Work reported as cancelled before execution never starts.
    throw signal.reason;
  }

  if (server.admit) {
    try {
      await server.admit(admissionRequest(envelope, signal));
    } catch (error) {
      throw error instanceof McpSessionError
        ? error
        : new AdmissionFailure(error);
    }
    if (signal.aborted) {
      // Cancelled, or the registration disposed, while the check was pending.
      throw signal.reason;
    }
  }

  const { serverId, requestId, sessionId } = envelope;
  let outcome: McpOutcome;
  try {
    outcome = await server.handler({
      serverId,
      requestId,
      method: envelope.method,
      params: envelope.params,
      protocolVersion,
      clientCapabilities,
      clientInfo: meta ? meta[MCP_META_CLIENT_INFO] : undefined,
      sessionId,
      toolCallId: envelope.toolCallId,
      envelopeMeta: envelope.meta,
      signal,
      async notify(method, params) {
        if (isDone()) return;
        await cx.sendNotification(MCP_MESSAGE_METHOD, {
          serverId,
          requestId,
          method,
          ...(params === undefined ? {} : { params }),
        });
      },
    });
  } catch (error) {
    if (!(error instanceof McpProtocolError)) throw error;
    outcome = { error: error.toMcpError() };
  }
  const valid = validOutgoingOutcome(outcome);
  if (!valid) {
    throw new BindingFailure(
      "MCP server handler produced an invalid outcome: expected exactly one of a defined `result` or an `error` with an integer `code` and string `message`",
    );
  }
  return valid;
}

/** What a server's `admit` check sees of a request. */
function admissionRequest(
  envelope: Envelope,
  signal: AbortSignal,
): McpAdmissionRequest {
  const { serverId, requestId, method, params, sessionId, toolCallId } =
    envelope;
  const reject = (message: string): never => {
    throw new McpSessionError(message);
  };
  // Read by the agent, and through an HTTP bridge by a model that cannot add
  // a session: a statement, not an instruction.
  const sessionRequired =
    "this MCP server needs to know which ACP session the request is for, " +
    "and the agent did not say";
  return {
    serverId,
    requestId,
    method,
    params,
    toolName:
      method === "tools/call" && typeof params?.name === "string"
        ? params.name
        : undefined,
    sessionId,
    toolCallId,
    signal,
    requireSession: () => sessionId ?? reject(sessionRequired),
    rejectSession: (message) =>
      reject(
        message ??
          (sessionId === undefined
            ? sessionRequired
            : `this MCP server rejected sessionId ${JSON.stringify(sessionId)}`),
      ),
  };
}

/** A failure detected by the binding itself, reported as `-32603`. */
class BindingFailure extends Error {}

/**
 * Anything `admit` threw other than an McpSessionError: the check failed, so
 * the request is neither admitted nor rejected for its session.
 */
class AdmissionFailure extends Error {
  constructor(readonly thrown: unknown) {
    super("MCP server admission check failed");
  }
}

function invalidMcpParams(message: string): McpOutcome {
  return { error: { code: -32602, message: `Invalid params: ${message}` } };
}

function toOuterError(
  error: unknown,
  signal: AbortSignal,
  envelope: Envelope,
): RequestError {
  if (
    signal.aborted ||
    (error instanceof RequestError &&
      error.code === McpBindingErrorCode.requestCancelled)
  ) {
    return RequestError.requestCancelled();
  }
  if (error instanceof McpSessionError) {
    // The server refused the request's session, or its lack of one.
    return RequestError.invalidParams(
      {
        serverId: envelope.serverId,
        ...(envelope.sessionId === undefined
          ? {}
          : { sessionId: envelope.sessionId }),
      },
      error.message,
    );
  }
  if (error instanceof BindingFailure) {
    return new RequestError(McpBindingErrorCode.internalError, error.message);
  }
  // Never let the server's own ACP error pose as a binding error code.
  const thrown = error instanceof AdmissionFailure ? error.thrown : error;
  return new RequestError(
    McpBindingErrorCode.internalError,
    error instanceof AdmissionFailure
      ? error.message
      : "MCP server handler failed",
    {
      details: thrown instanceof Error ? thrown.message : String(thrown),
      ...(thrown instanceof RequestError ? { code: thrown.code } : {}),
    },
  );
}

/**
 * A registered MCP server provided over an ACP connection.
 */
export class McpServerRegistration {
  /** @internal */
  constructor(
    /** Human-readable server name. */
    public readonly name: string,
    /** Opaque server ID, unique for the lifetime of the ACP connection. */
    public readonly serverId: string,
    private readonly release: () => Promise<void>,
  ) {}

  /** ACP declaration to include in a session's `mcpServers`. */
  get declaration(): McpServerAcpDeclaration {
    return { type: "acp", name: this.name, serverId: this.serverId };
  }

  /**
   * Removes the registration. Future requests fail with `-32002` (Resource
   * not found). Active requests are cancelled, and the returned promise
   * resolves once their handlers have settled.
   */
  dispose(): Promise<void> {
    return this.release();
  }

  /** Supports explicit resource management with `await using`. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.dispose();
  }
}

type NotificationListener = (notification: McpNotification) => void;

/**
 * Calls MCP servers that an ACP peer declared with `"type": "acp"`.
 *
 * Create one caller per app and register {@link handleNotification} for
 * `mcp/message` notifications so progress and subscription events reach the
 * request that owns them:
 *
 * ```ts
 * const mcp = new McpOverAcpCaller({ clientInfo: { name: "my-agent", version: "1" } });
 * agent()
 *   .onNotification(methods.agent.mcp.message, mcp.handleNotification)
 *   .onRequest(methods.agent.session.prompt, async ({ client }) => {
 *     const outcome = await mcp.request(client, serverId, "tools/call", { name, arguments: {} });
 *     // ...
 *   });
 * ```
 */
export class McpOverAcpCaller {
  private readonly connections = new ConnectionState<
    Map<string, NotificationListener>
  >(() => new Map());

  constructor(private readonly options: McpCallerOptions = {}) {}

  /**
   * Sends one MCP request to a declared server over the connection behind
   * `context`, and returns its inner outcome.
   *
   * Required MCP 2026-07-28 metadata is added to `params._meta` unless already
   * present. Outer ACP failures, including cancellation and binding errors,
   * reject with a `RequestError`; inner MCP errors resolve as `{ error }`.
   *
   * `options.sessionId` and `options.toolCallId` name the ACP session and tool
   * call the request is sent for. A `toolCallId` without a `sessionId` rejects
   * before anything is sent.
   */
  async request(
    context: HasConnectionContext,
    serverId: string,
    method: string,
    params?: Record<string, unknown> | null,
    options: McpRequestOptions = {},
  ): Promise<McpOutcome> {
    const cx = connectionOf(context);
    const routes = this.connections.get(cx);
    const { sessionId, toolCallId } = options;
    if (toolCallId != null && sessionId == null) {
      throw new Error(
        `MCP request for tool call ${toolCallId} has no sessionId. Pass the ` +
          `sessionId of the session that reports this tool call, or leave ` +
          `toolCallId out`,
      );
    }
    const requestId = options.requestId ?? generateId("mcp-request");
    const key = routeKey(serverId, requestId);
    if (routes.has(key)) {
      throw new Error(
        `MCP request ${requestId} is already active for server ${serverId}`,
      );
    }
    routes.set(key, options.onNotification ?? (() => {}));
    try {
      const response = await cx.sendRequest<McpMessageParams, unknown>(
        MCP_MESSAGE_METHOD,
        {
          serverId,
          requestId,
          method,
          params: withMcpRequestMeta(params, this.options),
          ...(sessionId != null ? { sessionId } : {}),
          ...(toolCallId != null ? { toolCallId } : {}),
          ...(options._meta ? { _meta: options._meta } : {}),
        },
        undefined,
        options.signal ? { cancellationSignal: options.signal } : undefined,
      );
      const outcome = parseMcpOutcome(response);
      if (!outcome) {
        throw new RequestError(
          McpBindingErrorCode.internalError,
          "Invalid MCP-over-ACP response carrier",
          { response },
        );
      }
      return outcome;
    } finally {
      routes.delete(key);
    }
  }

  /**
   * Handles an incoming `mcp/message` notification. Register it with
   * `onNotification(methods.agent.mcp.message, caller.handleNotification)`.
   *
   * Notifications for unknown or already completed requests are dropped.
   */
  readonly handleNotification = (
    context: McpMessageNotificationContext,
  ): void => {
    const envelope = envelopeOf(context.params);
    const listener = this.connections
      .peek(connectionOf(context.client))
      ?.get(routeKey(envelope.serverId, envelope.requestId));
    if (!listener) return;
    try {
      listener({
        method: envelope.method,
        ...(envelope.params === undefined ? {} : { params: envelope.params }),
        ...(envelope.meta === undefined ? {} : { _meta: envelope.meta }),
      });
    } catch (error) {
      console.error("MCP-over-ACP notification listener failed", error);
    }
  };
}
