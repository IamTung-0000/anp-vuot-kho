# AnP vượt khó

Upload a file, get a link, send it to someone. The link (and the file) is deleted after **8 hours**. Only the newest file is kept: every new upload deletes all older files.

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
- **Largest file:** 8 GB. Files are sent in 50 MB pieces, because Cloudflare accepts at most 100 MB per request.
- **Per person:** each internet (IP) address can upload at most 10 files or 8 GB per hour, and download at most 10 times per hour (downloads through the r2.dev fallback aren't counted).
- **One at a time:** uploads are locked while anyone else is uploading or downloading. The upload box is disabled on the page, and the Worker refuses the upload (HTTP 423) too.
- **Storage:** only one file is kept. Starting a new upload deletes every file already in the bucket, so storage stays at most about 8 GB.
- Per-person counts are kept in a Durable Object (`Quota`), so they hold even under many simultaneous uploads.

## Downloads on networks that block workers.dev
Some company networks (for example Cato) block `*.workers.dev`. The bucket is also readable at its public r2.dev address, and the download page falls back to it when the Worker can't be reached:
- Share links carry the file's name, size and expiry: `download.html#id=…&n=…&s=…&e=…`.
- r2.dev serves the file under its real name, because the Worker stores a `Content-Disposition` on each upload.
- The bucket's CORS rules (`worker/r2-cors.json`) let the pages check the file on r2.dev.
- Trade-offs: anyone with a file's exact link can fetch it from r2.dev; an expired file can still download until the next cleanup (at most 10 minutes); those downloads don't show as Busy; r2.dev is rate-limited by Cloudflare.
- **Uploads still need the Worker**, so they don't work on such networks.

Setup (once):
```bash
cd worker
npx wrangler r2 bucket cors set quick-share-files --file r2-cors.json --force
npx wrangler r2 bucket dev-url enable quick-share-files --force
```
Put the r2.dev address it prints into `public/config.js` (`R2_PUBLIC`) and the pages' `connect-src`.

## Live Free / Busy status
Both pages show a banner that says **Free** or **Busy · someone is uploading / downloading**, updated every 5 seconds (only while the tab is open and visible).
- The Worker records each upload and download in a Durable Object (`Status`) with a 60-second lease, renewed while the transfer runs. A closed tab or dropped connection stops counting within about a minute.
- Each browser has a random id, so your own transfer doesn't show as Busy to you.
- If the site is busy when someone picks a file, they're asked to confirm, since a new upload deletes the current file.

## Settings (`worker/wrangler.toml`)
| Variable | Default | Meaning |
|---|---|---|
| `TTL_MINUTES` | `480` | How long a link works |
| `MAX_MB` | `8192` | Largest file allowed |
| `PART_MB` | `50` | Size of each upload piece (5 to 95) |
| `UPLOADS_PER_HOUR` | `10` | Files one IP address may upload per hour |
| `DOWNLOADS_PER_HOUR` | `10` | Downloads one IP address may make per hour |
| `MB_PER_HOUR` | `8192` | Megabytes one IP address may upload per hour |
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
- `POST /api/upload/ping`: keeps an upload marked as busy (the page sends it every 20 s).
- `GET /api/status?c=<browser id>`: `{ busy, uploading, downloading, since }`, leaving out that browser's own transfers.
- `GET /api/files/:id`: file name, size and expiry.
- `GET /f/:id`: downloads the file.
- Share link: `download.html#<id>`.

When you change a file in `public/`, bump the `?v=` number on its `<link>`/`<script>` tags so browsers fetch the new copy.
