# SteamFarmer · SamRewritten Web Edition

Web control room for Steam session farming, automatic trading-card drops, and complete [SamRewritten](https://github.com/PaulCombal/SamRewritten) achievement and statistics management directly from the browser (desktop & mobile) without opening the Steam desktop client.

## Key Features

- **Steam onboarding without saving the Steam password**: Open the dashboard and click **+ Add Account** to sign in with a Steam account and Steam Guard code, or with a QR code. Sessions are encrypted locally in the server vault and can be signed out or removed at any time.
- **Dashboard access**: A browser can open a guest session automatically. The dashboard password (`PANEL_PASSWORD`, or a password written to `data/initial-panel-password.txt` on first start) grants owner access to every saved profile, the global Discord webhook, and the shared timezone.
- **1-Click Achievement Unlock & Lock (SamRewritten Protocol)**:
  - **Unlock / Lock Individual Achievements**: Instant 1-click toggle per achievement row via `CMsgClientStoreUserStats2`.
  - **Bulk Operations**: **Unlock all**, **Lock all**, **Select page**, **Invert**, and **Commit (N)** across up to 8,192 achievements per game, plus **Unlock all in listed games** / **Lock all in listed games** across your game list.
  - **4-Tier Adaptive Removal Engine**: Clears achievement bits and resets linked progress counters reliably (including `ResetAllStats` fallback with automatic restoration of remaining unlocked achievements).
- **Real-Time Statistics Editor (`INT` & `FLOAT`)**:
  - Inspect and modify personal integer (`INT`) and IEEE-754 decimal (`FLOAT`) game statistics directly, validate schema bounds and `incrementonly` flags, or **Reset all stats** while preserving unlocked achievements.
- **Timed Modifications & Copy User Timings**:
  - Schedule automatic achievement unlocks or removals over seconds, minutes, or hours with **Even**, **Random**, **Natural**, or **Platinum** spacing.
  - Queues persist locally in `data/timed-jobs.json` and, when PostgreSQL is configured, in `steamfarmer_timed_jobs` / `steamfarmer_timed_queue`.
  - Each automatic write is re-read from Steam. Unconfirmed results retry with backoff; repeated definitive failures pause the job. Pause, resume, cancel, and last-error details are shown in the panel.
  - Copy another Steam player's unlock order and relative timestamps from a SteamID64, Steam Community URL, SteamHunters URL, or XML/JSON dump.
- **JSON Import/Export, Analytics & 1-Click Undo**:
  - Export and import full game snapshots (`achievements` + `stats`) as JSON.
  - Inspect completion metrics, detect irregular unlock timestamp bursts, and revert the last operation in 1 click (**Undo last change**).
  - **Silent Mode**: Modify achievements and statistics without leaving the game displayed as *In-Game* on your Steam profile.
- **Hour & Card Farming**:
  - Idle up to 32 games simultaneously, automatically scan Steam badges for pending trading-card drops, set custom status messages, and configure automatic sleep schedules.

## Quick Start (Local or Render)

### Requirements
- Node.js 22+

### Local Setup
```sh
npm ci
npm start
```
Open `http://127.0.0.1:8000` in your browser. Use **+ Add Account** to connect a Steam account. To manage every profile on the server, sign in with the dashboard password.

### Render Deployment
- **Build Command**: `npm ci --omit=dev`
- **Start Command**: `npm start`
- **Health Check Path**: `/healthz`

Optional environment variables:
- `PUBLIC_ORIGIN`: Your public HTTPS URL (automatically detected on Render via `RENDER_EXTERNAL_URL`).
- `PANEL_PASSWORD`: Dashboard owner password (12 to 256 characters). If omitted, a password is generated and saved to `data/initial-panel-password.txt`.
- `APP_DATABASE_URL` and `APP_STATE_KEY`: PostgreSQL persistence for encrypted panel state. These are independent of Steam autologin.
- `ACHIEVEMENT_DATABASE_URL`: Persistent achievement write history and timed-job tables.
- `ENABLE_ENV_AUTOLOGIN=1`: Set to `1` only if you want `STEAM_REFRESH_TOKEN` to auto-load a default account on startup. By default, Steam tokens from the environment are ignored so any user can sign in through the web UI.

## Testing & Verification
```sh
npm run check
npm test
npm run test:memory
npm audit --omit=dev
```
