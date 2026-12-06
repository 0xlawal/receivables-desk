# Deployment guide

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