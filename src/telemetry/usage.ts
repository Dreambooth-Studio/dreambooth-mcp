import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { Config } from "../config.js";

/**
 * Which tools get used, by which app, and whether they worked.
 *
 * Until this existed nothing recorded a tool call. 119 accounts were connected
 * and none had a booth, and there was no way to tell "never asked for anything"
 * from "asked, and it failed".
 *
 * One event per tool call, sent to the Studio, which stores it (this service
 * still holds no database). What an event NEVER carries: the arguments, the
 * reply, or any error text. All three can hold what a person typed or what
 * their booth earned.
 *
 * Telemetry must not be able to hurt a tool call: nothing here is awaited by
 * one, and every failure is swallowed.
 */

export type UsageOutcome =
  | "ok"
  | "error"
  /** Refused with the 401 that starts a sign-in. */
  | "sign_in_required";

export interface UsageEvent {
  tool: string;
  outcome: UsageOutcome;
  /** The Studio's HTTP status behind an error, when there was one. */
  status?: number;
  /** For background work: running, done, failed or unknown. */
  jobState?: string;
  /** What the background work makes: generation, booth-draft or booth. */
  jobKind?: string;
  durationMs: number;
  /** The calling app, from its user agent or its MCP client name. */
  client: string;
}

export interface UsageRecorder {
  record(event: UsageEvent, token: string | null): void;
}

export const USAGE_PATH = "/api/mcp-usage";
const SEND_TIMEOUT_MS = 5000;
/** Past this many unsent events the Studio is not answering; drop new ones. */
const MAX_IN_FLIGHT = 50;

/**
 * Directory crawlers and uptime checks, which are nearly all of this server's
 * traffic. They are dropped here so they never reach the database.
 */
const BOT =
  /bot\b|probe|prober|monitor|crawler|spider|collector|liveness|scanner|catalog|uptime|mcpbeat|glama|incremental|oracle/i;

export function isBot(client: string): boolean {
  return BOT.test(client);
}

/** A caller chooses this string, so keep only what a tool name can contain. */
function cleanToolName(name: unknown): string {
  return typeof name === "string" && /^[a-z][a-z_]{0,39}$/.test(name) ? name : "unknown";
}

function shortText(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-z-]{1,20}$/.test(value) ? value : undefined;
}

export function createUsageRecorder(
  config: Pick<Config, "apiUrl" | "usageSecret">,
  send: typeof fetch = fetch,
): UsageRecorder {
  let inFlight = 0;
  let lastWarnedAt = 0;

  const warn = (reason: string) => {
    if (Date.now() - lastWarnedAt < 60_000) return;
    lastWarnedAt = Date.now();
    console.error(JSON.stringify({ msg: "usage event not stored", reason }));
  };

  return {
    record(event, token) {
      const client = event.client.slice(0, 120);
      if (isBot(client)) return;

      const row = { ...event, tool: cleanToolName(event.tool), client };
      // The log line is the fallback record. It names no account.
      console.log(JSON.stringify({ msg: "tool call", ...row, signedIn: token !== null }));

      if (!config.usageSecret) return;
      if (inFlight >= MAX_IN_FLIGHT) return warn("too many unsent events");

      inFlight++;
      void (async () => {
        try {
          const res = await send(config.apiUrl + USAGE_PATH, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-mcp-usage-secret": config.usageSecret,
              // Says whose call it was. The Studio reads the account from it;
              // this service cannot, and does not need to.
              ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
            body: JSON.stringify(row),
            signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
          });
          if (!res.ok) warn(`HTTP ${res.status}`);
        } catch (err) {
          warn(err instanceof Error ? err.name : "unknown");
        } finally {
          inFlight--;
        }
      })();
    },
  };
}

/** Reads the outcome out of a JSON-RPC reply to `tools/call`. */
export function outcomeOf(
  reply: unknown,
): Pick<UsageEvent, "outcome" | "status" | "jobState" | "jobKind"> {
  const { result, error } = (reply ?? {}) as {
    result?: {
      isError?: unknown;
      _meta?: { status?: unknown };
      structuredContent?: { state?: unknown; kind?: unknown };
    };
    error?: unknown;
  };
  if (error || !result) return { outcome: "error" };

  const status = result._meta?.status;
  const jobState = shortText(result.structuredContent?.state);
  return {
    // A failed job is reported by a check_generation call that itself worked,
    // but to the person asking it is a failure.
    outcome: result.isError === true || jobState === "failed" ? "error" : "ok",
    ...(typeof status === "number" && status > 0 ? { status } : {}),
    ...(jobState ? { jobState } : {}),
    ...(jobState ? { jobKind: shortText(result.structuredContent?.kind) } : {}),
  };
}

/**
 * Watches one connected transport and records every tool call that passes.
 *
 * At the transport rather than around each handler because the SDK answers
 * some calls without running a handler: arguments that fail the schema, and
 * tools that do not exist. An assistant that keeps sending bad arguments is
 * exactly the kind of failure this is here to show.
 *
 * Call it AFTER `server.connect(transport)`, which is what installs the
 * `onmessage` this wraps.
 */
export function observeToolCalls(
  transport: Transport,
  recorder: UsageRecorder,
  context: { client: () => string; token: () => string | null },
): void {
  const started = new Map<string | number, { tool: string; at: number }>();
  let clientName = "";

  const onmessage = transport.onmessage;
  transport.onmessage = (message, extra) => {
    const request = message as {
      id?: string | number;
      method?: string;
      params?: { name?: unknown; clientInfo?: { name?: unknown } };
    };
    if (request.method === "initialize" && typeof request.params?.clientInfo?.name === "string") {
      clientName = request.params.clientInfo.name;
    }
    if (request.method === "tools/call" && request.id !== undefined) {
      started.set(request.id, { tool: cleanToolName(request.params?.name), at: Date.now() });
    }
    onmessage?.(message, extra);
  };

  const send = transport.send.bind(transport);
  transport.send = (message, options) => {
    const id = (message as { id?: string | number }).id;
    const call = id === undefined ? undefined : started.get(id);
    if (call && ("result" in message || "error" in message)) {
      started.delete(id!);
      recorder.record(
        {
          tool: call.tool,
          ...outcomeOf(message),
          durationMs: Date.now() - call.at,
          client: context.client() || clientName || "unknown",
        },
        context.token(),
      );
    }
    return send(message, options);
  };
}
