# Raspberry Pi 4 deployment guide

This guide covers deploying crypto-tracker (base-evm-whale-tracker) on a Raspberry Pi 4 with systemd auto-start. The README has a shorter version.

## 1. Prerequisites

- Raspberry Pi 4 (2 GB or more) running Raspberry Pi OS 64-bit.
- Node.js 22 or later (`node -v`). Install with NodeSource or nvm.
- git (`sudo apt-get install -y git`).

## 2. Get the code

Option A, git:
```bash
git clone https://github.com/Dawe583/crypto-tracker.git ~/crypto-tracker
cd ~/crypto-tracker
```

Option B, rsync from a workstation (excludes local secrets and state):
```bash
rsync -avz --exclude node_modules --exclude .env --exclude 'data/*_state.json' --exclude 'data/signal_state.json.tmp' \
  ./crypto-tracker/ <USER>@<PI_HOST>:/home/<USER>/crypto-tracker/
```

## 3. Install dependencies
```bash
npm ci
```
devDependencies are needed because `npm start` runs TypeScript through tsx.

## 4. Configure
```bash
cp .env.example .env
chmod 600 .env
nano .env
```
Fill in the RPC WebSocket URLs, Telegram credentials, and any optional keys. See the README configuration table.

Edit `data/watchlist.json` with verified addresses. Template entries are skipped.

Verify factory and token addresses in `src/config.ts` and `src/gold_rwa.ts` on the block explorer.

## 5. Smoke test
```bash
npm start
```
Look for the startup line `Base & EVM whale tracker running`. Stop with Ctrl+C.

## 6. Install the systemd service
```bash
cd ~/crypto-tracker
sudo cp deploy/whale-tracker.service /etc/systemd/system/whale-tracker.service
sudo sed -i "s|<USER>|$USER|; s|<APP_DIR>|$PWD|g" /etc/systemd/system/whale-tracker.service
which npm   # if not /usr/bin/npm, edit ExecStart and add its Node.js bin directory to Environment=PATH
sudo systemctl daemon-reload
sudo systemctl enable --now whale-tracker
sudo systemctl status whale-tracker
```

## 7. Operate
```bash
journalctl -u whale-tracker -f                 # live logs
journalctl -u whale-tracker --since today      # today's logs
sudo systemctl restart whale-tracker           # after config changes
sudo systemctl stop whale-tracker
sudo systemctl disable whale-tracker           # no auto-start on boot
```

## 8. Update
```bash
cd ~/crypto-tracker && git pull && npm ci && sudo systemctl restart whale-tracker
```

## Notes
- Public RPCs rate-limit event filters. For reliable operation, set `BASE_RPC_WS` and `ETH_RPC_WS` to a WebSocket provider.
- `npm run build` writes `dist/`, but the service does not need it.
- Back up `data/gold_state.json` and `data/signal_state.json` to retain gold alert levels and recent daemon alerts.
- Keep `.env` at `chmod 600`. It holds bot tokens and API keys.

# Vercel paper engine and deck

Use the existing Vercel project with Appwrite TablesDB as the paper-engine
store. An external scheduler calls the Vercel function on a five-minute
schedule. The
runner uses public exchange candles and simulated fills only. It does not
start the chain listener or Gold RWA monitor, or offer a remote stop action.

1. In Appwrite, create database `paper_engine` with:
   - table `state`: integer `slot` and `seq`, string(128) `hash`, optional
     longtext `checkpoint`, required longtext `deck`; create row `singleton`
     with `slot=-1`, `seq=-1`, `hash='GENESIS'`, empty checkpoint, `deck='{}'`.
   - table `ledger`: integer `seq` and `ts`, string(32) `type`, string(128)
     `prevHash` and `hash`, required longtext `payload`.
   Keep table permissions empty; only the server API key should access them.
2. Create a narrowly scoped project API key with `databases.read`,
   `rows.read`, and `rows.write`.
3. In **Production** on Vercel, set the server-only variables:

   | Variable | Purpose |
   | --- | --- |
   | `APPWRITE_ENDPOINT` | Appwrite `/v1` HTTPS endpoint |
   | `APPWRITE_PROJECT_ID` | Appwrite project ID |
   | `APPWRITE_DATABASE_ID` | `paper_engine` |
   | `APPWRITE_API_KEY` | Narrowly scoped server key from step 2 |
   | `CRON_SECRET` | Random bearer secret shared only with the scheduler |
   | `CRON_SECRET_ALT` | Optional second scheduler secret for a backup scheduler |
   | `API_TOKEN` | Different random token given to authorized deck viewers |

   Leave `ENGINE_API_ORIGIN` unset for same-deployment reads. Do not copy
   production credentials into Preview or into the static deck.
4. Deploy through the project's release workflow. In GitHub, add repository
   secret `PAPER_ENGINE_CRON_SECRET` with the same value as `CRON_SECRET`; the
   checked-in `paper-engine-cron` Actions workflow posts to the production
   `/api/cron/paper-engine` endpoint on GitHub Actions’ five-minute schedule. Optionally set repository
   variable `PAPER_ENGINE_CRON_URL` when using another production host. Never
   put the bearer secret in code or workflow YAML. `CRON_SECRET_ALT` may be
   configured when a second scheduler must authenticate independently without
   rotating the primary GitHub Actions secret.
5. Confirm a 200 response with `committed: true`, then a fresh authenticated
   snapshot with a recent `cycleAt`. Confirm the deck leaves demo mode after
   entering its separate read token. A successful scheduler job alone means
   only that the HTTP request was accepted, not that the engine committed.

Appwrite commits the position and risk checkpoint, deck snapshot and ledger
batch in one transaction; an overlapping job cannot commit on an old head.
Check the Vercel function logs if the snapshot stops updating. The deck falls
back to labeled demo data when there is no first cycle or the last cycle is
more than fifteen minutes old. Monitor Appwrite row usage and database growth:
the paper ledger is append-only and is not automatically pruned.

## Legacy Supabase backend

The Supabase migration and cron SQL remain available for the older backend.
When `APPWRITE_ENDPOINT`, `APPWRITE_PROJECT_ID`, and `APPWRITE_API_KEY` are
set, Appwrite takes precedence; otherwise `SUPABASE_URL` and
`SUPABASE_SECRET_KEY` select the legacy Postgres RPC store. Do not run both
backends against the same production deployment.
