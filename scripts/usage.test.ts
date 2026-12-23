import assert from "node:assert/strict";
import { createServer as createHttpServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createUsageRecorder, isBot, outcomeOf, type UsageEvent } from "../src/telemetry/usage.js";

const CALL: UsageEvent = { tool: "list_projects", outcome: "ok", durationMs: 12, client: "openai-mcp/1.0.0" };

test("bots are recognised from the user agents seen in production", () => {
  for (const ua of [
    "FixterMonitoring/1.0 (+https://fixter.dev)",
    "mcpbeat/0.1 (+https://mcpbeat.com/bot/; liveness check)",
    "HostedMCPBot/1.0 (+https://hostedmcp.org/bot)",
    "Glama/1.0 (+https://glama.ai/bot)",
    "rokmcp-collector/0.2 (+https://rokmcp.com/bot)",
    "alalanet-prober/1.0 (+https://alalanet.com/prober)",
    "SentinelOracle/0.1 (+https://glimind.com/opt-out; liveness-only)",
  ]) {
    assert.equal(isBot(ua), true, ua);
  }
});

test("real apps are never taken for bots", () => {
  for (const ua of [
    "openai-mcp/1.0.0",
    "openai-mcp/1.0.0 (Codex)",
    "claude-code/2.1.355 (claude-desktop, agent-sdk/0.3.355)",
    "Claude-User",
    "python-httpx/0.29.0",
    "dreambooth-booth-tool",
    "unknown",
  ]) {
    assert.equal(isBot(ua), false, ua);
  }
});

test("outcomeOf: success, refusal, protocol error and failed background work", () => {
  assert.deepEqual(outcomeOf({ result: { content: [] } }), { outcome: "ok" });
  assert.deepEqual(outcomeOf({ result: { isError: true, _meta: { status: 403 } } }), {
    outcome: "error",
    status: 403,
  });
  assert.deepEqual(outcomeOf({ error: { code: -32602, message: "bad" } }), { outcome: "error" });
  assert.deepEqual(
    outcomeOf({ result: { structuredContent: { state: "failed", kind: "booth-draft" } } }),
    { outcome: "error", jobState: "failed", jobKind: "booth-draft" },
  );
  assert.deepEqual(outcomeOf({ result: { structuredContent: { state: "done", kind: "booth" } } }), {
    outcome: "ok",
    jobState: "done",
    jobKind: "booth",
  });
});

test("outcomeOf keeps free text out of the job fields", () => {
  const out = outcomeOf({
    result: { structuredContent: { state: "Wedding of Rina & Budi", kind: "x" } },
  });
  assert.equal(out.jobState, undefined);
});

test("nothing is sent without a secret, for a bot, or as an unclean tool name", async () => {
  const sent: string[] = [];
  const fake = (async (_url: unknown, init: RequestInit) => {
    sent.push(String(init.body));
    return new Response("{}");
  }) as typeof fetch;

  createUsageRecorder({ apiUrl: "http://studio", usageSecret: "" }, fake).record(CALL, "t");
  assert.equal(sent.length, 0);

  const recorder = createUsageRecorder({ apiUrl: "http://studio", usageSecret: "s" }, fake);
  recorder.record({ ...CALL, client: "Glama/1.0 (+https://glama.ai/bot)" }, null);
  assert.equal(sent.length, 0);

  recorder.record({ ...CALL, tool: "Make me a booth for Rina" }, null);
  assert.equal(JSON.parse(sent[0]).tool, "unknown");
});

test("a Studio that fails or never answers does not throw", async () => {
  const boom = (async () => {
    throw new Error("down");
  }) as unknown as typeof fetch;
  createUsageRecorder({ apiUrl: "http://studio", usageSecret: "s" }, boom).record(CALL, null);
  await new Promise((r) => setTimeout(r, 10));
});

// ── The real server, against a stand-in Studio ──

interface Received {
  secret: unknown;
  auth: unknown;
  body: Record<string, unknown>;
}

async function readBody(req: IncomingMessage): Promise<string> {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  return raw;
}

test("the running server reports each tool call on both HTTP paths", { timeout: 40_000 }, async () => {
  const received: Received[] = [];
  const studio = createHttpServer(async (req, res) => {
    const raw = await readBody(req);
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/mcp-usage") {
      received.push({
        secret: req.headers["x-mcp-usage-secret"],
        auth: req.headers.authorization,
        body: JSON.parse(raw),
      });
      res.end("{}");
      return;
    }
    res.statusCode = 403;
    res.end(JSON.stringify({ error: "no" }));
  });
  await new Promise<void>((r) => studio.listen(0, "127.0.0.1", r));
  const studioPort = (studio.address() as AddressInfo).port;
  const port = 18000 + Math.floor(Math.random() * 2000);
  const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts", "--http"], {
    env: {
      ...process.env,
      PORT: String(port),
      ALLOWED_HOSTS: "",
      DREAMBOOTH_API_URL: `http://127.0.0.1:${studioPort}`,
      MCP_USAGE_SECRET: "test-secret",
    },
    stdio: "ignore",
  });

  const url = `http://127.0.0.1:${port}/mcp`;
  const post = (name: string, headers: Record<string, string> = {}, args: object = {}) =>
    fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "user-agent": "openai-mcp/1.0.0",
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } }),
    });
  const until = async (n: number) => {
    for (let i = 0; i < 100 && received.length < n; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(received.length, n);
    return received[n - 1];
  };

  try {
    let up = false;
    for (let i = 0; i < 150 && !up; i++) {
      up = await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok, () => false);
      if (!up) await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(up, "server did not start");

    // Stateless, signed in: the way ChatGPT calls.
    assert.equal((await post("list_projects", { authorization: "Bearer op-token" })).status, 200);
    const signedIn = await until(1);
    assert.equal(signedIn.secret, "test-secret");
    assert.equal(signedIn.auth, "Bearer op-token");
    assert.equal(signedIn.body.tool, "list_projects");
    assert.equal(signedIn.body.outcome, "error");
    assert.equal(signedIn.body.status, 403);
    assert.equal(signedIn.body.client, "openai-mcp/1.0.0");

    // No token: turned away before any transport exists.
    assert.equal((await post("start_booth", {}, { prompt: "Wedding of Rina" })).status, 401);
    const refused = await until(2);
    assert.equal(refused.body.outcome, "sign_in_required");
    assert.equal(refused.auth, undefined);

    // Arguments the SDK rejects before the handler runs, which hold a prompt.
    await post("search_docs", {}, { query: 42, note: "Wedding of Rina" });
    const invalid = await until(3);
    assert.equal(invalid.body.tool, "search_docs");
    assert.equal(invalid.body.outcome, "error");

    // A bot leaves nothing.
    await post("connection_status", { "user-agent": "Glama/1.0 (+https://glama.ai/bot)" });

    // Session path, the way Claude calls.
    const client = new Client({ name: "session-client", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(url)));
    await client.callTool({ name: "connection_status", arguments: {} });
    const session = await until(4);
    assert.equal(session.body.tool, "connection_status");
    assert.equal(session.body.outcome, "ok");
    await client.close();

    assert.ok(!JSON.stringify(received).includes("Rina"), "a prompt reached the usage log");
  } finally {
    child.kill();
    studio.closeAllConnections();
    studio.close();
  }
});
