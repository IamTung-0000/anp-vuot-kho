# Quick Share

Upload a file, get a link, send it to someone. The link (and the file) is deleted after **2 hours**.

- **Pages** (`public/`) are hosted on **GitHub Pages**.
- **Files** are stored in **Cloudflare R2**.
- A small **Cloudflare Worker** (`worker/`) sits in between: it accepts uploads, serves downloads, and enforces the time limit.

```
Browser ──► GitHub Pages (upload / download pages)
   │
   └──────► Cloudflare Worker ──► R2 bucket
```

## How expiry works
- Each file is stored with its expiry time.
- Downloads after that time are refused, and the file is deleted on the spot.
- A scheduled job runs every 10 minutes and deletes every expired file.
- As a backstop, an R2 lifecycle rule deletes anything older than 1 day.

## Upload limits
- **Per person:** each internet (IP) address can upload at most 10 files or 300 MB per hour.
- **In total:** 9 GB. If an upload would push storage past 9 GB, **every file in the bucket is deleted** first (all existing links stop working), then the new file is stored. This keeps R2 inside its 10 GB free tier.
- Counts are kept in a Durable Object (`Quota`), so they hold even under many simultaneous uploads.

## Settings (`worker/wrangler.toml`)
| Variable | Default | Meaning |
|---|---|---|
| `TTL_MINUTES` | `120` | How long a link works |
| `MAX_MB` | `100` | Largest file allowed (Workers free plan caps uploads at 100 MB) |
| `UPLOADS_PER_HOUR` | `10` | Files one IP address may upload per hour |
| `MB_PER_HOUR` | `300` | Megabytes one IP address may upload per hour |
| `TOTAL_STORAGE_MB` | `9216` | Storage limit; going past it deletes all files |
| `ALLOWED_ORIGINS` | GitHub Pages + localhost | Sites allowed to upload |

## Run locally (needs Node 22+)
```bash
cd worker && npm install && npx wrangler dev        # API on http://localhost:8787, R2 simulated
python3 -m http.server 8000 -d public               # pages on http://localhost:8000
```

## Deploy
### Worker and R2 (once, from your computer)
```bash
cd worker
npx wrangler login
npx wrangler r2 bucket create quick-share-files
npx wrangler r2 bucket lifecycle add quick-share-files expire-1d --expire-days 1 --force
npx wrangler deploy
```
Changes in `worker/` need `npx wrangler deploy` again; pushing to GitHub only updates the pages.
Put the Worker address it prints into `public/config.js`.

### Pages
Pushing to `main` deploys `public/` to GitHub Pages automatically (`.github/workflows/pages.yml`).
Site address: `https://iamtung-0000.github.io/quick-share/`.

## API
- `POST /api/upload`: raw file as the body, name in the `X-Filename` header (URL-encoded). Returns `{ id, name, size, expiresAt }`.
- `GET /api/files/:id`: file name, size and expiry.
- `GET /f/:id`: downloads the file.
- Share link: `download.html#<id>`.
