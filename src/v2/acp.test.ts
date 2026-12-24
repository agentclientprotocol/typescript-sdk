import { describe, expect, it, vi } from "vitest";

import {
  PROTOCOL_VERSION,
  RequestError,
  agent,
  client,
  methods,
} from "./unstable/acp.js";
import * as sdk from "./unstable/acp.js";
import * as stableSdk from "./stable/acp.js";
import * as stableZod from "./schema/zod.gen.js";
import * as guards from "./unstable/schema/guards.gen.js";
import * as unstableZod from "./unstable/schema/zod.gen.js";
import { pushedMessageStream } from "../test-support/streams.js";
import { until } from "../test-support/until.js";
import {
  zAnnotations,
  zDiffPatch,
  zSessionInfo,
  zSessionInfoUpdate,
} from "./unstable/schema/zod.gen.js";
import type {
  AgentContext,
  Annotations,
  ClientContext,
  DiffPatch,
  InitializeRequest,
  InitializeResponse,
  McpServer,
  NewSessionRequest,
  PromptResponse,
  SessionInfo,
  SessionInfoUpdate,
  SessionUpdate,
} from "./unstable/acp.js";

const clientInfo = { name: "test-client", version: "1.0.0" };
const agentInfo = { name: "test-agent", version: "1.0.0" };

function testAgent(): sdk.AgentApp {
  return agent().onRequest(methods.agent.initialize, () => ({
    protocolVersion: PROTOCOL_VERSION,
    info: agentInfo,
  }));
}

function assertV2MethodTypes(
  agentContext: ClientContext,
  clientContext: AgentContext,
): void {
  // @ts-expect-error Built-in methods must not fall through the extension overload.
  agentContext.request(methods.agent.session.new, { sessionId: "wrong" });
  // @ts-expect-error Built-in notifications must not fall through the extension overload.
  agentContext.notify(methods.agent.session.cancel, {});
  agent().onRequest(
    // @ts-expect-error Built-in handlers cannot replace their generated params parser.
    methods.agent.session.new,
    (params: unknown) => params,
    () => ({ sessionId: "wrong-parser" }),
  );
  // @ts-expect-error Request methods cannot be sent as notifications.
  agentContext.notify(methods.agent.session.new, {});
  // @ts-expect-error Notification methods cannot be sent as requests.
  agentContext.request(methods.agent.session.cancel, {});
  // @ts-expect-error Client-directed methods cannot be sent to an agent.
  agentContext.request(methods.client.mcp.message, {
    serverId: "server-1",
    requestId: "request-1",
    method: "tools/list",
  });

  const parseValue = (params: unknown): { value: string } =>
    params as { value: string };
  void agentContext.request("session/load", { sessionId: "session-1" });
  void agentContext.request<
    { value: string },
    { sessionId: string },
    "session/load"
  >("session/load", { sessionId: "session-1" });
  void agentContext.request<{ value: string }, { value: string }>(
    "_vendor/acme/echo",
    { value: "request" },
  );
  void agentContext.notify("session/set_model", { modelId: "model-1" });
  agent().onRequest("session/load", parseValue, ({ params }) => params);
  agent().onNotification("session/set_model", parseValue, () => {});

  const dynamicMethod: string = "method/from-another-draft";
  void agentContext.request(dynamicMethod, {});
  void agentContext.notify(dynamicMethod, {});
  agent().onRequest(dynamicMethod, parseValue, ({ params }) => params);
  agent().onNotification(dynamicMethod, parseValue, () => {});

  void agentContext.notify(methods.protocol.cancelRequest, { requestId: 1 });

  // @ts-expect-error ACP v2 has no JSON-RPC batch API.
  void agentContext.batch;
  // @ts-expect-error ACP v2 has no JSON-RPC batch API.
  void clientContext.batch;
}

void assertV2MethodTypes;

function memoryStreamPair(): [sdk.Stream, sdk.Stream] {
  const leftToRight = new TransformStream<sdk.AnyMessage>();
  const rightToLeft = new TransformStream<sdk.AnyMessage>();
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

async function respondToNextRequest(
  stream: sdk.Stream,
  result: unknown,
): Promise<void> {
  const reader = stream.readable.getReader();
  const request = await reader.read();
  reader.releaseLock();
  if (
    request.done ||
    Array.isArray(request.value) ||
    !("id" in request.value)
  ) {
    throw new Error("Expected one JSON-RPC request");
  }

  const writer = stream.writable.getWriter();
  try {
    await writer.write({
      jsonrpc: "2.0",
      id: request.value.id,
      result,
    });
  } finally {
    writer.releaseLock();
  }
}

describe("experimental v2 date-time schemas", () => {
  it("preserves RFC 3339 timestamps with timezone offsets as strings", () => {
    const timestamp = "2026-07-20T01:00:00+01:00";
    const annotations: Annotations = zAnnotations.parse({
      lastModified: timestamp,
    });
    const sessionInfo: SessionInfo = zSessionInfo.parse({
      sessionId: "session-1",
      cwd: "/workspace",
      updatedAt: timestamp,
    });
    const sessionInfoUpdate: SessionInfoUpdate = zSessionInfoUpdate.parse({
      updatedAt: timestamp,
    });

    expect(annotations.lastModified).toBe(timestamp);
    expect(sessionInfo.updatedAt).toBe(timestamp);
    expect(sessionInfoUpdate.updatedAt).toBe(timestamp);
  });
});

describe("v2 schema parsing matches the Rust schema crate", () => {
  describe.each([
    ["stable", stableZod],
    ["unstable", unstableZod],
  ] as const)("%s lane", (_lane, zod) => {
    it("parses null DefaultOnNull lists as empty and keeps omitted keys omitted", () => {
      const request = zod.zNewSessionRequest.parse({
        cwd: "/workspace",
        mcpServers: null,
        additionalDirectories: null,
      });
      expect(request.mcpServers).toEqual([]);
      expect(request.additionalDirectories).toEqual([]);

      const omitted = zod.zNewSessionRequest.parse({ cwd: "/workspace" });
      expect(omitted.mcpServers).toBeUndefined();
      expect(omitted.additionalDirectories).toBeUndefined();

      expect(
        zod.zMcpServerHttp.parse({
          name: "http",
          url: "https://example.com/mcp",
          headers: null,
        }).headers,
      ).toEqual([]);
      const terminal = zod.zAuthMethodTerminal.parse({
        methodId: "terminal",
        name: "Terminal",
        args: null,
        env: null,
      });
      expect(terminal.args).toEqual([]);
      expect(terminal.env).toEqual([]);
      // Only `null` is defaulted; a malformed list is still rejected.
      expect(
        zod.zNewSessionRequest.safeParse({ cwd: "/workspace", mcpServers: 1 })
          .success,
      ).toBe(false);
    });

    it.each([
      [
        "custom data",
        { errorKind: "rate_limit", rateLimit: { resetsAt: 1700000000 } },
      ],
      [
        "a defined shape with an extra key",
        { sessionId: "session-1", detail: "closed" },
      ],
      [
        "a defined shape with a malformed _meta",
        { requested: 3, supported: [2], _meta: 1 },
      ],
      ["a string", "Rate limited"],
    ])("keeps an error's data as received: %s", (_name, data) => {
      const error = { code: -32603, message: "Failed", data };
      expect(zod.zError.parse(error)).toEqual(error);
    });

    it("requires exactly one of sessionId / requestId in an elicitation scope", () => {
      const urlMode = {
        elicitationId: "elicitation-1",
        url: "https://example.com/consent",
      };
      expect(
        zod.zElicitationUrlMode.parse({ ...urlMode, sessionId: "session-1" }),
      ).toEqual({ ...urlMode, sessionId: "session-1" });
      expect(
        zod.zElicitationUrlMode.parse({ ...urlMode, requestId: 7 }),
      ).toEqual({ ...urlMode, requestId: 7 });

      for (const scope of [
        { sessionId: "session-1", requestId: "request-1" },
        { sessionId: 42, requestId: "request-1" },
        { sessionId: null, requestId: "request-1" },
        {},
      ]) {
        expect(
          zod.zElicitationUrlMode.safeParse({ ...urlMode, ...scope }).success,
        ).toBe(false);
        for (const mode of ["url", "form", "_vendor"]) {
          expect(
            zod.zCreateElicitationRequest.safeParse({
              ...urlMode,
              ...scope,
              mode,
              message: "Approve?",
              requestedSchema: {},
            }).success,
          ).toBe(false);
        }
      }

      expect(
        zod.zCreateElicitationRequest.parse({
          mode: "_vendor",
          message: "Approve?",
          requestId: "request-1",
          payload: { x: 1 },
        }),
      ).toEqual({
        mode: "_vendor",
        message: "Approve?",
        requestId: "request-1",
        payload: { x: 1 },
      });
    });

    it("validates 64-bit fields and preserves request ID types", () => {
      // TerminalExitStatus.exitCode: Option<i64> with DefaultOnError.
      expect(zod.zTerminalExitStatus.parse({ exitCode: -1 }).exitCode).toBe(-1);
      expect(
        zod.zTerminalExitStatus.parse({ exitCode: 1.5 }).exitCode,
      ).toBeUndefined();

      // ResourceLink.size: Option<u64> with DefaultOnError.
      const link = { name: "file", uri: "file:///workspace/file.txt" };
      expect(zod.zResourceLink.parse({ ...link, size: 2 ** 60 }).size).toBe(
        2 ** 60,
      );
      expect(zod.zResourceLink.parse({ ...link, size: -1 }).size).toBe(
        undefined,
      );
      expect(zod.zResourceLink.parse({ ...link, size: 1.5 }).size).toBe(
        undefined,
      );

      expect(zod.zRequestId.parse(Number.MIN_SAFE_INTEGER)).toBe(
        Number.MIN_SAFE_INTEGER,
      );
      expect(zod.zRequestId.parse("9007199254740993")).toBe("9007199254740993");
      expect(zod.zRequestId.safeParse(1.5).success).toBe(false);
    });

    it("keeps custom available commands and skips malformed known ones", () => {
      const custom = {
        type: "_acme/macro",
        name: "deploy",
        description: "Deploy",
        steps: ["build", "ship"],
      };
      const command = { type: "command", name: "test", description: "Test" };
      expect(
        zod.zAvailableCommandsUpdate.parse({
          availableCommands: [
            command,
            custom,
            { type: "command", name: 5, description: "Bad" },
          ],
        }).availableCommands,
      ).toEqual([command, custom]);
      expect(
        zod.zAvailableCommand.safeParse({ type: "command", name: "missing" })
          .success,
      ).toBe(false);
    });
  });

  it("validates stable systemPrompt on session lifecycle requests", () => {
    const systemPrompt = {
      mode: "append",
      content: [{ type: "text", text: "Review without editing." }],
    };
    const cases = [
      [stableZod.zNewSessionRequest, { cwd: "/repo" }],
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

  it("validates unstable u64 usage counters", () => {
    const usage = { totalTokens: 3, inputTokens: 1, outputTokens: 2 };
    expect(unstableZod.zUsage.safeParse(usage).success).toBe(true);
    expect(
      unstableZod.zUsage.safeParse({ ...usage, totalTokens: -1 }).success,
    ).toBe(false);
    expect(
      unstableZod.zUsage.safeParse({ ...usage, totalTokens: 1.5 }).success,
    ).toBe(false);
  });

  it("classifies only exclusive scopes as custom elicitation requests", () => {
    const request = {
      mode: "_vendor",
      message: "Approve?",
    } as sdk.CreateElicitationRequest;
    expect(
      guards.CreateElicitationRequest.isCustom({
        ...request,
        sessionId: "session-1",
      } as sdk.CreateElicitationRequest),
    ).toBe(true);
    expect(
      guards.CreateElicitationRequest.isCustom({
        ...request,
        sessionId: "session-1",
        requestId: "request-1",
      } as sdk.CreateElicitationRequest),
    ).toBe(false);
  });
});

describe("experimental v2 diff schemas", () => {
  it("uses text for git patch payloads", () => {
    const patch: DiffPatch = zDiffPatch.parse({
      format: "git_patch",
      text: "diff --git /workspace/a /workspace/a\n",
    });

    expect(patch.text).toBe("diff --git /workspace/a /workspace/a\n");
    expect(
      zDiffPatch.safeParse({
        format: "git_patch",
        diff: "diff --git /workspace/a /workspace/a\n",
      }).success,
    ).toBe(false);
  });
});

describe("experimental v2 streams", () => {
  it.each(["agent", "client"] as const)(
    "rejects JSON arrays on a v2 %s connection with a single -32600",
    async (side) => {
      let handled = 0;
      const app =
        side === "agent"
          ? agent()
              .onRequest(methods.agent.initialize, () => ({
                protocolVersion: PROTOCOL_VERSION,
                info: agentInfo,
              }))
              .onRequest(methods.agent.session.new, () => {
                handled += 1;
                return { sessionId: "session-1" };
              })
          : client();
      const [localStream, peerStream] = memoryStreamPair();
      const connection = app.connect(localStream);
      const writer = peerStream.writable.getWriter();
      const reader = peerStream.readable.getReader();
      const invalidBatch = {
        done: false,
        value: {
          jsonrpc: "2.0",
          id: null,
          error: expect.objectContaining({ code: -32600 }),
        },
      };

      try {
        for (const batch of [
          [
            {
              jsonrpc: "2.0",
              id: 1,
              method: methods.agent.initialize,
              params: { protocolVersion: PROTOCOL_VERSION, info: clientInfo },
            },
          ],
          [],
          [{ jsonrpc: "2.0", id: 1, result: {} }],
          [
            {
              jsonrpc: "2.0",
              id: 2,
              method: methods.agent.session.new,
              params: { cwd: "/workspace", mcpServers: [] },
            },
            { jsonrpc: "2.0", method: "_vendor/note" },
          ],
        ]) {
          await writer.write(batch as unknown as sdk.AnyMessage);
          await expect(reader.read()).resolves.toEqual(invalidBatch);
        }
        expect(handled).toBe(0);
        expect(connection.signal.aborted).toBe(false);
      } finally {
        writer.releaseLock();
        reader.releaseLock();
        connection.close();
        await connection.closed;
      }
    },
  );
});

describe("assertSupportedMcpServers", () => {
  const stdio: McpServer = {
    type: "stdio",
    name: "files",
    command: "/usr/bin/mcp-files",
    args: [],
    env: [],
  };
  const http: McpServer = {
    type: "http",
    name: "remote",
    url: "https://example.com/mcp",
    headers: [],
  };
  const acp: McpServer = {
    type: "acp",
    name: "client-tools",
    serverId: "tools-1",
  };

  function rejection(run: () => void): unknown {
    try {
      run();
    } catch (error) {
      return error;
    }
    throw new Error("expected assertSupportedMcpServers to throw");
  }

  it("accepts no servers and advertised transports", () => {
    expect(() =>
      sdk.assertSupportedMcpServers(undefined, undefined),
    ).not.toThrow();
    expect(() => sdk.assertSupportedMcpServers([], null)).not.toThrow();
    expect(() =>
      sdk.assertSupportedMcpServers([stdio, http, acp], {
        stdio: {},
        http: {},
        acp: {},
      }),
    ).not.toThrow();
  });

  it("rejects duplicate server names", () => {
    const capabilities = { stdio: {}, http: {}, acp: {} };
    expect(
      rejection(() =>
        sdk.assertSupportedMcpServers(
          [stdio, http, { ...acp, name: stdio.name }],
          capabilities,
        ),
      ),
    ).toMatchObject({ code: -32602, data: { name: stdio.name } });
    expect(() =>
      sdk.assertSupportedMcpServers(
        [stdio, { ...stdio, name: "other-files" }],
        capabilities,
      ),
    ).not.toThrow();
  });

  it("rejects transports the agent did not advertise, including stdio", () => {
    for (const [server, capabilities] of [
      [stdio, undefined],
      [stdio, { http: {} }],
      [http, { stdio: {}, http: null }],
      [acp, { stdio: {}, http: {} }],
    ] as const) {
      expect(
        rejection(() => sdk.assertSupportedMcpServers([server], capabilities)),
      ).toMatchObject({
        code: -32602,
        data: { type: server.type },
      });
    }
  });

  it("rejects v1 sse, custom, and unknown transports", () => {
    const capabilities = { stdio: {}, http: {}, acp: {} };
    for (const type of ["sse", "_custom", "future"]) {
      const server = { type, name: "other", url: "https://example.com" };
      expect(
        rejection(() =>
          sdk.assertSupportedMcpServers(
            [stdio, server as unknown as McpServer],
            capabilities,
          ),
        ),
      ).toMatchObject({ code: -32602, data: { type } });
    }
  });

  it("rejects a stdio command that is not an absolute path", () => {
    const capabilities = { stdio: {} };
    for (const command of [
      "npx",
      "./mcp-files",
      "bin/mcp-files",
      "bin\\mcp-files.exe",
      "C:mcp-files.exe",
      "",
    ]) {
      expect(
        rejection(() =>
          sdk.assertSupportedMcpServers([{ ...stdio, command }], capabilities),
        ),
      ).toMatchObject({ code: -32602, data: { name: stdio.name, command } });
    }
    // Absolute in POSIX or in Windows syntax, whichever machine this runs on.
    for (const command of [
      "/usr/bin/mcp-files",
      "C:\\tools\\mcp-files.exe",
      "c:/tools/mcp-files.exe",
      "\\\\host\\share\\mcp-files.exe",
    ]) {
      expect(() =>
        sdk.assertSupportedMcpServers([{ ...stdio, command }], capabilities),
      ).not.toThrow();
    }
    // The transport is checked first: an agent without stdio names that.
    expect(
      rejection(() =>
        sdk.assertSupportedMcpServers([{ ...stdio, command: "npx" }], {
          http: {},
        }),
      ),
    ).toMatchObject({ code: -32602, data: { type: "stdio" } });
  });

  it("rejects acp from the stable entrypoint, which cannot advertise it", () => {
    expect(
      rejection(() =>
        stableSdk.assertSupportedMcpServers(
          [acp as unknown as stableSdk.McpServer],
          { stdio: {}, http: {}, acp: {} } as stableSdk.McpCapabilities,
        ),
      ),
    ).toMatchObject({ code: -32602, data: { type: "acp" } });
  });
});

describe("experimental v2 app API", () => {
  it("defensively copies nested session request values", async () => {
    type NestedMeta = { nested: { value: string } };

    const requestMeta: NestedMeta = { nested: { value: "request" } };
    const httpMeta: NestedMeta = { nested: { value: "http" } };
    const headerMeta: NestedMeta = { nested: { value: "header" } };
    const headers = [
      {
        name: "Authorization",
        value: "original-header",
        _meta: headerMeta,
      },
    ];
    const httpServer = {
      type: "http",
      name: "http-server",
      url: "https://example.com/mcp",
      headers,
      _meta: httpMeta,
    } satisfies McpServer;

    const stdioMeta: NestedMeta = { nested: { value: "stdio" } };
    const envMeta: NestedMeta = { nested: { value: "env" } };
    const args = ["--mode", "test"];
    const env = [{ name: "TOKEN", value: "original-env", _meta: envMeta }];
    const stdioServer = {
      type: "stdio",
      name: "stdio-server",
      command: "/usr/bin/example-mcp",
      args,
      env,
      _meta: stdioMeta,
    } satisfies McpServer;

    const acpMeta: NestedMeta = { nested: { value: "acp" } };
    const acpServer = {
      type: "acp",
      name: "acp-server",
      serverId: "server-1",
      _meta: acpMeta,
    } satisfies McpServer;

    const customSettings = { nested: { value: "custom" } };
    const customServer = {
      type: "_vendor/custom",
      name: "custom-server",
      settings: customSettings,
    } satisfies McpServer;

    const additionalDirectories = ["/workspace/other"];
    const request = {
      cwd: "/workspace",
      additionalDirectories,
      mcpServers: [httpServer, stdioServer, acpServer, customServer],
      _meta: requestMeta,
    } satisfies NewSessionRequest;
    const expected = structuredClone(request);

    await client().connectWith(testAgent(), (agentClient) => {
      const builder = agentClient.buildSession(request);

      additionalDirectories[0] = "/mutated-input";
      requestMeta.nested.value = "mutated-input";
      httpServer.name = "mutated-input";
      headers[0].value = "mutated-input";
      headerMeta.nested.value = "mutated-input";
      httpMeta.nested.value = "mutated-input";
      args[0] = "mutated-input";
      env[0].value = "mutated-input";
      envMeta.nested.value = "mutated-input";
      stdioMeta.nested.value = "mutated-input";
      acpMeta.nested.value = "mutated-input";
      customSettings.nested.value = "mutated-input";
      request.mcpServers.pop();

      expect(builder.toRequest()).toEqual(expected);

      const returned = builder.toRequest();
      returned.additionalDirectories![0] = "/mutated-output";
      (returned._meta as NestedMeta).nested.value = "mutated-output";

      const returnedHttp = returned.mcpServers![0] as typeof httpServer;
      returnedHttp.name = "mutated-output";
      returnedHttp.headers![0].value = "mutated-output";
      (returnedHttp.headers![0]._meta as NestedMeta).nested.value =
        "mutated-output";
      (returnedHttp._meta as NestedMeta).nested.value = "mutated-output";

      const returnedStdio = returned.mcpServers![1] as typeof stdioServer;
      returnedStdio.args![0] = "mutated-output";
      returnedStdio.env![0].value = "mutated-output";
      (returnedStdio.env![0]._meta as NestedMeta).nested.value =
        "mutated-output";
      (returnedStdio._meta as NestedMeta).nested.value = "mutated-output";

      const returnedAcp = returned.mcpServers![2] as typeof acpServer;
      (returnedAcp._meta as NestedMeta).nested.value = "mutated-output";

      const returnedCustom = returned.mcpServers![3] as typeof customServer;
      returnedCustom.settings.nested.value = "mutated-output";
      returned.mcpServers!.pop();

      expect(builder.toRequest()).toEqual(expected);
    });
  });

  it("copies MCP servers when adding them to a session builder", async () => {
    type NestedMeta = { nested: { value: string } };

    const serverMeta: NestedMeta = { nested: { value: "server" } };
    const envMeta: NestedMeta = { nested: { value: "env" } };
    const args = ["--original"];
    const env = [{ name: "TOKEN", value: "original", _meta: envMeta }];
    const mcpServer = {
      type: "stdio",
      name: "stdio-server",
      command: "/usr/bin/example-mcp",
      args,
      env,
      _meta: serverMeta,
    } satisfies McpServer;
    const expected = structuredClone(mcpServer);

    await client().connectWith(testAgent(), (agentClient) => {
      const builder = agentClient
        .buildSession("/workspace")
        .withMcpServer(mcpServer);

      args[0] = "mutated-input";
      env[0].value = "mutated-input";
      envMeta.nested.value = "mutated-input";
      serverMeta.nested.value = "mutated-input";

      expect(builder.toRequest().mcpServers).toEqual([expected]);

      const returned = builder.toRequest().mcpServers![0] as typeof mcpServer;
      returned.args![0] = "mutated-output";
      returned.env![0].value = "mutated-output";
      (returned.env![0]._meta as NestedMeta).nested.value = "mutated-output";
      (returned._meta as NestedMeta).nested.value = "mutated-output";

      expect(builder.toRequest().mcpServers).toEqual([expected]);
    });
  });

  it("re-exports every generated extensible-union guard", () => {
    const guardNames = Object.keys(guards);
    expect(guardNames.length).toBeGreaterThan(0);
    for (const name of guardNames) {
      expect((sdk as Record<string, unknown>)[name]).toBe(
        (guards as Record<string, unknown>)[name],
      );
    }
  });

  describe("extensible unions", () => {
    it("check a known variant you build, at any depth", () => {
      // @ts-expect-error a select option with a field it does not have
      const option: sdk.SessionConfigOption = {
        type: "select",
        configId: "model",
        name: "Model",
        currentValue: "fast",
        options: [{ value: "fast", name: "Fast", title: "Fast model" }],
      };
      // @ts-expect-error a known variant missing a required field
      const toolCall: SessionUpdate = {
        sessionUpdate: "tool_call_update",
        title: "Read file",
      };
      // @ts-expect-error a misnamed field in a nested known block
      const chunk: SessionUpdate = {
        sessionUpdate: "agent_message_chunk",
        messageId: "m",
        content: { type: "text", txt: "hello" },
      };
      expect([option, toolCall, chunk]).toHaveLength(3);
    });

    it("accept custom variants only under a `_`-prefixed tag", () => {
      const custom: SessionUpdate = {
        sessionUpdate: "_acme/progress",
        percent: 40,
      };
      const customOption: sdk.SessionConfigOption = {
        type: "_slider",
        configId: "temperature",
        name: "Temperature",
        min: 0,
        max: 1,
      };
      const customBlock: SessionUpdate = {
        sessionUpdate: "agent_message_chunk",
        messageId: "m",
        content: { type: "_acme/widget", spec: 1 },
      };
      // @ts-expect-error unknown tags without `_` are reserved for future ACP versions
      const reserved: SessionUpdate = { sessionUpdate: "progress" };
      // @ts-expect-error a custom variant still carries the union's shared fields
      const missingShared: sdk.SessionConfigOption = {
        type: "_slider",
        name: "Temperature",
      };
      expect([
        custom,
        customOption,
        customBlock,
        reserved,
        missingShared,
      ]).toHaveLength(5);
    });

    it("pass on received values, unknown variants included", async () => {
      // A newer client sends a content block this SDK does not know. The agent
      // echoes the prompt into its user message without converting it.
      const futureBlock = { type: "future_block", payload: 1 };
      const echoed = Promise.withResolvers<SessionUpdate>();
      const agentApp = testAgent()
        .onRequest(methods.agent.session.new, () => ({ sessionId: "s" }))
        .onRequest(
          methods.agent.session.prompt,
          async ({ params, client: agentClient }) => {
            await agentClient.notify(methods.client.session.update, {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: "user_message",
                messageId: "u",
                content: params.prompt,
              },
            });
            return { messageId: "u" };
          },
        );
      const clientApp = client().onNotification(
        methods.client.session.update,
        ({ params }) => echoed.resolve(params.update),
      );
      await clientApp.connectWith(agentApp, async (agent) => {
        await agent.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          info: clientInfo,
        });
        await agent.request(methods.agent.session.prompt, {
          sessionId: "s",
          // Simulates a newer peer: a value you build cannot be unknown.
          prompt: [futureBlock as sdk.UnknownVariant<typeof futureBlock>],
        });
      });
      expect(await echoed.promise).toEqual({
        sessionUpdate: "user_message",
        messageId: "u",
        content: [futureBlock],
      });
    });

    it("keep known variants that have no tag", () => {
      const titled: sdk.MultiSelectItems = {
        anyOf: [{ const: "a", title: "A" }],
      };
      expect(titled).toBeDefined();
    });
  });

  it("initializes exactly once, queues later calls, and exposes the exchange", async () => {
    const initializeGate = Promise.withResolvers<void>();
    const agentReady = Promise.withResolvers<void>();
    const clientReady = Promise.withResolvers<void>();
    const events: string[] = [];
    let newSessionCalls = 0;
    let receivedInitialize: InitializeRequest | undefined;
    const requestMeta = { nested: { source: "client" } };

    const initializeRequest = {
      protocolVersion: PROTOCOL_VERSION,
      info: clientInfo,
      capabilities: {
        _meta: requestMeta,
      },
    } satisfies InitializeRequest;
    const initializeResponse = {
      protocolVersion: PROTOCOL_VERSION,
      info: agentInfo,
      capabilities: {
        session: {},
        _meta: { source: "agent" },
      },
    } satisfies InitializeResponse;
    const expectedInitializeRequest = structuredClone(initializeRequest);

    const agentApp = agent()
      .onConnect(async (connection) => {
        events.push("agent-connect");
        const initialization = await connection.initialized;
        events.push("agent-initialized");
        expect(initialization).toMatchObject({
          request: expectedInitializeRequest,
          response: initializeResponse,
        });
        agentReady.resolve();
      })
      .onRequest(methods.agent.initialize, async ({ params }) => {
        receivedInitialize = params;
        await initializeGate.promise;
        return initializeResponse;
      })
      .onRequest(methods.agent.session.new, () => {
        newSessionCalls += 1;
        return { sessionId: "session-1" };
      });
    const clientApp = client().onConnect(async (connection) => {
      events.push("client-connect");
      const initialization = await connection.initialized;
      events.push("client-initialized");
      expect(initialization).toMatchObject({
        request: expectedInitializeRequest,
        response: initializeResponse,
      });
      clientReady.resolve();
    });

    await clientApp.connectWith(agentApp, async (agentContext) => {
      await expect(
        agentContext.request(methods.agent.session.new, {
          cwd: "/workspace",
          mcpServers: [],
        }),
      ).rejects.toMatchObject({ code: -32600 });
      await expect(
        agentContext.notify(methods.agent.session.cancel, {
          sessionId: "session-1",
        }),
      ).rejects.toMatchObject({ code: -32600 });
      await expect(
        agentContext.request("_vendor/pre-initialize", {}),
      ).rejects.toMatchObject({ code: -32600 });
      expect(() =>
        agentContext.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          info: clientInfo,
          _meta: { notCloneable: () => undefined },
        }),
      ).toThrow();

      const initialized = agentContext.request(
        methods.agent.initialize,
        initializeRequest,
      );
      requestMeta.nested.source = "mutated";
      const queuedSession = agentContext.request(methods.agent.session.new, {
        cwd: "/workspace",
        mcpServers: [],
      });
      await Promise.resolve();
      expect(newSessionCalls).toBe(0);
      expect(() =>
        agentContext.request(methods.agent.initialize, initializeRequest),
      ).toThrow("Invalid request");

      initializeGate.resolve();
      await expect(initialized).resolves.toMatchObject(initializeResponse);
      await expect(queuedSession).resolves.toEqual({ sessionId: "session-1" });

      await expect(agentContext.initialized).resolves.toMatchObject({
        request: expectedInitializeRequest,
        response: initializeResponse,
      });
      expect(receivedInitialize).toMatchObject(expectedInitializeRequest);
      expect(events.slice(0, 2)).toEqual(["agent-connect", "client-connect"]);
      expect(events).toContain("client-initialized");
      expect(() =>
        agentContext.request(methods.agent.initialize, initializeRequest),
      ).toThrow("Invalid request");
    });
    await Promise.all([agentReady.promise, clientReady.promise]);
    expect(events).toContain("agent-initialized");
  });

  it("lets clients retry initialize after an error response but not after an unusable one", async () => {
    let initializeCalls = 0;
    const retryAgent = agent().onRequest(methods.agent.initialize, () => {
      initializeCalls += 1;
      if (initializeCalls === 1) {
        throw RequestError.invalidParams(undefined, "fix the params");
      }
      return { protocolVersion: PROTOCOL_VERSION, info: agentInfo };
    });
    const retryConnection = client().connect(retryAgent);
    try {
      const failed = retryConnection.agent.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        info: clientInfo,
      });
      const queued = retryConnection.agent.request(methods.agent.session.new, {
        cwd: "/workspace",
        mcpServers: [],
      });
      await expect(failed).rejects.toMatchObject({ code: -32602 });
      await expect(queued).rejects.toMatchObject({ code: -32600 });
      expect(retryConnection.signal.aborted).toBe(false);

      await expect(
        retryConnection.agent.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          info: clientInfo,
        }),
      ).resolves.toMatchObject({ protocolVersion: PROTOCOL_VERSION });
      await expect(retryConnection.initialized).resolves.toMatchObject({
        response: { info: agentInfo },
      });
      expect(initializeCalls).toBe(2);
    } finally {
      retryConnection.close();
      await retryConnection.closed;
    }

    // An agent that answers with a protocol version this client cannot use
    // fails initialization for good and closes the connection.
    const [clientStream, peerStream] = memoryStreamPair();
    const invalidConnection = client().connect(clientStream);
    const peerWriter = peerStream.writable.getWriter();
    const peerReader = peerStream.readable.getReader();
    try {
      const initialized = invalidConnection.agent.request(
        methods.agent.initialize,
        {
          protocolVersion: PROTOCOL_VERSION,
          info: clientInfo,
        },
      );
      const queued = invalidConnection.agent.request(
        methods.agent.session.new,
        {
          cwd: "/workspace",
          mcpServers: [],
        },
      );
      const { value: request } = await peerReader.read();
      await peerWriter.write({
        jsonrpc: "2.0",
        id: (request as { id: number }).id,
        result: { protocolVersion: 1, info: agentInfo },
      });
      const initializeError = await initialized.catch((error) => error);
      expect(initializeError).toMatchObject({ code: -32600 });
      await expect(invalidConnection.initialized).rejects.toBe(initializeError);
      await expect(queued).rejects.toBe(initializeError);
      await expect(invalidConnection.agent.initialized).rejects.toBe(
        initializeError,
      );
      await invalidConnection.closed;
      expect(invalidConnection.signal.reason).toBe(initializeError);
      expect(() =>
        invalidConnection.agent.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          info: clientInfo,
        }),
      ).toThrow("Invalid request");
    } finally {
      peerWriter.releaseLock();
      peerReader.releaseLock();
      invalidConnection.close();
      await invalidConnection.closed;
    }
  });

  it("rejects pre-initialize requests and ignores notifications without failing the connection", async () => {
    let initializeCalls = 0;
    let newSessionCalls = 0;
    let notifications = 0;
    const agentApp = agent()
      .onRequest(methods.agent.initialize, () => {
        initializeCalls += 1;
        return {
          protocolVersion: PROTOCOL_VERSION,
          info: agentInfo,
        };
      })
      .onRequest(methods.agent.session.new, () => {
        newSessionCalls += 1;
        return { sessionId: "session-1" };
      })
      .onNotification(methods.agent.session.cancel, () => {
        notifications += 1;
      });
    const [agentStream, peerStream] = memoryStreamPair();
    const connection = agentApp.connect(agentStream);
    const writer = peerStream.writable.getWriter();
    const reader = peerStream.readable.getReader();

    try {
      await writer.write({
        jsonrpc: "2.0",
        method: methods.agent.session.cancel,
        params: { sessionId: "session-1" },
      });
      await writer.write({
        jsonrpc: "2.0",
        id: 1,
        method: methods.agent.session.new,
        params: { cwd: "/workspace", mcpServers: [] },
      });
      await expect(reader.read()).resolves.toMatchObject({
        done: false,
        value: {
          id: 1,
          error: { code: -32600 },
        },
      });

      // A failed initialize also leaves the connection uninitialized.
      await writer.write({
        jsonrpc: "2.0",
        id: 2,
        method: methods.agent.initialize,
        params: { protocolVersion: PROTOCOL_VERSION },
      });
      await expect(reader.read()).resolves.toMatchObject({
        done: false,
        value: { id: 2, error: { code: -32602 } },
      });

      await writer.write({
        jsonrpc: "2.0",
        id: 3,
        method: methods.agent.initialize,
        params: {
          protocolVersion: PROTOCOL_VERSION,
          info: clientInfo,
        },
      });
      await expect(reader.read()).resolves.toMatchObject({
        done: false,
        value: {
          id: 3,
          result: { protocolVersion: PROTOCOL_VERSION },
        },
      });
      await expect(connection.initialized).resolves.toMatchObject({
        request: { info: clientInfo },
      });

      await writer.write({
        jsonrpc: "2.0",
        id: 4,
        method: methods.agent.session.new,
        params: { cwd: "/workspace", mcpServers: [] },
      });
      await expect(reader.read()).resolves.toMatchObject({
        done: false,
        value: { id: 4, result: { sessionId: "session-1" } },
      });
      expect(initializeCalls).toBe(1);
      expect(newSessionCalls).toBe(1);
      expect(notifications).toBe(0);
    } finally {
      writer.releaseLock();
      reader.releaseLock();
      connection.close();
      await connection.closed;
    }
  });

  it("requires an initialize handler before opening a connection", async () => {
    const agentApp = agent();
    const [firstStream] = memoryStreamPair();
    expect(() => agentApp.connect(firstStream)).toThrow(
      "requires an initialize request handler",
    );

    agentApp.onRequest(methods.agent.initialize, () => ({
      protocolVersion: PROTOCOL_VERSION,
      info: agentInfo,
    }));
    const [secondStream] = memoryStreamPair();
    const connection = agentApp.connect(secondStream);
    connection.close();
    await connection.closed;
    await expect(connection.initialized).rejects.toThrow(
      "ACP connection closed",
    );
  });

  it("ignores a cancellation notification before initialize", async () => {
    let initializeCalls = 0;
    const agentApp = agent().onRequest(methods.agent.initialize, () => {
      initializeCalls += 1;
      return {
        protocolVersion: PROTOCOL_VERSION,
        info: agentInfo,
      };
    });
    const [agentStream, peerStream] = memoryStreamPair();
    const connection = agentApp.connect(agentStream);
    const writer = peerStream.writable.getWriter();
    const reader = peerStream.readable.getReader();

    try {
      await writer.write({
        jsonrpc: "2.0",
        method: methods.protocol.cancelRequest,
        params: { requestId: 999 },
      });
      const initializeWrite = writer.write({
        jsonrpc: "2.0",
        id: 1,
        method: methods.agent.initialize,
        params: {
          protocolVersion: PROTOCOL_VERSION,
          info: clientInfo,
        },
      });
      await expect(reader.read()).resolves.toMatchObject({
        done: false,
        value: { id: 1, result: { protocolVersion: PROTOCOL_VERSION } },
      });
      await initializeWrite;
      expect(initializeCalls).toBe(1);
    } finally {
      writer.releaseLock();
      reader.releaseLock();
      connection.close();
      await connection.closed;
    }
  });

  it("rejects raw peer requests during an in-flight initialize", async () => {
    const initializeGate = Promise.withResolvers<void>();
    const initializeStarted = Promise.withResolvers<void>();
    let initializeCalls = 0;
    let newSessionCalls = 0;
    const agentApp = agent()
      .onRequest(methods.agent.initialize, async () => {
        initializeCalls += 1;
        initializeStarted.resolve();
        await initializeGate.promise;
        return {
          protocolVersion: PROTOCOL_VERSION,
          info: agentInfo,
        };
      })
      .onRequest(methods.agent.session.new, () => {
        newSessionCalls += 1;
        return { sessionId: "session-1" };
      });
    const [agentStream, peerStream] = memoryStreamPair();
    const connection = agentApp.connect(agentStream);
    const writer = peerStream.writable.getWriter();
    const reader = peerStream.readable.getReader();

    try {
      const initializeWrite = writer.write({
        jsonrpc: "2.0",
        id: 1,
        method: methods.agent.initialize,
        params: {
          protocolVersion: PROTOCOL_VERSION,
          info: clientInfo,
        },
      });
      await initializeStarted.promise;

      for (const params of [
        { protocolVersion: "invalid" },
        { protocolVersion: PROTOCOL_VERSION, info: clientInfo },
      ]) {
        const duplicateWrite = writer.write({
          jsonrpc: "2.0",
          id: 3,
          method: methods.agent.initialize,
          params,
        });
        await expect(reader.read()).resolves.toMatchObject({
          done: false,
          value: {
            id: 3,
            error: { code: -32600 },
          },
        });
        await duplicateWrite;
      }

      await writer.write({
        jsonrpc: "2.0",
        method: methods.protocol.cancelRequest,
        params: { requestId: 999 },
      });
      const rejectedWrite = writer.write({
        jsonrpc: "2.0",
        id: 2,
        method: methods.agent.session.new,
        params: { cwd: "/workspace", mcpServers: [] },
      });
      await expect(reader.read()).resolves.toMatchObject({
        done: false,
        value: {
          id: 2,
          error: { code: -32600 },
        },
      });
      await rejectedWrite;
      expect(newSessionCalls).toBe(0);

      const initializeResponse = reader.read();
      initializeGate.resolve();
      await expect(initializeResponse).resolves.toMatchObject({
        done: false,
        value: {
          id: 1,
          result: { protocolVersion: PROTOCOL_VERSION },
        },
      });
      await initializeWrite;
      expect(initializeCalls).toBe(1);

      const sessionWrite = writer.write({
        jsonrpc: "2.0",
        id: 5,
        method: methods.agent.session.new,
        params: { cwd: "/workspace", mcpServers: [] },
      });
      await expect(reader.read()).resolves.toMatchObject({
        done: false,
        value: {
          id: 5,
          result: { sessionId: "session-1" },
        },
      });
      await sessionWrite;
      expect(newSessionCalls).toBe(1);

      const malformedCancelWrite = writer.write({
        jsonrpc: "2.0",
        id: 4,
        method: methods.protocol.cancelRequest,
        params: { requestId: 999 },
      });
      await expect(reader.read()).resolves.toMatchObject({
        done: false,
        value: { id: 4, error: { code: -32601 } },
      });
      await malformedCancelWrite;
    } finally {
      initializeGate.resolve();
      writer.releaseLock();
      reader.releaseLock();
      connection.close();
      await connection.closed;
    }
  });

  it("accepts repeated raw initialize requests until another request arrives", async () => {
    const received: InitializeRequest[] = [];
    let failNextInitialize = false;
    const agentApp = agent()
      .onRequest(methods.agent.initialize, ({ params }) => {
        received.push(params);
        if (failNextInitialize) {
          failNextInitialize = false;
          throw new Error("initialize failed");
        }
        return {
          protocolVersion: PROTOCOL_VERSION,
          info: { ...agentInfo, title: `call ${received.length}` },
        };
      })
      .onRequest(methods.agent.session.new, () => ({ sessionId: "session-1" }));
    const [agentStream, peerStream] = memoryStreamPair();
    const connection = agentApp.connect(agentStream);
    const writer = peerStream.writable.getWriter();
    const reader = peerStream.readable.getReader();
    const call = async (id: number, method: string, params: unknown) => {
      await writer.write({ jsonrpc: "2.0", id, method, params });
      const response = await reader.read();
      return response.value;
    };

    try {
      await expect(
        call(1, methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION + 1,
          info: clientInfo,
          capabilities: { auth: { terminal: {} } },
        }),
      ).resolves.toMatchObject({
        id: 1,
        result: { protocolVersion: PROTOCOL_VERSION },
      });
      await expect(connection.initialized).resolves.toMatchObject({
        request: { capabilities: { auth: { terminal: {} } } },
      });

      const repeated = {
        protocolVersion: PROTOCOL_VERSION,
        info: { name: "repeat-client", version: "2.0.0" },
        capabilities: { elicitation: { form: {} } },
      };
      await expect(
        call(2, methods.agent.initialize, repeated),
      ).resolves.toMatchObject({
        id: 2,
        result: { info: { title: "call 2" } },
      });
      expect(received).toHaveLength(2);
      expect(received[1]).toEqual(repeated);
      await expect(connection.initialized).resolves.toMatchObject({
        request: repeated,
        response: {
          protocolVersion: PROTOCOL_VERSION,
          info: { ...agentInfo, title: "call 2" },
        },
      });

      // A repeat may request a lower version. It is negotiated like a first
      // `initialize`, and this Agent serves v2 only.
      await expect(
        call(3, methods.agent.initialize, {
          protocolVersion: 1,
          clientCapabilities: {},
        }),
      ).resolves.toMatchObject({
        id: 3,
        error: { code: -32022, data: { requested: 1, supported: [2] } },
      });
      // Failed repeats keep the previous initialization in effect.
      await expect(
        call(4, methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
        }),
      ).resolves.toMatchObject({ id: 4, error: { code: -32602 } });
      failNextInitialize = true;
      await expect(
        call(5, methods.agent.initialize, repeated),
      ).resolves.toMatchObject({ id: 5, error: { code: -32603 } });
      expect(received).toHaveLength(3);
      await expect(connection.initialized).resolves.toMatchObject({
        request: repeated,
        response: { info: { title: "call 2" } },
      });

      await expect(
        call(6, methods.agent.session.new, {
          cwd: "/workspace",
          mcpServers: [],
        }),
      ).resolves.toMatchObject({ id: 6, result: { sessionId: "session-1" } });
      await expect(
        call(7, methods.agent.initialize, repeated),
      ).resolves.toMatchObject({ id: 7, error: { code: -32600 } });
      expect(received).toHaveLength(3);
    } finally {
      writer.releaseLock();
      reader.releaseLock();
      connection.close();
      await connection.closed;
    }
  });

  it("lets clients repeat initialize before sending other requests", async () => {
    const received: InitializeRequest[] = [];
    const agentApp = agent()
      .onRequest(methods.agent.initialize, ({ params }) => {
        received.push(params);
        return { protocolVersion: PROTOCOL_VERSION, info: agentInfo };
      })
      .onRequest(methods.agent.session.new, () => ({ sessionId: "session-1" }));
    const agentConnection = Promise.withResolvers<sdk.AgentConnection>();
    agentApp.onConnect((connection) => agentConnection.resolve(connection));

    await client().connectWith(agentApp, async (agentContext) => {
      await agentContext.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        info: clientInfo,
      });
      const repeated = {
        protocolVersion: PROTOCOL_VERSION,
        info: clientInfo,
        capabilities: { auth: { terminal: {} } },
      } satisfies InitializeRequest;
      const repeat = agentContext.request(methods.agent.initialize, repeated);
      expect(() =>
        agentContext.request(methods.agent.initialize, repeated),
      ).toThrow("Invalid request");
      // Requests issued during the repeat wait for it to complete.
      const session = agentContext.request(methods.agent.session.new, {
        cwd: "/workspace",
        mcpServers: [],
      });
      await expect(repeat).resolves.toMatchObject({
        protocolVersion: PROTOCOL_VERSION,
      });
      await expect(session).resolves.toEqual({ sessionId: "session-1" });
      expect(received).toHaveLength(2);
      await expect(agentContext.initialized).resolves.toMatchObject({
        request: repeated,
      });
      await expect(
        (await agentConnection.promise).initialized,
      ).resolves.toMatchObject({ request: repeated });
      expect(() =>
        agentContext.request(methods.agent.initialize, repeated),
      ).toThrow("Invalid request");
    });
  });

  it("ignores unparsable initialize params only for newer protocol versions", async () => {
    const received: InitializeRequest[] = [];
    const agentApp = agent().onRequest(
      methods.agent.initialize,
      ({ params }) => {
        received.push(params);
        return { protocolVersion: PROTOCOL_VERSION, info: agentInfo };
      },
    );
    const malformed = {
      info: { name: 42 },
      capabilities: {
        auth: { terminal: "yes" },
        elicitation: { form: {}, url: 7 },
        futureCapability: { enabled: true },
      },
      _meta: "not an object",
    };

    for (const id of [1, 2]) {
      const [agentStream, peerStream] = memoryStreamPair();
      const connection = agentApp.connect(agentStream);
      const writer = peerStream.writable.getWriter();
      const reader = peerStream.readable.getReader();
      try {
        await writer.write({
          jsonrpc: "2.0",
          id,
          method: methods.agent.initialize,
          params: {
            protocolVersion: id === 1 ? PROTOCOL_VERSION + 1 : PROTOCOL_VERSION,
            ...malformed,
          },
        });
        const response = await reader.read();
        if (id === 1) {
          expect(response.value).toMatchObject({
            id,
            result: { protocolVersion: PROTOCOL_VERSION },
          });
        } else {
          expect(response.value).toMatchObject({
            id,
            error: { code: -32602 },
          });
        }
      } finally {
        writer.releaseLock();
        reader.releaseLock();
        connection.close();
        await connection.closed;
      }
    }

    expect(received).toEqual([
      {
        protocolVersion: PROTOCOL_VERSION,
        info: { name: "unknown", version: "unknown" },
        capabilities: { auth: {}, elicitation: { form: {} } },
      },
    ]);
  });

  it("accepts only strings and safe integers as request IDs", async () => {
    const received: sdk.RequestId[] = [];
    const agentApp = agent().onRequest(
      methods.agent.initialize,
      ({ requestId }) => {
        received.push(requestId);
        return { protocolVersion: PROTOCOL_VERSION, info: agentInfo };
      },
    );
    const [agentStream, peerStream] = memoryStreamPair();
    const connection = agentApp.connect(agentStream);
    const writer = peerStream.writable.getWriter();
    const reader = peerStream.readable.getReader();
    const initialize = {
      jsonrpc: "2.0",
      method: methods.agent.initialize,
      params: { protocolVersion: PROTOCOL_VERSION, info: clientInfo },
    } as const;

    try {
      for (const id of [null, 1.5, Number.MIN_SAFE_INTEGER - 1]) {
        await writer.write({ ...initialize, id });
        await expect(reader.read()).resolves.toMatchObject({
          done: false,
          value: { id: null, error: { code: -32600 } },
        });
      }
      const validIds = [Number.MAX_SAFE_INTEGER, "9007199254740993"];
      for (const id of validIds) {
        await writer.write({ ...initialize, id });
        await expect(reader.read()).resolves.toMatchObject({
          done: false,
          value: { id, result: { protocolVersion: PROTOCOL_VERSION } },
        });
      }
      for (const id of [null, Number.MAX_SAFE_INTEGER + 1]) {
        await writer.write({ ...initialize, id, method: "_vendor/x" });
        await expect(reader.read()).resolves.toMatchObject({
          done: false,
          value: { id: null, error: { code: -32600 } },
        });
      }
      expect(received).toEqual(validIds);

      const requestId = Number.MAX_SAFE_INTEGER + 1;
      await expect(
        connection.client.notify(methods.protocol.cancelRequest, { requestId }),
      ).rejects.toMatchObject({ code: -32602 });
      await expect(
        connection.client.request(methods.client.elicitation.create, {
          requestId,
          mode: "form",
          message: "Approve?",
          requestedSchema: { type: "object", properties: {} },
        }),
      ).rejects.toMatchObject({ code: -32602 });
    } finally {
      writer.releaseLock();
      reader.releaseLock();
      connection.close();
      await connection.closed;
    }

    const [clientStream, agentPeerStream] = memoryStreamPair();
    const clientConnection = client().connect(clientStream);
    const agentWriter = agentPeerStream.writable.getWriter();
    const agentReader = agentPeerStream.readable.getReader();
    try {
      await agentWriter.write({
        jsonrpc: "2.0",
        id: null,
        method: "_vendor/x",
        params: {},
      });
      await expect(agentReader.read()).resolves.toMatchObject({
        done: false,
        value: { id: null, error: { code: -32600 } },
      });
    } finally {
      agentWriter.releaseLock();
      agentReader.releaseLock();
      clientConnection.close();
      await clientConnection.closed;
    }
  });

  it("delivers an in-process agent's last notifications after it closes", async () => {
    const received: string[] = [];
    const agentApp = testAgent().onConnect(async (connection) => {
      await connection.initialized;
      await connection.client.notify("_vendor/last_words", { text: "goodbye" });
      connection.close();
    });
    // Handlers ahead of the receiving one defer its dispatch past the close.
    let clientApp = client();
    for (let index = 0; index < 20; index++) {
      clientApp = clientApp.onNotification(
        `_vendor/other_${index}`,
        (params) => params,
        () => {},
      );
    }
    clientApp = clientApp.onNotification(
      "_vendor/last_words",
      (params) => params as { text: string },
      ({ params }) => {
        received.push(params.text);
      },
    );

    await expect(
      clientApp.connectWith(agentApp, async (agentContext) => {
        await agentContext.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          info: clientInfo,
        });
        return new Promise<never>(() => {});
      }),
    ).rejects.toThrow("ACP connection closed");
    await vi.waitFor(() => expect(received).toEqual(["goodbye"]));
  });

  it("rejects queued peer calls when an in-flight initialize connection closes", async () => {
    const initializeGate = Promise.withResolvers<void>();
    const initializeStarted = Promise.withResolvers<void>();
    const agentApp = agent().onRequest(methods.agent.initialize, async () => {
      initializeStarted.resolve();
      await initializeGate.promise;
      return {
        protocolVersion: PROTOCOL_VERSION,
        info: agentInfo,
      };
    });
    const [agentStream, peerStream] = memoryStreamPair();
    const connection = agentApp.connect(agentStream);
    const writer = peerStream.writable.getWriter();

    try {
      const initializeWrite = writer.write({
        jsonrpc: "2.0",
        id: 1,
        method: methods.agent.initialize,
        params: {
          protocolVersion: PROTOCOL_VERSION,
          info: clientInfo,
        },
      });
      await initializeStarted.promise;
      await initializeWrite;

      const queuedCall = connection.client.request("_vendor/queued", {});
      connection.close();
      await expect(queuedCall).rejects.toThrow("ACP connection closed");
    } finally {
      initializeGate.resolve();
      writer.releaseLock();
      connection.close();
      await connection.closed;
    }
  });

  it("reports idle independently of pending prompt insertion", async () => {
    let updateClient: AgentContext | undefined;
    const promptReceived = Promise.withResolvers<void>();
    const promptResponse = Promise.withResolvers<PromptResponse>();

    const agentApp = agent()
      .onRequest(
        methods.agent.initialize,
        ({ params, client: agentClient }) => {
          updateClient = agentClient;
          return {
            protocolVersion: params.protocolVersion,
            info: agentInfo,
            capabilities: { session: {} },
          };
        },
      )
      .onRequest(methods.agent.session.new, () => ({ sessionId: "session-1" }))
      .onRequest(methods.agent.session.prompt, ({ client: agentClient }) => {
        updateClient = agentClient;
        promptReceived.resolve();
        return promptResponse.promise;
      });

    await client().connectWith(agentApp, async (agentClient) => {
      await expect(
        agentClient.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          info: clientInfo,
          capabilities: {},
        }),
      ).resolves.toMatchObject({ protocolVersion: PROTOCOL_VERSION });

      const session = await agentClient.buildSession("/workspace").start();
      try {
        await updateClient!.notify(methods.client.session.update, {
          sessionId: session.sessionId,
          update: { sessionUpdate: "state_update", state: "idle" },
        });
        await expect(session.nextUpdate()).resolves.toMatchObject({
          kind: "stop",
          update: { sessionUpdate: "state_update", state: "idle" },
        });
        let inserted = false;
        const prompt = session.prompt("Hello").then((response) => {
          inserted = true;
          return response;
        });
        await promptReceived.promise;
        expect(updateClient).toBeDefined();

        const updates: SessionUpdate[] = [
          {
            sessionUpdate: "agent_message_chunk",
            messageId: "message-1",
            content: { type: "text", text: "Hello" },
          },
          { sessionUpdate: "state_update", state: "running" },
          { sessionUpdate: "state_update", state: "idle" },
        ];
        for (const update of updates) {
          await updateClient!.notify(methods.client.session.update, {
            sessionId: session.sessionId,
            update,
          });
        }

        await expect(session.nextUpdate()).resolves.toMatchObject({
          kind: "session_update",
          update: { sessionUpdate: "agent_message_chunk" },
        });
        await expect(session.nextUpdate()).resolves.toMatchObject({
          kind: "session_update",
          update: { sessionUpdate: "state_update", state: "running" },
        });
        await expect(session.nextUpdate()).resolves.toMatchObject({
          kind: "stop",
          update: { sessionUpdate: "state_update", state: "idle" },
          stopReason: undefined,
        });
        expect(inserted).toBe(false);
        promptResponse.resolve({ messageId: "user-message-1" });
        await expect(prompt).resolves.toEqual({
          messageId: "user-message-1",
        });
      } finally {
        promptResponse.resolve({ messageId: "user-message-1" });
        session.dispose();
      }
    });
  });

  it("keeps ActiveSession.configOptions in sync with config updates", async () => {
    let updateClient: AgentContext | undefined;
    const modelOption = (currentValue: string) => ({
      configId: "model",
      name: "Model",
      type: "select" as const,
      currentValue,
      options: [
        { value: "fast", name: "Fast" },
        { value: "smart", name: "Smart" },
      ],
    });
    const setRequests: unknown[] = [];

    const agentApp = agent()
      .onRequest(methods.agent.initialize, ({ client: agentClient }) => {
        updateClient = agentClient;
        return {
          protocolVersion: PROTOCOL_VERSION,
          info: agentInfo,
          capabilities: { session: {} },
        };
      })
      .onRequest(methods.agent.session.new, () => ({
        sessionId: "session-1",
        configOptions: [modelOption("fast")],
      }))
      .onRequest(methods.agent.session.setConfigOption, ({ params }) => {
        setRequests.push(params);
        return { configOptions: [modelOption(String(params.value))] };
      });

    await client().connectWith(agentApp, async (agentClient) => {
      await agentClient.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        info: clientInfo,
      });
      const session = await agentClient.buildSession("/workspace").start();
      try {
        expect(session.configOptions).toEqual([modelOption("fast")]);

        await updateClient!.notify(methods.client.session.update, {
          sessionId: session.sessionId,
          update: {
            sessionUpdate: "config_option_update",
            configOptions: [modelOption("smart")],
          },
        });
        await expect(session.nextUpdate()).resolves.toMatchObject({
          kind: "session_update",
          update: { sessionUpdate: "config_option_update" },
        });
        expect(session.configOptions).toEqual([modelOption("smart")]);
        expect(session.newSessionResponse.configOptions).toEqual([
          modelOption("fast"),
        ]);

        await expect(
          session.setConfigOption({
            configId: "model",
            type: "id",
            value: "fast",
          }),
        ).resolves.toEqual({ configOptions: [modelOption("fast")] });
        expect(setRequests).toEqual([
          {
            sessionId: "session-1",
            configId: "model",
            type: "id",
            value: "fast",
          },
        ]);
        expect(session.configOptions).toEqual([modelOption("fast")]);
      } finally {
        session.dispose();
      }
    });
  });

  it("keeps session reads independent of overlapping prompt responses", async () => {
    let updateClient: AgentContext | undefined;
    const firstPrompt = Promise.withResolvers<PromptResponse>();
    const secondPrompt = Promise.withResolvers<PromptResponse>();
    const bothPromptsReceived = Promise.withResolvers<void>();
    let promptCount = 0;

    const agentApp = agent()
      .onRequest(methods.agent.initialize, ({ client: agentClient }) => {
        updateClient = agentClient;
        return {
          protocolVersion: PROTOCOL_VERSION,
          info: agentInfo,
          capabilities: { session: {} },
        };
      })
      .onRequest(methods.agent.session.new, () => ({ sessionId: "session-1" }))
      .onRequest(methods.agent.session.prompt, () => {
        promptCount += 1;
        if (promptCount === 2) {
          bothPromptsReceived.resolve();
        }
        return promptCount === 1 ? firstPrompt.promise : secondPrompt.promise;
      });

    await client().connectWith(agentApp, async (agentClient) => {
      await agentClient.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        info: clientInfo,
      });
      const session = await agentClient.buildSession("/workspace").start();
      try {
        const first = session.prompt("First");
        const text = session.readTextUntilIdle();
        const second = session.prompt("Second");
        await bothPromptsReceived.promise;

        firstPrompt.reject(new Error("first prompt rejected"));
        await expect(first).rejects.toThrow("Internal error");

        await updateClient!.notify(methods.client.session.update, {
          sessionId: session.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "message-1",
            content: { type: "text", text: "session output" },
          },
        });
        await updateClient!.notify(methods.client.session.update, {
          sessionId: session.sessionId,
          update: {
            sessionUpdate: "state_update",
            state: "idle",
            stopReason: "end_turn",
          },
        });
        await expect(text).resolves.toBe("session output");
        secondPrompt.resolve({ messageId: "user-message-2" });
        await expect(second).resolves.toEqual({
          messageId: "user-message-2",
        });

        await updateClient!.notify(methods.client.session.update, {
          sessionId: session.sessionId,
          update: {
            sessionUpdate: "state_update",
            state: "idle",
            stopReason: "end_turn",
          },
        });
        await expect(session.nextUpdate()).resolves.toMatchObject({
          kind: "stop",
          stopReason: "end_turn",
        });
      } finally {
        firstPrompt.resolve({ messageId: "user-message-1" });
        secondPrompt.resolve({ messageId: "user-message-2" });
        session.dispose();
      }
    });
  });

  it("reads full agent messages and applies replacement semantics", async () => {
    let updateClient: AgentContext | undefined;
    const agentApp = agent()
      .onRequest(methods.agent.initialize, ({ client: agentClient }) => {
        updateClient = agentClient;
        return {
          protocolVersion: PROTOCOL_VERSION,
          info: agentInfo,
          capabilities: { session: {} },
        };
      })
      .onRequest(methods.agent.session.new, () => ({ sessionId: "session-1" }))
      .onRequest(methods.agent.session.prompt, () => ({
        messageId: "user-message-1",
      }));

    await client().connectWith(agentApp, async (agentClient) => {
      await agentClient.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        info: clientInfo,
      });
      const session = await agentClient.buildSession("/workspace").start();
      try {
        await session.prompt("Hello");
        const text = session.readTextUntilIdle();
        const updates: SessionUpdate[] = [
          {
            sessionUpdate: "agent_message",
            messageId: "message-1",
            content: [{ type: "text", text: "old" }],
          },
          {
            sessionUpdate: "agent_message_chunk",
            messageId: "message-1",
            content: { type: "text", text: " chunk" },
          },
          {
            sessionUpdate: "agent_message",
            messageId: "message-1",
            content: [{ type: "text", text: "replacement" }],
          },
          {
            sessionUpdate: "agent_message",
            messageId: "message-2",
            content: [{ type: "text", text: " second" }],
          },
          {
            sessionUpdate: "agent_message_chunk",
            messageId: "message-2",
            content: { type: "text", text: "!" },
          },
          {
            sessionUpdate: "state_update",
            state: "idle",
            stopReason: "end_turn",
          },
        ];
        for (const update of updates) {
          await updateClient!.notify(methods.client.session.update, {
            sessionId: session.sessionId,
            update,
          });
        }

        await expect(text).resolves.toBe("replacement second!");
      } finally {
        session.dispose();
      }
    });
  });

  it("preserves queued session output across prompt submissions", async () => {
    let updateClient: AgentContext | undefined;
    let promptCount = 0;
    const agentApp = agent()
      .onRequest(methods.agent.initialize, ({ client: agentClient }) => {
        updateClient = agentClient;
        return {
          protocolVersion: PROTOCOL_VERSION,
          info: agentInfo,
          capabilities: { session: {} },
        };
      })
      .onRequest(methods.agent.session.new, () => ({ sessionId: "session-1" }))
      .onRequest(methods.agent.session.prompt, () => ({
        messageId: `user-message-${++promptCount}`,
      }));

    await client().connectWith(agentApp, async (agentClient) => {
      await agentClient.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        info: clientInfo,
      });
      const session = await agentClient.buildSession("/workspace").start();
      try {
        await session.prompt("First");
        for (const update of [
          {
            sessionUpdate: "agent_message",
            messageId: "message-1",
            content: [{ type: "text", text: "first" }],
          },
          {
            sessionUpdate: "state_update",
            state: "idle",
            stopReason: "end_turn",
          },
          {
            sessionUpdate: "agent_message",
            messageId: "background-message",
            content: [{ type: "text", text: "background" }],
          },
        ] satisfies SessionUpdate[]) {
          await updateClient!.notify(methods.client.session.update, {
            sessionId: session.sessionId,
            update,
          });
        }

        await session.prompt("Second");
        await expect(session.readTextUntilIdle()).resolves.toBe("first");
        const text = session.readTextUntilIdle();
        for (const update of [
          {
            sessionUpdate: "agent_message",
            messageId: "message-2",
            content: [{ type: "text", text: "second" }],
          },
          {
            sessionUpdate: "state_update",
            state: "idle",
            stopReason: "end_turn",
          },
        ] satisfies SessionUpdate[]) {
          await updateClient!.notify(methods.client.session.update, {
            sessionId: session.sessionId,
            update,
          });
        }

        await expect(text).resolves.toBe("backgroundsecond");
      } finally {
        session.dispose();
      }
    });
  });

  it("fixes initialization to the v2 protocol boundary", async () => {
    let receivedVersion: number | undefined;
    const agentApp = agent().onRequest(
      methods.agent.initialize,
      ({ params }) => {
        receivedVersion = params.protocolVersion;
        return {
          protocolVersion: PROTOCOL_VERSION,
          info: agentInfo,
        };
      },
    );

    await expect(
      client().connectWith(agentApp, async (agentClient) => {
        const response: InitializeResponse = await agentClient.request(
          methods.agent.initialize,
          { protocolVersion: 1, info: clientInfo },
        );
        return response;
      }),
    ).resolves.toMatchObject({ protocolVersion: PROTOCOL_VERSION });
    expect(receivedVersion).toBe(PROTOCOL_VERSION);

    const wrongVersionAgent = agent().onRequest(
      methods.agent.initialize,
      () => ({ protocolVersion: 1, info: agentInfo }),
    );
    await expect(
      client().connectWith(wrongVersionAgent, (agentClient) =>
        agentClient.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          info: clientInfo,
        }),
      ),
    ).rejects.toMatchObject({ code: -32600 });
  });

  it("validates every built-in direct response before returning it", async () => {
    const [clientStream, peerStream] = memoryStreamPair();
    const response = client().connectWith(
      clientStream,
      async (agentContext) => {
        await agentContext.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          info: clientInfo,
        });
        return agentContext.request(methods.agent.session.new, {
          cwd: "/workspace",
          mcpServers: [],
        });
      },
    );

    await respondToNextRequest(peerStream, {
      protocolVersion: PROTOCOL_VERSION,
      info: agentInfo,
    });
    await respondToNextRequest(peerStream, { sessionId: 42 });
    await expect(response).rejects.toThrow();
  });

  it("rejects peer null for empty responses but preserves local void handlers", async () => {
    const [clientStream, peerStream] = memoryStreamPair();
    const invalidResponse = client().connectWith(
      clientStream,
      async (agentContext) => {
        await agentContext.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          info: clientInfo,
        });
        return agentContext.request(methods.agent.session.delete, {
          sessionId: "session-1",
        });
      },
    );

    await respondToNextRequest(peerStream, {
      protocolVersion: PROTOCOL_VERSION,
      info: agentInfo,
    });
    await respondToNextRequest(peerStream, null);
    await expect(invalidResponse).rejects.toThrow();

    await expect(
      client().connectWith(
        agent()
          .onRequest(methods.agent.initialize, () => ({
            protocolVersion: PROTOCOL_VERSION,
            info: agentInfo,
          }))
          .onRequest(methods.agent.session.delete, () => {}),
        async (agentContext) => {
          await agentContext.request(methods.agent.initialize, {
            protocolVersion: PROTOCOL_VERSION,
            info: clientInfo,
          });
          return agentContext.request(methods.agent.session.delete, {
            sessionId: "session-1",
          });
        },
      ),
    ).resolves.toEqual({});
  });

  it("supports unrecognized protocol methods and underscore extensions", async () => {
    const parseValue = (params: unknown): { value: string } =>
      params as { value: string };
    const returnValue = ({ params }: { params: { value: string } }) => params;

    let agentNotificationValue: string | undefined;
    let clientNotificationValue: string | undefined;
    let initializedNotificationValue: string | undefined;
    const notificationSent = Promise.withResolvers<void>();
    const clientApp = client()
      .onRequest("authentication/logout", parseValue, returnValue)
      .onNotification("authentication/status", parseValue, ({ params }) => {
        clientNotificationValue = params.value;
      })
      .onNotification("_vendor/acme/event", parseValue, ({ params }) => {
        initializedNotificationValue = params.value;
      });
    const agentApp = agent()
      .onRequest("session/load", parseValue, async ({ params, client }) => {
        const response = await client.request<
          { value: string },
          { value: string },
          "authentication/logout"
        >("authentication/logout", params);
        await client.notify("authentication/status", params);
        return response;
      })
      .onRequest("_vendor/acme/echo", parseValue, returnValue)
      .onNotification("session/set_model", parseValue, ({ params }) => {
        agentNotificationValue = params.value;
      })
      .onConnect(async (connection) => {
        await connection.initialized;
        try {
          await connection.client.notify("_vendor/acme/event", {
            value: "initialized notification",
          });
          notificationSent.resolve();
        } catch (error) {
          notificationSent.reject(error);
          throw error;
        }
      })
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: PROTOCOL_VERSION,
        info: agentInfo,
      }));

    await clientApp.connectWith(agentApp, async (agentContext) => {
      const wrongDirection: string = methods.client.mcp.message;
      expect(() =>
        agentContext.request(wrongDirection, {
          serverId: "server-1",
          requestId: "request-1",
          method: "tools/list",
        }),
      ).toThrow("not valid in this direction");

      await agentContext.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        info: clientInfo,
      });
      await notificationSent.promise;
      expect(initializedNotificationValue).toBe("initialized notification");
      await expect(
        agentContext.request<
          { value: string },
          { value: string },
          "session/load"
        >("session/load", { value: "legacy response" }),
      ).resolves.toEqual({ value: "legacy response" });
      expect(clientNotificationValue).toBe("legacy response");

      await agentContext.notify("session/set_model", {
        value: "direct notification",
      });
      expect(agentNotificationValue).toBe("direct notification");

      await expect(
        agentContext.request<{ value: string }, { value: string }>(
          "_vendor/acme/echo",
          { value: "response" },
        ),
      ).resolves.toEqual({ value: "response" });
    });

    const dynamicBuiltIn: string = methods.agent.session.new;
    expect(() =>
      agent().onRequest(dynamicBuiltIn, parseValue, returnValue),
    ).toThrow("Cannot replace the built-in");
  });
});

describe("ActiveSession config option ordering", () => {
  const modelOption = (currentValue: string) => ({
    configId: "model",
    name: "Model",
    type: "select" as const,
    currentValue,
    options: [
      { value: "fast", name: "Fast" },
      { value: "smart", name: "Smart" },
    ],
  });

  it.each(["update", "response"] as const)(
    "applies set_config_option responses and updates in the order received (%s last)",
    async (last) => {
      const [clientStream, peerStream] = memoryStreamPair();
      const connection = client().connect(clientStream);
      const writer = peerStream.writable.getWriter();
      const reader = peerStream.readable.getReader();
      const answer = async (result: unknown) => {
        const { value } = await reader.read();
        await writer.write({
          jsonrpc: "2.0",
          id: (value as { id: number }).id,
          result,
        });
      };

      try {
        const initialized = connection.agent.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          info: clientInfo,
        });
        await answer({ protocolVersion: PROTOCOL_VERSION, info: agentInfo });
        await initialized;
        const started = connection.agent.buildSession("/workspace").start();
        await answer({ sessionId: "session-1", configOptions: [] });
        const session = await started;

        const set = session.setConfigOption({
          configId: "model",
          type: "id",
          value: "smart",
        });
        const { value: request } = await reader.read();
        const update = {
          jsonrpc: "2.0" as const,
          method: methods.client.session.update,
          params: {
            sessionId: "session-1",
            update: {
              sessionUpdate: "config_option_update",
              configOptions: [modelOption("from-update")],
            },
          },
        };
        const response = {
          jsonrpc: "2.0" as const,
          id: (request as { id: number }).id,
          result: { configOptions: [modelOption("from-response")] },
        };
        const writes =
          last === "update" ? [response, update] : [update, response];
        await Promise.all(writes.map((message) => writer.write(message)));
        await set;
        await session.nextUpdate();

        expect(session.configOptions).toEqual([
          modelOption(last === "update" ? "from-update" : "from-response"),
        ]);
        session.dispose();
      } finally {
        writer.releaseLock();
        reader.releaseLock();
        connection.close();
        await connection.closed;
      }
    },
  );
});

describe("idempotent session/close and session/delete", () => {
  it("treats -32002 from session/close and session/delete as success", async () => {
    const agentApp = agent()
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: PROTOCOL_VERSION,
        info: agentInfo,
      }))
      .onRequest(methods.agent.session.close, ({ params }) => {
        throw RequestError.sessionNotFound(params.sessionId);
      })
      .onRequest(methods.agent.session.delete, ({ params }) => {
        throw RequestError.sessionNotFound(params.sessionId);
      })
      .onRequest(methods.agent.session.prompt, ({ params }) => {
        throw RequestError.sessionNotFound(params.sessionId);
      });

    await client().connectWith(agentApp, async (agentClient) => {
      await agentClient.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        info: clientInfo,
      });
      await expect(
        agentClient.request(methods.agent.session.close, {
          sessionId: "gone",
        }),
      ).resolves.toEqual({});
      await expect(
        agentClient.request(methods.agent.session.delete, {
          sessionId: "gone",
        }),
      ).resolves.toEqual({});
      await expect(
        agentClient.request(methods.agent.session.prompt, {
          sessionId: "gone",
          prompt: [{ type: "text", text: "hello" }],
        }),
      ).rejects.toMatchObject({ code: -32002, data: { sessionId: "gone" } });
    });
  });
});

describe("schema v2.0.0-alpha.11 parsing", () => {
  for (const [lane, zod] of [
    ["stable", stableZod],
    ["unstable", unstableZod],
  ] as const) {
    it(`requires a non-empty prompt (${lane})`, () => {
      expect(
        zod.zPromptRequest.safeParse({ sessionId: "s", prompt: [] }).success,
      ).toBe(false);
      expect(
        zod.zPromptRequest.safeParse({
          sessionId: "s",
          prompt: [{ type: "text", text: "hi" }],
        }).success,
      ).toBe(true);
    });

    it(`requires at least one select option (${lane})`, () => {
      expect(
        zod.zSessionConfigSelect.safeParse({ currentValue: "a", options: [] })
          .success,
      ).toBe(false);
      expect(
        zod.zSessionConfigSelect.safeParse({
          currentValue: "a",
          options: [{ value: "a", name: "A" }],
        }).success,
      ).toBe(true);
    });

    it(`keeps usage cost patch semantics (${lane})`, () => {
      const usage = { used: 1, size: 2 };
      expect(zod.zUsageUpdate.parse(usage)).not.toHaveProperty("cost");
      expect(zod.zUsageUpdate.parse({ ...usage, cost: null }).cost).toBeNull();
      expect(
        zod.zUsageUpdate.parse({
          ...usage,
          cost: { amount: 3, currency: "credits" },
        }).cost,
      ).toEqual({ amount: 3, currency: "credits" });
    });

    it(`accepts any JSON as accepted elicitation content (${lane})`, () => {
      const content = {
        name: "Ada",
        nested: { any: ["json"] },
        flag: null,
      };
      expect(zod.zElicitationAcceptAction.parse({ content }).content).toEqual(
        content,
      );
    });

    it(`requires type and properties on elicitation schemas (${lane})`, () => {
      expect(zod.zElicitationSchema.safeParse({}).success).toBe(false);
      expect(zod.zElicitationSchema.safeParse({ type: "object" }).success).toBe(
        false,
      );
      expect(
        zod.zElicitationSchema.safeParse({ type: "object", properties: {} })
          .success,
      ).toBe(true);
    });

    it(`parses typed error data and null error ids (${lane})`, () => {
      expect(
        zod.zAgentResponse.parse({
          id: null,
          error: { code: -32600, message: "Invalid request" },
        }),
      ).toMatchObject({ id: null });
      expect(
        zod.zError.parse({
          code: -32002,
          message: "Resource not found",
          data: { sessionId: "s" },
        }).data,
      ).toEqual({ sessionId: "s" });
      expect(
        zod.zError.parse({
          code: -32022,
          message: "Unsupported protocol version",
          data: { requested: 9, supported: [1, 2] },
        }).data,
      ).toEqual({ requested: 9, supported: [1, 2] });
    });

    it(`parses null additionalDirectories as empty and any lastModified (${lane})`, () => {
      expect(
        zod.zSessionInfo.parse({
          sessionId: "s",
          cwd: "/w",
          additionalDirectories: null,
        }).additionalDirectories,
      ).toEqual([]);
      expect(
        zod.zAnnotations.parse({ lastModified: "2026-10-30" }).lastModified,
      ).toBe("2026-10-30");
    });
  }

  it("parses subagent cwd and additionalDirectories patches", () => {
    expect(
      unstableZod.zSubagentUpdate.parse({
        sessionId: "child",
        cwd: "/w/child",
        additionalDirectories: null,
      }),
    ).toMatchObject({ cwd: "/w/child", additionalDirectories: null });
    expect(
      unstableZod.zSubagentUpdate.parse({ sessionId: "child" }),
    ).not.toHaveProperty("cwd");
  });
});

describe("ActiveSession.prompt", () => {
  it("rejects an empty prompt without sending it", async () => {
    let prompts = 0;
    const agentApp = agent()
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: PROTOCOL_VERSION,
        info: agentInfo,
      }))
      .onRequest(methods.agent.session.new, () => ({ sessionId: "session-1" }))
      .onRequest(methods.agent.session.prompt, () => {
        prompts += 1;
        return { messageId: "message-1" };
      });

    await client().connectWith(agentApp, async (agentClient) => {
      await agentClient.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        info: clientInfo,
      });
      const session = await agentClient.buildSession("/workspace").start();
      try {
        await expect(session.prompt([])).rejects.toBeInstanceOf(TypeError);
        await expect(session.prompt("hello")).resolves.toEqual({
          messageId: "message-1",
        });
        expect(prompts).toBe(1);
      } finally {
        session.dispose();
      }
    });
  });
});

describe("repeated initialize", () => {
  it("accepts any number of repeats; the latest successful one is authoritative", async () => {
    const agentApp = agent()
      .onRequest(methods.agent.initialize, ({ params }) => {
        if (params.info.name === "bad") {
          throw RequestError.invalidParams(undefined, "bad client");
        }
        return { protocolVersion: PROTOCOL_VERSION, info: agentInfo };
      })
      .onRequest(methods.agent.session.new, () => ({ sessionId: "session-1" }));
    const named = (name: string) => ({
      protocolVersion: PROTOCOL_VERSION,
      info: { name, version: "1.0.0" },
    });

    await client().connectWith(agentApp, async (agentContext) => {
      for (const name of ["first", "second", "third"]) {
        await agentContext.request(methods.agent.initialize, named(name));
      }
      await expect(
        agentContext.request(methods.agent.initialize, named("bad")),
      ).rejects.toMatchObject({ code: -32602 });
      await expect(agentContext.initialized).resolves.toMatchObject({
        request: { info: { name: "third" } },
      });
      await agentContext.request(methods.agent.initialize, named("fourth"));
      await expect(agentContext.initialized).resolves.toMatchObject({
        request: { info: { name: "fourth" } },
      });
      await agentContext.request(methods.agent.session.new, {
        cwd: "/workspace",
        mcpServers: [],
      });
      expect(() =>
        agentContext.request(methods.agent.initialize, named("late")),
      ).toThrow("Invalid request");
    });
  });
});

describe("unstable session archive, status and title, and auth status", () => {
  it("round-trips the unstable session methods and the auth status notification", async () => {
    let agentClient: AgentContext | undefined;
    const received: Array<{ method: string; params: unknown }> = [];
    const statusUpdates: unknown[] = [];
    const record = ({ method, params }: { method: string; params: unknown }) =>
      received.push({ method, params });

    const agentApp = agent()
      .onRequest(methods.agent.initialize, ({ client: peer }) => {
        agentClient = peer;
        return {
          protocolVersion: PROTOCOL_VERSION,
          info: agentInfo,
          capabilities: {
            auth: { status: {} },
            session: { list: {}, archive: {}, status: {}, title: {} },
          },
        };
      })
      .onRequest(methods.agent.session.archive, (context) => {
        record(context);
      })
      .onRequest(methods.agent.session.unarchive, (context) => {
        record(context);
        return {};
      })
      .onRequest(methods.agent.session.status, (context) => {
        record(context);
        return {
          status: "open",
          state: {
            state: "idle",
            background: [{ type: "terminal", terminalId: "term-1" }],
          },
        };
      })
      .onRequest(methods.agent.session.setTitle, (context) => {
        record(context);
        return { title: context.params.title.trim() };
      })
      .onRequest(methods.agent.session.list, (context) => {
        record(context);
        return {
          sessions: [{ sessionId: "s1", cwd: "/work", archived: true }],
        };
      })
      .onRequest(methods.agent.auth.status, (context) => {
        record(context);
        return { state: "not_required" };
      });
    const clientApp = client().onNotification(
      methods.client.auth.statusUpdate,
      ({ params }) => {
        statusUpdates.push(params);
      },
    );

    await clientApp.connectWith(agentApp, async (agentContext) => {
      const initialized = await agentContext.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        info: clientInfo,
      });
      expect(initialized.capabilities).toMatchObject({
        auth: { status: {} },
        session: { archive: {}, status: {}, title: {} },
      });

      await expect(
        agentContext.request(methods.agent.session.archive, {
          sessionId: "s1",
        }),
      ).resolves.toEqual({});
      await expect(
        agentContext.request(methods.agent.session.unarchive, {
          sessionId: "s1",
        }),
      ).resolves.toEqual({});
      await expect(
        agentContext.request(methods.agent.session.status, {
          sessionId: "s1",
        }),
      ).resolves.toEqual({
        status: "open",
        state: {
          state: "idle",
          background: [{ type: "terminal", terminalId: "term-1" }],
        },
      });
      await expect(
        agentContext.request(methods.agent.session.setTitle, {
          sessionId: "s1",
          title: " Fix the build ",
        }),
      ).resolves.toEqual({ title: "Fix the build" });
      await expect(
        agentContext.request(methods.agent.session.list, {
          archived: "include",
        }),
      ).resolves.toEqual({
        sessions: [{ sessionId: "s1", cwd: "/work", archived: true }],
      });
      await expect(
        agentContext.request(methods.agent.auth.status, {}),
      ).resolves.toEqual({ state: "not_required" });

      await agentClient!.notify(methods.client.auth.statusUpdate, {
        state: "authenticated",
        accounts: [{ label: "Personal", email: "me@example.com" }],
      });
      await until(() => statusUpdates.length === 1);
    });

    expect(statusUpdates).toEqual([
      {
        state: "authenticated",
        accounts: [{ label: "Personal", email: "me@example.com" }],
      },
    ]);
    expect(received).toEqual([
      { method: "session/archive", params: { sessionId: "s1" } },
      { method: "session/unarchive", params: { sessionId: "s1" } },
      { method: "session/status", params: { sessionId: "s1" } },
      {
        method: "session/set_title",
        params: { sessionId: "s1", title: " Fix the build " },
      },
      { method: "session/list", params: { archived: "include" } },
      { method: "auth/status", params: {} },
    ]);
  });

  it("does not read a malformed session/status state as idle", () => {
    expect(
      unstableZod.zSessionStatusResponse.parse({
        status: "open",
        state: "idle",
      }),
    ).toEqual({ status: "open" });
    expect(
      unstableZod.zSessionStatusResponse.parse({
        status: "open",
        state: { state: 42 },
      }),
    ).toEqual({ status: "open" });
    expect(
      unstableZod.zSessionStatusResponse.parse({ status: "evicted" }),
    ).toEqual({ status: "evicted" });
    expect(
      unstableZod.zAuthStatusResponse.parse({
        state: "authenticated",
        accounts: [{ label: "Work" }, { email: "missing-label" }],
      }),
    ).toEqual({ state: "authenticated", accounts: [{ label: "Work" }] });
  });

  it("answers -32601 when the agent does not handle them", async () => {
    await client().connectWith(testAgent(), async (agentContext) => {
      await agentContext.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        info: clientInfo,
      });
      for (const [method, params] of [
        [methods.agent.session.archive, { sessionId: "s1" }],
        [methods.agent.session.unarchive, { sessionId: "s1" }],
        [methods.agent.session.status, { sessionId: "s1" }],
        [methods.agent.session.options, { cwd: "/work" }],
        [methods.agent.session.setTitle, { sessionId: "s1", title: "t" }],
        [methods.agent.auth.status, {}],
      ] as const) {
        await expect(
          agentContext.request(method, params as never),
        ).rejects.toMatchObject({ code: -32601, data: { method } });
      }
    });
  });

  it("previews options and sends initial values through the stable v2 entrypoint", async () => {
    const { initialize, session } = stableSdk.methods.agent;
    const fastOption = {
      type: "boolean" as const,
      configId: "fast",
      name: "Fast",
      currentValue: false,
    };
    const preview = {
      configOptions: [fastOption],
      availableCommands: [
        { type: "command" as const, name: "plan", description: "Plan" },
      ],
    };
    const optionsRequest = { cwd: "/work", sessionId: "s0" };
    const newSessionRequest = {
      cwd: "/work",
      configOptions: [
        { configId: "model", type: "id", value: "model-2" },
        { configId: "fast", type: "boolean", value: true },
      ],
    } satisfies stableSdk.NewSessionRequest;
    const agentApp = stableSdk
      .agent()
      .onRequest(initialize, () => ({
        protocolVersion: PROTOCOL_VERSION,
        info: agentInfo,
        capabilities: { session: { options: {} } },
      }))
      .onRequest(session.options, ({ params }) => {
        expect(params).toEqual(optionsRequest);
        return preview;
      })
      .onRequest(session.new, ({ params }) => {
        expect(params).toEqual(newSessionRequest);
        return {
          sessionId: "s1",
          configOptions: [{ ...fastOption, currentValue: true }],
        };
      });

    await stableSdk.client().connectWith(agentApp, async (agent) => {
      const init = await agent.request(initialize, {
        protocolVersion: PROTOCOL_VERSION,
        info: clientInfo,
      });
      expect(init.capabilities?.session?.options).toEqual({});
      await expect(
        agent.request(session.options, optionsRequest),
      ).resolves.toEqual(preview);
      await agent.buildSession(newSessionRequest).withSession((active) => {
        expect(active.configOptions).toEqual([
          { ...fastOption, currentValue: true },
        ]);
        // The setup response replaces the preview, including its commands.
        expect(active.newSessionResponse.availableCommands).toBeUndefined();
      });
      await expect(
        agent.request(session.new, {
          cwd: "/work",
          configOptions: [{ configId: "fast", type: "boolean", value: "yes" }],
        } as never),
      ).rejects.toMatchObject({ code: -32602 });
    });
  });

  it("validates session/options, initial config options, session references and account descriptions", () => {
    expect(
      unstableZod.zSessionOptionsRequest.parse({
        cwd: "/work",
        additionalDirectories: null,
        sessionId: null,
      }),
    ).toEqual({ cwd: "/work", additionalDirectories: [], sessionId: null });
    expect(() => unstableZod.zSessionOptionsRequest.parse({})).toThrow();
    // Malformed lists mean nothing is advertised.
    expect(
      unstableZod.zSessionOptionsResponse.parse({
        configOptions: [{ malformed: true }],
        availableCommands: 4,
      }),
    ).toEqual({ configOptions: [], availableCommands: [] });
    expect(
      unstableZod.zSessionCapabilities.parse({ options: 3 }).options,
    ).toBeUndefined();

    for (const [zod, optionGuards] of [
      [stableZod, stableSdk.InitialSessionConfigOption],
      [unstableZod, sdk.InitialSessionConfigOption],
    ] as const) {
      // The decoder accepts null as an empty list but requires a type on each entry.
      const params = { sessionId: "s1", cwd: "/work" };
      expect(
        zod.zResumeSessionRequest.parse({
          ...params,
          configOptions: null,
        }),
      ).toMatchObject({ configOptions: [] });
      for (const entry of [
        { configId: "model", value: "model-2" },
        { type: "boolean", value: true },
        { configId: "fast", type: "boolean", value: "yes" },
      ]) {
        for (const validator of [
          zod.zNewSessionRequest,
          zod.zResumeSessionRequest,
        ]) {
          expect(() =>
            validator.parse({ ...params, configOptions: [entry] }),
          ).toThrow();
        }
      }
      const custom = {
        configId: "x",
        type: "_vendor",
        value: { a: 1 },
        extra: 1,
      } satisfies stableSdk.InitialSessionConfigOption;
      const parsed = zod.zNewSessionRequest.parse({
        cwd: "/work",
        configOptions: [custom],
      });
      expect(parsed.configOptions).toEqual([custom]);
      expect(optionGuards.isCustom(custom)).toBe(true);
      expect(
        optionGuards.isBoolean({
          configId: "fast",
          type: "boolean",
          value: true,
        }),
      ).toBe(true);
    }

    const reference = unstableZod.zToolCallContent.parse({
      type: "session",
      sessionId: "child-1",
    }) as sdk.ToolCallContent;
    expect(sdk.ToolCallContent.isSession(reference)).toBe(true);
    expect(sdk.ToolCallContent.isCustom(reference)).toBe(false);
    // A malformed known variant is not read as a custom variant.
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

  it("keeps the new unstable methods and proxy constants out of the stable entrypoint", () => {
    expect(stableSdk.methods.agent.session).not.toHaveProperty("archive");
    expect(stableSdk.methods.agent.session).not.toHaveProperty("status");
    expect(stableSdk.methods.agent).not.toHaveProperty("quota");
    expect(stableSdk.methods.client).not.toHaveProperty("quota");
    // Auth status is stable.
    expect(stableSdk.methods.agent.auth.status).toBe("auth/status");
    expect(stableSdk.methods.client.auth.statusUpdate).toBe(
      "auth/status_update",
    );
    expect(stableSdk).not.toHaveProperty("PROXY_METHODS");
    expect(sdk.PROXY_METHODS).toEqual({
      proxy_initialize: "proxy/initialize",
      proxy_successor: "proxy/successor",
    });
  });
});

describe("v2 background work", () => {
  it("parses paused statuses, capability patches and background lists (stable and unstable)", () => {
    for (const zod of [stableZod, unstableZod]) {
      const parse = (update: unknown) => zod.zSessionUpdate.parse(update);
      expect(
        parse({
          sessionUpdate: "tool_call_update",
          toolCallId: "c",
          status: "paused",
          capabilities: { cancel: {} },
        }),
      ).toMatchObject({ status: "paused", capabilities: { cancel: {} } });
      // A malformed `cancel` falls back to no controls.
      expect(
        parse({
          sessionUpdate: "terminal_update",
          terminalId: "t",
          capabilities: { cancel: "yes" },
        }),
      ).toEqual({
        sessionUpdate: "terminal_update",
        terminalId: "t",
        capabilities: {},
      });
      expect(
        parse({
          sessionUpdate: "tool_call_update",
          toolCallId: "c",
          capabilities: null,
        }),
      ).toMatchObject({ capabilities: null });
      // Unknown items stay in the list and still count as running work.
      expect(
        parse({
          sessionUpdate: "state_update",
          state: "idle",
          background: [
            { type: "terminal", terminalId: "t" },
            { type: "tool_call", toolCallId: "c" },
            { type: "future_work", id: 1 },
          ],
        }),
      ).toMatchObject({
        background: [
          { type: "terminal", terminalId: "t" },
          { type: "tool_call", toolCallId: "c" },
          { type: "future_work", id: 1 },
        ],
      });
      // A malformed list, including a malformed known item, is not reported.
      for (const background of ["all", [{ type: "terminal" }]]) {
        expect(
          parse({
            sessionUpdate: "state_update",
            state: "running",
            background,
          }),
        ).toEqual({ sessionUpdate: "state_update", state: "running" });
      }
    }
  });

  it("narrows background work items with the BackgroundWork guards", () => {
    const terminal: sdk.BackgroundWork = { type: "terminal", terminalId: "t" };
    const toolCall: sdk.BackgroundWork = { type: "tool_call", toolCallId: "c" };
    const custom: sdk.BackgroundWork = { type: "_acme/job", jobId: 3 };
    expect(sdk.BackgroundWork.isTerminal(terminal)).toBe(true);
    expect(sdk.BackgroundWork.isToolCall(toolCall)).toBe(true);
    expect(sdk.BackgroundWork.isCustom(custom)).toBe(true);
    expect(sdk.BackgroundWork.isCustom(terminal)).toBe(false);
    expect(stableSdk.BackgroundWork.isTerminal(terminal)).toBe(true);
  });

  it("answers tool_call/cancel and terminal/cancel with -32601 when the agent has no handler", async () => {
    await client().connectWith(testAgent(), async (agentContext) => {
      await agentContext.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        info: clientInfo,
      });
      await expect(
        agentContext.request(methods.agent.toolCall.cancel, {
          sessionId: "s",
          toolCallId: "c",
        }),
      ).rejects.toMatchObject({ code: -32601 });
      await expect(
        agentContext.request(methods.agent.terminal.cancel, {
          sessionId: "s",
          terminalId: "t",
        }),
      ).rejects.toMatchObject({ code: -32601 });
    });
  });

  it("rejects the cancel requests with -32600 before initialize", async () => {
    const [clientStream, peerStream] = memoryStreamPair();
    const connection = testAgent().connect(peerStream);
    const writer = clientStream.writable.getWriter();
    const reader = clientStream.readable.getReader();
    await writer.write({
      jsonrpc: "2.0",
      id: 1,
      method: "tool_call/cancel",
      params: { sessionId: "s", toolCallId: "c" },
    });
    const { value } = await reader.read();
    expect(value).toMatchObject({ id: 1, error: { code: -32600 } });
    connection.close();
  });

  it("routes the cancel requests to typed handlers and request fallbacks", async () => {
    const received: unknown[] = [];
    const typedAgent = testAgent()
      .onRequest(methods.agent.toolCall.cancel, ({ params }) => {
        received.push(params);
      })
      .onRequest(methods.agent.terminal.cancel, ({ params }) => {
        received.push(params);
        return {};
      });
    await client().connectWith(typedAgent, async (agentContext) => {
      await agentContext.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        info: clientInfo,
      });
      await expect(
        agentContext.request(methods.agent.toolCall.cancel, {
          sessionId: "s",
          toolCallId: "c",
        }),
      ).resolves.toEqual({});
      await expect(
        agentContext.request(methods.agent.terminal.cancel, {
          sessionId: "s",
          terminalId: "t",
        }),
      ).resolves.toEqual({});
    });
    expect(received).toEqual([
      { sessionId: "s", toolCallId: "c" },
      { sessionId: "s", terminalId: "t" },
    ]);

    const fallbackAgent = testAgent().onRequest("*", ({ method }) => {
      received.push(method);
      return {};
    });
    await client().connectWith(fallbackAgent, async (agentContext) => {
      await agentContext.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        info: clientInfo,
      });
      await agentContext.request(methods.agent.toolCall.cancel, {
        sessionId: "s",
        toolCallId: "c",
      });
    });
    expect(received.at(-1)).toBe("tool_call/cancel");
  });

  it("tracks background work and cancel capabilities on ActiveSession", async () => {
    let peer: AgentContext | undefined;
    const cancelRequests: unknown[] = [];
    const agentApp = testAgent()
      .onRequest(methods.agent.session.new, ({ client: agentClient }) => {
        peer = agentClient;
        return { sessionId: "s" };
      })
      .onRequest(methods.agent.toolCall.cancel, ({ params }) => {
        cancelRequests.push(params);
      })
      .onRequest(methods.agent.terminal.cancel, ({ params }) => {
        cancelRequests.push(params);
      });

    await client().connectWith(agentApp, async (agentContext) => {
      await agentContext.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        info: clientInfo,
      });
      const session = await agentContext.buildSession("/workspace").start();
      const send = async (update: SessionUpdate) => {
        await peer!.notify(methods.client.session.update, {
          sessionId: "s",
          update,
        });
        await session.nextUpdate();
      };
      const permission = (
        subject: sdk.RequestPermissionRequest["subject"],
      ): sdk.RequestPermissionRequest => ({
        sessionId: "s",
        title: "Allow?",
        subject,
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      });
      const forListedToolCall = permission({
        type: "tool_call",
        toolCall: { toolCallId: "watch" },
      });
      const forListedTerminal = permission({
        type: "command",
        command: "npm run dev",
        cwd: "/workspace",
        terminalId: "dev",
      });
      const forForeground = permission({
        type: "tool_call",
        toolCall: { toolCallId: "edit" },
      });
      const withoutSubject = permission(undefined);

      try {
        expect(session.background).toBeUndefined();
        expect(session.isForBackgroundWork(forListedToolCall)).toBe(false);
        expect(session.canCancelToolCall("watch")).toBe(false);
        await expect(session.cancelToolCall("watch")).rejects.toThrow(
          TypeError,
        );

        await send({
          sessionUpdate: "tool_call_update",
          toolCallId: "watch",
          status: "paused",
          capabilities: { cancel: {} },
        });
        await send({
          sessionUpdate: "terminal_update",
          terminalId: "dev",
          command: "npm run dev",
          capabilities: { cancel: {} },
        });
        await send({ sessionUpdate: "subagent_update", sessionId: "child" });
        await send({
          sessionUpdate: "state_update",
          state: "idle",
          stopReason: "end_turn",
          background: [
            { type: "tool_call", toolCallId: "watch" },
            { type: "terminal", terminalId: "dev" },
            { type: "subagent", sessionId: "child" },
          ],
        });
        expect(session.background).toEqual([
          { type: "tool_call", toolCallId: "watch" },
          { type: "terminal", terminalId: "dev" },
          { type: "subagent", sessionId: "child" },
        ]);
        expect(session.isForBackgroundWork(forListedToolCall)).toBe(true);
        expect(session.isForBackgroundWork(forListedTerminal)).toBe(true);
        expect(session.isForBackgroundWork(forForeground)).toBe(false);
        expect(session.isForBackgroundWork(withoutSubject)).toBe(false);
        // A request of a listed child is for listed work, whatever its
        // subject. IDs are scoped to their session, so a request of another
        // session with a listed ID of this one is not.
        expect(
          session.isForBackgroundWork({ ...forForeground, sessionId: "child" }),
        ).toBe(true);
        expect(
          session.isForBackgroundWork({
            ...forListedToolCall,
            sessionId: "grandchild",
          }),
        ).toBe(false);

        // Omitting `capabilities` leaves them unchanged.
        await send({
          sessionUpdate: "tool_call_update",
          toolCallId: "watch",
          status: "in_progress",
        });
        expect(session.canCancelToolCall("watch")).toBe(true);
        await expect(session.cancelToolCall("watch")).resolves.toEqual({});
        await expect(session.cancelTerminal("dev")).resolves.toEqual({});
        expect(cancelRequests).toEqual([
          { sessionId: "s", toolCallId: "watch" },
          { sessionId: "s", terminalId: "dev" },
        ]);

        // `null` clears them, and an object replaces them whole.
        await send({
          sessionUpdate: "tool_call_update",
          toolCallId: "watch",
          status: "cancelled",
          capabilities: null,
        });
        await send({
          sessionUpdate: "terminal_update",
          terminalId: "dev",
          capabilities: {},
        });
        expect(session.canCancelToolCall("watch")).toBe(false);
        expect(session.canCancelTerminal("dev")).toBe(false);
        await expect(session.cancelTerminal("dev")).rejects.toThrow(TypeError);
        expect(cancelRequests).toHaveLength(2);

        await send({
          sessionUpdate: "state_update",
          state: "idle",
          background: [],
        });
        expect(session.background).toEqual([]);
        expect(session.isForBackgroundWork(forListedToolCall)).toBe(false);

        // A snapshot without a list, or with a state this SDK does not know,
        // means background work is not reported.
        await send({
          sessionUpdate: "state_update",
          state: "running",
          background: [{ type: "terminal", terminalId: "dev" }],
        });
        await send({ sessionUpdate: "state_update", state: "running" });
        expect(session.background).toBeUndefined();
        await send({
          sessionUpdate: "state_update",
          state: "running",
          background: [{ type: "terminal", terminalId: "dev" }],
        });
        await send({
          sessionUpdate: "state_update",
          state: "future_state" as never,
          background: [{ type: "terminal", terminalId: "dev" }],
        } as SessionUpdate);
        expect(session.background).toBeUndefined();
      } finally {
        session.dispose();
      }
    });
  });
});

describe("v2 permission requests on session/cancel and session/close", () => {
  for (const via of ["session/cancel", "session/close"] as const) {
    it(`lets the agent cancel a pending permission request on ${via}`, async () => {
      const events: string[] = [];
      const permissionReceived = Promise.withResolvers<void>();
      const agentStoppedWaiting = Promise.withResolvers<void>();
      const lateAnswer = Promise.withResolvers<sdk.RequestPermissionResponse>();
      let turn: AbortController | undefined;

      // Stops the turn: aborting the request's `cancellationSignal` sends
      // `$/cancel_request`, and the turn does not wait for the answer.
      const cancelTurn = async () => {
        turn?.abort();
        await agentStoppedWaiting.promise;
      };

      const agentApp = testAgent()
        .onRequest(methods.agent.session.new, () => ({ sessionId: "s" }))
        .onRequest(methods.agent.session.prompt, ({ client: agentClient }) => {
          const controller = new AbortController();
          turn = controller;
          const response = agentClient.request(
            methods.client.session.requestPermission,
            {
              sessionId: "s",
              title: "Allow?",
              subject: {
                type: "tool_call",
                toolCall: { toolCallId: "edit", title: "Edit file" },
              },
              options: [
                { optionId: "allow", name: "Allow", kind: "allow_once" },
              ],
            },
            { cancellationSignal: controller.signal },
          );
          response.then(lateAnswer.resolve, lateAnswer.reject);
          controller.signal.addEventListener(
            "abort",
            () => {
              events.push("agent stopped waiting");
              agentStoppedWaiting.resolve();
            },
            { once: true },
          );
          return { messageId: "m" };
        })
        .onNotification(methods.agent.session.cancel, cancelTurn)
        .onRequest(methods.agent.session.close, async () => {
          await cancelTurn();
        });

      const clientApp = client().onRequest(
        methods.client.session.requestPermission,
        async ({ signal }) => {
          permissionReceived.resolve();
          await new Promise<void>((resolve) => {
            signal.addEventListener("abort", () => resolve(), { once: true });
          });
          events.push("client received $/cancel_request");
          // Answer only after the agent has stopped waiting, to show the
          // cancelled work does not depend on the answer.
          await agentStoppedWaiting.promise;
          events.push("client answered cancelled");
          return { outcome: { outcome: "cancelled" } };
        },
      );

      await clientApp.connectWith(agentApp, async (agentContext) => {
        await agentContext.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          info: clientInfo,
        });
        await agentContext.request(methods.agent.session.new, {
          cwd: "/workspace",
          mcpServers: [],
        });
        await agentContext.request(methods.agent.session.prompt, {
          sessionId: "s",
          prompt: [{ type: "text", text: "edit it" }],
        });
        await permissionReceived.promise;

        if (via === "session/cancel") {
          await agentContext.notify(methods.agent.session.cancel, {
            sessionId: "s",
          });
        } else {
          await agentContext.request(methods.agent.session.close, {
            sessionId: "s",
          });
          events.push("session closed");
        }

        await expect(lateAnswer.promise).resolves.toEqual({
          outcome: { outcome: "cancelled" },
        });
        expect(events.indexOf("agent stopped waiting")).toBeLessThan(
          events.indexOf("client answered cancelled"),
        );
        expect(events).toContain("client received $/cancel_request");
        if (via === "session/close") {
          // The agent cancels the request before it responds to the close.
          expect(
            events.indexOf("client received $/cancel_request"),
          ).toBeLessThan(events.indexOf("session closed"));
        }
      });
    });
  }

  for (const via of ["session/cancel", "session/close"] as const) {
    it(`stops waiting for a pending permission request on ${via} with stopWaitingOnCancel`, async () => {
      const events: string[] = [];
      const permissionReceived = Promise.withResolvers<void>();
      const agentStoppedWaiting = Promise.withResolvers<unknown>();
      const clientAnswered = Promise.withResolvers<void>();
      const consoleError = vi
        .spyOn(console, "error")
        .mockImplementation(() => {});
      let turn: AbortController | undefined;

      const cancelTurn = async () => {
        turn?.abort();
        await agentStoppedWaiting.promise;
      };

      const agentApp = testAgent()
        .onRequest(methods.agent.session.new, () => ({ sessionId: "s" }))
        .onRequest(methods.agent.session.prompt, ({ client: agentClient }) => {
          const controller = new AbortController();
          turn = controller;
          agentClient
            .request(
              methods.client.session.requestPermission,
              {
                sessionId: "s",
                title: "Allow?",
                options: [
                  { optionId: "allow", name: "Allow", kind: "allow_once" },
                ],
              },
              {
                cancellationSignal: controller.signal,
                stopWaitingOnCancel: true,
              },
            )
            .then(
              () => {
                events.push("agent got an answer");
              },
              (error: unknown) => {
                events.push("agent stopped waiting");
                agentStoppedWaiting.resolve(error);
              },
            );
          return { messageId: "m" };
        })
        .onNotification(methods.agent.session.cancel, cancelTurn)
        .onRequest(methods.agent.session.close, async () => {
          await cancelTurn();
        });

      const clientApp = client().onRequest(
        methods.client.session.requestPermission,
        async ({ signal }) => {
          permissionReceived.resolve();
          await new Promise<void>((resolve) => {
            signal.addEventListener("abort", () => resolve(), { once: true });
          });
          events.push("client received $/cancel_request");
          await agentStoppedWaiting.promise;
          events.push("client answered cancelled");
          clientAnswered.resolve();
          return { outcome: { outcome: "cancelled" } };
        },
      );

      try {
        await clientApp.connectWith(agentApp, async (agentContext) => {
          await agentContext.request(methods.agent.initialize, {
            protocolVersion: PROTOCOL_VERSION,
            info: clientInfo,
          });
          await agentContext.request(methods.agent.session.new, {
            cwd: "/workspace",
            mcpServers: [],
          });
          await agentContext.request(methods.agent.session.prompt, {
            sessionId: "s",
            prompt: [{ type: "text", text: "edit it" }],
          });
          await permissionReceived.promise;

          if (via === "session/cancel") {
            await agentContext.notify(methods.agent.session.cancel, {
              sessionId: "s",
            });
          } else {
            await agentContext.request(methods.agent.session.close, {
              sessionId: "s",
            });
          }

          await expect(agentStoppedWaiting.promise).resolves.toMatchObject({
            code: -32800,
          });
          await clientAnswered.promise;
          // A round trip after the late answer shows it was consumed.
          await agentContext.request(methods.agent.session.new, {
            cwd: "/workspace",
            mcpServers: [],
          });
        });

        // The agent stopped waiting before the Client answered, and the
        // late answer never reached it.
        expect(events).toContain("client received $/cancel_request");
        expect(events.indexOf("agent stopped waiting")).toBeLessThan(
          events.indexOf("client answered cancelled"),
        );
        expect(events).not.toContain("agent got an answer");
        expect(consoleError).not.toHaveBeenCalled();
      } finally {
        consoleError.mockRestore();
      }
    });
  }
});

describe("schema v2.0.0-alpha.16: replay_complete and stable subagents", () => {
  it("ends a history replay with replay_complete on each replayed session", async () => {
    const { agent, client, methods, PROTOCOL_VERSION } = stableSdk;
    const history: stableSdk.SessionUpdate[] = [
      {
        sessionUpdate: "user_message",
        messageId: "u1",
        content: [{ type: "text", text: "Investigate the parser" }],
      },
      { sessionUpdate: "subagent_update", sessionId: "child", title: "Parser" },
    ];
    const childHistory: stableSdk.SessionUpdate[] = [
      {
        sessionUpdate: "session_message",
        messageId: "received-1",
        senderSessionId: "s1",
        recipientSessionId: "child",
        content: [{ type: "text", text: "Please investigate the parser" }],
      },
    ];
    const agentApp = agent()
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: PROTOCOL_VERSION,
        info: agentInfo,
      }))
      .onRequest(
        methods.agent.session.resume,
        async ({ params, client: peer }) => {
          const send = (sessionId: string, update: stableSdk.SessionUpdate) =>
            peer.notify(methods.client.session.update, { sessionId, update });
          if (params.replayFrom) {
            if (!stableSdk.ReplayFrom.isStart(params.replayFrom)) {
              // An unsupported cursor replays nothing.
              throw RequestError.invalidParams({
                type: params.replayFrom.type,
              });
            }
            if (params.sessionId === "s1") {
              for (const update of history) {
                await send("s1", update);
              }
              // An announced child gets its own marker on its own session.
              for (const update of childHistory) {
                await send("child", update);
              }
              await send("child", { sessionUpdate: "replay_complete" });
            }
            // Sent once, also when the history is empty.
            await send(params.sessionId, { sessionUpdate: "replay_complete" });
          }
          await send(params.sessionId, {
            sessionUpdate: "state_update",
            state: "idle",
          });
          return {};
        },
      );
    const received: Record<string, string[]> = {};
    const clientApp = client().onNotification(
      methods.client.session.update,
      ({ params }) => {
        (received[params.sessionId] ??= []).push(params.update.sessionUpdate);
      },
    );

    await clientApp.connectWith(agentApp, async (agentContext) => {
      await agentContext.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        info: clientInfo,
      });
      const replayFrom = { type: "start" as const };
      await agentContext.request(methods.agent.session.resume, {
        sessionId: "s1",
        cwd: "/work",
        replayFrom,
      });
      await agentContext.request(methods.agent.session.resume, {
        sessionId: "empty",
        cwd: "/work",
        replayFrom,
      });
      await agentContext.request(methods.agent.session.resume, {
        sessionId: "plain",
        cwd: "/work",
      });
      await expect(
        agentContext.request(methods.agent.session.resume, {
          sessionId: "rejected",
          cwd: "/work",
          replayFrom: { type: "_cursor", after: "u1" },
        }),
      ).rejects.toMatchObject({ code: -32602 });
      await until(() => received.plain?.length === 1);
    });

    // Every update before a session's `replay_complete` is replayed history.
    expect(received).toEqual({
      s1: [
        "user_message",
        "subagent_update",
        "replay_complete",
        "state_update",
      ],
      child: ["session_message", "replay_complete"],
      empty: ["replay_complete", "state_update"],
      plain: ["state_update"],
    });
  });

  describe.each([
    ["stable", stableZod],
    ["unstable", unstableZod],
  ] as const)("%s lane", (_lane, zod) => {
    const parse = (update: unknown) => zod.zSessionUpdate.parse(update);

    it("parses replay_complete", () => {
      expect(parse({ sessionUpdate: "replay_complete" })).toEqual({
        sessionUpdate: "replay_complete",
      });
      expect(
        parse({ sessionUpdate: "replay_complete", _meta: { cursor: "c1" } }),
      ).toEqual({ sessionUpdate: "replay_complete", _meta: { cursor: "c1" } });
      // It has no required fields. Malformed metadata means no metadata.
      expect(
        parse({ sessionUpdate: "replay_complete", _meta: "oops" }),
      ).toEqual({ sessionUpdate: "replay_complete" });
    });

    it("parses subagent updates and session-directed messages", () => {
      const announced = {
        sessionUpdate: "subagent_update",
        sessionId: "child",
        title: "Explore",
        capabilities: { cancel: {} },
        state: {
          state: "unknown",
          background: [{ type: "subagent", sessionId: "grandchild" }],
        },
      };
      expect(parse(announced)).toEqual(announced);
      const message = {
        sessionUpdate: "session_message",
        messageId: "sent-1",
        senderSessionId: "parent",
        recipientSessionId: "child",
        recipientMessageId: null,
        content: [{ type: "text", text: "Please investigate" }],
      };
      expect(parse(message)).toEqual(message);
      const chunk = {
        sessionUpdate: "session_message_chunk",
        messageId: "sent-1",
        content: { type: "text", text: " the parser" },
      };
      expect(parse(chunk)).toEqual(chunk);

      // A malformed known update is not preserved as an unknown update.
      for (const malformed of [
        { sessionUpdate: "subagent_update" },
        { sessionUpdate: "session_message" },
        { sessionUpdate: "session_message_chunk", messageId: "sent-1" },
      ]) {
        expect(() => parse(malformed)).toThrow();
      }
    });

    it("parses the unknown state, subagent background work and session references", () => {
      expect(
        parse({
          sessionUpdate: "state_update",
          state: "unknown",
          background: [
            { type: "terminal", terminalId: "t" },
            { type: "subagent", sessionId: "child" },
          ],
        }),
      ).toEqual({
        sessionUpdate: "state_update",
        state: "unknown",
        background: [
          { type: "terminal", terminalId: "t" },
          { type: "subagent", sessionId: "child" },
        ],
      });
      expect(() => zod.zBackgroundWork.parse({ type: "subagent" })).toThrow();

      expect(
        zod.zToolCallContent.parse({ type: "session", sessionId: "child" }),
      ).toEqual({ type: "session", sessionId: "child" });
      expect(() => zod.zToolCallContent.parse({ type: "session" })).toThrow();
    });
  });

  it("narrows the stable subagent variants from the stable entrypoint", () => {
    const announced: stableSdk.SessionUpdate = {
      sessionUpdate: "subagent_update",
      sessionId: "child",
      capabilities: { cancel: {} },
      state: { state: "unknown" },
    };
    expect(stableSdk.SessionUpdate.isSubagentUpdate(announced)).toBe(true);
    expect(stableSdk.SessionUpdate.isCustom(announced)).toBe(false);
    const message: stableSdk.SessionUpdate = {
      sessionUpdate: "session_message",
      messageId: "sent-1",
      recipientSessionId: "child",
    };
    expect(stableSdk.SessionUpdate.isSessionMessage(message)).toBe(true);
    const chunk: stableSdk.SessionUpdate = {
      sessionUpdate: "session_message_chunk",
      messageId: "sent-1",
      content: { type: "text", text: "hello" },
    };
    expect(stableSdk.SessionUpdate.isSessionMessageChunk(chunk)).toBe(true);
    const complete: stableSdk.SessionUpdate = {
      sessionUpdate: "replay_complete",
    };
    expect(stableSdk.SessionUpdate.isReplayComplete(complete)).toBe(true);
    expect(stableSdk.SessionUpdate.isCustom(complete)).toBe(false);

    const unknown: stableSdk.StateUpdate = { state: "unknown" };
    expect(stableSdk.StateUpdate.isUnknown(unknown)).toBe(true);
    expect(stableSdk.StateUpdate.isCustom(unknown)).toBe(false);
    const subagent: stableSdk.BackgroundWork = {
      type: "subagent",
      sessionId: "child",
    };
    expect(stableSdk.BackgroundWork.isSubagent(subagent)).toBe(true);
    expect(stableSdk.BackgroundWork.isCustom(subagent)).toBe(false);
    const reference: stableSdk.ToolCallContent = {
      type: "session",
      sessionId: "child",
    };
    expect(stableSdk.ToolCallContent.isSession(reference)).toBe(true);
    expect(stableSdk.ToolCallContent.isCustom(reference)).toBe(false);
  });

  it("keeps the background list of an unknown state on ActiveSession", async () => {
    const { agent, client, methods, PROTOCOL_VERSION } = stableSdk;
    let peer: stableSdk.AgentContext | undefined;
    const agentApp = agent()
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: PROTOCOL_VERSION,
        info: agentInfo,
      }))
      .onRequest(methods.agent.session.new, ({ client: agentClient }) => {
        peer = agentClient;
        return { sessionId: "s" };
      });

    await client().connectWith(agentApp, async (agentContext) => {
      await agentContext.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        info: clientInfo,
      });
      const session = await agentContext.buildSession("/workspace").start();
      try {
        await peer!.notify(methods.client.session.update, {
          sessionId: "s",
          update: {
            sessionUpdate: "state_update",
            state: "unknown",
            background: [{ type: "subagent", sessionId: "child" }],
          },
        });
        // `unknown` is not idle, so it is not a `stop` message.
        const message = await session.nextUpdate();
        expect(message.kind).toBe("session_update");
        expect(session.background).toEqual([
          { type: "subagent", sessionId: "child" },
        ]);
      } finally {
        session.dispose();
      }
    });
  });
});

describe("schema v2.0.0-alpha.16: unstable skills, prompt suggestions and plan paths", () => {
  // Markdown plans and their paths are stable since schema v2.0.0-beta.1.
  const skill = {
    type: "skill" as const,
    name: "pdf-processing",
    description: "Extract text and tables from PDF files",
    path: "/home/alice/.agents/skills/pdf-processing/SKILL.md",
  };
  const command = {
    type: "command" as const,
    name: "test",
    description: "Run project tests",
  };

  it("round-trips skill commands, skill prompts, prompt suggestions and fork config options", async () => {
    let clientCapabilities: sdk.ClientCapabilities | undefined;
    const prompts: Array<sdk.PromptRequest["prompt"]> = [];
    const forks: sdk.ForkSessionRequest[] = [];
    const suggestions: sdk.PromptSuggestion[] = [
      { prompt: [{ type: "text", text: "Summarize report.pdf" }] },
      {
        prompt: [
          { type: "text", text: "Add tests for " },
          {
            type: "resource_link",
            name: "parser.rs",
            uri: "file:///home/user/project/src/parser.rs",
          },
        ],
      },
    ];
    const agentApp = agent()
      .onRequest(methods.agent.initialize, ({ params }) => {
        clientCapabilities = params.capabilities;
        return {
          protocolVersion: PROTOCOL_VERSION,
          info: agentInfo,
          // `skill: {}` allows one skill block, as the first block.
          capabilities: {
            session: { prompt: { skill: {} }, fork: {}, options: {} },
          },
        };
      })
      .onRequest(methods.agent.session.new, () => ({
        sessionId: "s1",
        // Skill entries need the client's `session.commands.skill`.
        availableCommands: clientCapabilities?.session?.commands?.skill
          ? [skill, command]
          : [command],
      }))
      .onRequest(methods.agent.session.fork, ({ params }) => {
        forks.push(params);
        return { sessionId: "forked" };
      })
      .onRequest(
        methods.agent.session.prompt,
        async ({ params, client: peer }) => {
          const [first, ...rest] = params.prompt;
          if (
            rest.some((block) => sdk.ContentBlock.isSkill(block)) ||
            (sdk.ContentBlock.isSkill(first) && first.name !== skill.name)
          ) {
            throw RequestError.invalidParams({ type: "skill" });
          }
          prompts.push(params.prompt);
          if (clientCapabilities?.session?.promptSuggestions) {
            await peer.notify(methods.client.session.update, {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: "prompt_suggestions_update",
                suggestions,
              },
            });
          }
          return { messageId: "u1" };
        },
      );
    const updates: SessionUpdate[] = [];
    const clientApp = client().onNotification(
      methods.client.session.update,
      ({ params }) => {
        updates.push(params.update);
      },
    );

    await clientApp.connectWith(agentApp, async (agentContext) => {
      const initialized = await agentContext.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        info: clientInfo,
        capabilities: {
          session: { commands: { skill: {} }, promptSuggestions: {} },
        },
      });
      expect(initialized.capabilities?.session?.prompt?.skill).toEqual({});

      const session = await agentContext.request(methods.agent.session.new, {
        cwd: "/work",
      });
      expect(session.availableCommands).toEqual([skill, command]);
      const [advertised] = session.availableCommands ?? [];
      expect(sdk.AvailableCommand.isSkill(advertised)).toBe(true);
      expect(sdk.AvailableCommand.isCommand(advertised)).toBe(false);

      // A skill is invoked with a `skill` block, not with `/name`.
      const prompt: sdk.PromptRequest["prompt"] = [
        { type: "skill", name: skill.name },
        { type: "text", text: "Summarize report.pdf" },
      ];
      await agentContext.request(methods.agent.session.prompt, {
        sessionId: "s1",
        prompt,
      });
      expect(prompts).toEqual([prompt]);
      await expect(
        agentContext.request(methods.agent.session.prompt, {
          sessionId: "s1",
          prompt: [{ type: "skill", name: "unknown-skill" }],
        }),
      ).rejects.toMatchObject({ code: -32602 });
      // A skill block without a name never reaches the handler.
      await expect(
        agentContext.request(methods.agent.session.prompt, {
          sessionId: "s1",
          prompt: [{ type: "skill" }],
        } as never),
      ).rejects.toMatchObject({ code: -32602 });
      expect(prompts).toHaveLength(1);

      await until(() => updates.length === 1);
      const [update] = updates;
      expect(update).toEqual({
        sessionUpdate: "prompt_suggestions_update",
        suggestions,
      });
      if (sdk.SessionUpdate.isPromptSuggestionsUpdate(update)) {
        // An accepted suggestion is sent as the next prompt unchanged.
        await agentContext.request(methods.agent.session.prompt, {
          sessionId: "s1",
          prompt: update.suggestions[1].prompt,
        });
      }
      expect(prompts[1]).toEqual(suggestions[1].prompt);

      const configOptions = [
        { configId: "model", type: "id" as const, value: "model-2" },
        { configId: "fast", type: "boolean" as const, value: true },
      ];
      await agentContext.request(methods.agent.session.fork, {
        sessionId: "s1",
        cwd: "/work",
        configOptions,
      });
      expect(forks).toEqual([{ sessionId: "s1", cwd: "/work", configOptions }]);
      // A malformed entry fails the request instead of being dropped.
      await expect(
        agentContext.request(methods.agent.session.fork, {
          sessionId: "s1",
          cwd: "/work",
          configOptions: [{ configId: "fast", type: "boolean", value: "yes" }],
        } as never),
      ).rejects.toMatchObject({ code: -32602 });
    });
  });

  it("validates skill commands and skill content blocks", () => {
    expect(unstableZod.zAvailableCommand.parse(skill)).toEqual(skill);
    // A skill has no input specification. Invalid display fields are absent.
    expect(
      unstableZod.zAvailableCommand.parse({
        type: "skill",
        name: "pdf-processing",
        description: "Extract text",
        path: 7,
        _meta: "oops",
        input: { type: "text", hint: "file or instructions" },
      }),
    ).toEqual({
      type: "skill",
      name: "pdf-processing",
      description: "Extract text",
    });
    // A malformed skill is skipped and never preserved as an unknown type.
    for (const malformed of [
      { type: "skill", name: "pdf-processing" },
      { type: "skill", description: "Extract text" },
      { type: "skill", name: 1, description: "Extract text" },
    ]) {
      expect(unstableZod.zAvailableCommand.safeParse(malformed).success).toBe(
        false,
      );
    }
    expect(
      unstableZod.zAvailableCommandsUpdate.parse({
        availableCommands: [skill, { type: "skill", name: "broken" }, command],
      }).availableCommands,
    ).toEqual([skill, command]);
    const parsedSkill = unstableZod.zAvailableCommand.parse(
      skill,
    ) as sdk.AvailableCommand;
    expect(sdk.AvailableCommand.isSkill(parsedSkill)).toBe(true);
    expect(sdk.AvailableCommand.isCustom(parsedSkill)).toBe(false);

    const reference = unstableZod.zContentBlock.parse({
      type: "skill",
      name: "pdf-processing",
      _meta: "oops",
    }) as sdk.ContentBlock;
    expect(reference).toEqual({ type: "skill", name: "pdf-processing" });
    expect(sdk.ContentBlock.isSkill(reference)).toBe(true);
    expect(sdk.ContentBlock.isCustom(reference)).toBe(false);
    // The Agent acts on `name`, so it stays strict.
    for (const malformed of [
      { type: "skill" },
      { type: "skill", name: null },
      { type: "skill", name: 1 },
    ]) {
      expect(() => unstableZod.zContentBlock.parse(malformed)).toThrow();
      expect(sdk.ContentBlock.isSkill(malformed as never)).toBe(false);
      expect(
        unstableZod.zPromptRequest.safeParse({
          sessionId: "s1",
          prompt: [malformed],
        }).success,
      ).toBe(false);
    }
    // A replayed user message keeps the block.
    const replayed = {
      sessionUpdate: "user_message",
      messageId: "u1",
      content: [
        { type: "skill", name: "pdf-processing" },
        { type: "text", text: "Summarize report.pdf" },
      ],
    };
    expect(unstableZod.zSessionUpdate.parse(replayed)).toEqual(replayed);
  });

  it("validates the skill and prompt suggestion capabilities", () => {
    // `{}` allows one leading skill block. `inline` allows them anywhere.
    const prompt = (capabilities: unknown) =>
      unstableZod.zPromptCapabilities.parse(capabilities).skill;
    expect(prompt({ skill: {} })).toEqual({});
    expect(prompt({ skill: { inline: {} } })).toEqual({ inline: {} });
    for (const unsupported of [
      {},
      { skill: null },
      { skill: false },
      { skill: true },
    ]) {
      expect(prompt(unsupported) ?? undefined).toBeUndefined();
    }
    // A malformed `inline` does not withdraw the first level.
    expect(prompt({ skill: { inline: true } })).toEqual({});

    const session = (capabilities: unknown) =>
      unstableZod.zClientCapabilities.parse(capabilities).session;
    expect(session({ session: { commands: { skill: {} } } })).toEqual({
      commands: { skill: {} },
    });
    // `session` and `commands` only group capabilities. `{}` advertises nothing.
    for (const unsupported of [
      {},
      { session: null },
      { session: {} },
      { session: { commands: null } },
      { session: { commands: {} } },
      { session: { commands: true } },
      { session: { commands: { skill: null } } },
      { session: { commands: { skill: true } } },
      { session: { commands: { skill: "supported" } } },
    ]) {
      expect(session(unsupported)?.commands?.skill ?? undefined).toBe(
        undefined,
      );
    }

    expect(session({ session: { promptSuggestions: {} } })).toEqual({
      promptSuggestions: {},
    });
    expect(
      session({
        session: {
          promptSuggestions: { image: true, audio: {}, embeddedContext: {} },
        },
      }),
    ).toEqual({ promptSuggestions: { audio: {}, embeddedContext: {} } });
    // A malformed capability does not withdraw the others in the group.
    expect(
      session({
        session: { promptSuggestions: true, commands: { skill: {} } },
      }),
    ).toEqual({ commands: { skill: {} } });
  });

  it("validates prompt suggestions", () => {
    const parse = (update: unknown) => unstableZod.zSessionUpdate.parse(update);
    const text = (text: string) => ({ prompt: [{ type: "text", text }] });
    // Custom and future content blocks are valid v2 content, so they are kept.
    const future = {
      prompt: [
        { type: "_acme/widget", spec: 1 },
        { type: "hologram", data: "AAAA" },
      ],
    };

    // One bad block fails the whole suggestion. The rest of the list is kept.
    const update = parse({
      sessionUpdate: "prompt_suggestions_update",
      suggestions: [
        text("Keep the first"),
        { text: "A suggestion without a prompt" },
        { prompt: "Not a list" },
        { prompt: [{ type: "text", text: "Open " }, { type: "text" }] },
        { prompt: [{ type: "skill" }] },
        { prompt: [] },
        "not an object",
        future,
        { ...text("Keep the last"), _meta: false },
      ],
    }) as SessionUpdate;
    expect(update).toEqual({
      sessionUpdate: "prompt_suggestions_update",
      suggestions: [text("Keep the first"), future, text("Keep the last")],
    });
    expect(sdk.SessionUpdate.isPromptSuggestionsUpdate(update)).toBe(true);
    expect(sdk.SessionUpdate.isCustom(update)).toBe(false);

    // An empty list withdraws the suggestions.
    expect(
      parse({ sessionUpdate: "prompt_suggestions_update", suggestions: [] }),
    ).toEqual({ sessionUpdate: "prompt_suggestions_update", suggestions: [] });
    // The list is required and non-null, and a malformed update is never
    // preserved as an unknown update.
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
  });

  it("validates markdown plan paths, the speed category and fork config options", () => {
    const markdown = {
      type: "markdown",
      planId: "plan-1",
      content: "# Next steps",
    };
    const withPath = unstableZod.zPlanUpdateContent.parse({
      ...markdown,
      path: "/home/user/project/PLAN.md",
    }) as sdk.PlanUpdateContent;
    expect(withPath).toEqual({
      ...markdown,
      path: "/home/user/project/PLAN.md",
    });
    expect(sdk.PlanUpdateContent.isMarkdown(withPath)).toBe(true);
    // `null` and a malformed path both mean the plan has no file.
    expect(
      unstableZod.zPlanUpdateContent.parse({ ...markdown, path: 42 }),
    ).toEqual(markdown);
    expect(
      unstableZod.zPlanUpdateContent.parse({ ...markdown, path: null }),
    ).toEqual({ ...markdown, path: null });
    expect(() =>
      unstableZod.zPlanUpdateContent.parse({
        type: "markdown",
        planId: "plan-1",
      }),
    ).toThrow();
    // The `file` plan type is gone. It is now preserved like any type this
    // SDK does not know.
    expect(unstableZod).not.toHaveProperty("zPlanFile");
    expect(sdk.PlanUpdateContent).not.toHaveProperty("isFile");
    const file = unstableZod.zPlanUpdateContent.parse({
      type: "file",
      planId: "plan-1",
      uri: "file:///tmp/plan.md",
    }) as sdk.PlanUpdateContent;
    expect(sdk.PlanUpdateContent.isCustom(file)).toBe(true);

    expect(
      unstableZod.zSessionConfigOption.parse({
        type: "boolean",
        configId: "fast",
        name: "Fast mode",
        category: "speed",
        currentValue: true,
      }),
    ).toMatchObject({ category: "speed", currentValue: true });

    // `null` means an empty list. Entries stay strict and need `type`.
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
      { configId: "model", value: "model-2" },
      { type: "boolean", value: true },
      { configId: "fast", type: "boolean", value: "yes" },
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

  it("keeps the unstable additions out of the stable entrypoint", () => {
    // Types the stable schema does not know are preserved, not validated.
    const unknownCommand = stableZod.zAvailableCommand.parse(
      skill,
    ) as stableSdk.AvailableCommand;
    expect(unknownCommand).toEqual(skill);
    expect(stableSdk.AvailableCommand).not.toHaveProperty("isSkill");
    expect(stableSdk.AvailableCommand.isCustom(unknownCommand)).toBe(true);
    expect(stableSdk.ContentBlock).not.toHaveProperty("isSkill");
    expect(stableZod.zContentBlock.parse({ type: "skill" })).toEqual({
      type: "skill",
    });
    expect(stableSdk.SessionUpdate).not.toHaveProperty(
      "isPromptSuggestionsUpdate",
    );
    expect(
      stableZod.zSessionUpdate.parse({
        sessionUpdate: "prompt_suggestions_update",
        suggestions: "none",
      }),
    ).toEqual({
      sessionUpdate: "prompt_suggestions_update",
      suggestions: "none",
    });
    expect(
      stableZod.zClientCapabilities.parse({
        session: { commands: { skill: {} }, promptSuggestions: {} },
      }),
    ).not.toHaveProperty("session");
    expect(
      stableZod.zPromptCapabilities.parse({ skill: {} }),
    ).not.toHaveProperty("skill");
    expect(stableSdk.methods.agent.session).not.toHaveProperty("fork");
  });
});

describe("schema v2.0.0-alpha.17: idempotency keys, elicitation patterns and diffs", () => {
  const prompt = [{ type: "text" as const, text: "Run the migration" }];
  const key = "0b6f3c1e-8d2a-4c57-9a41-5e2f7d90c3ab";

  for (const [lane, zod] of [
    ["stable", stableZod],
    ["unstable", unstableZod],
  ] as const) {
    it(`validates idempotencyKey on session/prompt (${lane})`, () => {
      const request = (idempotencyKey?: unknown) =>
        zod.zPromptRequest.safeParse({
          sessionId: "s",
          prompt,
          ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
        });

      expect(request(key).data).toEqual({
        sessionId: "s",
        prompt,
        idempotencyKey: key,
      });
      // Omitted and `null` both mean no key.
      expect(request().data).not.toHaveProperty("idempotencyKey");
      expect(request(null).success).toBe(true);
      // A malformed key fails the request. It is never read as no key.
      for (const malformed of ["", "k".repeat(256), 7, true, { key }, [key]]) {
        expect(request(malformed).success).toBe(false);
      }
      // The limit counts characters, not UTF-16 code units or bytes.
      expect(request("k".repeat(255)).success).toBe(true);
      expect(request("😀".repeat(255)).success).toBe(true);
      expect(request("😀".repeat(256)).success).toBe(false);
    });

    it(`drops pattern from elicitation string properties (${lane})`, () => {
      const schema = zod.zElicitationSchema.parse({
        type: "object",
        properties: {
          name: {
            type: "string",
            minLength: 1,
            maxLength: 64,
            pattern: "^[a-zA-Z_][a-zA-Z0-9_]*$",
          },
        },
        required: ["name"],
      });
      expect(schema.properties.name).toEqual({
        type: "string",
        minLength: 1,
        maxLength: 64,
      });
    });

    it(`still parses a diff without changes (${lane})`, () => {
      // Agents must send at least one change. A received diff without one is
      // kept, as is one whose only change cannot be parsed.
      expect(zod.zDiff.parse({ changes: [] })).toEqual({ changes: [] });
      expect(zod.zDiff.parse({ changes: [{ type: "add" }] })).toEqual({
        changes: [],
      });
    });
  }

  it("rejects a malformed idempotencyKey with -32602 before the prompt handler runs", async () => {
    const received: Array<sdk.PromptRequest> = [];
    const agentApp = testAgent()
      .onRequest(methods.agent.session.new, () => ({ sessionId: "s" }))
      .onRequest(methods.agent.session.prompt, ({ params }) => {
        received.push(params);
        return { messageId: `m${received.length}` };
      });

    await client().connectWith(agentApp, async (agentContext) => {
      await agentContext.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        info: clientInfo,
      });
      for (const idempotencyKey of ["", "k".repeat(256), 7]) {
        await expect(
          agentContext.request(methods.agent.session.prompt, {
            sessionId: "s",
            prompt,
            idempotencyKey,
          } as never),
        ).rejects.toMatchObject({ code: -32602 });
      }
      expect(received).toEqual([]);

      await expect(
        agentContext.request(methods.agent.session.prompt, {
          sessionId: "s",
          prompt,
          idempotencyKey: key,
        }),
      ).resolves.toEqual({ messageId: "m1" });
      expect(received).toEqual([
        { sessionId: "s", prompt, idempotencyKey: key },
      ]);
    });
  });

  it("sends idempotencyKey from ActiveSession.prompt and keeps the request options", async () => {
    const received: Array<sdk.PromptRequest> = [];
    const held = Promise.withResolvers<PromptResponse>();
    const agentApp = testAgent()
      .onRequest(methods.agent.session.new, () => ({ sessionId: "s" }))
      .onRequest(methods.agent.session.prompt, ({ params, signal }) => {
        received.push(params);
        if (received.length < 3) {
          return { messageId: "m1" };
        }
        // The third prompt is held until the Client cancels its request.
        signal.addEventListener(
          "abort",
          () => held.reject(RequestError.requestCancelled()),
          { once: true },
        );
        return held.promise;
      });

    await client().connectWith(agentApp, async (agentContext) => {
      await agentContext.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        info: clientInfo,
      });
      const session = await agentContext.buildSession("/workspace").start();
      try {
        await session.prompt("hello", { idempotencyKey: key });
        await session.prompt("hello");
        expect(received).toEqual([
          {
            sessionId: "s",
            prompt: [{ type: "text", text: "hello" }],
            idempotencyKey: key,
          },
          { sessionId: "s", prompt: [{ type: "text", text: "hello" }] },
        ]);

        // `cancellationSignal` still reaches the request next to the key.
        const withdraw = new AbortController();
        const pending = session.prompt("later", {
          idempotencyKey: "second-key",
          cancellationSignal: withdraw.signal,
        });
        await until(() => received.length === 3);
        withdraw.abort();
        await expect(pending).rejects.toMatchObject({ code: -32800 });
        expect(received[2]).toMatchObject({ idempotencyKey: "second-key" });
      } finally {
        session.dispose();
      }
    });
  });
});

describe("v2 elicitations cancelled with $/cancel_request", () => {
  it("lets the client dismiss a cancelled elicitation and answer with the cancel action", async () => {
    const elicitationReceived = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<sdk.CreateElicitationResponse>();
    const work = new AbortController();

    const agentApp = testAgent()
      .onRequest(methods.agent.session.new, () => ({ sessionId: "s" }))
      .onRequest(methods.agent.session.prompt, ({ client: agentClient }) => {
        agentClient
          .request(
            methods.client.elicitation.create,
            {
              sessionId: "s",
              mode: "form",
              message: "Which branch?",
              requestedSchema: {
                type: "object",
                properties: { branch: { type: "string" } },
              },
            },
            { cancellationSignal: work.signal },
          )
          .then(answer.resolve, answer.reject);
        return { messageId: "m" };
      })
      // The cancelled work no longer needs the elicitation, so the agent
      // cancels that one request.
      .onNotification(methods.agent.session.cancel, () => work.abort());

    const clientApp = client().onRequest(
      methods.client.elicitation.create,
      async ({ signal }) => {
        elicitationReceived.resolve();
        await new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return { action: "cancel" };
      },
    );

    await clientApp.connectWith(agentApp, async (agentContext) => {
      await agentContext.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        info: clientInfo,
        capabilities: { elicitation: { form: {} } },
      });
      await agentContext.request(methods.agent.session.new, {
        cwd: "/workspace",
      });
      await agentContext.request(methods.agent.session.prompt, {
        sessionId: "s",
        prompt: [{ type: "text", text: "push it" }],
      });
      await elicitationReceived.promise;
      await agentContext.notify(methods.agent.session.cancel, {
        sessionId: "s",
      });
      await expect(answer.promise).resolves.toEqual({ action: "cancel" });
    });
  });
});

describe("schema v2.0.0-alpha.17: unstable session cursors", () => {
  const anchor = {
    type: "user_message" as const,
    messageId: "msg_user_2",
    position: "before" as const,
  };
  const cursorUpdate = (extra: object = {}) => ({
    sessionUpdate: "cursor_update",
    cursorId: "cur_1",
    ...extra,
  });

  it("round-trips cursor updates and a fork at a cursor", async () => {
    const updates: SessionUpdate[] = [];
    const forks: sdk.ForkSessionRequest[] = [];
    const agentApp = testAgent()
      .onRequest(methods.agent.session.new, () => ({ sessionId: "s" }))
      .onRequest(
        methods.agent.session.prompt,
        async ({ client: agentClient }) => {
          const send = (update: SessionUpdate) =>
            agentClient.notify(methods.client.session.update, {
              sessionId: "s",
              update,
            });
          // The anchored entity is reported before the cursor.
          await send({
            sessionUpdate: "user_message",
            messageId: anchor.messageId,
            content: [{ type: "text", text: "Refactor the parser" }],
          });
          await send({
            sessionUpdate: "cursor_update",
            cursorId: "cur_1",
            capabilities: { fork: {} },
            anchor,
          });
          // A later update changes only the capabilities.
          await send({
            sessionUpdate: "cursor_update",
            cursorId: "cur_1",
            capabilities: null,
          });
          return { messageId: anchor.messageId };
        },
      )
      .onRequest(methods.agent.session.fork, ({ params }) => {
        forks.push(params);
        if (params.cursorId != null && params.cursorId !== "cur_1") {
          // An unknown cursor never forks the whole session instead.
          throw RequestError.invalidParams({ cursorId: params.cursorId });
        }
        return { sessionId: `fork-${forks.length}` };
      });

    const clientApp = client().onNotification(
      methods.client.session.update,
      ({ params }) => {
        updates.push(params.update);
      },
    );

    await clientApp.connectWith(agentApp, async (agentContext) => {
      // No client capability is needed for `cursor_update`.
      await agentContext.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        info: clientInfo,
      });
      await agentContext.request(methods.agent.session.prompt, {
        sessionId: "s",
        prompt: [{ type: "text", text: "Refactor the parser" }],
      });
      await until(() => updates.length === 3);

      const [, announced, cleared] = updates;
      if (!sdk.SessionUpdate.isCursorUpdate(announced)) {
        throw new Error("expected a cursor_update");
      }
      expect(announced.capabilities).toEqual({ fork: {} });
      if (
        !announced.anchor ||
        !sdk.CursorAnchor.isUserMessage(announced.anchor)
      ) {
        throw new Error("expected a user_message anchor");
      }
      expect(announced.anchor.messageId).toBe("msg_user_2");
      expect(cleared).toEqual(cursorUpdate({ capabilities: null }));

      await expect(
        agentContext.request(methods.agent.session.fork, {
          sessionId: "s",
          cursorId: announced.cursorId,
          cwd: "/workspace",
        }),
      ).resolves.toEqual({ sessionId: "fork-1" });
      await expect(
        agentContext.request(methods.agent.session.fork, {
          sessionId: "s",
          cursorId: "cur_unknown",
          cwd: "/workspace",
        }),
      ).rejects.toMatchObject({ code: -32602 });
      // A malformed cursor ID fails the request before the handler runs.
      await expect(
        agentContext.request(methods.agent.session.fork, {
          sessionId: "s",
          cursorId: 7,
          cwd: "/workspace",
        } as never),
      ).rejects.toMatchObject({ code: -32602 });
      expect(forks.map((fork) => fork.cursorId)).toEqual([
        "cur_1",
        "cur_unknown",
      ]);
    });
  });

  it("validates cursor updates, anchors and capabilities", () => {
    const parse = (update: unknown) => unstableZod.zSessionUpdate.parse(update);

    const full = cursorUpdate({ capabilities: { fork: {} }, anchor });
    expect(parse(full)).toEqual(full);
    // A later update can carry the ID alone. It changes nothing.
    expect(parse(cursorUpdate())).toEqual(cursorUpdate());
    // `null` clears the capabilities.
    expect(parse(cursorUpdate({ capabilities: null }))).toEqual(
      cursorUpdate({ capabilities: null }),
    );
    // Malformed capabilities are read as omitted, and the update still
    // parses. Only an object advertises a capability.
    expect(parse(cursorUpdate({ capabilities: "fork" }))).toEqual(
      cursorUpdate(),
    );
    for (const fork of [null, true, "yes"]) {
      expect(
        unstableZod.zCursorCapabilities.parse({ fork }).fork ?? undefined,
      ).toBeUndefined();
    }
    expect(
      unstableZod.zCursorCapabilities.parse({ fork: {}, futureMethod: {} }),
    ).toEqual({ fork: {} });

    for (const known of [
      { type: "agent_message", messageId: "m", position: "after" },
      { type: "agent_thought", messageId: "m", position: "after" },
      { type: "session_message", messageId: "m", position: "before" },
      { type: "tool_call", toolCallId: "call_1", position: "after" },
      { type: "compaction", compactionId: "cmp_1", position: "before" },
      // Unknown positions and anchor types are preserved.
      { type: "user_message", messageId: "m", position: "inside" },
      { type: "_acme_marker", markerId: "mk_1", position: "after" },
      { type: "future_entity", entityId: "e_1", position: "after" },
    ]) {
      expect(unstableZod.zCursorAnchor.parse(known)).toEqual(known);
    }

    // A wrong anchor would place the cursor somewhere else, so a malformed
    // one fails the whole update.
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

    // `cursorId` on `session/fork` is optional and strict.
    const fork = { sessionId: "s", cwd: "/workspace" };
    expect(
      unstableZod.zForkSessionRequest.parse({ ...fork, cursorId: "cur_1" }),
    ).toEqual({ ...fork, cursorId: "cur_1" });
    expect(unstableZod.zForkSessionRequest.parse(fork)).not.toHaveProperty(
      "cursorId",
    );
    expect(
      unstableZod.zForkSessionRequest.safeParse({ ...fork, cursorId: null })
        .success,
    ).toBe(true);
    expect(
      unstableZod.zForkSessionRequest.safeParse({ ...fork, cursorId: 7 })
        .success,
    ).toBe(false);
  });

  it("narrows cursor anchors with the CursorAnchor guards", () => {
    const narrow = (value: unknown) => {
      const parsed = unstableZod.zCursorAnchor.parse(value) as sdk.CursorAnchor;
      return {
        userMessage: sdk.CursorAnchor.isUserMessage(parsed),
        toolCall: sdk.CursorAnchor.isToolCall(parsed),
        compaction: sdk.CursorAnchor.isCompaction(parsed),
        custom: sdk.CursorAnchor.isCustom(parsed),
      };
    };
    expect(narrow(anchor)).toEqual({
      userMessage: true,
      toolCall: false,
      compaction: false,
      custom: false,
    });
    expect(
      narrow({ type: "tool_call", toolCallId: "call_1", position: "after" }),
    ).toMatchObject({ toolCall: true, custom: false });
    expect(
      narrow({ type: "compaction", compactionId: "cmp_1", position: "after" }),
    ).toMatchObject({ compaction: true, custom: false });
    // A client that does not know the anchor type cannot place the cursor.
    expect(
      narrow({ type: "_acme_marker", markerId: "mk_1", position: "after" }),
    ).toMatchObject({ userMessage: false, custom: true });
  });

  it("keeps session cursors out of the stable entrypoint", () => {
    // A stable client preserves the update as an unknown variant.
    const preserved = stableZod.zSessionUpdate.parse(
      cursorUpdate({ anchor: "anything" }),
    ) as stableSdk.SessionUpdate;
    expect(preserved).toEqual(cursorUpdate({ anchor: "anything" }));
    expect(stableSdk.SessionUpdate.isCustom(preserved)).toBe(true);
    expect(stableSdk.SessionUpdate).not.toHaveProperty("isCursorUpdate");
    expect(stableSdk).not.toHaveProperty("CursorAnchor");
    expect(stableZod).not.toHaveProperty("zCursorUpdate");
    expect(stableSdk.methods.agent.session).not.toHaveProperty("fork");
  });
});

describe("schema v2.0.0-beta.1: stable plan operations, patch fields and stricter requests", () => {
  const markdown = {
    type: "markdown",
    planId: "plan-1",
    content: "## Steps\n- [ ] Refactor module",
    path: "/home/user/project/PLAN.md",
  };
  const form = (scope: Record<string, unknown>) => ({
    mode: "form",
    message: "Choose",
    requestedSchema: { type: "object", properties: {} },
    ...scope,
  });

  for (const [lane, zod] of [
    ["stable", stableZod],
    ["unstable", unstableZod],
  ] as const) {
    it(`parses markdown plans and plan_removed (${lane})`, () => {
      const update = { sessionUpdate: "plan_update", plan: markdown };
      expect(zod.zSessionUpdate.parse(update)).toEqual(update);
      // `path` is optional. `content` is required, and a markdown plan
      // without it is not kept as a plan type this SDK does not know.
      expect(
        zod.zPlanUpdateContent.parse({ ...markdown, path: undefined }),
      ).toEqual({ ...markdown, path: undefined });
      expect(
        zod.zSessionUpdate.safeParse({
          sessionUpdate: "plan_update",
          plan: { type: "markdown", planId: "plan-1" },
        }).success,
      ).toBe(false);

      const removed = { sessionUpdate: "plan_removed", planId: "plan-1" };
      expect(zod.zSessionUpdate.parse(removed)).toEqual(removed);
      expect(
        zod.zSessionUpdate.safeParse({ sessionUpdate: "plan_removed" }).success,
      ).toBe(false);
    });

    it(`reads status on compaction_update as a patch field (${lane})`, () => {
      const update = {
        sessionUpdate: "compaction_update",
        compactionId: "cmp_1",
      };
      // Omitted leaves the status unchanged, so an update can change the
      // summary alone. `null` resets the status to `in_progress`.
      expect(zod.zSessionUpdate.parse({ ...update, summary: [] })).toEqual({
        ...update,
        summary: [],
      });
      expect(zod.zSessionUpdate.parse(update)).not.toHaveProperty("status");
      expect(zod.zSessionUpdate.parse({ ...update, status: null })).toEqual({
        ...update,
        status: null,
      });
      expect(
        zod.zSessionUpdate.parse({ ...update, status: "completed" }),
      ).toEqual({ ...update, status: "completed" });
      // `compactionId` is still required.
      expect(
        zod.zSessionUpdate.safeParse({
          sessionUpdate: "compaction_update",
          status: "completed",
        }).success,
      ).toBe(false);
    });

    it(`keeps a usage_update _meta patch as sent (${lane})`, () => {
      const usage = { sessionUpdate: "usage_update", used: 1, size: 2 };
      // A `null` value removes that key from the stored metadata, and a
      // `null` `_meta` clears it, so both must reach the application.
      const patch = { "com.example/a": 1, "com.example/b": null };
      expect(zod.zSessionUpdate.parse({ ...usage, _meta: patch })).toEqual({
        ...usage,
        _meta: patch,
      });
      expect(zod.zSessionUpdate.parse({ ...usage, _meta: null })).toEqual({
        ...usage,
        _meta: null,
      });
      expect(zod.zSessionUpdate.parse(usage)).not.toHaveProperty("_meta");
    });

    it(`rejects a systemPrompt without content (${lane})`, () => {
      const systemPrompt = (content: unknown) => ({ mode: "append", content });
      const text = [{ type: "text", text: "Answer briefly." }];
      expect(
        zod.zNewSessionRequest.safeParse({
          cwd: "/workspace",
          systemPrompt: systemPrompt(text),
        }).success,
      ).toBe(true);
      expect(
        zod.zNewSessionRequest.safeParse({
          cwd: "/workspace",
          systemPrompt: systemPrompt([]),
        }).success,
      ).toBe(false);
      expect(
        zod.zResumeSessionRequest.safeParse({
          sessionId: "s",
          cwd: "/workspace",
          systemPrompt: systemPrompt([]),
        }).success,
      ).toBe(false);
    });

    it(`rejects a permission request without options (${lane})`, () => {
      const request = (options: unknown) =>
        zod.zRequestPermissionRequest.safeParse({
          sessionId: "s",
          title: "Run tool?",
          options,
        });
      expect(
        request([{ optionId: "allow", name: "Allow", kind: "allow_once" }])
          .success,
      ).toBe(true);
      expect(request([]).success).toBe(false);
    });

    it(`keeps the two elicitation scopes apart (${lane})`, () => {
      const request = (scope: Record<string, unknown>) =>
        zod.zCreateElicitationRequest.safeParse(form(scope)).success;

      expect(request({ sessionId: "s" })).toBe(true);
      expect(request({ sessionId: "s", toolCallId: "call_1" })).toBe(true);
      expect(request({ requestId: 42 })).toBe(true);
      // The unused scope field is omitted, not sent as `null`.
      expect(request({ sessionId: "s", requestId: null })).toBe(false);
      expect(request({ sessionId: null, requestId: 42 })).toBe(false);
      // `toolCallId` belongs to a session-scoped request only.
      expect(request({ requestId: 42, toolCallId: null })).toBe(false);
      expect(request({ requestId: 42, toolCallId: "call_1" })).toBe(false);
      // The rule also holds for a mode this SDK does not know.
      expect(
        zod.zCreateElicitationRequest.safeParse({
          mode: "_vendor",
          message: "Approve?",
          requestId: 42,
          toolCallId: "call_1",
        }).success,
      ).toBe(false);
    });

    it(`does not read multi-select items with a type as the titled form (${lane})`, () => {
      const anyOf = [{ const: "red", title: "Red" }];
      // The titled form has no `type`.
      expect(zod.zMultiSelectItems.parse({ anyOf })).toEqual({ anyOf });
      // With `type: "string"`, `enum` is required even next to `anyOf`.
      expect(
        zod.zMultiSelectItems.parse({ type: "string", enum: ["red"], anyOf }),
      ).toEqual({ type: "string", enum: ["red"] });
      for (const type of ["string", null, 42]) {
        const items = { type, enum: 7, anyOf };
        expect(zod.zMultiSelectItems.safeParse(items).success).toBe(false);
        expect(
          zod.zCreateElicitationRequest.safeParse({
            mode: "form",
            sessionId: "s",
            message: "Choose",
            requestedSchema: {
              type: "object",
              properties: { colors: { type: "array", items } },
            },
          }).success,
        ).toBe(false);
      }
      // A custom items type keeps its payload, as before.
      expect(
        zod.zMultiSelectItems.parse({ type: "_swatches", anyOf: 3 }),
      ).toEqual({ type: "_swatches", anyOf: 3 });
    });
  }

  it("narrows markdown plans and plan_removed from the stable entrypoint", () => {
    const plan = stableZod.zPlanUpdateContent.parse(
      markdown,
    ) as stableSdk.PlanUpdateContent;
    expect(stableSdk.PlanUpdateContent.isMarkdown(plan)).toBe(true);
    expect(stableSdk.PlanUpdateContent.isItems(plan)).toBe(false);
    expect(stableSdk.PlanUpdateContent.isCustom(plan)).toBe(false);

    const removed = stableZod.zSessionUpdate.parse({
      sessionUpdate: "plan_removed",
      planId: "plan-1",
    }) as stableSdk.SessionUpdate;
    expect(stableSdk.SessionUpdate.isPlanRemoved(removed)).toBe(true);
    expect(stableSdk.SessionUpdate.isCustom(removed)).toBe(false);

    // A plan type this SDK does not know still replaces the plan with its ID.
    const future = stableZod.zPlanUpdateContent.parse({
      type: "diagram",
      planId: "plan-1",
      nodes: [],
    }) as stableSdk.PlanUpdateContent;
    expect(stableSdk.PlanUpdateContent.isCustom(future)).toBe(true);
    expect(future.planId).toBe("plan-1");
  });

  it("does not classify multi-select items with a type as titled", () => {
    const anyOf = [{ const: "red", title: "Red" }];
    expect(
      stableSdk.MultiSelectItems.isTitled({
        anyOf,
      } as stableSdk.MultiSelectItems),
    ).toBe(true);
    expect(
      stableSdk.MultiSelectItems.isTitled({
        type: "string",
        anyOf,
      } as unknown as stableSdk.MultiSelectItems),
    ).toBe(false);
  });

  it("delivers plan operations and compaction patches through the stable entrypoint", async () => {
    const received: Array<stableSdk.SessionUpdate> = [];
    const updates: Array<stableSdk.SessionUpdate> = [
      { sessionUpdate: "plan_update", plan: markdown },
      { sessionUpdate: "plan_removed", planId: "plan-1" },
      { sessionUpdate: "compaction_update", compactionId: "cmp_1" },
      {
        sessionUpdate: "compaction_update",
        compactionId: "cmp_1",
        status: null,
      },
    ] as Array<stableSdk.SessionUpdate>;
    const agentApp = stableSdk
      .agent()
      .onRequest(stableSdk.methods.agent.initialize, () => ({
        protocolVersion: stableSdk.PROTOCOL_VERSION,
        info: agentInfo,
      }))
      .onRequest(
        stableSdk.methods.agent.session.new,
        async ({ client: agentClient }) => {
          for (const update of updates) {
            await agentClient.notify(stableSdk.methods.client.session.update, {
              sessionId: "s",
              update,
            });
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
          info: clientInfo,
        });
        await agentContext.request(stableSdk.methods.agent.session.new, {
          cwd: "/workspace",
        });
      });
    expect(received).toEqual(updates);
  });

  it("answers -32602 for an elicitation or permission request the schema rejects, before the handler runs", async () => {
    const handled: string[] = [];
    const outcomes = Promise.withResolvers<unknown[]>();
    const anyOf = [{ const: "red", title: "Red" }];
    const agentApp = testAgent()
      .onRequest(methods.agent.session.new, () => ({ sessionId: "s" }))
      .onRequest(methods.agent.session.prompt, ({ client: agentClient }) => {
        const code = (request: Promise<unknown>) =>
          request.then(
            () => "answered",
            (error: unknown) => (error as { code?: number }).code,
          );
        Promise.all([
          code(
            agentClient.request(
              methods.client.elicitation.create,
              form({ requestId: 42, toolCallId: "call_1" }) as never,
            ),
          ),
          code(
            agentClient.request(methods.client.elicitation.create, {
              ...form({ sessionId: "s" }),
              requestedSchema: {
                type: "object",
                properties: {
                  colors: { type: "array", items: { type: "string", anyOf } },
                },
              },
            } as never),
          ),
          code(
            agentClient.request(methods.client.session.requestPermission, {
              sessionId: "s",
              title: "Run tool?",
              options: [],
            }),
          ),
          code(
            agentClient.request(
              methods.client.elicitation.create,
              form({ sessionId: "s", toolCallId: "call_1" }) as never,
            ),
          ),
        ]).then(outcomes.resolve, outcomes.reject);
        return { messageId: "m" };
      });

    const clientApp = client()
      .onRequest(methods.client.elicitation.create, () => {
        handled.push("elicitation");
        return { action: "decline" };
      })
      .onRequest(methods.client.session.requestPermission, () => {
        handled.push("permission");
        return { outcome: { outcome: "cancelled" } };
      });

    await clientApp.connectWith(agentApp, async (agentContext) => {
      await agentContext.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        info: clientInfo,
        capabilities: { elicitation: { form: {} } },
      });
      await agentContext.request(methods.agent.session.new, {
        cwd: "/workspace",
      });
      await agentContext.request(methods.agent.session.prompt, {
        sessionId: "s",
        prompt: [{ type: "text", text: "go" }],
      });
      await expect(outcomes.promise).resolves.toEqual([
        -32602,
        -32602,
        -32602,
        "answered",
      ]);
    });
    expect(handled).toEqual(["elicitation"]);
  });

  it("answers -32602 for a session/new with an empty systemPrompt content", async () => {
    let created = 0;
    const agentApp = testAgent().onRequest(methods.agent.session.new, () => {
      created += 1;
      return { sessionId: "s" };
    });
    await client().connectWith(agentApp, async (agentContext) => {
      await agentContext.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        info: clientInfo,
      });
      await expect(
        agentContext.request(methods.agent.session.new, {
          cwd: "/workspace",
          systemPrompt: { mode: "append", content: [] },
        }),
      ).rejects.toMatchObject({ code: -32602 });
    });
    expect(created).toBe(0);
  });
});

describe("schema v2.0.0-beta.4: unstable mcp/message attribution", () => {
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

describe("schema v2.0.0-beta.5: stable auth status and speed, unstable quota", () => {
  it("serves auth/status and auth/status_update through the stable entrypoint", async () => {
    const [clientStream, agentStream] = memoryStreamPair();
    const statusUpdates: Array<stableSdk.AuthStatusUpdateNotification> = [];
    // A state this SDK does not know, a malformed optional field, and an
    // account without its required label.
    const status = {
      state: "future_state",
      accounts: [{ label: "Work", active: true, email: false }, { name: "x" }],
    };

    const { client: agentClient } = stableSdk
      .agent()
      .onRequest(stableSdk.methods.agent.initialize, () => ({
        protocolVersion: stableSdk.PROTOCOL_VERSION,
        info: agentInfo,
        capabilities: { auth: { status: {} } },
      }))
      .onRequest(stableSdk.methods.agent.auth.status, () => status as never)
      .connect(agentStream);
    await stableSdk
      .client()
      .onNotification(
        stableSdk.methods.client.auth.statusUpdate,
        ({ params }) => {
          statusUpdates.push(params);
        },
      )
      .connectWith(clientStream, async (agentContext) => {
        const initialized = await agentContext.request(
          stableSdk.methods.agent.initialize,
          { protocolVersion: stableSdk.PROTOCOL_VERSION, info: clientInfo },
        );
        expect(initialized.capabilities).toMatchObject({
          auth: { status: {} },
        });
        // Clients treat a state they do not recognize as `unknown`.
        await expect(
          agentContext.request(stableSdk.methods.agent.auth.status, {}),
        ).resolves.toEqual({
          state: "future_state",
          accounts: [{ label: "Work", active: true }],
        });
        await agentClient.notify(
          stableSdk.methods.client.auth.statusUpdate,
          status as never,
        );
        await until(() => statusUpdates.length === 1);
      });
    expect(statusUpdates).toEqual([
      { state: "future_state", accounts: [{ label: "Work", active: true }] },
    ]);
  });

  it("parses the speed category from the stable entrypoint", () => {
    const category: stableSdk.SessionConfigOptionCategory = "speed";
    expect(
      stableZod.zSessionConfigOption.parse({
        type: "boolean",
        configId: "fast",
        name: "Fast mode",
        category,
        currentValue: true,
      }),
    ).toMatchObject({ category: "speed", currentValue: true });
  });

  it("round-trips quota/status and quota/status_update", async () => {
    let agentClient: AgentContext | undefined;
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

    const agentApp = agent()
      .onRequest(methods.agent.initialize, ({ client: peer }) => {
        agentClient = peer;
        return {
          protocolVersion: PROTOCOL_VERSION,
          info: agentInfo,
          capabilities: { quota: {} },
        };
      })
      .onRequest(methods.agent.quota.status, () => snapshot as never);
    const [clientStream, agentStream] = memoryStreamPair();
    agentApp.connect(agentStream);
    await client()
      .onNotification(methods.client.quota.statusUpdate, ({ params }) => {
        quotaUpdates.push(params);
      })
      .connectWith(clientStream, async (agentContext) => {
        const initialized = await agentContext.request(
          methods.agent.initialize,
          { protocolVersion: PROTOCOL_VERSION, info: clientInfo },
        );
        expect(initialized.capabilities).toMatchObject({ quota: {} });
        await expect(
          agentContext.request(methods.agent.quota.status, {}),
        ).resolves.toEqual(parsed);
        await agentClient!.notify(
          methods.client.quota.statusUpdate,
          snapshot as never,
        );
        await until(() => quotaUpdates.length === 1);
      });
    expect(quotaUpdates).toEqual([parsed]);
    expect(methods.agent.quota.status).toBe("quota/status");
    expect(methods.client.quota.statusUpdate).toBe("quota/status_update");
  });

  it("delivers -32003 (Quota exceeded) with its data", async () => {
    const data = {
      poolId: "plan",
      meterId: "five_hour",
      resetsAt: "2026-10-06T18:00:00Z",
    } satisfies sdk.QuotaExceededErrorData;
    const agentApp = agent()
      .onRequest(methods.agent.initialize, () => ({
        protocolVersion: PROTOCOL_VERSION,
        info: agentInfo,
      }))
      .onRequest(methods.agent.session.new, () => {
        throw new RequestError(-32003, "5-hour limit reached", data);
      });
    await client().connectWith(agentApp, async (agentContext) => {
      await agentContext.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        info: clientInfo,
      });
      await expect(
        agentContext.request(methods.agent.session.new, { cwd: "/work" }),
      ).rejects.toMatchObject({
        code: -32003,
        message: "5-hour limit reached",
        data,
      });
    });
    // Every field is optional, and a malformed one is not reported.
    expect(
      unstableZod.zQuotaExceededErrorData.parse({
        poolId: "plan",
        resetsAt: "in five hours",
      }),
    ).toEqual({ poolId: "plan" });
  });

  it("keeps quota out of the stable entrypoint", () => {
    expect(stableZod).not.toHaveProperty("zQuotaStatusResponse");
    expect(stableZod).not.toHaveProperty("zQuotaExceededErrorData");
    expect(
      stableZod.zAgentCapabilities.parse({ quota: {} }),
    ).not.toHaveProperty("quota");
  });
});

describe("schema v2.0.0-beta.6: stable session titles", () => {
  it("serves session/set_title through the stable entrypoint", async () => {
    const agent = stableSdk
      .agent()
      .onRequest(stableSdk.methods.agent.initialize, () => ({
        protocolVersion: stableSdk.PROTOCOL_VERSION,
        info: agentInfo,
        capabilities: { session: { title: {} } },
      }))
      .onRequest(stableSdk.methods.agent.session.setTitle, ({ params }) => ({
        title: params.title,
      }));
    await stableSdk.client().connectWith(agent, async (agentContext) => {
      const initialized = await agentContext.request(
        stableSdk.methods.agent.initialize,
        { protocolVersion: stableSdk.PROTOCOL_VERSION, info: clientInfo },
      );
      expect(initialized.capabilities).toMatchObject({
        session: { title: {} },
      });
      await expect(
        agentContext.request(stableSdk.methods.agent.session.setTitle, {
          sessionId: "s1",
          title: "Fix login",
        }),
      ).resolves.toEqual({ title: "Fix login" });
    });
  });
});

describe("schema v2.0.0-beta.8: draft session rewind", () => {
  it("round-trips session/rewind with session_rewound before the response", async () => {
    const updates: SessionUpdate[] = [];
    const agentApp = agent()
      .onRequest(methods.agent.initialize, ({ params }) => {
        expect(params.capabilities?.session?.rewind).toEqual({});
        return {
          protocolVersion: PROTOCOL_VERSION,
          info: agentInfo,
          capabilities: { session: {} },
        };
      })
      .onRequest(methods.agent.session.resume, async ({ params, client }) => {
        const resumeUpdates: sdk.SessionUpdate[] = [
          { sessionUpdate: "user_message", messageId: "msg_1", content: [] },
          {
            sessionUpdate: "cursor_update",
            cursorId: "cur_1",
            capabilities: { rewind: {} },
            anchor: {
              type: "user_message",
              messageId: "msg_1",
              position: "before",
            },
          },
          { sessionUpdate: "replay_complete" },
          { sessionUpdate: "state_update", state: "idle" },
        ];
        for (const update of resumeUpdates) {
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update,
          });
        }
        return {};
      })
      .onRequest(methods.agent.session.rewind, async ({ params, client }) => {
        expect(params).toEqual({ sessionId: "s", cursorId: "cur_1" });
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "session_rewound",
            cursorId: params.cursorId,
          },
        });
      });
    const clientApp = client().onNotification(
      methods.client.session.update,
      ({ params }) => {
        updates.push(params.update);
      },
    );

    await clientApp.connectWith(agentApp, async (agentContext) => {
      await agentContext.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        info: clientInfo,
        capabilities: { session: { rewind: {} } },
      });
      await agentContext.request(methods.agent.session.resume, {
        sessionId: "s",
        cwd: "/work",
        replayFrom: { type: "start" },
      });
      const cursor = updates.find(sdk.SessionUpdate.isCursorUpdate);
      if (!cursor?.capabilities?.rewind)
        throw new Error("Missing rewind cursor");
      await expect(
        agentContext.request(methods.agent.session.rewind, {
          sessionId: "s",
          cursorId: cursor.cursorId,
        }),
      ).resolves.toEqual({});
      expect(updates.filter(sdk.SessionUpdate.isSessionRewound)).toEqual([
        { sessionUpdate: "session_rewound", cursorId: cursor.cursorId },
      ]);
      // A rewind without a cursor fails before the handler runs.
      await expect(
        agentContext.request(methods.agent.session.rewind, {
          sessionId: "s",
        } as never),
      ).rejects.toMatchObject({ code: -32602 });
    });
  });

  it("parses the rewind cursor capability and keeps rewind out of the stable entrypoint", () => {
    expect(
      unstableZod.zCursorCapabilities.parse({ fork: {}, rewind: {} }),
    ).toEqual({ fork: {}, rewind: {} });
    // Without a cursor the Client cannot tell what to remove.
    expect(() =>
      unstableZod.zSessionUpdate.parse({ sessionUpdate: "session_rewound" }),
    ).toThrow();

    expect(stableSdk.methods.agent.session).not.toHaveProperty("rewind");
    expect(stableSdk.SessionUpdate).not.toHaveProperty("isSessionRewound");
  });
});

describe("schema v2.0.0-beta.8: draft token usage", () => {
  it("delivers token_usage and cumulativeUsage independently of idle without a capability", async () => {
    const updates: sdk.SessionUpdate[] = [
      {
        sessionUpdate: "token_usage",
        model: "model-1",
        usage: { totalTokens: 7, inputTokens: 5, outputTokens: 2 },
      },
      {
        sessionUpdate: "usage_update",
        cumulativeUsage: {
          totalTokens: 12,
          models: [{ model: "model-1", usage: { totalTokens: 7 } }],
        },
      },
      { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" },
      {
        sessionUpdate: "token_usage",
        usage: { totalTokens: 2, inputTokens: null },
      },
    ];
    let peer: AgentContext;
    const app = testAgent().onRequest(
      methods.agent.session.new,
      ({ client }) => {
        peer = client;
        return { sessionId: "s" };
      },
    );
    await client().connectWith(app, async (agent) => {
      await agent.request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        info: clientInfo,
      });
      await agent.buildSession("/work").withSession(async (session) => {
        for (const update of updates) {
          await peer.notify(methods.client.session.update, {
            sessionId: session.sessionId,
            update,
          });
          const message = await session.nextUpdate();
          expect(message.kind).toBe(
            sdk.SessionUpdate.isStateUpdate(update) ? "stop" : "session_update",
          );
          expect(message.update).toEqual(update);
          expect(sdk.SessionUpdate.isTokenUsage(message.update)).toBe(
            update.sessionUpdate === "token_usage",
          );
        }
      });
    });
  });

  it("keeps cumulativeUsage omitted, cleared, or set and drops the former idle usage", () => {
    const patch = { sessionUpdate: "usage_update" };
    expect(unstableZod.zSessionUpdate.parse(patch)).not.toHaveProperty(
      "cumulativeUsage",
    );
    for (const cumulativeUsage of [null, { totalTokens: 0 }]) {
      const update = { ...patch, cumulativeUsage };
      expect(unstableZod.zSessionUpdate.parse(update)).toEqual(update);
    }
    const idle = { sessionUpdate: "state_update", state: "idle" };
    expect(
      unstableZod.zSessionUpdate.parse({ ...idle, usage: { totalTokens: 3 } }),
    ).toEqual(idle);
  });

  it("preserves token_usage as unknown in the baseline and validates it in the draft", () => {
    const update = { sessionUpdate: "token_usage", usage: { totalTokens: 2 } };
    expect(stableSdk.SessionUpdate).not.toHaveProperty("isTokenUsage");
    expect(stableZod.zSessionUpdate.parse(update)).toEqual(update);
    for (const usage of [null, {}, { totalTokens: -1 }]) {
      expect(() =>
        unstableZod.zSessionUpdate.parse({ ...update, usage }),
      ).toThrow();
    }
  });
});

describe("v2 dispatch order", () => {
  const sessionId = "session-1";
  const idleUpdate: sdk.AnyMessage = {
    jsonrpc: "2.0",
    method: methods.client.session.update,
    params: {
      sessionId,
      update: { sessionUpdate: "state_update", state: "idle" },
    },
  };

  // Answers the client's next request, which is the `index`th message it
  // wrote, and sends `after` in the same chunk as the response.
  function respond(
    peer: ReturnType<typeof pushedMessageStream<sdk.AnyMessage>>,
    index: number,
    result: unknown,
    { before = [], after = [] }: Partial<Record<string, sdk.AnyMessage[]>> = {},
  ): void {
    const request = peer.written[index] as { id: number };
    peer.push(
      ...before,
      { jsonrpc: "2.0", id: request.id, result } as sdk.AnyMessage,
      ...after,
    );
  }

  it("calls the session/cancel handler before the handler of a session/prompt sent after it in one chunk", async () => {
    const order: string[] = [];
    const peer = pushedMessageStream<sdk.AnyMessage>();
    // The prompt handler is registered first, so a prompt reaches its
    // handler in fewer steps than a cancellation does.
    const connection = testAgent()
      .onRequest(methods.agent.session.new, () => ({ sessionId }))
      .onRequest(methods.agent.session.prompt, () => {
        order.push("prompt");
        return { messageId: "message-1" };
      })
      .onNotification(methods.agent.session.cancel, () => {
        order.push("cancel");
      })
      .connect(peer.stream);

    peer.push({
      jsonrpc: "2.0",
      id: 1,
      method: methods.agent.initialize,
      params: { protocolVersion: PROTOCOL_VERSION, info: clientInfo },
    });
    peer.push({
      jsonrpc: "2.0",
      id: 2,
      method: methods.agent.session.new,
      params: { cwd: "/workspace" },
    });
    await until(() => peer.written.length === 2);

    peer.push(
      {
        jsonrpc: "2.0",
        method: methods.agent.session.cancel,
        params: { sessionId },
      },
      {
        jsonrpc: "2.0",
        id: 3,
        method: methods.agent.session.prompt,
        params: { sessionId, prompt: [{ type: "text", text: "Continue" }] },
      },
    );
    await until(() => peer.written.length === 3);

    expect(order).toEqual(["cancel", "prompt"]);
    expect(peer.written[2]).toMatchObject({
      id: 3,
      result: { messageId: "message-1" },
    });
    connection.close();
  });

  it("orders a response with the session updates sent around it in one chunk", async () => {
    const order: string[] = [];
    const peer = pushedMessageStream<sdk.AnyMessage>();
    await client()
      .onNotification(methods.client.session.update, () => {
        order.push("update");
      })
      .connectWith(peer.stream, async (agentContext) => {
        const initialized = agentContext.request(methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          info: clientInfo,
        });
        await until(() => peer.written.length === 1);
        respond(peer, 0, {
          protocolVersion: PROTOCOL_VERSION,
          info: agentInfo,
        });
        await initialized;

        // The new session's first update follows the response at once. The
        // code awaiting `session/new` continues before the update is handled,
        // so it can set up the session the update is for.
        const created = agentContext
          .request(methods.agent.session.new, { cwd: "/workspace" })
          .then(() => order.push("session/new answered"));
        await until(() => peer.written.length === 2);
        respond(peer, 1, { sessionId }, { after: [idleUpdate] });
        await created;
        await until(() => order.length === 2);
        expect(order).toEqual(["session/new answered", "update"]);

        // The updates sent before the `session/prompt` response are handled
        // before the code awaiting the prompt continues.
        order.length = 0;
        const prompted = agentContext
          .request(methods.agent.session.prompt, {
            sessionId,
            prompt: [{ type: "text", text: "Continue" }],
          })
          .then(() => order.push("session/prompt answered"));
        await until(() => peer.written.length === 3);
        respond(
          peer,
          2,
          { messageId: "message-1" },
          { before: [idleUpdate, idleUpdate] },
        );
        await prompted;
        expect(order).toEqual(["update", "update", "session/prompt answered"]);
      });
  });
});

describe("v2 session/update parsing", () => {
  it("parses each session/update once, even when its params object is sent again", async () => {
    let updateClient: AgentContext | undefined;
    const agentApp = agent().onRequest(
      methods.agent.initialize,
      ({ client: agentClient }) => {
        updateClient = agentClient;
        return { protocolVersion: PROTOCOL_VERSION, info: agentInfo };
      },
    );
    const handled: SessionUpdate[] = [];
    const parse = vi.spyOn(unstableZod.zUpdateSessionNotification, "parse");

    try {
      await client()
        .onNotification(methods.client.session.update, ({ params }) => {
          handled.push(params.update);
        })
        .connectWith(agentApp, async (agentClient) => {
          await agentClient.request(methods.agent.initialize, {
            protocolVersion: PROTOCOL_VERSION,
            info: clientInfo,
          });
          // An in-memory stream passes the agent's objects straight to the
          // client, so the agent can send the same params object twice and
          // change it in between.
          const params: { sessionId: string; update: SessionUpdate } = {
            sessionId: "session-1",
            update: { sessionUpdate: "state_update", state: "running" },
          };
          await updateClient!.notify(methods.client.session.update, params);
          await until(() => handled.length === 1);
          params.update = { sessionUpdate: "state_update", state: "idle" };
          await updateClient!.notify(methods.client.session.update, params);
          await until(() => handled.length === 2);
        });

      expect(parse).toHaveBeenCalledTimes(2);
      expect(handled).toMatchObject([{ state: "running" }, { state: "idle" }]);
    } finally {
      parse.mockRestore();
    }
  });
});
