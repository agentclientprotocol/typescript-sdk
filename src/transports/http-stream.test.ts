import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PROTOCOL_VERSION,
  agent as createAgentApp,
  client as createClientApp,
  methods,
} from "../v1/stable/acp.js";
import { MemoryAcpCookieStore, createHttpStream } from "./http-stream.js";
import {
  EVENT_STREAM_MIME_TYPE,
  HEADER_CONNECTION_ID,
  HEADER_SESSION_ID,
  JSON_MIME_TYPE,
} from "./protocol.js";
import { serializeSseEvent } from "./sse.js";
import { createTestAgentApp } from "../test-support/test-agent.js";
import { startTestServer } from "../test-support/test-http-server.js";

import type {
  ClientApp,
  RequestPermissionRequest,
  SessionNotification,
} from "../v1/stable/acp.js";
import { ConnectionBuilder } from "../core/jsonrpc.js";
import type { AnyMessage } from "../core/jsonrpc.js";

const initializeRequest = {
  jsonrpc: "2.0",
  id: 0,
  method: "initialize",
  params: {
    protocolVersion: PROTOCOL_VERSION,
    clientCapabilities: {},
  },
} satisfies AnyMessage;

const initializeResponse = {
  jsonrpc: "2.0",
  id: 0,
  result: {
    protocolVersion: PROTOCOL_VERSION,
    agentCapabilities: {
      loadSession: false,
    },
  },
} satisfies AnyMessage;

const sessionNewResponse = {
  jsonrpc: "2.0",
  id: 1,
  result: {
    sessionId: "session-1",
  },
} satisfies AnyMessage;

const sessionNewRequest = {
  jsonrpc: "2.0",
  id: 1,
  method: "session/new",
  params: {
    cwd: "/tmp",
    mcpServers: [],
  },
} satisfies AnyMessage;

const promptRequest = {
  jsonrpc: "2.0",
  id: 2,
  method: "session/prompt",
  params: {
    sessionId: "session-1",
    prompt: [{ type: "text", text: "Hello" }],
  },
} satisfies AnyMessage;

const loadSessionRequest = {
  jsonrpc: "2.0",
  id: 3,
  method: "session/load",
  params: {
    cwd: "/tmp",
    mcpServers: [],
    sessionId: "existing-session",
  },
} satisfies AnyMessage;

const permissionRequest = {
  jsonrpc: "2.0",
  id: 99,
  method: "session/request_permission",
  params: {
    sessionId: "session-1",
    toolCall: {
      toolCallId: "permission-tool",
      title: "Permission tool",
    },
    options: [
      {
        kind: "allow_once",
        name: "Allow once",
        optionId: "allow",
      },
    ],
  },
} satisfies AnyMessage;

const permissionResponse = {
  jsonrpc: "2.0",
  id: 99,
  result: {
    outcome: {
      outcome: "selected",
      optionId: "allow",
    },
  },
} satisfies AnyMessage;

const connectionScopedServerRequest = {
  jsonrpc: "2.0",
  id: 99,
  method: "connection/example",
  params: {},
} satisfies AnyMessage;

const secondSessionNewResponse = {
  jsonrpc: "2.0",
  id: 10,
  result: {
    sessionId: "session-2",
  },
} satisfies AnyMessage;

const sessionCancelNotification = {
  jsonrpc: "2.0",
  method: "session/cancel",
  params: { sessionId: "session-1" },
} satisfies AnyMessage;

const sessionUpdateNotification = {
  jsonrpc: "2.0",
  method: "session/update",
  params: {
    sessionId: "session-1",
    update: {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Hello" },
    },
  },
} satisfies AnyMessage;

function secondSessionPrompt(id: number): AnyMessage {
  return {
    ...promptRequest,
    id,
    params: { ...promptRequest.params, sessionId: "session-2" },
  };
}

describe("createHttpStream", () => {
  // A test that times out skips its `finally`, so fake timers would leak.
  afterEach(() => {
    vi.useRealTimers();
  });

  it("posts initialize with custom headers, opens connection SSE, and emits the initialize response", async () => {
    const controlledFetch = createControlledFetch();
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
      headers: {
        Authorization: "Bearer token",
        "X-Test-Header": "phase-5",
      },
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);

      expect(await readMessage(reader)).toEqual(initializeResponse);
      expect(controlledFetch.requests).toHaveLength(2);

      const initializePost = requestAt(controlledFetch.requests, 0);
      expect(initializePost.url).toBe("https://agent.example/acp");
      expect(initializePost.method).toBe("POST");
      expect(initializePost.headers.get("Authorization")).toBe("Bearer token");
      expect(initializePost.headers.get("X-Test-Header")).toBe("phase-5");
      expect(initializePost.headers.get("Content-Type")).toBe(JSON_MIME_TYPE);
      expect(initializePost.headers.get(HEADER_CONNECTION_ID)).toBeNull();
      expect(JSON.parse(initializePost.body)).toEqual(initializeRequest);

      const connectionGet = requestAt(controlledFetch.requests, 1);
      expect(connectionGet.method).toBe("GET");
      expect(connectionGet.headers.get("Authorization")).toBe("Bearer token");
      expect(connectionGet.headers.get("Accept")).toBe(EVENT_STREAM_MIME_TYPE);
      expect(connectionGet.headers.get(HEADER_CONNECTION_ID)).toBe(
        "connection-1",
      );
      expect(connectionGet.headers.get(HEADER_SESSION_ID)).toBeNull();
    } finally {
      reader.releaseLock();
      writer.releaseLock();
      await stream.writable.close();
    }
  });

  it("can send initialize again when a rejection created no connection", async () => {
    const initializeError = {
      jsonrpc: "2.0",
      id: initializeRequest.id,
      error: { code: -32602, message: "Invalid params" },
    };
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: vi
        .fn(createControlledFetch().fetch)
        .mockResolvedValueOnce(Response.json(initializeError)),
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      expect(await readMessage(reader)).toEqual(initializeError);

      await writer.write(initializeRequest);
      expect(await readMessage(reader)).toEqual(initializeResponse);
    } finally {
      reader.releaseLock();
      writer.releaseLock();
      await closeStream(stream);
    }
  });

  it("errors and clears local resources when initialize POST fails", async () => {
    const clearSpy = vi.spyOn(MemoryAcpCookieStore.prototype, "clear");
    const controlledFetch = createControlledFetch({
      initializeCookies: ["transport=alpha; Path=/"],
      initializeStatus: 401,
      initializeBody: "expired",
    });
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await expect(writer.write(initializeRequest)).rejects.toThrow(
        "ACP initialize failed: 401",
      );
      expect(controlledFetch.requests).toHaveLength(1);
      await flushMicrotasks();
      expect(clearSpy).toHaveBeenCalledTimes(1);
      await expect(reader.read()).rejects.toThrow("ACP initialize failed");
    } finally {
      clearSpy.mockRestore();
      reader.releaseLock();
      writer.releaseLock();
      await closeStream(stream);
    }
  });

  it("aborts and deletes late initialize connections when canceled during initialize POST", async () => {
    const clearSpy = vi.spyOn(MemoryAcpCookieStore.prototype, "clear");
    const initializeResponseDeferred = createDeferred<Response>();
    const requests: Array<{
      readonly method: string;
      readonly headers: Headers;
      readonly signal: AbortSignal | null | undefined;
    }> = [];
    const fetch: typeof globalThis.fetch = async (_input, init) => {
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      requests.push({
        method,
        headers,
        signal: init?.signal,
      });

      if (method === "POST" && !headers.has(HEADER_CONNECTION_ID)) {
        return await initializeResponseDeferred.promise;
      }

      if (method === "DELETE") {
        return new Response(null, { status: 202 });
      }

      throw new Error(`Unexpected ${method} request`);
    };
    const stream = createHttpStream("https://agent.example/acp", { fetch });
    const writer = stream.writable.getWriter();

    try {
      const write = writer.write(initializeRequest);
      await flushMicrotasks();
      expect(requests).toHaveLength(1);
      expect(requests[0].signal?.aborted).toBe(false);

      stream.readable.cancel().catch(() => undefined);
      await flushMicrotasks();

      expect(requests[0].signal?.aborted).toBe(true);
      initializeResponseDeferred.resolve(
        jsonResponse(initializeResponse, 200, {
          [HEADER_CONNECTION_ID]: "connection-1",
          ...setCookieResponseHeaders(["transport=alpha; Path=/"]),
        }),
      );

      await expect(write).rejects.toThrow("ACP HTTP stream is closed");

      expect(requests).toHaveLength(2);
      expect(requests[1].method).toBe("DELETE");
      expect(requests[1].headers.get(HEADER_CONNECTION_ID)).toBe(
        "connection-1",
      );
      expect(requests[1].headers.get("Cookie")).toBe("transport=alpha");
      expect(clearSpy).toHaveBeenCalledTimes(2);
    } finally {
      clearSpy.mockRestore();
      writer.releaseLock();
      await closeStream(stream);
    }
  });

  it("deletes the initialized connection when the initialize body is not a response", async () => {
    const clearSpy = vi.spyOn(MemoryAcpCookieStore.prototype, "clear");
    const controlledFetch = createControlledFetch({
      initializeCookies: ["transport=alpha; Path=/"],
      initializeResponse: {
        jsonrpc: "2.0",
        id: 0,
        method: "session/new",
        params: {},
      },
    });
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await expect(writer.write(initializeRequest)).rejects.toThrow(
        "ACP initialize response was not a JSON-RPC response",
      );
      const deleteRequest = requestAt(controlledFetch.requests, 1);
      expect(deleteRequest.method).toBe("DELETE");
      expect(deleteRequest.headers.get(HEADER_CONNECTION_ID)).toBe(
        "connection-1",
      );
      expect(deleteRequest.headers.get("Cookie")).toBe("transport=alpha");
      expect(controlledFetch.sseRequests).toHaveLength(0);
      await flushMicrotasks();
      expect(clearSpy).toHaveBeenCalledTimes(1);
      await expect(reader.read()).rejects.toThrow(
        "ACP initialize response was not a JSON-RPC response",
      );
    } finally {
      clearSpy.mockRestore();
      reader.releaseLock();
      writer.releaseLock();
      await closeStream(stream);
    }
  });

  it("deletes the initialized connection when the initialize response id does not match", async () => {
    const clearSpy = vi.spyOn(MemoryAcpCookieStore.prototype, "clear");
    const controlledFetch = createControlledFetch({
      initializeCookies: ["transport=alpha; Path=/"],
      initializeResponse: {
        ...initializeResponse,
        id: 999,
      },
    });
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await expect(writer.write(initializeRequest)).rejects.toThrow(
        "ACP initialize response id did not match initialize request",
      );
      const deleteRequest = requestAt(controlledFetch.requests, 1);
      expect(deleteRequest.method).toBe("DELETE");
      expect(deleteRequest.headers.get(HEADER_CONNECTION_ID)).toBe(
        "connection-1",
      );
      expect(deleteRequest.headers.get("Cookie")).toBe("transport=alpha");
      expect(controlledFetch.sseRequests).toHaveLength(0);
      await flushMicrotasks();
      expect(clearSpy).toHaveBeenCalledTimes(1);
      await expect(reader.read()).rejects.toThrow(
        "ACP initialize response id did not match initialize request",
      );
    } finally {
      clearSpy.mockRestore();
      reader.releaseLock();
      writer.releaseLock();
      await closeStream(stream);
    }
  });

  it("opens session SSE after session creation and includes the session header on session-scoped POSTs", async () => {
    const controlledFetch = createControlledFetch();
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);
      await controlledFetch.sendSse(0, sessionNewResponse);

      expect(await readMessage(reader)).toEqual(sessionNewResponse);
      expect(controlledFetch.requests).toHaveLength(3);

      const sessionGet = requestAt(controlledFetch.requests, 2);
      expect(sessionGet.method).toBe("GET");
      expect(sessionGet.headers.get(HEADER_CONNECTION_ID)).toBe("connection-1");
      expect(sessionGet.headers.get(HEADER_SESSION_ID)).toBe("session-1");

      await writer.write(promptRequest);
      await waitForRequests(controlledFetch.requests, 4);

      const promptPost = requestAt(controlledFetch.requests, 3);
      expect(promptPost.method).toBe("POST");
      expect(promptPost.headers.get(HEADER_CONNECTION_ID)).toBe("connection-1");
      expect(promptPost.headers.get(HEADER_SESSION_ID)).toBe("session-1");
      expect(JSON.parse(promptPost.body)).toEqual(promptRequest);
    } finally {
      reader.releaseLock();
      writer.releaseLock();
      await stream.writable.close();
    }
  });

  it("skips JSON arrays received over SSE as malformed messages", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const controlledFetch = createControlledFetch();
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);
      await controlledFetch.sendSse(0, sessionNewResponse);
      await readMessage(reader);

      await controlledFetch.sendSse(1, [
        permissionRequest,
      ] as unknown as AnyMessage);
      await controlledFetch.sendSse(1, permissionRequest);

      await expect(readMessage(reader)).resolves.toEqual(permissionRequest);
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      warn.mockRestore();
      reader.releaseLock();
      writer.releaseLock();
      await closeStream(stream);
    }
  });
  it("errors the stream when the connection SSE closes cleanly", async () => {
    const controlledFetch = createControlledFetch();
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);
      await controlledFetch.closeSse(0);

      await expect(reader.read()).rejects.toThrow(
        "ACP connection SSE stream closed",
      );
    } finally {
      reader.releaseLock();
      writer.releaseLock();
      await closeStream(stream);
    }
  });

  it("delivers the messages received before the connection SSE closed, then the error", async () => {
    const controlledFetch = createControlledFetch();
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();
    const updates = [1, 2].map((index) => ({
      jsonrpc: "2.0" as const,
      method: "example/update",
      params: { index },
    }));

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);
      for (const update of updates) {
        await controlledFetch.sendSse(0, update);
      }
      await controlledFetch.closeSse(0);

      for (const update of updates) {
        expect(await readMessage(reader)).toEqual(update);
      }
      await expect(reader.read()).rejects.toThrow(
        "ACP connection SSE stream closed",
      );
    } finally {
      reader.releaseLock();
      writer.releaseLock();
      await closeStream(stream);
    }
  });

  it("waits for a reopened session SSE before posting session-scoped messages", async () => {
    const reopenedSessionSseResponse = createDeferred<void>();
    const controlledFetch = createControlledFetch({
      sseResponseDelays: new Map([[2, reopenedSessionSseResponse.promise]]),
    });
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);
      await controlledFetch.sendSse(0, sessionNewResponse);
      await readMessage(reader);
      await controlledFetch.closeSse(1);
      await flushMicrotasks();
      await writer.write(promptRequest);
      await waitForRequests(controlledFetch.requests, 4);
      await nextTask();

      const reopenedSessionGet = requestAt(controlledFetch.requests, 3);
      expect(reopenedSessionGet.method).toBe("GET");
      expect(reopenedSessionGet.headers.get(HEADER_CONNECTION_ID)).toBe(
        "connection-1",
      );
      expect(reopenedSessionGet.headers.get(HEADER_SESSION_ID)).toBe(
        "session-1",
      );
      expect(controlledFetch.requests).toHaveLength(4);

      reopenedSessionSseResponse.resolve();
      await waitForRequests(controlledFetch.requests, 5);

      const promptPost = requestAt(controlledFetch.requests, 4);
      expect(promptPost.method).toBe("POST");
      expect(promptPost.headers.get(HEADER_SESSION_ID)).toBe("session-1");
    } finally {
      reader.releaseLock();
      writer.releaseLock();
      await closeStream(stream);
    }
  });

  it("fails pending session requests without closing the transport when a session SSE closes", async () => {
    const controlledFetch = createControlledFetch();
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);
      await controlledFetch.sendSse(0, sessionNewResponse);
      await readMessage(reader);
      await writer.write(promptRequest);
      await waitForRequests(controlledFetch.requests, 4);
      await nextTask();
      await controlledFetch.closeSse(1);

      expect(await readMessage(reader)).toEqual({
        jsonrpc: "2.0",
        id: 2,
        error: { code: -32603, message: "ACP session SSE stream closed" },
      });
      expect(sseAt(controlledFetch.sseRequests, 0).signal.aborted).toBe(false);
      expect(
        controlledFetch.requests.some((request) => request.method === "DELETE"),
      ).toBe(false);

      await writer.write({ ...promptRequest, id: 4 });
      await waitForRequests(controlledFetch.requests, 6);
      const reopenedSessionGet = requestAt(controlledFetch.requests, 4);
      expect(reopenedSessionGet.method).toBe("GET");
      expect(reopenedSessionGet.headers.get(HEADER_SESSION_ID)).toBe(
        "session-1",
      );
      expect(requestAt(controlledFetch.requests, 5).method).toBe("POST");
    } finally {
      reader.releaseLock();
      writer.releaseLock();
      await closeStream(stream);
    }
  });

  it("opens session SSE before posting session/load for an existing session", async () => {
    const controlledFetch = createControlledFetch();
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);
      await writer.write(loadSessionRequest);
      await waitForRequests(controlledFetch.requests, 4);

      const sessionGet = requestAt(controlledFetch.requests, 2);
      const loadPost = requestAt(controlledFetch.requests, 3);

      expect(sessionGet.method).toBe("GET");
      expect(sessionGet.headers.get(HEADER_CONNECTION_ID)).toBe("connection-1");
      expect(sessionGet.headers.get(HEADER_SESSION_ID)).toBe(
        "existing-session",
      );
      expect(loadPost.method).toBe("POST");
      expect(loadPost.headers.get(HEADER_CONNECTION_ID)).toBe("connection-1");
      expect(loadPost.headers.get(HEADER_SESSION_ID)).toBe("existing-session");
    } finally {
      reader.releaseLock();
      writer.releaseLock();
      await stream.writable.close();
    }
  });

  it("includes the session header only on responses to session-scoped server requests", async () => {
    const controlledFetch = createControlledFetch();
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);
      await controlledFetch.sendSse(0, sessionNewResponse);
      await readMessage(reader);
      await controlledFetch.sendSse(1, permissionRequest);
      await readMessage(reader);
      await writer.write(permissionResponse);

      const responsePost = requestAt(controlledFetch.requests, 3);
      expect(responsePost.method).toBe("POST");
      expect(responsePost.headers.get(HEADER_CONNECTION_ID)).toBe(
        "connection-1",
      );
      expect(responsePost.headers.get(HEADER_SESSION_ID)).toBe("session-1");
      expect(JSON.parse(responsePost.body)).toEqual(permissionResponse);

      await controlledFetch.sendSse(0, connectionScopedServerRequest);
      await readMessage(reader);
      await writer.write(permissionResponse);

      const connectionResponsePost = requestAt(controlledFetch.requests, 4);
      expect(connectionResponsePost.method).toBe("POST");
      expect(connectionResponsePost.headers.get(HEADER_CONNECTION_ID)).toBe(
        "connection-1",
      );
      expect(connectionResponsePost.headers.get(HEADER_SESSION_ID)).toBeNull();
      expect(JSON.parse(connectionResponsePost.body)).toEqual(
        permissionResponse,
      );
    } finally {
      reader.releaseLock();
      writer.releaseLock();
      await stream.writable.close();
    }
  });

  it("fails only the conflicting session when its SSE stream returns 409", async () => {
    let rejectSecondSession = true;
    const controlledFetch = createControlledFetch({
      respond: (request) =>
        rejectSecondSession &&
        request.method === "GET" &&
        request.headers.get(HEADER_SESSION_ID) === "session-2"
          ? new Response(JSON.stringify({ code: "session_reload_required" }), {
              status: 409,
            })
          : undefined,
    });
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();
    const sessionGets = (sessionId: string) =>
      controlledFetch.requests.filter(
        (request) =>
          request.method === "GET" &&
          request.headers.get(HEADER_SESSION_ID) === sessionId,
      );

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);
      await controlledFetch.sendSse(0, sessionNewResponse);
      await readMessage(reader);
      await writer.write(promptRequest);

      await writer.write(secondSessionPrompt(5));
      expect(await readMessage(reader)).toEqual({
        jsonrpc: "2.0",
        id: 5,
        error: {
          code: -32603,
          message: expect.stringContaining("ACP SSE connection failed: 409"),
          data: { status: 409, body: { code: "session_reload_required" } },
        },
      });

      // The failure sticks without retrying the stream, and notifications
      // for the failed session are discarded rather than erroring the writer.
      await writer.write(secondSessionPrompt(6));
      expect(await readMessage(reader)).toMatchObject({
        id: 6,
        error: { data: { status: 409 } },
      });
      const requestCount = controlledFetch.requests.length;
      await writer.write({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: "session-2" },
      });
      await nextTask();
      expect(controlledFetch.requests).toHaveLength(requestCount);
      expect(sessionGets("session-2")).toHaveLength(1);

      // The shared connection and the other session keep working.
      expect(
        controlledFetch.requests.some((request) => request.method === "DELETE"),
      ).toBe(false);
      expect(sseAt(controlledFetch.sseRequests, 0).signal.aborted).toBe(false);
      expect(sseAt(controlledFetch.sseRequests, 1).signal.aborted).toBe(false);
      const promptResponse = {
        jsonrpc: "2.0",
        id: 2,
        result: { stopReason: "end_turn" },
      } satisfies AnyMessage;
      await controlledFetch.sendSse(1, promptResponse);
      expect(await readMessage(reader)).toEqual(promptResponse);

      // Reloading the session attaches a fresh stream before posting.
      rejectSecondSession = false;
      await writer.write({
        ...loadSessionRequest,
        id: 7,
        params: { ...loadSessionRequest.params, sessionId: "session-2" },
      });
      await waitForRequests(controlledFetch.requests, requestCount + 2);
      expect(sessionGets("session-2")).toHaveLength(2);
      const loadPost = requestAt(
        controlledFetch.requests,
        controlledFetch.requests.length - 1,
      );
      expect(loadPost.method).toBe("POST");
      expect(loadPost.headers.get(HEADER_SESSION_ID)).toBe("session-2");
      expect(JSON.parse(loadPost.body)).toMatchObject({ id: 7 });
    } finally {
      reader.releaseLock();
      writer.releaseLock();
      await closeStream(stream);
    }
  });

  it("fails the session and detaches its stream when a session POST returns 409", async () => {
    const controlledFetch = createControlledFetch({
      respond: (request) =>
        request.method === "POST" && JSON.parse(request.body).id === 4
          ? new Response("session_reload_required", { status: 409 })
          : undefined,
    });
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);
      await controlledFetch.sendSse(0, sessionNewResponse);
      await readMessage(reader);
      await writer.write(promptRequest);

      await writer.write({ ...promptRequest, id: 4 });
      expect(await readMessage(reader)).toMatchObject({
        id: 2,
        error: { data: { status: 409, body: "session_reload_required" } },
      });
      expect(await readMessage(reader)).toMatchObject({
        id: 4,
        error: { data: { status: 409, body: "session_reload_required" } },
      });

      await flushMicrotasks();
      expect(sseAt(controlledFetch.sseRequests, 0).signal.aborted).toBe(false);
      expect(sseAt(controlledFetch.sseRequests, 1).signal.aborted).toBe(true);
      expect(
        controlledFetch.requests.some((request) => request.method === "DELETE"),
      ).toBe(false);

      const requestCount = controlledFetch.requests.length;
      await writer.write({
        jsonrpc: "2.0",
        id: 8,
        method: "session/resume",
        params: { sessionId: "session-1", cwd: "/tmp" },
      });
      await waitForRequests(controlledFetch.requests, requestCount + 2);
      const resumeGet = requestAt(
        controlledFetch.requests,
        controlledFetch.requests.length - 2,
      );
      expect(resumeGet.method).toBe("GET");
      expect(resumeGet.headers.get(HEADER_SESSION_ID)).toBe("session-1");
      expect(controlledFetch.sseRequests).toHaveLength(3);
    } finally {
      reader.releaseLock();
      writer.releaseLock();
      await closeStream(stream);
    }
  });

  it("propagates cookies across initialize, SSE, session POST, and DELETE", async () => {
    const controlledFetch = createControlledFetch({
      initializeCookies: ["transport=alpha; Path=/"],
      getCookies: ["route=bravo; Path=/"],
    });
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
      headers: {
        Cookie: "caller=custom; transport=caller",
      },
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);
      await controlledFetch.sendSse(0, sessionNewResponse);
      await readMessage(reader);
      await writer.write(promptRequest);
      // Closing drops a request that has not been POSTed yet.
      await waitForRequests(controlledFetch.requests, 4);
      await writer.close();

      expect(requestAt(controlledFetch.requests, 0).credentials).toBe(
        "include",
      );
      expect(requestAt(controlledFetch.requests, 0).headers.get("Cookie")).toBe(
        "caller=custom; transport=caller",
      );
      expect(requestAt(controlledFetch.requests, 1).headers.get("Cookie")).toBe(
        "transport=caller; caller=custom",
      );
      expect(requestAt(controlledFetch.requests, 2).headers.get("Cookie")).toBe(
        "transport=caller; route=bravo; caller=custom",
      );
      expect(requestAt(controlledFetch.requests, 3).headers.get("Cookie")).toBe(
        "transport=caller; route=bravo; caller=custom",
      );
      expect(requestAt(controlledFetch.requests, 4).headers.get("Cookie")).toBe(
        "transport=caller; route=bravo; caller=custom",
      );
      expect(
        controlledFetch.requests.map((request) => request.credentials),
      ).toEqual(["include", "include", "include", "include", "include"]);
    } finally {
      reader.releaseLock();
      writer.releaseLock();
    }
  });

  it("omits managed cookies when cookie handling is disabled", async () => {
    const controlledFetch = createControlledFetch({
      initializeCookies: ["transport=alpha; Path=/"],
    });
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
      cookies: "omit",
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);

      expect(requestAt(controlledFetch.requests, 0).credentials).toBe("omit");
      expect(requestAt(controlledFetch.requests, 1).credentials).toBe("omit");
      expect(
        requestAt(controlledFetch.requests, 1).headers.get("Cookie"),
      ).toBeNull();
    } finally {
      reader.releaseLock();
      writer.releaseLock();
      await stream.writable.close();
    }
  });

  it("clears SDK-owned ephemeral cookies when the stream errors", async () => {
    const clearSpy = vi.spyOn(MemoryAcpCookieStore.prototype, "clear");
    const controlledFetch = createControlledFetch({
      initializeCookies: ["transport=alpha; Path=/"],
      getStatus: 500,
    });
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      expect(await readMessage(reader)).toEqual(initializeResponse);

      await expect(reader.read()).rejects.toThrow("ACP SSE connection failed");
      expect(clearSpy).toHaveBeenCalledTimes(1);
    } finally {
      clearSpy.mockRestore();
      reader.releaseLock();
      writer.releaseLock();
      await stream.writable.close();
    }
  });

  it("preserves caller-owned cookies when the stream errors", async () => {
    const cookieStore = new MemoryAcpCookieStore();
    const clearSpy = vi.spyOn(cookieStore, "clear");
    const firstFetch = createControlledFetch({
      initializeCookies: ["transport=alpha; Path=/"],
      getStatus: 500,
    });
    const firstStream = createHttpStream("https://agent.example/acp", {
      fetch: firstFetch.fetch,
      cookieStore,
    });
    const firstWriter = firstStream.writable.getWriter();
    const firstReader = firstStream.readable.getReader();

    try {
      await firstWriter.write(initializeRequest);
      expect(await readMessage(firstReader)).toEqual(initializeResponse);
      await expect(firstReader.read()).rejects.toThrow(
        "ACP SSE connection failed",
      );
      expect(clearSpy).not.toHaveBeenCalled();
    } finally {
      clearSpy.mockRestore();
      firstReader.releaseLock();
      firstWriter.releaseLock();
      await firstStream.writable.close();
    }

    const secondFetch = createControlledFetch();
    const secondStream = createHttpStream("https://agent.example/acp", {
      fetch: secondFetch.fetch,
      cookieStore,
    });
    const secondWriter = secondStream.writable.getWriter();
    const secondReader = secondStream.readable.getReader();

    try {
      await secondWriter.write(initializeRequest);
      await readMessage(secondReader);

      expect(requestAt(secondFetch.requests, 0).headers.get("Cookie")).toBe(
        "transport=alpha",
      );
    } finally {
      secondReader.releaseLock();
      secondWriter.releaseLock();
      await secondStream.writable.close();
    }
  });

  it("preserves caller-owned cookies across separate stream instances", async () => {
    const cookieStore = new MemoryAcpCookieStore();
    const firstFetch = createControlledFetch({
      initializeCookies: ["transport=alpha; Path=/"],
    });
    const firstStream = createHttpStream("https://agent.example/acp", {
      fetch: firstFetch.fetch,
      cookieStore,
    });
    const firstWriter = firstStream.writable.getWriter();
    const firstReader = firstStream.readable.getReader();

    try {
      await firstWriter.write(initializeRequest);
      await readMessage(firstReader);
      await firstWriter.close();
    } finally {
      firstReader.releaseLock();
      firstWriter.releaseLock();
    }

    const secondFetch = createControlledFetch();
    const secondStream = createHttpStream("https://agent.example/acp", {
      fetch: secondFetch.fetch,
      cookieStore,
    });
    const secondWriter = secondStream.writable.getWriter();
    const secondReader = secondStream.readable.getReader();

    try {
      await secondWriter.write(initializeRequest);
      await readMessage(secondReader);

      expect(requestAt(secondFetch.requests, 0).headers.get("Cookie")).toBe(
        "transport=alpha",
      );
    } finally {
      secondReader.releaseLock();
      secondWriter.releaseLock();
      await secondStream.writable.close();
    }
  });

  it("clears SDK-owned ephemeral cookies when the stream closes", async () => {
    const firstFetch = createControlledFetch({
      initializeCookies: ["transport=alpha; Path=/"],
    });
    const firstStream = createHttpStream("https://agent.example/acp", {
      fetch: firstFetch.fetch,
    });
    const firstWriter = firstStream.writable.getWriter();
    const firstReader = firstStream.readable.getReader();

    try {
      await firstWriter.write(initializeRequest);
      await readMessage(firstReader);
      await firstWriter.close();
    } finally {
      firstReader.releaseLock();
      firstWriter.releaseLock();
    }

    const secondFetch = createControlledFetch();
    const secondStream = createHttpStream("https://agent.example/acp", {
      fetch: secondFetch.fetch,
    });
    const secondWriter = secondStream.writable.getWriter();
    const secondReader = secondStream.readable.getReader();

    try {
      await secondWriter.write(initializeRequest);
      await readMessage(secondReader);

      expect(
        requestAt(secondFetch.requests, 0).headers.get("Cookie"),
      ).toBeNull();
    } finally {
      secondReader.releaseLock();
      secondWriter.releaseLock();
      await secondStream.writable.close();
    }
  });

  it("lets caller Cookie headers override caller-owned store values", async () => {
    const cookieStore = new MemoryAcpCookieStore();
    cookieStore.store(headersWithSetCookie(["transport=alpha", "route=bravo"]));
    const controlledFetch = createControlledFetch();
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
      cookieStore,
      headers: {
        Cookie: "route=caller; caller=custom",
      },
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);

      expect(requestAt(controlledFetch.requests, 0).headers.get("Cookie")).toBe(
        "transport=alpha; route=caller; caller=custom",
      );
    } finally {
      reader.releaseLock();
      writer.releaseLock();
      await stream.writable.close();
    }
  });

  it("sends DELETE and aborts SSE requests when closed", async () => {
    const controlledFetch = createControlledFetch();
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);
      await writer.close();

      const deleteRequest = requestAt(controlledFetch.requests, 2);
      expect(deleteRequest.method).toBe("DELETE");
      expect(deleteRequest.headers.get(HEADER_CONNECTION_ID)).toBe(
        "connection-1",
      );
      expect(sseAt(controlledFetch.sseRequests, 0).signal.aborted).toBe(true);
    } finally {
      reader.releaseLock();
      writer.releaseLock();
    }
  });

  it("aborts active SSE requests before awaiting DELETE on close", async () => {
    const deleteStarted = createDeferred<void>();
    const allowDelete = createDeferred<void>();
    let sseSignal: AbortSignal | null | undefined;
    const fetch: typeof globalThis.fetch = async (_input, init) => {
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);

      if (method === "POST" && !headers.has(HEADER_CONNECTION_ID)) {
        return jsonResponse(initializeResponse, 200, {
          [HEADER_CONNECTION_ID]: "connection-1",
        });
      }

      if (method === "GET") {
        sseSignal = init?.signal;
        return sseResponse(sseSignal);
      }

      if (method === "DELETE") {
        deleteStarted.resolve();
        await allowDelete.promise;
        return new Response(null, { status: 202 });
      }

      throw new Error(`Unexpected ${method} request`);
    };
    const stream = createHttpStream("https://agent.example/acp", { fetch });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();
    let closePromise: Promise<void> | undefined;

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);

      closePromise = writer.close();
      await deleteStarted.promise;

      expect(sseSignal?.aborted).toBe(true);
      allowDelete.resolve();
      await closePromise;
    } finally {
      allowDelete.resolve();
      reader.releaseLock();
      writer.releaseLock();
      await closePromise?.catch(() => undefined);
      await closeStream(stream);
    }
  });

  it("aborts in-flight POSTs and drops queued messages when the writable is aborted", async () => {
    const connectedPostAborted = createDeferred<void>();
    const requests: RecordedRequest[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const signal = init?.signal;
      requests.push({
        url: String(input),
        method,
        headers,
        body: bodyToString(init?.body),
        credentials: init?.credentials,
        signal,
      });

      if (method === "POST" && !headers.has(HEADER_CONNECTION_ID)) {
        return jsonResponse(initializeResponse, 200, {
          [HEADER_CONNECTION_ID]: "connection-1",
        });
      }

      if (method === "GET") {
        return sseResponse(signal);
      }

      if (method === "POST" && headers.has(HEADER_CONNECTION_ID)) {
        return await new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => {
              connectedPostAborted.resolve();
              reject(new Error("connected POST aborted"));
            },
            { once: true },
          );
        });
      }

      if (method === "DELETE") {
        return new Response(null, { status: 202 });
      }

      throw new Error(`Unexpected ${method} request`);
    };
    const stream = createHttpStream("https://agent.example/acp", { fetch });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);

      await writer.write(sessionNewRequest);
      await writer.write({ ...sessionNewRequest, id: 11 });
      await waitForRequests(requests, 3);

      const postRequest = requestAt(requests, 2);
      expect(postRequest.method).toBe("POST");
      expect(postRequest.headers.get(HEADER_CONNECTION_ID)).toBe(
        "connection-1",
      );
      expect(postRequest.signal?.aborted).toBe(false);

      const abort = writer.abort();
      await connectedPostAborted.promise;

      expect(postRequest.signal?.aborted).toBe(true);
      await abort;
      await nextTask();

      expect(requests).toHaveLength(4);
      const deleteRequest = requestAt(requests, 3);
      expect(deleteRequest.method).toBe("DELETE");
      expect(deleteRequest.headers.get(HEADER_CONNECTION_ID)).toBe(
        "connection-1",
      );
    } finally {
      writer.releaseLock();
      await closeStream(stream);
    }
  });

  it("fails only the request when its connected POST returns an HTTP error", async () => {
    const controlledFetch = createControlledFetch({
      respond: (request) =>
        request.method === "POST" && JSON.parse(request.body).id === 4
          ? new Response(JSON.stringify({ error: "boom" }), { status: 500 })
          : undefined,
    });
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);
      await controlledFetch.sendSse(0, sessionNewResponse);
      await readMessage(reader);
      await writer.write(promptRequest);

      await writer.write({ ...promptRequest, id: 4 });
      expect(await readMessage(reader)).toEqual({
        jsonrpc: "2.0",
        id: 4,
        error: {
          code: -32603,
          message: expect.stringContaining("ACP POST failed: 500"),
          data: { status: 500, body: { error: "boom" } },
        },
      });

      // The shared connection and the other in-flight request keep working.
      expect(
        controlledFetch.requests.some((request) => request.method === "DELETE"),
      ).toBe(false);
      expect(sseAt(controlledFetch.sseRequests, 0).signal.aborted).toBe(false);
      expect(sseAt(controlledFetch.sseRequests, 1).signal.aborted).toBe(false);
      const promptResponse = {
        jsonrpc: "2.0",
        id: 2,
        result: { stopReason: "end_turn" },
      } satisfies AnyMessage;
      await controlledFetch.sendSse(1, promptResponse);
      expect(await readMessage(reader)).toEqual(promptResponse);

      const requestCount = controlledFetch.requests.length;
      await writer.write({ ...promptRequest, id: 5 });
      await waitForRequests(controlledFetch.requests, requestCount + 1);
      const nextPost = requestAt(
        controlledFetch.requests,
        controlledFetch.requests.length - 1,
      );
      expect(JSON.parse(nextPost.body)).toMatchObject({ id: 5 });
    } finally {
      reader.releaseLock();
      writer.releaseLock();
      await closeStream(stream);
    }
  });

  it.each([403, 404, 410])(
    "tears down the connection when a connected POST returns %i",
    async (status) => {
      const controlledFetch = createControlledFetch({
        postStatus: status,
        postBody: "Unknown Acp-Connection-Id",
      });
      const stream = createHttpStream("https://agent.example/acp", {
        fetch: controlledFetch.fetch,
      });
      const writer = stream.writable.getWriter();
      const reader = stream.readable.getReader();

      try {
        await writer.write(initializeRequest);
        await readMessage(reader);

        await writer.write(sessionNewRequest);
        await expect(reader.read()).rejects.toThrow(
          `ACP POST failed: ${status}`,
        );
        expect(requestAt(controlledFetch.requests, 3).method).toBe("DELETE");
        await expect(writer.write(sessionNewRequest)).rejects.toThrow(
          `ACP POST failed: ${status}`,
        );
      } finally {
        reader.releaseLock();
        writer.releaseLock();
        await closeStream(stream);
      }
    },
  );

  it("tears down the connection when a notification POST fails", async () => {
    const controlledFetch = createControlledFetch({
      respond: (request) =>
        request.method === "POST" &&
        JSON.parse(request.body).method === "session/cancel"
          ? new Response("boom", { status: 500 })
          : undefined,
    });
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);

      await writer.write({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: "session-1" },
      });
      await expect(reader.read()).rejects.toThrow("ACP POST failed: 500");
      expect(
        controlledFetch.requests.some((request) => request.method === "DELETE"),
      ).toBe(true);
    } finally {
      reader.releaseLock();
      writer.releaseLock();
      await closeStream(stream);
    }
  });

  it.each([
    { maxMessageBytes: undefined, bodyBytes: 8 * 1024 },
    { maxMessageBytes: 1024, bodyBytes: 1024 },
  ])(
    "truncates connected POST error bodies to $bodyBytes bytes",
    async ({ maxMessageBytes, bodyBytes }) => {
      const controlledFetch = createControlledFetch({
        postStatus: 500,
        postBody: "x".repeat(20_000),
      });
      const stream = createHttpStream("https://agent.example/acp", {
        fetch: controlledFetch.fetch,
        maxMessageBytes,
      });
      const writer = stream.writable.getWriter();
      const reader = stream.readable.getReader();

      try {
        await writer.write(initializeRequest);
        await readMessage(reader);

        await writer.write(sessionNewRequest);
        expect(await readMessage(reader)).toMatchObject({
          id: 1,
          error: { data: { status: 500, body: "x".repeat(bodyBytes) } },
        });
      } finally {
        reader.releaseLock();
        writer.releaseLock();
        await closeStream(stream);
      }
    },
  );

  it("drops a multi-byte character split by error body truncation", async () => {
    const controlledFetch = createControlledFetch({
      postStatus: 500,
      postBody: `${"x".repeat(8 * 1024 - 1)}é`,
    });
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);

      await writer.write(sessionNewRequest);
      expect(await readMessage(reader)).toMatchObject({
        error: { data: { body: "x".repeat(8 * 1024 - 1) } },
      });
    } finally {
      reader.releaseLock();
      writer.releaseLock();
      await closeStream(stream);
    }
  });

  it("does not answer a request twice when its POST fails after it settled", async () => {
    const releasePost = createDeferred<void>();
    const controlledFetch = createControlledFetch({
      respond: (request) =>
        request.method === "POST" && JSON.parse(request.body).id === 6
          ? new Response("boom", { status: 500 })
          : undefined,
    });
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const response = await controlledFetch.fetch(input, init);
      if (
        init?.method === "POST" &&
        bodyToString(init.body).includes('"id":2')
      ) {
        await releasePost.promise;
        return new Response("boom", { status: 500 });
      }

      return response;
    };
    const stream = createHttpStream("https://agent.example/acp", { fetch });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);
      await controlledFetch.sendSse(0, sessionNewResponse);
      await readMessage(reader);

      await writer.write(promptRequest);
      await waitForRequests(controlledFetch.requests, 4);
      await controlledFetch.closeSse(1);
      expect(await readMessage(reader)).toMatchObject({
        id: 2,
        error: { message: "ACP session SSE stream closed" },
      });

      releasePost.resolve();

      await writer.write({ ...promptRequest, id: 6 });
      expect(await readMessage(reader)).toMatchObject({
        id: 6,
        error: { data: { status: 500 } },
      });
    } finally {
      reader.releaseLock();
      writer.releaseLock();
      await closeStream(stream);
    }
  });

  it("errors and tears down local resources when connected POST fails", async () => {
    const clearSpy = vi.spyOn(MemoryAcpCookieStore.prototype, "clear");
    const controlledFetch = createControlledFetch({
      initializeCookies: ["transport=alpha; Path=/"],
      postStatus: 401,
      postBody: "expired",
    });
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);

      await writer.write(sessionNewRequest);
      await expect(reader.read()).rejects.toThrow("ACP POST failed: 401");
      const deleteRequest = requestAt(controlledFetch.requests, 3);
      expect(deleteRequest.method).toBe("DELETE");
      expect(deleteRequest.headers.get(HEADER_CONNECTION_ID)).toBe(
        "connection-1",
      );
      expect(deleteRequest.headers.get("Cookie")).toBe("transport=alpha");
      await flushMicrotasks();
      expect(sseAt(controlledFetch.sseRequests, 0).signal.aborted).toBe(true);
      expect(clearSpy).toHaveBeenCalledTimes(1);
    } finally {
      clearSpy.mockRestore();
      reader.releaseLock();
      writer.releaseLock();
      await closeStream(stream);
    }
  });

  it("cleans up local resources when DELETE rejects during close", async () => {
    const clearSpy = vi.spyOn(MemoryAcpCookieStore.prototype, "clear");
    const controlledFetch = createControlledFetch({
      initializeCookies: ["transport=alpha; Path=/"],
      deleteError: new Error("Network dropped"),
    });
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);

      await expect(writer.close()).rejects.toThrow("Network dropped");
      expect(sseAt(controlledFetch.sseRequests, 0).signal.aborted).toBe(true);
      expect(clearSpy).toHaveBeenCalledTimes(1);
      expect((await reader.read()).done).toBe(true);
    } finally {
      clearSpy.mockRestore();
      reader.releaseLock();
      writer.releaseLock();
      await closeStream(stream);
    }
  });

  it("propagates DELETE failures from readable cancel", async () => {
    const controlledFetch = createControlledFetch({
      deleteError: new Error("Network dropped"),
    });
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);

      const [cancel, close] = await Promise.allSettled([
        reader.cancel(),
        writer.close(),
      ]);

      expect(cancel).toMatchObject({
        status: "rejected",
        reason: expect.objectContaining({ message: "Network dropped" }),
      });
      // The transport is closed either way, so only the call that sent the
      // DELETE reports its failure.
      expect(close).toEqual({ status: "fulfilled", value: undefined });
      expect(sseAt(controlledFetch.sseRequests, 0).signal.aborted).toBe(true);
      expect(
        controlledFetch.requests.filter(
          (request) => request.method === "DELETE",
        ),
      ).toHaveLength(1);
    } finally {
      reader.releaseLock();
      writer.releaseLock();
      await closeStream(stream);
    }
  });

  it("propagates DELETE failures from aborting the writable", async () => {
    const controlledFetch = createControlledFetch({
      deleteError: new Error("Network dropped"),
    });
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);

      await expect(writer.abort()).rejects.toThrow("Network dropped");
    } finally {
      reader.releaseLock();
      writer.releaseLock();
    }
  });

  it("does not hold back other sessions while a session's POST is in flight", async () => {
    const releasePrompt = createDeferred<void>();
    const controlledFetch = createControlledFetch({
      holdPost: (request) =>
        JSON.parse(request.body).id === 2 ? releasePrompt.promise : undefined,
    });
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);
      await controlledFetch.sendSse(0, sessionNewResponse);
      await readMessage(reader);
      await controlledFetch.sendSse(0, secondSessionNewResponse);
      await readMessage(reader);

      await writer.write(promptRequest);
      await writer.write(secondSessionPrompt(5));
      await writer.write(sessionNewRequest);
      await nextTask();

      // The first session's POST has not returned, yet the rest were sent.
      expect(new Set(postedIds(controlledFetch.requests))).toEqual(
        new Set([2, 5, 1]),
      );
    } finally {
      releasePrompt.resolve();
      reader.releaseLock();
      writer.releaseLock();
      await closeStream(stream);
    }
  });

  it("does not hold back other sessions while a session stream is opening", async () => {
    const loadedSessionSseResponse = createDeferred<void>();
    const controlledFetch = createControlledFetch({
      sseResponseDelays: new Map([[2, loadedSessionSseResponse.promise]]),
    });
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);
      await controlledFetch.sendSse(0, sessionNewResponse);
      await readMessage(reader);

      await writer.write(loadSessionRequest);
      await writer.write(promptRequest);
      await nextTask();

      expect(postedIds(controlledFetch.requests)).toEqual([2]);

      loadedSessionSseResponse.resolve();
      await nextTask();

      expect(postedIds(controlledFetch.requests)).toEqual([2, 3]);
    } finally {
      loadedSessionSseResponse.resolve();
      reader.releaseLock();
      writer.releaseLock();
      await closeStream(stream);
    }
  });

  it("posts a session's messages one at a time in write order", async () => {
    const releasePrompt = createDeferred<void>();
    const controlledFetch = createControlledFetch({
      holdPost: (request) =>
        JSON.parse(request.body).id === 2 ? releasePrompt.promise : undefined,
    });
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);
      await controlledFetch.sendSse(0, sessionNewResponse);
      await readMessage(reader);

      await writer.write(promptRequest);
      await writer.write({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: "session-1" },
      });
      await writer.write({ ...promptRequest, id: 4 });
      await nextTask();

      expect(postedIds(controlledFetch.requests)).toEqual([2]);

      releasePrompt.resolve();
      await nextTask();

      expect(postedIds(controlledFetch.requests)).toEqual([
        2,
        "session/cancel",
        4,
      ]);
    } finally {
      releasePrompt.resolve();
      reader.releaseLock();
      writer.releaseLock();
      await closeStream(stream);
    }
  });

  it("posts session-less messages one at a time in write order", async () => {
    const releaseSessionNew = createDeferred<void>();
    const controlledFetch = createControlledFetch({
      holdPost: (request) =>
        JSON.parse(request.body).id === 1
          ? releaseSessionNew.promise
          : undefined,
    });
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);

      await writer.write(sessionNewRequest);
      await writer.write({ ...sessionNewRequest, id: 11 });
      await nextTask();

      expect(postedIds(controlledFetch.requests)).toEqual([1]);

      releaseSessionNew.resolve();
      await nextTask();

      expect(postedIds(controlledFetch.requests)).toEqual([1, 11]);
    } finally {
      releaseSessionNew.resolve();
      reader.releaseLock();
      writer.releaseLock();
      await closeStream(stream);
    }
  });

  it("sends $/cancel_request after the request it cancels", async () => {
    const releasePrompt = createDeferred<void>();
    const controlledFetch = createControlledFetch({
      holdPost: (request) =>
        JSON.parse(request.body).id === 2 ? releasePrompt.promise : undefined,
    });
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);
      await controlledFetch.sendSse(0, sessionNewResponse);
      await readMessage(reader);

      await writer.write(promptRequest);
      await writer.write({
        jsonrpc: "2.0",
        method: "$/cancel_request",
        params: { requestId: 2 },
      });
      await writer.write(sessionNewRequest);
      await nextTask();

      // Other session-less messages are not held back with the cancellation.
      expect(new Set(postedIds(controlledFetch.requests))).toEqual(
        new Set([2, 1]),
      );

      releasePrompt.resolve();
      await nextTask();

      expect(postedIds(controlledFetch.requests)).toHaveLength(3);
      expect(postedIds(controlledFetch.requests).at(-1)).toBe(
        "$/cancel_request",
      );
      const cancelPost = requestAt(
        controlledFetch.requests,
        controlledFetch.requests.length - 1,
      );
      expect(cancelPost.headers.has(HEADER_SESSION_ID)).toBe(false);
    } finally {
      releasePrompt.resolve();
      reader.releaseLock();
      writer.releaseLock();
      await closeStream(stream);
    }
  });

  it.each(["closing the writable", "cancelling the readable"] as const)(
    "sends queued notifications but not requests when %s",
    async (how) => {
      const releaseFirst = createDeferred<void>();
      const controlledFetch = createControlledFetch({
        holdPost: (request) =>
          JSON.parse(request.body).params?._meta?.first === true
            ? releaseFirst.promise
            : undefined,
      });
      const stream = createHttpStream("https://agent.example/acp", {
        fetch: controlledFetch.fetch,
      });
      const writer = stream.writable.getWriter();
      const reader = stream.readable.getReader();
      const cancelNotification = (meta: Record<string, unknown>) =>
        ({
          jsonrpc: "2.0",
          method: "session/cancel",
          params: { sessionId: "session-1", _meta: meta },
        }) satisfies AnyMessage;

      try {
        await writer.write(initializeRequest);
        await readMessage(reader);
        await controlledFetch.sendSse(0, sessionNewResponse);
        await readMessage(reader);

        await writer.write(cancelNotification({ first: true }));
        await writer.write(promptRequest);
        await writer.write(cancelNotification({ first: false }));
        const close =
          how === "closing the writable" ? writer.close() : reader.cancel();
        await nextTask();

        expect(
          controlledFetch.requests.some(
            (request) => request.method === "DELETE",
          ),
        ).toBe(false);

        releaseFirst.resolve();
        await close;

        // The prompt's response could no longer be received, so it is dropped.
        expect(postedIds(controlledFetch.requests)).toEqual([
          "session/cancel",
          "session/cancel",
        ]);
        expect(controlledFetch.requests.at(-1)?.method).toBe("DELETE");
      } finally {
        releaseFirst.resolve();
        writer.releaseLock();
        await closeStream(stream);
      }
    },
  );

  it("drops a request that is being POSTed when the connection closes", async () => {
    const neverReleased = createDeferred<void>();
    const controlledFetch = createControlledFetch({
      holdPost: (request) =>
        JSON.parse(request.body).id === 2 ? neverReleased.promise : undefined,
    });
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);
      await controlledFetch.sendSse(0, sessionNewResponse);
      await readMessage(reader);

      await writer.write(promptRequest);
      await writer.write({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: "session-1" },
      });
      await waitForRequests(controlledFetch.requests, 4);
      const promptPost = requestAt(controlledFetch.requests, 3);
      expect(promptPost.signal?.aborted).toBe(false);

      // Closing does not wait for the prompt's POST, which never returns.
      await reader.cancel();

      expect(promptPost.signal?.aborted).toBe(true);
      expect(postedIds(controlledFetch.requests)).toEqual([
        2,
        "session/cancel",
      ]);
      expect(controlledFetch.requests.at(-1)?.method).toBe("DELETE");
    } finally {
      writer.releaseLock();
      await closeStream(stream);
    }
  });

  it("rejects close when a failure while closing discards queued notifications", async () => {
    const releaseCancel = createDeferred<void>();
    const controlledFetch = createControlledFetch({
      holdPost: (request) =>
        JSON.parse(request.body).method === "session/cancel"
          ? releaseCancel.promise
          : undefined,
      respond: (request) =>
        request.method === "POST" &&
        JSON.parse(request.body).method === "session/cancel"
          ? new Response("expired", { status: 401 })
          : undefined,
    });
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);
      await controlledFetch.sendSse(0, sessionNewResponse);
      await readMessage(reader);

      await writer.write({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: "session-1" },
      });
      await writer.write({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: "session-1" },
      });
      const close = writer.close();
      close.catch(() => undefined);
      await nextTask();
      releaseCancel.resolve();

      await expect(close).rejects.toThrow("ACP POST failed: 401");
      await expect(reader.read()).rejects.toThrow("ACP POST failed: 401");
      expect(postedIds(controlledFetch.requests)).toEqual(["session/cancel"]);
    } finally {
      releaseCancel.resolve();
      reader.releaseLock();
      writer.releaseLock();
    }
  });

  it("delivers a notification sent just before the connection closes", async () => {
    let wasAbortedBeforeAccepted: boolean | undefined;
    const controlledFetch = createControlledFetch({
      holdPost: async (request) => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        wasAbortedBeforeAccepted = request.signal?.aborted;
      },
    });
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const conn = new ConnectionBuilder().connect(stream);

    await conn.sendRequest("initialize", initializeRequest.params);
    await conn.sendNotification("session/cancel", { sessionId: "session-1" });
    conn.close();
    await waitForRequests(controlledFetch.requests, 5);

    expect(wasAbortedBeforeAccepted).toBe(false);
    expect(postedIds(controlledFetch.requests)).toEqual(["session/cancel"]);
    expect(controlledFetch.requests.at(-1)?.method).toBe("DELETE");
  });

  it("rejects close when a failure before closing discarded queued notifications", async () => {
    const releaseCancel = createDeferred<void>();
    const controlledFetch = createControlledFetch({
      holdPost: (request) =>
        JSON.parse(request.body).method === "session/cancel"
          ? releaseCancel.promise
          : undefined,
      respond: (request) =>
        request.method === "POST" &&
        JSON.parse(request.body).method === "session/cancel"
          ? new Response("expired", { status: 401 })
          : undefined,
    });
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);
      await controlledFetch.sendSse(0, sessionNewResponse);
      await readMessage(reader);

      await writer.write(sessionCancelNotification);
      await writer.write(sessionCancelNotification);
      releaseCancel.resolve();
      await expect(reader.read()).rejects.toThrow("ACP POST failed: 401");

      await expect(writer.close()).rejects.toThrow("ACP POST failed: 401");
      expect(postedIds(controlledFetch.requests)).toEqual(["session/cancel"]);
    } finally {
      releaseCancel.resolve();
      reader.releaseLock();
      writer.releaseLock();
    }
  });

  it("rejects writes after a failure with that failure", async () => {
    const controlledFetch = createControlledFetch({
      respond: (request) =>
        request.method === "POST"
          ? new Response("expired", { status: 401 })
          : undefined,
    });
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);
      await controlledFetch.sendSse(0, sessionNewResponse);
      await readMessage(reader);

      await writer.write(sessionCancelNotification);
      await expect(reader.read()).rejects.toThrow("ACP POST failed: 401");

      await expect(writer.write(sessionCancelNotification)).rejects.toThrow(
        "ACP POST failed: 401",
      );
    } finally {
      reader.releaseLock();
      writer.releaseLock();
    }
  });

  it("sends queued notifications when messages arrive after the readable is cancelled", async () => {
    const releaseCancel = createDeferred<void>();
    const controlledFetch = createControlledFetch({
      holdPost: (request) =>
        JSON.parse(request.body).method === "session/cancel"
          ? releaseCancel.promise
          : undefined,
    });
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);
      await controlledFetch.sendSse(0, sessionNewResponse);
      await readMessage(reader);

      await writer.write(sessionCancelNotification);
      await writer.write(sessionCancelNotification);
      const cancel = reader.cancel();
      await nextTask();

      // Nothing reads these any more, so they are dropped.
      await controlledFetch.sendSse(1, sessionUpdateNotification);
      await controlledFetch.sendSse(1, {
        jsonrpc: "2.0",
        id: 2,
        result: { stopReason: "cancelled" },
      });
      await nextTask();

      releaseCancel.resolve();
      await cancel;

      expect(postedIds(controlledFetch.requests)).toEqual([
        "session/cancel",
        "session/cancel",
      ]);
      expect(controlledFetch.requests.at(-1)?.method).toBe("DELETE");
    } finally {
      releaseCancel.resolve();
      writer.releaseLock();
      await closeStream(stream);
    }
  });

  it("does not wait for a session stream to open for a request that closing drops", async () => {
    const neverOpened = createDeferred<void>();
    const controlledFetch = createControlledFetch({
      sseResponseDelays: new Map([[1, neverOpened.promise]]),
    });
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);

      await writer.write(loadSessionRequest);
      await nextTask();
      await reader.cancel();

      expect(postedIds(controlledFetch.requests)).toEqual([]);
      expect(controlledFetch.requests.at(-1)?.method).toBe("DELETE");
    } finally {
      writer.releaseLock();
      await closeStream(stream);
    }
  });

  it("lets aborting the writable interrupt a close that waits for a POST", async () => {
    const neverReleased = createDeferred<void>();
    const controlledFetch = createControlledFetch({
      holdPost: (request) =>
        JSON.parse(request.body).method === "session/cancel"
          ? neverReleased.promise
          : undefined,
    });
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);
      await controlledFetch.sendSse(0, sessionNewResponse);
      await readMessage(reader);

      await writer.write(sessionCancelNotification);
      await waitForRequests(controlledFetch.requests, 4);
      const cancelPost = requestAt(controlledFetch.requests, 3);
      const close = writer.close();
      await nextTask();

      await writer.abort();
      await close;

      expect(cancelPost.signal?.aborted).toBe(true);
      expect(controlledFetch.requests.at(-1)?.method).toBe("DELETE");
    } finally {
      reader.releaseLock();
      writer.releaseLock();
    }
  });

  it("does not POST a request whose session stream opens after the writable is aborted", async () => {
    const releaseSessionSse = createDeferred<void>();
    const controlledFetch = createControlledFetch({
      sseResponseDelays: new Map([[1, releaseSessionSse.promise]]),
    });
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);
      await controlledFetch.sendSse(0, sessionNewResponse);
      await readMessage(reader);

      await writer.write(promptRequest);
      await nextTask();
      await writer.abort();

      releaseSessionSse.resolve();
      await nextTask();

      expect(postedIds(controlledFetch.requests)).toEqual([]);
    } finally {
      releaseSessionSse.resolve();
      reader.releaseLock();
      writer.releaseLock();
    }
  });

  it("rejects a request written after the readable is cancelled", async () => {
    const releaseCancel = createDeferred<void>();
    const controlledFetch = createControlledFetch({
      holdPost: (request) =>
        JSON.parse(request.body).method === "session/cancel"
          ? releaseCancel.promise
          : undefined,
    });
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);
      await controlledFetch.sendSse(0, sessionNewResponse);
      await readMessage(reader);

      await writer.write(sessionCancelNotification);
      const cancel = reader.cancel();

      await expect(writer.write(promptRequest)).rejects.toThrow(
        "ACP HTTP stream is closing",
      );

      releaseCancel.resolve();
      await cancel;
      expect(postedIds(controlledFetch.requests)).toEqual(["session/cancel"]);
    } finally {
      releaseCancel.resolve();
      writer.releaseLock();
    }
  });

  it("gives up on queued notifications that closing cannot send in time", async () => {
    const neverReleased = createDeferred<void>();
    const controlledFetch = createControlledFetch({
      holdPost: (request) =>
        JSON.parse(request.body).method === "session/cancel"
          ? neverReleased.promise
          : undefined,
    });
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);
      await controlledFetch.sendSse(0, sessionNewResponse);
      await readMessage(reader);

      await writer.write(sessionCancelNotification);
      await waitForRequests(controlledFetch.requests, 4);
      const cancelPost = requestAt(controlledFetch.requests, 3);

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      // As when a JSON-RPC connection closes, then the caller closes the
      // writable.
      const cancel = reader.cancel();
      const close = writer.close();
      cancel.catch(() => undefined);
      close.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(10_000);

      const timedOut = "did not send its queued messages within 10000 ms";
      await expect(cancel).rejects.toThrow(timedOut);
      await expect(close).rejects.toThrow(timedOut);
      expect(cancelPost.signal?.aborted).toBe(true);
      expect(controlledFetch.requests.at(-1)?.method).toBe("DELETE");
    } finally {
      writer.releaseLock();
    }
  });

  it("sends a message as it was when written", async () => {
    const releasePrompt = createDeferred<void>();
    const controlledFetch = createControlledFetch({
      holdPost: (request) =>
        JSON.parse(request.body).id === 2 ? releasePrompt.promise : undefined,
    });
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);
      await controlledFetch.sendSse(0, sessionNewResponse);
      await readMessage(reader);

      // The cancellation waits behind the prompt, so it is POSTed later.
      await writer.write(promptRequest);
      const meta = { attempt: 1 };
      await writer.write({
        ...sessionCancelNotification,
        params: { sessionId: "session-1", _meta: meta },
      });
      meta.attempt = 2;

      releasePrompt.resolve();
      await nextTask();

      const cancelPost = controlledFetch.requests.find(
        (request) =>
          request.method === "POST" &&
          JSON.parse(request.body).method === "session/cancel",
      );
      expect(JSON.parse(cancelPost?.body ?? "{}").params._meta).toEqual({
        attempt: 1,
      });
    } finally {
      releasePrompt.resolve();
      reader.releaseLock();
      writer.releaseLock();
      await closeStream(stream);
    }
  });

  it("fails a request under the id it was written with", async () => {
    const releasePrompt = createDeferred<void>();
    const controlledFetch = createControlledFetch({
      holdPost: (request) =>
        JSON.parse(request.body).id === 2 ? releasePrompt.promise : undefined,
      respond: (request) =>
        request.method === "POST" && JSON.parse(request.body).id === 3
          ? new Response("boom", { status: 500 })
          : undefined,
    });
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);
      await controlledFetch.sendSse(0, sessionNewResponse);
      await readMessage(reader);

      // The second prompt waits behind the first, so it is POSTed later.
      await writer.write(promptRequest);
      const secondPrompt = { ...promptRequest, id: 3 };
      await writer.write(secondPrompt);
      secondPrompt.id = 77;
      releasePrompt.resolve();

      expect(await readMessage(reader)).toMatchObject({
        id: 3,
        error: { data: { status: 500, body: "boom" } },
      });
    } finally {
      releasePrompt.resolve();
      reader.releaseLock();
      writer.releaseLock();
      await closeStream(stream);
    }
  });

  it("sends or rejects a notification written while the readable is cancelled", async () => {
    // The write lands a different number of microtasks after the queue
    // empties each time, to cover the step where closing takes over.
    for (let microtasks = 0; microtasks < 30; microtasks++) {
      const releaseFirst = createDeferred<void>();
      const controlledFetch = createControlledFetch({
        holdPost: (request) =>
          JSON.parse(request.body).params?._meta?.n === 1
            ? releaseFirst.promise
            : undefined,
      });
      const stream = createHttpStream("https://agent.example/acp", {
        fetch: controlledFetch.fetch,
      });
      const writer = stream.writable.getWriter();
      const reader = stream.readable.getReader();
      const notification = (n: number) =>
        ({
          ...sessionCancelNotification,
          params: { sessionId: "session-1", _meta: { n } },
        }) satisfies AnyMessage;

      await writer.write(initializeRequest);
      await readMessage(reader);
      await controlledFetch.sendSse(0, sessionNewResponse);
      await readMessage(reader);

      await writer.write(notification(1));
      const cancel = reader.cancel();
      releaseFirst.resolve();
      for (let i = 0; i < microtasks; i++) {
        await Promise.resolve();
      }
      const [write] = await Promise.allSettled([
        writer.write(notification(2)),
        cancel,
      ]);

      const wasSent = controlledFetch.requests.some(
        (request) =>
          request.method === "POST" &&
          JSON.parse(request.body).params?._meta?.n === 2,
      );
      expect({ microtasks, write: write.status, wasSent }).toEqual({
        microtasks,
        write: wasSent ? "fulfilled" : "rejected",
        wasSent,
      });
      writer.releaseLock();
    }
  });

  it("fails the transport when a written message cannot be serialized", async () => {
    const controlledFetch = createControlledFetch();
    const stream = createHttpStream("https://agent.example/acp", {
      fetch: controlledFetch.fetch,
    });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);

      const unserializable = {
        ...sessionCancelNotification,
        params: { sessionId: "session-1", count: 1n },
      };
      await expect(writer.write(unserializable)).rejects.toThrow(TypeError);
      await expect(reader.read()).rejects.toThrow(TypeError);
      expect(controlledFetch.requests.at(-1)?.method).toBe("DELETE");
    } finally {
      reader.releaseLock();
      writer.releaseLock();
    }
  });

  it("gives up on a DELETE that does not finish", async () => {
    const fetch: typeof globalThis.fetch = async (_input, init) => {
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);

      if (method === "POST" && !headers.has(HEADER_CONNECTION_ID)) {
        return jsonResponse(initializeResponse, 200, {
          [HEADER_CONNECTION_ID]: "connection-1",
        });
      }

      if (method === "GET") {
        return sseResponse(init?.signal);
      }

      if (method === "DELETE") {
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new Error("DELETE aborted"));
          });
        });
      }

      throw new Error(`Unexpected ${method} request`);
    };
    const stream = createHttpStream("https://agent.example/acp", { fetch });
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();

    try {
      await writer.write(initializeRequest);
      await readMessage(reader);

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const close = writer.close();
      close.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(10_000);

      await expect(close).rejects.toThrow(
        "ACP DELETE did not finish within 10000 ms",
      );
      expect((await reader.read()).done).toBe(true);
    } finally {
      reader.releaseLock();
      writer.releaseLock();
    }
  });

  it("runs initialize, newSession, and prompt through a client connection", async () => {
    const updates: SessionNotification[] = [];
    const server = await startTestServer(() =>
      createTestAgentApp({ chunkCount: 2 }),
    );
    const stream = createHttpStream(server.url);
    const conn = createTestClientApp({ updates }).connect(stream).agent;

    try {
      expect(
        await conn.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {},
        }),
      ).toMatchObject({
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: { loadSession: false },
      });

      const session = await conn.request(methods.agent.session.new, {
        cwd: "/tmp",
        mcpServers: [],
      });
      expect(session.sessionId).toMatch(/^[0-9a-f-]{36}$/);

      await expect(
        conn.request(methods.agent.session.prompt, {
          sessionId: session.sessionId,
          prompt: [{ type: "text", text: "Hello" }],
        }),
      ).resolves.toEqual({ stopReason: "end_turn" });
      expect(updates).toHaveLength(2);
      expect(updates).toMatchObject([
        {
          sessionId: session.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { text: "chunk-1" },
          },
        },
        {
          sessionId: session.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { text: "chunk-2" },
          },
        },
      ]);
    } finally {
      await closeStream(stream);
      await server.close();
    }
  });

  it("runs initialize, newSession, and prompt through a client app", async () => {
    const updates: SessionNotification[] = [];
    const server = await startTestServer(() =>
      createTestAgentApp({ chunkCount: 2 }),
    );
    const stream = createHttpStream(server.url);

    try {
      const result = await createClientApp({ name: "http-app-client" })
        .onNotification(methods.client.session.update, (c) => {
          updates.push(c.params);
        })
        .connectWith(stream, async (agent) => {
          const initialized = await agent.request(methods.agent.initialize, {
            protocolVersion: PROTOCOL_VERSION,
            clientCapabilities: {},
          });
          const session = await agent.request(methods.agent.session.new, {
            cwd: "/tmp",
            mcpServers: [],
          });
          const prompt = await agent.request(methods.agent.session.prompt, {
            sessionId: session.sessionId,
            prompt: [{ type: "text", text: "Hello" }],
          });

          return { initialized, prompt, session };
        });

      expect(result.initialized).toMatchObject({
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: { loadSession: false },
      });
      expect(result.session.sessionId).toMatch(/^[0-9a-f-]{36}$/);
      expect(result.prompt).toEqual({ stopReason: "end_turn" });
      expect(updates).toMatchObject([
        {
          sessionId: result.session.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { text: "chunk-1" },
          },
        },
        {
          sessionId: result.session.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { text: "chunk-2" },
          },
        },
      ]);
    } finally {
      await closeStream(stream);
      await server.close();
    }
  });

  it("round-trips permission requests through a client connection", async () => {
    const updates: SessionNotification[] = [];
    const permissionRequests: RequestPermissionRequest[] = [];
    const server = await startTestServer(() =>
      createTestAgentApp({ enablePermission: true }),
    );
    const stream = createHttpStream(server.url);
    const conn = createTestClientApp({ updates, permissionRequests }).connect(
      stream,
    ).agent;

    try {
      await conn.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const session = await conn.request(methods.agent.session.new, {
        cwd: "/tmp",
        mcpServers: [],
      });

      await expect(
        conn.request(methods.agent.session.prompt, {
          sessionId: session.sessionId,
          prompt: [{ type: "text", text: "Hello" }],
        }),
      ).resolves.toEqual({ stopReason: "end_turn" });

      expect(permissionRequests).toHaveLength(1);
      expect(permissionRequests[0]).toMatchObject({
        sessionId: session.sessionId,
        toolCall: {
          toolCallId: "permission-tool",
          title: "Permission tool",
        },
      });
      expect(updates).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            sessionId: session.sessionId,
            update: expect.objectContaining({
              sessionUpdate: "agent_message_chunk",
              content: expect.objectContaining({
                text: "permission-selected-allow",
              }),
            }),
          }),
        ]),
      );
    } finally {
      await closeStream(stream);
      await server.close();
    }
  });

  it("loads durable sessions after an HTTP reconnect", async () => {
    const durableSessions = new Map<string, DurableSessionState>();
    const connectionIds: string[] = [];
    const fetch = recordInitializeConnectionIds(connectionIds);
    const server = await startTestServer(() =>
      createDurableSessionAgent(durableSessions),
    );

    try {
      const firstUpdates: SessionNotification[] = [];
      const firstStream = createHttpStream(server.url, { fetch });
      const firstConn = createTestClientApp({ updates: firstUpdates }).connect(
        firstStream,
      ).agent;
      const initialized = await firstConn.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      expect(initialized.agentCapabilities?.loadSession).toBe(true);
      const session = await firstConn.request(methods.agent.session.new, {
        cwd: "/tmp",
        mcpServers: [],
      });
      await expect(
        firstConn.request(methods.agent.session.prompt, {
          sessionId: session.sessionId,
          prompt: [{ type: "text", text: "Remember this" }],
        }),
      ).resolves.toEqual({ stopReason: "end_turn" });
      await waitForUpdates(firstUpdates, 1);
      await closeStream(firstStream);

      expect(durableSessions.has(session.sessionId)).toBe(true);

      const secondUpdates: SessionNotification[] = [];
      const secondStream = createHttpStream(server.url, { fetch });
      const secondConn = createTestClientApp({
        updates: secondUpdates,
      }).connect(secondStream).agent;
      const reinitialized = await secondConn.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      expect(reinitialized.agentCapabilities?.loadSession).toBe(true);

      // Production agents must authorize session/load against the authenticated
      // principal. This SDK transport test omits auth because there is no
      // generic auth layer in the SDK.
      await expect(
        secondConn.request(methods.agent.session.load, {
          sessionId: session.sessionId,
          cwd: "/tmp",
          mcpServers: [],
        }),
      ).resolves.toEqual({});
      await waitForUpdates(secondUpdates, firstUpdates.length);
      await closeStream(secondStream);

      expect(connectionIds).toHaveLength(2);
      expect(connectionIds[0]).not.toBe(connectionIds[1]);
      expect(secondUpdates).toEqual(firstUpdates);
    } finally {
      await server.close();
    }
  });

  it("keeps multiple sessions isolated through the SDK client abstraction", async () => {
    const updates: SessionNotification[] = [];
    const server = await startTestServer();
    const stream = createHttpStream(server.url);
    const conn = createTestClientApp({ updates }).connect(stream).agent;

    try {
      await conn.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      const firstSession = await conn.request(methods.agent.session.new, {
        cwd: "/tmp",
        mcpServers: [],
      });
      const secondSession = await conn.request(methods.agent.session.new, {
        cwd: "/tmp/other",
        mcpServers: [],
      });

      await Promise.all([
        conn.request(methods.agent.session.prompt, {
          sessionId: firstSession.sessionId,
          prompt: [{ type: "text", text: "First" }],
        }),
        conn.request(methods.agent.session.prompt, {
          sessionId: secondSession.sessionId,
          prompt: [{ type: "text", text: "Second" }],
        }),
      ]);

      expect(updates).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ sessionId: firstSession.sessionId }),
          expect.objectContaining({ sessionId: secondSession.sessionId }),
        ]),
      );
      expect(
        updates.filter((update) => update.sessionId === firstSession.sessionId),
      ).toHaveLength(1);
      expect(
        updates.filter(
          (update) => update.sessionId === secondSession.sessionId,
        ),
      ).toHaveLength(1);
    } finally {
      await closeStream(stream);
      await server.close();
    }
  });
});

interface DurableSessionState {
  readonly cwd: string;
  readonly history: SessionNotification[];
}

function createDurableSessionAgent(sessions: Map<string, DurableSessionState>) {
  return createAgentApp({ name: "durable-session-agent" })
    .onRequest(methods.agent.initialize, () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: true,
      },
    }))
    .onRequest(methods.agent.session.new, (c) => {
      const sessionId = globalThis.crypto.randomUUID();
      sessions.set(sessionId, {
        cwd: c.params.cwd,
        history: [],
      });
      return { sessionId };
    })
    .onRequest(methods.agent.session.load, async (c) => {
      const session = sessions.get(c.params.sessionId);
      if (!session) {
        throw new Error(`Unknown durable session: ${c.params.sessionId}`);
      }

      for (const update of session.history) {
        await c.client.notify(methods.client.session.update, update);
      }

      return {};
    })
    .onRequest(methods.agent.session.prompt, async (c) => {
      const session = sessions.get(c.params.sessionId);
      if (!session) {
        throw new Error(`Unknown durable session: ${c.params.sessionId}`);
      }

      const update: SessionNotification = {
        sessionId: c.params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: `durable-history:${session.cwd}`,
          },
        },
      };
      session.history.push(update);
      await c.client.notify(methods.client.session.update, update);

      return { stopReason: "end_turn" };
    })
    .onRequest(methods.agent.authenticate, () => ({}))
    .onNotification(methods.agent.session.cancel, () => {});
}

interface RecordedRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: string;
  readonly credentials: RequestCredentials | undefined;
  readonly signal: AbortSignal | null | undefined;
}

interface RecordedSseRequest {
  readonly signal: AbortSignal;
  readonly writer: WritableStreamDefaultWriter<Uint8Array>;
}

interface ControlledFetch {
  readonly fetch: typeof globalThis.fetch;
  readonly requests: RecordedRequest[];
  readonly sseRequests: RecordedSseRequest[];
  readonly sendSse: (index: number, message: AnyMessage) => Promise<void>;
  readonly closeSse: (index: number) => Promise<void>;
}

interface TestClientState {
  readonly updates: SessionNotification[];
  readonly permissionRequests?: RequestPermissionRequest[];
}

interface ControlledFetchOptions {
  readonly initializeCookies?: readonly string[];
  readonly initializeStatus?: number;
  readonly initializeBody?: string;
  readonly initializeResponse?: unknown;
  readonly getCookies?: readonly string[];
  readonly getStatus?: number;
  readonly postStatus?: number;
  readonly postBody?: string;
  readonly deleteError?: Error;
  readonly sseResponseDelays?: ReadonlyMap<number, Promise<void>>;
  /** Delays the response to a connected POST until the returned promise settles. */
  readonly holdPost?: (request: RecordedRequest) => Promise<void> | undefined;
  /** Overrides the response for connected requests when it returns one. */
  readonly respond?: (request: RecordedRequest) => Response | undefined;
}

function recordInitializeConnectionIds(
  connectionIds: string[],
): typeof globalThis.fetch {
  return async (input, init) => {
    const response = await globalThis.fetch(input, init);
    const headers = new Headers(init?.headers);

    if (init?.method === "POST" && !headers.has(HEADER_CONNECTION_ID)) {
      const connectionId = response.headers.get(HEADER_CONNECTION_ID);
      if (connectionId) {
        connectionIds.push(connectionId);
      }
    }

    return response;
  };
}

function createControlledFetch(
  options: ControlledFetchOptions = {},
): ControlledFetch {
  const requests: RecordedRequest[] = [];
  const sseRequests: RecordedSseRequest[] = [];
  const encoder = new TextEncoder();

  return {
    requests,
    sseRequests,
    fetch: async (input, init) => {
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      requests.push({
        url: String(input),
        method,
        headers,
        body: bodyToString(init?.body),
        credentials: init?.credentials,
        signal: init?.signal,
      });

      if (method === "POST" && !headers.has(HEADER_CONNECTION_ID)) {
        const status = options.initializeStatus ?? 200;
        if (status !== 200) {
          return new Response(options.initializeBody ?? null, {
            status,
            headers: setCookieResponseHeaders(options.initializeCookies),
          });
        }

        return jsonResponse(
          options.initializeResponse ?? initializeResponse,
          200,
          {
            [HEADER_CONNECTION_ID]: "connection-1",
            ...setCookieResponseHeaders(options.initializeCookies),
          },
        );
      }

      const recorded = requests[requests.length - 1];
      if (method === "POST" && recorded) {
        const signal = init?.signal;
        await Promise.race([
          options.holdPost?.(recorded),
          new Promise((resolve) => {
            signal?.addEventListener("abort", resolve, { once: true });
          }),
        ]);
        signal?.throwIfAborted();
      }

      const override =
        recorded && headers.has(HEADER_CONNECTION_ID)
          ? options.respond?.(recorded)
          : undefined;
      if (override) {
        return override;
      }

      if (method === "DELETE" && options.deleteError) {
        throw options.deleteError;
      }

      if (
        method === "POST" &&
        headers.has(HEADER_CONNECTION_ID) &&
        options.postStatus !== undefined
      ) {
        return new Response(options.postBody ?? null, {
          status: options.postStatus,
        });
      }

      if (method === "POST" || method === "DELETE") {
        return new Response(null, { status: 202 });
      }

      if (method === "GET") {
        const status = options.getStatus ?? 200;
        if (status !== 200) {
          return new Response("SSE failed", {
            status,
            headers: setCookieResponseHeaders(options.getCookies),
          });
        }

        const sseIndex = sseRequests.length;
        await options.sseResponseDelays?.get(sseIndex);

        const stream = new TransformStream<Uint8Array, Uint8Array>();
        const writer = stream.writable.getWriter();
        const signal = init?.signal;

        if (signal) {
          signal.addEventListener("abort", () => {
            void writer.close().catch(() => undefined);
          });
        }

        sseRequests.push({
          signal: signal ?? new AbortController().signal,
          writer,
        });

        return new Response(stream.readable, {
          status: 200,
          headers: {
            "Content-Type": EVENT_STREAM_MIME_TYPE,
            ...setCookieResponseHeaders(options.getCookies),
          },
        });
      }

      return new Response("Unexpected method", { status: 405 });
    },
    sendSse: async (index, message) => {
      await sseAt(sseRequests, index).writer.write(
        encoder.encode(serializeSseEvent(message)),
      );
    },
    closeSse: async (index) => {
      await sseAt(sseRequests, index).writer.close();
    },
  };
}

function createTestClientApp(state: TestClientState): ClientApp {
  return createClientApp()
    .onRequest(methods.client.session.requestPermission, ({ params }) => {
      state.permissionRequests?.push(params);
      return {
        outcome: {
          outcome: "selected",
          optionId: "allow",
        },
      };
    })
    .onNotification(methods.client.session.update, ({ params }) => {
      state.updates.push(params);
    });
}

async function closeStream(stream: {
  writable: WritableStream<AnyMessage>;
}): Promise<void> {
  await stream.writable.close().catch(() => undefined);
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

function createDeferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (error: unknown) => void;
} {
  let resolve: (value: T | PromiseLike<T>) => void = () => {};
  let reject: (error: unknown) => void = () => {};
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });

  return { promise, resolve, reject };
}

/** Lets work that was already queued, such as a POST for a write, run. */
async function nextTask(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** Writes resolve before their POST, so tests wait for the request itself. */
async function waitForRequests(
  requests: readonly RecordedRequest[],
  count: number,
): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (requests.length < count) {
    if (Date.now() > deadline) {
      throw new Error(
        `Timed out waiting for ${count} requests, saw ${requests.length}`,
      );
    }

    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

function postedIds(requests: readonly RecordedRequest[]): unknown[] {
  return requests
    .filter(
      (request) =>
        request.method === "POST" && request.headers.has(HEADER_CONNECTION_ID),
    )
    .map((request) => {
      const message = JSON.parse(request.body) as Record<string, unknown>;
      return message["id"] ?? message["method"];
    });
}

async function readMessage(
  reader: ReadableStreamDefaultReader<AnyMessage>,
): Promise<AnyMessage> {
  const result = await reader.read();
  if (result.done || Array.isArray(result.value)) {
    throw new Error("Expected an individual message");
  }

  return result.value as AnyMessage;
}

async function waitForUpdates(
  updates: readonly SessionNotification[],
  count: number,
): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (updates.length < count) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${count} session updates`);
    }

    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

function requestAt(
  requests: readonly RecordedRequest[],
  index: number,
): RecordedRequest {
  const request = requests[index];
  if (!request) {
    throw new Error(`Expected request at index ${index}`);
  }

  return request;
}

function sseAt(
  requests: readonly RecordedSseRequest[],
  index: number,
): RecordedSseRequest {
  const request = requests[index];
  if (!request) {
    throw new Error(`Expected SSE request at index ${index}`);
  }

  return request;
}

function bodyToString(body: BodyInit | null | undefined): string {
  return typeof body === "string" ? body : "";
}

function jsonResponse(
  body: unknown,
  status: number,
  headers: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": JSON_MIME_TYPE,
      ...headers,
    },
  });
}

function sseResponse(signal: AbortSignal | null | undefined): Response {
  const stream = new TransformStream<Uint8Array, Uint8Array>();
  const writer = stream.writable.getWriter();

  signal?.addEventListener("abort", () => {
    void writer.close().catch(() => undefined);
  });

  return new Response(stream.readable, {
    status: 200,
    headers: {
      "Content-Type": EVENT_STREAM_MIME_TYPE,
    },
  });
}

function headersWithSetCookie(values: readonly string[]): Headers {
  const headers = new Headers();

  Object.defineProperty(headers, "getSetCookie", {
    value: () => values,
  });

  return headers;
}

function setCookieResponseHeaders(
  cookies: readonly string[] | undefined,
): Record<string, string> {
  return cookies ? { "Set-Cookie": cookies.join(", ") } : {};
}
