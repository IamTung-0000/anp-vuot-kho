# Quick Share

Upload a file, get a link, send it to someone. The link (and the file) is deleted after **2 hours**.

- No sign-up, no database, no dependencies: plain Node.js 18+.
- Drag-and-drop upload with a progress bar; download page shows a live countdown.
- Links use 128-bit random IDs, so they can't be guessed.
- Expired files are deleted from disk every minute.

## Run locally
```bash
npm start
```
Open http://localhost:3000.

## Settings (environment variables)
| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | Port to listen on |
| `TTL_MINUTES` | `120` | How long a link works |
| `MAX_MB` | `100` | Largest file allowed |
| `DATA_DIR` | `./data` | Where uploaded files are stored |

## Deploy
GitHub Pages can only serve static files, so it can't accept uploads. Keep the code on GitHub and run it on a host that runs Node servers:

- **Render** (free tier): New → Blueprint → choose this GitHub repo. `render.yaml` sets everything up and redeploys on every push.
- **Any Docker host** (Fly.io, Railway, a VPS): use the included `Dockerfile`.

Note: on free hosts, disk is wiped when the server restarts or sleeps, so a file may vanish before its 2 hours are up.

## API
- `POST /api/upload` — raw file as the body, name in the `X-Filename` header (URL-encoded). Returns `{ id, url, expiresAt }`.
- `GET /api/files/:id` — file name, size and expiry.
- `GET /f/:id` — downloads the file.
- `GET /d/:id` — download page to share.
