import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { isGatewayError, type Caller, type GatewayCall, type GatewayWrite } from "./gateway.js";
import { randomUUID } from "node:crypto";
import { appLinkMessage } from "./links.js";

export const SERVER_VERSION = "1.6.3";

/**
 * get_methodology: an index of the PUBLISHED methodology pages, nothing else.
 * The server states no definition of its own, so it cannot drift from the site
 * and cannot say more than the site does (the way the pillars combine is not
 * published). When the website renames a page, change the slug here (the site
 * redirects the old one).
 */
const METHODOLOGY_BASE = "https://returnolio.com/docs/methodology";
export const METHODOLOGY_TOPICS: Record<string, { title: string; slug: string }> = {
  score: { title: "The Returnolio score and its five pillars", slug: "returnolio-score" },
  quality: { title: "Quality score", slug: "quality-score" },
  core_economic_profit: { title: "Core economic profit", slug: "core-economic-profit" },
  economic_profit_vs_net_income: { title: "Economic profit versus net income", slug: "economic-profit-vs-net-income" },
  value_margin_of_safety: { title: "Margin of safety", slug: "value-mos" },
  fair_value: { title: "How to calculate the fair value of a stock", slug: "fair-value" },
  momentum: { title: "Momentum", slug: "momentum-score" },
  smart_money: { title: "Insider and congressional trading", slug: "smart-money" },
  top10_selection: { title: "How the Top 10 is chosen", slug: "top-10-selection" },
  moonshot: { title: "Moonshot Detected", slug: "moonshot" },
  rnd: { title: "R&D: expense or investment", slug: "rnd-expense-or-investment" },
};

/** The five change tools. One record per call; there is no bulk or delete-all tool. */
export const WRITE_TOOL_NAMES = ["add_holding", "update_holding", "remove_holding", "add_to_watchlist", "remove_from_watchlist"] as const;

/**
 * The idempotency key of one call. The model may send its own (and must reuse it to retry a call
 * that failed or timed out). Without one, each call gets a fresh random key: the gateway already
 * answers an identical change that is still waiting with that change, so a repeated call never
 * queues a duplicate, and a change that was decided is not mistaken for a new request. (An earlier
 * version derived the key from the arguments and a 10-minute window; a pending change lives 7 days,
 * so asking again later queued a second copy.)
 */
export function changeKey(args: Record<string, unknown>): string {
  const given = args.idempotency_key;
  if (typeof given === "string" && given !== "") return given;
  return `m-${randomUUID()}`;
}

export function methodology(topic?: string) {
  const entry = (k: string) => ({ topic: k, title: METHODOLOGY_TOPICS[k].title, url: `${METHODOLOGY_BASE}/${METHODOLOGY_TOPICS[k].slug}` });
  const known = topic != null && Object.hasOwn(METHODOLOGY_TOPICS, topic);
  return {
    schema_version: "1",
    request_id: randomUUID(),
    generated_at: new Date().toISOString(),
    data_status: topic != null && !known ? "not_found" : "ok",
    sources: ["Returnolio"],
    pages: known ? [entry(topic)] : Object.keys(METHODOLOGY_TOPICS).map(entry),
    limitations: [
      "These are links to Returnolio's published methodology pages. The pages are the source; this index adds no definitions.",
      "How the five pillars combine into the headline score is not published.",
      ...(topic != null && !known ? [`Unknown topic. Known topics: ${Object.keys(METHODOLOGY_TOPICS).join(", ")}.`] : []),
    ],
  };
}

/**
 * What get_capabilities returns. Static on purpose: it names only what this
 * server does today. Scopes are the one OAuth scope the server issues; plan
 * allowance is on every data response in `_usage`, so it is not repeated here.
 */
export function capabilities() {
  return {
    schema_version: "1",
    request_id: randomUUID(),
    generated_at: new Date().toISOString(),
    data_status: "ok",
    sources: ["Returnolio"],
    server: { name: "returnolio", version: SERVER_VERSION },
    access: {
      read_only: false,
      scopes: ["mcp:read"],
      writes: "Only the user's own watchlist and portfolio records, one at a time. Each change waits for the user's approval in Returnolio unless the user turned that off for this app; a refusal or a waiting change is reported as it is.",
      write_grants: "The user allows portfolio:write and watchlist:write per connection when connecting (Settings, Connected apps); they are held by the connection, not carried in the token, so scopes above stays mcp:read.",
      allowance: "Each data response carries `_usage`.",
    },
    tools: [
      { name: "resolve_company", also_answers_to: ["search_tickers"] },
      { name: "get_company_snapshot", also_answers_to: ["get_stock_score"] },
      { name: "get_score_history" },
      { name: "get_valuation" },
      { name: "get_core_economic_profit" },
      { name: "get_methodology" },
      { name: "compare_companies", also_answers_to: ["compare_stocks"] },
      { name: "screen_companies", also_answers_to: ["screen_stocks"] },
      { name: "get_top10_edition", also_answers_to: ["get_top10"] },
      { name: "get_live_track_record", also_answers_to: ["get_top10_track_record"] },
      { name: "get_watchlist", also_answers_to: ["my_watchlist"] },
      { name: "get_portfolio_snapshot", also_answers_to: ["my_portfolio"] },
      { name: "get_capabilities" },
      { name: "get_moonshot" },
      { name: "get_market_overview" },
      { name: "get_calendar" },
      { name: "get_app_guide" },
      { name: "get_app_link" },
      ...WRITE_TOOL_NAMES.map((name) => ({ name, writes: true })),
      { name: "get_change_status" },
    ],
    envelope: {
      fields: ["schema_version", "request_id", "generated_at", "data_status", "sources", "as_of", "model_version", "app_url", "limitations", "unknown_reasons"],
      error_fields: ["error", "error_code"],
      error_codes: ["not_found", "entitlement_required", "allowance_exceeded", "data_unavailable", "insufficient_scope", "invalid_input", "rate_limited", "unauthenticated", "service_unavailable"],
      data_status: ["ok", "not_scored", "not_in_universe", "not_found"],
      universe_status: ["scored", "unscored", "not_listed", "unknown_ticker"],
      covers: "Gateway data answers and change answers carry all of these. Of the local tools, get_methodology and get_capabilities carry schema_version, request_id, generated_at, data_status and sources (get_methodology also its own limitations); get_app_link answers in plain text.",
      missing_values: "null means unknown, with a reason (unknown_reasons); zero means measured zero. as_of and model_version are null where Returnolio holds no single date or version for the answer.",
    },
  };
}

function textResult(text: string) {
  return isGatewayError(text)
    ? { content: [{ type: "text" as const, text }], isError: true as const }
    : { content: [{ type: "text" as const, text }] };
}

// Build the shared config for a read-only tool. `title` is the human-friendly
// label Claude's connector UI shows (so the user can read it and toggle the
// tool on/off), while the machine `name` stays a stable snake_case identifier.
// `readOnlyHint` lets the client render a "read only" badge. We set the title in
// both places (top-level + annotations) for the widest client compatibility.
// `destructiveHint` and `openWorldHint` are spelled out although `readOnlyHint` implies the first:
// the ChatGPT directory wants all three as explicit true/false on every tool. Open world is false
// because every tool reads only Returnolio's own catalogue or the signed-in user's own records.
function readOnly(title: string, description: string) {
  return { title, description, annotations: { title, readOnlyHint: true, destructiveHint: false, openWorldHint: false } };
}

// Sent to the client in the initialize result. Claude reads this as standing
// guidance for the whole connection. It encodes the read-only boundary and the
// graceful fallback: never improvise an unsupported action, hand back the exact
// in-app link instead. The last paragraph tells the client it MAY point the user to the
// app link (optional): a required closing link reads as advertising and is
// also an instruction a source document could imitate.
// Worded as plain guidance on purpose (no "always", no urgency): a client that
// reads an instruction as advertising stops following it.
const INSTRUCTIONS = [
  "Returnolio is a financial publisher, not an investment adviser. Everything from this connector is information only, never a recommendation to buy or sell, and never personalized advice.",
  "",
  "This connector shows Returnolio's scores, Top 10 and its live track record, moonshots, screener, market overview, the events and IPO calendar, and the signed-in user's own watchlist and portfolio. When the user asks, it can also propose a change to their own watchlist or portfolio records (add_to_watchlist, remove_from_watchlist, add_holding, update_holding, remove_holding), one record per call. It CANNOT place trades, move money, manage alert subscriptions, or give personalized recommendations.",
  "",
  "A proposed change is not done until the user approves it in Returnolio. The answer says `pending` when it is waiting and `applied` when it went through; report exactly that. When it is pending, tell the user it is waiting for their OK in Returnolio (Settings, Connected apps) and do not send it again. To find out later whether it was approved, call get_change_status with its `change_id`; never send the change again to check. If a call failed or timed out and you retry it, send the same `idempotency_key` as the first attempt. Never describe a pending change as done. Only record what the user told you; do not invent holdings, quantities, prices or dates. A holding record can be changed or removed only by its `transaction_id`, which get_change_status returns once an add_holding has been applied. The portfolio readout is aggregated and has no record ids, so records that were not added through this connector cannot be changed here; for those, point the user to the app.",
  "",
  "When the user asks for something this connector cannot do (any trade, any alert subscription, a change to their account or plan, or a personalized buy/sell/allocation recommendation): do NOT try to work around it and do NOT improvise the action. Returnolio does not give personalised recommendations anywhere. For trades or changes to the account, say this connector cannot do that and give the app link for account actions: call get_app_link with what they wanted and give them the exact link it returns. Tell them to open the link in a browser if it is not clickable in the chat.",
  "",
  "When the user asks where to find something in the Returnolio app (for example where to see insider trades), call get_app_guide and give the screen and block that answer the question, with that screen's `url`. It covers the app's main screens only and says where things are, not their data. If no block it returns fits the question, call get_app_link with the name of the page (for example methodology, compare or settings): it may name a page and give its link, and otherwise it links the app's home page. Its reply is worded for actions this connector cannot do, so here use only the page and the link from it. If that page does not fit either, say the place was not found.",
  "",
  "my_portfolio, get_portfolio_snapshot, my_watchlist and get_watchlist return mechanical, numbers-only readouts of the user's own data. Report the numbers plainly. Do not rate, grade, or advise on their holdings, and do not tell them what to buy or sell.",
  "",
  "A data response carries a `data_status`. When it is not `ok`, the response says why data is missing (for example a company not listed yet, not yet scored or not matched); report that reason as given. A null value means unknown, not zero.",
  "",
  "Every data tool response includes `_link` (the same view in the Returnolio app), `_app_cta` (that link tagged as coming from this connector, as `url`, with one line on what the app page adds, as `text`) and a disclaimer.",
  "",
  "When it helps the user, you may point them to the matching app link from `_app_cta.url` for the charts and the full page; `_app_cta.text` says what that page shows. It is optional. Keep the disclaimer attached.",
].join("\n");

// Every tool proxies to the gateway (the read tools and the change tools alike), which carries the
// disclaimer, attribution, and a deep-link back to the app in every response.
/**
 * The user's bearer token, read fresh on every tool call.
 *
 * It used to be a plain string captured once, when the session was created.
 * That was the bug behind "Returnolio needs to be re-authenticated" (found
 * 2026-08-29). Access tokens live one hour; MCP sessions live until the process
 * restarts, which had been two weeks. So an hour into any session every tool
 * call forwarded an expired JWT to the gateway, the gateway answered 401, and
 * the client reported the connector as unauthenticated. Meanwhile the client
 * WAS refreshing correctly and presenting a valid token in the header of the
 * very same request, which is why the refresh chain looked perfectly healthy
 * from the server side: 113 clean rotations and not one of them reaching a tool.
 *
 * `requireAuth` has already verified whatever is in `current` before any tool
 * runs, so reading it late is not a weaker check, it is a fresher one.
 */
export interface TokenRef extends Caller {
  current: string;
}

/** Paging for the watchlist: `limit` 1 to 100 (the gateway default is 20) and the opaque `cursor` it handed back. */
const PAGE_INPUT = {
  limit: z.number().int().min(1).max(100).optional().describe("Companies per page, 1 to 100 (default 20)"),
  cursor: z.string().max(200).optional().describe("The next_cursor from the previous page"),
};
function pageParams(args: { limit?: number; cursor?: string }): Record<string, string | undefined> {
  return { limit: args.limit != null ? String(args.limit) : undefined, cursor: args.cursor };
}

/** Stands in when no gateway is wired (the tests that only read descriptions).
 *  It never makes a network call. */
const noGateway: GatewayCall = async () => "Error: the data service is not configured.";

export function createMcpServer(tokenRef: TokenRef, gateway: GatewayCall = noGateway): McpServer {
  // Every tool hands the gateway the ref itself, not its value, so the token is
  // read at call time (see TokenRef above), with the caller's ids for the log.
  const callGateway = (endpoint: string, params: Record<string, string | undefined>, tool: string, write?: GatewayWrite) =>
    gateway(endpoint, tokenRef, params, tool, write);
  const server = new McpServer(
    { name: "returnolio", version: SERVER_VERSION },
    { instructions: INSTRUCTIONS },
  );

  /**
   * The description names the pillars and nothing more: how they combine into the
   * headline number is not published.
   */
  server.registerTool(
    "get_stock_score",
    {
      ...readOnly(
        "Stock score & breakdown",
        "Get Returnolio's score for one stock with four pillar values: Quality, Earnings-Power, Value Margin-of-Safety and Momentum, plus the margin of safety in percent. How the pillars combine into the headline number is not published. The first time an account opens a scored company it uses one of the plan's monthly analyses; after that it can be read again at no cost. The response includes an app link to the full analysis. Read-only.",
      ),
      inputSchema: { ticker: z.string().describe("Ticker symbol, e.g. NVDA") },
    },
    async ({ ticker }) => textResult(await callGateway("score", { ticker }, "get_stock_score")),
  );

  server.registerTool(
    "get_top10",
    readOnly(
      "Monthly Top 10",
      "Get Returnolio's monthly Top 10 list with a one-line thesis per company. Paid plans get the newest edition; the free plan gets the edition three months behind the newest published one, and the response names the edition it is. The response includes an app link to the full rationale for each pick. Read-only.",
    ),
    async () => textResult(await callGateway("top10", {}, "get_top10")),
  );

  // Live record only: the description promises only what the gateway serves.
  server.registerTool(
    "get_top10_track_record",
    readOnly(
      "Top 10 track record",
      "Get the live track record of Returnolio's Top 10 portfolio against the S&P 500 since inception: both lines rebased to 100 (at most one point a week), the portfolio's trailing returns, and the past editions this plan can open (edition month, rank, ticker, company, sector). Information only, not a recommendation; past performance does not guarantee future results. The response includes an app link to the full track record and each edition's rationale. Read-only.",
    ),
    async () => textResult(await callGateway("track-record", {}, "get_top10_track_record")),
  );

  server.registerTool(
    "get_moonshot",
    readOnly(
      "Moonshot Detected companies",
      "Get the Moonshot Detected companies, the momentum picks inside Returnolio's monthly Top 10, from the newest edition your plan can open. Paid plans get the newest edition; the free plan gets the edition three months behind it, and the response names the edition it is. The response includes an app link to the full list. Read-only.",
    ),
    async () => textResult(await callGateway("moonshot", {}, "get_moonshot")),
  );

  server.registerTool(
    "screen_stocks",
    {
      ...readOnly(
        "Stock screener",
        "Screen the Returnolio universe by sector and minimum score and return the top-scored names, at most 15 rows per answer (some plans have a lower limit). A limit above the plan's row limit is refused. On the free plan the scores are delayed, and the response says so. The response includes an app link to the screener. Read-only.",
      ),
      inputSchema: {
        sector: z.string().optional().describe("Filter by sector (partial match)"),
        min_score: z.number().optional().describe("Minimum Returnolio score, 0 to 100"),
        limit: z.number().int().min(1).optional().describe("Rows to return; refused above the plan's row limit"),
      },
    },
    async ({ sector, min_score, limit }) =>
      textResult(
        await callGateway("screen", {
          sector,
          min_score: min_score != null ? String(min_score) : undefined,
          limit: limit != null ? String(limit) : undefined,
        }, "screen_stocks"),
      ),
  );

  server.registerTool(
    "get_market_overview",
    readOnly(
      "Market overview",
      "Get the latest US consumer price inflation (CPI) and the US policy rate (federal funds rate), each with its change and reference month. Index levels, yields, forex, crypto, commodities and analyst forecasts are not in this connector. The response includes an app link to the market view. Read-only.",
    ),
    async () => textResult(await callGateway("market", {}, "get_market_overview")),
  );

  server.registerTool(
    "get_calendar",
    {
      ...readOnly(
        "Earnings & IPO calendar",
        "Get upcoming market events across the Returnolio-covered universe: earnings or dividends in the next 30 days, splits in the next 60 days, or IPOs in the next 90 days. At most 20 rows per answer; the answer gives how many rows the window holds. The response includes an app link to the calendar. Read-only.",
      ),
      inputSchema: {
        type: z
          .enum(["earnings", "ipos", "dividends", "splits"])
          .optional()
          .describe("Event type, defaults to earnings"),
      },
    },
    async ({ type }) => textResult(await callGateway("calendar", { type }, "get_calendar")),
  );

  server.registerTool(
    "compare_stocks",
    {
      ...readOnly(
        "Compare stocks",
        "Compare Returnolio scores and pillar breakdowns for up to 5 tickers side by side. The response includes an app link to the full comparison. Read-only.",
      ),
      inputSchema: { tickers: z.array(z.string()).describe("Up to 5 ticker symbols") },
    },
    async ({ tickers }) =>
      textResult(await callGateway("compare", { tickers: tickers.join(",") }, "compare_stocks")),
  );

  server.registerTool(
    "search_tickers",
    {
      ...readOnly(
        "Search tickers",
        "Find tickers by company name or partial symbol (up to 10 results). The response includes an app link to the stock universe, where each company opens its full analysis. Read-only.",
      ),
      inputSchema: { q: z.string().describe("Search query, e.g. a company name or ticker fragment") },
    },
    async ({ q }) => textResult(await callGateway("search", { q }, "search_tickers")),
  );

  server.registerTool(
    "my_watchlist",
    {
      ...readOnly(
        "My watchlist (read-only)",
        "Get the signed-in user's own Returnolio watchlist (their followed tickers) with their Returnolio score. No prices. Read-only mechanical readout, not advice. 20 companies a page; the answer says `has_more` and gives a `next_cursor` to ask for the next page. The response includes an app link to the watchlist.",
      ),
      inputSchema: PAGE_INPUT,
    },
    async (args) => textResult(await callGateway("watchlist", pageParams(args), "my_watchlist")),
  );

  server.registerTool(
    "my_portfolio",
    readOnly(
      "My portfolio (read-only)",
      "Get the signed-in user's own Returnolio portfolio: holdings aggregated with weighted-average cost basis (split-adjusted), each with shares, cost basis and Returnolio score, plus total cost. No prices, market value or profit/loss. This is a mechanical numbers-only readout, NOT analysis, a rating, or investment advice. Records are added with add_holding; the readout is aggregated and has no record ids. The response includes an app link to the portfolio.",
    ),
    async () => textResult(await callGateway("portfolio", {}, "my_portfolio")),
  );

  // --- Contract names ---------------------
  // resolve_company and get_company_snapshot are the contract names for
  // search_tickers and get_stock_score. Same gateway endpoint, so the same
  // route runs: the web app fixes the access check and the monthly-analysis
  // spend by the tool name hardcoded in that route, not by anything sent from
  // here (the `tool` argument below is only the log label). An alias can
  // therefore never reach more than the old name reached. The old names stay
  // registered so no working client call breaks.
  server.registerTool(
    "resolve_company",
    {
      ...readOnly(
        "Resolve company",
        "Resolve a company name or ticker to candidates (up to 10). Each candidate says whether Returnolio covers and scores it; scores are null, with a reason, where there is none. When nothing is in coverage, the response says which case it is: not listed yet or no match. The response includes an app link to the stock universe. Read-only.",
      ),
      inputSchema: { q: z.string().describe("Company name or ticker fragment, e.g. 'nvidia' or 'NVDA'") },
    },
    async ({ q }) => textResult(await callGateway("search", { q }, "search_tickers")),
  );

  server.registerTool(
    "get_company_snapshot",
    {
      ...readOnly(
        "Company snapshot",
        "Get Returnolio's score for one company with four pillar values: Quality, Earnings-Power, Value Margin-of-Safety and Momentum, plus the margin of safety in percent. How the pillars combine into the headline number is not published. A company outside coverage, not listed yet or not yet scored comes back with a data_status and the reason, and uses none of the plan's monthly analyses. The first time an account opens a scored company it uses one of the plan's monthly analyses; after that it can be read again at no cost. The response includes an app link to the full analysis. Read-only.",
      ),
      inputSchema: { ticker: z.string().describe("Ticker symbol, e.g. NVDA") },
    },
    async ({ ticker }) => textResult(await callGateway("score", { ticker }, "get_stock_score")),
  );

  server.registerTool(
    "get_capabilities",
    readOnly(
      "Capabilities",
      "List what this connector can do: its tools, the contract names and the older names they answer to, the response envelope, and the data_status values. Read-only, makes no data request and spends nothing.",
    ),
    async () => textResult(JSON.stringify(capabilities(), null, 2)),
  );

  // --- More contract names ---------------------------------------------------
  // Same rule as above: same endpoint, so the same route and the same access
  // check (the route hardcodes its tool name; the `tool` argument is only the
  // log label). The old names stay.
  server.registerTool(
    "compare_companies",
    {
      ...readOnly("Compare companies", "Compare Returnolio scores and pillar breakdowns for up to 5 tickers side by side. The response includes an app link to the full comparison. Read-only."),
      inputSchema: { tickers: z.array(z.string()).describe("Up to 5 ticker symbols") },
    },
    async ({ tickers }) => textResult(await callGateway("compare", { tickers: tickers.join(",") }, "compare_stocks")),
  );

  server.registerTool(
    "screen_companies",
    {
      ...readOnly("Screen companies", "Screen the Returnolio universe by sector and minimum score and return the top-scored names, at most 15 rows per answer (some plans have a lower limit). A limit above the plan's row limit is refused. On the free plan the scores are delayed, and the response says so. The response includes an app link to the screener. Read-only."),
      inputSchema: {
        sector: z.string().optional().describe("Filter by sector (partial match)"),
        min_score: z.number().optional().describe("Minimum Returnolio score, 0 to 100"),
        limit: z.number().int().min(1).optional().describe("Rows to return; refused above the plan's row limit"),
      },
    },
    async ({ sector, min_score, limit }) =>
      textResult(await callGateway("screen", {
        sector,
        min_score: min_score != null ? String(min_score) : undefined,
        limit: limit != null ? String(limit) : undefined,
      }, "screen_stocks")),
  );

  server.registerTool(
    "get_top10_edition",
    readOnly("Top 10 edition", "Get the latest Top 10 edition this plan may read, with a one-line thesis per company. The response names the edition it is: paid plans get the newest, the free plan gets the edition three months behind the newest published one. The response includes an app link to the full rationale for each company. Read-only."),
    async () => textResult(await callGateway("top10", {}, "get_top10")),
  );

  server.registerTool(
    "get_live_track_record",
    readOnly("Live track record", "Get the live track record of Returnolio's Top 10 portfolio against the S&P 500 since inception (rebased to 100, at most one point a week), trailing returns, and the past editions this plan can open. Measured live results only. Information only, not a recommendation; past performance does not guarantee future results. The response includes an app link to the full track record. Read-only."),
    async () => textResult(await callGateway("track-record", {}, "get_top10_track_record")),
  );

  server.registerTool(
    "get_watchlist",
    {
      ...readOnly("Watchlist (read-only)", "Get the signed-in user's own Returnolio watchlist (their followed tickers) with their Returnolio score. No prices. Read-only mechanical readout, not advice. 20 companies a page; the answer says `has_more` and gives a `next_cursor` to ask for the next page. The response includes an app link to the watchlist."),
      inputSchema: PAGE_INPUT,
    },
    async (args) => textResult(await callGateway("watchlist", pageParams(args), "my_watchlist")),
  );

  server.registerTool(
    "get_portfolio_snapshot",
    readOnly("Portfolio snapshot (read-only)", "Get the signed-in user's own Returnolio portfolio: holdings aggregated with weighted-average cost basis (split-adjusted), each with shares, cost basis and Returnolio score, plus total cost. No prices, market value or profit/loss. This is a mechanical numbers-only readout, NOT analysis, a rating, or investment advice. Records are added with add_holding; the readout is aggregated and has no record ids. The response includes an app link to the portfolio."),
    async () => textResult(await callGateway("portfolio", {}, "my_portfolio")),
  );

  // --- Per-company detail ----------------------------------------------------
  // These open a company the way get_company_snapshot does: the same plan check
  // and the same monthly analysis (a ticker already opened is free to read
  // again). A company with no score returns a data_status and a reason instead.
  server.registerTool(
    "get_score_history",
    {
      ...readOnly("Score history", "Get one company's Returnolio score and pillar values over time, one point a month, up to 60 months. A pillar value that is null is unknown, not zero, and a point can carry a headline score while a pillar is null, so read each value on its own. How the pillars combine into the headline number is not published. Opens the company like get_company_snapshot does. The response includes an app link to the company page. Read-only."),
      inputSchema: {
        ticker: z.string().describe("Ticker symbol, e.g. NVDA"),
        months: z.number().int().min(3).max(60).optional().describe("History length in months, 3 to 60, default 24"),
      },
    },
    async ({ ticker, months }) =>
      textResult(await callGateway("score-history", { ticker, months: months != null ? String(months) : undefined }, "get_stock_score")),
  );

  server.registerTool(
    "get_valuation",
    {
      ...readOnly("Valuation", "Get what Returnolio's model says about one company's valuation: the margin of safety and the cash-flow upside in percent, or the plain reason there is none. These are model estimates, not forecasts or price targets, and no confidence interval is given because none is computed. Opens the company like get_company_snapshot does. The response includes an app link where fair value is drawn on the chart. Read-only."),
      inputSchema: { ticker: z.string().describe("Ticker symbol, e.g. NVDA") },
    },
    async ({ ticker }) => textResult(await callGateway("valuation", { ticker }, "get_stock_score")),
  );

  server.registerTool(
    "get_core_economic_profit",
    {
      ...readOnly("Core economic profit", "Get one company's core economic profit by fiscal year, as an amount of money in US dollars (converted from the filing currency) with revenue, operating profit after tax and cost of capital, kept separate from the normalized 0 to 100 score. Missing values are null, not zero. Opens the company like get_company_snapshot does. The response includes an app link to the company page. Read-only."),
      inputSchema: {
        ticker: z.string().describe("Ticker symbol, e.g. NVDA"),
        years: z.number().int().min(1).max(10).optional().describe("Fiscal years, 1 to 10, default 5"),
      },
    },
    async ({ ticker, years }) =>
      textResult(await callGateway("cep", { ticker, years: years != null ? String(years) : undefined }, "get_stock_score")),
  );

  server.registerTool(
    "get_methodology",
    {
      ...readOnly(
        "Methodology",
        "List Returnolio's published methodology pages (score, quality, core economic profit, margin of safety, fair value, momentum, smart money, Top 10 selection), or one by topic. Returns links only; the pages are the source. How the pillars combine into the headline score is not published. Read-only, makes no data request and spends nothing.",
      ),
      inputSchema: { topic: z.string().optional().describe("Topic key, e.g. 'core_economic_profit'; omit to list all") },
    },
    async ({ topic }) => textResult(JSON.stringify(methodology(topic), null, 2)),
  );

  // Where things are in the app: the gateway answers with the page
  // tours' own text, so the two never disagree. Same limits on `q` as the route
  // (trimmed, 1 to 80 characters), so a blank or overlong one stops here; with no
  // `q` none is sent and the answer is the guide to every tour screen (the main
  // screens, not every page: get_app_link is the fallback for the others).
  server.registerTool(
    "get_app_guide",
    {
      ...readOnly(
        "Where to find it in the app",
        "Find where a feature, screen or block sits on the main screens of the Returnolio app, for a question such as 'where do I see insider trades?'. The screen most about the question comes first with all its blocks; other screens that match follow with their matching blocks. Each screen carries this plan's limits on it. Without q, the guide to the app's main screens. It is not a full list of pages: Settings, Compare, Methodology and the company pages, for example, are not in it. When no block in the answer fits the question, get_app_link is the fallback; it may name a page. This tool describes where things are, not their data. For trades or account changes use get_app_link. The response includes an app link to each screen it returns. Read-only.",
      ),
      inputSchema: {
        q: z.string().trim().min(1).max(80).optional().describe("What the user is looking for, 1 to 80 characters, e.g. 'where do I see insider trades'; omit for the guide to the app's main screens (not a full list of pages). A q of only words like 'where do I see' gives that same guide"),
      },
    },
    async ({ q }) => textResult(await callGateway("app-guide", { q }, "get_app_guide")),
  );

  server.registerTool(
    "get_app_link",
    {
      ...readOnly(
        "Open in Returnolio app",
        "Return the Returnolio app link for an action this connector cannot perform (a trade, an alert subscription, a change to the account or plan, or personalized advice), or for a named page of the app. The reply says this connector cannot do that and gives the link, with a note to open it in a browser if it is not clickable.",
      ),
      inputSchema: {
        action: z
          .string()
          .describe(
            "What the user wants to do, e.g. 'buy a stock', 'set an alert', 'see the Top 10', 'see IPOs'",
          ),
      },
    },
    async ({ action }) => textResult(appLinkMessage(action)),
  );

  // ---- Change tools --------------------------------------------------------
  // Each one sends ONE change to the user's own watchlist or portfolio. The gateway decides:
  // the connection must hold the write grant, and by default the change waits for the user's
  // approval in the app. Nothing here can touch another user's data, trade, or change more than
  // one record, and none of them takes a user id (the token is the user).
  const KEY = z.string().min(8).max(64).regex(/^[A-Za-z0-9_.:-]+$/).optional().describe("Optional. Reuse the same value only to retry a call that failed or timed out. To see whether a change was approved, use get_change_status");
  const CHANGE_NOTE = "Returns `pending` (waiting for the user's OK in Returnolio) or `applied`, with a change_id. Do not call it again for a pending change; tell the user it is waiting, and use get_change_status to see later whether it was approved. Not investment advice.";

  const writeTool = (
    name: (typeof WRITE_TOOL_NAMES)[number],
    title: string,
    description: string,
    inputSchema: Record<string, z.ZodType>,
    destructive: boolean,
    idempotent: boolean,
  ) =>
    server.registerTool(
      name,
      {
        title,
        description: `${description} ${CHANGE_NOTE}`,
        inputSchema: { ...inputSchema, idempotency_key: KEY },
        annotations: { title, readOnlyHint: false, destructiveHint: destructive, idempotentHint: idempotent, openWorldHint: false },
      },
      async (args: Record<string, unknown>) => {
        const body = { ...args, kind: name, idempotency_key: changeKey(args) };
        return textResult(await callGateway("changes", {}, name, { method: "POST", body }));
      },
    );

  const ASSET = z.string().max(200).optional().describe("Company name, only if the user gave one");
  const NOTES = z.string().max(2000).optional().describe("A note, only if the user gave one");
  writeTool(
    "add_holding",
    "Add a holding to my portfolio",
    "Record one purchase in the signed-in user's own Returnolio portfolio: the ticker, the number of shares, the price paid per share and the date, as the user told you. Do not guess any of them. Two identical purchases waiting for approval at the same time count as one; to record a second identical lot, wait until the first was decided.",
    {
      ticker: z.string().min(1).max(20).describe("Ticker symbol, e.g. NVDA"),
      shares: z.number().positive().describe("Number of shares"),
      price: z.number().min(0).describe("Price paid per share"),
      executed_at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("Purchase date, YYYY-MM-DD"),
      asset_type: z.enum(["stock", "crypto", "etf", "bond", "cash"]).optional().describe("Default stock"),
      asset_name: ASSET,
      notes: NOTES,
    },
    false,
    false, // a second call after the first was applied records a second lot
  );
  writeTool(
    "update_holding",
    "Change one holding record",
    "Overwrite the shares, price, date or note of ONE existing record in the user's portfolio, by its transaction_id, which get_change_status returns once an add_holding was applied (records not added through this connector have no id here). The old values are replaced. Send only what changes.",
    {
      transaction_id: z.string().uuid().describe("The record's id"),
      shares: z.number().positive().optional(),
      price: z.number().min(0).optional(),
      executed_at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("YYYY-MM-DD"),
      notes: z.string().max(2000).nullable().optional().describe("null removes the note"),
    },
    true, // overwrites an existing record, so it is marked destructive
    true,
  );
  writeTool(
    "remove_holding",
    "Remove one holding record",
    "Remove ONE record from the user's portfolio, by its transaction_id. There is no way to remove everything at once.",
    { transaction_id: z.string().uuid().describe("The record's id") },
    true,
    true,
  );
  writeTool(
    "add_to_watchlist",
    "Add a company to my watchlist",
    "Add ONE company to the signed-in user's own Returnolio watchlist.",
    {
      ticker: z.string().min(1).max(20).describe("Ticker symbol, e.g. NVDA"),
      asset_type: z.enum(["stock", "ipo", "crypto", "etf"]).optional().describe("Default stock"),
      asset_name: ASSET,
      notes: NOTES,
    },
    false,
    true,
  );
  writeTool(
    "remove_from_watchlist",
    "Remove a company from my watchlist",
    "Remove ONE company from the signed-in user's own Returnolio watchlist. There is no way to clear the whole list.",
    { ticker: z.string().min(1).max(20).describe("Ticker symbol") },
    true,
    true,
  );

  // Reads back what became of ONE change this connection asked for. Never sends or repeats a change.
  server.registerTool(
    "get_change_status",
    {
      ...readOnly(
        "Status of a change",
        "Get what became of one change you asked for (pending, applied, rejected, expired or undone), by its change_id. An applied add_holding also returns its transaction_id. Only changes asked for through this connection. It never repeats or sends a change. Read-only.",
      ),
      inputSchema: { change_id: z.string().uuid().describe("The change_id from the answer to the change request") },
    },
    async ({ change_id }) => textResult(await callGateway("changes", { change_id }, "get_change_status")),
  );

  return server;
}
