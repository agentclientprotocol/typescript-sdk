import { AGENT_METHODS } from "../v1/unstable/schema/index.js";
import { AGENT_METHODS as V2_AGENT_METHODS } from "../v2/unstable/schema/index.js";
import { isRecord, isResponseMessage } from "../core/jsonrpc.js";
import type { AnyMessage, AnyRequest } from "../core/jsonrpc.js";

export const HEADER_CONNECTION_ID = "Acp-Connection-Id";
export const HEADER_SESSION_ID = "Acp-Session-Id";
export const EVENT_STREAM_MIME_TYPE = "text/event-stream";
export const JSON_MIME_TYPE = "application/json";

// Methods that need a session ID, sent as the `Acp-Session-Id` header or as
// `params.sessionId`. These are the Agent methods whose params require
// `sessionId` in v1 or v2. `session/options` is not one of them, because its
// `sessionId` is optional.
const SESSION_SCOPED_METHODS = new Set<string>([
  AGENT_METHODS.session_archive,
  AGENT_METHODS.session_cancel,
  AGENT_METHODS.session_close,
  AGENT_METHODS.session_delete,
  AGENT_METHODS.session_fork,
  AGENT_METHODS.session_load,
  AGENT_METHODS.session_prompt,
  AGENT_METHODS.session_resume,
  AGENT_METHODS.session_set_config_option,
  AGENT_METHODS.session_set_mode,
  AGENT_METHODS.session_set_title,
  AGENT_METHODS.session_status,
  AGENT_METHODS.session_unarchive,
  V2_AGENT_METHODS.session_rewind,
  V2_AGENT_METHODS.terminal_cancel,
  V2_AGENT_METHODS.tool_call_cancel,
]);

export function methodRequiresSessionHeader(method: string): boolean {
  return SESSION_SCOPED_METHODS.has(method);
}

export function sessionIdFromParams(params: unknown): string | undefined {
  if (!isRecord(params)) {
    return undefined;
  }

  const sessionId = params["sessionId"];
  return typeof sessionId === "string" ? sessionId : undefined;
}

export function sessionIdFromMessageParams(
  message: AnyMessage,
): string | undefined {
  return "method" in message ? sessionIdFromParams(message.params) : undefined;
}

export function sessionIdFromResponseResult(
  message: AnyMessage,
): string | undefined {
  if (!isResponseMessage(message) || !("result" in message)) {
    return undefined;
  }

  if (!isRecord(message.result)) {
    return undefined;
  }

  const sessionId = message.result["sessionId"];
  return typeof sessionId === "string" ? sessionId : undefined;
}

export function isInitializeRequest(msg: AnyMessage): msg is AnyRequest {
  return (
    msg.jsonrpc === "2.0" &&
    "id" in msg &&
    "method" in msg &&
    msg.method === AGENT_METHODS.initialize
  );
}

export function messageIdKey(
  id: string | number | null | undefined,
): string | undefined {
  if (typeof id === "string") {
    return `string:${id}`;
  }

  if (typeof id === "number") {
    return `number:${id}`;
  }

  if (id === null) {
    return "null";
  }

  return undefined;
}
