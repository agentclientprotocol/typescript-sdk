import {
  INVALID_V2_REQUEST_ID,
  RequestError,
  isNotificationMessage,
  isRequestMessage,
  isResponseMessage,
  isResponseShapedMessage,
  isV2RequestId,
  type AnyMessage,
  type AnyRequest,
  type ErrorResponse,
  type JsonRpcId,
} from "./core/jsonrpc.js";
import { zInitializeRequest as zV1InitializeRequest } from "./v1/unstable/schema/zod.gen.js";
import {
  zImplementation as zV2Implementation,
  zInitializeRequest as zV2InitializeRequest,
} from "./v2/unstable/schema/zod.gen.js";

import type {
  AgentConnectOptions,
  AgentConnectionLifecycle,
  AgentConnector,
} from "./transports/connection.js";
import type { ClientCapabilities as V1ClientCapabilities } from "./v1/unstable/schema/types.gen.js";
import type { Stream } from "./core/stream.js";
import type {
  ClientAuthCapabilities as V2ClientAuthCapabilities,
  ClientCapabilities as V2ClientCapabilities,
  Implementation as V2Implementation,
  InitializeRequest as V2InitializeRequest,
} from "./v2/unstable/schema/types.gen.js";

type JsonObject = Record<string, unknown>;
type AgentProtocol = 1 | 2;
type RoutingDecision =
  | { agent: AgentConnector; initialize: AnyRequest }
  | { reject: { id: JsonRpcId; error: RequestError } | undefined };

const INITIALIZE_METHOD = "initialize";
const PROTOCOL_V1 = 1;
const PROTOCOL_V2 = 2;
const MAX_PROTOCOL_VERSION = 0xffff;
/**
 * Substituted for a missing or malformed `info` in a v2 `initialize` written
 * for a newer protocol version than the selected one.
 */
const UNKNOWN_IMPLEMENTATION: V2Implementation = {
  name: "unknown",
  version: "unknown",
};

/**
 * Routes each client connection to the ACP agent implementation for the
 * protocol version the client negotiates, including the experimental draft
 * ACP v2 API.
 *
 * Configure one implementation per version with `withV1` and `withV2`, then
 * use the router wherever you would use a single agent, such as
 * `router.connect(stream)`.
 *
 * The router waits for the client's `initialize` request and selects the
 * highest configured version at or below the requested one. A router with
 * only v1 configured selects v1 for any requested version. While it waits,
 * the router ignores notifications and responses, and answers anything else
 * with an error. The connection stays open, so the client can send
 * `initialize` again:
 *
 * - A request other than `initialize` gets `-32600`.
 * - A JSON array (a JSON-RPC batch, which ACP does not use) gets a single
 *   `-32600` with `id: null`.
 * - An `initialize` with malformed params or an unsupported version gets an
 *   error response.
 *
 * The router rewrites `initialize` params for the selected version and
 * forwards every other message unchanged. When the client requested a newer
 * version than the selected one, params the selected version cannot parse
 * are dropped instead of rejected. A missing or malformed v2 `info` becomes
 * `{ name: "unknown", version: "unknown" }`, and is left out when downgrading
 * to v1, where `clientInfo` is optional. When the client requested exactly
 * the selected version, the params are validated strictly.
 *
 * When the router selects v2, the `initialize` ID must be a string or a
 * safe integer. The router returns `-32600` with `id: null` for an invalid
 * ID before starting the agent.
 *
 * The client may also repeat `initialize`, waiting for each response, until
 * it sends some other request after an `initialize` succeeds. The router
 * handles each repeat like the first, across all configured versions. This
 * lets a client fall back to a lower version when it does not support the
 * one selected. For example, a client that supports v1 and v3 requests v3,
 * gets v2, and then requests v1.
 *
 * - When a repeat selects the version in use, the same implementation
 *   handles it.
 * - When it selects the other version, the router connects to that
 *   implementation. If that implementation accepts the repeat, the router
 *   closes the previous connection. If it rejects the repeat, the previous
 *   connection and its initialization stay in effect.
 * - When the router rejects a repeat itself, for example because no
 *   configured implementation supports the requested version, the previous
 *   initialization also stays in effect.
 *
 * A repeat sent before the previous `initialize` was answered goes unchanged
 * to the implementation handling that one. Once repeats are no longer
 * allowed, every message, including `initialize`, goes unchanged to the
 * implementation in use.
 *
 * @experimental
 */
export class AgentProtocolRouter implements AgentConnector {
  private v1?: AgentConnector;
  private v2?: AgentConnector;

  /** Configures the ACP v1 agent implementation. */
  withV1(agent: AgentConnector): this {
    this.v1 = agent;
    return this;
  }

  /**
   * Configures the experimental draft ACP v2 agent implementation.
   *
   * @experimental
   */
  withV2(agent: AgentConnector): this {
    this.v2 = agent;
    return this;
  }

  /**
   * Routes one ACP transport connection.
   *
   * The returned `closed` always resolves once the routed connection ends,
   * including when the client leaves before `initialize` or routing fails.
   * When a repeated `initialize` moves the connection to the other
   * implementation, closing the previous one does not resolve `closed`.
   *
   * With `deferConnectHandlers`, implementation connect handlers wait until
   * `startConnectHandlers()` is called. After that, an implementation the
   * router connects to for a repeated `initialize` starts its handlers right
   * away.
   */
  connect(
    stream: Stream,
    options: AgentConnectOptions = {},
  ): AgentConnectionLifecycle & { readonly closed: Promise<void> } {
    return new RoutedAgentConnection(
      stream,
      options.deferConnectHandlers !== true,
      (message) => this.routeInitialize(message),
    );
  }

  /**
   * Decides what to do with a message that arrives before the first
   * `initialize` is routed, or with a repeated `initialize`. A valid
   * `initialize` goes to an implementation, notifications and responses are
   * ignored, and anything else is rejected.
   */
  private routeInitialize(message: unknown): RoutingDecision {
    if (Array.isArray(message)) {
      // ACP does not use JSON-RPC batches on any version.
      return {
        reject: {
          id: null,
          error: RequestError.invalidRequest(
            undefined,
            "JSON-RPC batches are not supported",
          ),
        },
      };
    }
    // Notifications before initialization are ignored, and nothing is
    // awaiting a response yet.
    if (isNotificationMessage(message) || isResponseShapedMessage(message)) {
      return { reject: undefined };
    }
    if (!isRequestMessage(message)) {
      return {
        reject: {
          id: null,
          error: RequestError.invalidRequest(
            "first ACP message must be an initialize request",
          ),
        },
      };
    }
    if (message.method !== INITIALIZE_METHOD) {
      return {
        reject: {
          id: message.id,
          error: RequestError.invalidRequest(
            "first ACP request must be initialize",
          ),
        },
      };
    }
    if (!isJsonObject(message.params)) {
      return { reject: { id: message.id, error: invalidProtocolVersion() } };
    }

    const requested = message.params["protocolVersion"];
    if (!isProtocolVersion(requested)) {
      return { reject: { id: message.id, error: invalidProtocolVersion() } };
    }

    const selected = this.selectProtocol(requested);
    if (!selected) {
      return {
        reject: {
          id: message.id,
          error: RequestError.unsupportedProtocolVersion(requested, [
            ...(this.v1 ? [PROTOCOL_V1] : []),
            ...(this.v2 ? [PROTOCOL_V2] : []),
          ]),
        },
      };
    }

    if (selected === PROTOCOL_V2 && !isV2RequestId(message.id)) {
      return {
        reject: {
          id: null,
          error: RequestError.invalidRequest(undefined, INVALID_V2_REQUEST_ID),
        },
      };
    }

    try {
      const params = rewriteInitializeParams(
        message.params,
        requested,
        selected,
      );
      // `selectProtocol` only returns a configured version.
      const agent = selected === PROTOCOL_V2 ? this.v2! : this.v1!;
      return { agent, initialize: { ...message, params } };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return {
        reject: {
          id: message.id,
          error: RequestError.invalidParams(
            `invalid initialize params: ${detail}`,
          ),
        },
      };
    }
  }

  private selectProtocol(requested: number): AgentProtocol | undefined {
    if (this.v1 && !this.v2) {
      return PROTOCOL_V1;
    }
    if (this.v2 && requested >= PROTOCOL_V2) {
      return PROTOCOL_V2;
    }
    if (this.v1 && requested >= PROTOCOL_V1) {
      return PROTOCOL_V1;
    }
    return undefined;
  }
}

/**
 * Creates an empty agent protocol router with experimental ACP v2 support.
 *
 * @experimental
 */
export function agentProtocolRouter(): AgentProtocolRouter {
  return new AgentProtocolRouter();
}

/** A connection the router opened to one implementation. */
type Route = {
  readonly agent: AgentConnector;
  /** Writes client messages to the implementation. */
  readonly input: WritableStreamDefaultWriter<AnyMessage>;
  connection?: AgentConnectionLifecycle;
  /**
   * Whether the router has stopped using this route. Its input is closed and
   * its output is dropped.
   */
  retired: boolean;
};

/**
 * Routes the messages of one client connection.
 *
 * Messages go to the active route. While a repeated `initialize` for the
 * other version is pending, they go to the candidate route handling it, and
 * the active route stays open in case the candidate fails.
 */
class RoutedAgentConnection implements AgentConnectionLifecycle {
  readonly closed: Promise<void>;

  /** Resolves `closed`. */
  private finish: () => void = () => {};
  private readonly reader: ReadableStreamDefaultReader<AnyMessage>;
  private readonly writer: WritableStreamDefaultWriter<AnyMessage>;
  private active?: Route;
  private candidate?: Route;
  /** The forwarded `initialize` whose response the client is waiting for. */
  private pending?: { readonly route: Route; readonly id: JsonRpcId };
  /** Whether an `initialize` has succeeded. */
  private initialized = false;
  /**
   * Whether the client sent a request other than `initialize` after one
   * succeeded, which ends repeats.
   */
  private otherRequestSeen = false;

  constructor(
    stream: Stream,
    private startRequested: boolean,
    private readonly routeInitialize: (message: unknown) => RoutingDecision,
  ) {
    this.closed = new Promise((resolve) => {
      this.finish = resolve;
    });
    this.reader = stream.readable.getReader();
    this.writer = stream.writable.getWriter();
    void this.run();
  }

  startConnectHandlers(): void {
    if (this.startRequested) {
      return;
    }
    this.startRequested = true;
    for (const route of [this.active, this.candidate]) {
      route?.connection?.startConnectHandlers?.();
    }
  }

  private async run(): Promise<void> {
    try {
      for (;;) {
        let next: ReadableStreamReadResult<AnyMessage>;
        try {
          next = await this.reader.read();
        } catch (error) {
          if (!this.active) {
            throw error;
          }
          this.endInputs(error);
          return;
        }

        if (next.done) {
          if (this.active) {
            this.endInputs();
          } else {
            await this.writer.close();
          }
          return;
        }

        await this.receive(next.value);
      }
    } catch (error) {
      this.endInputs(error);
      await this.reader.cancel(error).catch(() => {});
      // The connection is already failing, so a failed abort is ignored.
      await this.writer.abort(error).catch(() => {});
    } finally {
      this.finish();
      this.reader.releaseLock();
    }
  }

  private async receive(message: AnyMessage): Promise<void> {
    let route = this.candidate ?? this.active;
    if (!route || this.shouldNegotiate(message)) {
      const routed = this.routeInitialize(message);
      if ("reject" in routed) {
        // A message that does not initialize the connection leaves it as it
        // was: the client may send `initialize` again.
        if (routed.reject) {
          await this.writer.write({
            jsonrpc: "2.0",
            id: routed.reject.id,
            error: errorResponse(routed.reject.error),
          });
        }
        return;
      }

      message = routed.initialize;
      if (this.active?.agent === routed.agent) {
        route = this.active;
      } else {
        route = this.openRoute(routed.agent);
        if (this.active) {
          this.candidate = route;
        } else {
          this.active = route;
        }
      }
      this.pending = { route, id: routed.initialize.id };
    }
    // The write resolves once the implementation reads the message, so the
    // router never reads the client faster than the implementation does.
    await route.input.write(message).catch(() => {});
  }

  /**
   * Returns whether the router should negotiate `message` as a repeated
   * `initialize` instead of forwarding it. Also records a request that ends
   * repeats.
   */
  private shouldNegotiate(message: AnyMessage): boolean {
    if (this.otherRequestSeen || !isRequestMessage(message)) {
      return false;
    }
    if (message.method !== INITIALIZE_METHOD) {
      // Requests sent before an `initialize` succeeded do not count.
      this.otherRequestSeen = this.initialized;
      return false;
    }
    // A repeat sent before the previous response goes to the implementation
    // handling the previous `initialize`.
    return this.pending === undefined;
  }

  /** Connects `agent` with its own input and output. */
  private openRoute(agent: AgentConnector): Route {
    const inbound = new TransformStream<AnyMessage, AnyMessage>();
    const route: Route = {
      agent,
      input: inbound.writable.getWriter(),
      retired: false,
    };
    // An implementation cancels its input when it closes, which ends the
    // client connection.
    void route.input.closed.catch((reason: unknown) => {
      if (!route.retired) {
        this.endInputs();
        void this.reader.cancel(reason).catch(() => {});
        this.finish();
      }
    });

    const output = new WritableStream<AnyMessage>({
      write: (message) => {
        if (!route.retired) {
          this.trackInitializeResponse(route, message);
          return this.writer.write(message);
        }
      },
      close: () => (route.retired ? undefined : this.writer.close()),
      abort: (reason) =>
        route.retired ? undefined : this.writer.abort(reason),
    });
    const connection = agent.connect(
      { readable: inbound.readable, writable: output },
      { deferConnectHandlers: true },
    ) as AgentConnectionLifecycle | undefined;
    route.connection = connection;
    if (this.startRequested) {
      connection?.startConnectHandlers?.();
    }
    const onClosed = () => {
      if (!route.retired) {
        this.finish();
      }
    };
    void connection?.closed?.then(onClosed, onClosed);
    return route;
  }

  /**
   * Applies the result of the pending `initialize` when the implementation
   * sends its response. This runs before the client receives the response,
   * so the client's next message is routed with the result in effect.
   */
  private trackInitializeResponse(route: Route, message: AnyMessage): void {
    const pending = this.pending;
    if (
      pending?.route !== route ||
      !isResponseMessage(message) ||
      message.id !== pending.id
    ) {
      return;
    }

    this.pending = undefined;
    const succeeded = "result" in message;
    this.initialized ||= succeeded;
    if (route !== this.candidate) {
      return;
    }

    this.candidate = undefined;
    if (succeeded) {
      this.retire(this.active!);
      this.active = route;
    } else {
      this.retire(route);
    }
  }

  /** Stops using `route` and closes its input. */
  private retire(route: Route): void {
    route.retired = true;
    void route.input.close().catch(() => {});
  }

  /** Closes the input of each route in use, or errors it with `error`. */
  private endInputs(error?: unknown): void {
    for (const route of [this.active, this.candidate]) {
      if (route) {
        const ended =
          error === undefined ? route.input.close() : route.input.abort(error);
        void ended.catch(() => {});
      }
    }
  }
}

function errorResponse(error: RequestError): ErrorResponse {
  return {
    code: error.code,
    message: error.message,
    ...(error.data === undefined ? {} : { data: error.data }),
  };
}

function invalidProtocolVersion(): RequestError {
  return RequestError.invalidParams(
    "initialize.protocolVersion must be a valid ACP protocol version",
  );
}

function isProtocolVersion(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_PROTOCOL_VERSION
  );
}

function rewriteInitializeParams(
  params: JsonObject,
  requested: number,
  selected: AgentProtocol,
): JsonObject {
  if (selected === PROTOCOL_V1) {
    if (requested < PROTOCOL_V2) {
      return normalizeInitialize(
        zV1InitializeRequest.parse(params),
        PROTOCOL_V1,
      );
    }
    const { request, hasInfo } = parseNewerV2Initialize(params);
    return v2InitializeToV1(request, hasInfo);
  }
  return normalizeInitialize(
    requested > PROTOCOL_V2
      ? parseNewerV2Initialize(params).request
      : zV2InitializeRequest.parse(params),
    PROTOCOL_V2,
  );
}

/**
 * Parses a v2-shaped initialize written for a version newer than the selected
 * one, keeping what parses. The generated schema already drops malformed
 * capabilities and `_meta`; only the required `info` needs a substitute.
 */
function parseNewerV2Initialize(params: JsonObject): {
  request: V2InitializeRequest;
  hasInfo: boolean;
} {
  const info = zV2Implementation.safeParse(params["info"]);
  return {
    request: zV2InitializeRequest.parse({
      ...params,
      info: info.success ? params["info"] : UNKNOWN_IMPLEMENTATION,
    }),
    hasInfo: info.success,
  };
}

function normalizeInitialize(
  initialize: object,
  protocolVersion: AgentProtocol,
): JsonObject {
  return canonicalJsonObject({ ...initialize, protocolVersion });
}

function v2InitializeToV1(
  initialize: V2InitializeRequest,
  hasInfo: boolean,
): JsonObject {
  return canonicalJsonObject({
    protocolVersion: PROTOCOL_V1,
    clientCapabilities: v2ClientCapabilitiesToV1(initialize.capabilities),
    clientInfo: hasInfo ? initialize.info : undefined,
    _meta: initialize._meta,
  });
}

function v2ClientCapabilitiesToV1(
  capabilities: V2ClientCapabilities | undefined,
): V1ClientCapabilities {
  const result: V1ClientCapabilities = {
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false,
    session: { configOptions: { boolean: {} } },
    plan: {},
    auth: v2ClientAuthCapabilitiesToV1(capabilities?.auth),
  };

  if (capabilities?.elicitation != null) {
    result.elicitation = capabilities.elicitation;
  }
  if (capabilities?._meta != null) {
    result._meta = capabilities._meta;
  }
  return result;
}

function v2ClientAuthCapabilitiesToV1(
  capabilities: V2ClientAuthCapabilities | null | undefined,
): NonNullable<V1ClientCapabilities["auth"]> {
  // v1 advertises terminal auth as a boolean, so `terminal._meta` has no v1
  // representation and is dropped like any other unparsable parameter.
  return {
    terminal: capabilities?.terminal != null,
    ...(capabilities?._meta == null ? {} : { _meta: capabilities._meta }),
  };
}

/** Mirrors serde's canonical output for the initialize schema. */
function canonicalJsonObject(value: object): JsonObject {
  const result: JsonObject = {};
  for (const [key, member] of Object.entries(value)) {
    if (member == null) {
      continue;
    }
    if (key === "_meta") {
      result[key] = member;
      continue;
    }
    if (Array.isArray(member)) {
      if (member.length > 0) {
        result[key] = member.map(canonicalJsonValue);
      }
      continue;
    }
    result[key] = isJsonObject(member) ? canonicalJsonObject(member) : member;
  }
  return result;
}

function canonicalJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalJsonValue);
  }
  return isJsonObject(value) ? canonicalJsonObject(value) : value;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
