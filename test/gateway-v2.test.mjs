// Service signature v2: the query string and the token are signed too
// (2026-09-28). The web app verifies it in
// src/lib/mcp/service-hmac.ts; the vector below is in that repo's
// service-hmac.test.ts as well, so the two implementations cannot drift.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { canonicalQuery, createGateway, signServiceHeaderV2 } from "../dist/gateway.js";
import { setLogSink } from "../dist/log.js";

setLogSink(() => {});
const SECRET = "s".repeat(64);
const TOKEN = "header.payload.signature";

test("the shared vector", () => {
  const params = new URLSearchParams({ sector: "Tech & Media", min_score: "70" });
  assert.equal(canonicalQuery(params), "min_score=70&sector=Tech+%26+Media");
  assert.equal(
    signServiceHeaderV2(SECRET, "/api/mcp/data/screen", params, TOKEN, "1759000000000"),
    "1759000000000.6499e447a6bcf8b2a5210794831096c93afd0f86c13673e17a6b328eb3b122d5",
  );
});

test("the shared POST vector (the body's sha256 is the sixth line); the webapp's service-hmac.test.ts carries the same one", () => {
  const body = '{"kind":"add_to_watchlist","ticker":"MSFT","idempotency_key":"retry-safe-id-one"}';
  assert.equal(
    signServiceHeaderV2(SECRET, "/api/mcp/data/changes", new URLSearchParams(), TOKEN, "1759000000000", body),
    "1759000000000.e99387f5d73c522fe253a147cb31c0ae4a3cad28c21d6cc0a6a37602375746fe",
  );
  // the body line is what changes it: the same call signed as a read is another value
  assert.notEqual(
    signServiceHeaderV2(SECRET, "/api/mcp/data/changes", new URLSearchParams(), TOKEN, "1759000000000"),
    signServiceHeaderV2(SECRET, "/api/mcp/data/changes", new URLSearchParams(), TOKEN, "1759000000000", body),
  );
  assert.notEqual(
    signServiceHeaderV2(SECRET, "/api/mcp/data/changes", new URLSearchParams(), TOKEN, "1759000000000", ""),
    signServiceHeaderV2(SECRET, "/api/mcp/data/changes", new URLSearchParams(), TOKEN, "1759000000000"),
  );
});

/** What the web app computes for a request it received. */
function expected(url, token, ts) {
  const u = new URL(url);
  return signServiceHeaderV2(SECRET, u.pathname, u.searchParams, token, ts);
}

test("every gateway call carries a v2 signature over exactly what it sent", async () => {
  let seen;
  const call = createGateway({ frontendUrl: "http://gw", serviceSecret: SECRET }, async (url, init) => {
    seen = { url, headers: init.headers };
    return new Response("{}", { status: 200 });
  });
  await call("screen", { current: TOKEN, userId: "7" }, { sector: "Tech & Media", min_score: "70", empty: "" }, "screen_stocks");
  const v2 = seen.headers["x-mcp-service-v2"];
  const ts = v2.split(".")[0];
  assert.equal(v2, expected(seen.url, TOKEN, ts));
  assert.equal(seen.headers["x-mcp-service"].split(".")[0], ts, "v1 and v2 share one timestamp");
});

test("the v2 signature does not survive a tampered query, another token or another path", async () => {
  let seen;
  const call = createGateway({ frontendUrl: "http://gw", serviceSecret: SECRET }, async (url, init) => {
    seen = { url, headers: init.headers };
    return new Response("{}", { status: 200 });
  });
  await call("score", { current: TOKEN }, { ticker: "NVDA" }, "get_stock_score");
  const v2 = seen.headers["x-mcp-service-v2"];
  const ts = v2.split(".")[0];
  assert.notEqual(v2, expected("http://gw/api/mcp/data/score?ticker=AAPL", TOKEN, ts));
  assert.notEqual(v2, expected("http://gw/api/mcp/data/score?ticker=NVDA&x=1", TOKEN, ts));
  assert.notEqual(v2, expected("http://gw/api/mcp/data/score", TOKEN, ts));
  assert.notEqual(v2, expected("http://gw/api/mcp/data/score?ticker=NVDA", "other.token.x", ts));
  assert.notEqual(v2, expected("http://gw/api/mcp/data/compare?ticker=NVDA", TOKEN, ts));
  // Order and encoding of the same parameters do not matter.
  assert.equal(
    expected("http://gw/p?b=2&a=1", TOKEN, ts),
    signServiceHeaderV2(SECRET, "/p", new URLSearchParams("a=1&b=2"), TOKEN, ts),
  );
  // A plain HMAC of the v1 string is not a v2 signature.
  const v1 = crypto.createHmac("sha256", SECRET).update(`${ts}:/api/mcp/data/score`).digest("hex");
  assert.notEqual(v2, `${ts}.${v1}`);
});

// Error texts never leak internals: only the gateway's own typed answer passes.
import { safeErrorBody } from "../dist/gateway.js";

test("safeErrorBody passes a typed gateway answer and hides everything else", () => {
  const typed = '{"error":"paid_plan_required","error_code":"entitlement_required"}';
  assert.deepEqual(JSON.parse(safeErrorBody(403, typed)), JSON.parse(typed));
  // write-path sentence stays a typed invalid_input with its message
  const sentence = '{"error":"ticker is required (1 to 20 characters)","error_code":"invalid_input"}';
  assert.deepEqual(JSON.parse(safeErrorBody(400, sentence)), JSON.parse(sentence));
  const withExtras = JSON.parse(safeErrorBody(400, '{"error":"too_many_tickers","error_code":"invalid_input","max_tickers":5,"received":7,"next_step":"Send at most 5 tickers."}'));
  assert.equal(withExtras.max_tickers, 5);
  assert.equal(withExtras.next_step, "Send at most 5 tickers.");
  // extra keys are dropped
  const extra = JSON.parse(safeErrorBody(500, '{"error":"internal","error_code":"service_unavailable","stack":"Error at /app/src/db.ts:41","host":"pg.internal"}'));
  assert.deepEqual(Object.keys(extra).sort(), ["error", "error_code"]);
  // text with internals falls back to the fixed word
  const leak = safeErrorBody(500, '{"error":"db_error: connect ECONNREFUSED 10.0.0.5:5432 at /app/lib/db.js:41","error_code":"service_unavailable","next_step":"see /app/lib/db.js"}');
  assert.deepEqual(JSON.parse(leak), { error: "service_unavailable", error_code: "service_unavailable" });
  assert.doesNotMatch(leak, /ECONNREFUSED|10\.0\.0\.5|\/app\//);
  for (const t of ["getaddrinfo EAI_AGAIN pg.internal", 'relation "users" does not exist', 'duplicate key value violates unique constraint "x_pkey"', "UPDATE users SET x = 1", "token eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc", "db.local refused"]) {
    const out = JSON.parse(safeErrorBody(500, JSON.stringify({ error: t, error_code: "service_unavailable" })));
    assert.equal(out.error, "service_unavailable", t);
  }
  // no typed code at all
  for (const body of ["<html><body>Error: connect ECONNREFUSED 10.0.0.5:5432 at Object.query (/app/db.js:41)</body></html>", "", "upstream timed out", '{"stack":"at /app/x.js"}', '{"error":"ECONNREFUSED 10.0.0.5:5432"}', '{"error":"x","error_code":"made_up"}', "[1,2]"]) {
    const out = safeErrorBody(500, body);
    assert.deepEqual(JSON.parse(out), { error: "service_unavailable", error_code: "service_unavailable" });
  }
  assert.equal(JSON.parse(safeErrorBody(401, "x")).error_code, "unauthenticated");
  assert.equal(JSON.parse(safeErrorBody(429, "x")).error_code, "rate_limited");
});

test("the allowance message reaches the client with its reset time; a port or a host next to a time does not", () => {
  const error = "You have used this week's free MCP allowance. Any paid tier raises it and unlocks the current Top 10. Your next call becomes available at 2026-09-25T20:40:26.388Z (rolling 7-day window).";
  assert.deepEqual(JSON.parse(safeErrorBody(429, JSON.stringify({ error, error_code: "allowance_exceeded" }))), { error, error_code: "allowance_exceeded" });
  for (const t of ["refused at 2026-09-25T20:40:26.388Z by db:5432", "2026-09-25T20:40:26Z:5432", "at 20:40:26 on host", "10.0.0.9 at 2026-09-25T20:40:26Z"]) {
    assert.equal(JSON.parse(safeErrorBody(500, JSON.stringify({ error: t, error_code: "service_unavailable" }))).error, "service_unavailable", t);
  }
});
