# whoop-mcp

A personal, single-user [MCP](https://modelcontextprotocol.io) server for one WHOOP account. It runs on Vercel and lets ChatGPT, Claude and other MCP clients read your WHOOP recovery, HRV, sleep, strain and workout data through WHOOP's official Developer API v2.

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

## Maintenance

- **Redeploy:** `vercel deploy --prod`. You can also push to the linked Git repo, if one is connected.
- **Run tests:** `npm test`. There are 48 tests against a mock WHOOP API, covering OAuth, token refresh and rotation, auth enforcement, the tools, pagination and errors.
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
