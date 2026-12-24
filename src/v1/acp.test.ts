import { describe, it, expect, beforeEach, vi } from "vitest";
import { z as z3 } from "zod/v3";
import type * as z from "zod/v4";
import {
  zAnnotations,
  zCreateElicitationRequest,
  zCreateElicitationResponse,
  zInitializeResponse,
  zPlan,
  zToolCall,
} from "./unstable/schema/zod.gen.js";
import type {
  zElicitationPropertySchema,
  zMultiSelectItems,
  zNewSessionResponse,
  zSessionModeState,
  zSessionNotification,
  zSessionUpdate,
} from "./unstable/schema/zod.gen.js";
import { AGENT_METHODS, CLIENT_METHODS } from "./unstable/schema/index.js";
import {
  InitializeRequest,
  InitializeResponse,
  NewSessionRequest,
  NewSessionResponse,
  LoadSessionRequest,
  LoadSessionResponse,
  AuthenticateRequest,
  AuthenticateResponse,
  PromptRequest,
  PromptResponse,
  WriteTextFileRequest,
  WriteTextFileResponse,
  ReadTextFileRequest,
  ReadTextFileResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  CancelNotification,
  SessionNotification,
  PROTOCOL_VERSION,
  ndJsonStream,
  ForkSessionRequest,
  ForkSessionResponse,
  ListProvidersRequest,
  ListProvidersResponse,
  ListSessionsRequest,
  ListSessionsResponse,
  ResumeSessionRequest,
  ResumeSessionResponse,
  SetProviderRequest,
  SetSessionTitleRequest,
  DisableProviderRequest,
  DisableProviderResponse,
  CreateElicitationRequest,
  CreateElicitationResponse,
  ElicitationPropertySchema,
  MultiSelectItems,
  CompleteElicitationNotification,
  RequestError,
  agent as createAgent,
  client as createClient,
  methods,
} from "./unstable/acp.js";
import * as nes from "../nes/acp.js";
import type {
  StartNesRequest,
  StartNesResponse,
  SuggestNesRequest,
  SuggestNesResponse,
  CloseNesRequest,
  CloseNesResponse,
  AcceptNesNotification,
  RejectNesNotification,
  DidOpenDocumentNotification,
  DidChangeDocumentNotification,
  DidCloseDocumentNotification,
  DidSaveDocumentNotification,
  DidFocusDocumentNotification,
} from "../nes/acp.js";
import * as stableZod from "./schema/zod.gen.js";
import * as stableSdk from "./stable/acp.js";
import * as sdk from "./unstable/acp.js";
import * as unstableZod from "./unstable/schema/zod.gen.js";
import * as guards from "./unstable/schema/guards.gen.js";
import { Connection } from "../core/jsonrpc.js";
import { pushedMessageStream } from "../test-support/streams.js";
import { until } from "../test-support/until.js";
import type {
  AgentContext,
  AnyMessage,
  ClientContext,
  ElicitationContentValue,
  Plan,
  SessionModeState,
  SessionUpdate,
} from "./unstable/acp.js";

type AssertSchemaAssignable<Schema extends z.ZodType, Expected> = [
  z.input<Schema>,
  z.output<Schema>,
] extends [Expected, Expected]
  ? true
  : never;

describe("Connection", () => {
  let clientToAgent: TransformStream<Uint8Array, Uint8Array>;
  let agentToClient: TransformStream<Uint8Array, Uint8Array>;

  beforeEach(() => {
    clientToAgent = new TransformStream();
    agentToClient = new TransformStream();
  });

  it("handles errors in bidirectional communication", async () => {
    const agentConnection = createClient()
      .onRequest(CLIENT_METHODS.fs_write_text_file, () => {
        throw new Error("Write failed");
      })
      .connect(
        ndJsonStream(clientToAgent.writable, agentToClient.readable),
      ).agent;
    const clientConnection = createAgent()
      .onRequest(AGENT_METHODS.session_new, () => {
        throw new Error("Failed to create session");
      })
      .connect(
        ndJsonStream(agentToClient.writable, clientToAgent.readable),
      ).client;

    // Test error handling in client->agent direction
    await expect(
      clientConnection.request(CLIENT_METHODS.fs_write_text_file, {
        path: "/test.txt",
        content: "test",
        sessionId: "test-session",
      }),
    ).rejects.toThrow();

    // Test error handling in agent->client direction
    await expect(
      agentConnection.request(AGENT_METHODS.session_new, {
        cwd: "/test",
        mcpServers: [],
      }),
    ).rejects.toThrow();
  });

  it("handles concurrent requests", async () => {
    let requestCount = 0;

    createClient()
      .onRequest(CLIENT_METHODS.fs_write_text_file, async () => {
        requestCount++;
        const currentCount = requestCount;
        await new Promise((resolve) => setTimeout(resolve, 40));
        console.log(`Write request ${currentCount} completed`);
        return {};
      })
      .connect(ndJsonStream(clientToAgent.writable, agentToClient.readable));

    const clientConnection = createAgent().connect(
      ndJsonStream(agentToClient.writable, clientToAgent.readable),
    ).client;

    // Send multiple concurrent requests
    const promises = [
      clientConnection.request(CLIENT_METHODS.fs_write_text_file, {
        path: "/file1.txt",
        content: "content1",
        sessionId: "session1",
      }),
      clientConnection.request(CLIENT_METHODS.fs_write_text_file, {
        path: "/file2.txt",
        content: "content2",
        sessionId: "session1",
      }),
      clientConnection.request(CLIENT_METHODS.fs_write_text_file, {
        path: "/file3.txt",
        content: "content3",
        sessionId: "session1",
      }),
    ];

    const results = await Promise.all(promises);

    // Verify all requests completed successfully
    expect(results).toHaveLength(3);
    expect(results[0]).toEqual({});
    expect(results[1]).toEqual({});
    expect(results[2]).toEqual({});
    expect(requestCount).toBe(3);
  });

  it("handles message ordering correctly", async () => {
    const messageLog: string[] = [];

    const agentConnection = createClient()
      .onRequest(CLIENT_METHODS.fs_write_text_file, ({ params }) => {
        messageLog.push(`writeTextFile called: ${params.path}`);
        return {};
      })
      .onRequest(CLIENT_METHODS.fs_read_text_file, ({ params }) => {
        messageLog.push(`readTextFile called: ${params.path}`);
        return { content: "test content" };
      })
      .onRequest(CLIENT_METHODS.session_request_permission, ({ params }) => {
        messageLog.push(`requestPermission called: ${params.toolCall.title}`);
        return {
          outcome: {
            outcome: "selected" as const,
            optionId: "allow",
          },
        };
      })
      .connect(
        ndJsonStream(clientToAgent.writable, agentToClient.readable),
      ).agent;
    const clientConnection = createAgent()
      .onRequest(AGENT_METHODS.session_new, ({ params }) => {
        messageLog.push(`newSession called: ${params.cwd}`);
        return { sessionId: "test-session" };
      })
      .connect(
        ndJsonStream(agentToClient.writable, clientToAgent.readable),
      ).client;

    // Send requests in specific order
    await agentConnection.request(AGENT_METHODS.session_new, {
      cwd: "/test",
      mcpServers: [],
    });
    await clientConnection.request(CLIENT_METHODS.fs_write_text_file, {
      path: "/test.txt",
      content: "test",
      sessionId: "test-session",
    });
    await clientConnection.request(CLIENT_METHODS.fs_read_text_file, {
      path: "/test.txt",
      sessionId: "test-session",
    });
    await clientConnection.request(CLIENT_METHODS.session_request_permission, {
      sessionId: "test-session",
      toolCall: {
        title: "Execute command",
        kind: "execute",
        status: "pending",
        toolCallId: "tool-123",
        content: [
          {
            type: "content",
            content: {
              type: "text",
              text: "ls -la",
            },
          },
        ],
      },
      options: [
        {
          kind: "allow_once",
          name: "Allow",
          optionId: "allow",
        },
        {
          kind: "reject_once",
          name: "Reject",
          optionId: "reject",
        },
      ],
    });

    // Verify order
    expect(messageLog).toEqual([
      "newSession called: /test",
      "writeTextFile called: /test.txt",
      "readTextFile called: /test.txt",
      "requestPermission called: Execute command",
    ]);
  });

  it("handles notifications correctly", async () => {
    const notificationLog: string[] = [];

    const agentConnection = createClient()
      .onNotification(
        CLIENT_METHODS.session_update,
        ({ params: notification }) => {
          if (
            notification.update &&
            "sessionUpdate" in notification.update &&
            notification.update.sessionUpdate === "agent_message_chunk"
          ) {
            notificationLog.push(
              `agent message: ${(notification.update.content as any).text}`,
            );
          }
        },
      )
      .connect(
        ndJsonStream(clientToAgent.writable, agentToClient.readable),
      ).agent;
    const clientConnection = createAgent()
      .onNotification(AGENT_METHODS.session_cancel, ({ params }) => {
        notificationLog.push(`cancelled: ${params.sessionId}`);
      })
      .connect(
        ndJsonStream(agentToClient.writable, clientToAgent.readable),
      ).client;

    // Send notifications
    await clientConnection.notify(CLIENT_METHODS.session_update, {
      sessionId: "test-session",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: "Hello from agent",
        },
      },
    });

    await agentConnection.notify(AGENT_METHODS.session_cancel, {
      sessionId: "test-session",
    });

    // Verify notifications were received
    await vi.waitFor(() => {
      expect(notificationLog).toContain("agent message: Hello from agent");
      expect(notificationLog).toContain("cancelled: test-session");
    });
  });

  it("handles requests from inside a request handler without deadlocking", async () => {
    createClient()
      .onRequest(
        CLIENT_METHODS.session_request_permission,
        async ({ agent }) => {
          const listResponse = await agent.request(
            AGENT_METHODS.session_list,
            {},
          );
          expect(listResponse.sessions).toEqual([]);
          return { outcome: { outcome: "selected", optionId: "allow" } };
        },
      )
      .connect(ndJsonStream(clientToAgent.writable, agentToClient.readable));
    const clientConnection = createAgent()
      .onRequest(AGENT_METHODS.session_list, () => ({ sessions: [] }))
      .connect(
        ndJsonStream(agentToClient.writable, clientToAgent.readable),
      ).client;

    const permissionResponse = await clientConnection.request(
      CLIENT_METHODS.session_request_permission,
      {
        sessionId: "test-session",
        toolCall: {
          title: "Execute command",
          kind: "execute",
          status: "pending",
          toolCallId: "tool-123",
          content: [
            { type: "content", content: { type: "text", text: "ls -la" } },
          ],
        },
        options: [
          { kind: "allow_once", name: "Allow", optionId: "allow" },
          { kind: "reject_once", name: "Reject", optionId: "reject" },
        ],
      },
    );

    expect(permissionResponse.outcome.outcome).toBe("selected");
  });

  it("supports app handlers over streams", async () => {
    const events: string[] = [];

    createAgent({ name: "test-agent" })
      .onRequest(methods.agent.initialize, (c) => {
        events.push(`initialize:${c.params.protocolVersion}`);
        return {
          protocolVersion: c.params.protocolVersion,
          agentCapabilities: { loadSession: false },
          authMethods: [],
        };
      })
      .onRequest(methods.agent.session.new, (c) => {
        events.push(`new:${c.params.cwd}`);
        return { sessionId: "app-session" };
      })
      .onRequest(methods.agent.session.prompt, async (c) => {
        events.push(`prompt:${c.params.sessionId}`);
        await c.client.notify(methods.client.session.update, {
          sessionId: c.params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: "app update",
            },
          },
        });
        return { stopReason: "end_turn" };
      })
      .connect(ndJsonStream(agentToClient.writable, clientToAgent.readable));

    const result = await createClient({ name: "test-client" })
      .onNotification(methods.client.session.update, (c) => {
        events.push(`update:${c.params.sessionId}`);
      })
      .connectWith(
        ndJsonStream(clientToAgent.writable, agentToClient.readable),
        async (agent) => {
          const initializeResponse = await agent.request(
            methods.agent.initialize,
            {
              protocolVersion: PROTOCOL_VERSION,
              clientCapabilities: {},
            },
          );
          const sessionResponse = await agent.request(
            methods.agent.session.new,
            {
              cwd: "/app",
              mcpServers: [],
            },
          );
          const promptResponse = await agent.request(
            methods.agent.session.prompt,
            {
              sessionId: sessionResponse.sessionId,
              prompt: [{ type: "text", text: "hello" }],
            },
          );

          return {
            initializeResponse,
            sessionResponse,
            promptResponse,
          };
        },
      );

    expect(result.initializeResponse.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(result.sessionResponse.sessionId).toBe("app-session");
    expect(result.promptResponse.stopReason).toBe("end_turn");
    expect(events).toEqual([
      `initialize:${PROTOCOL_VERSION}`,
      "new:/app",
      "prompt:app-session",
      "update:app-session",
    ]);
  });

  it("connects apps directly without transport setup", async () => {
    const events: string[] = [];

    const appAgent = createAgent({ name: "direct-agent" })
      .onRequest(AGENT_METHODS.initialize, (c) => {
        events.push(`initialize:${c.params.protocolVersion}`);
        return {
          protocolVersion: c.params.protocolVersion,
          agentCapabilities: { loadSession: false },
          authMethods: [],
        };
      })
      .onRequest(AGENT_METHODS.session_new, (c) => {
        events.push(`new:${c.params.cwd}`);
        return { sessionId: "direct-session" };
      });

    const result = await createClient({ name: "direct-client" }).connectWith(
      appAgent,
      async (agent) => {
        const initializeResponse = await agent.request(
          AGENT_METHODS.initialize,
          {
            protocolVersion: PROTOCOL_VERSION,
            clientCapabilities: {},
          },
        );
        const sessionResponse = await agent.request(AGENT_METHODS.session_new, {
          cwd: "/direct-app",
          mcpServers: [],
        });

        return { initializeResponse, sessionResponse };
      },
    );

    expect(result.initializeResponse.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(result.sessionResponse.sessionId).toBe("direct-session");
    expect(events).toEqual([
      `initialize:${PROTOCOL_VERSION}`,
      "new:/direct-app",
    ]);
  });

  it("rejects JSON-RPC batches on stable newline-delimited JSON app connections", async () => {
    let inputController!: ReadableStreamDefaultController<Uint8Array>;
    const decoder = new TextDecoder();
    const written: unknown[] = [];
    let wrote = Promise.withResolvers<void>();
    let newSessionCalls = 0;
    const input = new ReadableStream<Uint8Array>({
      start(controller) {
        inputController = controller;
      },
    });
    const output = new WritableStream<Uint8Array>({
      write(chunk) {
        written.push(JSON.parse(decoder.decode(chunk)));
        wrote.resolve();
      },
    });
    const nextWrite = async () => {
      await wrote.promise;
      wrote = Promise.withResolvers<void>();
      return written.at(-1);
    };
    const appAgent = createAgent()
      .onRequest(AGENT_METHODS.initialize, (c) => ({
        protocolVersion: c.params.protocolVersion,
        agentCapabilities: { loadSession: false },
        authMethods: [],
      }))
      .onRequest(AGENT_METHODS.session_new, () => {
        newSessionCalls += 1;
        return { sessionId: "new-session" };
      });
    const connection = appAgent.connect(ndJsonStream(output, input));
    const encoder = new TextEncoder();
    const send = (message: unknown) =>
      inputController.enqueue(encoder.encode(`${JSON.stringify(message)}\n`));

    send({
      jsonrpc: "2.0",
      id: "initialize",
      method: AGENT_METHODS.initialize,
      params: {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {},
      },
    });
    await expect(nextWrite()).resolves.toMatchObject({ id: "initialize" });

    const newSession = {
      jsonrpc: "2.0",
      id: "new-session",
      method: AGENT_METHODS.session_new,
      params: { cwd: "/stable-v1", mcpServers: [] },
    };
    send([newSession]);
    await expect(nextWrite()).resolves.toEqual({
      jsonrpc: "2.0",
      id: null,
      error: expect.objectContaining({ code: -32600 }),
    });
    expect(newSessionCalls).toBe(0);
    expect(connection.signal.aborted).toBe(false);

    send(newSession);
    await expect(nextWrite()).resolves.toMatchObject({
      id: "new-session",
      result: { sessionId: "new-session" },
    });
    expect(newSessionCalls).toBe(1);
    connection.close();
    await connection.closed;
  });

  it("treats -32002 from session/close and session/delete as success", async () => {
    const appAgent = createAgent()
      .onRequest(AGENT_METHODS.initialize, () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: { loadSession: false },
      }))
      .onRequest(AGENT_METHODS.session_close, ({ params }) => {
        throw RequestError.sessionNotFound(params.sessionId);
      })
      .onRequest(AGENT_METHODS.session_delete, ({ params }) => {
        throw RequestError.sessionNotFound(params.sessionId);
      })
      .onRequest(AGENT_METHODS.session_set_mode, ({ params }) => {
        throw RequestError.sessionNotFound(params.sessionId);
      });

    await createClient().connectWith(appAgent, async (agentCx) => {
      await agentCx.request(AGENT_METHODS.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {},
      });
      await expect(
        agentCx.request(AGENT_METHODS.session_close, { sessionId: "gone" }),
      ).resolves.toEqual({});
      await expect(
        agentCx.request(AGENT_METHODS.session_delete, { sessionId: "gone" }),
      ).resolves.toEqual({});
      await expect(
        agentCx.request(AGENT_METHODS.session_set_mode, {
          sessionId: "gone",
          modeId: "ask",
        }),
      ).rejects.toMatchObject({ code: -32002 });
    });
  });

  it("connects app-style agents and clients directly", async () => {
    const events: string[] = [];

    const appAgent = createAgent({ name: "app-agent" })
      .onRequest(AGENT_METHODS.initialize, (c) => {
        events.push(`initialize:${c.params.protocolVersion}`);
        expect(Object.keys(c).sort()).toEqual([
          "client",
          "method",
          "params",
          "requestId",
          "signal",
        ]);
        expect(c.requestId).toBe(0);
        expect(c.client.requestId).toBe(0);
        expect(c.signal.aborted).toBe(false);

        return {
          protocolVersion: c.params.protocolVersion,
          agentCapabilities: { loadSession: false },
          authMethods: [],
        };
      })
      .onRequest(AGENT_METHODS.session_new, (c) => {
        events.push(`new:${c.params.cwd}`);
        expect(c.requestId).toBe(1);
        expect(c.client.requestId).toBe(1);
        return { sessionId: "app-session" };
      })
      .onNotification(
        "vendor/agent-notify",
        {
          parse(params) {
            const message = (params as Record<string, unknown>).message;
            return { message: `${String(message)}:parsed` };
          },
        },
        (c) => {
          expect(Object.keys(c).sort()).toEqual([
            "client",
            "method",
            "params",
            "signal",
          ]);
          expect("requestId" in c).toBe(false);
          expect(c.client.requestId).toBeUndefined();
          events.push(`agent-route:${String(c.params.message)}`);
        },
      )
      .onRequest(AGENT_METHODS.session_prompt, async (c) => {
        events.push(`prompt:${c.params.sessionId}`);
        expect(c.requestId).toBe(2);
        expect(c.client.requestId).toBe(2);
        const elicitation = await c.client.request(
          methods.client.elicitation.create,
          {
            requestId: c.requestId,
            mode: "form",
            message: "Need input",
            requestedSchema: {
              type: "object",
              properties: { value: { type: "string" } },
            },
          },
        );
        events.push(`elicitation:${elicitation.action}`);
        const pong = await c.client.request<{ message: string }>(
          "vendor/ping",
          {
            message: "hello",
          },
        );
        events.push(`pong:${String(pong.message)}`);
        await c.client.notify(CLIENT_METHODS.session_update, {
          sessionId: c.params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "app update" },
          },
        });

        return { stopReason: "end_turn" };
      });

    const appClient = createClient({ name: "app-client" })
      .onNotification(CLIENT_METHODS.session_update, (c) => {
        expect("requestId" in c).toBe(false);
        expect(c.agent.requestId).toBeUndefined();
        events.push(`update:${c.params.sessionId}`);
      })
      .onRequest(CLIENT_METHODS.elicitation_create, (c) => {
        expect(Object.keys(c).sort()).toEqual([
          "agent",
          "method",
          "params",
          "requestId",
          "signal",
        ]);
        expect(c.requestId).toBe(0);
        expect(c.agent.requestId).toBe(0);
        if (!("requestId" in c.params)) {
          throw new Error("Expected request-scoped elicitation");
        }
        expect(c.params.requestId).toBe(2);
        events.push(`client-elicitation:${String(c.params.requestId)}`);

        return { action: "decline" };
      })
      .onRequest(
        "vendor/ping",
        (params) => {
          const message = (params as Record<string, unknown>).message;
          return { message: String(message).toUpperCase() };
        },
        (c) => {
          expect(Object.keys(c).sort()).toEqual([
            "agent",
            "method",
            "params",
            "requestId",
            "signal",
          ]);
          expect(c.requestId).toBe(1);
          expect(c.agent.requestId).toBe(1);
          expect(c.signal.aborted).toBe(false);
          events.push(`client-route:${String(c.params.message)}`);

          return { message: c.params.message };
        },
      );

    const result = await appClient.connectWith(appAgent, async (agentCx) => {
      const initializeResponse = await agentCx.request(
        AGENT_METHODS.initialize,
        {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {},
        },
      );
      const sessionResponse = await agentCx.request(AGENT_METHODS.session_new, {
        cwd: "/app",
        mcpServers: [],
      });
      await agentCx.notify("vendor/agent-notify", {
        message: "from-client",
      });
      const promptResponse = await agentCx.request(
        AGENT_METHODS.session_prompt,
        {
          sessionId: sessionResponse.sessionId,
          prompt: [{ type: "text", text: "hello" }],
        },
      );

      return { initializeResponse, sessionResponse, promptResponse };
    });

    expect(result.initializeResponse.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(result.sessionResponse.sessionId).toBe("app-session");
    expect(result.promptResponse.stopReason).toBe("end_turn");
    expect(events).toEqual([
      `initialize:${PROTOCOL_VERSION}`,
      "new:/app",
      "agent-route:from-client:parsed",
      "prompt:app-session",
      "client-elicitation:2",
      "elicitation:decline",
      "client-route:HELLO",
      "pong:HELLO",
      "update:app-session",
    ]);
  });

  it("stops waiting for a cancelled request with stopWaitingOnCancel", async () => {
    const requestSignal = Promise.withResolvers<AbortSignal>();
    const answered = Promise.withResolvers<void>();
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    const appAgent = createAgent({ name: "stop-waiting-agent" })
      .onRequest(
        "vendor/slow",
        (params) => params as Record<string, never>,
        async (c) => {
          requestSignal.resolve(c.signal);
          await new Promise<void>((resolve) => {
            c.signal.addEventListener("abort", () => resolve(), { once: true });
          });
          answered.resolve();
          return { late: true };
        },
      )
      .onRequest(
        "vendor/ping",
        (params) => params as Record<string, never>,
        () => ({ pong: true }),
      );

    try {
      await createClient({ name: "stop-waiting-client" }).connectWith(
        appAgent,
        async (agentCx) => {
          const controller = new AbortController();
          const response = agentCx.request(
            "vendor/slow",
            {},
            {
              cancellationSignal: controller.signal,
              stopWaitingOnCancel: true,
            },
          );
          const signal = await requestSignal.promise;

          controller.abort();
          await expect(response).rejects.toMatchObject({ code: -32800 });
          // `$/cancel_request` still reached the agent.
          await answered.promise;
          expect(signal.aborted).toBe(true);
          await expect(agentCx.request("vendor/ping", {})).resolves.toEqual({
            pong: true,
          });
        },
      );
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  it("aborts app request context signals for protocol cancellation", async () => {
    const requestSignal = Promise.withResolvers<AbortSignal>();

    const appAgent = createAgent({ name: "cancel-signal-agent" }).onRequest(
      "vendor/slow",
      (params) => params as Record<string, never>,
      async (c) => {
        requestSignal.resolve(c.signal);
        await new Promise<void>((resolve) => {
          c.signal.addEventListener("abort", () => resolve(), { once: true });
        });

        return { cancelled: c.signal.aborted };
      },
    );
    const appClient = createClient({ name: "cancel-signal-client" });

    const result = await appClient.connectWith(appAgent, async (agentCx) => {
      const response = agentCx.request<{ cancelled: boolean }>(
        "vendor/slow",
        {},
      );
      const signal = await requestSignal.promise;

      expect(signal.aborted).toBe(false);
      await agentCx.notify(methods.protocol.cancelRequest, { requestId: 0 });

      return response;
    });

    expect(result).toEqual({ cancelled: true });
  });

  it("maps app request abort errors to request cancellation", async () => {
    const requestSignal = Promise.withResolvers<AbortSignal>();

    const appAgent = createAgent({ name: "abort-error-agent" }).onRequest(
      "vendor/abort",
      (params) => params as Record<string, never>,
      async (c) => {
        requestSignal.resolve(c.signal);
        await new Promise<void>((_, reject) => {
          c.signal.addEventListener(
            "abort",
            () => {
              const error = new Error("aborted");
              error.name = "AbortError";
              reject(error);
            },
            { once: true },
          );
        });

        return {};
      },
    );
    const appClient = createClient({ name: "abort-error-client" });

    await appClient.connectWith(appAgent, async (agentCx) => {
      const response = agentCx.request("vendor/abort", {});
      const signal = await requestSignal.promise;

      expect(signal.aborted).toBe(false);
      await agentCx.notify(methods.protocol.cancelRequest, { requestId: 0 });

      await expect(response).rejects.toMatchObject({
        code: -32800,
        message: "Request cancelled",
      });
    });
  });

  it("returns peer contexts from app connection handles", async () => {
    const events: string[] = [];

    const appAgent = createAgent({ name: "peer-handle-agent" })
      .onRequest(AGENT_METHODS.initialize, (c) => {
        events.push(`initialize:${c.params.protocolVersion}`);
        return {
          protocolVersion: c.params.protocolVersion,
          agentCapabilities: { loadSession: false },
          authMethods: [],
        };
      })
      .onNotification(
        "vendor/agent/notify",
        (params) => params as { message: string },
        (c) => {
          events.push(`agent-notify:${c.params.message}`);
        },
      );

    const appClient = createClient({ name: "peer-handle-client" })
      .onRequest(CLIENT_METHODS.fs_read_text_file, (c) => {
        events.push(`read:${c.params.path}`);
        return { content: "client file" };
      })
      .onNotification(CLIENT_METHODS.session_update, (c) => {
        events.push(`update:${c.params.sessionId}`);
      });

    const agentConnection = appAgent.connect(appClient);
    try {
      const readResponse = await agentConnection.client.request(
        CLIENT_METHODS.fs_read_text_file,
        {
          sessionId: "peer-session",
          path: "/peer/file.txt",
        },
      );
      await agentConnection.client.notify(CLIENT_METHODS.session_update, {
        sessionId: "peer-session",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "from connection" },
        },
      });

      expect(readResponse.content).toBe("client file");
      await vi.waitFor(() => {
        expect(events).toContain("read:/peer/file.txt");
        expect(events).toContain("update:peer-session");
      });
    } finally {
      agentConnection.close();
      await agentConnection.closed;
    }

    const clientConnection = appClient.connect(appAgent);
    try {
      const initializeResponse = await clientConnection.agent.request(
        AGENT_METHODS.initialize,
        {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {},
        },
      );
      await clientConnection.agent.notify("vendor/agent/notify", {
        message: "from-client-connection",
      });

      expect(initializeResponse.protocolVersion).toBe(PROTOCOL_VERSION);
      await vi.waitFor(() => {
        expect(events).toContain(`initialize:${PROTOCOL_VERSION}`);
        expect(events).toContain("agent-notify:from-client-connection");
      });
    } finally {
      clientConnection.close();
      await clientConnection.closed;
    }
  });

  it("runs app connection hooks with peer-callable handles", async () => {
    const events: string[] = [];
    let agentHookConnection: unknown;
    let clientHookConnection: unknown;

    const appAgent = createAgent({ name: "hook-agent" })
      .onConnect(async (connection) => {
        agentHookConnection = connection;
        events.push("agent-connect");
        connection.signal.addEventListener("abort", () => {
          events.push("agent-close");
        });
        await connection.client.notify(CLIENT_METHODS.session_update, {
          sessionId: "hook-session",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "from agent hook" },
          },
        });
      })
      .onNotification(
        "vendor/agent/notify",
        (params) => params as { message: string },
        (c) => {
          events.push(`agent-notify:${c.params.message}`);
        },
      );

    const appClient = createClient({ name: "hook-client" })
      .onConnect(async (connection) => {
        clientHookConnection = connection;
        events.push("client-connect");
        connection.signal.addEventListener("abort", () => {
          events.push("client-close");
        });
        await connection.agent.notify("vendor/agent/notify", {
          message: "from-client-hook",
        });
      })
      .onNotification(CLIENT_METHODS.session_update, (c) => {
        events.push(`update:${c.params.sessionId}`);
      });

    const connection = appAgent.connect(appClient);
    try {
      expect(agentHookConnection).toBe(connection);
      await vi.waitFor(() => {
        expect(clientHookConnection).toBeDefined();
        expect(events).toContain("agent-connect");
        expect(events).toContain("client-connect");
        expect(events).toContain("update:hook-session");
        expect(events).toContain("agent-notify:from-client-hook");
      });
    } finally {
      connection.close();
      await connection.closed;
    }

    await vi.waitFor(() => {
      expect(events).toContain("agent-close");
      expect(events).toContain("client-close");
    });
  });

  describe("when the agent ends the connection", () => {
    const lastUpdate: SessionNotification = {
      sessionId: "last-session",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "goodbye" },
      },
    };

    // Handlers ahead of the one for `session/update` defer its dispatch past
    // the end of the connection.
    function receivingClient(updates: string[]) {
      let app = createClient({ name: "last-update-client" });
      for (let index = 0; index < 20; index++) {
        app = app.onNotification(
          `_vendor/other_${index}`,
          (params) => params,
          () => {},
        );
      }
      return app.onNotification(CLIENT_METHODS.session_update, (c) => {
        updates.push(c.params.sessionId);
      });
    }

    it("delivers its last notifications over a stream", async () => {
      const updates: string[] = [];
      const result = receivingClient(updates).connectWith(
        ndJsonStream(clientToAgent.writable, agentToClient.readable),
        () => new Promise<never>(() => {}),
      );

      // The agent sends its last update and exits, ending its output.
      const writer = agentToClient.writable.getWriter();
      const message = {
        jsonrpc: "2.0",
        method: CLIENT_METHODS.session_update,
        params: lastUpdate,
      };
      await writer.write(
        new TextEncoder().encode(`${JSON.stringify(message)}\n`),
      );
      await writer.close();

      await expect(result).rejects.toThrow("ACP connection closed");
      await vi.waitFor(() => expect(updates).toEqual(["last-session"]));
    });

    it("delivers its last notifications in process", async () => {
      const updates: string[] = [];
      const appAgent = createAgent({ name: "last-update-agent" }).onConnect(
        async (connection) => {
          await connection.client.notify(
            CLIENT_METHODS.session_update,
            lastUpdate,
          );
          connection.close();
        },
      );
      const result = receivingClient(updates).connectWith(
        appAgent,
        () => new Promise<never>(() => {}),
      );

      await expect(result).rejects.toThrow("ACP connection closed");
      await vi.waitFor(() => expect(updates).toEqual(["last-session"]));
    });
  });

  it("normalizes app built-in empty-object handler responses before sending", async () => {
    const appAgent = createAgent({ name: "empty-agent-responses" })
      .onRequest(AGENT_METHODS.session_load, () => {})
      .onRequest(AGENT_METHODS.session_delete, () => {})
      .onRequest(AGENT_METHODS.session_close, () => {})
      .onRequest(AGENT_METHODS.session_set_mode, () => {})
      .onRequest(AGENT_METHODS.authenticate, () => {})
      .onRequest(AGENT_METHODS.providers_set, () => {})
      .onRequest(AGENT_METHODS.providers_disable, () => {})
      .onRequest(AGENT_METHODS.logout, () => {});

    const agentResponses = await createClient({
      name: "empty-agent-response-client",
    }).connectWith(appAgent, async (agent) => ({
      loadSession: await agent.request(AGENT_METHODS.session_load, {
        sessionId: "empty-session",
        cwd: "/empty",
        mcpServers: [],
      }),
      deleteSession: await agent.request(AGENT_METHODS.session_delete, {
        sessionId: "empty-session",
      }),
      closeSession: await agent.request(AGENT_METHODS.session_close, {
        sessionId: "empty-session",
      }),
      setSessionMode: await agent.request(AGENT_METHODS.session_set_mode, {
        sessionId: "empty-session",
        modeId: "ask",
      }),
      authenticate: await agent.request(AGENT_METHODS.authenticate, {
        methodId: "none",
      }),
      setProvider: await agent.request(AGENT_METHODS.providers_set, {
        providerId: "main",
        apiType: "openai",
        baseUrl: "https://api.openai.com/v1",
      }),
      disableProvider: await agent.request(AGENT_METHODS.providers_disable, {
        providerId: "main",
      }),
      logout: await agent.request(AGENT_METHODS.logout, {}),
    }));

    expect(agentResponses).toEqual({
      loadSession: {},
      deleteSession: {},
      closeSession: {},
      setSessionMode: {},
      authenticate: {},
      setProvider: {},
      disableProvider: {},
      logout: {},
    });

    let clientResponses: Record<string, unknown> | undefined;
    const appClient = createClient({ name: "empty-client-responses" })
      .onRequest(CLIENT_METHODS.fs_write_text_file, () => {})
      .onRequest(CLIENT_METHODS.terminal_release, () => {})
      .onRequest(CLIENT_METHODS.terminal_kill, () => {});

    await appClient.connectWith(
      createAgent({ name: "empty-client-response-agent" })
        .onRequest(AGENT_METHODS.session_new, () => ({
          sessionId: "empty-client-session",
        }))
        .onRequest(AGENT_METHODS.session_prompt, async (c) => {
          clientResponses = {
            writeTextFile: await c.client.request(
              CLIENT_METHODS.fs_write_text_file,
              {
                sessionId: c.params.sessionId,
                path: "/empty-client.txt",
                content: "hello",
              },
            ),
            releaseTerminal: await c.client.request(
              CLIENT_METHODS.terminal_release,
              {
                sessionId: c.params.sessionId,
                terminalId: "terminal-1",
              },
            ),
            killTerminal: await c.client.request(CLIENT_METHODS.terminal_kill, {
              sessionId: c.params.sessionId,
              terminalId: "terminal-1",
            }),
          };
          return { stopReason: "end_turn" };
        }),
      async (agent) => {
        const session = await agent.request(AGENT_METHODS.session_new, {
          cwd: "/empty-client",
          mcpServers: [],
        });
        await agent.request(AGENT_METHODS.session_prompt, {
          sessionId: session.sessionId,
          prompt: [{ type: "text", text: "check empty responses" }],
        });
      },
    );

    expect(clientResponses).toEqual({
      writeTextFile: {},
      releaseTerminal: {},
      killTerminal: {},
    });
  });

  it("normalizes raw null terminal handle empty responses in app contexts", async () => {
    let terminalResponses:
      | {
          kill: unknown;
          release: unknown;
        }
      | undefined;

    const appAgent = createAgent({ name: "terminal-null-agent" })
      .onRequest(AGENT_METHODS.session_new, () => ({
        sessionId: "terminal-null-session",
      }))
      .onRequest(AGENT_METHODS.session_prompt, async (c) => {
        const terminal = await c.client.createTerminal({
          sessionId: c.params.sessionId,
          command: "echo hello",
        });
        terminalResponses = {
          kill: await terminal.kill(),
          release: await terminal.release(),
        };
        return { stopReason: "end_turn" };
      });

    await createClient({ name: "terminal-null-client" })
      .onRequest(CLIENT_METHODS.terminal_create, () => ({
        terminalId: "terminal-1",
      }))
      .onRequest<Record<string, unknown>, null>(
        CLIENT_METHODS.terminal_kill,
        (params) => params as Record<string, unknown>,
        () => null,
      )
      .onRequest<Record<string, unknown>, null>(
        CLIENT_METHODS.terminal_release,
        (params) => params as Record<string, unknown>,
        () => null,
      )
      .connectWith(appAgent, async (agent) => {
        const session = await agent.request(AGENT_METHODS.session_new, {
          cwd: "/terminal-null",
          mcpServers: [],
        });
        await agent.request(AGENT_METHODS.session_prompt, {
          sessionId: session.sessionId,
          prompt: [{ type: "text", text: "terminal" }],
        });
      });

    expect(terminalResponses).toEqual({
      kill: {},
      release: {},
    });
  });

  describe.each(["stream", "in-process"] as const)(
    "%s app transport",
    (transport) => {
      function connectionTarget(app: sdk.AgentApp) {
        if (transport === "in-process") return app;
        app.connect(
          ndJsonStream(agentToClient.writable, clientToAgent.readable),
        );
        return ndJsonStream(clientToAgent.writable, agentToClient.readable);
      }

      function clientConnectionTarget(app: sdk.ClientApp) {
        if (transport === "in-process") return app;
        app.connect(
          ndJsonStream(clientToAgent.writable, agentToClient.readable),
        );
        return ndJsonStream(agentToClient.writable, clientToAgent.readable);
      }

      it("runs a prompt flow with outbound agent requests and notifications", async () => {
        const events: string[] = [];

        async function runPrompt(agent: ClientContext) {
          const initializeResponse = await agent.request(
            AGENT_METHODS.initialize,
            {
              protocolVersion: PROTOCOL_VERSION,
              clientCapabilities: {},
            },
          );
          const sessionResponse = await agent.request(
            AGENT_METHODS.session_new,
            {
              cwd: "/parity",
              mcpServers: [],
            },
          );
          const promptResponse = await agent.request(
            AGENT_METHODS.session_prompt,
            {
              sessionId: sessionResponse.sessionId,
              prompt: [{ type: "text", text: "hello" }],
            },
          );

          return { initializeResponse, sessionResponse, promptResponse };
        }

        const appAgent = createAgent({ name: "parity-agent" })
          .onRequest(AGENT_METHODS.initialize, (c) => {
            events.push(`initialize:${c.params.protocolVersion}`);
            return {
              protocolVersion: c.params.protocolVersion,
              agentCapabilities: { loadSession: false },
              authMethods: [],
            };
          })
          .onRequest(AGENT_METHODS.session_new, (c) => {
            events.push(`new:${c.params.cwd}`);
            return { sessionId: "parity-session" };
          })
          .onRequest(AGENT_METHODS.session_prompt, async (c) => {
            events.push(`prompt:${c.params.sessionId}`);
            const permission = await c.client.request(
              CLIENT_METHODS.session_request_permission,
              {
                sessionId: c.params.sessionId,
                toolCall: {
                  title: "Execute command",
                  kind: "execute",
                  status: "pending",
                  toolCallId: "parity-tool",
                  content: [],
                },
                options: [
                  { kind: "allow_once", name: "Allow", optionId: "allow" },
                ],
              },
            );
            events.push(`permission:${permission.outcome.outcome}`);
            await c.client.notify(CLIENT_METHODS.session_update, {
              sessionId: c.params.sessionId,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "done" },
              },
            });
            return { stopReason: "end_turn" };
          });

        const result = await createClient({ name: "parity-client" })
          .onRequest(CLIENT_METHODS.session_request_permission, () => {
            events.push("request-permission");
            return { outcome: { outcome: "selected", optionId: "allow" } };
          })
          .onNotification(CLIENT_METHODS.session_update, (c) => {
            events.push(`update:${c.params.sessionId}`);
          })
          .connectWith(connectionTarget(appAgent), runPrompt);

        expect(result.initializeResponse.protocolVersion).toBe(
          PROTOCOL_VERSION,
        );
        expect(result.sessionResponse.sessionId).toBe("parity-session");
        expect(result.promptResponse.stopReason).toBe("end_turn");
        expect(events).toEqual([
          `initialize:${PROTOCOL_VERSION}`,
          "new:/parity",
          "prompt:parity-session",
          "request-permission",
          "permission:selected",
          "update:parity-session",
        ]);
      });

      it("supports custom request and notification extensions", async () => {
        const events: string[] = [];

        const appAgent = createAgent({ name: "extension-agent" })
          .onRequest(AGENT_METHODS.initialize, (c) => ({
            protocolVersion: c.params.protocolVersion,
            agentCapabilities: { loadSession: false },
            authMethods: [],
          }))
          .onRequest(AGENT_METHODS.session_new, () => ({
            sessionId: "extension-session",
          }))
          .onRequest(AGENT_METHODS.session_prompt, async (c) => {
            await expect(
              c.client.request<{ echoed: string }>("vendor/client-echo", {
                message: "to-client",
              }),
            ).resolves.toEqual({ echoed: "to-client" });
            await c.client.notify("vendor/client-note", {
              message: "notify-client",
            });
            return { stopReason: "end_turn" };
          })
          .onRequest<Record<string, unknown>, Record<string, unknown>>(
            "vendor/agent-echo",
            (params) => params as Record<string, unknown>,
            (c) => {
              events.push("agent-request:vendor/agent-echo");
              return { echoed: c.params.message };
            },
          )
          .onNotification<Record<string, unknown>>(
            "vendor/agent-note",
            (params) => params as Record<string, unknown>,
            (c) => {
              events.push(
                `agent-notification:vendor/agent-note:${c.params.message}`,
              );
            },
          );

        await createClient({ name: "extension-client" })
          .onRequest<Record<string, unknown>, Record<string, unknown>>(
            "vendor/client-echo",
            (params) => params as Record<string, unknown>,
            (c) => {
              events.push("client-request:vendor/client-echo");
              return { echoed: c.params.message };
            },
          )
          .onNotification<Record<string, unknown>>(
            "vendor/client-note",
            (params) => params as Record<string, unknown>,
            (c) => {
              events.push(
                `client-notification:vendor/client-note:${c.params.message}`,
              );
            },
          )
          .connectWith(connectionTarget(appAgent), async (agent) => {
            await agent.request(AGENT_METHODS.initialize, {
              protocolVersion: PROTOCOL_VERSION,
            });
            await expect(
              agent.request<{ echoed: string }>("vendor/agent-echo", {
                message: "to-agent",
              }),
            ).resolves.toEqual({ echoed: "to-agent" });
            await agent.notify("vendor/agent-note", {
              message: "notify-agent",
            });
            const session = await agent.request(AGENT_METHODS.session_new, {
              cwd: "/extension",
              mcpServers: [],
            });
            await agent.request(AGENT_METHODS.session_prompt, {
              sessionId: session.sessionId,
              prompt: [{ type: "text", text: "run extension checks" }],
            });
          });

        await vi.waitFor(() => {
          expect(events).toEqual([
            "agent-request:vendor/agent-echo",
            "agent-notification:vendor/agent-note:notify-agent",
            "client-request:vendor/client-echo",
            "client-notification:vendor/client-note:notify-client",
          ]);
        });
      });

      it("reports Zod v3 parser failures as invalid params", async () => {
        const appAgent = createAgent({ name: "zod-v3-parser-agent" }).onRequest<
          { message: string },
          { echoed: string }
        >("vendor/agent-echo", z3.object({ message: z3.string() }), (c) => ({
          echoed: c.params.message,
        }));

        await expect(
          createClient({ name: "zod-v3-parser-client" }).connectWith(
            connectionTarget(appAgent),
            (agent) =>
              agent.request("vendor/agent-echo", {
                message: 123,
              }),
          ),
        ).rejects.toMatchObject({
          code: -32602,
          message: "Invalid params",
        });
      });

      it.each([
        [
          AGENT_METHODS.session_new,
          { cwd: "/", mcpServers: Array(100_000).fill(0) },
        ],
        ["vendor/items", Array(100_000).fill(0)],
      ])(
        "keeps the error small when %s receives many invalid items",
        async (method, params) => {
          const appAgent = createAgent({ name: "invalid-items-agent" })
            .onRequest(AGENT_METHODS.session_new, () => ({ sessionId: "s1" }))
            .onRequest("vendor/items", z3.array(z3.string()), () => ({}));

          const error: unknown = await createClient({
            name: "invalid-items-client",
          })
            .connectWith(connectionTarget(appAgent), (agent) =>
              agent.request(method, params),
            )
            .catch((reason: unknown) => reason);

          expect(error).toMatchObject({ code: -32602 });
          expect(JSON.stringify(error).length).toBeLessThan(10_000);
        },
      );

      it("propagates agent-to-client request errors through prompt handlers", async () => {
        let successCalled = false;

        const appAgent = createAgent({ name: "error-parity-agent" })
          .onRequest(AGENT_METHODS.session_new, () => ({
            sessionId: "error-parity-session",
          }))
          .onRequest(AGENT_METHODS.session_prompt, async (c) => {
            await c.client.request(CLIENT_METHODS.session_request_permission, {
              sessionId: c.params.sessionId,
              toolCall: {
                title: "Execute command",
                kind: "execute",
                status: "pending",
                toolCallId: "error-parity-tool",
                content: [],
              },
              options: [
                { kind: "allow_once", name: "Allow", optionId: "allow" },
              ],
            });
            successCalled = true;
            return { stopReason: "end_turn" };
          });

        await expect(
          createClient({ name: "error-parity-client" })
            .onRequest(CLIENT_METHODS.session_request_permission, () => {
              throw new RequestError(-32000, "permission failed");
            })
            .connectWith(connectionTarget(appAgent), async (agent) => {
              const session = await agent.request(AGENT_METHODS.session_new, {
                cwd: "/error-parity",
                mcpServers: [],
              });
              return agent.request(AGENT_METHODS.session_prompt, {
                sessionId: session.sessionId,
                prompt: [{ type: "text", text: "hello" }],
              });
            }),
        ).rejects.toThrow("permission failed");

        expect(successCalled).toBe(false);
      });

      it("keeps agent lifecycle responses equivalent", async () => {
        async function exerciseAgent(agent: ClientContext) {
          const initializeResponse = await agent.request(
            AGENT_METHODS.initialize,
            {
              protocolVersion: PROTOCOL_VERSION,
              clientCapabilities: {},
            },
          );
          const sessionResponse = await agent.request(
            AGENT_METHODS.session_new,
            {
              cwd: "/lifecycle",
              mcpServers: [],
              additionalDirectories: ["/lifecycle/extra"],
            },
          );
          const loadResponse = await agent.request(AGENT_METHODS.session_load, {
            sessionId: sessionResponse.sessionId,
            cwd: "/lifecycle",
            mcpServers: [],
            additionalDirectories: ["/lifecycle/extra"],
          });
          const forkResponse = await agent.request(AGENT_METHODS.session_fork, {
            sessionId: sessionResponse.sessionId,
            cwd: "/lifecycle",
            additionalDirectories: ["/lifecycle/extra"],
          });
          const listResponse = await agent.request(
            AGENT_METHODS.session_list,
            {},
          );
          const resumeResponse = await agent.request(
            AGENT_METHODS.session_resume,
            {
              sessionId: sessionResponse.sessionId,
              cwd: "/lifecycle",
              additionalDirectories: ["/lifecycle/extra"],
            },
          );
          const deleteResponse = await agent.request(
            AGENT_METHODS.session_delete,
            {
              sessionId: sessionResponse.sessionId,
            },
          );
          const closeResponse = await agent.request(
            AGENT_METHODS.session_close,
            {
              sessionId: sessionResponse.sessionId,
            },
          );
          const setModeResponse = await agent.request(
            AGENT_METHODS.session_set_mode,
            {
              sessionId: sessionResponse.sessionId,
              modeId: "ask",
            },
          );
          const configResponse = await agent.request(
            AGENT_METHODS.session_set_config_option,
            {
              sessionId: sessionResponse.sessionId,
              configId: "model",
              value: "fast",
            },
          );
          const authNoneResponse = await agent.request(
            AGENT_METHODS.authenticate,
            {
              methodId: "none",
            },
          );
          const authOauthResponse = await agent.request(
            AGENT_METHODS.authenticate,
            {
              methodId: "oauth",
            },
          );

          return {
            initializeResponse,
            sessionResponse,
            loadResponse,
            forkResponse,
            listResponse,
            resumeResponse,
            deleteResponse,
            closeResponse,
            setModeResponse,
            configResponse,
            authNoneResponse,
            authOauthResponse,
          };
        }

        const received: Record<string, unknown> = {};
        const handlers = {
          initialize(params: InitializeRequest): InitializeResponse {
            received.initialize = params;
            return {
              protocolVersion: params.protocolVersion,
              agentCapabilities: { loadSession: true },
              authMethods: [],
              _meta: { transport },
            };
          },
          newSession(params: NewSessionRequest): NewSessionResponse {
            received.newSession = params;
            return {
              sessionId: "lifecycle-session",
              _meta: { createdBy: transport },
            };
          },
          loadSession(params: LoadSessionRequest): LoadSessionResponse {
            received.loadSession = params;
            return {};
          },
          unstable_forkSession(
            params: ForkSessionRequest,
          ): ForkSessionResponse {
            received.forkSession = params;
            return { sessionId: "forked-lifecycle-session" };
          },
          listSessions(params: ListSessionsRequest): ListSessionsResponse {
            received.listSessions = params;
            return { sessions: [] };
          },
          resumeSession(params: ResumeSessionRequest): ResumeSessionResponse {
            received.resumeSession = params;
            return {};
          },
          deleteSession(_params: sdk.DeleteSessionRequest): void {},
          closeSession(_params: sdk.CloseSessionRequest): void {},
          setSessionMode(_params: sdk.SetSessionModeRequest): void {},
          setSessionConfigOption(_params: sdk.SetSessionConfigOptionRequest) {
            return {
              configOptions: [
                {
                  type: "select" as const,
                  id: "model",
                  name: "Model",
                  currentValue: "fast",
                  options: [
                    {
                      value: "fast",
                      name: "Fast",
                    },
                  ],
                },
              ],
              currentValues: {
                model: "fast",
              },
            };
          },
          authenticate(
            params: AuthenticateRequest,
          ): AuthenticateResponse | void {
            if (params.methodId === "none") {
              return;
            }

            return { _meta: { methodId: params.methodId } };
          },
          prompt(_params: PromptRequest): PromptResponse {
            return { stopReason: "end_turn" };
          },
          cancel(_params: CancelNotification): void {},
        };

        const appAgent = createAgent({ name: "lifecycle-parity-agent" })
          .onRequest(AGENT_METHODS.initialize, (c) =>
            handlers.initialize(c.params),
          )
          .onRequest(AGENT_METHODS.session_new, (c) =>
            handlers.newSession(c.params),
          )
          .onRequest(AGENT_METHODS.session_load, (c) =>
            handlers.loadSession(c.params),
          )
          .onRequest(AGENT_METHODS.session_fork, (c) =>
            handlers.unstable_forkSession(c.params),
          )
          .onRequest(AGENT_METHODS.session_list, (c) =>
            handlers.listSessions(c.params),
          )
          .onRequest(AGENT_METHODS.session_resume, (c) =>
            handlers.resumeSession(c.params),
          )
          .onRequest(AGENT_METHODS.session_delete, (c) =>
            handlers.deleteSession(c.params),
          )
          .onRequest(AGENT_METHODS.session_close, (c) =>
            handlers.closeSession(c.params),
          )
          .onRequest(AGENT_METHODS.session_set_mode, (c) =>
            handlers.setSessionMode(c.params),
          )
          .onRequest(AGENT_METHODS.session_set_config_option, (c) =>
            handlers.setSessionConfigOption(c.params),
          )
          .onRequest(AGENT_METHODS.authenticate, (c) =>
            handlers.authenticate(c.params),
          )
          .onRequest(AGENT_METHODS.session_prompt, (c) =>
            handlers.prompt(c.params),
          )
          .onNotification(AGENT_METHODS.session_cancel, (c) =>
            handlers.cancel(c.params),
          );

        const result = await createClient({
          name: "lifecycle-parity-client",
        }).connectWith(connectionTarget(appAgent), exerciseAgent);

        expect(result.initializeResponse).toEqual({
          protocolVersion: PROTOCOL_VERSION,
          agentCapabilities: { loadSession: true },
          authMethods: [],
          _meta: { transport },
        });
        expect(result.sessionResponse).toEqual({
          sessionId: "lifecycle-session",
          _meta: { createdBy: transport },
        });
        expect(result.loadResponse).toEqual({});
        expect(result.forkResponse).toEqual({
          sessionId: "forked-lifecycle-session",
        });
        expect(result.listResponse).toEqual({ sessions: [] });
        expect(result.resumeResponse).toEqual({});
        expect(result.deleteResponse).toEqual({});
        expect(result.closeResponse).toEqual({});
        expect(result.setModeResponse).toEqual({});
        expect(result.configResponse.configOptions).toEqual([
          {
            type: "select",
            id: "model",
            name: "Model",
            currentValue: "fast",
            options: [
              {
                value: "fast",
                name: "Fast",
              },
            ],
          },
        ]);
        expect(result.authNoneResponse).toEqual({});
        expect(result.authOauthResponse).toEqual({
          _meta: { methodId: "oauth" },
        });
        expect(received.newSession).toMatchObject({
          cwd: "/lifecycle",
          additionalDirectories: ["/lifecycle/extra"],
        });
        expect(received.loadSession).toMatchObject({
          sessionId: "lifecycle-session",
          additionalDirectories: ["/lifecycle/extra"],
        });
        expect(received.forkSession).toMatchObject({
          sessionId: "lifecycle-session",
          additionalDirectories: ["/lifecycle/extra"],
        });
        expect(received.resumeSession).toMatchObject({
          sessionId: "lifecycle-session",
          additionalDirectories: ["/lifecycle/extra"],
        });
      });

      it("keeps agent-to-client helper calls equivalent", async () => {
        const events: string[] = [];
        async function runPrompt(agent: ClientContext) {
          const session = await agent.request(AGENT_METHODS.session_new, {
            cwd: "/client-helpers",
            mcpServers: [],
          });
          return agent.request(AGENT_METHODS.session_prompt, {
            sessionId: session.sessionId,
            prompt: [{ type: "text", text: "use client helpers" }],
          });
        }

        const clientHandlers = {
          requestPermission(
            params: RequestPermissionRequest,
          ): RequestPermissionResponse {
            events.push(`permission:${params.toolCall.toolCallId}`);
            return { outcome: { outcome: "selected", optionId: "allow" } };
          },
          sessionUpdate(params: SessionNotification): void {
            events.push(`update:${params.sessionId}`);
          },
          writeTextFile(params: WriteTextFileRequest): WriteTextFileResponse {
            events.push(`write:${params.path}:${params.content}`);
            return {};
          },
          readTextFile(params: ReadTextFileRequest): ReadTextFileResponse {
            events.push(`read:${params.path}`);
            return { content: "file contents" };
          },
          createTerminal(_params: sdk.CreateTerminalRequest) {
            events.push("terminal:create");
            return { terminalId: "terminal-1" };
          },
          terminalOutput(_params: sdk.TerminalOutputRequest) {
            events.push("terminal:output");
            return { output: "hello", truncated: false };
          },
          waitForTerminalExit(_params: sdk.WaitForTerminalExitRequest) {
            events.push("terminal:wait");
            return { exitCode: 0 };
          },
          killTerminal(_params: sdk.KillTerminalRequest): void {
            events.push("terminal:kill");
          },
          releaseTerminal(_params: sdk.ReleaseTerminalRequest): void {
            events.push("terminal:release");
          },
        };

        async function handlePrompt(
          client: AgentContext,
          params: PromptRequest,
        ): Promise<PromptResponse> {
          await client.request(CLIENT_METHODS.fs_write_text_file, {
            sessionId: params.sessionId,
            path: "/client-helpers.txt",
            content: "hello",
          });
          const read = await client.request(CLIENT_METHODS.fs_read_text_file, {
            sessionId: params.sessionId,
            path: "/client-helpers.txt",
          });
          events.push(`content:${read.content}`);
          const permission = await client.request(
            CLIENT_METHODS.session_request_permission,
            {
              sessionId: params.sessionId,
              toolCall: {
                title: "Execute command",
                kind: "execute",
                status: "pending",
                toolCallId: "client-helper-tool",
                content: [],
              },
              options: [
                { kind: "allow_once", name: "Allow", optionId: "allow" },
              ],
            },
          );
          events.push(`outcome:${permission.outcome.outcome}`);
          const terminal = await client.request(
            CLIENT_METHODS.terminal_create,
            {
              sessionId: params.sessionId,
              command: "echo hello",
            },
          );
          const output = await client.request(CLIENT_METHODS.terminal_output, {
            sessionId: params.sessionId,
            terminalId: terminal.terminalId,
          });
          events.push(`terminal-content:${output.output}`);
          const exit = await client.request(
            CLIENT_METHODS.terminal_wait_for_exit,
            {
              sessionId: params.sessionId,
              terminalId: terminal.terminalId,
            },
          );
          events.push(`exit:${exit.exitCode}`);
          await client.request(CLIENT_METHODS.terminal_kill, {
            sessionId: params.sessionId,
            terminalId: terminal.terminalId,
          });
          await client.request(CLIENT_METHODS.terminal_release, {
            sessionId: params.sessionId,
            terminalId: terminal.terminalId,
          });
          await client.notify(CLIENT_METHODS.session_update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "done" },
            },
          });
          return { stopReason: "end_turn" };
        }

        const appAgent = createAgent({ name: "client-helper-parity-agent" })
          .onRequest(AGENT_METHODS.session_new, () => ({
            sessionId: "client-helper-session",
          }))
          .onRequest(AGENT_METHODS.session_prompt, (c) =>
            handlePrompt(c.client, c.params),
          );

        await expect(
          createClient({ name: "client-helper-parity-client" })
            .onRequest(CLIENT_METHODS.session_request_permission, (c) =>
              clientHandlers.requestPermission(c.params),
            )
            .onNotification(CLIENT_METHODS.session_update, (c) =>
              clientHandlers.sessionUpdate(c.params),
            )
            .onRequest(CLIENT_METHODS.fs_write_text_file, (c) =>
              clientHandlers.writeTextFile(c.params),
            )
            .onRequest(CLIENT_METHODS.fs_read_text_file, (c) =>
              clientHandlers.readTextFile(c.params),
            )
            .onRequest(CLIENT_METHODS.terminal_create, (c) =>
              clientHandlers.createTerminal(c.params),
            )
            .onRequest(CLIENT_METHODS.terminal_output, (c) =>
              clientHandlers.terminalOutput(c.params),
            )
            .onRequest(CLIENT_METHODS.terminal_wait_for_exit, (c) =>
              clientHandlers.waitForTerminalExit(c.params),
            )
            .onRequest(CLIENT_METHODS.terminal_kill, (c) =>
              clientHandlers.killTerminal(c.params),
            )
            .onRequest(CLIENT_METHODS.terminal_release, (c) =>
              clientHandlers.releaseTerminal(c.params),
            )
            .connectWith(connectionTarget(appAgent), runPrompt),
        ).resolves.toEqual({ stopReason: "end_turn" });

        expect(events).toEqual([
          "write:/client-helpers.txt:hello",
          "read:/client-helpers.txt",
          "content:file contents",
          "permission:client-helper-tool",
          "outcome:selected",
          "terminal:create",
          "terminal:output",
          "terminal-content:hello",
          "terminal:wait",
          "exit:0",
          "terminal:kill",
          "terminal:release",
          "update:client-helper-session",
        ]);
      });

      it("keeps provider and NES request lifecycles equivalent", async () => {
        async function exerciseAgent(agent: ClientContext) {
          const providers = await agent.request(
            AGENT_METHODS.providers_list,
            {},
          );
          const set = await agent.request(AGENT_METHODS.providers_set, {
            providerId: "main",
            apiType: "openai",
            baseUrl: "https://llm-gateway.corp.example.com/openai/v1",
          });
          const disable = await agent.request(AGENT_METHODS.providers_disable, {
            providerId: "main",
          });
          const start = await agent.request<StartNesResponse>(
            nes.AGENT_METHODS.nes_start,
            {
              workspaceUri: "file:///workspace",
              workspaceFolders: [{ uri: "file:///workspace/app", name: "app" }],
            },
          );
          const suggest = await agent.request<SuggestNesResponse>(
            nes.AGENT_METHODS.nes_suggest,
            {
              sessionId: start.sessionId,
              position: { line: 0, character: 5 },
              triggerKind: "manual",
              uri: "file:///workspace/app/main.ts",
              version: 1,
            },
          );
          const close = await agent.request<CloseNesResponse>(
            nes.AGENT_METHODS.nes_close,
            {
              sessionId: start.sessionId,
            },
          );

          return { providers, set, disable, start, suggest, close };
        }

        const events: string[] = [];
        const handlers = {
          unstable_listProviders(
            _params: ListProvidersRequest,
          ): ListProvidersResponse {
            events.push("providers:list");
            return {
              providers: [
                {
                  providerId: "main",
                  supported: ["openai"],
                  required: true,
                  current: {
                    apiType: "openai",
                    baseUrl: "https://api.openai.com/v1",
                  },
                },
              ],
            };
          },
          unstable_setProvider(params: SetProviderRequest): void {
            events.push(`providers:set:${params.providerId}:${params.apiType}`);
          },
          unstable_disableProvider(
            params: DisableProviderRequest,
          ): DisableProviderResponse {
            events.push(`providers:disable:${params.providerId}`);
            return {};
          },
          unstable_startNes(params: StartNesRequest): StartNesResponse {
            events.push(`nes:start:${params.workspaceUri}`);
            return { sessionId: "nes-parity-session" };
          },
          unstable_suggestNes(params: SuggestNesRequest): SuggestNesResponse {
            events.push(`nes:suggest:${params.uri}:${params.triggerKind}`);
            return {
              suggestions: [
                {
                  kind: "edit",
                  id: "suggestion-1",
                  uri: params.uri,
                  edits: [
                    {
                      range: {
                        start: { line: 0, character: 0 },
                        end: { line: 0, character: 5 },
                      },
                      newText: "hello",
                    },
                  ],
                },
              ],
            };
          },
          unstable_closeNes(params: CloseNesRequest): CloseNesResponse {
            events.push(`nes:close:${params.sessionId}`);
            return {};
          },
        };

        const appAgent = nes
          .agent({ name: "provider-nes-parity-agent" })
          .onRequest(AGENT_METHODS.providers_list, (c) =>
            handlers.unstable_listProviders(c.params),
          )
          .onRequest(AGENT_METHODS.providers_set, (c) =>
            handlers.unstable_setProvider(c.params),
          )
          .onRequest(AGENT_METHODS.providers_disable, (c) =>
            handlers.unstable_disableProvider(c.params),
          )
          .onRequest(nes.AGENT_METHODS.nes_start, (c) =>
            handlers.unstable_startNes(c.params),
          )
          .onRequest(nes.AGENT_METHODS.nes_suggest, (c) =>
            handlers.unstable_suggestNes(c.params),
          )
          .onRequest(nes.AGENT_METHODS.nes_close, (c) =>
            handlers.unstable_closeNes(c.params),
          );

        const result = await createClient({
          name: "provider-nes-parity-client",
        }).connectWith(connectionTarget(appAgent), exerciseAgent);

        expect(result.providers.providers).toHaveLength(1);
        expect(result.set).toEqual({});
        expect(result.disable).toEqual({});
        expect(result.start).toEqual({ sessionId: "nes-parity-session" });
        expect(result.suggest.suggestions).toEqual([
          {
            kind: "edit",
            id: "suggestion-1",
            uri: "file:///workspace/app/main.ts",
            edits: [
              {
                range: {
                  start: { line: 0, character: 0 },
                  end: { line: 0, character: 5 },
                },
                newText: "hello",
              },
            ],
          },
        ]);
        expect(result.close).toEqual({});
        expect(events).toEqual([
          "providers:list",
          "providers:set:main:openai",
          "providers:disable:main",
          "nes:start:file:///workspace",
          "nes:suggest:file:///workspace/app/main.ts:manual",
          "nes:close:nes-parity-session",
        ]);
      });

      it("keeps agent notification handlers equivalent", async () => {
        const notifications: unknown[] = [];
        async function sendNotifications(agent: ClientContext) {
          await agent.notify(nes.AGENT_METHODS.document_did_open, {
            sessionId: "notification-session",
            uri: "file:///workspace/file.ts",
            languageId: "typescript",
            version: 1,
            text: "const value = 1;",
          });
          await agent.notify(nes.AGENT_METHODS.document_did_change, {
            sessionId: "notification-session",
            uri: "file:///workspace/file.ts",
            version: 2,
            contentChanges: [{ text: "const value = 2;" }],
          });
          await agent.notify(nes.AGENT_METHODS.document_did_save, {
            sessionId: "notification-session",
            uri: "file:///workspace/file.ts",
          });
          await agent.notify(nes.AGENT_METHODS.document_did_focus, {
            sessionId: "notification-session",
            uri: "file:///workspace/file.ts",
            version: 2,
            position: { line: 0, character: 12 },
            visibleRange: {
              start: { line: 0, character: 0 },
              end: { line: 1, character: 0 },
            },
          });
          await agent.notify(nes.AGENT_METHODS.document_did_close, {
            sessionId: "notification-session",
            uri: "file:///workspace/file.ts",
          });
          await agent.notify(nes.AGENT_METHODS.nes_accept, {
            sessionId: "notification-session",
            id: "suggestion-1",
          });
          await agent.notify(nes.AGENT_METHODS.nes_reject, {
            sessionId: "notification-session",
            id: "suggestion-2",
            reason: "rejected",
          });
        }

        const handlers = {
          unstable_didOpenDocument(params: DidOpenDocumentNotification): void {
            notifications.push(["open", params.uri, params.version]);
          },
          unstable_didChangeDocument(
            params: DidChangeDocumentNotification,
          ): void {
            notifications.push(["change", params.uri, params.version]);
          },
          unstable_didSaveDocument(params: DidSaveDocumentNotification): void {
            notifications.push(["save", params.uri]);
          },
          unstable_didFocusDocument(
            params: DidFocusDocumentNotification,
          ): void {
            notifications.push(["focus", params.uri, params.version]);
          },
          unstable_didCloseDocument(
            params: DidCloseDocumentNotification,
          ): void {
            notifications.push(["close", params.uri]);
          },
          unstable_acceptNes(params: AcceptNesNotification): void {
            notifications.push(["accept", params.id]);
          },
          unstable_rejectNes(params: RejectNesNotification): void {
            notifications.push(["reject", params.id, params.reason]);
          },
        };

        const appAgent = nes
          .agent({ name: "notification-parity-agent" })
          .onNotification(nes.AGENT_METHODS.document_did_open, (c) =>
            handlers.unstable_didOpenDocument(c.params),
          )
          .onNotification(nes.AGENT_METHODS.document_did_change, (c) =>
            handlers.unstable_didChangeDocument(c.params),
          )
          .onNotification(nes.AGENT_METHODS.document_did_save, (c) =>
            handlers.unstable_didSaveDocument(c.params),
          )
          .onNotification(nes.AGENT_METHODS.document_did_focus, (c) =>
            handlers.unstable_didFocusDocument(c.params),
          )
          .onNotification(nes.AGENT_METHODS.document_did_close, (c) =>
            handlers.unstable_didCloseDocument(c.params),
          )
          .onNotification(nes.AGENT_METHODS.nes_accept, (c) =>
            handlers.unstable_acceptNes(c.params),
          )
          .onNotification(nes.AGENT_METHODS.nes_reject, (c) =>
            handlers.unstable_rejectNes(c.params),
          );

        await createClient({
          name: "notification-parity-client",
        }).connectWith(connectionTarget(appAgent), sendNotifications);

        await vi.waitFor(() => {
          expect(notifications).toEqual([
            ["open", "file:///workspace/file.ts", 1],
            ["change", "file:///workspace/file.ts", 2],
            ["save", "file:///workspace/file.ts"],
            ["focus", "file:///workspace/file.ts", 2],
            ["close", "file:///workspace/file.ts"],
            ["accept", "suggestion-1"],
            ["reject", "suggestion-2", "rejected"],
          ]);
        });
      });

      it("keeps elicitation handlers equivalent", async () => {
        const received: unknown[] = [];
        const elicitationRequest: CreateElicitationRequest = {
          sessionId: "elicitation-session",
          mode: "form",
          message: "Name",
          requestedSchema: {
            type: "object",
            properties: { name: { type: "string" } },
          },
        };

        const appClient = createClient({ name: "elicitation-parity-client" })
          .onRequest(CLIENT_METHODS.elicitation_create, (c) => {
            received.push(["create", c.params.message]);
            return {
              action: "accept",
              content: { name: "Alice" },
            };
          })
          .onNotification(CLIENT_METHODS.elicitation_complete, (c) => {
            received.push(["complete", c.params.elicitationId]);
          });

        await expect(
          createAgent({ name: "elicitation-parity-agent" }).connectWith(
            clientConnectionTarget(appClient),
            async (client) => {
              const response = await client.request(
                CLIENT_METHODS.elicitation_create,
                elicitationRequest,
              );
              await client.notify(CLIENT_METHODS.elicitation_complete, {
                elicitationId: "elicitation-1",
              });
              return response;
            },
          ),
        ).resolves.toEqual({
          action: "accept",
          content: { name: "Alice" },
        });

        await vi.waitFor(() => {
          expect(received).toEqual([
            ["create", "Name"],
            ["complete", "elicitation-1"],
          ]);
        });
      });
    },
  );

  it("returns promises from typed request methods", async () => {
    const events: string[] = [];

    const appAgent = createAgent({ name: "promise-agent" })
      .onRequest(AGENT_METHODS.initialize, (c) => {
        events.push(`initialize:${c.params.protocolVersion}`);
        return {
          protocolVersion: c.params.protocolVersion,
          agentCapabilities: { loadSession: false },
          authMethods: [],
        };
      })
      .onRequest(AGENT_METHODS.session_new, (c) => {
        events.push(`new:${c.params.cwd}`);
        return { sessionId: "promise-session" };
      });

    const result = await createClient({ name: "promise-client" }).connectWith(
      appAgent,
      async (agent) => {
        const initializeResponse = await agent.request(
          AGENT_METHODS.initialize,
          {
            protocolVersion: PROTOCOL_VERSION,
            clientCapabilities: {},
          },
        );

        const sessionResponse = await agent.request(AGENT_METHODS.session_new, {
          cwd: "/promise-app",
          mcpServers: [],
        });

        return { initializeResponse, sessionResponse };
      },
    );

    expect(result.initializeResponse.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(result.sessionResponse.sessionId).toBe("promise-session");
    expect(events).toEqual([
      `initialize:${PROTOCOL_VERSION}`,
      "new:/promise-app",
    ]);
  });

  it("registers app handlers by method name", async () => {
    const events: string[] = [];

    const appAgent = createAgent({ name: "method-name-agent" })
      .onRequest(AGENT_METHODS.initialize, (c) => {
        events.push(`initialize:${c.params.protocolVersion}`);
        return {
          protocolVersion: c.params.protocolVersion,
          agentCapabilities: { loadSession: false },
          authMethods: [],
        };
      })
      .onRequest(AGENT_METHODS.session_new, (c) => {
        events.push(`new:${c.params.cwd}`);
        return { sessionId: "method-name-session" };
      })
      .onRequest("session/prompt", async (c) => {
        events.push(`prompt:${c.params.sessionId}`);
        const permission = await c.client.request(
          CLIENT_METHODS.session_request_permission,
          {
            sessionId: c.params.sessionId,
            toolCall: {
              title: "Edit file",
              kind: "edit",
              status: "pending",
              toolCallId: "method-name-tool",
              content: [],
              locations: [],
            },
            options: [{ kind: "allow_once", name: "Allow", optionId: "allow" }],
          },
        );
        events.push(`permission:${permission.outcome.outcome}`);
        await c.client.notify(CLIENT_METHODS.session_update, {
          sessionId: c.params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "ok" },
          },
        });
        return { stopReason: "end_turn" };
      })
      .onNotification(AGENT_METHODS.session_cancel, (c) => {
        events.push(`cancel:${c.params.sessionId}`);
      })
      .onNotification(
        "_com.example/agent-event",
        (params) => ({
          message: String((params as { message?: unknown }).message),
        }),
        (c) => {
          events.push(`custom:${c.params.message}`);
        },
      );

    const result = await createClient({ name: "method-name-client" })
      .onRequest(CLIENT_METHODS.session_request_permission, (c) => {
        events.push(`request:${c.params.toolCall.toolCallId}`);
        return { outcome: { outcome: "selected", optionId: "allow" } };
      })
      .onNotification("session/update", (c) => {
        events.push(`update:${c.params.sessionId}`);
      })
      .connectWith(appAgent, async (agent) => {
        const initializeResponse = await agent.request(
          AGENT_METHODS.initialize,
          {
            protocolVersion: PROTOCOL_VERSION,
            clientCapabilities: {},
          },
        );
        const sessionResponse = await agent.request(AGENT_METHODS.session_new, {
          cwd: "/method-name",
          mcpServers: [],
        });
        const promptResponse = await agent.request(
          AGENT_METHODS.session_prompt,
          {
            sessionId: sessionResponse.sessionId,
            prompt: [{ type: "text", text: "hello" }],
          },
        );
        await agent.notify("_com.example/agent-event", {
          message: "parsed",
        });
        await agent.notify(AGENT_METHODS.session_cancel, {
          sessionId: sessionResponse.sessionId,
        });

        return { initializeResponse, promptResponse, sessionResponse };
      });

    expect(result.initializeResponse.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(result.sessionResponse.sessionId).toBe("method-name-session");
    expect(result.promptResponse.stopReason).toBe("end_turn");
    expect(events).toEqual([
      `initialize:${PROTOCOL_VERSION}`,
      "new:/method-name",
      "prompt:method-name-session",
      "request:method-name-tool",
      "permission:selected",
      "update:method-name-session",
      "custom:parsed",
      "cancel:method-name-session",
    ]);
  });

  it("accepts synchronous client and agent handlers", async () => {
    const client = createAgent()
      .onRequest(AGENT_METHODS.session_new, () => ({
        sessionId: "sync-session",
      }))
      .connect(
        ndJsonStream(agentToClient.writable, clientToAgent.readable),
      ).client;
    const agent = createClient()
      .onRequest(CLIENT_METHODS.session_request_permission, () => ({
        outcome: { outcome: "cancelled" },
      }))
      .connect(
        ndJsonStream(clientToAgent.writable, agentToClient.readable),
      ).agent;

    expect(
      await client.request(CLIENT_METHODS.session_request_permission, {
        sessionId: "sync-session",
        toolCall: {
          title: "Read",
          kind: "read",
          status: "pending",
          toolCallId: "sync-tool",
          content: [],
        },
        options: [{ kind: "reject_once", name: "Reject", optionId: "reject" }],
      }),
    ).toEqual({ outcome: { outcome: "cancelled" } });
    expect(
      await agent.request(AGENT_METHODS.session_new, {
        cwd: "/sync",
        mcpServers: [],
      }),
    ).toEqual({ sessionId: "sync-session" });
  });

  it("supports awaiting outbound requests from handlers", async () => {
    const events: string[] = [];

    const appAgent = createAgent({ name: "handler-await-agent" })
      .onRequest(AGENT_METHODS.session_new, () => ({
        sessionId: "handler-await-session",
      }))
      .onRequest(AGENT_METHODS.session_prompt, async (c) => {
        events.push(`prompt:${c.params.sessionId}`);
        const permission = await c.client.request(
          CLIENT_METHODS.session_request_permission,
          {
            sessionId: c.params.sessionId,
            toolCall: {
              title: "Execute command",
              kind: "execute",
              status: "pending",
              toolCallId: "handler-await-tool",
              content: [
                { type: "content", content: { type: "text", text: "ls" } },
              ],
            },
            options: [
              { kind: "allow_once", name: "Allow", optionId: "allow" },
              { kind: "reject_once", name: "Reject", optionId: "reject" },
            ],
          },
        );
        events.push(`permission:${permission.outcome.outcome}`);
        return { stopReason: "end_turn" };
      });

    const promptResponse = await createClient({ name: "handler-await-client" })
      .onRequest(CLIENT_METHODS.session_request_permission, (c) => {
        events.push(`request:${c.params.toolCall.toolCallId}`);
        return {
          outcome: { outcome: "selected", optionId: "allow" },
        };
      })
      .connectWith(appAgent, async (agent) => {
        const session = await agent.request(AGENT_METHODS.session_new, {
          cwd: "/handler-await",
          mcpServers: [],
        });
        return agent.request(AGENT_METHODS.session_prompt, {
          sessionId: session.sessionId,
          prompt: [{ type: "text", text: "hello" }],
        });
      });

    expect(promptResponse.stopReason).toBe("end_turn");
    expect(events).toEqual([
      "prompt:handler-await-session",
      "request:handler-await-tool",
      "permission:selected",
    ]);
  });

  it("forwards awaited outbound request errors from handlers", async () => {
    let successCalled = false;

    const appAgent = createAgent({ name: "handler-await-error-agent" })
      .onRequest(AGENT_METHODS.session_new, () => ({
        sessionId: "handler-await-error-session",
      }))
      .onRequest(AGENT_METHODS.session_prompt, async (c) => {
        await c.client.request(CLIENT_METHODS.session_request_permission, {
          sessionId: c.params.sessionId,
          toolCall: {
            title: "Execute command",
            kind: "execute",
            status: "pending",
            toolCallId: "handler-await-error-tool",
            content: [
              {
                type: "content",
                content: { type: "text", text: "delete files" },
              },
            ],
          },
          options: [
            { kind: "allow_once", name: "Allow", optionId: "allow" },
            { kind: "reject_once", name: "Reject", optionId: "reject" },
          ],
        });
        successCalled = true;
        return { stopReason: "end_turn" };
      });

    await expect(
      createClient({ name: "handler-await-error-client" })
        .onRequest(CLIENT_METHODS.session_request_permission, () => {
          throw new RequestError(-32000, "permission failed");
        })
        .connectWith(appAgent, async (agent) => {
          const session = await agent.request(AGENT_METHODS.session_new, {
            cwd: "/handler-await-error",
            mcpServers: [],
          });
          return agent.request(AGENT_METHODS.session_prompt, {
            sessionId: session.sessionId,
            prompt: [{ type: "text", text: "hello" }],
          });
        }),
    ).rejects.toThrow("permission failed");
    expect(successCalled).toBe(false);
  });

  it("supports session builders with active session reads", async () => {
    const events: string[] = [];

    createAgent({ name: "session-agent" })
      .onRequest(AGENT_METHODS.session_new, (c) => {
        events.push(
          `new:${c.params.cwd}:${c.params.additionalDirectories?.join(",")}`,
        );
        return { sessionId: "active-session" };
      })
      .onRequest(AGENT_METHODS.session_prompt, async (c) => {
        events.push(`prompt:${c.params.sessionId}:${c.params.prompt.length}`);
        await c.client.notify(CLIENT_METHODS.session_update, {
          sessionId: c.params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: "hello ",
            },
          },
        });
        await c.client.notify(CLIENT_METHODS.session_update, {
          sessionId: c.params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: "world",
            },
          },
        });
        return { stopReason: "end_turn" };
      })
      .connect(ndJsonStream(agentToClient.writable, clientToAgent.readable));

    const result = await createClient({ name: "session-client" }).connectWith(
      ndJsonStream(clientToAgent.writable, agentToClient.readable),
      async (agent) =>
        agent
          .buildSession("/session-app")
          .withAdditionalDirectories(["/extra"])
          .withSession(async (session) => {
            const promptResponse = session.prompt("hello");
            const output = await session.readText();
            return {
              output,
              response: await promptResponse,
              sessionId: session.sessionId,
            };
          }),
    );

    expect(result.sessionId).toBe("active-session");
    expect(result.output).toBe("hello world");
    expect(result.response.stopReason).toBe("end_turn");
    expect(events).toEqual([
      "new:/session-app:/extra",
      "prompt:active-session:1",
    ]);
  });

  it("delivers session updates to active sessions when a sessionUpdate handler is registered", async () => {
    const observedUpdates: string[] = [];

    const appAgent = createAgent({ name: "session-observer-agent" })
      .onRequest(AGENT_METHODS.session_new, () => ({
        sessionId: "observed-session",
      }))
      .onRequest(AGENT_METHODS.session_prompt, async (c) => {
        await c.client.notify(CLIENT_METHODS.session_update, {
          sessionId: c.params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: "observed ",
            },
          },
        });
        await c.client.notify(CLIENT_METHODS.session_update, {
          sessionId: c.params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: "stream",
            },
          },
        });
        return { stopReason: "end_turn" };
      });

    const result = await createClient({ name: "session-observer-client" })
      .onNotification(CLIENT_METHODS.session_update, (c) => {
        if (
          c.params.update.sessionUpdate === "agent_message_chunk" &&
          c.params.update.content.type === "text"
        ) {
          observedUpdates.push(c.params.update.content.text);
        }
      })
      .connectWith(appAgent, async (agent) =>
        agent
          .buildSession({ cwd: "/session-observer", mcpServers: [] })
          .withSession(async (session) => {
            const response = session.prompt("hello");
            return {
              output: await session.readText(),
              response: await response,
            };
          }),
      );

    expect(result.output).toBe("observed stream");
    expect(result.response.stopReason).toBe("end_turn");
    expect(observedUpdates).toEqual(["observed ", "stream"]);
  });

  it("collects active session updates before the prompt response", async () => {
    const appAgent = createAgent({ name: "active-session-order-agent" })
      .onRequest(AGENT_METHODS.session_new, () => ({
        sessionId: "active-session-order",
      }))
      .onRequest(AGENT_METHODS.session_prompt, async (c) => {
        await c.client.notify(CLIENT_METHODS.session_update, {
          sessionId: c.params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: "ordered ",
            },
          },
        });
        await c.client.notify(CLIENT_METHODS.session_update, {
          sessionId: c.params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: "updates",
            },
          },
        });
        return { stopReason: "end_turn" };
      });

    const result = await createClient({
      name: "active-session-order-client",
    }).connectWith(appAgent, async (agent) =>
      agent
        .buildSession("/active-session-order")
        .withSession(async (session) => {
          const response = session.prompt("hello");
          return {
            output: await session.readText(),
            response: await response,
          };
        }),
    );

    expect(result.output).toBe("ordered updates");
    expect(result.response.stopReason).toBe("end_turn");
  });

  it("keeps active sessions usable after prompt errors", async () => {
    let promptCalls = 0;
    const appAgent = createAgent({ name: "prompt-error-agent" })
      .onRequest(AGENT_METHODS.session_new, () => ({
        sessionId: "prompt-error-session",
      }))
      .onRequest(AGENT_METHODS.session_prompt, async (c) => {
        promptCalls += 1;

        if (promptCalls === 1) {
          throw new RequestError(-32000, "turn failed");
        }

        await c.client.notify(CLIENT_METHODS.session_update, {
          sessionId: c.params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: "recovered",
            },
          },
        });
        return { stopReason: "end_turn" };
      });

    const result = await createClient({
      name: "prompt-error-client",
    }).connectWith(appAgent, async (agent) => {
      const session = await agent.buildSession("/prompt-error").start();
      try {
        await expect(session.prompt("fail")).rejects.toThrow("turn failed");

        const response = session.prompt("recover");
        return {
          output: await session.readText(),
          response: await response,
        };
      } finally {
        session.dispose();
      }
    });

    expect(result.output).toBe("recovered");
    expect(result.response.stopReason).toBe("end_turn");
    expect(promptCalls).toBe(2);
  });

  it("delivers early session updates to active sessions", async () => {
    const update = await createClient({
      name: "early-update-client",
    }).connectWith(
      ndJsonStream(clientToAgent.writable, agentToClient.readable),
      async (agent) => {
        const sessionPromise = agent.buildSession("/early-update").start();

        const requestReader = clientToAgent.readable.getReader();
        const { value: requestChunk } = await requestReader.read();
        requestReader.releaseLock();
        const { id: requestId } = JSON.parse(
          new TextDecoder().decode(requestChunk),
        );

        const writer = agentToClient.writable.getWriter();
        await writer.write(
          new TextEncoder().encode(
            JSON.stringify({
              jsonrpc: "2.0",
              id: requestId,
              result: { sessionId: "early-update-session" },
            }) +
              "\n" +
              JSON.stringify({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: "early-update-session",
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: {
                      type: "text",
                      text: "early",
                    },
                  },
                },
              }) +
              "\n",
          ),
        );
        writer.releaseLock();

        const session = await sessionPromise;
        try {
          return await Promise.race([
            session.nextUpdate(),
            new Promise<never>((_, reject) =>
              setTimeout(
                () =>
                  reject(
                    new Error("Timed out waiting for early session update"),
                  ),
                100,
              ),
            ),
          ]);
        } finally {
          session.dispose();
        }
      },
    );

    if (update.kind !== "session_update") {
      throw new Error(`Expected session update, got ${update.kind}`);
    }
    expect(update.notification.sessionId).toBe("early-update-session");
    expect(update.update).toEqual({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: "early",
      },
    });
  });

  it("delivers early session updates when a sessionUpdate handler is registered", async () => {
    const observedUpdates: string[] = [];
    const update = await createClient({
      name: "early-update-observer-client",
    })
      .onNotification(CLIENT_METHODS.session_update, (c) => {
        if (
          c.params.update.sessionUpdate === "agent_message_chunk" &&
          c.params.update.content.type === "text"
        ) {
          observedUpdates.push(c.params.update.content.text);
        }
      })
      .connectWith(
        ndJsonStream(clientToAgent.writable, agentToClient.readable),
        async (agent) => {
          const sessionPromise = agent
            .buildSession("/early-update-observer")
            .start();

          const requestReader = clientToAgent.readable.getReader();
          const { value: requestChunk } = await requestReader.read();
          requestReader.releaseLock();
          const { id: requestId } = JSON.parse(
            new TextDecoder().decode(requestChunk),
          );

          const writer = agentToClient.writable.getWriter();
          await writer.write(
            new TextEncoder().encode(
              JSON.stringify({
                jsonrpc: "2.0",
                id: requestId,
                result: { sessionId: "early-update-observer-session" },
              }) +
                "\n" +
                JSON.stringify({
                  jsonrpc: "2.0",
                  method: "session/update",
                  params: {
                    sessionId: "early-update-observer-session",
                    update: {
                      sessionUpdate: "agent_message_chunk",
                      content: {
                        type: "text",
                        text: "early-observed",
                      },
                    },
                  },
                }) +
                "\n",
            ),
          );
          writer.releaseLock();

          const session = await sessionPromise;
          try {
            return await Promise.race([
              session.nextUpdate(),
              new Promise<never>((_, reject) =>
                setTimeout(
                  () =>
                    reject(
                      new Error(
                        "Timed out waiting for observed early session update",
                      ),
                    ),
                  100,
                ),
              ),
            ]);
          } finally {
            session.dispose();
          }
        },
      );

    if (update.kind !== "session_update") {
      throw new Error(`Expected session update, got ${update.kind}`);
    }
    expect(update.notification.sessionId).toBe("early-update-observer-session");
    expect(update.update).toEqual({
      sessionUpdate: "agent_message_chunk",
      content: {
        type: "text",
        text: "early-observed",
      },
    });
    expect(observedUpdates).toContain("early-observed");
  });

  it("does not cache session updates handled without an active session", async () => {
    const observed = Promise.withResolvers<void>();
    let pendingUpdate: Promise<unknown> | undefined;

    const run = createClient({
      name: "observed-update-cache-client",
    })
      .onNotification(CLIENT_METHODS.session_update, (c) => {
        if (
          c.params.update.sessionUpdate === "agent_message_chunk" &&
          c.params.update.content.type === "text" &&
          c.params.update.content.text === "observed-only"
        ) {
          observed.resolve();
        }
      })
      .connectWith(
        ndJsonStream(clientToAgent.writable, agentToClient.readable),
        async (agent) => {
          const sessionResponse = agent.request(AGENT_METHODS.session_new, {
            cwd: "/observed-update-cache",
            mcpServers: [],
          });

          const requestReader = clientToAgent.readable.getReader();
          const { value: requestChunk } = await requestReader.read();
          requestReader.releaseLock();
          const { id: requestId } = JSON.parse(
            new TextDecoder().decode(requestChunk),
          );

          const writer = agentToClient.writable.getWriter();
          await writer.write(
            new TextEncoder().encode(
              JSON.stringify({
                jsonrpc: "2.0",
                id: requestId,
                result: { sessionId: "observed-update-cache-session" },
              }) +
                "\n" +
                JSON.stringify({
                  jsonrpc: "2.0",
                  method: "session/update",
                  params: {
                    sessionId: "observed-update-cache-session",
                    update: {
                      sessionUpdate: "agent_message_chunk",
                      content: {
                        type: "text",
                        text: "observed-only",
                      },
                    },
                  },
                }) +
                "\n",
            ),
          );
          writer.releaseLock();

          await sessionResponse;
          await observed.promise;

          const sessionPromise = agent
            .buildSession("/observed-update-cache-active")
            .start();
          const activeRequestReader = clientToAgent.readable.getReader();
          const { value: activeRequestChunk } =
            await activeRequestReader.read();
          activeRequestReader.releaseLock();
          const { id: activeRequestId } = JSON.parse(
            new TextDecoder().decode(activeRequestChunk),
          );

          const activeWriter = agentToClient.writable.getWriter();
          await activeWriter.write(
            new TextEncoder().encode(
              JSON.stringify({
                jsonrpc: "2.0",
                id: activeRequestId,
                result: { sessionId: "observed-update-cache-active-session" },
              }) + "\n",
            ),
          );
          activeWriter.releaseLock();

          const session = await sessionPromise;
          try {
            pendingUpdate = session.nextUpdate();
            await agentToClient.writable.close();
            return await pendingUpdate;
          } finally {
            session.dispose();
          }
        },
      );

    await expect(run).rejects.toThrow("ACP connection closed");
    expect(pendingUpdate).toBeDefined();
    await expect(pendingUpdate!).rejects.toThrow("ACP connection closed");
  });

  it("rejects pending active session reads when disposed", async () => {
    const appAgent = createAgent({ name: "dispose-session-agent" }).onRequest(
      AGENT_METHODS.session_new,
      () => ({ sessionId: "dispose-session" }),
    );

    await createClient({ name: "dispose-session-client" }).connectWith(
      appAgent,
      async (agent) => {
        const session = await agent.buildSession("/dispose-session").start();
        const pendingUpdate = session.nextUpdate();
        session.dispose();
        await expect(pendingUpdate).rejects.toThrow("Active session disposed");
      },
    );
  });

  it("rejects pending active session reads when the connection closes", async () => {
    const disposed = Promise.withResolvers<void>();
    let pendingUpdate: Promise<unknown> | undefined;

    const run = createClient({
      name: "closed-session-client",
    }).connectWith(
      ndJsonStream(clientToAgent.writable, agentToClient.readable),
      async (agent) => {
        const sessionPromise = agent
          .buildSession("/closed-active-session")
          .start();

        const requestReader = clientToAgent.readable.getReader();
        const { value: requestChunk } = await requestReader.read();
        requestReader.releaseLock();
        const { id: requestId } = JSON.parse(
          new TextDecoder().decode(requestChunk),
        );

        const writer = agentToClient.writable.getWriter();
        await writer.write(
          new TextEncoder().encode(
            JSON.stringify({
              jsonrpc: "2.0",
              id: requestId,
              result: { sessionId: "closed-active-session" },
            }) + "\n",
          ),
        );
        writer.releaseLock();

        const session = await sessionPromise;
        try {
          pendingUpdate = session.nextUpdate();
          await agentToClient.writable.close();
          return await pendingUpdate;
        } finally {
          session.dispose();
          disposed.resolve();
        }
      },
    );

    await expect(run).rejects.toThrow("ACP connection closed");
    expect(pendingUpdate).toBeDefined();
    await expect(
      Promise.race([
        pendingUpdate!,
        new Promise<never>((_, reject) =>
          setTimeout(
            () =>
              reject(
                new Error(
                  "Timed out waiting for connection-close session update rejection",
                ),
              ),
            100,
          ),
        ),
      ]),
    ).rejects.toThrow("ACP connection closed");
    await expect(
      Promise.race([
        disposed.promise,
        new Promise<never>((_, reject) =>
          setTimeout(
            () =>
              reject(new Error("Timed out waiting for active session cleanup")),
            100,
          ),
        ),
      ]),
    ).resolves.toBeUndefined();
  });

  it("processes notification after response when both arrive in quick succession", async () => {
    const events: string[] = [];
    const {
      promise: sessionNotification,
      resolve: resolveSessionNotification,
    } = Promise.withResolvers<void>();

    const connection = createClient()
      .onNotification(CLIENT_METHODS.session_update, () => {
        events.push("SessionNotification");
        resolveSessionNotification();
      })
      .connect(
        ndJsonStream(clientToAgent.writable, agentToClient.readable),
      ).agent;

    const newSessionResponse = connection
      .request(AGENT_METHODS.session_new, { cwd: "/test", mcpServers: [] })
      .then((result) => {
        // Record the new session response event
        events.push("NewSessionResponse");
        return result;
      });

    // Get the NewSessionRequest ID
    const requestReader = clientToAgent.readable.getReader();
    const { value: requestChunk } = await requestReader.read();
    requestReader.releaseLock();
    const { id: requestId } = JSON.parse(
      new TextDecoder().decode(requestChunk),
    );

    // Write response and notification in quick succession
    const sessionId = "test-session";
    const writer = agentToClient.writable.getWriter();
    await writer.write(
      new TextEncoder().encode(
        JSON.stringify({
          jsonrpc: "2.0",
          id: requestId,
          result: { sessionId },
        }) + "\n",
      ),
    );
    await writer.write(
      new TextEncoder().encode(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "available_commands_update",
              availableCommands: [],
            },
          },
        }) + "\n",
      ),
    );
    writer.releaseLock();

    await newSessionResponse;
    await sessionNotification;

    expect(events).toEqual(["NewSessionResponse", "SessionNotification"]);
  });

  it("processes notification after response when both arrive in the same chunk", async () => {
    const events: string[] = [];
    const {
      promise: sessionNotification,
      resolve: resolveSessionNotification,
    } = Promise.withResolvers<void>();

    const connection = createClient()
      .onNotification(CLIENT_METHODS.session_update, () => {
        events.push("SessionNotification");
        resolveSessionNotification();
      })
      .connect(
        ndJsonStream(clientToAgent.writable, agentToClient.readable),
      ).agent;

    const newSessionResponse = connection
      .request(AGENT_METHODS.session_new, { cwd: "/test", mcpServers: [] })
      .then((result) => {
        events.push("NewSessionResponse");
        return result;
      });

    const requestReader = clientToAgent.readable.getReader();
    const { value: requestChunk } = await requestReader.read();
    requestReader.releaseLock();
    const { id: requestId } = JSON.parse(
      new TextDecoder().decode(requestChunk),
    );

    const sessionId = "test-session";
    const writer = agentToClient.writable.getWriter();
    await writer.write(
      new TextEncoder().encode(
        JSON.stringify({
          jsonrpc: "2.0",
          id: requestId,
          result: { sessionId },
        }) +
          "\n" +
          JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId,
              update: {
                sessionUpdate: "available_commands_update",
                availableCommands: [],
              },
            },
          }) +
          "\n",
      ),
    );
    writer.releaseLock();

    await newSessionResponse;
    await sessionNotification;

    expect(events).toEqual(["NewSessionResponse", "SessionNotification"]);
  });

  it("normalizes null results for known empty object responses", async () => {
    const connection = createClient().connect(
      ndJsonStream(clientToAgent.writable, agentToClient.readable),
    ).agent;

    const authenticateResponse = connection.request(
      AGENT_METHODS.authenticate,
      {
        methodId: "test",
      },
    );

    const requestReader = clientToAgent.readable.getReader();
    const { value: requestChunk } = await requestReader.read();
    requestReader.releaseLock();
    const { id: requestId } = JSON.parse(
      new TextDecoder().decode(requestChunk),
    );

    const writer = agentToClient.writable.getWriter();
    await writer.write(
      new TextEncoder().encode(
        JSON.stringify({
          jsonrpc: "2.0",
          id: requestId,
          result: null,
        }) + "\n",
      ),
    );
    writer.releaseLock();

    await expect(authenticateResponse).resolves.toEqual({});
  });

  it("handles initialize method", async () => {
    createAgent()
      .onRequest(AGENT_METHODS.initialize, ({ params }) => {
        return {
          protocolVersion: params.protocolVersion,
          agentCapabilities: { loadSession: true },
          authMethods: [
            {
              id: "oauth",
              name: "OAuth",
              description: "Authenticate with OAuth",
            },
          ],
        };
      })
      .connect(ndJsonStream(agentToClient.writable, clientToAgent.readable));
    const agentConnection = createClient().connect(
      ndJsonStream(clientToAgent.writable, agentToClient.readable),
    ).agent;

    // Test initialize request
    const response = await agentConnection.request(AGENT_METHODS.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: {
          readTextFile: false,
          writeTextFile: false,
        },
      },
    });

    expect(response.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(response.agentCapabilities?.loadSession).toBe(true);
    expect(response.authMethods).toHaveLength(1);
    expect(response.authMethods?.[0].id).toBe("oauth");
  });

  it("strips unknown properties on known incoming params", async () => {
    let receivedInitializeParams: Record<string, unknown> | undefined;
    let receivedSessionUpdate: Record<string, unknown> | undefined;

    const agentConnection = createClient()
      .onNotification(CLIENT_METHODS.session_update, ({ params }) => {
        receivedSessionUpdate = params as unknown as Record<string, unknown>;
      })
      .connect(
        ndJsonStream(clientToAgent.writable, agentToClient.readable),
      ).agent;
    const clientConnection = createAgent()
      .onRequest(AGENT_METHODS.initialize, ({ params }) => {
        receivedInitializeParams = params as unknown as Record<string, unknown>;
        return {
          protocolVersion: PROTOCOL_VERSION,
          agentCapabilities: { loadSession: false },
          authMethods: [],
        };
      })
      .connect(
        ndJsonStream(agentToClient.writable, clientToAgent.readable),
      ).client;

    await agentConnection.request(AGENT_METHODS.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: {
          readTextFile: false,
          writeTextFile: false,
          experimentalFs: true,
        },
        customCapability: {
          enabled: true,
        },
      },
      extraTopLevel: "keep me",
    } as any);

    await clientConnection.notify(CLIENT_METHODS.session_update, {
      sessionId: "test-session",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: "Hello from agent",
        },
        extraUpdateField: {
          keep: true,
        },
      },
      extraNotificationField: "keep this too",
    } as any);

    await vi.waitFor(() => {
      expect(receivedInitializeParams).not.toHaveProperty("extraTopLevel");
      expect(receivedInitializeParams).not.toHaveProperty(
        "clientCapabilities.customCapability",
      );
      expect(receivedInitializeParams).not.toHaveProperty(
        "clientCapabilities.fs.experimentalFs",
      );

      expect(receivedSessionUpdate).not.toHaveProperty(
        "extraNotificationField",
      );
      expect(receivedSessionUpdate).not.toHaveProperty(
        "update.extraUpdateField",
      );
    });
  });

  it("handles extension methods and notifications", async () => {
    const extensionLog: string[] = [];

    const agentConnection = createClient()
      .onRequest("*", ({ method, params }) => {
        if (method === "_com.example/ping") {
          return { response: "pong", params };
        }
        throw new Error(`Unknown method: ${method}`);
      })
      .onNotification("*", ({ method }) => {
        extensionLog.push(`client fallback: ${method}`);
      })
      .connect(
        ndJsonStream(clientToAgent.writable, agentToClient.readable),
      ).agent;
    const clientConnection = createAgent()
      .onRequest("*", ({ method, params }) => {
        if (method === "_com.example/echo") {
          return { echo: params };
        }
        throw new Error(`Unknown method: ${method}`);
      })
      .onNotification("*", ({ method }) => {
        extensionLog.push(`agent fallback: ${method}`);
      })
      .connect(
        ndJsonStream(agentToClient.writable, clientToAgent.readable),
      ).client;

    // Test agent calling client extension method
    const clientResponse = await clientConnection.request<{
      response: string;
      params: Record<string, unknown>;
    }>("_com.example/ping", {
      data: "test",
    });
    expect(clientResponse).toEqual({
      response: "pong",
      params: { data: "test" },
    });

    // Test client calling agent extension method
    const agentResponse = await agentConnection.request<{
      echo: Record<string, unknown>;
    }>("_com.example/echo", {
      message: "hello",
    });
    expect(agentResponse).toEqual({ echo: { message: "hello" } });

    // Test extension notifications
    await clientConnection.notify("_com.example/client-notify", {
      info: "client notification",
    });
    await agentConnection.notify("_com.example/agent-notify", {
      info: "agent notification",
    });

    // Verify notifications were logged
    await vi.waitFor(() => {
      expect(extensionLog).toContain(
        "client fallback: _com.example/client-notify",
      );
      expect(extensionLog).toContain(
        "agent fallback: _com.example/agent-notify",
      );
    });
  });

  it("passes unregistered MCP routes to fallback handlers", async () => {
    const extensionLog: string[] = [];

    const agentConnection = createClient()
      .onRequest("*", ({ method, params }) => {
        extensionLog.push(`client request: ${method}`);
        return { side: "client", method, params };
      })
      .onNotification("*", ({ method }) => {
        extensionLog.push(`client notification: ${method}`);
      })
      .connect(
        ndJsonStream(clientToAgent.writable, agentToClient.readable),
      ).agent;
    const clientConnection = createAgent()
      .onRequest("*", ({ method, params }) => {
        extensionLog.push(`agent request: ${method}`);
        return { side: "agent", method, params };
      })
      .onNotification("*", ({ method }) => {
        extensionLog.push(`agent notification: ${method}`);
      })
      .connect(
        ndJsonStream(agentToClient.writable, clientToAgent.readable),
      ).client;

    await agentConnection.notify(AGENT_METHODS.mcp_message, {
      serverId: "test-mcp-server",
      requestId: "mcp-request",
      method: "notifications/progress",
      params: { progressToken: "progress-1", progress: 1 },
    });

    await expect(
      clientConnection.request(CLIENT_METHODS.mcp_message, {
        serverId: "test-mcp-server",
        requestId: "mcp-request",
        method: "tools/list",
        params: {},
      }),
    ).resolves.toMatchObject({
      side: "client",
      method: CLIENT_METHODS.mcp_message,
    });

    await vi.waitFor(() => {
      expect(extensionLog).toEqual([
        `agent notification: ${AGENT_METHODS.mcp_message}`,
        `client request: ${CLIENT_METHODS.mcp_message}`,
      ]);
    });
  });

  it("handles optional extension methods correctly", async () => {
    const agentConnection = createClient().connect(
      ndJsonStream(clientToAgent.writable, agentToClient.readable),
    ).agent;
    const clientConnection = createAgent().connect(
      ndJsonStream(agentToClient.writable, clientToAgent.readable),
    ).client;

    // Test that calling extension methods on connections without them throws method not found
    try {
      await clientConnection.request("_com.example/ping", { data: "test" });
      expect.fail("Should have thrown method not found error");
    } catch (error: any) {
      expect(error.code).toBe(-32601); // Method not found
      expect(error.data.method).toBe("_com.example/ping");
    }

    try {
      await agentConnection.request("_com.example/echo", {
        message: "hello",
      });
      expect.fail("Should have thrown method not found error");
    } catch (error: any) {
      expect(error.code).toBe(-32601); // Method not found
      expect(error.data.method).toBe("_com.example/echo");
    }

    // Notifications should be ignored when not implemented (no error thrown)
    await clientConnection.notify("_com.example/notify", {
      info: "test",
    });
    await agentConnection.notify("_com.example/notify", {
      info: "test",
    });
  });

  it("resolves closed promise when stream ends", async () => {
    const closeLog: string[] = [];

    const agentConnection = createClient().connect(
      ndJsonStream(clientToAgent.writable, agentToClient.readable),
    );
    const clientConnection = createAgent().connect(
      ndJsonStream(agentToClient.writable, clientToAgent.readable),
    );

    // Listen for close via signal
    agentConnection.signal.addEventListener("abort", () => {
      closeLog.push("agent connection closed (signal)");
    });

    clientConnection.signal.addEventListener("abort", () => {
      closeLog.push("client connection closed (signal)");
    });

    // Verify connections are not closed yet
    expect(agentConnection.signal.aborted).toBe(false);
    expect(clientConnection.signal.aborted).toBe(false);
    expect(closeLog).toHaveLength(0);

    // Close the streams by closing the writable ends
    await clientToAgent.writable.close();
    await agentToClient.writable.close();

    // Wait for closed promises to resolve
    await agentConnection.closed;
    await clientConnection.closed;

    // Verify connections are now closed
    expect(agentConnection.signal.aborted).toBe(true);
    expect(clientConnection.signal.aborted).toBe(true);
    expect(closeLog).toContain("agent connection closed (signal)");
    expect(closeLog).toContain("client connection closed (signal)");
  });

  it("rejects connectWith when the stream closes before the operation finishes", async () => {
    let readableController!: ReadableStreamDefaultController<AnyMessage>;
    const run = Connection.builder().connectWith(
      {
        readable: new ReadableStream<AnyMessage>({
          start(controller) {
            readableController = controller;
          },
        }),
        writable: new WritableStream<AnyMessage>(),
      },
      async () => new Promise<never>(() => {}),
    );

    readableController.close();

    await expect(run).rejects.toThrow("ACP connection closed");
  });

  it("lets observer receive handlers pass messages through by default", async () => {
    const clientToServer = new TransformStream<AnyMessage>();
    const serverToClient = new TransformStream<AnyMessage>();
    const observed: string[] = [];

    const server = Connection.builder()
      .onReceiveMessage((message) => {
        observed.push(`${message.kind}:${message.method}`);
      })
      .onReceiveRequest(
        "example/ping",
        (params) => params as { value: string },
        async (request, responder) => {
          await responder.respond({ echoed: request.value });
        },
      )
      .connect({
        readable: clientToServer.readable,
        writable: serverToClient.writable,
      });
    const client = Connection.builder().connect({
      readable: serverToClient.readable,
      writable: clientToServer.writable,
    });

    try {
      await expect(
        client.sendRequest("example/ping", { value: "hello" }),
      ).resolves.toEqual({ echoed: "hello" });
      expect(observed).toEqual(["request:example/ping"]);
    } finally {
      client.close();
      server.close();
      await Promise.all([client.closed, server.closed]);
    }
  });

  it("cancels the receive reader when connectWith closes", async () => {
    const { promise: canceled, resolve: resolveCanceled } =
      Promise.withResolvers<void>();

    await expect(
      Connection.builder().connectWith(
        {
          readable: new ReadableStream<AnyMessage>({
            cancel() {
              resolveCanceled();
            },
          }),
          writable: new WritableStream<AnyMessage>(),
        },
        () => "done",
      ),
    ).resolves.toBe("done");

    await expect(canceled).resolves.toBeUndefined();
  });

  it("cancels newline-delimited JSON input when connectWith closes", async () => {
    const { promise: canceled, resolve: resolveCanceled } =
      Promise.withResolvers<unknown>();
    const input = new ReadableStream<Uint8Array>({
      cancel(reason) {
        resolveCanceled(reason);
      },
    });

    await expect(
      Connection.builder().connectWith(
        ndJsonStream(new WritableStream<Uint8Array>(), input),
        () => "done",
      ),
    ).resolves.toBe("done");

    const reason = await canceled;
    expect(reason).toBeInstanceOf(Error);
    expect((reason as Error).message).toBe("ACP connection closed");
    await vi.waitFor(() => {
      const inputReader = input.getReader();
      inputReader.releaseLock();
    });
  });

  it("does not dispatch incoming messages after connectWith closes", async () => {
    const input = new TransformStream<AnyMessage>();
    const output = new TransformStream<AnyMessage>();
    const handled: unknown[] = [];

    await expect(
      Connection.builder()
        .onReceiveNotification(
          "late/notification",
          (params) => params,
          (params) => {
            handled.push(params);
          },
        )
        .connectWith(
          {
            readable: input.readable,
            writable: output.writable,
          },
          () => "done",
        ),
    ).resolves.toBe("done");

    const writer = input.writable.getWriter();
    try {
      await writer.write({
        jsonrpc: "2.0",
        method: "late/notification",
        params: { afterClose: true },
      });
    } catch {
      // Closing the connection may cancel the readable side before the peer writes.
    } finally {
      writer.releaseLock();
    }

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(handled).toEqual([]);
  });

  it("allows connectWith operations to return synchronously", async () => {
    const result = await Connection.builder().connectWith(
      {
        readable: new ReadableStream<AnyMessage>(),
        writable: new WritableStream<AnyMessage>(),
      },
      () => "done",
    );

    expect(result).toBe("done");
  });

  it("rejects connectWith with the stream error while the operation is pending", async () => {
    let readableController!: ReadableStreamDefaultController<AnyMessage>;
    const run = Connection.builder().connectWith(
      {
        readable: new ReadableStream<AnyMessage>({
          start(controller) {
            readableController = controller;
          },
        }),
        writable: new WritableStream<AnyMessage>(),
      },
      async () => new Promise<never>(() => {}),
    );

    readableController.error(new Error("stream exploded"));

    await expect(run).rejects.toThrow("stream exploded");
  });

  it("propagates input stream errors through ndJsonStream", async () => {
    const inputStream = new ReadableStream<Uint8Array>({
      start(controller) {
        // Simulate a process crash after partial data
        controller.error(new Error("process exited with code 1"));
      },
    });
    const outputStream = new WritableStream<Uint8Array>();

    const connection = createClient().connect(
      ndJsonStream(outputStream, inputStream),
    );

    await expect(connection.closed).resolves.toBeUndefined();
    expect(connection.signal.aborted).toBe(true);
  });

  it("rejects pending requests when input stream errors via ndJsonStream", async () => {
    let errorController!: ReadableStreamDefaultController<Uint8Array>;

    const inputStream = new ReadableStream<Uint8Array>({
      start(controller) {
        errorController = controller;
      },
    });
    const outputStream = new WritableStream<Uint8Array>();

    const connection = createClient().connect(
      ndJsonStream(outputStream, inputStream),
    );

    const requestPromise = connection.agent.request(AGENT_METHODS.session_new, {
      cwd: "/test",
      mcpServers: [],
    });

    errorController.error(new Error("process exited with code 1"));

    await expect(requestPromise).rejects.toThrow("process exited with code 1");
  });

  it("rejects pending requests when the stream errors", async () => {
    let readableController!: ReadableStreamDefaultController<AnyMessage>;

    const connection = createClient().connect({
      readable: new ReadableStream<AnyMessage>({
        start(controller) {
          readableController = controller;
        },
      }),
      writable: new WritableStream<AnyMessage>({
        async write() {
          // no-op
        },
      }),
    });

    const requestPromise = connection.agent.request(AGENT_METHODS.session_new, {
      cwd: "/test",
      mcpServers: [],
    });
    const error = new Error("stream exploded");

    readableController.error(error);

    await expect(requestPromise).rejects.toThrow("stream exploded");
    await expect(connection.closed).resolves.toBeUndefined();
    expect(connection.signal.aborted).toBe(true);
  });

  it("rejects pending requests when the writable stream errors", async () => {
    const writeError = new Error("write failed");

    const connection = createClient().connect({
      readable: new ReadableStream<AnyMessage>({
        // Never produces messages; stays open.
        start() {},
      }),
      writable: new WritableStream<AnyMessage>({
        async write() {
          throw writeError;
        },
      }),
    });

    const requestPromise = connection.agent.request(AGENT_METHODS.session_new, {
      cwd: "/test",
      mcpServers: [],
    });

    await expect(requestPromise).rejects.toThrow("write failed");
    await expect(connection.closed).resolves.toBeUndefined();
    expect(connection.signal.aborted).toBe(true);
  });

  it("rejects notifications when the writable stream errors", async () => {
    const writeError = new Error("write failed");

    const connection = createClient().connect({
      readable: new ReadableStream<AnyMessage>({
        // Never produces messages; stays open.
        start() {},
      }),
      writable: new WritableStream<AnyMessage>({
        async write() {
          throw writeError;
        },
      }),
    });

    await expect(
      connection.agent.notify(AGENT_METHODS.session_cancel, {
        sessionId: "test-session",
      }),
    ).rejects.toThrow("write failed");
    await expect(connection.closed).resolves.toBeUndefined();
    expect(connection.signal.aborted).toBe(true);
  });

  it("rejects requests issued after the connection is closed", async () => {
    const connection = createClient().connect({
      readable: new ReadableStream<AnyMessage>({
        start(controller) {
          // Close the readable stream immediately so the connection closes.
          controller.close();
        },
      }),
      writable: new WritableStream<AnyMessage>({
        async write() {
          // no-op
        },
      }),
    });

    await connection.closed;
    expect(connection.signal.aborted).toBe(true);

    await expect(
      connection.agent.request(AGENT_METHODS.session_new, {
        cwd: "/test",
        mcpServers: [],
      }),
    ).rejects.toThrow("ACP connection closed");
  });

  it("rejects requests issued after the connection closes with a falsy reason", async () => {
    const connection = createClient().connect({
      readable: new ReadableStream<AnyMessage>({
        start(controller) {
          controller.error(0);
        },
      }),
      writable: new WritableStream<AnyMessage>({
        async write() {
          // no-op
        },
      }),
    });

    await connection.closed;
    expect(connection.signal.aborted).toBe(true);

    await expect(
      connection.agent.request(AGENT_METHODS.session_new, {
        cwd: "/test",
        mcpServers: [],
      }),
    ).rejects.toBe(0);
  });

  it("supports removing signal event listeners", async () => {
    const closeLog: string[] = [];

    const agentConnection = createClient().connect(
      ndJsonStream(clientToAgent.writable, agentToClient.readable),
    );

    createAgent().connect(
      ndJsonStream(agentToClient.writable, clientToAgent.readable),
    );

    // Register and then remove a listener
    const listener = () => {
      closeLog.push("this should not be called");
    };

    agentConnection.signal.addEventListener("abort", listener);
    agentConnection.signal.removeEventListener("abort", listener);

    // Register another listener that should be called
    agentConnection.signal.addEventListener("abort", () => {
      closeLog.push("agent connection closed");
    });

    // Close the streams
    await clientToAgent.writable.close();
    await agentToClient.writable.close();

    // Wait for closed promise
    await agentConnection.closed;

    // Verify only the non-removed listener was called
    expect(closeLog).toEqual(["agent connection closed"]);
    expect(closeLog).not.toContain("this should not be called");
  });

  it("handles methods returning response objects with _meta or void", async () => {
    // Create client that returns both response objects and void
    class TestClient {
      async writeTextFile(
        _params: WriteTextFileRequest,
      ): Promise<WriteTextFileResponse> {
        // Return response object with _meta
        return {
          _meta: {
            timestamp: new Date().toISOString(),
            version: "1.0.0",
          },
        };
      }
      async readTextFile(
        _params: ReadTextFileRequest,
      ): Promise<ReadTextFileResponse> {
        return {
          content: "test content",
          _meta: {
            encoding: "utf-8",
          },
        };
      }
      async requestPermission(
        _params: RequestPermissionRequest,
      ): Promise<RequestPermissionResponse> {
        return {
          outcome: {
            outcome: "selected",
            optionId: "allow",
          },
          _meta: {
            userId: "test-user",
          },
        };
      }
      async sessionUpdate(_params: SessionNotification): Promise<void> {
        // Returns void
      }
    }

    // Create agent that returns both response objects and void
    class TestAgent {
      async initialize(params: InitializeRequest): Promise<InitializeResponse> {
        return {
          protocolVersion: params.protocolVersion,
          agentCapabilities: { loadSession: true },
          _meta: {
            agentVersion: "2.0.0",
          },
        };
      }
      async newSession(
        _params: NewSessionRequest,
      ): Promise<NewSessionResponse> {
        return {
          sessionId: "test-session",
          _meta: {
            sessionType: "ephemeral",
          },
        };
      }
      async loadSession(
        _params: LoadSessionRequest,
      ): Promise<LoadSessionResponse> {
        // Test returning minimal response
        return {};
      }
      async authenticate(
        params: AuthenticateRequest,
      ): Promise<AuthenticateResponse | void> {
        if (params.methodId === "none") {
          // Test returning void
          return;
        }
        // Test returning response with _meta
        return {
          _meta: {
            authenticated: true,
            method: params.methodId,
          },
        };
      }
      async prompt(_params: PromptRequest): Promise<PromptResponse> {
        return { stopReason: "end_turn" };
      }
      async cancel(_params: CancelNotification): Promise<void> {
        // Returns void
      }
    }

    const testClient = new TestClient();
    const agentConnection = createClient()
      .onRequest(CLIENT_METHODS.fs_write_text_file, ({ params }) =>
        testClient.writeTextFile(params),
      )
      .onRequest(CLIENT_METHODS.fs_read_text_file, ({ params }) =>
        testClient.readTextFile(params),
      )
      .connect(
        ndJsonStream(clientToAgent.writable, agentToClient.readable),
      ).agent;
    const testAgent = new TestAgent();
    const clientConnection = createAgent()
      .onRequest(AGENT_METHODS.initialize, ({ params }) =>
        testAgent.initialize(params),
      )
      .onRequest(AGENT_METHODS.session_new, ({ params }) =>
        testAgent.newSession(params),
      )
      .onRequest(AGENT_METHODS.session_load, ({ params }) =>
        testAgent.loadSession(params),
      )
      .onRequest(AGENT_METHODS.authenticate, ({ params }) =>
        testAgent.authenticate(params),
      )
      .connect(
        ndJsonStream(agentToClient.writable, clientToAgent.readable),
      ).client;

    // Test writeTextFile returns response with _meta
    const writeResponse = await clientConnection.request(
      CLIENT_METHODS.fs_write_text_file,
      {
        path: "/test.txt",
        content: "test",
        sessionId: "test-session",
      },
    );
    expect(writeResponse).toEqual({
      _meta: {
        timestamp: expect.any(String),
        version: "1.0.0",
      },
    });

    // Test readTextFile returns response with content and _meta
    const readResponse = await clientConnection.request(
      CLIENT_METHODS.fs_read_text_file,
      {
        path: "/test.txt",
        sessionId: "test-session",
      },
    );
    expect(readResponse.content).toBe("test content");
    expect(readResponse._meta).toEqual({
      encoding: "utf-8",
    });

    // Test initialize with _meta
    const initResponse = await agentConnection.request(
      AGENT_METHODS.initialize,
      {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {},
      },
    );
    expect(initResponse._meta).toEqual({
      agentVersion: "2.0.0",
    });

    // Test authenticate returning void
    const authResponseVoid = await agentConnection.request(
      AGENT_METHODS.authenticate,
      {
        methodId: "none",
      },
    );
    expect(authResponseVoid).toEqual({});

    // Test authenticate returning response with _meta
    const authResponse = await agentConnection.request(
      AGENT_METHODS.authenticate,
      {
        methodId: "oauth",
      },
    );
    expect(authResponse).toEqual({
      _meta: {
        authenticated: true,
        method: "oauth",
      },
    });

    // Test newSession with _meta
    const sessionResponse = await agentConnection.request(
      AGENT_METHODS.session_new,
      {
        cwd: "/test",
        mcpServers: [],
      },
    );
    expect(sessionResponse._meta).toEqual({
      sessionType: "ephemeral",
    });

    // Test loadSession returning minimal response
    const loadResponse = await agentConnection.request(
      AGENT_METHODS.session_load,
      {
        sessionId: "test-session",
        mcpServers: [],
        cwd: "/test",
      },
    );
    expect(loadResponse).toEqual({});
  });

  it("handles NES request lifecycle", async () => {
    let receivedStartRequest: StartNesRequest | undefined;

    class TestClient {
      async writeTextFile(
        _: WriteTextFileRequest,
      ): Promise<WriteTextFileResponse> {
        return {};
      }
      async readTextFile(
        _: ReadTextFileRequest,
      ): Promise<ReadTextFileResponse> {
        return { content: "" };
      }
      async requestPermission(
        _: RequestPermissionRequest,
      ): Promise<RequestPermissionResponse> {
        return { outcome: { outcome: "selected", optionId: "allow" } };
      }
      async sessionUpdate(_: SessionNotification): Promise<void> {}
    }

    class TestAgent {
      async initialize(_: InitializeRequest): Promise<InitializeResponse> {
        return {
          protocolVersion: 1,
          agentCapabilities: { loadSession: false },
          authMethods: [],
        };
      }
      async newSession(_: NewSessionRequest): Promise<NewSessionResponse> {
        return { sessionId: "test-session" };
      }
      async authenticate(_: AuthenticateRequest): Promise<void> {}
      async prompt(_: PromptRequest): Promise<PromptResponse> {
        return { stopReason: "end_turn" };
      }
      async cancel(_: CancelNotification): Promise<void> {}

      async unstable_startNes(
        params: StartNesRequest,
      ): Promise<StartNesResponse> {
        receivedStartRequest = params;
        return { sessionId: "nes-session-1" };
      }
      async unstable_suggestNes(
        _: SuggestNesRequest,
      ): Promise<SuggestNesResponse> {
        return {
          suggestions: [
            {
              kind: "edit",
              id: "sug-1",
              uri: "file:///test.ts",
              edits: [
                {
                  range: {
                    start: { line: 0, character: 0 },
                    end: { line: 0, character: 5 },
                  },
                  newText: "hello",
                },
              ],
            },
          ],
        };
      }
      async unstable_closeNes(_: CloseNesRequest): Promise<CloseNesResponse> {
        return {};
      }
    }

    const implementation = new TestAgent();
    const client = new TestClient();
    const serverConnection = nes
      .agent()
      .onRequest(nes.AGENT_METHODS.nes_start, ({ params }) =>
        implementation.unstable_startNes(params),
      )
      .onRequest(nes.AGENT_METHODS.nes_suggest, ({ params }) =>
        implementation.unstable_suggestNes(params),
      )
      .onRequest(nes.AGENT_METHODS.nes_close, ({ params }) =>
        implementation.unstable_closeNes(params),
      )
      .connect(ndJsonStream(agentToClient.writable, clientToAgent.readable));
    const clientConnection = nes
      .client()
      .onRequest(CLIENT_METHODS.fs_write_text_file, ({ params }) =>
        client.writeTextFile(params),
      )
      .onRequest(CLIENT_METHODS.fs_read_text_file, ({ params }) =>
        client.readTextFile(params),
      )
      .onRequest(CLIENT_METHODS.session_request_permission, ({ params }) =>
        client.requestPermission(params),
      )
      .onNotification(CLIENT_METHODS.session_update, ({ params }) =>
        client.sessionUpdate(params),
      )
      .connect(ndJsonStream(clientToAgent.writable, agentToClient.readable));
    const agentConnection = clientConnection.agent;

    const startResponse = await agentConnection.request(
      nes.AGENT_METHODS.nes_start,
      {
        workspaceUri: "file:///workspace",
        workspaceFolders: [
          { uri: "file:///workspace/frontend", name: "frontend" },
          { uri: "file:///workspace/backend", name: "backend" },
        ],
        repository: {
          name: "my-repo",
          owner: "my-org",
          remoteUrl: "https://github.com/my-org/my-repo.git",
        },
      },
    );
    expect(startResponse).toEqual({ sessionId: "nes-session-1" });
    expect(receivedStartRequest?.workspaceUri).toEqual("file:///workspace");
    expect(receivedStartRequest?.workspaceFolders).toEqual([
      { uri: "file:///workspace/frontend", name: "frontend" },
      { uri: "file:///workspace/backend", name: "backend" },
    ]);
    expect(receivedStartRequest?.repository).toEqual({
      name: "my-repo",
      owner: "my-org",
      remoteUrl: "https://github.com/my-org/my-repo.git",
    });

    const suggestResponse = await agentConnection.request(
      nes.AGENT_METHODS.nes_suggest,
      {
        sessionId: "nes-session-1",
        position: { line: 0, character: 5 },
        triggerKind: "manual",
        uri: "file:///test.ts",
        version: 1,
      },
    );
    expect(suggestResponse).toEqual({
      suggestions: [
        {
          kind: "edit",
          id: "sug-1",
          uri: "file:///test.ts",
          edits: [
            {
              range: {
                start: { line: 0, character: 0 },
                end: { line: 0, character: 5 },
              },
              newText: "hello",
            },
          ],
        },
      ],
    });

    const closeResponse = await agentConnection.request(
      nes.AGENT_METHODS.nes_close,
      {
        sessionId: "nes-session-1",
      },
    );
    expect(closeResponse).toEqual({});
    clientConnection.close();
    serverConnection.close();
  });

  it("handles providers request lifecycle", async () => {
    let receivedSetRequest: SetProviderRequest | undefined;
    let receivedDisableRequest: DisableProviderRequest | undefined;

    createAgent()
      .onRequest(AGENT_METHODS.providers_list, () => {
        return {
          providers: [
            {
              providerId: "main",
              supported: ["anthropic", "openai"],
              required: true,
              current: {
                apiType: "anthropic",
                baseUrl: "https://api.anthropic.com",
              },
            },
            {
              providerId: "openai",
              supported: ["openai"],
              required: false,
            },
            {
              providerId: "azure",
              supported: ["azure"],
              required: false,
              current: null,
            },
          ],
        };
      })
      .onRequest(AGENT_METHODS.providers_set, ({ params }) => {
        receivedSetRequest = params;
      })
      .onRequest(AGENT_METHODS.providers_disable, ({ params }) => {
        receivedDisableRequest = params;
        return {};
      })
      .connect(ndJsonStream(agentToClient.writable, clientToAgent.readable));
    const agentConnection = createClient().connect(
      ndJsonStream(clientToAgent.writable, agentToClient.readable),
    ).agent;

    const listResponse = await agentConnection.request(
      AGENT_METHODS.providers_list,
      {},
    );
    expect(listResponse.providers).toEqual([
      {
        providerId: "main",
        supported: ["anthropic", "openai"],
        required: true,
        current: {
          apiType: "anthropic",
          baseUrl: "https://api.anthropic.com",
        },
      },
      {
        providerId: "openai",
        supported: ["openai"],
        required: false,
      },
      {
        providerId: "azure",
        supported: ["azure"],
        required: false,
        current: null,
      },
    ]);
    expect("current" in listResponse.providers[1]).toBe(false);

    const setResponse = await agentConnection.request(
      AGENT_METHODS.providers_set,
      {
        providerId: "main",
        apiType: "openai",
        baseUrl: "https://llm-gateway.corp.example.com/openai/v1",
        headers: {
          Authorization: "Bearer token",
          "X-Request-Source": "test-client",
        },
      },
    );
    expect(setResponse).toEqual({});
    expect(receivedSetRequest).toEqual({
      providerId: "main",
      apiType: "openai",
      baseUrl: "https://llm-gateway.corp.example.com/openai/v1",
      headers: {
        Authorization: "Bearer token",
        "X-Request-Source": "test-client",
      },
    });

    const disableResponse = await agentConnection.request(
      AGENT_METHODS.providers_disable,
      {
        providerId: "openai",
      },
    );
    expect(disableResponse).toEqual({});
    expect(receivedDisableRequest).toEqual({ providerId: "openai" });
  });

  it("rejects providers requests when agent does not implement handlers", async () => {
    const agentConnection = createClient().connect(
      ndJsonStream(clientToAgent.writable, agentToClient.readable),
    ).agent;
    createAgent().connect(
      ndJsonStream(agentToClient.writable, clientToAgent.readable),
    );

    await expect(
      agentConnection.request(AGENT_METHODS.providers_list, {}),
    ).rejects.toMatchObject({
      code: -32601,
      data: { method: "providers/list" },
    });

    await expect(
      agentConnection.request(AGENT_METHODS.providers_set, {
        providerId: "main",
        apiType: "openai",
        baseUrl: "https://api.openai.com/v1",
      }),
    ).rejects.toMatchObject({
      code: -32601,
      data: { method: "providers/set" },
    });

    await expect(
      agentConnection.request(AGENT_METHODS.providers_disable, {
        providerId: "main",
      }),
    ).rejects.toMatchObject({
      code: -32601,
      data: { method: "providers/disable" },
    });
  });

  it("round-trips the unstable session archive, status, title and auth status methods", async () => {
    const received: Array<{ method: string; params: unknown }> = [];
    const statusUpdates: Array<unknown> = [];

    createAgent()
      .onRequest(AGENT_METHODS.session_archive, ({ method, params }) => {
        received.push({ method, params });
      })
      .onRequest(AGENT_METHODS.session_unarchive, ({ method, params }) => {
        received.push({ method, params });
        return {};
      })
      .onRequest(AGENT_METHODS.session_status, ({ method, params }) => {
        received.push({ method, params });
        return { status: "open" };
      })
      .onRequest(AGENT_METHODS.session_set_title, ({ method, params }) => {
        received.push({ method, params });
        return { title: params.title.trim() };
      })
      .onRequest(AGENT_METHODS.session_list, ({ params }) => {
        received.push({ method: "session/list", params });
        return {
          sessions: [{ sessionId: "s1", cwd: "/work", archived: true }],
        };
      })
      .onRequest(
        AGENT_METHODS.auth_status,
        async ({ method, params, client }) => {
          received.push({ method, params });
          await client.notify(CLIENT_METHODS.auth_status_update, {
            state: "authenticated",
            accounts: [{ label: "Work", active: true }],
          });
          return { state: "future_state", accounts: [] };
        },
      )
      .connect(ndJsonStream(agentToClient.writable, clientToAgent.readable));
    const agent = createClient()
      .onNotification(CLIENT_METHODS.auth_status_update, ({ params }) => {
        statusUpdates.push(params);
      })
      .connect(
        ndJsonStream(clientToAgent.writable, agentToClient.readable),
      ).agent;

    expect(
      await agent.request(AGENT_METHODS.session_archive, { sessionId: "s1" }),
    ).toEqual({});
    expect(
      await agent.request(AGENT_METHODS.session_unarchive, {
        sessionId: "s1",
      }),
    ).toEqual({});
    expect(
      await agent.request(AGENT_METHODS.session_status, { sessionId: "s1" }),
    ).toEqual({ status: "open" });
    expect(
      await agent.request(AGENT_METHODS.session_set_title, {
        sessionId: "s1",
        title: "  Fix the build  ",
      }),
    ).toEqual({ title: "Fix the build" });
    expect(
      await agent.request(AGENT_METHODS.session_list, { archived: "only" }),
    ).toEqual({
      sessions: [{ sessionId: "s1", cwd: "/work", archived: true }],
    });
    // Unknown auth states pass through; clients treat them as `unknown`.
    expect(await agent.request(AGENT_METHODS.auth_status, {})).toEqual({
      state: "future_state",
      accounts: [],
    });
    await vi.waitFor(() => {
      expect(statusUpdates).toEqual([
        { state: "authenticated", accounts: [{ label: "Work", active: true }] },
      ]);
    });

    expect(received).toEqual([
      { method: "session/archive", params: { sessionId: "s1" } },
      { method: "session/unarchive", params: { sessionId: "s1" } },
      { method: "session/status", params: { sessionId: "s1" } },
      {
        method: "session/set_title",
        params: { sessionId: "s1", title: "  Fix the build  " },
      },
      { method: "session/list", params: { archived: "only" } },
      { method: "auth/status", params: {} },
    ]);
    expect(methods.agent.session).toMatchObject({
      archive: "session/archive",
      unarchive: "session/unarchive",
      status: "session/status",
      setTitle: "session/set_title",
    });
    expect(methods.agent.auth.status).toBe("auth/status");
    expect(methods.client.auth.statusUpdate).toBe("auth/status_update");
    expect(sdk.PROXY_METHODS).toEqual({
      proxy_initialize: "proxy/initialize",
      proxy_successor: "proxy/successor",
    });
  });

  it("validates auth/status replies from the wire", async () => {
    let result: unknown = {};
    Connection.builder()
      .onReceiveRequest(
        AGENT_METHODS.auth_status,
        (params) => params,
        (_, responder) => responder.respond(result),
      )
      .connect(ndJsonStream(agentToClient.writable, clientToAgent.readable));
    await createClient().connectWith(
      ndJsonStream(clientToAgent.writable, agentToClient.readable),
      async (agent) => {
        const status = () => agent.request(methods.agent.auth.status, {});
        await expect(status()).rejects.toThrow();
        result = {
          state: "future_state",
          accounts: [{ label: "Work", email: false }, { name: "no label" }],
        };
        await expect(status()).resolves.toEqual({
          state: "future_state",
          accounts: [{ label: "Work" }],
        });
      },
    );
  });

  it("validates the unstable session title and archive filter params", async () => {
    const archivedFilters: unknown[] = [];
    createAgent()
      .onRequest(AGENT_METHODS.session_set_title, ({ params }) => ({
        title: params.title,
      }))
      .onRequest(AGENT_METHODS.session_list, ({ params }) => {
        archivedFilters.push(params.archived);
        if (
          params.archived != null &&
          !["exclude", "include", "only"].includes(params.archived)
        ) {
          throw RequestError.invalidParams({ archived: params.archived });
        }
        return { sessions: [] };
      })
      .connect(ndJsonStream(agentToClient.writable, clientToAgent.readable));
    const agent = createClient().connect(
      ndJsonStream(clientToAgent.writable, agentToClient.readable),
    ).agent;

    // `title` is required and not nullable.
    await expect(
      agent.request(AGENT_METHODS.session_set_title, {
        sessionId: "s1",
        title: null,
      } as unknown as SetSessionTitleRequest),
    ).rejects.toMatchObject({ code: -32602 });
    // A malformed filter fails validation instead of falling back to
    // `exclude`.
    await expect(
      agent.request(AGENT_METHODS.session_list, {
        archived: 42,
      } as unknown as ListSessionsRequest),
    ).rejects.toMatchObject({ code: -32602 });
    // An unknown filter value reaches the handler unchanged, so the agent can
    // reject it with -32602.
    await expect(
      agent.request(AGENT_METHODS.session_list, { archived: "future" }),
    ).rejects.toMatchObject({ code: -32602 });
    expect(archivedFilters).toEqual(["future"]);
  });

  it("rejects session and auth status methods when the agent does not implement them", async () => {
    const agent = createClient().connect(
      ndJsonStream(clientToAgent.writable, agentToClient.readable),
    ).agent;
    createAgent().connect(
      ndJsonStream(agentToClient.writable, clientToAgent.readable),
    );

    for (const [method, params] of [
      [AGENT_METHODS.session_archive, { sessionId: "s1" }],
      [AGENT_METHODS.session_unarchive, { sessionId: "s1" }],
      [AGENT_METHODS.session_status, { sessionId: "s1" }],
      [AGENT_METHODS.session_options, { cwd: "/work" }],
      [AGENT_METHODS.session_set_title, { sessionId: "s1", title: "t" }],
      [AGENT_METHODS.auth_status, {}],
    ] as const) {
      await expect(
        agent.request(method, params as never),
      ).rejects.toMatchObject({ code: -32601, data: { method } });
    }
  });

  it("previews options and sends initial values through the stable session builder", async () => {
    const { initialize, session } = stableSdk.methods.agent;
    const fastOption = {
      type: "boolean" as const,
      id: "fast",
      name: "Fast",
      currentValue: false,
    };
    const optionsRequest = { cwd: "/work", sessionId: "s0" };
    const newSessionRequest = {
      cwd: "/work",
      mcpServers: [],
      configOptions: [
        { configId: "model", value: "model-2" },
        { configId: "fast", type: "boolean", value: true },
      ],
    } satisfies stableSdk.NewSessionRequest;
    const app = stableSdk
      .agent()
      .onRequest(initialize, ({ params }) => {
        expect(
          params.clientCapabilities?.session?.configOptions?.boolean,
        ).toEqual({});
        return {
          protocolVersion: PROTOCOL_VERSION,
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: { options: {} },
          },
        };
      })
      .onRequest(session.options, ({ params }) => {
        expect(params).toEqual(optionsRequest);
        // A bad display entry in the preview does not hide the valid option.
        return { configOptions: [{ malformed: true } as never, fastOption] };
      })
      .onRequest(session.new, ({ params }) => {
        expect(params).toEqual(newSessionRequest);
        return {
          sessionId: "s1",
          configOptions: [{ ...fastOption, currentValue: true }],
        };
      });

    await stableSdk.client().connectWith(app, async (agent) => {
      const init = await agent.request(initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { session: { configOptions: { boolean: {} } } },
      });
      expect(init.agentCapabilities?.sessionCapabilities?.options).toEqual({});
      expect(session.options).toBe("session/options");
      await expect(
        agent.request(session.options, optionsRequest),
      ).resolves.toEqual({
        configOptions: [fastOption],
      });
      await expect(
        agent.request(session.options, {} as never),
      ).rejects.toMatchObject({ code: -32602 });

      const input = structuredClone(newSessionRequest);
      const builder = agent.buildSession(input);
      input.configOptions[0].value = "changed";
      builder.toRequest().configOptions!.pop();
      await builder.withSession((active) => {
        expect(active.newSessionResponse.configOptions).toEqual([
          { ...fastOption, currentValue: true },
        ]);
      });

      await expect(
        agent.request(session.new, {
          cwd: "/work",
          mcpServers: [],
          configOptions: [{ type: "boolean", value: true }],
        } as never),
      ).rejects.toMatchObject({ code: -32602 });
    });
  });

  it("validates session options, session references and account descriptions", () => {
    // Malformed values mean nothing is advertised.
    expect(
      unstableZod.zSessionOptionsResponse.parse({
        modes: 3,
        configOptions: [{ malformed: true }],
      }),
    ).toEqual({ configOptions: [] });
    expect(
      unstableZod.zSessionCapabilities.parse({ options: {} }),
    ).toMatchObject({ options: {} });
    expect(
      unstableZod.zSessionCapabilities.parse({ options: 3 }).options,
    ).toBeUndefined();
    const params = { sessionId: "s1", cwd: "/work", mcpServers: [] };
    const configOptions = [
      { configId: "mode", value: "ask" },
      { configId: "fast", type: "boolean", value: false },
    ];
    for (const validator of [
      unstableZod.zNewSessionRequest,
      unstableZod.zLoadSessionRequest,
      unstableZod.zResumeSessionRequest,
      stableZod.zNewSessionRequest,
      stableZod.zLoadSessionRequest,
      stableZod.zResumeSessionRequest,
    ]) {
      expect(
        validator.parse({ ...params, configOptions: null }).configOptions,
      ).toEqual([]);
      expect(
        validator.parse({ ...params, configOptions }).configOptions,
      ).toEqual(configOptions);
      expect(() =>
        validator.parse({
          ...params,
          configOptions: [{ configId: "mode", type: "boolean", value: "ask" }],
        }),
      ).toThrow();
    }

    expect(
      unstableZod.zToolCallContent.parse({
        type: "session",
        sessionId: "child-1",
      }),
    ).toEqual({ type: "session", sessionId: "child-1" });
    expect(() =>
      unstableZod.zToolCallContent.parse({ type: "session" }),
    ).toThrow();

    expect(
      unstableZod.zAuthStatusResponse.parse({
        state: "authenticated",
        accounts: [
          { label: "Key", description: "API key helper" },
          { label: "Vertex", description: 42 },
        ],
      }),
    ).toEqual({
      state: "authenticated",
      accounts: [
        { label: "Key", description: "API key helper" },
        { label: "Vertex" },
      ],
    });
  });

  it("round-trips unstable prompt suggestions and fork config options", async () => {
    const updates: SessionUpdate[] = [];
    let offersSuggestions = false;
    let receivedFork: ForkSessionRequest | undefined;
    const suggestions = [
      {
        prompt: [
          {
            type: "text" as const,
            text: "Run the test suite and fix what breaks",
          },
        ],
      },
      {
        prompt: [
          { type: "text" as const, text: "Add tests for " },
          {
            type: "resource_link" as const,
            name: "parser.rs",
            uri: "file:///home/user/project/src/parser.rs",
          },
        ],
      },
    ];
    createAgent()
      .onRequest(AGENT_METHODS.initialize, ({ params }) => {
        offersSuggestions =
          params.clientCapabilities?.session?.promptSuggestions != null;
        return {
          protocolVersion: PROTOCOL_VERSION,
          agentCapabilities: { sessionCapabilities: { fork: {}, options: {} } },
        };
      })
      .onRequest(AGENT_METHODS.session_fork, ({ params }) => {
        receivedFork = params;
        return { sessionId: "forked" };
      })
      .onRequest(AGENT_METHODS.session_prompt, async ({ params, client }) => {
        if (offersSuggestions) {
          // Accepting a prompt makes the earlier list stale, so withdraw it.
          await client.notify(CLIENT_METHODS.session_update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "prompt_suggestions_update",
              suggestions: [],
            },
          });
          await client.notify(CLIENT_METHODS.session_update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "prompt_suggestions_update",
              suggestions: [
                suggestions[0],
                // The client skips a suggestion it cannot parse.
                { prompt: [{ type: "hologram", data: "AAAA" }] } as never,
                suggestions[1],
              ],
            },
          });
        }
        return { stopReason: "end_turn" };
      })
      .connect(ndJsonStream(agentToClient.writable, clientToAgent.readable));
    const agent = createClient()
      .onNotification(CLIENT_METHODS.session_update, ({ params }) => {
        updates.push(params.update);
      })
      .connect(
        ndJsonStream(clientToAgent.writable, agentToClient.readable),
      ).agent;

    await agent.request(AGENT_METHODS.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { session: { promptSuggestions: {} } },
    });
    await agent.request(AGENT_METHODS.session_prompt, {
      sessionId: "s1",
      prompt: [{ type: "text", text: "hi" }],
    });
    await vi.waitFor(() => expect(updates).toHaveLength(2));
    expect(updates).toEqual([
      { sessionUpdate: "prompt_suggestions_update", suggestions: [] },
      { sessionUpdate: "prompt_suggestions_update", suggestions },
    ]);
    // A suggestion has the type of the `prompt` field of `session/prompt`.
    const [update] = updates.slice(1);
    if (update.sessionUpdate === "prompt_suggestions_update") {
      const accepted: PromptRequest["prompt"] = update.suggestions[0].prompt;
      expect(accepted).toEqual(suggestions[0].prompt);
    }

    await agent.request(AGENT_METHODS.session_fork, {
      sessionId: "s1",
      cwd: "/work",
      configOptions: [
        { configId: "model", value: "model-2" },
        { configId: "fast", type: "boolean", value: true },
      ],
    });
    expect(receivedFork).toEqual({
      sessionId: "s1",
      cwd: "/work",
      configOptions: [
        { configId: "model", value: "model-2" },
        { configId: "fast", type: "boolean", value: true },
      ],
    });
    // A malformed entry fails the request instead of being dropped.
    await expect(
      agent.request(AGENT_METHODS.session_fork, {
        sessionId: "s1",
        cwd: "/work",
        configOptions: [{ type: "boolean", value: true }],
      } as never),
    ).rejects.toMatchObject({ code: -32602 });
  });

  it("validates unstable prompt suggestions, plan paths, the speed category and fork config options", () => {
    const parse = (update: unknown) => unstableZod.zSessionUpdate.parse(update);
    const text = (text: string) => ({ prompt: [{ type: "text", text }] });

    // One bad block fails the whole suggestion. The rest of the list is kept.
    expect(
      parse({
        sessionUpdate: "prompt_suggestions_update",
        suggestions: [
          text("Keep the first"),
          { text: "A suggestion without a prompt" },
          { prompt: "Not a list" },
          { prompt: [{ type: "text", text: "Open " }, { type: "text" }] },
          { prompt: [{ type: "hologram", data: "AAAA" }] },
          { prompt: [] },
          "not an object",
          { ...text("Keep the last"), _meta: false },
        ],
      }),
    ).toEqual({
      sessionUpdate: "prompt_suggestions_update",
      suggestions: [text("Keep the first"), text("Keep the last")],
    });
    // An empty list withdraws the suggestions.
    expect(
      parse({ sessionUpdate: "prompt_suggestions_update", suggestions: [] }),
    ).toEqual({ sessionUpdate: "prompt_suggestions_update", suggestions: [] });
    // The list is required and non-null. Only its entries are lenient.
    for (const malformed of [
      { suggestions: null },
      { suggestions: "none" },
      { suggestions: { prompt: [] } },
      {},
    ]) {
      expect(() =>
        parse({ sessionUpdate: "prompt_suggestions_update", ...malformed }),
      ).toThrow();
    }
    expect(
      stableZod.zSessionUpdate.safeParse({
        sessionUpdate: "prompt_suggestions_update",
        suggestions: [],
      }).success,
    ).toBe(false);

    // Only an object advertises the capability or one of its content types.
    const capability = (clientCapabilities: unknown) =>
      unstableZod.zClientCapabilities.parse(clientCapabilities).session
        ?.promptSuggestions;
    expect(capability({ session: { promptSuggestions: {} } })).toEqual({});
    for (const unsupported of [
      {},
      { session: null },
      { session: {} },
      { session: { promptSuggestions: null } },
      { session: { promptSuggestions: false } },
      { session: { promptSuggestions: true } },
      { session: { promptSuggestions: "supported" } },
    ]) {
      expect(capability(unsupported) ?? undefined).toBeUndefined();
    }
    expect(
      capability({
        session: {
          promptSuggestions: { image: true, audio: {}, embeddedContext: {} },
        },
      }),
    ).toEqual({ audio: {}, embeddedContext: {} });
    expect(
      stableZod.zClientCapabilities.parse({
        session: { promptSuggestions: {} },
      }).session,
    ).not.toHaveProperty("promptSuggestions");

    // A markdown plan can name the file that holds it. `content` is still
    // the plan to display.
    const markdown = {
      type: "markdown",
      planId: "plan-1",
      content: "# Next steps",
    };
    expect(
      unstableZod.zPlanUpdateContent.parse({
        ...markdown,
        path: "/home/user/project/PLAN.md",
      }),
    ).toEqual({ ...markdown, path: "/home/user/project/PLAN.md" });
    // A malformed path means the plan has no file.
    expect(
      unstableZod.zPlanUpdateContent.parse({ ...markdown, path: 42 }),
    ).toEqual(markdown);
    expect(
      unstableZod.zPlanUpdateContent.parse({ ...markdown, path: null }),
    ).toEqual({ ...markdown, path: null });
    // The `file` plan type is gone.
    expect(unstableZod).not.toHaveProperty("zPlanFile");
    expect(
      unstableZod.zPlanUpdateContent.safeParse({
        type: "file",
        planId: "plan-1",
        uri: "file:///tmp/plan.md",
      }).success,
    ).toBe(false);

    expect(
      unstableZod.zSessionConfigOption.parse({
        type: "boolean",
        id: "fast",
        name: "Fast mode",
        category: "speed",
        currentValue: true,
      }),
    ).toMatchObject({ category: "speed", currentValue: true });

    // `null` means an empty list, and entries stay strict.
    expect(
      unstableZod.zForkSessionRequest.parse({
        sessionId: "s1",
        cwd: "/work",
        configOptions: null,
      }),
    ).toEqual({ sessionId: "s1", cwd: "/work", configOptions: [] });
    expect(
      unstableZod.zForkSessionRequest.parse({ sessionId: "s1", cwd: "/work" }),
    ).not.toHaveProperty("configOptions");
    for (const entry of [
      { type: "boolean", value: true },
      { configId: "fast", type: "boolean" },
      "model-2",
    ]) {
      expect(() =>
        unstableZod.zForkSessionRequest.parse({
          sessionId: "s1",
          cwd: "/work",
          configOptions: [entry],
        }),
      ).toThrow();
    }
  });

  it("round-trips unstable session cursors and a fork at a cursor", async () => {
    const updates: SessionUpdate[] = [];
    const forks: ForkSessionRequest[] = [];
    let announcesCursors = false;
    const anchor = {
      type: "agent_message" as const,
      messageId: "msg_agent_1",
      position: "after" as const,
    };
    createAgent()
      .onRequest(AGENT_METHODS.initialize, ({ params }) => {
        announcesCursors = params.clientCapabilities?.session?.cursors != null;
        return {
          protocolVersion: PROTOCOL_VERSION,
          agentCapabilities: { sessionCapabilities: { fork: {} } },
        };
      })
      .onRequest(AGENT_METHODS.session_prompt, async ({ params, client }) => {
        const send = (update: SessionUpdate) =>
          client.notify(CLIENT_METHODS.session_update, {
            sessionId: params.sessionId,
            update,
          });
        // An anchor to a message needs its `messageId`.
        await send({
          sessionUpdate: "agent_message_chunk",
          messageId: anchor.messageId,
          content: { type: "text", text: "Done." },
        });
        if (announcesCursors) {
          await send({
            sessionUpdate: "cursor_update",
            cursorId: "cur_1",
            capabilities: { fork: {} },
            anchor,
          });
        }
        return { stopReason: "end_turn" };
      })
      .onRequest(AGENT_METHODS.session_fork, ({ params }) => {
        forks.push(params);
        if (params.cursorId != null && params.cursorId !== "cur_1") {
          // An unknown cursor never forks the whole session instead.
          throw RequestError.invalidParams({ cursorId: params.cursorId });
        }
        return { sessionId: "forked" };
      })
      .connect(ndJsonStream(agentToClient.writable, clientToAgent.readable));
    const agent = createClient()
      .onNotification(CLIENT_METHODS.session_update, ({ params }) => {
        updates.push(params.update);
      })
      .connect(
        ndJsonStream(clientToAgent.writable, agentToClient.readable),
      ).agent;

    await agent.request(AGENT_METHODS.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { session: { cursors: {} } },
    });
    await agent.request(AGENT_METHODS.session_prompt, {
      sessionId: "s1",
      prompt: [{ type: "text", text: "hi" }],
    });
    await vi.waitFor(() => expect(updates).toHaveLength(2));
    const cursor = updates[1];
    if (cursor.sessionUpdate !== "cursor_update") {
      throw new Error("expected a cursor_update");
    }
    expect(cursor).toEqual({
      sessionUpdate: "cursor_update",
      cursorId: "cur_1",
      capabilities: { fork: {} },
      anchor,
    });
    if (!cursor.anchor || !sdk.CursorAnchor.isAgentMessage(cursor.anchor)) {
      throw new Error("expected an agent_message anchor");
    }
    expect(cursor.anchor.messageId).toBe("msg_agent_1");

    await agent.request(AGENT_METHODS.session_fork, {
      sessionId: "s1",
      cursorId: cursor.cursorId,
      cwd: "/work",
    });
    expect(forks).toEqual([
      { sessionId: "s1", cursorId: "cur_1", cwd: "/work" },
    ]);
    await expect(
      agent.request(AGENT_METHODS.session_fork, {
        sessionId: "s1",
        cursorId: "cur_unknown",
        cwd: "/work",
      }),
    ).rejects.toMatchObject({ code: -32602 });
    // A malformed cursor ID fails the request before the handler runs.
    await expect(
      agent.request(AGENT_METHODS.session_fork, {
        sessionId: "s1",
        cursorId: 7,
        cwd: "/work",
      } as never),
    ).rejects.toMatchObject({ code: -32602 });
    expect(forks).toHaveLength(2);
  });

  it("validates unstable session cursors and the session.cursors capability", () => {
    const parse = (update: unknown) => unstableZod.zSessionUpdate.parse(update);
    const cursorUpdate = (extra: object = {}) => ({
      sessionUpdate: "cursor_update",
      cursorId: "cur_1",
      ...extra,
    });
    const anchor = {
      type: "user_message",
      messageId: "msg_user_2",
      position: "before",
    };

    const full = cursorUpdate({ capabilities: { fork: {} }, anchor });
    expect(parse(full)).toEqual(full);
    // A later update can carry the ID alone, and `null` clears the
    // capabilities.
    expect(parse(cursorUpdate())).toEqual(cursorUpdate());
    expect(parse(cursorUpdate({ capabilities: null }))).toEqual(
      cursorUpdate({ capabilities: null }),
    );
    // Malformed capabilities are read as omitted. Only an object advertises
    // a capability.
    expect(parse(cursorUpdate({ capabilities: "fork" }))).toEqual(
      cursorUpdate(),
    );
    expect(
      unstableZod.zCursorCapabilities.parse({ fork: true, futureMethod: {} }),
    ).toEqual({});

    for (const known of [
      { type: "agent_thought", messageId: "m", position: "after" },
      { type: "session_message", messageId: "m", position: "before" },
      { type: "tool_call", toolCallId: "call_1", position: "after" },
      { type: "compaction", compactionId: "cmp_1", position: "before" },
      // Unknown positions and anchor types are preserved.
      { type: "user_message", messageId: "m", position: "inside" },
      { type: "_acme_marker", markerId: "mk_1", position: "after" },
    ]) {
      const parsed = unstableZod.zCursorAnchor.parse(known) as sdk.CursorAnchor;
      expect(parsed).toEqual(known);
      expect(sdk.CursorAnchor.isCustom(parsed)).toBe(
        known.type === "_acme_marker",
      );
    }
    // A malformed anchor fails the whole update.
    for (const malformed of [
      { type: "user_message", position: "before" },
      { type: "tool_call", toolCallId: 7, position: "after" },
      { type: "compaction", compactionId: "cmp_1" },
      { messageId: "msg_user_2", position: "before" },
      "before",
    ]) {
      expect(() => parse(cursorUpdate({ anchor: malformed }))).toThrow();
    }
    expect(() => parse({ sessionUpdate: "cursor_update" })).toThrow();

    // Only an object advertises the client capability.
    const capability = (clientCapabilities: unknown) =>
      unstableZod.zClientCapabilities.parse(clientCapabilities).session
        ?.cursors;
    expect(capability({ session: { cursors: {} } })).toEqual({});
    for (const unsupported of [
      {},
      { session: {} },
      { session: { cursors: null } },
      { session: { cursors: true } },
      { session: { cursors: "yes" } },
    ]) {
      expect(capability(unsupported) ?? undefined).toBeUndefined();
    }

    // `cursorId` on `session/fork` is optional and strict.
    const fork = { sessionId: "s1", cwd: "/work" };
    expect(
      unstableZod.zForkSessionRequest.parse({ ...fork, cursorId: "cur_1" }),
    ).toMatchObject({ cursorId: "cur_1" });
    expect(unstableZod.zForkSessionRequest.parse(fork)).not.toHaveProperty(
      "cursorId",
    );
    expect(
      unstableZod.zForkSessionRequest.safeParse({ ...fork, cursorId: 7 })
        .success,
    ).toBe(false);

    // The stable entrypoint has neither the update nor the capability.
    expect(stableZod.zSessionUpdate.safeParse(full).success).toBe(false);
    expect(
      stableZod.zClientCapabilities.parse({ session: { cursors: {} } }).session,
    ).not.toHaveProperty("cursors");
  });

  it("handles NES notifications", async () => {
    const notificationLog: unknown[] = [];

    class TestClient {
      async writeTextFile(
        _: WriteTextFileRequest,
      ): Promise<WriteTextFileResponse> {
        return {};
      }
      async readTextFile(
        _: ReadTextFileRequest,
      ): Promise<ReadTextFileResponse> {
        return { content: "" };
      }
      async requestPermission(
        _: RequestPermissionRequest,
      ): Promise<RequestPermissionResponse> {
        return { outcome: { outcome: "selected", optionId: "allow" } };
      }
      async sessionUpdate(_: SessionNotification): Promise<void> {}
    }

    class TestAgent {
      async initialize(_: InitializeRequest): Promise<InitializeResponse> {
        return {
          protocolVersion: 1,
          agentCapabilities: { loadSession: false },
          authMethods: [],
        };
      }
      async newSession(_: NewSessionRequest): Promise<NewSessionResponse> {
        return { sessionId: "test-session" };
      }
      async authenticate(_: AuthenticateRequest): Promise<void> {}
      async prompt(_: PromptRequest): Promise<PromptResponse> {
        return { stopReason: "end_turn" };
      }
      async cancel(_: CancelNotification): Promise<void> {}

      async unstable_acceptNes(params: AcceptNesNotification): Promise<void> {
        notificationLog.push({ type: "acceptNes", params });
      }
      async unstable_rejectNes(params: RejectNesNotification): Promise<void> {
        notificationLog.push({ type: "rejectNes", params });
      }
    }

    const implementation = new TestAgent();
    const client = new TestClient();
    const serverConnection = nes
      .agent()
      .onNotification(nes.AGENT_METHODS.nes_accept, ({ params }) =>
        implementation.unstable_acceptNes(params),
      )
      .onNotification(nes.AGENT_METHODS.nes_reject, ({ params }) =>
        implementation.unstable_rejectNes(params),
      )
      .connect(ndJsonStream(agentToClient.writable, clientToAgent.readable));
    const clientConnection = nes
      .client()
      .onRequest(CLIENT_METHODS.fs_write_text_file, ({ params }) =>
        client.writeTextFile(params),
      )
      .onRequest(CLIENT_METHODS.fs_read_text_file, ({ params }) =>
        client.readTextFile(params),
      )
      .onRequest(CLIENT_METHODS.session_request_permission, ({ params }) =>
        client.requestPermission(params),
      )
      .onNotification(CLIENT_METHODS.session_update, ({ params }) =>
        client.sessionUpdate(params),
      )
      .connect(ndJsonStream(clientToAgent.writable, agentToClient.readable));
    const agentConnection = clientConnection.agent;

    await agentConnection.notify(nes.AGENT_METHODS.nes_accept, {
      sessionId: "nes-session-1",
      id: "sug-1",
    });
    await agentConnection.notify(nes.AGENT_METHODS.nes_reject, {
      sessionId: "nes-session-1",
      id: "sug-2",
      reason: "rejected",
    });

    await vi.waitFor(() => {
      expect(notificationLog).toEqual([
        {
          type: "acceptNes",
          params: { sessionId: "nes-session-1", id: "sug-1" },
        },
        {
          type: "rejectNes",
          params: {
            sessionId: "nes-session-1",
            id: "sug-2",
            reason: "rejected",
          },
        },
      ]);
    });
    clientConnection.close();
    serverConnection.close();
  });

  it("handles document notifications", async () => {
    const notificationLog: unknown[] = [];

    class TestClient {
      async writeTextFile(
        _: WriteTextFileRequest,
      ): Promise<WriteTextFileResponse> {
        return {};
      }
      async readTextFile(
        _: ReadTextFileRequest,
      ): Promise<ReadTextFileResponse> {
        return { content: "" };
      }
      async requestPermission(
        _: RequestPermissionRequest,
      ): Promise<RequestPermissionResponse> {
        return { outcome: { outcome: "selected", optionId: "allow" } };
      }
      async sessionUpdate(_: SessionNotification): Promise<void> {}
    }

    class TestAgent {
      async initialize(_: InitializeRequest): Promise<InitializeResponse> {
        return {
          protocolVersion: 1,
          agentCapabilities: { loadSession: false },
          authMethods: [],
        };
      }
      async newSession(_: NewSessionRequest): Promise<NewSessionResponse> {
        return { sessionId: "test-session" };
      }
      async authenticate(_: AuthenticateRequest): Promise<void> {}
      async prompt(_: PromptRequest): Promise<PromptResponse> {
        return { stopReason: "end_turn" };
      }
      async cancel(_: CancelNotification): Promise<void> {}

      async unstable_didOpenDocument(
        params: DidOpenDocumentNotification,
      ): Promise<void> {
        notificationLog.push({ type: "didOpen", params });
      }
      async unstable_didChangeDocument(
        params: DidChangeDocumentNotification,
      ): Promise<void> {
        notificationLog.push({ type: "didChange", params });
      }
      async unstable_didCloseDocument(
        params: DidCloseDocumentNotification,
      ): Promise<void> {
        notificationLog.push({ type: "didClose", params });
      }
      async unstable_didSaveDocument(
        params: DidSaveDocumentNotification,
      ): Promise<void> {
        notificationLog.push({ type: "didSave", params });
      }
      async unstable_didFocusDocument(
        params: DidFocusDocumentNotification,
      ): Promise<void> {
        notificationLog.push({ type: "didFocus", params });
      }
    }

    const implementation = new TestAgent();
    const client = new TestClient();
    const serverConnection = nes
      .agent()
      .onNotification(nes.AGENT_METHODS.document_did_open, ({ params }) =>
        implementation.unstable_didOpenDocument(params),
      )
      .onNotification(nes.AGENT_METHODS.document_did_change, ({ params }) =>
        implementation.unstable_didChangeDocument(params),
      )
      .onNotification(nes.AGENT_METHODS.document_did_close, ({ params }) =>
        implementation.unstable_didCloseDocument(params),
      )
      .onNotification(nes.AGENT_METHODS.document_did_save, ({ params }) =>
        implementation.unstable_didSaveDocument(params),
      )
      .onNotification(nes.AGENT_METHODS.document_did_focus, ({ params }) =>
        implementation.unstable_didFocusDocument(params),
      )
      .connect(ndJsonStream(agentToClient.writable, clientToAgent.readable));
    const clientConnection = nes
      .client()
      .onRequest(CLIENT_METHODS.fs_write_text_file, ({ params }) =>
        client.writeTextFile(params),
      )
      .onRequest(CLIENT_METHODS.fs_read_text_file, ({ params }) =>
        client.readTextFile(params),
      )
      .onRequest(CLIENT_METHODS.session_request_permission, ({ params }) =>
        client.requestPermission(params),
      )
      .onNotification(CLIENT_METHODS.session_update, ({ params }) =>
        client.sessionUpdate(params),
      )
      .connect(ndJsonStream(clientToAgent.writable, agentToClient.readable));
    const agentConnection = clientConnection.agent;

    await agentConnection.notify(nes.AGENT_METHODS.document_did_open, {
      sessionId: "s1",
      uri: "file:///test.ts",
      languageId: "typescript",
      version: 1,
      text: "const x = 1;",
    });
    await agentConnection.notify(nes.AGENT_METHODS.document_did_change, {
      sessionId: "s1",
      uri: "file:///test.ts",
      version: 2,
      contentChanges: [{ text: "const x = 2;" }],
    });
    await agentConnection.notify(nes.AGENT_METHODS.document_did_save, {
      sessionId: "s1",
      uri: "file:///test.ts",
    });
    await agentConnection.notify(nes.AGENT_METHODS.document_did_focus, {
      sessionId: "s1",
      uri: "file:///test.ts",
      version: 2,
      position: { line: 0, character: 5 },
      visibleRange: {
        start: { line: 0, character: 0 },
        end: { line: 10, character: 0 },
      },
    });
    await agentConnection.notify(nes.AGENT_METHODS.document_did_close, {
      sessionId: "s1",
      uri: "file:///test.ts",
    });

    await vi.waitFor(() => {
      expect(notificationLog).toEqual([
        {
          type: "didOpen",
          params: {
            sessionId: "s1",
            uri: "file:///test.ts",
            languageId: "typescript",
            version: 1,
            text: "const x = 1;",
          },
        },
        {
          type: "didChange",
          params: {
            sessionId: "s1",
            uri: "file:///test.ts",
            version: 2,
            contentChanges: [{ text: "const x = 2;" }],
          },
        },
        {
          type: "didSave",
          params: {
            sessionId: "s1",
            uri: "file:///test.ts",
          },
        },
        {
          type: "didFocus",
          params: {
            sessionId: "s1",
            uri: "file:///test.ts",
            version: 2,
            position: { line: 0, character: 5 },
            visibleRange: {
              start: { line: 0, character: 0 },
              end: { line: 10, character: 0 },
            },
          },
        },
        {
          type: "didClose",
          params: {
            sessionId: "s1",
            uri: "file:///test.ts",
          },
        },
      ]);
    });
    clientConnection.close();
    serverConnection.close();
  });

  it("propagates additionalDirectories on session lifecycle methods", async () => {
    let receivedNewSession: NewSessionRequest | undefined;
    let receivedLoadSession: LoadSessionRequest | undefined;
    let receivedForkSession: ForkSessionRequest | undefined;
    let receivedResumeSession: ResumeSessionRequest | undefined;
    let receivedListSessions: ListSessionsRequest | undefined;

    createAgent()
      .onRequest(AGENT_METHODS.session_new, ({ params }) => {
        receivedNewSession = params;
        return { sessionId: "new-s1" };
      })
      .onRequest(AGENT_METHODS.session_load, ({ params }) => {
        receivedLoadSession = params;
        return {};
      })
      .onRequest(AGENT_METHODS.session_fork, ({ params }) => {
        receivedForkSession = params;
        return { sessionId: "forked-s1" };
      })
      .onRequest(AGENT_METHODS.session_resume, ({ params }) => {
        receivedResumeSession = params;
        return {};
      })
      .onRequest(AGENT_METHODS.session_list, ({ params }) => {
        receivedListSessions = params;
        return { sessions: [] };
      })
      .connect(ndJsonStream(agentToClient.writable, clientToAgent.readable));
    const agentConnection = createClient().connect(
      ndJsonStream(clientToAgent.writable, agentToClient.readable),
    ).agent;

    const newSessionResponse = await agentConnection.request(
      AGENT_METHODS.session_new,
      {
        cwd: "/test",
        mcpServers: [],
        additionalDirectories: ["/extra/root1", "/extra/root2"],
      },
    );
    expect(newSessionResponse).toEqual({ sessionId: "new-s1" });
    expect(receivedNewSession?.additionalDirectories).toEqual([
      "/extra/root1",
      "/extra/root2",
    ]);

    const loadResponse = await agentConnection.request(
      AGENT_METHODS.session_load,
      {
        sessionId: "s1",
        cwd: "/test",
        mcpServers: [],
        additionalDirectories: ["/extra/root1", "/extra/root2"],
      },
    );
    expect(loadResponse).toEqual({});
    expect(receivedLoadSession?.additionalDirectories).toEqual([
      "/extra/root1",
      "/extra/root2",
    ]);

    const forkResponse = await agentConnection.request(
      AGENT_METHODS.session_fork,
      {
        sessionId: "s1",
        cwd: "/test",
        additionalDirectories: ["/extra/root1", "/extra/root2"],
      },
    );
    expect(forkResponse).toEqual({ sessionId: "forked-s1" });
    expect(receivedForkSession?.additionalDirectories).toEqual([
      "/extra/root1",
      "/extra/root2",
    ]);

    const resumeResponse = await agentConnection.request(
      AGENT_METHODS.session_resume,
      {
        sessionId: "s1",
        cwd: "/test",
        additionalDirectories: ["/extra/root1", "/extra/root2"],
      },
    );
    expect(resumeResponse).toEqual({});
    expect(receivedResumeSession?.additionalDirectories).toEqual([
      "/extra/root1",
      "/extra/root2",
    ]);

    const listResponse = await agentConnection.request(
      AGENT_METHODS.session_list,
      {},
    );
    expect(listResponse).toEqual({ sessions: [] });
    expect(receivedListSessions).toEqual({});
  });

  it("handles elicitation request lifecycle", async () => {
    let receivedRequest: CreateElicitationRequest | undefined;
    let receivedNotification: CompleteElicitationNotification | undefined;

    createClient()
      .onRequest(CLIENT_METHODS.elicitation_create, ({ params }) => {
        receivedRequest = params;
        return {
          action: "accept",
          content: { name: "Alice" },
        };
      })
      .onNotification(CLIENT_METHODS.elicitation_complete, ({ params }) => {
        receivedNotification = params;
      })
      .connect(ndJsonStream(clientToAgent.writable, agentToClient.readable));
    const clientConnection = createAgent().connect(
      ndJsonStream(agentToClient.writable, clientToAgent.readable),
    ).client;

    // Test form-mode elicitation request
    const response = await clientConnection.request(
      CLIENT_METHODS.elicitation_create,
      {
        sessionId: "test-session",
        mode: "form",
        message: "Please enter your name",
        requestedSchema: {
          type: "object",
          properties: {
            name: { type: "string", description: "Your name" },
          },
        },
      },
    );

    expect(response.action).toBe("accept");
    expect(receivedRequest?.message).toBe("Please enter your name");
    expect((receivedRequest as any)?.sessionId).toBe("test-session");
    expect((receivedRequest as any)?.mode).toBe("form");

    // Test url-mode elicitation request
    receivedRequest = undefined;
    const urlResponse = await clientConnection.request(
      CLIENT_METHODS.elicitation_create,
      {
        sessionId: "test-session",
        mode: "url",
        message: "Please authenticate",
        elicitationId: "elic-url-1",
        url: "https://example.com/auth",
      },
    );

    expect(urlResponse.action).toBe("accept");
    expect((receivedRequest as any)?.message).toBe("Please authenticate");
    expect((receivedRequest as any)?.mode).toBe("url");
    expect((receivedRequest as any)?.url).toBe("https://example.com/auth");
    expect((receivedRequest as any)?.elicitationId).toBe("elic-url-1");

    // Test elicitation complete notification
    await clientConnection.notify(CLIENT_METHODS.elicitation_complete, {
      elicitationId: "elic-1",
    });

    await vi.waitFor(() => {
      expect(receivedNotification?.elicitationId).toBe("elic-1");
    });
  });

  it("silently ignores completeElicitation when client does not implement handler", async () => {
    createClient().connect(
      ndJsonStream(clientToAgent.writable, agentToClient.readable),
    );
    const clientConnection = createAgent().connect(
      ndJsonStream(agentToClient.writable, clientToAgent.readable),
    ).client;

    await clientConnection.notify(CLIENT_METHODS.elicitation_complete, {
      elicitationId: "elic-1",
    });
  });

  it("rejects elicitation request when client does not implement handler", async () => {
    createClient().connect(
      ndJsonStream(clientToAgent.writable, agentToClient.readable),
    );
    const clientConnection = createAgent().connect(
      ndJsonStream(agentToClient.writable, clientToAgent.readable),
    ).client;

    await expect(
      clientConnection.request(CLIENT_METHODS.elicitation_create, {
        sessionId: "test-session",
        mode: "form",
        message: "Enter your name",
        requestedSchema: {
          type: "object",
          properties: {
            name: { type: "string" },
          },
        },
      }),
    ).rejects.toMatchObject({ code: -32601 });
  });
});

describe("CreateElicitationRequest schema", () => {
  // These tests verify the post-processed zod schema correctly enforces
  // both the scope union (session vs request) and mode discriminator (form vs url).
  // If the generate.js patches stop applying, these will fail.

  const formSessionRequest = {
    sessionId: "sess-1",
    mode: "form" as const,
    message: "Enter your name",
    requestedSchema: { type: "object" as const, properties: {} },
  };

  it("accepts form-mode request scoped to a session", () => {
    const result = zCreateElicitationRequest.safeParse(formSessionRequest);
    expect(result.success).toBe(true);
  });

  it("accepts form-mode request with optional toolCallId", () => {
    const result = zCreateElicitationRequest.safeParse({
      ...formSessionRequest,
      toolCallId: "tc-1",
    });
    expect(result.success).toBe(true);
  });

  it("accepts form-mode request scoped to a request", () => {
    const result = zCreateElicitationRequest.safeParse({
      requestId: "req-1",
      mode: "form",
      message: "Enter your name",
      requestedSchema: { type: "object", properties: {} },
    });
    expect(result.success).toBe(true);
  });

  it("accepts url-mode request scoped to a session", () => {
    const result = zCreateElicitationRequest.safeParse({
      sessionId: "sess-1",
      mode: "url",
      message: "Please authenticate",
      elicitationId: "elic-1",
      url: "https://example.com/auth",
    });
    expect(result.success).toBe(true);
  });

  it("accepts url-mode request with optional toolCallId", () => {
    const result = zCreateElicitationRequest.safeParse({
      sessionId: "sess-1",
      toolCallId: "tc-1",
      mode: "url",
      message: "Please authenticate",
      elicitationId: "elic-1",
      url: "https://example.com/auth",
    });
    expect(result.success).toBe(true);
  });

  it("accepts url-mode request scoped to a request", () => {
    const result = zCreateElicitationRequest.safeParse({
      requestId: "req-1",
      mode: "url",
      message: "Please authenticate",
      elicitationId: "elic-1",
      url: "https://example.com/auth",
    });
    expect(result.success).toBe(true);
  });

  it("rejects request without mode", () => {
    const result = zCreateElicitationRequest.safeParse({
      sessionId: "sess-1",
      message: "Enter your name",
      requestedSchema: { type: "object", properties: {} },
    });
    expect(result.success).toBe(false);
  });

  it("accepts request with unknown mode for forward compatibility", () => {
    const result = zCreateElicitationRequest.safeParse({
      sessionId: "sess-1",
      mode: "_custom",
      message: "Enter your name",
    });
    expect(result.success).toBe(true);
  });

  it("rejects malformed form-mode request instead of classifying it as custom", () => {
    // The catch-all variant excludes known mode tags (the schema's `not`
    // clause, restored by excludeKnownTags), so a form request missing its
    // requestedSchema fails the union instead of parsing as a custom mode.
    const result = zCreateElicitationRequest.safeParse({
      sessionId: "sess-1",
      mode: "form",
      message: "Enter your name",
    });
    expect(result.success).toBe(false);
  });

  it("rejects request without message", () => {
    const result = zCreateElicitationRequest.safeParse({
      sessionId: "sess-1",
      mode: "form",
      requestedSchema: { type: "object", properties: {} },
    });
    expect(result.success).toBe(false);
  });

  it("rejects form-mode request without scope (no sessionId or requestId)", () => {
    const result = zCreateElicitationRequest.safeParse({
      mode: "form",
      message: "Enter your name",
      requestedSchema: { type: "object", properties: {} },
    });
    expect(result.success).toBe(false);
  });

  it("rejects url-mode request without scope (no sessionId or requestId)", () => {
    const result = zCreateElicitationRequest.safeParse({
      mode: "url",
      message: "Please authenticate",
      elicitationId: "elic-1",
      url: "https://example.com/auth",
    });
    expect(result.success).toBe(false);
  });

  it("strips unknown properties", () => {
    const result = zCreateElicitationRequest.safeParse({
      ...formSessionRequest,
      customField: "custom-value",
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect((result.data as any).customField).toBeUndefined();
    }
  });

  it("preserves a custom mode's vendor payload", () => {
    // Known variants strip unknown keys (above), but a custom variant's extra
    // properties are its payload (the schema's unevaluatedProperties: true)
    // and must survive parsing.
    const result = zCreateElicitationRequest.safeParse({
      sessionId: "sess-1",
      mode: "_vendorMode",
      message: "hi",
      vendorForm: { fields: ["a", "b"] },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect((result.data as Record<string, unknown>).vendorForm).toEqual({
        fields: ["a", "b"],
      });
    }
  });

  it("still salvages malformed lenient fields on custom modes", () => {
    // Regression: payload preservation must not fight defaultOnError salvage
    // in the scope union (previously threw from zod's intersection merge).
    const result = zCreateElicitationRequest.safeParse({
      sessionId: "sess-1",
      toolCallId: 123,
      mode: "_vendorMode",
      message: "hi",
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(
        (result.data as Record<string, unknown>).toolCallId,
      ).toBeUndefined();
    }
  });
});

describe("CreateElicitationResponse schema", () => {
  it("accepts accept action with content", () => {
    const result = zCreateElicitationResponse.safeParse({
      action: "accept",
      content: { name: "Alice" },
    });
    expect(result.success).toBe(true);
  });

  it("accepts decline action", () => {
    const result = zCreateElicitationResponse.safeParse({
      action: "decline",
    });
    expect(result.success).toBe(true);
  });

  it("accepts cancel action", () => {
    const result = zCreateElicitationResponse.safeParse({
      action: "cancel",
    });
    expect(result.success).toBe(true);
  });

  it("rejects response without action", () => {
    const result = zCreateElicitationResponse.safeParse({
      content: { name: "Alice" },
    });
    expect(result.success).toBe(false);
  });

  it("accepts response with unknown action for forward compatibility", () => {
    const result = zCreateElicitationResponse.safeParse({
      action: "_custom",
    });
    expect(result.success).toBe(true);
  });

  it("preserves a custom action's vendor payload", () => {
    // Custom variants allow arbitrary extra properties (the schema's
    // additionalProperties: true) — that's where the vendor payload lives, so
    // parsing must not strip it.
    const result = zCreateElicitationResponse.safeParse({
      action: "_vendor",
      vendorData: { x: 1 },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect((result.data as Record<string, unknown>).vendorData).toEqual({
        x: 1,
      });
    }
  });

  it("still salvages malformed lenient fields on custom actions", () => {
    // Regression: payload preservation must not fight the intersection's
    // defaultOnError salvage (zod's intersection merge throws if a member
    // re-attaches a raw value another member parsed differently).
    const result = zCreateElicitationResponse.safeParse({
      action: "_vendor",
      _meta: 5,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect((result.data as Record<string, unknown>)._meta).toBeUndefined();
    }
  });
});

describe("Schema deserialization compatibility", () => {
  it("preserves inferred types for required default-on-error fields", () => {
    const checks: [
      AssertSchemaAssignable<typeof zPlan, Plan>,
      AssertSchemaAssignable<typeof zSessionModeState, SessionModeState>,
      AssertSchemaAssignable<typeof zNewSessionResponse, NewSessionResponse>,
      AssertSchemaAssignable<typeof zSessionUpdate, SessionUpdate>,
      AssertSchemaAssignable<typeof zSessionNotification, SessionNotification>,
      // The preserveCustomPayload wrapper severs zod inference behind a cast;
      // these pin the wrapped schemas' declared types to types.gen.ts.
      AssertSchemaAssignable<
        typeof zCreateElicitationRequest,
        CreateElicitationRequest
      >,
      AssertSchemaAssignable<
        typeof zCreateElicitationResponse,
        CreateElicitationResponse
      >,
      AssertSchemaAssignable<
        typeof zElicitationPropertySchema,
        ElicitationPropertySchema
      >,
      AssertSchemaAssignable<typeof zMultiSelectItems, MultiSelectItems>,
    ] = [true, true, true, true, true, true, true, true, true];

    expect(checks.every(Boolean)).toBe(true);
  });

  it("defaults invalid optional values to undefined", () => {
    const response = zInitializeResponse.parse({
      protocolVersion: 1,
      agentInfo: "invalid",
    });

    expect(response.agentInfo).toBeUndefined();
  });

  it("keeps explicit schema defaults and skips invalid array items", () => {
    const response = zInitializeResponse.parse({
      protocolVersion: 1,
      authMethods: [
        { id: "agent-auth", name: "Agent auth" },
        { type: "terminal", id: "missing-name" },
      ],
    });

    expect(response.authMethods).toEqual([
      { id: "agent-auth", name: "Agent auth" },
    ]);
    expect(
      zInitializeResponse.parse({
        protocolVersion: 1,
        authMethods: "invalid",
      }).authMethods,
    ).toEqual([]);
  });

  it("keeps required default-on-error arrays required when missing", () => {
    expect(zPlan.safeParse({}).success).toBe(false);

    expect(zPlan.parse({ entries: "invalid" }).entries).toEqual([]);
    expect(
      zPlan.parse({
        entries: [
          { content: "done", priority: "high", status: "completed" },
          { content: "missing status", priority: "low" },
        ],
      }).entries,
    ).toEqual([{ content: "done", priority: "high", status: "completed" }]);
  });

  it("defaults optional non-null arrays to [] only for invalid present values", () => {
    expect(nes.zClientCapabilities.parse({}).positionEncodings).toBeUndefined();
    expect(
      nes.zClientCapabilities.parse({ positionEncodings: "invalid" })
        .positionEncodings,
    ).toEqual([]);
  });

  it("defaults optional nullable arrays to undefined for invalid present values", () => {
    expect(
      zAnnotations.parse({ audience: "invalid" }).audience,
    ).toBeUndefined();
    expect(
      zAnnotations.parse({ audience: ["user", "invalid", "assistant"] })
        .audience,
    ).toEqual(["user", "assistant"]);
  });

  describe.each([
    ["stable", stableZod],
    ["unstable", unstableZod],
  ] as const)("DefaultOnNull fields (%s lane)", (_lane, zod) => {
    it("parse null as empty but keep required fields required", () => {
      const request = zod.zNewSessionRequest.parse({
        cwd: "/workspace",
        mcpServers: null,
        additionalDirectories: null,
      });
      expect(request.mcpServers).toEqual([]);
      expect(request.additionalDirectories).toEqual([]);
      expect(
        zod.zNewSessionRequest.parse({ cwd: "/workspace", mcpServers: [] })
          .additionalDirectories,
      ).toBeUndefined();
      expect(
        zod.zNewSessionRequest.safeParse({ cwd: "/workspace" }).success,
      ).toBe(false);
      expect(
        zod.zLoadSessionRequest.parse({
          sessionId: "session-1",
          cwd: "/workspace",
          mcpServers: null,
        }).mcpServers,
      ).toEqual([]);

      const stdio = zod.zMcpServerStdio.parse({
        name: "stdio",
        command: "/usr/bin/server",
        args: null,
        env: null,
      });
      expect(stdio.args).toEqual([]);
      expect(stdio.env).toEqual([]);
      expect(
        zod.zMcpServerStdio.safeParse({
          name: "stdio",
          command: "/usr/bin/server",
          env: [],
        }).success,
      ).toBe(false);
      expect(
        zod.zMcpServerHttp.parse({
          name: "http",
          url: "https://example.com/mcp",
          headers: null,
        }).headers,
      ).toEqual([]);
      expect(
        zod.zMcpServerHttp.safeParse({
          name: "http",
          url: "https://example.com/mcp",
        }).success,
      ).toBe(false);

      // AuthMethodTerminal.env is a map, so its empty value is {}.
      const terminal = zod.zAuthMethodTerminal.parse({
        id: "terminal",
        name: "Terminal",
        args: null,
        env: null,
      });
      expect(terminal.args).toEqual([]);
      expect(terminal.env).toEqual({});
    });
  });

  it("parses null optional terminal lists as empty", () => {
    const request = unstableZod.zCreateTerminalRequest.parse({
      sessionId: "session-1",
      command: "ls",
      args: null,
      env: null,
    });
    expect(request.args).toEqual([]);
    expect(request.env).toEqual([]);
  });

  it("checks 64-bit integers like i64 / u64", () => {
    const link = { name: "file", uri: "file:///workspace/file.txt" };
    // v1 ResourceLink.size is Option<i64> with DefaultOnError.
    expect(stableZod.zResourceLink.parse({ ...link, size: -1 }).size).toBe(-1);
    expect(
      stableZod.zResourceLink.parse({ ...link, size: 1.5 }).size,
    ).toBeUndefined();
    expect(stableZod.zRequestId.parse(2 ** 60)).toBe(2 ** 60);
    expect(stableZod.zRequestId.parse(null)).toBeNull();
    expect(stableZod.zRequestId.safeParse(1.5).success).toBe(false);
    const usage = { used: 1, size: 2 };
    expect(stableZod.zUsageUpdate.safeParse(usage).success).toBe(true);
    expect(
      stableZod.zUsageUpdate.safeParse({ ...usage, used: -1 }).success,
    ).toBe(false);
  });

  it("validates stable systemPrompt on session lifecycle requests", () => {
    const systemPrompt = {
      mode: "append",
      content: [{ type: "text", text: "Review without editing." }],
    };
    const cases = [
      [stableZod.zNewSessionRequest, { cwd: "/repo", mcpServers: [] }],
      [
        stableZod.zLoadSessionRequest,
        { cwd: "/repo", mcpServers: [], sessionId: "session-1" },
      ],
      [stableZod.zResumeSessionRequest, { cwd: "/repo", sessionId: "s-1" }],
    ] as const;
    for (const [validator, base] of cases) {
      expect(validator.parse({ ...base, systemPrompt }).systemPrompt).toEqual(
        systemPrompt,
      );
      // Omitted and null are equivalent.
      expect(
        validator.parse({ ...base, systemPrompt: null }).systemPrompt,
      ).toBeNull();
      // The receiver acts on the prompt, so malformed values fail the request
      // instead of creating a session without it.
      for (const malformed of [
        "instructions",
        { content: [] },
        { mode: "append", content: [{ type: "text" }] },
      ]) {
        expect(
          validator.safeParse({ ...base, systemPrompt: malformed }).success,
        ).toBe(false);
      }
    }
    // Unknown modes are preserved so the Agent can reject them.
    expect(
      stableZod.zNewSessionRequest.parse({
        cwd: "/repo",
        mcpServers: [],
        systemPrompt: { ...systemPrompt, mode: "_vendor_mode" },
      }).systemPrompt?.mode,
    ).toBe("_vendor_mode");

    expect(
      stableZod.zSessionCapabilities.parse({
        systemPrompt: { mode: { override: {} } },
      }).systemPrompt,
    ).toEqual({ mode: { override: {} } });
    // A malformed capability means the Agent does not advertise support.
    expect(
      stableZod.zSessionCapabilities.parse({ systemPrompt: "yes" })
        .systemPrompt,
    ).toBeUndefined();
  });

  it("skips invalid nested tool call content and locations", () => {
    const toolCall = zToolCall.parse({
      content: [
        { type: "content", content: { type: "text", text: "hello" } },
        { type: "terminal" },
      ],
      locations: [{ path: "/tmp/file.ts", line: 1 }, { path: 1 }],
      title: "Read file",
      toolCallId: "tool-call-1",
    });

    expect(toolCall.content).toEqual([
      { type: "content", content: { type: "text", text: "hello" } },
    ]);
    expect(toolCall.locations).toEqual([{ path: "/tmp/file.ts", line: 1 }]);
  });
});

describe("extensible union narrowing helpers", () => {
  // Generated by scripts/generate.js (guards.gen.ts). Extensible unions carry a
  // catch-all variant that TypeScript cannot narrow past, so these guards
  // validate the variant payload rather than just its discriminant tag. A
  // malformed known variant (right tag, wrong payload) matches no guard,
  // mirroring wire validation (excludeKnownTags), which rejects such values
  // instead of classifying them as custom.

  describe("CreateElicitationResponse", () => {
    it("narrows the accept variant and exposes typed content", () => {
      const response: CreateElicitationResponse = {
        action: "accept",
        content: { name: "Ada" },
      };

      expect(CreateElicitationResponse.isAccept(response)).toBe(true);
      if (CreateElicitationResponse.isAccept(response)) {
        // Compile-time proof that narrowing works: were the catch-all still in
        // the union, `content` would be `unknown` and this assignment would fail.
        const content:
          { [key: string]: ElicitationContentValue } | null | undefined =
          response.content;
        expect(content).toEqual({ name: "Ada" });
      }
    });

    it("rejects a malformed accept payload (validates payload, not just the tag)", () => {
      // `action` is the accept tag, but `content` holds a value that is not an
      // ElicitationContentValue. A tag-only guard would wrongly accept this;
      // it is not a custom variant either (the tag is reserved by `accept`),
      // so no guard matches — the value is protocol-invalid.
      const malformed: CreateElicitationResponse = {
        action: "accept",
        content: { bad: { nested: "object" } },
      };

      expect(CreateElicitationResponse.isAccept(malformed)).toBe(false);
      expect(CreateElicitationResponse.isCustom(malformed)).toBe(false);

      // Wire validation classifies it the same way: the catch-all excludes
      // known tags, so the malformed accept fails the whole union.
      expect(zCreateElicitationResponse.safeParse(malformed).success).toBe(
        false,
      );
    });

    it("narrows decline and cancel", () => {
      const decline: CreateElicitationResponse = { action: "decline" };
      const cancel: CreateElicitationResponse = { action: "cancel" };

      expect(CreateElicitationResponse.isDecline(decline)).toBe(true);
      expect(CreateElicitationResponse.isCancel(decline)).toBe(false);
      expect(CreateElicitationResponse.isCancel(cancel)).toBe(true);
    });

    it("treats unknown/future actions as custom", () => {
      const custom: CreateElicitationResponse = {
        action: "_vendorAction",
        extra: 1,
      };

      expect(CreateElicitationResponse.isAccept(custom)).toBe(false);
      expect(CreateElicitationResponse.isDecline(custom)).toBe(false);
      expect(CreateElicitationResponse.isCancel(custom)).toBe(false);
      expect(CreateElicitationResponse.isCustom(custom)).toBe(true);
    });
  });

  describe("CreateElicitationRequest", () => {
    it("narrows form and url modes and treats unknown modes as custom", () => {
      const form: CreateElicitationRequest = {
        sessionId: "sess-1",
        mode: "form",
        message: "Enter your name",
        requestedSchema: { type: "object", properties: {} },
      };
      const custom: CreateElicitationRequest = {
        sessionId: "sess-1",
        mode: "_vendorMode",
        message: "hi",
      };

      expect(CreateElicitationRequest.isForm(form)).toBe(true);
      expect(CreateElicitationRequest.isUrl(form)).toBe(false);
      expect(CreateElicitationRequest.isCustom(form)).toBe(false);
      expect(CreateElicitationRequest.isCustom(custom)).toBe(true);
    });

    it("requires def-level common properties, not just the variant payload", () => {
      // The predicate narrows to `& Pick<..., "message" | "_meta">`, so the
      // guard must validate required common properties like `message` too.
      const messageless = {
        sessionId: "sess-1",
        mode: "form",
        requestedSchema: { type: "object", properties: {} },
      } as unknown as CreateElicitationRequest;

      expect(CreateElicitationRequest.isForm(messageless)).toBe(false);
      expect(CreateElicitationRequest.isCustom(messageless)).toBe(false);
    });

    it("validates the catch-all's own payload, not just its unknown tag", () => {
      // The catch-all still requires a session or request scope; isCustom's
      // predicate narrows to that structure, so it must validate it. The cast
      // is deliberate: this value is not representable in the union.
      const scopeless = {
        mode: "_vendorMode",
        message: "hi",
      } as CreateElicitationRequest;

      expect(CreateElicitationRequest.isCustom(scopeless)).toBe(false);
    });
  });

  describe("ElicitationPropertySchema", () => {
    it("narrows by JSON Schema type and validates the payload", () => {
      const stringProp: ElicitationPropertySchema = { type: "string" };
      const arrayProp: ElicitationPropertySchema = {
        type: "array",
        items: { type: "string", enum: ["a", "b"] },
      };

      expect(ElicitationPropertySchema.isString(stringProp)).toBe(true);
      expect(ElicitationPropertySchema.isArray(stringProp)).toBe(false);
      expect(ElicitationPropertySchema.isArray(arrayProp)).toBe(true);
      const customProp: ElicitationPropertySchema = { type: "_vendor" };
      expect(ElicitationPropertySchema.isCustom(customProp)).toBe(true);
    });
  });

  describe("MultiSelectItems", () => {
    it("narrows string, titled, and custom variants", () => {
      const string: MultiSelectItems = { type: "string", enum: ["a"] };
      const titled: MultiSelectItems = {
        anyOf: [{ const: "a", title: "A" }],
      };

      const custom: MultiSelectItems = { type: "_vendor" };
      expect(MultiSelectItems.isString(string)).toBe(true);
      expect(MultiSelectItems.isTitled(string)).toBe(false);
      expect(MultiSelectItems.isTitled(titled)).toBe(true);
      expect(MultiSelectItems.isCustom(custom)).toBe(true);
    });

    it("treats a custom-tagged value carrying titled-shaped keys as custom", () => {
      // TitledMultiSelectItems declares no `type` at all, and its zod schema
      // ignores unknown keys — so without the discriminant-absence check, a
      // custom-tagged value that happens to carry `anyOf` would be
      // misclassified as titled.
      const vendor: MultiSelectItems = {
        type: "_vendor",
        anyOf: [{ const: "a", title: "A" }],
      };

      expect(MultiSelectItems.isTitled(vendor)).toBe(false);
      expect(MultiSelectItems.isCustom(vendor)).toBe(true);
    });
  });

  it("re-exports every generated guard namespace from the package entry", () => {
    // Safety net: guards must be listed explicitly in acp.ts (not `export *`) so
    // each value merges with its type. This fails if a new extensible union is
    // generated but its guard namespace is not re-exported.
    const guardNames = Object.keys(guards);
    expect(guardNames.length).toBeGreaterThan(0);
    for (const name of guardNames) {
      expect((sdk as Record<string, unknown>)[name]).toBe(
        (guards as Record<string, unknown>)[name],
      );
    }
  });
});

describe("v1 agent initialization gate", () => {
  it("rejects requests before initialize when an initialize handler is registered", async () => {
    let initializeCalls = 0;
    let failInitialize = true;
    const agentApp = createAgent()
      .onRequest(AGENT_METHODS.initialize, ({ params }) => {
        initializeCalls += 1;
        if (failInitialize) {
          failInitialize = false;
          throw new Error("initialize failed");
        }
        return { protocolVersion: params.protocolVersion };
      })
      .onRequest(AGENT_METHODS.session_new, () => ({ sessionId: "session-1" }));
    const clientToAgent = new TransformStream();
    const agentToClient = new TransformStream();
    const connection = agentApp.connect({
      readable: clientToAgent.readable,
      writable: agentToClient.writable,
    });
    const writer = clientToAgent.writable.getWriter();
    const reader = agentToClient.readable.getReader();
    const call = async (id: number, method: string, params: unknown) => {
      await writer.write({ jsonrpc: "2.0", id, method, params });
      return (await reader.read()).value;
    };
    const newSession = { cwd: "/workspace", mcpServers: [] };
    const initialize = { protocolVersion: PROTOCOL_VERSION };

    try {
      await expect(
        call(1, AGENT_METHODS.session_new, newSession),
      ).resolves.toMatchObject({ id: 1, error: { code: -32600 } });
      await expect(
        call(2, AGENT_METHODS.initialize, initialize),
      ).resolves.toMatchObject({ id: 2, error: { code: -32603 } });
      await expect(
        call(3, AGENT_METHODS.session_new, newSession),
      ).resolves.toMatchObject({ id: 3, error: { code: -32600 } });
      await expect(
        call(4, AGENT_METHODS.initialize, initialize),
      ).resolves.toMatchObject({ id: 4, result: initialize });
      await expect(
        call(5, AGENT_METHODS.session_new, newSession),
      ).resolves.toMatchObject({ id: 5, result: { sessionId: "session-1" } });
      await expect(
        call(6, AGENT_METHODS.initialize, initialize),
      ).resolves.toMatchObject({ id: 6, result: initialize });
      expect(initializeCalls).toBe(3);
    } finally {
      writer.releaseLock();
      reader.releaseLock();
      connection.close();
      await connection.closed;
    }
  });

  it("does not gate apps without an initialize handler", async () => {
    await createClient().connectWith(
      createAgent().onRequest(AGENT_METHODS.session_new, () => ({
        sessionId: "session-1",
      })),
      async (agent) => {
        await expect(
          agent.request(AGENT_METHODS.session_new, {
            cwd: "/workspace",
            mcpServers: [],
          }),
        ).resolves.toEqual({ sessionId: "session-1" });
      },
    );
  });
});

describe("schema v1.34.0: stable plan operations and subagent sessions", () => {
  const entry = {
    content: "Analyze the existing codebase structure",
    priority: "high",
    status: "pending",
  };
  const items = { type: "items", planId: "plan-1", entries: [entry] };
  const markdown = {
    type: "markdown",
    planId: "implementation-plan",
    content: "## Steps\n- [ ] Refactor module",
    path: "/home/user/project/PLAN.md",
  };

  for (const [lane, zod] of [
    ["stable", stableZod],
    ["unstable", unstableZod],
  ] as const) {
    it(`validates plan operations and the plan capability (${lane})`, () => {
      for (const plan of [items, markdown, { ...items, entries: [] }]) {
        const update = { sessionUpdate: "plan_update", plan };
        expect(zod.zSessionUpdate.parse(update)).toEqual(update);
      }
      const removed = { sessionUpdate: "plan_removed", planId: "plan-1" };
      expect(zod.zSessionUpdate.parse(removed)).toEqual(removed);
      // The legacy checklist update is unchanged.
      expect(
        zod.zSessionUpdate.parse({ sessionUpdate: "plan", entries: [entry] }),
      ).toEqual({ sessionUpdate: "plan", entries: [entry] });

      // A plan needs its `type` and `planId`, and a markdown plan its
      // `content`. In v1 the plan types are a closed set.
      for (const plan of [
        { entries: [entry] },
        { type: "items", entries: [entry] },
        { type: "markdown", planId: "plan-1" },
        { type: "diagram", planId: "plan-1" },
      ]) {
        expect(
          zod.zSessionUpdate.safeParse({ sessionUpdate: "plan_update", plan })
            .success,
        ).toBe(false);
      }
      expect(
        zod.zSessionUpdate.safeParse({ sessionUpdate: "plan_removed" }).success,
      ).toBe(false);

      // Only an object advertises the capability.
      const plan = (capabilities: unknown) =>
        zod.zClientCapabilities.parse(capabilities).plan;
      expect(plan({ plan: {} })).toEqual({});
      for (const unsupported of [{}, { plan: null }, { plan: true }]) {
        expect(plan(unsupported) ?? undefined).toBeUndefined();
      }
    });

    it(`validates subagent updates, session-directed messages and the subagents capability (${lane})`, () => {
      const parse = (update: unknown) => zod.zSessionUpdate.parse(update);
      const announced = {
        sessionUpdate: "subagent_update",
        sessionId: "child_1",
        title: "Explore the codebase",
        capabilities: { cancel: {} },
        state: { state: "running" },
        cwd: "/home/user/project",
      };
      expect(parse(announced)).toEqual(announced);
      // Only `sessionId` is required, so a later update can patch one field.
      const stopped = {
        sessionUpdate: "subagent_update",
        sessionId: "child_1",
        state: { state: "idle", stopReason: "cancelled" },
      };
      expect(parse(stopped)).toEqual(stopped);
      expect(
        zod.zSessionUpdate.safeParse({ sessionUpdate: "subagent_update" })
          .success,
      ).toBe(false);
      // A state or stop reason this SDK does not know is kept with its fields.
      const future = {
        sessionUpdate: "subagent_update",
        sessionId: "child_1",
        state: { state: "_paused", until: "tomorrow" },
      };
      expect(parse(future)).toEqual(future);

      const message = {
        sessionUpdate: "session_message",
        messageId: "received_message_1",
        senderSessionId: "parent_session",
        recipientSessionId: "child_session",
      };
      expect(parse(message)).toEqual(message);
      const chunk = {
        sessionUpdate: "session_message_chunk",
        messageId: "received_message_1",
        content: { type: "text", text: "Please investigate " },
      };
      expect(parse(chunk)).toEqual(chunk);
      for (const malformed of [
        { sessionUpdate: "session_message" },
        { sessionUpdate: "session_message_chunk", messageId: "m" },
      ]) {
        expect(zod.zSessionUpdate.safeParse(malformed).success).toBe(false);
      }

      const reference = { type: "session", sessionId: "child_1" };
      expect(zod.zToolCallContent.parse(reference)).toEqual(reference);
      expect(zod.zToolCallContent.safeParse({ type: "session" }).success).toBe(
        false,
      );

      const subagents = (capabilities: unknown) =>
        zod.zClientCapabilities.parse(capabilities).subagents;
      expect(subagents({ subagents: {} })).toEqual({});
      for (const unsupported of [
        {},
        { subagents: null },
        { subagents: true },
      ]) {
        expect(subagents(unsupported) ?? undefined).toBeUndefined();
      }
    });
  }

  it("narrows a child's state with the StateUpdate and IdleStateUpdate guards from the stable entrypoint", () => {
    const state = (value: unknown) =>
      stableZod.zStateUpdate.parse(value) as stableSdk.StateUpdate;

    const running = state({ state: "running" });
    expect(stableSdk.StateUpdate.isRunning(running)).toBe(true);
    expect(stableSdk.StateUpdate.isIdle(running)).toBe(false);

    const failed = state({
      state: "idle",
      stopReason: "error",
      error: { code: -32603, message: "Internal error" },
    });
    expect(stableSdk.StateUpdate.isIdle(failed)).toBe(true);
    if (stableSdk.StateUpdate.isIdle(failed)) {
      expect(stableSdk.IdleStateUpdate.isError(failed)).toBe(true);
      expect(stableSdk.IdleStateUpdate.isCancelled(failed)).toBe(false);
    }
    // An idle state without a stop reason reports none.
    const idle = state({ state: "idle" });
    if (stableSdk.StateUpdate.isIdle(idle)) {
      expect(stableSdk.IdleStateUpdate.isNone(idle)).toBe(true);
    }
    expect(stableSdk.StateUpdate.isUnknown(state({ state: "unknown" }))).toBe(
      true,
    );
    expect(
      stableSdk.StateUpdate.isCustom(state({ state: "_paused", until: 1 })),
    ).toBe(true);
  });

  it("delivers plan operations and subagent updates through the stable entrypoint", async () => {
    const updates = [
      { sessionUpdate: "plan_update", plan: markdown },
      { sessionUpdate: "plan_removed", planId: "implementation-plan" },
      {
        sessionUpdate: "subagent_update",
        sessionId: "child_1",
        state: { state: "idle", stopReason: "end_turn" },
      },
      {
        sessionUpdate: "session_message_chunk",
        messageId: "m1",
        content: { type: "text", text: "Please investigate" },
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "call_1",
        content: [{ type: "session", sessionId: "child_1" }],
      },
    ] as Array<stableSdk.SessionUpdate>;
    const received: Array<stableSdk.SessionUpdate> = [];
    let advertised: stableSdk.ClientCapabilities | null | undefined;

    const agentApp = stableSdk
      .agent()
      .onRequest(stableSdk.methods.agent.initialize, ({ params }) => {
        advertised = params.clientCapabilities;
        return {
          protocolVersion: stableSdk.PROTOCOL_VERSION,
          agentCapabilities: {},
        };
      })
      .onRequest(
        stableSdk.methods.agent.session.new,
        async ({ client: agentClient }) => {
          // Agents send these updates only to a Client that advertised the
          // `plan` and `subagents` capabilities.
          if (advertised?.plan && advertised.subagents) {
            for (const update of updates) {
              await agentClient.notify(
                stableSdk.methods.client.session.update,
                { sessionId: "s", update },
              );
            }
          }
          return { sessionId: "s" };
        },
      );

    await stableSdk
      .client()
      .onNotification(stableSdk.methods.client.session.update, ({ params }) => {
        received.push(params.update);
      })
      .connectWith(agentApp, async (agentContext) => {
        await agentContext.request(stableSdk.methods.agent.initialize, {
          protocolVersion: stableSdk.PROTOCOL_VERSION,
          clientCapabilities: { plan: {}, subagents: {} },
        });
        await agentContext.request(stableSdk.methods.agent.session.new, {
          cwd: "/workspace",
          mcpServers: [],
        });
      });
    expect(received).toEqual(updates);
  });
});

describe("schema v1.35.0: tagged values cannot parse as their untagged fallback", () => {
  for (const [lane, zod] of [
    ["stable", stableZod],
    ["unstable", unstableZod],
  ] as const) {
    it(`rejects a boolean config value that is not a boolean (${lane})`, () => {
      const set = (value: object) =>
        zod.zSetSessionConfigOptionRequest.safeParse({
          sessionId: "sess-1",
          configId: "mode",
          ...value,
        });
      expect(set({ type: "boolean", value: true }).success).toBe(true);
      // An untagged value, or one with a tag this SDK does not know, is still
      // a value ID.
      for (const value of [{ value: "on" }, { type: "future", value: "on" }]) {
        expect(set(value).data).toEqual({
          sessionId: "sess-1",
          configId: "mode",
          value: "on",
        });
      }
      for (const value of ["on", "true", 1, null]) {
        expect(set({ type: "boolean", value }).success).toBe(false);
      }
    });

    it(`does not read a malformed remote MCP server as stdio (${lane})`, () => {
      const stdio = {
        name: "docs",
        command: "/bin/docs-mcp",
        args: [],
        env: [],
      };
      expect(zod.zMcpServer.parse(stdio)).toEqual(stdio);
      expect(zod.zMcpServer.parse({ type: "stdio", ...stdio })).toEqual(stdio);
      expect(
        zod.zMcpServer.safeParse({
          type: "http",
          name: "docs",
          url: "https://example.com/mcp",
          headers: [],
        }).success,
      ).toBe(true);

      // A remote transport that fails its own schema, with the fields of a
      // stdio server beside it. Before, it parsed as that stdio server.
      for (const type of ["http", "sse", "acp", "future", null, 0]) {
        const server = { type, url: 42, headers: [], ...stdio };
        expect(zod.zMcpServer.safeParse(server).success, String(type)).toBe(
          false,
        );
        expect(
          zod.zNewSessionRequest.safeParse({
            cwd: "/repo",
            mcpServers: [server],
          }).success,
          String(type),
        ).toBe(false);
      }
    });
  }
});

describe("schema v1.35.0: unstable mcp/message attribution", () => {
  const request = { serverId: "s", requestId: "r", method: "tools/call" };

  it("accepts a session, and a tool call with its session", () => {
    for (const attribution of [
      {},
      { sessionId: "sess-1" },
      { sessionId: "sess-1", toolCallId: "call-1" },
      { sessionId: null, toolCallId: null },
    ]) {
      const message = { ...request, ...attribution };
      expect(unstableZod.zMessageMcpRequest.parse(message)).toEqual(message);
    }
  });

  it("rejects a tool call without a session, and a malformed session", () => {
    for (const attribution of [
      { toolCallId: "call-1" },
      { sessionId: null, toolCallId: "call-1" },
      { sessionId: 42 },
    ]) {
      expect(
        unstableZod.zMessageMcpRequest.safeParse({ ...request, ...attribution })
          .success,
        JSON.stringify(attribution),
      ).toBe(false);
    }
  });
});

describe("schema v1.36.0: stable auth status and speed, unstable quota", () => {
  it("serves auth/status and auth/status_update through the stable entrypoint", async () => {
    const clientToAgent = new TransformStream<Uint8Array, Uint8Array>();
    const agentToClient = new TransformStream<Uint8Array, Uint8Array>();
    const statusUpdates: Array<stableSdk.AuthStatusUpdateNotification> = [];
    // A state this SDK does not know, a malformed optional field, and an
    // account without its required label.
    const status = {
      state: "future_state",
      accounts: [{ label: "Work", active: true, email: false }, { name: "x" }],
    };

    const { client: agentClient } = stableSdk
      .agent()
      .onRequest(stableSdk.methods.agent.auth.status, () => status as never)
      .connect(
        stableSdk.ndJsonStream(agentToClient.writable, clientToAgent.readable),
      );
    await stableSdk
      .client()
      .onNotification(
        stableSdk.methods.client.auth.statusUpdate,
        ({ params }) => {
          statusUpdates.push(params);
        },
      )
      .connectWith(
        stableSdk.ndJsonStream(clientToAgent.writable, agentToClient.readable),
        async (agent) => {
          // Clients treat a state they do not recognize as `unknown`.
          await expect(
            agent.request(stableSdk.methods.agent.auth.status, {}),
          ).resolves.toEqual({
            state: "future_state",
            accounts: [{ label: "Work", active: true }],
          });
          await agentClient.notify(
            stableSdk.methods.client.auth.statusUpdate,
            status as never,
          );
          await until(() => statusUpdates.length === 1);
        },
      );
    expect(statusUpdates).toEqual([
      { state: "future_state", accounts: [{ label: "Work", active: true }] },
    ]);
    expect(
      stableZod.zAgentCapabilities.parse({ auth: { status: {} } }),
    ).toMatchObject({ auth: { status: {} } });
  });

  it("parses the speed category from the stable entrypoint", () => {
    const category: stableSdk.SessionConfigOptionCategory = "speed";
    expect(
      stableZod.zSessionConfigOption.parse({
        type: "select",
        id: "speed",
        name: "Speed",
        category,
        currentValue: "fast",
        options: [
          { value: "standard", name: "Standard" },
          { value: "fast", name: "Fast" },
        ],
      }),
    ).toMatchObject({ category: "speed", currentValue: "fast" });
  });

  it("round-trips quota/status and quota/status_update", async () => {
    const clientToAgent = new TransformStream<Uint8Array, Uint8Array>();
    const agentToClient = new TransformStream<Uint8Array, Uint8Array>();
    const quotaUpdates: Array<sdk.QuotaStatusUpdateNotification> = [];
    const meter = {
      meterId: "five_hour",
      label: "5-hour limit",
      usedPercent: 92,
      window: "PT5H",
      resetsAt: "2026-10-06T18:00:00Z",
      status: "warning",
    };
    // A pool state and a meter status this SDK does not know, a malformed
    // optional field, a meter without its ID, and a pool without its ID.
    const snapshot = {
      pools: [
        {
          poolId: "plan",
          label: "Plan usage",
          state: "future_state",
          meters: [
            { ...meter, status: "future_status", used: "lots" },
            { label: "no ID" },
          ],
        },
        { label: "no ID", meters: [] },
      ],
    };

    const { client: agentClient } = createAgent()
      .onRequest(AGENT_METHODS.quota_status, () => snapshot as never)
      .connect(ndJsonStream(agentToClient.writable, clientToAgent.readable));
    await createClient()
      .onNotification(CLIENT_METHODS.quota_status_update, ({ params }) => {
        quotaUpdates.push(params);
      })
      .connectWith(
        ndJsonStream(clientToAgent.writable, agentToClient.readable),
        async (agent) => {
          const parsed = {
            pools: [
              {
                poolId: "plan",
                label: "Plan usage",
                state: "future_state",
                meters: [{ ...meter, status: "future_status" }],
              },
            ],
          };
          await expect(
            agent.request(methods.agent.quota.status, {}),
          ).resolves.toEqual(parsed);
          await agentClient.notify(
            methods.client.quota.statusUpdate,
            snapshot as never,
          );
          await until(() => quotaUpdates.length === 1);
          expect(quotaUpdates).toEqual([parsed]);
        },
      );
    expect(methods.agent.quota.status).toBe("quota/status");
    expect(methods.client.quota.statusUpdate).toBe("quota/status_update");
    expect(unstableZod.zAgentCapabilities.parse({ quota: {} })).toMatchObject({
      quota: {},
    });
  });

  it("delivers -32003 (Quota exceeded) with its data", async () => {
    const data = {
      poolId: "plan",
      meterId: "five_hour",
      resetsAt: "2026-10-06T18:00:00Z",
    };
    await createClient().connectWith(
      createAgent().onRequest(AGENT_METHODS.session_prompt, () => {
        throw new RequestError(-32003, "5-hour limit reached", data);
      }),
      async (agent) => {
        await expect(
          agent.request(AGENT_METHODS.session_prompt, {
            sessionId: "s1",
            prompt: [{ type: "text", text: "Hi" }],
          }),
        ).rejects.toMatchObject({
          code: -32003,
          message: "5-hour limit reached",
          data,
        });
      },
    );
  });

  it("keeps quota out of the stable entrypoint", () => {
    expect(stableSdk.methods.agent).not.toHaveProperty("quota");
    expect(stableSdk.methods.client).not.toHaveProperty("quota");
    expect(stableZod).not.toHaveProperty("zQuotaStatusResponse");
    expect(
      stableZod.zAgentCapabilities.parse({ quota: {} }),
    ).not.toHaveProperty("quota");
  });
});

describe("schema v1.37.0: stable session titles", () => {
  it("serves session/set_title through the stable entrypoint", async () => {
    await stableSdk.client().connectWith(
      stableSdk
        .agent()
        .onRequest(stableSdk.methods.agent.session.setTitle, ({ params }) => ({
          title: params.title,
        })),
      async (agent) => {
        await expect(
          agent.request(stableSdk.methods.agent.session.setTitle, {
            sessionId: "s1",
            title: "Fix login",
          }),
        ).resolves.toEqual({ title: "Fix login" });
      },
    );
    expect(
      stableZod.zAgentCapabilities.parse({
        sessionCapabilities: { title: {} },
      }),
    ).toMatchObject({ sessionCapabilities: { title: {} } });
  });
});

describe("schema v1.39.0: draft session updates", () => {
  it("keeps cursor forks but removes v1 rewind", () => {
    expect(methods.agent.session).not.toHaveProperty("rewind");
    expect(AGENT_METHODS).not.toHaveProperty("session_rewind");
    expect(
      unstableZod.zCursorCapabilities.parse({ fork: {}, rewind: {} }),
    ).toEqual({ fork: {} });
    expect(
      unstableZod.zClientSessionCapabilities.parse({ cursors: {}, rewind: {} }),
    ).toEqual({ cursors: {} });
    expect(() =>
      unstableZod.zSessionUpdate.parse({
        sessionUpdate: "session_rewound",
        cursorId: "cur_1",
      }),
    ).toThrow();
  });

  it("delivers token counts before the prompt response when the Client opts in", async () => {
    const updates: sdk.SessionUpdate[] = [
      {
        sessionUpdate: "token_usage",
        model: "model-1",
        usage: { totalTokens: 7 },
      },
      {
        sessionUpdate: "usage_update",
        used: 3,
        size: 100,
        cumulativeUsage: {
          totalTokens: 12,
          models: [{ model: "model-1", usage: { totalTokens: 7 } }],
        },
      },
    ];
    const app = createAgent()
      .onRequest(AGENT_METHODS.initialize, ({ params }) => {
        expect(params.clientCapabilities?.session?.tokenUsage).toEqual({});
        return { protocolVersion: PROTOCOL_VERSION };
      })
      .onRequest(AGENT_METHODS.session_new, () => ({ sessionId: "s" }))
      .onRequest(AGENT_METHODS.session_prompt, async ({ params, client }) => {
        for (const update of updates) {
          await client.notify(CLIENT_METHODS.session_update, {
            sessionId: params.sessionId,
            update,
          });
        }
        return { stopReason: "end_turn" };
      });

    await createClient().connectWith(app, async (agent) => {
      await agent.request(AGENT_METHODS.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { session: { tokenUsage: {} } },
      });
      await agent.buildSession("/work").withSession(async (session) => {
        const response = session.prompt("hello");
        for (const update of updates) {
          expect(await session.nextUpdate()).toMatchObject({
            kind: "session_update",
            update,
          });
        }
        expect(await session.nextUpdate()).toMatchObject({
          kind: "stop",
          response: { stopReason: "end_turn" },
        });
        await response;
      });
    });
  });

  it("keeps cumulativeUsage independent of the required v1 context counts", () => {
    const context = { used: 0, size: 100 };
    expect(unstableZod.zUsageUpdate.parse(context)).not.toHaveProperty(
      "cumulativeUsage",
    );
    expect(
      unstableZod.zUsageUpdate.parse({ ...context, cumulativeUsage: null })
        .cumulativeUsage,
    ).toBeNull();
    expect(() =>
      unstableZod.zUsageUpdate.parse({ cumulativeUsage: { totalTokens: 1 } }),
    ).toThrow();
    expect(() =>
      unstableZod.zSessionUpdate.parse({
        sessionUpdate: "token_usage",
        usage: {},
      }),
    ).toThrow();
    expect(stableZod).not.toHaveProperty("zTokenUsage");
    expect(
      stableZod.zUsageUpdate.parse({
        ...context,
        cumulativeUsage: { totalTokens: 4 },
      }),
    ).toEqual(context);
    expect(
      unstableZod.zPromptResponse.parse({
        stopReason: "end_turn",
        usage: { totalTokens: 3 },
      }),
    ).not.toHaveProperty("usage");
  });
});

describe("v1 dispatch order", () => {
  const sessionId = "session-1";
  const chunkUpdate: AnyMessage = {
    jsonrpc: "2.0",
    method: CLIENT_METHODS.session_update,
    params: {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Hello" },
      },
    },
  };

  it("calls the session/cancel handler before the handler of a session/prompt sent after it in one chunk", async () => {
    const order: string[] = [];
    const peer = pushedMessageStream<AnyMessage>();
    // The prompt handler is registered ahead of the others, so a prompt
    // reaches its handler in fewer steps than a cancellation does.
    const connection = createAgent()
      .onRequest(AGENT_METHODS.session_prompt, () => {
        order.push("prompt");
        return { stopReason: "end_turn" };
      })
      .onRequest(AGENT_METHODS.session_new, () => ({ sessionId }))
      .onRequest(AGENT_METHODS.session_load, () => ({}))
      .onRequest(AGENT_METHODS.authenticate, () => ({}))
      .onNotification(AGENT_METHODS.session_cancel, () => {
        order.push("cancel");
      })
      .connect(peer.stream);

    peer.push(
      {
        jsonrpc: "2.0",
        method: AGENT_METHODS.session_cancel,
        params: { sessionId },
      },
      {
        jsonrpc: "2.0",
        id: 1,
        method: AGENT_METHODS.session_prompt,
        params: { sessionId, prompt: [{ type: "text", text: "Continue" }] },
      },
    );
    await until(() => peer.written.length === 1);

    expect(order).toEqual(["cancel", "prompt"]);
    connection.close();
  });

  it("orders a response with the session updates sent around it in one chunk", async () => {
    const order: string[] = [];
    const peer = pushedMessageStream<AnyMessage>();
    const respond = (
      index: number,
      result: unknown,
      { before = [], after = [] }: Partial<Record<string, AnyMessage[]>> = {},
    ) => {
      const request = peer.written[index] as { id: number };
      peer.push(
        ...before,
        { jsonrpc: "2.0", id: request.id, result } as AnyMessage,
        ...after,
      );
    };

    // The request handlers are registered ahead of the update handler, so an
    // update takes a few steps to reach its handler.
    await createClient()
      .onRequest(CLIENT_METHODS.fs_read_text_file, () => ({ content: "" }))
      .onRequest(CLIENT_METHODS.fs_write_text_file, () => ({}))
      .onRequest(CLIENT_METHODS.session_request_permission, () => ({
        outcome: { outcome: "cancelled" },
      }))
      .onNotification(CLIENT_METHODS.session_update, () => {
        order.push("update");
      })
      .connectWith(peer.stream, async (agentContext) => {
        // The code awaiting `session/new` continues before an update that
        // follows the response is handled, so it can set up the session the
        // update is for.
        const created = agentContext
          .request(AGENT_METHODS.session_new, {
            cwd: "/workspace",
            mcpServers: [],
          })
          .then(() => order.push("session/new answered"));
        await until(() => peer.written.length === 1);
        respond(0, { sessionId }, { after: [chunkUpdate] });
        await created;
        await until(() => order.length === 2);
        expect(order).toEqual(["session/new answered", "update"]);

        // The updates sent before the `session/prompt` response are handled
        // before the code awaiting the prompt continues.
        order.length = 0;
        const prompted = agentContext
          .request(AGENT_METHODS.session_prompt, {
            sessionId,
            prompt: [{ type: "text", text: "Continue" }],
          })
          .then(() => order.push("session/prompt answered"));
        await until(() => peer.written.length === 2);
        respond(
          1,
          { stopReason: "end_turn" },
          { before: [chunkUpdate, chunkUpdate] },
        );
        await prompted;
        expect(order).toEqual(["update", "update", "session/prompt answered"]);
      });
  });
});

describe("v1 session/update parsing", () => {
  it("parses a session/update once for the session router and a typed handler", async () => {
    const appAgent = createAgent().onRequest(
      AGENT_METHODS.session_new,
      async (c) => {
        await c.client.notify(CLIENT_METHODS.session_update, {
          sessionId: "parse-once-session",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Hello" },
          },
        });
        return { sessionId: "parse-once-session" };
      },
    );
    let handled = 0;
    const parse = vi.spyOn(unstableZod.zSessionNotification, "parse");

    try {
      await createClient()
        .onNotification(CLIENT_METHODS.session_update, () => {
          handled += 1;
        })
        .connectWith(appAgent, async (agent) => {
          await agent.request(AGENT_METHODS.session_new, {
            cwd: "/parse-once",
            mcpServers: [],
          });
          await until(() => handled === 1);
        });

      expect(parse).toHaveBeenCalledTimes(1);
    } finally {
      parse.mockRestore();
    }
  });
});
