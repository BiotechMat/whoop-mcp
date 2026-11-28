# whoop-mcp

A personal, single-user [MCP](https://modelcontextprotocol.io) server for one WHOOP account, with optional Withings and tools.fit data alongside. It runs on Vercel and lets ChatGPT, Claude and other MCP clients read your WHOOP recovery, HRV, sleep, strain and workout data through WHOOP's official Developer API v2.

- **MCP endpoint:** `https://<your-domain>/api/mcp` (Streamable HTTP)
- **Read-only.** There is no database, no user accounts and no dashboard.

## How it works

```
ChatGPT / Claude ──OAuth 2.1 (this app)──▶ /api/mcp ──▶ WHOOP API v2
                                              │
                         WHOOP tokens (AES-GCM encrypted, private Vercel Blob)
```

There are two separate auth systems:

1. **WHOOP OAuth.** You connect your WHOOP account once, at `/whoop/connect`. The access and refresh tokens are encrypted with a key derived from `APP_SECRET` and saved as a single private Vercel Blob. Access tokens refresh automatically. WHOOP rotates refresh tokens, and the newest one is always saved, using ETag-conditional writes to handle races between function instances. These tokens never reach any MCP client.
2. **MCP client OAuth.** The app has a small built-in OAuth 2.1 authorization server, because ChatGPT only supports OAuth for authenticated servers:
   - discovery via `/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server`
   - client registration via DCR (`/oauth/register`) or Client ID Metadata Documents
   - PKCE S256 required
   - tokens bound to the `/api/mcp` audience
   - `iss` returned on redirects (RFC 9207)

   The consent screen asks for your **owner passphrase** (`OWNER_PASSWORD`). Redirects are only allowed to chatgpt.com, claude.ai, claude.com and localhost. All MCP tokens are stateless and encrypted. Access tokens last 1 hour. Refresh tokens last 180 days and rotate on each use.

## Tools

| Tool | What it returns |
|---|---|
| `whoop_today` | Latest recovery (score, HRV, RHR, SpO2, skin temp), last night's sleep, current cycle strain, today's workouts and naps |
| `whoop_recovery` | Daily recovery records for a date range |
| `whoop_sleep` | Sleep sessions: stages, need, performance, efficiency, consistency, respiratory rate (naps optional) |
| `whoop_workouts` | Workouts: sport, duration, strain, HR, kcal, distance, HR-zone minutes (optional sport filter) |
| `whoop_cycles` | Physiological cycles: day strain, kcal, average/max HR |
| `whoop_trends` | 7–365-day stats (mean, sd, min, max, n, slope per week) for every metric, with weekly or daily rows and workouts by sport |
| `whoop_summary` | Recent window compared with a baseline window, daily rows, body measurements, sleep debt |

Optional, when `FITTOOLS_API_TOKEN` is set (see "tools.fit" below):

| Tool | What it returns |
|---|---|
| `fittools_workouts` | Strength training logged in the tools.fit gym tracker: exercises, every completed set (kg, reps, RPE), volume, estimated 1RM. `exercise` narrows to one lift and adds its all-time bests |
| `fittools_routines` | Saved routines: planned sets and scheduled weekdays |
| `fittools_food_diary` | Food diary: per-day kcal, protein, fat, carbs and water, plus each logged food |
| `fittools_data` | Other documents saved to the tools.fit account (body metrics, calculator history, targets, supplements). Blood results are excluded by tools.fit |

Optional, when `WITHINGS_CLIENT_ID` and `WITHINGS_CLIENT_SECRET` are set (see "Withings" below):

| Tool | What it returns |
|---|---|
| `withings_body` | One record per weigh-in or reading: weight, fat %, muscle, bone, hydration, visceral fat, blood pressure, heart rate, pulse wave velocity, vascular age, SpO2, temperature, plus the weight change across the range |
| `withings_activity` | Daily steps, distance, floors, active minutes by intensity, calories, heart rate |
| `withings_sleep` | Sleep summaries: stages, efficiency, wake-ups, sleep score, heart and respiratory rate, snoring |
| `withings_workouts` | Workouts recorded by Withings: activity, duration, calories, distance, heart-rate zones |

Conventions:

- Dates are `YYYY-MM-DD` in your local time. Each WHOOP day is labelled by the date you woke up.
- Key suffixes give the unit: `_pct`, `_ms`, `_bpm`, `_h`, `_min`, `_kcal`, `_c`.
- `null` means WHOOP has no value: not yet scored, unscorable, or not measured.
- List tools return newest first. If a result was cut short, it includes `continue_with: {start_date, end_date}` for fetching the next page.

## Environment variables (Vercel → Production)

| Name | Purpose |
|---|---|
| `WHOOP_CLIENT_ID`, `WHOOP_CLIENT_SECRET` | From your WHOOP developer app |
| `OWNER_PASSWORD` | Passphrase you type on the connect and consent screens (also kept in local `.env.local`) |
| `APP_SECRET` | Master key, at least 32 characters. Changing it invalidates the stored WHOOP tokens and all MCP sessions. |
| `BLOB_READ_WRITE_TOKEN` | Added automatically when the Blob store is connected |
| `PUBLIC_BASE_URL` | Optional. Defaults to `https://$VERCEL_PROJECT_PRODUCTION_URL`. |
| `MCP_TOKEN_VERSION` | Optional. Bump it to revoke every connected MCP client. |
| `WITHINGS_CLIENT_ID`, `WITHINGS_CLIENT_SECRET` | Optional. From your Withings developer application. Turns on the `withings_*` tools and `/withings/connect`. |
| `ALLOW_WITHINGS_ACCOUNT_CHANGE` | Optional. `true` to allow binding a different Withings account. |
| `FITTOOLS_API_TOKEN` | Optional. Turns on the `fittools_*` tools. Must equal `OWNER_API_TOKEN` on the tools.fit Vercel project. |
| `FITTOOLS_API_URL` | Optional. Defaults to `https://tools.fit`. |
| `FITTOOLS_TIME_ZONE` | Optional IANA zone for tools.fit dates. tools.fit defaults to `Europe/London`. |

## tools.fit

The `fittools_*` tools read the owner's own gym tracker and food diary from tools.fit, through its read-only owner API (`/api/owner/*`, documented in that repo's `OWNER-API.md`). This server only forwards the request with a shared secret; tools.fit does the shaping.

To switch it on:

1. Generate a secret: `openssl rand -base64 48`.
2. On the **tools.fit** Vercel project set `OWNER_API_TOKEN` to it and `OWNER_API_EMAIL` to your tools.fit account email, then redeploy.
3. On **this** project set `FITTOOLS_API_TOKEN` to the same secret, then redeploy.
4. Reconnect the connector in Claude or ChatGPT if the new tools do not appear (clients cache the tool list).

With `FITTOOLS_API_TOKEN` unset the tools are not registered and this is a WHOOP-only server. The token never reaches an MCP client.

## Withings

The `withings_*` tools read the owner's Withings account through the Withings public health data API (the standard OAuth 2.0 web flow, with the `user.info`, `user.metrics` and `user.activity` scopes). It works the same way as WHOOP: you connect once, the tokens are encrypted into their own private Vercel Blob (`withings/tokens.enc`), access tokens (3 hours) refresh automatically and the rotating refresh token is always saved.

To switch it on:

1. At https://developer.withings.com/dashboard/ create an application (Public API integration). Set the callback URL to `https://<your-domain>/withings/callback`.
2. Set `WITHINGS_CLIENT_ID` and `WITHINGS_CLIENT_SECRET` on this Vercel project (Production), then redeploy.
3. Visit `https://<your-domain>/withings/connect`, enter the owner passphrase and approve access at Withings.
4. Reconnect the connector in Claude or ChatGPT if the new tools do not appear.

- **Withings disconnected** (a tool says "Withings authorisation required"): visit `/withings/connect` again.
- Withings refresh tokens last a year and are renewed on every refresh, so regular use keeps the connection alive.
- Which measurements appear depends on the devices you own. A measurement type this server has no name for is returned as `type_<code>`.

## Maintenance

- **Redeploy:** `vercel deploy --prod`. You can also push to the linked Git repo, if one is connected.
- **Run tests:** `npm test`. The tests run against a mock WHOOP API, a mock Withings API and a mock tools.fit, covering OAuth, token refresh and rotation, auth enforcement, the tools, pagination and errors.
- **Local dev:** `vercel env pull .env.development.local`, then `npm run dev`. Without a Blob token, local dev uses in-memory storage.
- **WHOOP disconnected** (a tool says "WHOOP authorisation required"): visit `https://<domain>/whoop/connect` again.
- **Revoke ChatGPT/Claude access:** change `MCP_TOKEN_VERSION`, then redeploy. Every client has to reconnect.
- **Rotate the owner passphrase:** update `OWNER_PASSWORD` in Vercel, then redeploy. Existing sessions keep working.
- **Logs:** `vercel logs <deployment-url>`.
- **WHOOP limits:** 100 requests/min and 10,000/day. A 180-day `whoop_trends` call uses about 30 requests.

## Deployment

- Production: https://whoop-mcp-five-snowy.vercel.app (Vercel project `whoop-mcp`)
- MCP endpoint: https://whoop-mcp-five-snowy.vercel.app/api/mcp
- WHOOP redirect URI: https://whoop-mcp-five-snowy.vercel.app/whoop/callback

## Connecting clients

**ChatGPT:** turn on Developer mode, then add a custom MCP server. Use the URL above with OAuth authentication and leave the client ID and secret blank. In the sign-in popup, enter your owner passphrase and click Allow.

**Claude:** go to Settings → Connectors → Add custom connector and paste the URL above. Leave the OAuth fields at their defaults. Click Connect, then enter your passphrase and click Allow.
