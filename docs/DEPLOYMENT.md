# Deployment guide

## Two ways to deploy

### Option A — free tier: Postgres (Supabase) + Render free web service + Vercel

The data layer has two interchangeable backends. Set `DATABASE_URL` and the API uses
Postgres; leave it unset and it uses SQLite. **On any host without a persistent disk,
set `DATABASE_URL`** — otherwise the SQLite file sits on ephemeral storage and every
deploy, restart or idle spin-down erases the database.

**1. Database → Supabase (free)**
- Create a project, then copy the connection string from Project Settings → Database.
- Use the **Session pooler** URI (port `5432`) for a long-running Render service. The
  transaction pooler (port `6543`) also works but needs `?pgbouncer=true`.
- The schema is created automatically on first boot (`CREATE TABLE IF NOT EXISTS`).
- Free tier pauses after about a week of inactivity; the first request afterwards is
  slow, but no data is lost.

**2. Backend → Render (Web Service, free instance)**
- Root directory: `server` (the SPA is built on Vercel, so Render needs only the API)
- Build command: `npm ci`
- Start command: `npm start`
- Health check path: `/api/health`
- Environment:
  - `DATABASE_URL=postgresql://…` (from Supabase)
  - `CORS_ORIGIN=https://your-app.vercel.app` (comma-separated for multiple)
  - `SECURE_COOKIES=1` (Render terminates TLS; cookies then require HTTPS)
  - `PGSSL=0` only if your Postgres does not use TLS — Supabase does, so leave it unset
- No disk needed. Uploaded CSV files are kept in `DATA_DIR` (ephemeral on free) and are
  only needed for re-download; every parsed row lives in Postgres.

> Free Render services sleep after ~15 minutes idle; the first request afterwards takes
> ~30s to wake. Data is safe because it lives in Postgres, not on the instance.

**3. Frontend → Vercel**
- Import the repo, set **Root Directory: `web`**. `web/vercel.json` already handles the SPA rewrite and build.
- Environment variable: `VITE_API_BASE=https://your-api.onrender.com` (no trailing slash). Without it the SPA assumes same-origin (Option B).
- Every push to `main` redeploys automatically.

**4. Cookies across origins**
- The API sets `rd_session` with `SameSite=None` behaviour only when `SECURE_COOKIES=1` and the request is cross-site; both hosts must be HTTPS (Render and Vercel provide this by default).
- Login from the Vercel origin sets the cookie for the Render origin; `credentials: 'include'` in `web/src/api.js` makes it ride along on every API call and CSV download.

**Local dev with the split:** run the API on 8787 and the Vite dev server with `VITE_API_BASE=http://localhost:8787`.

### Option B — single service with SQLite (needs a persistent disk)

One service serves both the API and the built SPA from `web/dist`. No CORS, no
`VITE_API_BASE`, one URL — but SQLite needs a real disk, so this only works on a VPS,
a home server, or a paid Render instance with a disk mounted at `/data`.

## Requirements
- Node.js 20+ (LTS)
- Either a Postgres database (`DATABASE_URL`) or a server with a persistent disk for SQLite
- A reverse proxy (nginx/Caddy) for TLS if exposing beyond localhost

## Build

```bash
cd web && npm ci && npm run build # produces web/dist served by the API
cd ../server && npm ci && npm test # verify before shipping
```

## Run

```bash
# Postgres backend
DATABASE_URL=postgresql://user:pass@host:5432/db NODE_ENV=production node server/src/index.js

# SQLite backend
DATA_DIR=/var/lib/receivables-desk NODE_ENV=production node server/src/index.js
```

- `DATABASE_URL` — when set, all state lives in Postgres. When unset, the app uses SQLite.
- `DATA_DIR` — where uploaded CSV files live (and the SQLite database, if used). Back this
  directory up when running SQLite; with Postgres it holds only re-downloadable uploads.
- `PGSSL=0` disables TLS to Postgres (default is TLS on, which Supabase requires).
- `PG_POOL_MAX` caps the connection pool (default 5).
- The server listens on `PORT` (default 8787) and serves the built SPA from `web/dist`.

## Backup

**Postgres (Option A):** use Supabase's automated daily backups, or take your own:

```bash
pg_dump "$DATABASE_URL" --no-owner --format=custom -f receivables-$(date +%F).dump
```

Restore with `pg_restore --clean --no-owner -d "$DATABASE_URL" receivables-YYYY-MM-DD.dump`.

**SQLite (Option B):** the whole application state is one directory.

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
COPY server/src server/src
COPY web/dist web/dist
ENV DATA_DIR=/data PORT=8787
VOLUME /data
EXPOSE 8787
CMD ["node", "server/src/index.js"]
```

```bash
docker build -t receivables-desk .
docker run -d -p 8787:8787 -v receivables-data:/data \
  -e DATABASE_URL=postgresql://user:pass@host:5432/db receivables-desk
```

## First-run checklist
1. Sign up to create the organisation and admin account.
2. Settings: add branches and bank accounts (imports fail without a matching bank account).
3. Set the dual-approval threshold to your finance policy.
4. Import customers, then invoices, then bank statements via the Import centre.
5. Work through the allocation workbench; a reviewer approves suggestions.

## What is NOT here (by design)
No payment gateway, no bank API feeds (file uploads only), no automated legal letters, no credit scoring. See docs/DATA-HANDLING.md.
