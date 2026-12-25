# SteamFarmer · SamRewritten Web Edition

Web control room for Steam session farming, automatic trading-card drops, and complete [SamRewritten](https://github.com/PaulCombal/SamRewritten) achievement and statistics management directly from the browser (desktop & mobile) without opening the Steam desktop client.

## Key Features

- **Steam onboarding without saving the Steam password**: Open the dashboard, complete the personal security setup, and connect your personal Steam account with Steam Guard or a QR code. Sessions are encrypted locally in the server vault and can be signed out or removed at any time. The panel keeps a single personal account.
- **Dashboard access**: The panel stays closed until the owner enrolls. First visit asks for the setup key, then shows the TOTP QR, the 8 recovery codes, and the first 6-digit confirmation. A Passkey can be added afterwards. Daily login is Passkey, authenticator code, or a one-time recovery code. Authenticator codes cannot be reused. There is no guest session and no dashboard password.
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
Open `http://127.0.0.1:8000` in your browser. On the first visit, enter the setup key saved in `data/panel-setup-key.txt` (or `PANEL_SETUP_KEY`), complete the authenticator setup, then connect your personal Steam account.

### Render Deployment
- **Build Command**: `npm ci --omit=dev`
- **Start Command**: `npm start`
- **Health Check Path**: `/healthz`

Optional environment variables:
- `PUBLIC_ORIGIN`: Your public HTTPS URL (automatically detected on Render via `RENDER_EXTERNAL_URL`).
- `PANEL_SETUP_KEY`: Required to enroll the dashboard the first time. Without it, the server generates a key and stores it in the local vault. On a public URL, set this before opening the setup screen so a stranger cannot enroll their own authenticator.
- `PANEL_TOTP_SECRET`: Base32 TOTP secret. Set this on Render so a restart without disk or Postgres still accepts your authenticator codes.
- `PANEL_RECOVERY_KEY`: Optional persistent recovery key for the same restart case. Unlike the 8 one-time codes, this env key is not consumed.
- `APP_DATABASE_URL` and `APP_STATE_KEY`: PostgreSQL persistence for encrypted panel state. These are independent of Steam autologin.
- `ACHIEVEMENT_DATABASE_URL`: Persistent achievement write history and timed-job tables.
- `ENABLE_ENV_AUTOLOGIN=1`: Set to `1` only if you want `STEAM_REFRESH_TOKEN` to auto-load the personal account on startup. By default, Steam tokens from the environment are ignored so you can sign in through the web UI.

## Testing & Verification
```sh
npm run check
npm test
npm run test:memory
npm audit --omit=dev
```

### First use on Render
1. Deploy and open the public URL.
2. If `PANEL_TOTP_SECRET` is not set, enter `PANEL_SETUP_KEY`, scan the QR, store the recovery codes, and confirm the first authenticator code.
3. Add a Passkey for this PC or phone from **Security**.
4. For a free Render instance without persistent disk, set `PANEL_TOTP_SECRET` (and optionally `PANEL_RECOVERY_KEY`) before the first restart.
