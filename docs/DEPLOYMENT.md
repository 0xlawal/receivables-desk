# Deployment guide

## Two ways to deploy

### Option A — split: frontend on Vercel, API on Render (recommended for this product)

The SQLite database needs a persistent disk, which serverless hosting (Vercel) cannot provide. So the API goes to Render and the SPA to Vercel; they talk cross-origin with credentialed cookies.

**1. Backend → Render (Web Service)**
- Root directory: `server` (the SPA is built on Vercel, so Render needs only the API)
- Build command: `npm ci`
- Start command: `npm start`
- Health check path: `/api/health`
- Environment:
  - `DATA_DIR=/data`
  - `CORS_ORIGIN=https://your-app.vercel.app` (comma-separated for multiple)
  - `SECURE_COOKIES=1` (Render terminates TLS; cookies then require HTTPS)
- Attach a **Persistent Disk** mounted at `/data` (this is where the SQLite DB and uploads live).

> **The disk is mandatory, and it requires a paid instance (Starter, ~$7/mo).**
> Render does not offer persistent disks on the free tier. Without one, `DATA_DIR`
> sits on ephemeral storage and **every deploy, restart or idle spin-down erases the
> entire database** — customers, invoices, allocations, disputes and the audit log.
> There is no degraded-but-safe mode: free tier means data loss, not slow data.
> If you cannot pay, the alternative is porting the data layer to Postgres
> (Neon/Supabase free tier) — a substantial change, not a config flag.

- Note: on a paid instance the service stays warm; on free it sleeps after idle and the first request is slow.

**2. Frontend → Vercel**
- Import the repo, set **Root Directory: `web`**. `web/vercel.json` already handles the SPA rewrite and build.
- Environment variable: `VITE_API_BASE=https://your-api.onrender.com` (no trailing slash). Without it the SPA assumes same-origin (Option B).
- Every push to `main` redeploys automatically.

**3. Cookies across origins**
- The API sets `rd_session` with `SameSite=None` behaviour only when `SECURE_COOKIES=1` and the request is cross-site; both hosts must be HTTPS (Render and Vercel provide this by default).
- Login from the Vercel origin sets the cookie for the Render origin; `credentials: 'include'` in `web/src/api.js` makes it ride along on every API call and CSV download.

**Local dev with the split:** run the API on 8787 and the Vite dev server with `VITE_API_BASE=http://localhost:8787`.

### Option B — single service (simplest)

One Render Web Service serves both the API and the built SPA from `web/dist`. No CORS, no `VITE_API_BASE`, one URL. Steps below.

## Requirements
- Node.js 20+ (LTS)
- A server with persistent disk for the SQLite data directory
- A reverse proxy (nginx/Caddy) for TLS if exposing beyond localhost

## Build

```bash
cd web && npm ci && npm run build   # produces web/dist served by the API
cd ../server && npm ci && npm test  # verify before shipping
```

## Run

```bash
DATA_DIR=/var/lib/receivables-desk NODE_ENV=production node server/src/index.js
```

- `DATA_DIR` — where the SQLite database and uploaded files live. Back this directory up; it is the only state.
- The server listens on `PORT` (default 8787) and serves the built SPA from `web/dist`.

## Backup

The whole application state is one directory:

```bash
# nightly, while the app runs (SQLite WAL is crash-safe):
tar czf receivables-backup-$(date +%F).tar.gz "$DATA_DIR"
```

Keep at least 7 daily + 4 weekly copies off-server. Restore = point `DATA_DIR` at the extracted archive and restart.

## Reverse proxy example (Caddy)

```
receivables.example.com {
    reverse_proxy localhost:8787
}
```

TLS is handled by the proxy. The app sets http-only, same-site session cookies; serve over HTTPS so `Secure` behaviour matches production expectations.

## Docker (optional)

```dockerfile
FROM node:20-alpine
WORKDIR /app
COPY server/package*.json server/
RUN cd server && npm ci --omit=dev
COPY server/server server
COPY web/dist web/dist
ENV DATA_DIR=/data PORT=8787
VOLUME /data
EXPOSE 8787
CMD ["node", "server/src/index.js"]
```

```bash
docker build -t receivables-desk .
docker run -d -p 8787:8787 -v receivables-data:/data receivables-desk
```

## First-run checklist
1. Sign up to create the organisation and admin account.
2. Settings: add branches and bank accounts (imports fail without a matching bank account).
3. Set the dual-approval threshold to your finance policy.
4. Import customers, then invoices, then bank statements via the Import centre.
5. Work through the allocation workbench; a reviewer approves suggestions.

## What is NOT here (by design)
No payment gateway, no bank API feeds (file uploads only), no automated legal letters, no credit scoring. See docs/DATA-HANDLING.md.