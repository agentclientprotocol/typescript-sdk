import { Handled } from "./jsonrpc.js";
import type {
  ConnectionBuilder,
  ConnectionContext,
  JsonRpcId,
  MaybePromise,
  RequestResponder,
} from "./jsonrpc.js";

/**
 * Parser used by custom methods to validate or transform raw JSON-RPC params.
 *
 * A Zod schema can be passed directly because schemas expose a compatible
 * `parse(...)` method. When a request fails to parse, the peer receives an
 * "Invalid params" error that lists the schema's issues. With more than 100
 * issues, the error gives only their number and the first message.
 */
export type ParamsParser<Params> =
  | {
      /**
       * Parses raw JSON-RPC params into the handler's typed params.
       */
      parse: (params: unknown) => Params;
    }
  | ((params: unknown) => Params);

export function parseParams<Params>(
  parser: ParamsParser<Params> | undefined,
  params: unknown,
): Params {
  if (!parser) {
    return params as Params;
  }

  if (typeof parser === "function") {
    return parser(params);
  }

  return parser.parse(params);
}

/**
 * Creates a params parser that two handlers of the same message can share,
 * so the message is parsed only once.
 *
 * The handler that runs first calls `parseAndShare`. A typed handler later in
 * the chain uses `parse`, which returns the shared result instead of parsing
 * the params again. Results are stored per params object.
 *
 * Call `parseAndShare` for every message, not only the first time a params
 * object is seen. A peer on an in-memory stream can send the same object
 * again after changing it, and parsing it each time keeps the shared result
 * up to date.
 */
export function sharedParamsParser<Params>(parser: {
  parse(params: unknown): Params;
}) {
  const results = new WeakMap<object, Params>();
  return {
    /** Parses the params and shares the result with `parse`. */
    parseAndShare(params: unknown): Params {
      const result = parser.parse(params);
      results.set(params as object, result);
      return result;
    },
    /**
     * Returns the result shared for the params, or parses them when there is
     * none.
     */
    parse(params: unknown): Params {
      return results.get(params as object) ?? parser.parse(params);
    },
  };
}

type MethodSpec<Params> = {
  method: string;
  params?: ParamsParser<Params>;
};

export function registerAppRequest<Params, HandlerResponse, Response, Context>(
  builder: ConnectionBuilder,
  spec: MethodSpec<Params>,
  context: (
    params: Params,
    cx: ConnectionContext,
    signal: AbortSignal,
    requestId: JsonRpcId,
    method: string,
  ) => Context,
  handler: (context: Context) => MaybePromise<HandlerResponse>,
  serializeResponse?: (response: HandlerResponse) => Response,
  lifecycle?: {
    /**
     * Runs after the response is validated and before it is sent, so state it
     * records is in place before the peer can react to the response.
     */
    beforeResponse(
      params: Params,
      response: Response,
      cx: ConnectionContext,
    ): void;
    onError(cx: ConnectionContext, error: unknown): void;
  },
): void {
  const handle = async (
    params: Params,
    responder: RequestResponder<Response>,
    cx: ConnectionContext,
    method: string,
  ) => {
    try {
      const response = await handler(
        context(params, cx, responder.signal, responder.id, method),
      );
      const sentResponse = serializeResponse
        ? serializeResponse(response)
        : (response as unknown as Response);
      lifecycle?.beforeResponse(params, sentResponse, cx);
      await responder.respond(sentResponse);
    } catch (error) {
      lifecycle?.onError(cx, error);
      throw error;
    }
  };
  if (spec.method === "*") {
    builder.withFallbackHandler({
      handleMessage: async (message, cx) => {
        if (message.kind !== "request") return Handled.no(message);
        await handle(
          message.params as Params,
          message.responder as RequestResponder<Response>,
          cx,
          message.method,
        );
        return Handled.yes();
      },
    });
  } else {
    builder.onReceiveRequest<Params, Response>(
      spec.method,
      (params) => parseParams(spec.params, params),
      (params, responder, cx) => handle(params, responder, cx, spec.method),
    );
  }
}

export function registerAppNotification<Params, Context>(
  builder: ConnectionBuilder,
  spec: MethodSpec<Params>,
  context: (
    params: Params,
    cx: ConnectionContext,
    signal: AbortSignal,
    method: string,
  ) => Context,
  handler: (context: Context) => MaybePromise<void>,
): void {
  if (spec.method === "*") {
    builder.withFallbackHandler({
      handleMessage: async (message, cx) => {
        if (message.kind !== "notification") return Handled.no(message);
        await handler(
          context(message.params as Params, cx, cx.signal, message.method),
        );
        return Handled.yes();
      },
    });
  } else {
    builder.onReceiveNotification(
      spec.method,
      (params) => parseParams(spec.params, params),
      (params, cx) => handler(context(params, cx, cx.signal, spec.method)),
    );
  }
}
