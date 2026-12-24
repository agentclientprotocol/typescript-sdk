import {
  ConnectionClosedError,
  ConnectionRegistry,
  ConnectionLimitError,
} from "./connection.js";
import {
  EVENT_STREAM_MIME_TYPE,
  HEADER_CONNECTION_ID,
  HEADER_SESSION_ID,
  JSON_MIME_TYPE,
  isInitializeRequest,
  methodRequiresSessionHeader,
  sessionIdFromParams,
} from "./protocol.js";
import {
  RequestError,
  isNotificationMessage,
  isRecord,
  isRequestMessage,
  isResponseMessage,
  protocolErrorResponse,
} from "../core/jsonrpc.js";
import { createSseBody } from "./server-sse.js";
import { handleWebSocketConnection } from "./ws-server.js";
import type {
  WebSocketServerSessionHandle,
  WebSocketServerSocket,
} from "./ws-server.js";

import type {
  AgentConnector,
  OutboundLease,
  ConnectionLimits,
} from "./connection.js";
import type { AnyMessage, AnyRequest } from "../core/jsonrpc.js";

export {
  DEFAULT_MAX_BUFFERED_BYTES,
  DEFAULT_MAX_BUFFERED_SESSION_STREAMS,
  DEFAULT_MAX_ID_LENGTH,
  DEFAULT_MAX_OUTPUT_STALL_MS,
} from "./connection.js";
export type { ConnectionLimits } from "./connection.js";

export type AgentFactory = () => AgentConnector;

type AgentOption =
  | {
      /** Agent app or protocol router used for each accepted ACP connection. */
      readonly agent: AgentConnector;
      readonly createAgent?: never;
    }
  | {
      readonly agent?: never;
      /** Creates an agent app or protocol router for each accepted connection. */
      readonly createAgent: AgentFactory;
    };

type OptionalAgentOption =
  | {
      /** Agent app or protocol router used for this accepted ACP connection. */
      readonly agent?: AgentConnector;
      readonly createAgent?: never;
    }
  | {
      readonly agent?: never;
      /** Creates the agent app or router for this accepted connection. */
      readonly createAgent?: AgentFactory;
    };

/** Options for creating an ACP server transport. */
export type AcpServerOptions = AgentOption & ConnectionLimits;

export type HandleRequestOptions = OptionalAgentOption;

export type PrepareWebSocketUpgradeOptions = OptionalAgentOption;

export interface PreparedWebSocketUpgrade {
  readonly connectionId: string;
  accept(socket: WebSocketServerSocket): void;
  reject(): void;
}

/**
 * ACP server transport for Streamable HTTP and WebSocket connections.
 *
 * Route HTTP requests to {@link handleRequest}. For WebSocket upgrades, use
 * {@link prepareWebSocketUpgrade} so adapters can attach `Acp-Connection-Id` to
 * the `101 Switching Protocols` response.
 *
 * Over HTTP, an `initialize` request without `Acp-Connection-Id` creates a
 * connection. The response carries the new ID in that header, even when the
 * agent rejects the request. To send `initialize` again on the same connection,
 * a client includes the header and receives the response on the connection's
 * SSE stream. Over WebSocket, a client sends it again on the same socket.
 */
export class AcpServer {
  private readonly agent: AgentConnector;
  private readonly registry: ConnectionRegistry;
  private readonly webSocketSessions = new Set<WebSocketServerSessionHandle>();

  constructor(options: AcpServerOptions) {
    this.agent = resolveAgent(options);
    this.registry = new ConnectionRegistry(options);
  }

  /** Handles one Streamable HTTP ACP request. */
  async handleRequest(
    req: Request,
    options: HandleRequestOptions = {},
  ): Promise<Response> {
    try {
      if (req.method === "POST") {
        return await this.handlePost(req, options);
      }

      if (req.method === "GET") {
        return this.handleGet(req);
      }

      if (req.method === "DELETE") {
        return this.handleDelete(req);
      }

      return textResponse("Method Not Allowed", 405);
    } catch (error) {
      // Requests only hit connection limits through over-long IDs.
      if (error instanceof ConnectionLimitError) {
        return textResponse(error.message, 400);
      }

      // A connection that shut down mid-request is answered as if it were gone.
      if (error instanceof ConnectionClosedError) {
        return textResponse("Unknown Acp-Connection-Id", 404);
      }

      // The client gave up on a request still waiting for its connection.
      if (error instanceof RequestAbortedError) {
        return textResponse("Request aborted", 499);
      }

      throw error;
    }
  }

  /** Creates a WebSocket connection before accepting the HTTP upgrade. */
  prepareWebSocketUpgrade(
    options: PrepareWebSocketUpgradeOptions = {},
  ): PreparedWebSocketUpgrade {
    const agent = agentOverride(options, this.agent);
    const connection = this.registry.createPendingConnection(agent);
    let isSettled = false;

    return {
      connectionId: connection.connectionId,
      accept: (socket) => {
        if (isSettled) {
          throw new Error("ACP WebSocket upgrade has already been settled");
        }

        isSettled = true;
        const session = handleWebSocketConnection(socket, {
          registry: this.registry,
          agent,
          connection,
        });
        this.webSocketSessions.add(session);
        void session.closed.finally(() => {
          this.webSocketSessions.delete(session);
        });
      },
      reject: () => {
        if (isSettled) {
          return;
        }

        isSettled = true;
        this.registry.discard(connection.connectionId);
      },
    };
  }

  /** Closes all active ACP connections owned by this server. */
  async close(): Promise<void> {
    const closeConnections = this.registry.closeAll();
    const closeWebSockets = Promise.all(
      Array.from(this.webSocketSessions, (session) => session.close()),
    );

    await Promise.all([closeConnections, closeWebSockets]);
  }

  private async handlePost(
    req: Request,
    options: HandleRequestOptions,
  ): Promise<Response> {
    const contentType = req.headers.get("Content-Type");

    if (!isJsonContentType(contentType)) {
      return textResponse("Unsupported Media Type", 415);
    }

    const body = await readJson(req);

    if (!body.ok) {
      return textResponse("Invalid JSON", 400);
    }

    // ACP does not use JSON-RPC batches: answer an array with a single
    // -32600 response with `id: null`, without processing its entries.
    if (Array.isArray(body.value)) {
      return jsonResponse(
        protocolErrorResponse(
          RequestError.invalidRequest(
            undefined,
            "JSON-RPC batches are not supported",
          ),
        ),
        400,
      );
    }

    // Reject non-object bodies; anything object-shaped is left for the
    // connection layer to validate.
    if (!isRecord(body.value)) {
      return textResponse("Invalid JSON-RPC message", 400);
    }

    const message = body.value as AnyMessage;
    const connectionId = req.headers.get(HEADER_CONNECTION_ID);

    if (!connectionId) {
      // An `initialize` with a connection ID is a repeat, so it is forwarded
      // below like any other request.
      return isInitializeRequest(message)
        ? await this.handleInitialize(message, req.signal, options)
        : textResponse("Missing Acp-Connection-Id", 400);
    }

    const connection = this.registry.get(connectionId);

    if (!connection) {
      return textResponse("Unknown Acp-Connection-Id", 404);
    }

    const sessionId = req.headers.get(HEADER_SESSION_ID);
    const response = isResponseMessage(message);
    const expectedSessionId = response
      ? connection.agentRequestSessions.get(message.id)
      : sessionIdFromParams(message.params);

    if (
      !sessionId &&
      (expectedSessionId !== undefined ||
        (!response && methodRequiresSessionHeader(message.method)))
    ) {
      return textResponse("Missing Acp-Session-Id", 400);
    }
    if (expectedSessionId !== undefined && sessionId !== expectedSessionId) {
      return textResponse("Mismatched Acp-Session-Id", 400);
    }

    if (response) {
      connection.agentRequestSessions.delete(message.id);
    } else {
      if (sessionId) connection.validateSessionId(sessionId);
      // A request or malformed message needs room for a reply.
      if (!isNotificationMessage(message)) {
        connection.validateRequestId(body.value["id"]);
        await connection
          .waitForOutboundCapacity(req.signal)
          .catch((error: unknown) => {
            throw req.signal.aborted ? new RequestAbortedError() : error;
          });
      }
      if (isRequestMessage(message)) {
        connection.recordClientRequest(message, sessionId);
      }
    }

    await connection.writeInbound(message);
    return emptyResponse(202);
  }

  private handleGet(req: Request): Response {
    if (req.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      return textResponse("WebSocket upgrade is not implemented", 426);
    }

    const accept = req.headers.get("Accept")?.toLowerCase();

    if (!accept?.includes(EVENT_STREAM_MIME_TYPE)) {
      return textResponse("Not Acceptable", 406);
    }

    const connectionId = req.headers.get(HEADER_CONNECTION_ID);

    if (!connectionId) {
      return textResponse("Missing Acp-Connection-Id", 400);
    }

    const connection = this.registry.get(connectionId);

    if (!connection) {
      return textResponse("Unknown Acp-Connection-Id", 404);
    }

    const sessionId = req.headers.get(HEADER_SESSION_ID);
    const lease = sessionId
      ? connection.acquireSessionStream(sessionId)
      : connection.connectionStream.tryAcquire();

    if (!lease) {
      return textResponse(
        "Outbound stream already has an active receiver",
        409,
      );
    }

    return sseResponse(lease);
  }

  private handleDelete(req: Request): Response {
    const connectionId = req.headers.get(HEADER_CONNECTION_ID);

    if (!connectionId) {
      return textResponse("Missing Acp-Connection-Id", 400);
    }

    if (!this.registry.remove(connectionId)) {
      return textResponse("Unknown Acp-Connection-Id", 404);
    }

    return emptyResponse(202);
  }

  private async handleInitialize(
    message: AnyRequest,
    signal: AbortSignal,
    options: HandleRequestOptions,
  ): Promise<Response> {
    if (signal.aborted) {
      return textResponse("Request aborted", 499);
    }

    let connection:
      ReturnType<ConnectionRegistry["createConnection"]> | undefined;

    try {
      connection = this.registry.createConnection(
        agentOverride(options, this.agent),
      );
      const initialResponsePromise = connection.exchangeInitial(message);
      initialResponsePromise.catch(() => undefined);

      const initialResponse = await raceAbort(initialResponsePromise, signal);

      if (signal.aborted) {
        throw new RequestAbortedError();
      }

      connection.startRouter();
      if (!("error" in initialResponse)) {
        connection.startConnectHandlers();
      }

      return jsonResponse(initialResponse, 200, {
        [HEADER_CONNECTION_ID]: connection.connectionId,
      });
    } catch (error) {
      if (connection) {
        this.registry.remove(connection.connectionId);
      }

      if (error instanceof RequestAbortedError) {
        return textResponse("Request aborted", 499);
      }

      return jsonResponse(
        {
          jsonrpc: "2.0",
          id: message.id,
          error: {
            code: -32603,
            message: "Initialize failed",
            data: error instanceof Error ? error.message : undefined,
          },
        },
        500,
      );
    }
  }
}

interface AgentOptions {
  readonly agent?: AgentConnector;
  readonly createAgent?: AgentFactory;
}

function agentOverride(
  options: AgentOptions,
  fallback: AgentConnector,
): AgentConnector {
  assertCurrentAgentOptions(options);
  if (!hasAgent(options)) {
    return fallback;
  }

  return resolveAgent(options);
}

function hasAgent(options: AgentOptions): boolean {
  return Boolean(options.agent || options.createAgent);
}

function resolveAgent(options: AgentOptions): AgentConnector {
  assertCurrentAgentOptions(options);
  const sourceCount = (options.agent ? 1 : 0) + (options.createAgent ? 1 : 0);

  if (sourceCount !== 1) {
    throw new Error("AcpServer requires exactly one of agent or createAgent");
  }

  if (options.agent) {
    return options.agent;
  }

  return {
    connect: (stream, connectOptions) =>
      options.createAgent!().connect(stream, connectOptions ?? {}),
  };
}

function assertCurrentAgentOptions(options: AgentOptions): void {
  if ("createLegacyAgent" in options) {
    throw new Error(
      "createLegacyAgent has been removed. Use agent or createAgent with an app.",
    );
  }
}

type JsonResult =
  | {
      ok: true;
      value: unknown;
    }
  | {
      ok: false;
    };

class RequestAbortedError extends Error {
  constructor() {
    super("Request aborted");
    this.name = "RequestAbortedError";
  }
}

async function readJson(req: Request): Promise<JsonResult> {
  try {
    return {
      ok: true,
      value: await req.json(),
    };
  } catch {
    return {
      ok: false,
    };
  }
}

async function raceAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    throw new RequestAbortedError();
  }

  let removeAbortListener: () => void = () => {};
  const abortPromise = new Promise<never>((_resolve, reject) => {
    const onAbort = (): void => {
      reject(new RequestAbortedError());
    };

    signal.addEventListener("abort", onAbort, { once: true });
    removeAbortListener = () => {
      signal.removeEventListener("abort", onAbort);
    };
  });

  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    removeAbortListener();
  }
}

function isJsonContentType(contentType: string | null): boolean {
  return contentType?.split(";", 1)[0]?.trim().toLowerCase() === JSON_MIME_TYPE;
}

function sseResponse(lease: OutboundLease<string>): Response {
  return new Response(createSseBody(lease), {
    status: 200,
    headers: {
      "Content-Type": EVENT_STREAM_MIME_TYPE,
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}

function jsonResponse(
  value: unknown,
  status: number,
  headers?: HeadersInit,
): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      "Content-Type": JSON_MIME_TYPE,
      ...headers,
    },
  });
}

function textResponse(body: string, status: number): Response {
  return new Response(body, {
    status,
    headers: {
      "Content-Type": "text/plain",
    },
  });
}

function emptyResponse(status: number): Response {
  return new Response(null, { status });
}
