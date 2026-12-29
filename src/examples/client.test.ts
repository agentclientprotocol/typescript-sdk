import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("retries invalid permission choices without accumulating stdin listeners", async () => {
  const clientPath = fileURLToPath(new URL("./client.ts", import.meta.url));
  const child = spawn(process.execPath, ["--import", "tsx", clientPath], {
    timeout: 20_000,
  });

  // Exceed Node's default limit of ten listeners before selecting "Skip".
  const retries = 11;
  let prompts = 0;
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    stdout += chunk;
    if (stdout.endsWith("Choose an option: ")) {
      prompts++;
      child.stdin.write(prompts <= retries ? "invalid\n" : "2\n");
    }
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
  });

  const [exitCode] = await once(child, "close");
  expect(exitCode).toBe(0);
  expect(prompts).toBe(retries + 1);
  expect(stdout).toContain("Agent completed with: end_turn");
  expect(stderr).not.toContain("MaxListenersExceededWarning");
}, 30_000);
