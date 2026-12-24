// What a client sees on connect: the instructions, every tool's description,
// and the get_app_link answer. Runs against the build (`npm test` builds
// first) through the SDK's in-memory transport, so no network, no gateway and
// no token are involved. The data tools' `_app_cta` payload is built and tested
// in the webapp gateway (tests/mcp/gateway.integration.test.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../dist/server.js";
import { resolveAppLink, appLinkMessage } from "../dist/links.js";
import { createGateway } from "../dist/gateway.js";

async function connect() {
  const server = createMcpServer({ current: "unused" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const WRITE_TOOLS = ["add_holding", "update_holding", "remove_holding", "add_to_watchlist", "remove_from_watchlist"];
const DATA_TOOLS = [
  "get_top10", "get_stock_score", "compare_stocks", "screen_stocks", "get_market_overview",
  "search_tickers", "resolve_company", "get_company_snapshot", "compare_companies", "screen_companies", "get_top10_edition", "get_live_track_record", "get_watchlist", "get_portfolio_snapshot", "get_score_history", "get_valuation", "get_core_economic_profit", "get_calendar", "get_moonshot", "get_top10_track_record", "my_portfolio", "my_watchlist", "get_app_guide",
];

test("instructions make the app link optional, plainly", async () => {
  const client = await connect();
  const text = client.getInstructions();
  assert.match(text, /you may point them to the matching app link from `_app_cta\.url`/);
  assert.match(text, /It is optional/);
  assert.doesNotMatch(text, /close the answer/);
  assert.match(text, /`_link`/);
  const last = text.slice(text.indexOf("Every data tool response"));
  assert.doesNotMatch(last, /\balways\b|\bmust\b|!|\bfree\b|\bupgrade\b|\bunlock\b/i);
  assert.doesNotMatch(last, /extra detail|fair value, statements, smart money/);
});

test("the server offers the expected tools", async () => {
  const client = await connect();
  const names = (await client.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(names, [...DATA_TOOLS, ...WRITE_TOOLS, "get_change_status", "get_app_link", "get_capabilities", "get_methodology"].sort());
});

test("every data tool says, once, that the response includes an app link", async () => {
  const client = await connect();
  for (const t of (await client.listTools()).tools) {
    if (t.name === "get_app_link" || t.name === "get_capabilities" || t.name === "get_methodology" || t.name === "get_change_status" || WRITE_TOOLS.includes(t.name)) continue;
    const hits = t.description.match(/The response includes an app link/g) ?? [];
    assert.equal(hits.length, 1, t.name);
    assert.doesNotMatch(t.description, /deep-link|video/i, t.name);
  }
});

test("get_top10 and get_moonshot never call the list 'current' or 'this month's': a free plan reads an older edition", async () => {
  const client = await connect();
  const tools = new Map((await client.listTools()).tools.map((t) => [t.name, t.description]));
  for (const name of ["get_top10", "get_moonshot"]) {
    const d = tools.get(name);
    assert.doesNotMatch(d, /\bcurrent\b|this month/i, name);
    assert.match(d, /three months behind/i, name);
    assert.match(d, /names the edition/i, name);
  }
});

test("get_app_link hands back a tagged link, with and without a page of its own", async () => {
  for (const action of ["edit my portfolio", "add NVDA to my watchlist", "something unknown"]) {
    const u = new URL(resolveAppLink(action).url);
    assert.equal(u.searchParams.get("utm_source"), "claude", action);
    assert.equal(u.searchParams.get("utm_medium"), "mcp", action);
    assert.equal(u.searchParams.get("utm_campaign"), "get_app_link", action);
  }
  assert.equal(new URL(resolveAppLink("my watchlist").url).searchParams.get("tab"), "watchlist");
  const client = await connect();
  const res = await client.callTool({ name: "get_app_link", arguments: { action: "set an alert" } });
  assert.match(res.content[0].text, /https:\/\/app\.returnolio\.com\/alerts\?utm_source=claude&utm_medium=mcp&utm_campaign=get_app_link/);
  assert.equal(appLinkMessage("set an alert"), res.content[0].text);
});

test("wording: no regulatory claim, no prices or index levels, 'per company'", async () => {
  const client = await connect();
  const text = client.getInstructions();
  assert.doesNotMatch(text, /regulatory/i);
  assert.match(text, /does not give personalised recommendations anywhere/);
  assert.match(text, /this connector cannot do that/);
  assert.doesNotMatch(text, /this connector is read-only/);
  const tools = new Map((await client.listTools()).tools.map((t) => [t.name, t.description]));
  assert.match(tools.get("get_top10"), /one-line thesis per company/);
  assert.doesNotMatch(tools.get("get_top10"), /per pick/);
  assert.doesNotMatch(tools.get("get_market_overview"), /headline index cards/);
  assert.match(tools.get("get_market_overview"), /Index levels/);
  assert.doesNotMatch(tools.get("my_watchlist"), /score and price/);
  assert.doesNotMatch(tools.get("my_portfolio"), /unrealized profit\/loss\. This/);
  assert.match(tools.get("my_portfolio"), /No prices/);
  for (const [name, d] of tools) assert.doesNotMatch(d, /regulatory/i, name);
  const res = await client.callTool({ name: "get_app_link", arguments: { action: "buy a stock" } });
  assert.doesNotMatch(JSON.stringify(res), /regulatory/i);
});

test("get_capabilities answers locally with the envelope and the alias map", async () => {
  const client = await connect();
  const res = await client.callTool({ name: "get_capabilities", arguments: {} });
  const body = JSON.parse(res.content[0].text);
  assert.equal(body.schema_version, "1");
  assert.equal(body.data_status, "ok");
  assert.equal(body.access.read_only, false);
  assert.match(body.access.writes, /own watchlist and portfolio records, one at a time/);
  assert.deepEqual(body.access.scopes, ["mcp:read"]);
  const names = (await client.listTools()).tools.map((t) => t.name);
  for (const t of body.tools) assert.ok(names.includes(t.name), t.name);
  for (const t of body.tools) for (const old of t.also_answers_to ?? []) assert.ok(names.includes(old), old);
  assert.deepEqual(body.envelope.universe_status, ["scored", "unscored", "not_listed", "unknown_ticker"]);
  for (const f of ["as_of", "model_version", "app_url", "limitations"]) assert.ok(body.envelope.fields.includes(f), f);
  assert.ok(body.envelope.error_codes.includes("invalid_input"));
  // `covers` must match the real tool outputs
  assert.match(body.envelope.covers, /get_methodology and get_capabilities carry schema_version, request_id, generated_at, data_status and sources/);
  assert.match(body.envelope.covers, /get_app_link answers in plain text/);
  for (const f of ["schema_version", "request_id", "generated_at", "data_status", "sources"]) assert.ok(f in body, `capabilities.${f}`);
  const meth = JSON.parse((await client.callTool({ name: "get_methodology", arguments: {} })).content[0].text);
  for (const f of ["schema_version", "request_id", "generated_at", "data_status", "sources", "limitations"]) assert.ok(f in meth, `methodology.${f}`);
  const link = (await client.callTool({ name: "get_app_link", arguments: { action: "buy a stock" } })).content[0].text;
  assert.throws(() => JSON.parse(link));
  assert.doesNotMatch(link, /read-only/);
});

test("the old names and the contract names call the same gateway endpoint (the tool argument is the log label only)", async () => {
  const calls = [];
  const gateway = async (endpoint, _caller, params, tool) => { calls.push([endpoint, params, tool]); return "{}"; };
  const server = createMcpServer({ current: "unused" }, gateway);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  await client.callTool({ name: "resolve_company", arguments: { q: "nvid" } });
  await client.callTool({ name: "search_tickers", arguments: { q: "nvid" } });
  await client.callTool({ name: "get_company_snapshot", arguments: { ticker: "NVDA" } });
  await client.callTool({ name: "get_stock_score", arguments: { ticker: "NVDA" } });
  assert.deepEqual(calls[0], calls[1]);
  assert.deepEqual(calls[2], calls[3]);
  assert.equal(calls[0][2], "search_tickers");
  assert.equal(calls[2][2], "get_stock_score");
});

test("wording: no regulatory claim, no 'per pick', and missing data is described as coverage", async () => {
  const client = await connect();
  const everything = [client.getInstructions(), ...(await client.listTools()).tools.map((t) => t.description), appLinkMessage("buy a stock")].join("\n");
  assert.doesNotMatch(everything, /regulatory reason/i);
  assert.doesNotMatch(everything, /per pick/i);
  assert.match(client.getInstructions(), /null value means unknown, not zero/);
});

test("the contract aliases and the detail tools reach the right endpoint (tool argument = log label)", async () => {
  const calls = [];
  const gateway = async (endpoint, _c, params, tool) => { calls.push([endpoint, tool, params]); return "{}"; };
  const server = createMcpServer({ current: "unused" }, gateway);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const expect = {
    compare_companies: [{ tickers: ["A", "B"] }, "compare", "compare_stocks"],
    screen_companies: [{ sector: "Tech" }, "screen", "screen_stocks"],
    get_top10_edition: [{}, "top10", "get_top10"],
    get_live_track_record: [{}, "track-record", "get_top10_track_record"],
    get_watchlist: [{}, "watchlist", "my_watchlist"],
    get_portfolio_snapshot: [{}, "portfolio", "my_portfolio"],
    get_score_history: [{ ticker: "NVDA", months: 12 }, "score-history", "get_stock_score"],
    get_valuation: [{ ticker: "NVDA" }, "valuation", "get_stock_score"],
    get_core_economic_profit: [{ ticker: "NVDA", years: 3 }, "cep", "get_stock_score"],
  };
  for (const [name, [args, endpoint, tool]] of Object.entries(expect)) {
    calls.length = 0;
    await client.callTool({ name, arguments: args });
    assert.equal(calls[0][0], endpoint, name);
    assert.equal(calls[0][1], tool, name);
  }
});

test("get_methodology lists published pages only: links, no definitions", async () => {
  const client = await connect();
  const all = JSON.parse((await client.callTool({ name: "get_methodology", arguments: {} })).content[0].text);
  assert.ok(all.pages.length > 5);
  for (const p of all.pages) assert.match(p.url, /^https:\/\/returnolio\.com\/docs\/methodology\/[a-z0-9-]+$/);
  assert.doesNotMatch(JSON.stringify(all), /backtest/i);
  const one = JSON.parse((await client.callTool({ name: "get_methodology", arguments: { topic: "core_economic_profit" } })).content[0].text);
  assert.equal(one.pages.length, 1);
  const bad = JSON.parse((await client.callTool({ name: "get_methodology", arguments: { topic: "nope" } })).content[0].text);
  assert.equal(bad.data_status, "not_found");
  assert.deepEqual(bad.pages.length, all.pages.length);
  for (const t of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
    const r = JSON.parse((await client.callTool({ name: "get_methodology", arguments: { topic: t } })).content[0].text);
    assert.equal(r.data_status, "not_found", t);
    assert.doesNotMatch(JSON.stringify(r), /undefined/, t);
  }
  assert.match(JSON.stringify(one), /core-economic-profit/);
});

test("the alias names carry main's no-price wording and are named in the no-advice instruction", async () => {
  const client = await connect();
  const tools = new Map((await client.listTools()).tools.map((t) => [t.name, t.description]));
  for (const n of ["get_watchlist", "my_watchlist"]) {
    assert.doesNotMatch(tools.get(n), /score and price/, n);
    assert.match(tools.get(n), /No prices/, n);
    assert.match(tools.get(n), /next_cursor/, n);
    assert.doesNotMatch(tools.get(n), /does it in the app/, n);
  }
  for (const n of ["get_portfolio_snapshot", "my_portfolio"]) {
    assert.doesNotMatch(tools.get(n), /unrealized profit\/loss\. (A|This)/, n);
    assert.match(tools.get(n), /No prices, market value or profit\/loss/, n);
  }
  const text = client.getInstructions();
  for (const n of ["my_portfolio", "get_portfolio_snapshot", "my_watchlist", "get_watchlist"]) assert.match(text, new RegExp(n));
  assert.match(text, /Do not rate, grade, or advise on their holdings/);
});

test("a gateway refusal or outage is returned with isError, a data answer is not", async () => {
  const answers = {
    refused: 'Error 403: {"error":"paid_plan_required","error_code":"entitlement_required"}',
    down: "Error: could not reach Returnolio. Please try again in a moment.",
    data: '{"data_status":"ok"}',
  };
  for (const [kind, text] of Object.entries(answers)) {
    const server = createMcpServer({ current: "unused" }, async () => text);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    const r = await client.callTool({ name: "get_top10", arguments: {} });
    assert.equal(r.content[0].text, text, kind);
    assert.equal(r.isError === true, kind !== "data", kind);
  }
});

test("the screen tools pass `limit` to the gateway and omit it when not given", async () => {
  const calls = [];
  const gateway = async (_e, _c, params) => { calls.push(params); return "{}"; };
  const server = createMcpServer({ current: "unused" }, gateway);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  for (const name of ["screen_stocks", "screen_companies"]) {
    calls.length = 0;
    await client.callTool({ name, arguments: { limit: 7 } });
    await client.callTool({ name, arguments: {} });
    assert.equal(calls[0].limit, "7", name);
    assert.equal(calls[1].limit, undefined, name);
  }
  const bad = await client.callTool({ name: "screen_stocks", arguments: { limit: 0 } });
  assert.equal(bad.isError, true);
});

// get_app_guide: where things are in the app, through the gateway's app-guide route.
async function connectRecording() {
  const calls = [];
  const gateway = async (endpoint, _caller, params, tool, write) => { calls.push({ endpoint, params, tool, write }); return '{"data_status":"ok"}'; };
  const server = createMcpServer({ current: "unused" }, gateway);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return { client, calls };
}
const appGuide = async () => {
  const tool = (await (await connect()).listTools()).tools.find((t) => t.name === "get_app_guide");
  assert.ok(tool, "get_app_guide is registered");
  return tool;
};

test("tools/list has get_app_guide, read-only, with one optional q of 1 to 80 characters", async () => {
  const tool = await appGuide();
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal(tool.title, tool.annotations.title);
  assert.deepEqual(Object.keys(tool.inputSchema.properties), ["q"]);
  assert.equal(tool.inputSchema.properties.q.minLength, 1);
  assert.equal(tool.inputSchema.properties.q.maxLength, 80);
  assert.ok(!(tool.inputSchema.required ?? []).includes("q"));
});

test("get_app_guide sends a question as q to the app-guide endpoint under its own tool id, and nothing else", async () => {
  const { client, calls } = await connectRecording();
  const res = await client.callTool({ name: "get_app_guide", arguments: { q: "where do I see insider trades" } });
  assert.deepEqual(calls, [{ endpoint: "app-guide", params: { q: "where do I see insider trades" }, tool: "get_app_guide", write: undefined }]);
  assert.equal(res.content[0].text, '{"data_status":"ok"}');
  assert.ok(!res.isError);
  await client.callTool({ name: "get_app_guide", arguments: { q: "  top 10  " } });
  assert.equal(calls[1].params.q, "top 10", "trimmed like the route trims it");
  const edge = "a".repeat(80);
  await client.callTool({ name: "get_app_guide", arguments: { q: ` ${edge} ` } });
  assert.equal(calls[2].params.q, edge, "80 characters after trimming are accepted");
});

test("get_app_guide without q sends no q, down to the gateway URL", async () => {
  const { client, calls } = await connectRecording();
  await client.callTool({ name: "get_app_guide", arguments: {} });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].endpoint, "app-guide");
  assert.equal(calls[0].params.q, undefined);

  let url;
  const gateway = createGateway({ frontendUrl: "http://gw", serviceSecret: "s".repeat(64) }, async (u) => { url = u; return new Response("{}", { status: 200 }); });
  const server = createMcpServer({ current: "unused" }, gateway);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const real = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), real.connect(b)]);
  await real.callTool({ name: "get_app_guide", arguments: {} });
  assert.equal(new URL(url).pathname, "/api/mcp/data/app-guide");
  assert.equal(new URL(url).search, "");
});

test("get_app_guide refuses an 81-character or blank q before any gateway call", async () => {
  await appGuide(); // an unknown tool is an error too: the refusals below must be the input check's
  const { client, calls } = await connectRecording();
  for (const q of ["a".repeat(81), "", "   ", "\t\n"]) {
    const r = await client.callTool({ name: "get_app_guide", arguments: { q } }).catch((e) => ({ isError: true, content: [{ text: String(e) }] }));
    assert.equal(r.isError, true, JSON.stringify(q));
    assert.match(r.content[0].text, /Input validation error/, JSON.stringify(q));
  }
  assert.equal(calls.length, 0);
});

test("get_app_guide says where things are, not their data, in plain words, and stays apart from get_app_link", async () => {
  const tool = await appGuide();
  assert.match(tool.description, /where do I see insider trades/);
  assert.match(tool.description, /where things are, not their data/);
  assert.match(tool.description, /For trades or account changes use get_app_link/);
  // the guide is the page tours' screens, not every page, and not every returned block matches the question
  const q = tool.inputSchema.properties.q.description;
  assert.match(tool.description, /not a full list of pages/);
  assert.match(q, /not a full list of pages/);
  for (const d of [tool.description, q]) assert.doesNotMatch(d, /whole guide|every screen|every block|every page/i);
  assert.match(tool.description, /comes first with all its blocks/);
  assert.doesNotMatch(tool.description, /\u2014|\bwe\b|\balways\b|\bmust\b|!|\bweight|\bupgrade\b|\bunlock\b/i);
  const client = await connect();
  const text = client.getInstructions();
  const line = text.split("\n").find((l) => l.includes("get_app_guide"));
  assert.match(line, /covers the app's main screens only/);
  assert.doesNotMatch(line, /\u2014|\bwe\b|\balways\b|\bmust\b|!|\bweight/i);
  const caps = JSON.parse((await client.callTool({ name: "get_capabilities", arguments: {} })).content[0].text);
  assert.ok(caps.tools.some((t) => t.name === "get_app_guide" && !t.writes));
});

test("where the guide has no answer, get_app_link is the fallback, promised only for what its rules answer", async () => {
  const client = await connect();
  const tools = new Map((await client.listTools()).tools.map((t) => [t.name, t]));
  assert.match(tools.get("get_app_guide").description, /When no block in the answer fits the question, get_app_link is the fallback; it may name a page/);
  const line = client.getInstructions().split("\n").find((l) => l.includes("get_app_guide"));
  assert.match(line, /If no block it returns fits the question, call get_app_link/);
  assert.match(line, /otherwise it links the app's home page/);
  assert.match(line, /say the place was not found/);
  // the pages the instructions name, and the other questions the guide has no block for
  const named = /for example (\w+), (\w+) or (\w+)\)/.exec(line).slice(1);
  assert.deepEqual(named, ["methodology", "compare", "settings"]);
  const pages = { ...Object.fromEntries(named.map((n) => [n, `/${n}`])), "where is the methodology": "/methodology", "where is moonshot": "/top10", "where is the screener": "/universe", "where is billing": "/settings" };
  for (const [action, path] of Object.entries(pages)) {
    assert.equal(new URL(resolveAppLink(action).url).pathname, path, action);
    assert.equal(resolveAppLink(action).matched, true, action);
  }
  assert.equal(resolveAppLink("company page").matched, false);
  assert.equal(new URL(resolveAppLink("company page").url).pathname, "/");
  // get_app_link's own text still offers it for seeing a page
  assert.match(tools.get("get_app_link").inputSchema.properties.action.description, /'see the Top 10', 'see IPOs'/);
});

test("a gateway error through get_app_guide comes back with isError, an answer does not", async () => {
  for (const [text, isError] of [
    ['Error 400: {"error":"invalid_query","error_code":"invalid_input"}', true],
    ["Error: could not reach Returnolio. Please try again in a moment.", true],
    ['{"data_status":"ok","screens":[]}', false],
  ]) {
    const server = createMcpServer({ current: "unused" }, async () => text);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    const r = await client.callTool({ name: "get_app_guide", arguments: { q: "insider trades" } });
    assert.equal(r.content[0].text, text);
    assert.equal(r.isError === true, isError, text);
  }
});

test("every tool carries a title and the hints a directory asks for; update_holding is destructive", async () => {
  const client = await connect();
  const tools = (await client.listTools()).tools;
  assert.equal(tools.length, 32);
  for (const t of tools) {
    assert.ok(t.annotations?.title, `${t.name} title`);
    assert.equal(typeof t.annotations.readOnlyHint, "boolean", `${t.name} readOnlyHint`);
    assert.equal(typeof t.annotations.destructiveHint, "boolean", `${t.name} destructiveHint`);
    assert.equal(t.annotations.openWorldHint, false, `${t.name} openWorldHint`);
    if (WRITE_TOOLS.includes(t.name)) {
      assert.equal(t.annotations.readOnlyHint, false, t.name);
      assert.equal(typeof t.annotations.idempotentHint, "boolean", `${t.name} idempotentHint`);
    } else {
      assert.equal(t.annotations.readOnlyHint, true, t.name);
      assert.equal(t.annotations.destructiveHint, false, t.name);
    }
  }
  const hint = (n) => tools.find((t) => t.name === n).annotations.destructiveHint;
  assert.equal(hint("update_holding"), true);
  assert.equal(hint("remove_holding"), true);
  assert.equal(hint("remove_from_watchlist"), true);
  assert.equal(hint("add_holding"), false);
  assert.equal(hint("add_to_watchlist"), false);
});

test("tool descriptions say what the tool returns, without a teaser, a steer or a claim the gateway does not meet", async () => {
  const client = await connect();
  const tools = new Map((await client.listTools()).tools.map((t) => [t.name, t.description]));
  for (const name of ["get_stock_score", "get_company_snapshot"]) {
    assert.match(tools.get(name), /four pillar values: Quality, Earnings-Power, Value Margin-of-Safety and Momentum/, name);
    assert.doesNotMatch(tools.get(name), /underlying values/, name);
    assert.match(tools.get(name), /first time an account opens a scored company/, name);
  }
  assert.doesNotMatch(tools.get("get_stock_score"), /Smart Money/);
  assert.match(tools.get("get_market_overview"), /consumer price inflation \(CPI\)/);
  assert.match(tools.get("get_market_overview"), /policy rate/);
  for (const n of ["screen_stocks", "screen_companies"]) assert.match(tools.get(n), /at most 15 rows per answer/, n);
  assert.match(tools.get("get_calendar"), /At most 20 rows/);
  for (const [n, d] of tools) assert.doesNotMatch(d, /teaser|is in the app|are in the app|DO something|read-only connector/i, n);
  assert.doesNotMatch(tools.get("get_app_link"), /read-only/i);
  assert.match(tools.get("update_holding"), /Overwrite/);
});
