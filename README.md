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
- **Largest file:** 2 GB. Files are sent in 50 MB pieces, because Cloudflare accepts at most 100 MB per request.
- **Per person:** each internet (IP) address can upload at most 10 files or 2 GB per hour.
- **In total:** 8 GB, shown on the upload page with how much is in use. If an upload would push storage past 8 GB, **every file in the bucket is deleted** first (all existing links stop working), then the new file is stored. This keeps R2 inside its 10 GB free tier.
- Counts are kept in a Durable Object (`Quota`), so they hold even under many simultaneous uploads.

## Settings (`worker/wrangler.toml`)
| Variable | Default | Meaning |
|---|---|---|
| `TTL_MINUTES` | `120` | How long a link works |
| `MAX_MB` | `2048` | Largest file allowed |
| `PART_MB` | `50` | Size of each upload piece (5 to 95) |
| `UPLOADS_PER_HOUR` | `10` | Files one IP address may upload per hour |
| `MB_PER_HOUR` | `2048` | Megabytes one IP address may upload per hour |
| `TOTAL_STORAGE_MB` | `8192` | Storage limit; going past it deletes all files |
| `ALLOWED_ORIGINS` | GitHub Pages + localhost | Sites allowed to upload |

## Run locally (needs Node 22+)
```bash
cd worker && npm install && npx wrangler dev --var SIGNING_KEY:dev   # API on http://localhost:8787, R2 simulated
python3 -m http.server 8000 -d public               # pages on http://localhost:8000
```

## Deploy
### Worker and R2 (once, from your computer)
```bash
cd worker
npx wrangler login
npx wrangler r2 bucket create quick-share-files
npx wrangler r2 bucket lifecycle add quick-share-files expire-1d --expire-days 1 --force
npx wrangler r2 bucket lifecycle add quick-share-files abort-uploads-1d --abort-multipart-days 1 --force
openssl rand -base64 48 | npx wrangler secret put SIGNING_KEY
npx wrangler deploy
```
Changes in `worker/` need `npx wrangler deploy` again; pushing to GitHub only updates the pages.
Put the Worker address it prints into `public/config.js`.

### Pages
Pushing to `main` deploys `public/` to GitHub Pages automatically (`.github/workflows/pages.yml`).
Site address: `https://iamtung-0000.github.io/anp-vuot-kho/`.

## API
- `POST /api/upload/start` with `{ name, size }`: returns `{ token, partSize, partCount }`.
- `PUT /api/upload/part/:n`: piece *n* (from 1) as the body, `X-Upload-Token` header.
- `POST /api/upload/complete` with `{ parts: [{ partNumber, etag }] }`: returns `{ id, name, size, expiresAt }`.
- `POST /api/upload/abort`: cancels an unfinished upload.
- `GET /api/files/:id`: file name, size and expiry.
- `GET /f/:id`: downloads the file.
- Share link: `download.html#<id>`.

When you change a file in `public/`, bump the `?v=` number on its `<link>`/`<script>` tags so browsers fetch the new copy.
