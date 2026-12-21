import { spawn } from "node:child_process";
import { Readable } from "node:stream";
import type { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import * as v2 from "../v2/stable/acp.js";
import { until } from "../test-support/until.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const agentPath = fileURLToPath(
  new URL("./dual-version-agent.ts", import.meta.url),
);
const cwd = process.cwd();
const allow: v2.RequestPermissionResponse = {
  outcome: { outcome: "selected", optionId: "allow" },
};

type Harness = {
  agent: v2.ClientContext;
  sessionId: string;
  /** Every update received for the session, in order. */
  updates: v2.SessionUpdate[];
  /** The agent's permission requests, in order. Resolve one to answer it. */
  permissions: Array<PromiseWithResolvers<v2.RequestPermissionResponse>>;
  /** Sends `session/prompt` with an `idempotencyKey`. */
  send(
    idempotencyKey: string,
    options?: v2.SendRequestOptions,
  ): Promise<v2.PromptResponse>;
};

/**
 * Writes what the client sends within one event-loop task to the agent as one
 * chunk, so the agent reads messages sent back to back at once.
 */
function inOneChunk(target: Writable): WritableStream<Uint8Array> {
  let pending: Uint8Array[] = [];
  return new WritableStream<Uint8Array>({
    write(chunk) {
      if (pending.length === 0) {
        setImmediate(() => {
          target.write(Buffer.concat(pending));
          pending = [];
        });
      }
      pending.push(chunk);
    },
  });
}

/** Runs the example agent as a subprocess and opens one v2 session on it. */
async function withExampleAgent(
  run: (harness: Harness) => Promise<void>,
): Promise<void> {
  const child = spawn(process.execPath, ["--import", "tsx", agentPath], {
    cwd: repoRoot,
    stdio: ["pipe", "pipe", "inherit"],
  });
  const updates: v2.SessionUpdate[] = [];
  const permissions: Harness["permissions"] = [];
  const connection = v2
    .client()
    .onNotification(v2.methods.client.session.update, ({ params }) => {
      updates.push(params.update);
    })
    .onRequest(v2.methods.client.session.requestPermission, ({ signal }) => {
      const pending = Promise.withResolvers<v2.RequestPermissionResponse>();
      // The agent cancels the request when it stops waiting for the answer.
      signal.addEventListener(
        "abort",
        () => pending.resolve({ outcome: { outcome: "cancelled" } }),
        { once: true },
      );
      permissions.push(pending);
      return pending.promise;
    })
    .connect(
      v2.ndJsonStream(
        inOneChunk(child.stdin),
        Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
      ),
    );

  try {
    const agent = connection.agent;
    await agent.request(v2.methods.agent.initialize, {
      protocolVersion: v2.PROTOCOL_VERSION,
      info: { name: "example-test", version: "1.0.0" },
    });
    const { sessionId } = await agent.request(v2.methods.agent.session.new, {
      cwd,
    });
    await run({
      agent,
      sessionId,
      updates,
      permissions,
      send: (idempotencyKey, options) =>
        agent.request(
          v2.methods.agent.session.prompt,
          {
            sessionId,
            idempotencyKey,
            prompt: [{ type: "text", text: "Run the migration" }],
          },
          options,
        ),
    });
  } finally {
    connection.close();
    child.kill();
  }
}

function idleStopReasons(updates: v2.SessionUpdate[]): unknown[] {
  const stopReasons: unknown[] = [];
  for (const update of updates) {
    if (
      v2.SessionUpdate.isStateUpdate(update) &&
      v2.StateUpdate.isIdle(update)
    ) {
      stopReasons.push(update.stopReason);
    }
  }
  return stopReasons;
}

function userMessageIds(updates: v2.SessionUpdate[]): string[] {
  return updates
    .filter(v2.SessionUpdate.isUserMessage)
    .map((update) => update.messageId);
}

function toolCallStatuses(updates: v2.SessionUpdate[]): unknown[] {
  return updates
    .filter(v2.SessionUpdate.isToolCallUpdate)
    .map((update) => update.status);
}

/**
 * Allows the permission request with this index, counted over the whole
 * connection, and waits for the turn that sent it to end.
 */
async function finishTurn(harness: Harness, permission: number): Promise<void> {
  const idles = idleStopReasons(harness.updates).length;
  await until(() => harness.permissions.length > permission, 10_000);
  harness.permissions[permission].resolve(allow);
  await until(() => idleStopReasons(harness.updates).length > idles, 10_000);
}

it("previews, applies and restores v2 session options without activating a saved session", async () => {
  await withExampleAgent(async (h) => {
    const { agent, updates } = h;
    const methods = v2.methods.agent.session;
    const { response } = await agent.initialized;
    expect(response.capabilities?.session?.options).toEqual({});
    const briefOption = {
      configId: "brief",
      type: "boolean",
      value: true,
    } as const;
    await expect(
      agent.request(methods.options, { cwd: "relative" }),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(
      agent.request(methods.options, { cwd, sessionId: "unknown" }),
    ).rejects.toMatchObject({ code: -32002 });
    // The Agent ignores unadvertised additional directories.
    const preview = await agent.request(methods.options, {
      cwd,
      additionalDirectories: ["relative"],
    });
    expect(preview.configOptions).toMatchObject([{ currentValue: false }]);
    const opened = await agent.request(methods.new, {
      cwd,
      configOptions: [briefOption],
    });
    const { sessionId } = opened;
    expect(opened.configOptions).toMatchObject([{ currentValue: true }]);
    await agent.request(methods.close, { sessionId });

    for (const configOptions of [
      [{ ...briefOption, value: false }, briefOption],
      [{ ...briefOption, type: "_unsupported" as const }],
    ]) {
      await expect(
        agent.request(methods.resume, {
          cwd,
          sessionId,
          configOptions,
          replayFrom: { type: "start" },
        }),
      ).rejects.toMatchObject({ code: -32602 });
    }
    await expect(
      agent.request(methods.options, { cwd: repoRoot + "other", sessionId }),
    ).rejects.toMatchObject({ code: -32602 });
    const saved = await agent.request(methods.options, { cwd, sessionId });
    expect(saved.configOptions).toEqual(opened.configOptions);
    await expect(
      agent.request(methods.setConfigOption, { sessionId, ...briefOption }),
    ).rejects.toMatchObject({ code: -32002 });
    expect(updates).toEqual([]);

    const resumed = await agent.request(methods.resume, {
      cwd,
      sessionId,
      replayFrom: { type: "start" },
      configOptions: [
        { ...briefOption, configId: "removed" },
        { configId: "brief", type: "id", value: "stale" },
      ],
    });
    expect(resumed.configOptions).toEqual(saved.configOptions);
    expect(updates.map((update) => update.sessionUpdate)).toEqual([
      "replay_complete",
      "session_info_update",
      "state_update",
    ]);
    await agent.request(methods.prompt, {
      sessionId,
      prompt: [{ type: "text", text: "Hello" }],
    });
    await finishTurn(h, 0);
    expect(updates.find(v2.SessionUpdate.isAgentMessage)?.content).toEqual([
      { type: "text", text: "Hello." },
    ]);

    const changed = await agent.request(methods.setConfigOption, {
      sessionId,
      ...briefOption,
      value: false,
    });
    expect(changed.configOptions).toEqual(preview.configOptions);
    expect(updates.at(-1)).toMatchObject({
      sessionUpdate: "config_option_update",
      configOptions: changed.configOptions,
    });
  });
});

it("rejects unsupported v2 system prompts without creating or resuming a session", async () => {
  await withExampleAgent(async ({ agent, sessionId, updates, send }) => {
    const systemPrompt = {
      mode: "append",
      content: [{ type: "text", text: "Example instructions" }],
    } satisfies v2.SystemPrompt;

    await expect(
      agent.request(v2.methods.agent.session.new, { cwd, systemPrompt }),
    ).rejects.toMatchObject({ code: -32602 });
    const { sessions } = await agent.request(v2.methods.agent.session.list, {});
    expect(sessions.map((session) => session.sessionId)).toEqual([sessionId]);

    await agent.request(v2.methods.agent.session.close, { sessionId });
    const before = updates.length;
    await expect(
      agent.request(v2.methods.agent.session.resume, {
        sessionId,
        cwd,
        replayFrom: { type: "start" },
        systemPrompt,
      }),
    ).rejects.toMatchObject({ code: -32602 });
    await expect(send("still-closed")).rejects.toMatchObject({ code: -32002 });
    expect(updates.slice(before)).toEqual([]);
  });
});

describe("dual-version example agent: v2 idempotency keys", () => {
  it("answers a retry with the original messageId and inserts one user message", async () => {
    await withExampleAgent(async (harness) => {
      const { agent, sessionId, updates, send } = harness;

      const first = await send("key-a");
      // A retry while the work is running inserts nothing.
      await expect(send("key-a")).resolves.toEqual(first);
      await finishTurn(harness, 0);
      // A retry after the work ended starts no second round of work.
      await expect(send("key-a")).resolves.toEqual(first);

      // The key lasts as long as the message, also across close and resume.
      await agent.request(v2.methods.agent.session.close, { sessionId });
      const replayStart = updates.length;
      await agent.request(v2.methods.agent.session.resume, {
        sessionId,
        cwd,
        replayFrom: { type: "start" },
      });
      expect(userMessageIds(updates.slice(replayStart))).toEqual([
        first.messageId,
      ]);
      await expect(send("key-a")).resolves.toEqual(first);

      // A new key is a new submission. It is inserted right away, because
      // no retry started work of its own, and only the two inserted prompts
      // asked for permission.
      const second = await send("key-b");
      expect(second.messageId).not.toBe(first.messageId);
      await finishTurn(harness, 1);
      expect(harness.permissions).toHaveLength(2);
      // The first message was sent live and once more in the replay.
      expect(userMessageIds(updates)).toEqual([
        first.messageId,
        first.messageId,
        second.messageId,
      ]);
    });
  }, 30_000);

  it("answers a retry of a held prompt with the first request's outcome", async () => {
    await withExampleAgent(async (harness) => {
      const { updates, send } = harness;

      const first = await send("key-a");
      // The turn is running, so the next prompt is held. Its retry is not
      // held a second time.
      const held = send("key-b");
      const retry = send("key-b");
      await finishTurn(harness, 0);

      const heldResponse = await held;
      await expect(retry).resolves.toEqual(heldResponse);
      expect(heldResponse.messageId).not.toBe(first.messageId);
      await finishTurn(harness, 1);
      expect(idleStopReasons(updates)).toEqual(["end_turn", "end_turn"]);
      expect(userMessageIds(updates)).toEqual([
        first.messageId,
        heldResponse.messageId,
      ]);
      // An inserted prompt keeps its key.
      await expect(send("key-b")).resolves.toEqual(heldResponse);
    });
  }, 30_000);

  it("leaves a key unused when its prompt is not inserted", async () => {
    await withExampleAgent(async (harness) => {
      const { agent, sessionId, updates, send } = harness;
      const cancelled = { code: -32800 };

      const first = await send("key-a");
      // The turn now waits for its permission request to be answered.
      await until(() => harness.permissions.length === 1, 10_000);

      // `$/cancel_request` for one request with the key withdraws the held
      // prompt, and every pending request for the key gets `-32800`.
      const withdraw = new AbortController();
      const held = send("key-b");
      const retry = send("key-b", { cancellationSignal: withdraw.signal });
      const settled = Promise.allSettled([held, retry]);
      withdraw.abort();
      await expect(held).rejects.toMatchObject(cancelled);
      await expect(retry).rejects.toMatchObject(cancelled);
      await settled;

      // `session/cancel` drops a prompt that is held again under the key. It
      // also makes the agent cancel the pending permission request.
      const heldAgain = send("key-b");
      const retryAgain = send("key-b");
      const settledAgain = Promise.allSettled([heldAgain, retryAgain]);
      await agent.notify(v2.methods.agent.session.cancel, { sessionId });
      await expect(heldAgain).rejects.toMatchObject(cancelled);
      await expect(retryAgain).rejects.toMatchObject(cancelled);
      await settledAgain;
      await until(() => idleStopReasons(updates).length === 1, 10_000);
      expect(idleStopReasons(updates)).toEqual(["cancelled"]);

      // The key was never recorded, so the same prompt is inserted now.
      const inserted = await send("key-b");
      expect(inserted.messageId).not.toBe(first.messageId);
      await finishTurn(harness, 1);
      expect(idleStopReasons(updates)).toEqual(["cancelled", "end_turn"]);
      expect(userMessageIds(updates)).toEqual([
        first.messageId,
        inserted.messageId,
      ]);
    });
  }, 30_000);
});

describe("dual-version example agent: v2 permission outcomes", () => {
  it("does not run the tool unless an offered allow option was selected", async () => {
    await withExampleAgent(async (harness) => {
      const { updates, permissions, send } = harness;
      const answer = async (
        key: string,
        respond: (
          pending: PromiseWithResolvers<v2.RequestPermissionResponse>,
        ) => void,
      ) => {
        const asked = permissions.length;
        const idles = idleStopReasons(updates).length;
        await send(key);
        await until(() => permissions.length > asked, 10_000);
        respond(permissions[asked]);
        await until(() => idleStopReasons(updates).length > idles, 10_000);
      };
      const select = (optionId: string): v2.RequestPermissionResponse => ({
        outcome: { outcome: "selected", optionId },
      });

      // Selecting the `reject_once` option denies the operation.
      await answer("key-a", (pending) => pending.resolve(select("reject")));
      // An option the agent did not offer is not approval.
      await answer("key-b", (pending) => pending.resolve(select("allow-all")));
      // An error response is not approval either. The work ends with it.
      await answer("key-c", (pending) =>
        pending.reject(v2.RequestError.internalError()),
      );
      await answer("key-d", (pending) => pending.resolve(allow));

      expect(toolCallStatuses(updates)).toEqual([
        "cancelled",
        "cancelled",
        "cancelled",
        "completed",
      ]);
      expect(idleStopReasons(updates)).toEqual([
        "end_turn",
        "end_turn",
        "error",
        "end_turn",
      ]);
    });
  }, 30_000);
});

describe("dual-version example agent: v2 cancellation", () => {
  it("starts a prompt sent after session/cancel only once the cancelled work is idle", async () => {
    await withExampleAgent(async (harness) => {
      const { agent, sessionId, updates, send } = harness;

      const first = await send("key-a");
      await until(() => harness.permissions.length === 1, 10_000);

      // The prompt is sent right behind the cancellation, so the agent can
      // read both at once. `session/cancel` does not cover a prompt that
      // follows it, so the prompt is not rejected.
      void agent.notify(v2.methods.agent.session.cancel, { sessionId });
      const second = await send("key-b");
      expect(second.messageId).not.toBe(first.messageId);
      await until(() => idleStopReasons(updates).length === 1, 10_000);
      await finishTurn(harness, 1);

      expect(idleStopReasons(updates)).toEqual(["cancelled", "end_turn"]);
      // The cancelled work reported its final updates and `idle` before the
      // second prompt's work started.
      const cancelledIdle = updates.findIndex(
        (update) =>
          v2.SessionUpdate.isStateUpdate(update) &&
          v2.StateUpdate.isIdle(update) &&
          update.stopReason === "cancelled",
      );
      const secondMessage = updates.findIndex(
        (update) =>
          v2.SessionUpdate.isUserMessage(update) &&
          update.messageId === second.messageId,
      );
      expect(cancelledIdle).toBeGreaterThan(-1);
      expect(secondMessage).toBeGreaterThan(cancelledIdle);
      expect(toolCallStatuses(updates.slice(0, cancelledIdle))).toEqual([
        "cancelled",
      ]);
      expect(
        updates
          .slice(cancelledIdle + 1)
          .filter(v2.SessionUpdate.isStateUpdate)
          .map((update) => update.state),
      ).toEqual(["running", "requires_action", "running", "idle"]);
    });
  }, 30_000);

  it("does not insert a prompt that arrives while the session is closing", async () => {
    await withExampleAgent(async (harness) => {
      const { agent, sessionId, updates, send } = harness;

      const first = await send("key-a");
      await until(() => harness.permissions.length === 1, 10_000);

      // The prompt is sent right after `session/close`, so it can arrive
      // while the session's work is still being cancelled.
      const closed = agent.request(v2.methods.agent.session.close, {
        sessionId,
      });
      const late = send("key-b");
      const settled = Promise.allSettled([late]);
      await closed;
      await expect(late).rejects.toMatchObject({ code: -32002 });
      await settled;
      await until(() => idleStopReasons(updates).length === 1, 10_000);

      // No work starts for the closed session, so no update follows.
      const received = updates.length;
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(updates).toHaveLength(received);
      expect(idleStopReasons(updates)).toEqual(["cancelled"]);
      expect(userMessageIds(updates)).toEqual([first.messageId]);
      expect(harness.permissions).toHaveLength(1);
    });
  }, 30_000);
});
