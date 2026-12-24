import crypto from "node:crypto";
import type { Config } from "./config.js";
import { log } from "./log.js";

// The MCP server is thin: every tool call proxies to the Returnolio frontend
// gateway, forwarding the user's bearer token and a service-HMAC header. The
// gateway is authoritative (live plan re-check, rate limits, result caps,
// disclaimer). We just pass its JSON straight through to the model.

/** Who is calling, as far as the log needs to know. Ids only. */
export interface Caller {
  current: string;
  userId?: string;
  clientId?: string;
}

/** A change request: a JSON body sent with POST. Reads never pass this. */
export interface GatewayWrite {
  method: "POST";
  body: Record<string, unknown>;
}

export type GatewayCall = (
  endpoint: string,
  caller: Caller,
  params: Record<string, string | undefined>,
  tool: string,
  write?: GatewayWrite,
) => Promise<string>;

export function createGateway(
  config: Pick<Config, "frontendUrl" | "serviceSecret">,
  fetchImpl: typeof fetch = fetch,
): GatewayCall {
  // loadConfig refuses to start without the secret. This repeats the check
  // for any other caller: an unsigned gateway call is never sent.
  if (!config.serviceSecret) throw new Error("gateway: MCP_SERVICE_SECRET is required");

  /** v1: path only. Kept for a web app that has not been updated yet;
   *  the updated web app accepts it only inside the transition window. */
  function signServiceHeader(path: string, ts: string): string {
    const sig = crypto.createHmac("sha256", config.serviceSecret).update(`${ts}:${path}`).digest("hex");
    return `${ts}.${sig}`;
  }

  return async function callGateway(endpoint, caller, params, tool, write) {
    const path = `/api/mcp/data/${endpoint}`;
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v != null && v !== "") qs.set(k, v);
    }
    const url = `${config.frontendUrl}${path}${qs.toString() ? `?${qs.toString()}` : ""}`;
    const who = { userId: caller.userId, clientId: caller.clientId, tool };
    const started = Date.now();
    // The body is turned into text ONCE: the same text is signed and sent, byte for byte.
    const bodyText = write ? JSON.stringify(write.body) : undefined;

    try {
      const ts = String(Date.now());
      const res = await fetchImpl(url, {
        // The v2 signature covers the exact body text too (a sixth line, its sha256), so a captured
        // signed request cannot carry another change. v1 (path only) is sent as before.
        ...(write ? { method: write.method, body: bodyText } : {}),
        headers: {
          authorization: `Bearer ${caller.current}`,
          ...(write ? { "content-type": "application/json" } : {}),
          "x-mcp-service": signServiceHeader(path, ts),
          "x-mcp-service-v2": signServiceHeaderV2(config.serviceSecret, path, qs, caller.current, ts, bodyText),
        },
      });
      const text = await res.text();
      const ms = Date.now() - started;
      if (!res.ok) {
        // Log every refusal. The gateway does not write token-level 401s to
        // mcp_calls (it has no trustworthy user id at that point), so before
        // this line an expired forwarded token produced no record anywhere:
        // the admin dashboard showed no denials, the call log showed no calls,
        // and the only symptom was the user being asked to re-authenticate.
        // Silence was the reason that bug survived a week. Only the gateway's
        // error code is logged, not its body.
        log("warn", "tool_call", { ...who, status: res.status, error: errorCode(text), ms });
        return `Error ${res.status}: ${safeErrorBody(res.status, text)}`;
      }
      log("info", "tool_call", { ...who, status: res.status, ms });
      return text;
    } catch (err) {
      // The detail (address, errno) goes to the log; the caller learns only
      // that the data service could not be reached.
      log("error", "tool_call", {
        ...who,
        status: 0,
        error: err instanceof Error ? `${err.name}: ${err.message}` : "unknown",
        cause: err instanceof Error && err.cause instanceof Error ? err.cause.message : undefined,
        ms: Date.now() - started,
      });
      return "Error: could not reach Returnolio. Please try again in a moment.";
    }
  };
}

/**
 * True for the text `callGateway` returns when the call failed (`Error 403: ...`
 * or `Error: could not reach ...`). A successful answer is the gateway's JSON, so
 * it starts with `{` and can never match. The client gets `isError: true` for
 * these, so it does not present a refusal as data.
 */
export function isGatewayError(text: string): boolean {
  return /^Error( \d{3})?: /.test(text);
}

const ERROR_CODES = [
  "not_found", "entitlement_required", "allowance_exceeded", "data_unavailable", "insufficient_scope",
  "invalid_input", "rate_limited", "unauthenticated", "service_unavailable",
] as const;
type ErrorCode = (typeof ERROR_CODES)[number];

/** The only keys the web app's typed answers carry (webapp mcpError and its callers). */
const ERROR_KEYS = ["error", "error_code", "next_step", "max_rows", "max_tickers", "received", "scope_needed", "allowed", "retry_after_seconds", "reason", "change_id"];

/** Words a client may read for each class when the gateway's own text does not pass. */
const FIXED_WORD: Record<ErrorCode, string> = {
  not_found: "not_found",
  entitlement_required: "paid_plan_required",
  allowance_exceeded: "allowance_exceeded",
  data_unavailable: "data_unavailable",
  insufficient_scope: "insufficient_scope",
  invalid_input: "invalid_input",
  rate_limited: "rate_limited",
  unauthenticated: "unauthenticated",
  service_unavailable: "service_unavailable",
};

// Text that looks like an internal: a path, a stack frame, a host:port or IP, a socket/db error name, a newline.
const INTERNAL = /(^|[\s(])\/[\w.-]+\/|\bat\s+\S+\s*\(|\bat\s+\/|\bnode_modules\b|\bECONN\w*|\bETIMEDOUT\b|\bENOTFOUND\b|\b\d{1,3}(\.\d{1,3}){3}\b|:\d{2,5}\b|\bpg_|\bpostgres|\b(SELECT|INSERT|UPDATE|DELETE|DROP|ALTER)\s|\brelation\b|\bconstraint\b|\bgetaddrinfo\b|\bEAI_\w+|\beyJ[\w-]{10,}|\b[\w-]+\.(internal|local|lan|svc)\b|[\r\n]|\.(js|ts|mjs):\d+/i;

// A UTC timestamp is not an internal: without this the port rule drops the ":40" of the reset time,
// and with it the whole allowance message. Only a complete ISO timestamp is set aside, nothing looser.
const UTC_TIME = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z(?![\w:.\/])/g;

function cleanText(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 && v.length <= 600 && !INTERNAL.test(v.replace(UTC_TIME, "")) ? v : null;
}

/**
 * What the client may read of a refused call. Only the web app's own typed answer passes:
 * a JSON object whose `error_code` is one of the nine classes. A NEW object is built from a
 * fixed list of keys (anything else is dropped), every text is checked for internals, and an
 * `error` text that fails falls back to a fixed word for its class. A body that is not such
 * an answer (an HTML page, a proxy message, a stack trace, an empty body) becomes a fixed
 * typed error from the HTTP status. No internal detail reaches the model.
 */
export function safeErrorBody(status: number, text: string): string {
  try {
    const j = JSON.parse(text) as Record<string, unknown>;
    if (j && typeof j === "object" && !Array.isArray(j) && text.length <= 8000 && (ERROR_CODES as readonly string[]).includes(j.error_code as string)) {
      const code = j.error_code as ErrorCode;
      const out: Record<string, unknown> = {};
      for (const k of ERROR_KEYS) {
        const v = j[k];
        if (v === undefined || v === null) continue;
        if (typeof v === "number" || typeof v === "boolean") out[k] = v;
        else if (typeof v === "string") {
          const c = cleanText(v);
          if (c !== null) out[k] = c;
        } else if (Array.isArray(v) && v.length <= 20 && v.every((x) => typeof x === "string" && cleanText(x) !== null)) out[k] = v;
      }
      out.error = typeof out.error === "string" ? out.error : FIXED_WORD[code];
      out.error_code = code;
      return JSON.stringify(out);
    }
  } catch {
    // not JSON
  }
  const code: ErrorCode = status === 401 ? "unauthenticated" : status === 429 ? "rate_limited" : "service_unavailable";
  return JSON.stringify({ error: FIXED_WORD[code], error_code: code });
}

/** The `error` field of a gateway JSON answer, or a fixed word if there is none. */
function errorCode(text: string): string {
  try {
    const j = JSON.parse(text) as { error?: unknown };
    if (typeof j.error === "string" && /^[a-z0-9_]{1,64}$/i.test(j.error)) return j.error;
  } catch {
    // not JSON
  }
  return "unparsed";
}

/**
 * Service signature v2 (2026-09-28). v1 signed only the
 * timestamp and the path, so a captured header could be replayed for five
 * minutes with another query string or another user's token. v2 signs
 *   "v2\n<ts>\n<path>\n<canonical query>\n<sha256 hex of the bearer token>"
 * A call with a body (a change, POST) adds a sixth line, the sha256 hex of the exact body text
 * The gateway picks the form by the request's method.
 * The canonical query is the parameters sorted by name, then value, and
 * re-encoded with URLSearchParams. The web app's src/lib/mcp/service-hmac.ts
 * builds the identical string; the shared test vector in
 * test/gateway-v2.test.mjs is in that repo's tests too. Change both together.
 */
export function canonicalQuery(params: URLSearchParams): string {
  const pairs = [...params.entries()].sort(([ak, av], [bk, bv]) =>
    ak < bk ? -1 : ak > bk ? 1 : av < bv ? -1 : av > bv ? 1 : 0,
  );
  return new URLSearchParams(pairs).toString();
}

export function signServiceHeaderV2(
  secret: string,
  path: string,
  params: URLSearchParams,
  bearer: string,
  ts: string,
  body?: string,
): string {
  const tokenHash = crypto.createHash("sha256").update(bearer).digest("hex");
  const lines = ["v2", ts, path, canonicalQuery(params), tokenHash];
  if (body !== undefined) lines.push(crypto.createHash("sha256").update(body, "utf8").digest("hex"));
  const payload = lines.join("\n");
  return `${ts}.${crypto.createHmac("sha256", secret).update(payload).digest("hex")}`;
}
