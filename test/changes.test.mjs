// The five change tools: what the model sees, what is sent to the gateway, and that
// nothing can be bulk, cross-user or silent. The gateway (web app) is the authority; these tests
// pin only this server's side. In-memory transport: no network, no token.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer, changeKey, WRITE_TOOL_NAMES } from "../dist/server.js";
import { signServiceHeaderV2 } from "../dist/gateway.js";
import { createGateway } from "../dist/gateway.js";
import { setLogSink } from "../dist/log.js";

setLogSink(() => {});
const WRITE = ["add_holding", "update_holding", "remove_holding", "add_to_watchlist", "remove_from_watchlist"];
const TX = "3f2b8c1e-5d4a-4e6f-9a7b-0c1d2e3f4a5b";

async function connect(gateway) {
  const server = createMcpServer({ current: "unused", userId: "7", clientId: "c" }, gateway);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}
const recorder = (answer = '{"status":"pending","change_id":"c1"}') => {
  const calls = [];
  const gateway = async (endpoint, caller, params, tool, write) => {
    calls.push({ endpoint, caller, params, tool, write });
    return answer;
  };
  return { calls, gateway };
};

test("exactly five change tools, none of them bulk, delete-all or cross-user", async () => {
  assert.deepEqual([...WRITE_TOOL_NAMES], WRITE);
  const client = await connect();
  const tools = (await client.listTools()).tools;
  const names = tools.map((t) => t.name);
  for (const n of WRITE) assert.ok(names.includes(n), n);
  assert.equal(names.filter((n) => /delete|clear|all|bulk|import|sync/i.test(n)).length, 0, "no bulk-shaped tool name");
  for (const t of tools.filter((x) => WRITE.includes(x.name))) {
    const props = Object.keys(t.inputSchema.properties ?? {});
    for (const bad of ["user_id", "userId", "email", "account", "user", "portfolio_id"]) assert.ok(!props.includes(bad), `${t.name} takes no ${bad}`);
    assert.equal(t.annotations.readOnlyHint, false, t.name);
    assert.equal(t.annotations.openWorldHint, false, t.name);
  }
});

test("idempotentHint is true only where repeating the call really has no further effect (not add_holding: a second call is a second lot)", async () => {
  const client = await connect();
  const tools = new Map((await client.listTools()).tools.map((t) => [t.name, t]));
  assert.equal(tools.get("add_holding").annotations.idempotentHint, false);
  for (const n of ["update_holding", "remove_holding", "add_to_watchlist", "remove_from_watchlist"]) assert.equal(tools.get(n).annotations.idempotentHint, true, n);
});

test("the removing tools and update_holding (it overwrites a record) are marked destructive, the adding ones are not", async () => {
  const client = await connect();
  const tools = new Map((await client.listTools()).tools.map((t) => [t.name, t]));
  for (const n of ["remove_holding", "update_holding", "remove_from_watchlist"]) assert.equal(tools.get(n).annotations.destructiveHint, true, n);
  for (const n of ["add_holding", "add_to_watchlist"]) assert.equal(tools.get(n).annotations.destructiveHint, false, n);
});

test("every change tool says it waits for the user's OK, never to repeat a pending change, and is not advice", async () => {
  const client = await connect();
  for (const t of (await client.listTools()).tools.filter((x) => WRITE.includes(x.name))) {
    assert.match(t.description, /waiting for the user's OK in Returnolio/, t.name);
    assert.match(t.description, /Do not call it again for a pending change/, t.name);
    assert.match(t.description, /use get_change_status to see later whether it was approved/, t.name);
    assert.match(t.description, /Not investment advice/, t.name);
    assert.doesNotMatch(t.description, /regulatory|\balways\b|\bmust\b/i, t.name);
  }
});

test("the instructions say a pending change is not done, ask not to invent holdings, and keep the no-advice and no-trade lines", async () => {
  const text = (await connect()).getInstructions();
  assert.match(text, /not done until the user approves it in Returnolio/);
  assert.match(text, /Never describe a pending change as done/);
  assert.match(text, /do not invent holdings, quantities, prices or dates/);
  assert.match(text, /does not give personalised recommendations anywhere/);
  assert.match(text, /CANNOT place trades, move money, manage alert subscriptions/);
  assert.doesNotMatch(text, /READ-ONLY/);
  // the readout has no record ids, so the text must not send the model looking for them there
  assert.match(text, /portfolio readout is aggregated and has no record ids/);
  assert.doesNotMatch(text, /transaction_id` from the portfolio readout/);
  // never send the change again to check; use the status tool; retry with the same key
  assert.match(text, /call get_change_status with its `change_id`; never send the change again to check/);
  assert.match(text, /send the same `idempotency_key` as the first attempt/);
  assert.doesNotMatch(text, /ask again with the same call/);
});

test("the idempotency_key text no longer sends the model back to repeat a call, and add_holding says identical waiting lots fold together", async () => {
  const client = await connect();
  const tools = new Map((await client.listTools()).tools.map((t) => [t.name, t]));
  for (const n of WRITE) {
    const d = tools.get(n).inputSchema.properties.idempotency_key.description;
    assert.match(d, /only to retry a call that failed or timed out/, n);
    assert.match(d, /get_change_status/, n);
    assert.doesNotMatch(d, /repeat the same change|ask whether it has been approved/, n);
  }
  assert.match(tools.get("add_holding").description, /Two identical purchases waiting for approval at the same time count as one/);
  assert.match(tools.get("add_holding").description, /wait until the first was decided/);
});

test("update_holding and my_portfolio do not claim record ids come from the readout", async () => {
  const client = await connect();
  const tools = new Map((await client.listTools()).tools.map((t) => [t.name, t.description]));
  assert.doesNotMatch(tools.get("update_holding"), /from the portfolio readout/);
  assert.match(tools.get("update_holding"), /get_change_status returns once an add_holding was applied/);
  assert.match(tools.get("my_portfolio"), /has no record ids/);
  assert.doesNotMatch(tools.get("my_portfolio"), /does it in the app/);
});

test("a call posts ONE change to /changes with its kind and an idempotency key; the log label is the tool name", async () => {
  const { calls, gateway } = recorder();
  const client = await connect(gateway);
  const res = await client.callTool({ name: "add_to_watchlist", arguments: { ticker: "MSFT" } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].endpoint, "changes");
  assert.equal(calls[0].tool, "add_to_watchlist");
  assert.deepEqual(calls[0].params, {});
  assert.equal(calls[0].write.method, "POST");
  assert.equal(calls[0].write.body.kind, "add_to_watchlist");
  assert.equal(calls[0].write.body.ticker, "MSFT");
  assert.match(calls[0].write.body.idempotency_key, /^m-[0-9a-f-]{36}$/);
  assert.equal(res.content[0].text, '{"status":"pending","change_id":"c1"}');
  assert.ok(!res.isError);
});

test("all five tools reach the gateway with their own kind and fields", async () => {
  const { calls, gateway } = recorder();
  const client = await connect(gateway);
  const args = {
    add_holding: { ticker: "NVDA", shares: 10, price: 100.5, executed_at: "2026-08-03" },
    update_holding: { transaction_id: TX, shares: 12 },
    remove_holding: { transaction_id: TX },
    add_to_watchlist: { ticker: "MSFT", asset_name: "Microsoft Corp" },
    remove_from_watchlist: { ticker: "MSFT" },
  };
  for (const [name, a] of Object.entries(args)) {
    calls.length = 0;
    await client.callTool({ name, arguments: a });
    assert.equal(calls[0].write.body.kind, name);
    for (const [k, v] of Object.entries(a)) assert.deepEqual(calls[0].write.body[k], v, `${name}.${k}`);
  }
});

test("a kind or user id the model adds is overwritten or never accepted: the kind is the tool's own", async () => {
  const { calls, gateway } = recorder();
  const client = await connect(gateway);
  await client.callTool({ name: "remove_from_watchlist", arguments: { ticker: "MSFT", kind: "add_to_watchlist", user_id: 99 } });
  // the SDK drops what the schema does not list; whatever arrives, the kind is the tool's
  assert.equal(calls[0]?.write.body.kind ?? "remove_from_watchlist", "remove_from_watchlist");
  assert.ok(!("user_id" in (calls[0]?.write.body ?? {})));
});

test("invalid input never reaches the gateway", async () => {
  const { calls, gateway } = recorder();
  const client = await connect(gateway);
  const bad = [
    ["add_holding", { ticker: "A", shares: -1, price: 1, executed_at: "2026-01-01" }],
    ["add_holding", { ticker: "A", shares: 1, price: 1, executed_at: "yesterday" }],
    ["add_holding", { ticker: "", shares: 1, price: 1, executed_at: "2026-01-01" }],
    ["add_holding", { ticker: "A", shares: 1, price: 1, executed_at: "2026-01-01", asset_type: "option" }],
    ["remove_holding", { transaction_id: "*" }],
    ["update_holding", { transaction_id: "not-a-uuid", shares: 1 }],
    ["add_to_watchlist", { ticker: "A".repeat(21) }],
    ["add_to_watchlist", { ticker: "A", idempotency_key: "short" }],
    ["add_to_watchlist", { ticker: "A", idempotency_key: "has space inside" }],
  ];
  for (const [name, a] of bad) {
    const r = await client.callTool({ name, arguments: a }).catch((e) => ({ isError: true, e }));
    assert.equal(r.isError, true, `${name} ${JSON.stringify(a)}`);
  }
  assert.equal(calls.length, 0);
});

test("a refusal from the gateway comes back as an error, a pending answer does not", async () => {
  const refused = recorder('Error 403: {"error":"write_not_allowed","error_code":"insufficient_scope"}');
  const r1 = await (await connect(refused.gateway)).callTool({ name: "add_to_watchlist", arguments: { ticker: "MSFT" } });
  assert.equal(r1.isError, true);
  assert.match(r1.content[0].text, /write_not_allowed/);
  const pending = recorder();
  const r2 = await (await connect(pending.gateway)).callTool({ name: "add_to_watchlist", arguments: { ticker: "MSFT" } });
  assert.ok(!r2.isError);
});

test("each call without a key gets its own fresh random key; a key the model sends is kept for a retry", () => {
  const a = changeKey({ ticker: "MSFT" });
  const b = changeKey({ ticker: "MSFT" });
  assert.notEqual(a, b, "no derived key: nothing expires, nothing collides across days");
  for (const k of [a, b]) assert.match(k, /^m-[0-9a-f-]{36}$/);
  assert.match(a, /^[A-Za-z0-9_.:-]{8,64}$/);
  assert.equal(changeKey({ ticker: "A", idempotency_key: "my-own-key-001" }), "my-own-key-001");
  assert.match(changeKey({ ticker: "A", idempotency_key: "" }), /^m-/);
  assert.match(changeKey({ ticker: "A", idempotency_key: undefined }), /^m-/);
});

test("a retry that reuses the model's key sends that same key; two calls without one send different keys", async () => {
  const { calls, gateway } = recorder();
  const client = await connect(gateway);
  for (let i = 0; i < 2; i++) await client.callTool({ name: "add_to_watchlist", arguments: { ticker: "nvda", idempotency_key: "retry-safe-id-one" } });
  assert.equal(calls[0].write.body.idempotency_key, "retry-safe-id-one");
  assert.equal(calls[1].write.body.idempotency_key, "retry-safe-id-one");
  calls.length = 0;
  for (let i = 0; i < 2; i++) await client.callTool({ name: "add_to_watchlist", arguments: { ticker: "nvda" } });
  assert.notEqual(calls[0].write.body.idempotency_key, calls[1].write.body.idempotency_key);
  // the ticker goes to the gateway as the model wrote it: the gateway normalises it and dedupes on that
  assert.equal(calls[0].write.body.ticker, "nvda");
});

test("get_change_status asks the gateway for one change by id (a GET, no body), is read-only, and takes only an id", async () => {
  const { calls, gateway } = recorder('{"status":"applied"}');
  const client = await connect(gateway);
  const tool = (await client.listTools()).tools.find((t) => t.name === "get_change_status");
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.deepEqual(Object.keys(tool.inputSchema.properties), ["change_id"]);
  assert.match(tool.description, /never repeats or sends a change/i);
  const res = await client.callTool({ name: "get_change_status", arguments: { change_id: TX } });
  assert.equal(calls[0].endpoint, "changes");
  assert.deepEqual(calls[0].params, { change_id: TX });
  assert.equal(calls[0].tool, "get_change_status");
  assert.equal(calls[0].write, undefined);
  assert.equal(res.content[0].text, '{"status":"applied"}');
  const bad = await client.callTool({ name: "get_change_status", arguments: { change_id: "nope" } }).catch((e) => ({ isError: true, e }));
  assert.equal(bad.isError, true);
  assert.equal(calls.length, 1);
});

test("get_capabilities lists the change tools as writes and says what writes mean", async () => {
  const client = await connect();
  const body = JSON.parse((await client.callTool({ name: "get_capabilities", arguments: {} })).content[0].text);
  assert.equal(body.access.read_only, false);
  assert.deepEqual(body.access.scopes, ["mcp:read"]);
  assert.match(body.access.writes, /waits for the user's approval in Returnolio/);
  const listed = body.tools.filter((t) => t.writes).map((t) => t.name);
  assert.deepEqual(listed, WRITE);
  assert.ok(body.tools.some((t) => t.name === "get_change_status" && !t.writes));
  assert.match(body.access.write_grants, /held by the connection, not carried in the token/);
});

test("the watchlist readers forward limit and cursor and nothing else", async () => {
  const { calls, gateway } = recorder("{}");
  const client = await connect(gateway);
  for (const name of ["get_watchlist", "my_watchlist"]) {
    calls.length = 0;
    await client.callTool({ name, arguments: { limit: 50, cursor: "abc_-123" } });
    assert.deepEqual(calls[0].params, { limit: "50", cursor: "abc_-123" }, name);
    assert.equal(calls[0].write, undefined, name);
    calls.length = 0;
    await client.callTool({ name, arguments: {} });
    assert.deepEqual(calls[0].params, { limit: undefined, cursor: undefined }, name);
  }
  const bad = await client.callTool({ name: "get_watchlist", arguments: { limit: 101 } }).catch((e) => ({ isError: true, e }));
  assert.equal(bad.isError, true);
});

// ---- the gateway client ------------------------------------------------------------------

const SECRET = "s".repeat(64);
test("a change is sent as POST with a JSON body, the same bearer and the same service signatures as a read", async () => {
  let seen;
  const call = createGateway({ frontendUrl: "http://gw", serviceSecret: SECRET }, async (url, init) => {
    seen = { url, init };
    return new Response('{"status":"pending"}', { status: 202 });
  });
  const text = await call("changes", { current: "tok.en.sig", userId: "7" }, {}, "add_to_watchlist", { method: "POST", body: { kind: "add_to_watchlist", ticker: "MSFT" } });
  assert.equal(seen.url, "http://gw/api/mcp/data/changes");
  assert.equal(seen.init.method, "POST");
  assert.deepEqual(JSON.parse(seen.init.body), { kind: "add_to_watchlist", ticker: "MSFT" });
  assert.equal(seen.init.headers["content-type"], "application/json");
  assert.equal(seen.init.headers.authorization, "Bearer tok.en.sig");
  assert.match(seen.init.headers["x-mcp-service-v2"], /^\d+\.[0-9a-f]{64}$/);
  assert.match(seen.init.headers["x-mcp-service"], /^\d+\.[0-9a-f]{64}$/);
  // the signature covers the exact text that was sent
  const ts = seen.init.headers["x-mcp-service-v2"].split(".")[0];
  assert.equal(seen.init.headers["x-mcp-service-v2"], signServiceHeaderV2(SECRET, "/api/mcp/data/changes", new URLSearchParams(), "tok.en.sig", ts, seen.init.body));
  assert.notEqual(seen.init.headers["x-mcp-service-v2"], signServiceHeaderV2(SECRET, "/api/mcp/data/changes", new URLSearchParams(), "tok.en.sig", ts, seen.init.body.replace("MSFT", "AAPL")));
  assert.notEqual(seen.init.headers["x-mcp-service-v2"], signServiceHeaderV2(SECRET, "/api/mcp/data/changes", new URLSearchParams(), "tok.en.sig", ts));
  assert.equal(text, '{"status":"pending"}', "a 202 (waiting for approval) is an answer, not an error");
});

test("the body is serialised once: what is signed is byte for byte what is sent (non-ASCII included)", async () => {
  let seen;
  const call = createGateway({ frontendUrl: "http://gw", serviceSecret: SECRET }, async (url, init) => {
    seen = init;
    return new Response("{}", { status: 202 });
  });
  const body = { kind: "add_to_watchlist", ticker: "ÅSTRA", asset_name: "日本電産 😀", idempotency_key: "retry-safe-id-one" };
  await call("changes", { current: "t.o.k" }, {}, "add_to_watchlist", { method: "POST", body });
  const ts = seen.headers["x-mcp-service-v2"].split(".")[0];
  assert.equal(seen.body, JSON.stringify(body));
  assert.equal(seen.headers["x-mcp-service-v2"], signServiceHeaderV2(SECRET, "/api/mcp/data/changes", new URLSearchParams(), "t.o.k", ts, seen.body));
});

test("a read is still a plain GET: no method override, no body, no content type", async () => {
  let seen;
  const call = createGateway({ frontendUrl: "http://gw", serviceSecret: SECRET }, async (url, init) => {
    seen = { url, init };
    return new Response("{}", { status: 200 });
  });
  await call("watchlist", { current: "tok.en.sig" }, { limit: "20" }, "my_watchlist");
  assert.equal(seen.url, "http://gw/api/mcp/data/watchlist?limit=20");
  assert.equal(seen.init.method, undefined);
  assert.equal(seen.init.body, undefined);
  assert.equal(seen.init.headers["content-type"], undefined);
});

test("a refused change comes back as an Error text, and an unreachable gateway does not leak the address", async () => {
  const refused = createGateway({ frontendUrl: "http://gw", serviceSecret: SECRET }, async () => new Response('{"error":"write_not_allowed"}', { status: 403 }));
  assert.match(await refused("changes", { current: "t" }, {}, "add_holding", { method: "POST", body: {} }), /^Error 403: /);
  const down = createGateway({ frontendUrl: "http://10.0.0.9:3000", serviceSecret: SECRET }, async () => { throw new Error("connect ECONNREFUSED 10.0.0.9:3000"); });
  const t = await down("changes", { current: "t" }, {}, "add_holding", { method: "POST", body: {} });
  assert.equal(t, "Error: could not reach Returnolio. Please try again in a moment.");
});
