# Returnolio MCP server

This is the MCP server behind `https://mcp.returnolio.com/mcp`. It gives Claude, ChatGPT and
other MCP clients Returnolio's stock research for a signed-in user: company scores and their
history, core economic profit, margin of safety, the monthly Top 10 with its live track record,
the screener and the events calendar. You can also ask it to keep your Returnolio watchlist and
portfolio records up to date.

It is listed in the official MCP Registry as `com.returnolio/returnolio`.

## Connect

In Claude: Settings › Connectors › Add custom connector, then paste
`https://mcp.returnolio.com/mcp`. You sign in with your Returnolio account. A Returnolio plan
decides which tools answer. Setup for other clients is at
https://returnolio.com/docs/features/mcp

## Tools

Most tools only read. Five of them propose a change to your own watchlist or portfolio records,
one record per call. You choose on the consent screen whether a client may propose changes at
all, and each change waits for your OK in Returnolio unless you turn that off for the
connection. No tool can place a trade or move money.

| Tool | What it does |
| --- | --- |
| `get_company_snapshot` | The score of one company with four pillar values (Quality, Earnings-Power, Value Margin-of-Safety, Momentum) and its margin of safety |
| `get_score_history` | Score and pillar values by month, up to 60 months |
| `get_valuation` | Margin of safety and cash-flow upside, in percent |
| `get_core_economic_profit` | Core economic profit by fiscal year, up to 10 years |
| `compare_companies` | Up to five companies side by side |
| `screen_companies` | Top-scored companies by sector and minimum score |
| `resolve_company` | Finds a company by name or ticker |
| `get_top10_edition` | The newest monthly Top 10 your plan includes, with a short thesis per company |
| `get_live_track_record` | The live Top 10 track record next to the S&P 500 |
| `get_moonshot` | The Moonshot Detected companies in the Top 10 |
| `get_market_overview` | US inflation and the policy rate |
| `get_calendar` | Upcoming earnings, dividends, splits and IPOs |
| `get_watchlist` | Your own watchlist |
| `get_portfolio_snapshot` | Your own holdings, as numbers only |
| `add_to_watchlist`, `remove_from_watchlist` | Propose a change to your watchlist |
| `add_holding`, `update_holding`, `remove_holding` | Propose a change to your portfolio records |
| `get_change_status` | Tells whether a proposed change was approved |
| `get_methodology` | Links to our published method pages |
| `get_app_guide` | Tells where something is in the app |
| `get_app_link` | A link to the matching page in the app |
| `get_capabilities` | What this connector can do |

The live server lists these 24 tools since version 1.6.4, 29 December 2026. Eight older names
are no longer listed but still work, so an existing connection keeps going: `get_stock_score`,
`search_tickers`, `compare_stocks`, `screen_stocks`, `get_top10`, `get_top10_track_record`,
`my_watchlist` and `my_portfolio`.

## How it is built

The server is thin on purpose. It holds no database credentials and makes no product
decisions. Each tool call goes to the Returnolio web app's gateway, which checks the user's
plan again, applies rate limits, caps result sizes and attaches the disclaimer.

- **Sign-in:** OAuth. Access tokens are signed by the web app with an Ed25519 private key.
  This server holds only the public key, so it can check a token but cannot make one.
- **Calls to the gateway** carry a signature over the path, the query string, the token and,
  for a change, the request body, so a token copied by hand cannot be replayed against the
  gateway.
- **Limits:** live sessions per user and per server, an idle timeout, and rate limits on
  opening sessions. All are set by environment variables (`src/config.ts`).
- **Fails closed:** the server will not start without a valid public key and service secret.
  It logs the variable's name, never its value.
- **Logs:** one JSON line per event. Tokens and email addresses are dropped or masked
  (`src/log.ts`).

## Run it yourself

```bash
cp .env.example .env   # fill in MCP_JWT_PUBLIC_KEY and MCP_SERVICE_SECRET
npm ci
npm test               # typecheck, build and every test
npm start
```

Without a Returnolio gateway behind it the server starts, but every tool that reads your data or ours fails.
The code is here so you can read how it handles your sign-in and your data.

## Security

Please report a vulnerability as described at https://returnolio.com/.well-known/security.txt
