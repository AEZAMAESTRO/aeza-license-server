# Aeza Chess — licence API + Discord bot

**Live:** https://aeza-chess-license.fly.dev (Fly.io, app `aeza-chess-license`, region `fra`, always on).


Hosts the licence server and the private Discord key bot for Aeza Chess.

- `POST /v1/login` — activate / validate a key (single-PC lock)
- `POST /v1/heartbeat` — live check every 3 s (a stopped key answers `SESSION_ENDED`)
- `POST /v1/logout` — end a session
- `/admin/*` — owner API used by the Discord bot (Bearer `ADMIN_TOKEN`)
- Discord slash commands (`/create`, `/keys`, `/key`, `/stop`, `/resume`, `/extend`, `/logout`, `/unbind`, `/stats`, `/panel`, `/link`, `/help`) and the control panel

## Run locally

```powershell
npm install
$env:PORT="8787"; node src/index.js
```

## Deploy on Render

| Setting | Value |
|---|---|
| Runtime | Node |
| Build command | `npm install` |
| Start command | `node src/index.js` |
| Health check path | `/health` |
| Region | Frankfurt (closest to the Middle East) |
| Instance | Free (cold start ~30–50 s if idle because the disk is ephemeral) — Starter removes spin-down |

Environment variables:

| Key | Value |
|---|---|
| `ADMIN_TOKEN` | same secret the bot uses |
| `KEY_PEPPER` | **must match** the old server (`aeza-chess-pepper-v1`) or existing keys won't validate |
| `DISCORD_TOKEN` | bot token |
| `OWNER_IDS` | comma-separated Discord IDs allowed to manage keys |
| `GUILD_ID` | Aeza Chess guild ID |
| `GUILD_INFO_CHANNEL_ID` | channel where the control panel is posted |
| `STATE_GIST_ID` | private gist that mirrors `db.json` + `bot-config.json` (Render's disk is ephemeral) |
| `STATE_GIST_TOKEN` | GitHub token with `gist` scope, used to read/write that gist |

### Persistence

Render's free instances reset their disk on every deploy/spin-down. To keep keys, `src/persist.js` mirrors `data/db.json` and `data/bot-config.json` to a **private gist**:

- on boot: pull gist → write local files → open DB
- every ~2 s: if a file changed, push it to the gist (debounced)
- on `SIGTERM`/`SIGINT`: final push

### Notes

- The app must point to the Render URL (`https://<service>.onrender.com`). It tries URLs in order, so keeping the localhost fallback is harmless.
- While the service sleeps, the first request wakes it (~30–50 s). The desktop app timeout is 8 s, so a cold start shows "Cannot reach…" until the service is warm — use a paid instance or a monitor ping to avoid that.


## Always-on hosting (FPS.ms) + daily renewal

- Public HTTPS URL: https://pale-bolt.hostedbyfps.com
- Direct endpoint: gold.kiwi.fpsorchard.com:10045
- `.github/workflows/fps-renew.yml` runs every 3 h in GitHub Actions, opens the FPS billing page in a cloud browser and clicks "Add 24 hours" whenever the renewal window is open.
- Secret: `FPS_COOKIES` = Playwright cookie JSON (long-lived `remember_web` cookie for panel.fps.ms).
