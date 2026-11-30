import { spawn } from "node:child_process";
import { once } from "node:events";
import net from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const repoPath = fileURLToPath(new URL("../", import.meta.url));

async function getAvailablePort() {
  const probe = net.createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  if (!address || typeof address === "string") throw new Error("Could not allocate a test port");
  probe.close();
  await once(probe, "close");
  return address.port;
}

function run(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
    child.once("error", reject);
    child.once("exit", (code) => resolve({ code, output }));
  });
}

const port = await getAvailablePort();
const baseUrl = `http://127.0.0.1:${port}`;
const server = spawn(process.execPath, ["--experimental-strip-types", "server.ts"], {
  cwd: repoPath,
  env: { ...process.env, PORT: String(port), WF_CLEAN_BOOT_TEST: "1", WF_OFFLINE_TEST: "1" },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverOutput = "";
server.stdout.setEncoding("utf8").on("data", (chunk) => { serverOutput += chunk; });
server.stderr.setEncoding("utf8").on("data", (chunk) => { serverOutput += chunk; });

try {
  let ready = false;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (server.exitCode !== null) throw new Error(`Server exited before readiness.\n${serverOutput}`);
    try {
      const response = await fetch(`${baseUrl}/api/state`);
      if (response.ok) {
        ready = true;
        break;
      }
    } catch {
      // The listener may not be ready yet.
    }
    await delay(250);
  }
  if (!ready) throw new Error(`Server did not become ready.\n${serverOutput}`);

  const result = await run(process.execPath, ["--experimental-strip-types", "tests/api-e2e.test.ts"], {
    cwd: repoPath,
    env: { ...process.env, WORLD_FORGE_BASE_URL: baseUrl },
  });
  process.stdout.write(result.output);
  if (result.code !== 0) process.exitCode = result.code ?? 1;
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  if (server.exitCode === null) {
    const serverExit = once(server, "exit").catch(() => {});
    server.kill();
    await serverExit;
  }
}
