#!/usr/bin/env node
/**
 * Quotas: an agent that reports its usage limits and a client that shows them.
 *
 * Run with `npx tsx src/examples/quota.ts`. Both sides run in this process.
 *
 * Quotas are unstable. Package consumers import them from
 * `@agentclientprotocol/sdk/unstable`. ACP v2 has the same method, notification
 * and types.
 */
import * as acp from "../v1/unstable/acp.js";

const RESETS_AT = "2026-10-06T18:00:00Z";

// A real agent takes this from its provider. Keeping one current value for both
// messages means `quota/status` never returns older data than the last
// `quota/status_update`.
let usedPercent = 40;

function currentQuota(): acp.QuotaStatusResponse {
  const exceeded = usedPercent >= 100;
  return {
    pools: [
      {
        poolId: "plan",
        label: "Plan usage",
        state: exceeded ? "exhausted" : "available",
        meters: [
          {
            meterId: "five_hour",
            label: "5-hour limit",
            usedPercent,
            window: "PT5H",
            resetsAt: RESETS_AT,
            status: exceeded ? "exceeded" : "ok",
          },
        ],
      },
    ],
  };
}

const agentApp = acp
  .agent({ name: "quota-example-agent" })
  .onRequest(acp.methods.agent.initialize, () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: { quota: {} },
  }))
  .onRequest(acp.methods.agent.quota.status, () => currentQuota())
  .onRequest(acp.methods.agent.session.new, () => ({
    sessionId: crypto.randomUUID(),
  }))
  .onRequest(acp.methods.agent.session.prompt, async ({ client }) => {
    if (usedPercent >= 100) {
      // The IDs match the snapshot that the last update sent.
      throw new acp.RequestError(-32003, "5-hour limit reached", {
        poolId: "plan",
        meterId: "five_hour",
        resetsAt: RESETS_AT,
      });
    }
    usedPercent += 30;
    await client.notify(acp.methods.client.quota.statusUpdate, currentQuota());
    return { stopReason: "end_turn" };
  });

/** Every snapshot is complete, so the client shows it as it is. */
function showQuota(source: string, { pools }: acp.QuotaStatusResponse) {
  console.log(`[client] ${source}`);
  for (const pool of pools) {
    console.log(`  ${pool.label ?? pool.poolId}: ${pool.state ?? "unknown"}`);
    for (const meter of pool.meters) {
      // An omitted value is not zero. It means the agent did not report it.
      const used =
        meter.usedPercent == null ? "not reported" : `${meter.usedPercent}%`;
      const reset = meter.resetsAt ? `, resets at ${meter.resetsAt}` : "";
      console.log(`    ${meter.label ?? meter.meterId}: ${used}${reset}`);
    }
  }
}

await acp
  .client({ name: "quota-example-client" })
  .onNotification(acp.methods.client.quota.statusUpdate, ({ params }) =>
    showQuota("quota/status_update", params),
  )
  .connectWith(agentApp, async (agent) => {
    const { agentCapabilities } = await agent.request(
      acp.methods.agent.initialize,
      { protocolVersion: acp.PROTOCOL_VERSION },
    );
    // Only call `quota/status` when the agent advertises `quota`.
    if (agentCapabilities?.quota) {
      showQuota(
        "quota/status",
        await agent.request(acp.methods.agent.quota.status, {}),
      );
    }

    const { sessionId } = await agent.request(acp.methods.agent.session.new, {
      cwd: process.cwd(),
      mcpServers: [],
    });
    // The third prompt fails, because the second one reaches the limit.
    for (const text of ["First", "Second", "Third"]) {
      try {
        const { stopReason } = await agent.request(
          acp.methods.agent.session.prompt,
          { sessionId, prompt: [{ type: "text", text }] },
        );
        console.log(`[client] ${text} prompt: ${stopReason}`);
      } catch (error) {
        if (!(error instanceof acp.RequestError) || error.code !== -32003) {
          throw error;
        }
        // `data` and each of its fields are optional.
        const data = error.data as { resetsAt?: string | null } | undefined;
        console.log(
          `[client] ${text} prompt: ${error.message}` +
            (data?.resetsAt ? `, try again at ${data.resetsAt}` : ""),
        );
      }
    }
  });
