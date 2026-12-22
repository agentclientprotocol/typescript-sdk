#!/usr/bin/env node

/**
 * Serves either ACP v1 or v2 on a connection. The v2 Agent offers a brief
 * greeting that Clients can preview before opening or resuming a session.
 *
 * Package consumers must opt in through
 * `@agentclientprotocol/sdk/experimental/v2`. ACP v2 is in Preview, and the
 * protocol and API may still change incompatibly.
 */

import { isAbsolute } from "node:path";
import { Readable, Writable } from "node:stream";

import * as v1 from "../v1/stable/acp.js";
import * as v2 from "../v2/stable/acp.js";

const v1Sessions = new Set<string>();
const v1Agent = v1
  .agent({ name: "dual-version-example-v1" })
  .onRequest(v1.methods.agent.initialize, () => ({
    protocolVersion: v1.PROTOCOL_VERSION,
    agentCapabilities: { loadSession: false },
  }))
  .onRequest(v1.methods.agent.session.new, () => {
    const sessionId = crypto.randomUUID();
    v1Sessions.add(sessionId);
    return { sessionId };
  })
  .onRequest(v1.methods.agent.session.prompt, async ({ params, client }) => {
    requireSession(v1Sessions, params.sessionId);
    await client.notify(v1.methods.client.session.update, {
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Hello from the v1 implementation." },
      },
    });
    return { stopReason: "end_turn" };
  })
  .onNotification(v1.methods.agent.session.cancel, () => {});

type V2Turn = {
  controller: AbortController;
  done: Promise<void>;
};

/** A prompt received while a turn is running, not yet inserted. */
type HeldPrompt = {
  params: v2.PromptRequest;
  client: v2.AgentContext;
  insert(response: v2.PromptResponse): void;
  reject(error: unknown): void;
};

/**
 * What the session recorded for an `idempotencyKey`.
 *
 * `response` settles like the first `session/prompt` request with the key:
 * with the `messageId` of the user message that was inserted, or with the
 * error that kept it from being inserted. `held` is set while that prompt is
 * held and not inserted yet.
 */
type KeyedPrompt = {
  response: Promise<v2.PromptResponse>;
  held?: HeldPrompt;
};

type V2Session = {
  cwd: string;
  briefGreeting: boolean;
  active: boolean;
  history: v2.SessionUpdate[];
  state: v2.StateUpdate;
  turn?: V2Turn;
  held: HeldPrompt[];
  /**
   * Prompts by `idempotencyKey`. A key is kept for as long as the session
   * keeps the message it belongs to, also while the session is closed. The
   * keys are never sent to the Client.
   */
  promptKeys: Map<v2.IdempotencyKey, KeyedPrompt>;
  /** Settles when the history replay in progress has sent `replay_complete`. */
  replay?: Promise<void>;
};

// Advertising `options` covers both previews and initial values. This Agent
// offers no MCP transports, so `assertSupportedMcpServers` rejects any server.
const V2_CAPABILITIES: v2.AgentCapabilities = { session: { options: {} } };

const v2Sessions = new Map<string, V2Session>();
const v2Agent = v2
  .agent({ name: "dual-version-example-v2" })
  .onRequest(v2.methods.agent.initialize, () => ({
    protocolVersion: v2.PROTOCOL_VERSION,
    info: { name: "dual-version-example", version: "1.0.0" },
    capabilities: V2_CAPABILITIES,
  }))
  .onRequest(v2.methods.agent.auth.logout, () => {})
  .onRequest(v2.methods.agent.session.options, ({ params }) => {
    requireAbsoluteCwd(params.cwd);
    // Reading saved settings does not activate the session.
    const briefGreeting =
      params.sessionId == null
        ? false
        : requireV2Session(params.sessionId, params.cwd).briefGreeting;
    return { configOptions: greetingOptions(briefGreeting) };
  })
  .onRequest(v2.methods.agent.session.new, ({ params }) => {
    requireAbsoluteCwd(params.cwd);
    rejectUnsupportedSystemPrompt(params.systemPrompt);
    v2.assertSupportedMcpServers(
      params.mcpServers,
      V2_CAPABILITIES.session?.mcp,
    );
    const briefGreeting = resolveBriefGreeting(false, params.configOptions);
    const sessionId = crypto.randomUUID();
    v2Sessions.set(sessionId, {
      cwd: params.cwd,
      briefGreeting,
      active: true,
      history: [],
      state: { state: "idle" },
      held: [],
      promptKeys: new Map(),
    });
    return { sessionId, configOptions: greetingOptions(briefGreeting) };
  })
  .onRequest(v2.methods.agent.session.list, ({ params }) => {
    // This Agent lists every session on one page and issues no cursors, so any
    // cursor is invalid.
    if (params.cursor != null) {
      throw v2.RequestError.invalidParams(
        { cursor: params.cursor },
        "Invalid session/list cursor",
      );
    }
    if (params.cwd != null) {
      requireAbsoluteCwd(params.cwd);
    }
    // The filter matches exactly that directory, not its subdirectories.
    return {
      sessions: [...v2Sessions]
        .filter(
          ([, session]) => params.cwd == null || session.cwd === params.cwd,
        )
        .map(([sessionId, session]) => ({
          sessionId,
          cwd: session.cwd,
        })),
    };
  })
  .onRequest(v2.methods.agent.session.resume, async ({ params, client }) => {
    requireAbsoluteCwd(params.cwd);
    rejectUnsupportedSystemPrompt(params.systemPrompt);
    const session = requireV2Session(params.sessionId, params.cwd);
    v2.assertSupportedMcpServers(
      params.mcpServers,
      V2_CAPABILITIES.session?.mcp,
    );
    if (params.replayFrom && params.replayFrom.type !== "start") {
      throw v2.RequestError.invalidParams(
        { type: params.replayFrom.type },
        `Unsupported replay cursor ${params.replayFrom.type}`,
      );
    }

    // A resume can override saved settings before replay begins.
    session.briefGreeting = resolveBriefGreeting(
      session.briefGreeting,
      params.configOptions,
    );
    if (params.replayFrom) {
      // The history up to here is replayed. A turn that is still running sends
      // its later updates through `sendV2Update`, which holds them until
      // `replay_complete` is sent.
      const replay = replayV2History(params.sessionId, client, [
        ...session.history,
      ]);
      const settled = replay.then(
        () => {},
        () => {},
      );
      session.replay = settled;
      try {
        await replay;
      } finally {
        if (session.replay === settled) {
          session.replay = undefined;
        }
      }
    }

    session.active = true;
    // Report the current state after replay, or right away without replay.
    // The response carries the applied options, so no config update is needed.
    await client.notify(v2.methods.client.session.update, {
      sessionId: params.sessionId,
      update: { sessionUpdate: "session_info_update" },
    });
    await client.notify(v2.methods.client.session.update, {
      sessionId: params.sessionId,
      update: { sessionUpdate: "state_update", ...session.state },
    });
    return { configOptions: greetingOptions(session.briefGreeting) };
  })
  .onRequest(
    v2.methods.agent.session.setConfigOption,
    async ({ params, client }) => {
      const session = requireActiveV2Session(params.sessionId);
      if (
        params.configId !== "brief" ||
        !v2.SetSessionConfigOptionRequest.isBoolean(params)
      ) {
        throw v2.RequestError.invalidParams(
          { configId: params.configId },
          "Expected a boolean brief option",
        );
      }
      session.briefGreeting = params.value;
      await sendV2Update(params.sessionId, client, session, {
        sessionUpdate: "config_option_update",
        configOptions: greetingOptions(session.briefGreeting),
      });
      // Another change can apply while the update waits for a replay, so read
      // the current value again.
      return { configOptions: greetingOptions(session.briefGreeting) };
    },
  )
  .onRequest(v2.methods.agent.session.close, async ({ params }) => {
    // Closing is idempotent: closing an unknown or already closed session
    // succeeds.
    const session = v2Sessions.get(params.sessionId);
    if (!session?.active) return;
    // The session stops being active right away. A prompt that arrives while
    // its work is being cancelled is not inserted, so nothing is sent for the
    // session after the close response.
    session.active = false;
    await cancelV2Turn(session);
  })
  .onRequest(v2.methods.agent.session.prompt, ({ params, client, signal }) => {
    const session = requireActiveV2Session(params.sessionId);
    rejectUnadvertisedContent(params.prompt);

    // The SDK already rejected a malformed `idempotencyKey` with `-32602`.
    const key = params.idempotencyKey ?? undefined;
    const recorded =
      key === undefined ? undefined : session.promptKeys.get(key);
    if (recorded) {
      // A retry inserts nothing and starts no work. It is answered like the
      // first request with the key: with the `messageId` of the message that
      // was inserted, or together with the held prompt once that is answered.
      // This agent does not compare the retry's prompt with the first one.
      if (recorded.held) {
        withdrawOnCancel(session, recorded.held, signal);
      }
      return recorded.response;
    }

    if (!session.turn) {
      const response = insertV2Prompt(session, params, client);
      if (key !== undefined) {
        session.promptKeys.set(key, { response: Promise.resolve(response) });
      }
      return response;
    }

    // A prompt that arrives during a turn is held, not rejected, and
    // inserted in the order received once the turn ends. Its response
    // stays pending until then.
    const {
      promise: response,
      resolve,
      reject,
    } = Promise.withResolvers<v2.PromptResponse>();
    const held: HeldPrompt = { params, client, insert: resolve, reject };
    session.held.push(held);
    if (key !== undefined) {
      const keyed: KeyedPrompt = { response, held };
      session.promptKeys.set(key, keyed);
      response.then(
        () => {
          keyed.held = undefined;
        },
        () => {
          // An error response means the message was not inserted. The key
          // stays unused, so the Client can send the prompt with it again.
          if (session.promptKeys.get(key) === keyed) {
            session.promptKeys.delete(key);
          }
        },
      );
    }
    withdrawOnCancel(session, held, signal);
    return response;
  })
  .onNotification(v2.methods.agent.session.cancel, async ({ params }) => {
    // `session/cancel` for a session that is not active is ignored.
    const session = v2Sessions.get(params.sessionId);
    if (session?.active) {
      await cancelV2Turn(session);
    }
  });

const output = Writable.toWeb(process.stdout);
const input = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;
const stream = v1.ndJsonStream(output, input);

v2.agentProtocolRouter().withV1(v1Agent).withV2(v2Agent).connect(stream);

/**
 * Withdraws a held prompt when the Client cancels a `session/prompt` request
 * for it with `$/cancel_request`. The prompt is not inserted, and every
 * pending request for it, including retries with its `idempotencyKey`, gets
 * `-32800`. Once the prompt is inserted, the cancellation does nothing.
 */
function withdrawOnCancel(
  session: V2Session,
  held: HeldPrompt,
  signal: AbortSignal,
): void {
  const withdraw = () => {
    const index = session.held.indexOf(held);
    if (index !== -1) {
      session.held.splice(index, 1);
      held.reject(v2.RequestError.requestCancelled());
    }
  };
  if (signal.aborted) {
    withdraw();
  } else {
    signal.addEventListener("abort", withdraw, { once: true });
  }
}

function requireSession(sessions: Set<string>, sessionId: string): void {
  if (!sessions.has(sessionId)) {
    throw v1.RequestError.sessionNotFound(sessionId);
  }
}

/** The example does not advertise or apply client-supplied instructions. */
function rejectUnsupportedSystemPrompt(
  prompt: v2.SystemPrompt | null | undefined,
): void {
  if (prompt != null) {
    throw v2.RequestError.invalidParams(
      undefined,
      "systemPrompt is not supported",
    );
  }
}

/**
 * This agent advertises no prompt capabilities (`capabilities.session.prompt`
 * is absent), so it accepts only the baseline `text` and `resource_link`
 * blocks. An image, audio or embedded resource block gets `-32602`.
 */
function rejectUnadvertisedContent(prompt: v2.ContentBlock[]): void {
  const block = prompt.find(
    (block) =>
      !v2.ContentBlock.isText(block) && !v2.ContentBlock.isResourceLink(block),
  );
  if (block) {
    throw v2.RequestError.invalidParams(
      { type: block.type },
      `Unsupported prompt content ${block.type}`,
    );
  }
}

// This Agent does not advertise `session.additionalDirectories`, so it
// ignores that field. Only `cwd` defines the workspace.
function requireAbsoluteCwd(cwd: v2.AbsolutePath): void {
  if (!isAbsolute(cwd)) {
    throw v2.RequestError.invalidParams(
      { cwd },
      `cwd must be an absolute path: ${cwd}`,
    );
  }
}

/**
 * Inserts a prompt's user message and starts its turn. When the turn ends,
 * the next held prompt is inserted.
 */
function insertV2Prompt(
  session: V2Session,
  params: v2.PromptRequest,
  client: v2.AgentContext,
): v2.PromptResponse {
  const controller = new AbortController();
  const turn: V2Turn = {
    controller,
    done: Promise.resolve(),
  };
  const userMessageId = crypto.randomUUID();
  const userMessage: v2.SessionUpdate = {
    sessionUpdate: "user_message",
    messageId: userMessageId,
    content: params.prompt,
  };
  session.history.push(userMessage);

  // The framework sends the prompt response after it is returned. The user
  // message is already inserted; start notifications and processing in the
  // next event-loop task so the insertion receipt is sent first.
  const responseQueued = new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
  turn.done = responseQueued
    .then(() =>
      runV2Turn(params, client, session, controller.signal, userMessage),
    )
    .catch((error) => {
      // Completion could not be delivered, for example after a transport failure.
      console.error("v2 example could not report turn completion", error);
    })
    .finally(() => {
      if (session.turn === turn) {
        session.turn = undefined;
        const next = session.held.shift();
        if (next && session.active) {
          next.insert(insertV2Prompt(session, next.params, next.client));
        }
      }
    });
  session.turn = turn;
  return { messageId: userMessageId };
}

/**
 * Replays `history`, then marks the end of the replay with `replay_complete`.
 * The marker is sent exactly once per replay, also when the history is empty.
 */
async function replayV2History(
  sessionId: string,
  client: v2.AgentContext,
  history: v2.SessionUpdate[],
): Promise<void> {
  for (const update of history) {
    await client.notify(v2.methods.client.session.update, {
      sessionId,
      update,
    });
  }
  await client.notify(v2.methods.client.session.update, {
    sessionId,
    update: { sessionUpdate: "replay_complete" },
  });
}

/**
 * Sends a live update. From the time a `session/resume` request with
 * `replayFrom` arrives until its `replay_complete` is sent, the agent sends
 * only replayed history for the session, so live updates wait for the replay
 * to finish.
 */
async function sendV2Update(
  sessionId: string,
  client: v2.AgentContext,
  session: V2Session,
  update: v2.SessionUpdate,
): Promise<void> {
  await session.replay;
  await client.notify(v2.methods.client.session.update, { sessionId, update });
}

function greetingOptions(briefGreeting: boolean): v2.SessionConfigOption[] {
  return [
    {
      configId: "brief",
      type: "boolean",
      name: "Brief greeting",
      currentValue: briefGreeting,
    },
  ];
}

/** Applies the requested greeting style to the default or saved setting. */
function resolveBriefGreeting(
  briefGreeting: boolean,
  options: v2.InitialSessionConfigOption[] = [],
): boolean {
  const seenIds = new Set<string>();
  for (const option of options) {
    const { configId } = option;
    if (seenIds.has(configId)) {
      throw v2.RequestError.invalidParams(
        { configId },
        "Duplicate config option",
      );
    }
    seenIds.add(configId);
    // Ignore stale choices, such as a former select option. An unsupported
    // value type invalidates the request even when the option is unknown.
    if (v2.InitialSessionConfigOption.isBoolean(option)) {
      if (configId === "brief") briefGreeting = option.value;
    } else if (option.type !== "id") {
      throw v2.RequestError.invalidParams(
        { type: option.type },
        "Unsupported config value type",
      );
    }
  }
  return briefGreeting;
}

/** Previews and resumes can read a closed session in its original workspace. */
function requireV2Session(sessionId: string, cwd?: string): V2Session {
  const session = v2Sessions.get(sessionId);
  if (!session) {
    throw v2.RequestError.sessionNotFound(sessionId);
  }
  if (cwd !== undefined && session.cwd !== cwd) {
    throw v2.RequestError.invalidParams(
      { cwd },
      `Session ${sessionId} belongs to ${session.cwd}`,
    );
  }
  return session;
}

function requireActiveV2Session(sessionId: string): V2Session {
  const session = requireV2Session(sessionId);
  if (!session.active) {
    throw v2.RequestError.sessionNotFound(sessionId);
  }
  return session;
}

/**
 * Cancels the running turn. Prompts held before the cancellation are never
 * inserted, so they get `-32800`.
 */
async function cancelV2Turn(session: V2Session): Promise<void> {
  for (const held of session.held.splice(0)) {
    held.reject(v2.RequestError.requestCancelled());
  }
  const turn = session.turn;
  if (!turn) {
    return;
  }

  turn.controller.abort();
  await turn.done;
}

function waitForWork(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }

    const onAbort = () => {
      clearTimeout(timeout);
      reject(signal.reason);
    };
    const timeout = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, 250);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Asks permission for a simulated tool call, then reports its final status.
 *
 * Aborting `signal` (on `session/cancel` or `session/close`) sends
 * `$/cancel_request` for a pending permission request and stops waiting for
 * its answer, so the request is treated as not approved. The tool call is then
 * reported as `cancelled` before the turn ends.
 */
async function runV2ToolCall(
  sessionId: string,
  client: v2.AgentContext,
  session: V2Session,
  signal: AbortSignal,
): Promise<void> {
  const toolCallId = crypto.randomUUID();
  let approved = false;
  try {
    session.state = { state: "requires_action" };
    await sendV2Update(sessionId, client, session, {
      sessionUpdate: "state_update",
      ...session.state,
    });
    // A permission request is not history either, so it also waits for a
    // replay in progress.
    await session.replay;
    // `stopWaitingOnCancel` makes an abort send `$/cancel_request` and reject
    // with `-32800` right away. The Client still answers, normally with the
    // `cancelled` outcome, and the SDK drops that late answer.
    const response = await client.request(
      v2.methods.client.session.requestPermission,
      {
        sessionId,
        title: "Read project files?",
        subject: {
          type: "tool_call",
          toolCall: {
            toolCallId,
            title: "Read project files",
            kind: "read",
            status: "pending",
          },
        },
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      },
      { cancellationSignal: signal, stopWaitingOnCancel: true },
    );
    approved =
      response.outcome.outcome === "selected" &&
      response.outcome.optionId === "allow";

    session.state = { state: "running" };
    await sendV2Update(sessionId, client, session, {
      sessionUpdate: "state_update",
      ...session.state,
    });
  } finally {
    // Only the offered `allow` option approves the tool call. A rejection, an
    // option that was not offered, a cancelled or abandoned request, and an
    // error response all leave it unapproved, so it ends as `cancelled`
    // rather than `pending`.
    await sendV2Update(sessionId, client, session, {
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: approved ? "completed" : "cancelled",
    });
  }
}

async function runV2Turn(
  params: v2.PromptRequest,
  client: v2.AgentContext,
  session: V2Session,
  signal: AbortSignal,
  userMessage: v2.SessionUpdate,
): Promise<void> {
  try {
    await sendV2Update(params.sessionId, client, session, userMessage);

    signal.throwIfAborted();
    session.state = { state: "running" };
    await sendV2Update(params.sessionId, client, session, {
      sessionUpdate: "state_update",
      ...session.state,
    });
    await waitForWork(signal);

    signal.throwIfAborted();
    await runV2ToolCall(params.sessionId, client, session, signal);

    signal.throwIfAborted();
    const agentMessage: v2.SessionUpdate = {
      sessionUpdate: "agent_message",
      messageId: crypto.randomUUID(),
      content: [
        {
          type: "text",
          text: session.briefGreeting
            ? "Hello."
            : "Hello from the v2 implementation.",
        },
      ],
    };
    session.history.push(agentMessage);
    await sendV2Update(params.sessionId, client, session, agentMessage);

    signal.throwIfAborted();
    session.state = { state: "idle", stopReason: "end_turn" };
    await sendV2Update(params.sessionId, client, session, {
      sessionUpdate: "state_update",
      ...session.state,
    });
  } catch (error) {
    // Insertion already succeeded. Report failures on idle, not on the prompt RPC.
    const completion: v2.IdleStateUpdate = signal.aborted
      ? { stopReason: "cancelled" }
      : {
          stopReason: "error",
          error: (error instanceof v2.RequestError
            ? error
            : v2.RequestError.internalError(
                undefined,
                error instanceof Error ? error.message : undefined,
              )
          ).toErrorResponse(),
        };

    session.state = { state: "idle", ...completion };
    await sendV2Update(params.sessionId, client, session, {
      sessionUpdate: "state_update",
      ...session.state,
    });
  }
}
