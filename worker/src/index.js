// Quick Share API: a Cloudflare Worker that stores uploads in R2 and expires them.
// Routes:
//   GET  /api/config      -> { maxBytes, ttlMs }
//   POST /api/upload/...  -> upload in pieces (see "uploads" below)
//   GET  /api/files/:id   -> { name, size, expiresAt }
//   GET  /f/:id           -> the file, as a download
import { DurableObject } from "cloudflare:workers";

const ID_RE = /^[A-Za-z0-9_-]{22}$/;
const HOUR = 60 * 60 * 1000;

// Keeps each uploader's (IP address's) uploads from the last hour in its own small SQLite
// database, so the per-person limit holds even with many uploads at once.
export class Quota extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS entries (until INTEGER NOT NULL, bytes INTEGER NOT NULL)");
  }

  // Records an upload of `bytes` that counts until `until`, unless it would go over
  // `maxCount` entries or `maxBytes` in total. Returns { ok, count, bytes }.
  reserve(bytes, until, maxCount, maxBytes) {
    this.sql.exec("DELETE FROM entries WHERE until <= ?", Date.now());
    const row = this.sql.exec("SELECT COUNT(*) AS n, COALESCE(SUM(bytes), 0) AS b FROM entries").one();
    if (row.n + 1 > maxCount || row.b + bytes > maxBytes) return { ok: false, count: row.n, bytes: row.b };
    this.sql.exec("INSERT INTO entries (until, bytes) VALUES (?, ?)", until, bytes);
    return { ok: true, count: row.n + 1, bytes: row.b + bytes };
  }
}

// Deletes every object in the bucket. Returns how many were deleted.
async function wipeBucket(env) {
  let deleted = 0;
  for (;;) {
    const page = await env.FILES.list({ limit: 1000 });
    if (!page.objects.length) return deleted;
    await env.FILES.delete(page.objects.map((o) => o.key));
    deleted += page.objects.length;
  }
}

const settings = (env) => ({
  ttlMs: (Number(env.TTL_MINUTES) || 480) * 60 * 1000,
  maxBytes: (Number(env.MAX_MB) || 8192) * 1024 * 1024,
});

const limits = (env) => ({
  perHourCount: Number(env.UPLOADS_PER_HOUR) || 10,
  downloadsPerHour: Number(env.DOWNLOADS_PER_HOUR) || 10,
  perHourBytes: (Number(env.MB_PER_HOUR) || 8192) * 1024 * 1024,
});

const quota = (env, name) => env.QUOTA.get(env.QUOTA.idFromName(name));

// ---------- live "busy" status ----------
// One shared Durable Object keeps the uploads and downloads happening right now. Each entry
// has a short lease that is renewed while the transfer runs, so a closed tab or dropped
// connection stops counting within about a minute.
const LEASE_MS = 60 * 1000;
const CLIENT_RE = /^[A-Za-z0-9_-]{8,40}$/;
const cleanClient = (c) => (CLIENT_RE.test(c || "") ? c : "");
const status = (env) => env.STATUS.get(env.STATUS.idFromName("status"));

export class Status extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS activity (
      key TEXT PRIMARY KEY, kind TEXT NOT NULL, client TEXT NOT NULL, started INTEGER NOT NULL, until INTEGER NOT NULL)`);
  }

  begin(key, kind, client) {
    const now = Date.now();
    this.sql.exec(
      "INSERT INTO activity VALUES (?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET until = excluded.until",
      key, kind, client, now, now + LEASE_MS,
    );
  }

  touch(key) {
    this.sql.exec("UPDATE activity SET until = ? WHERE key = ?", Date.now() + LEASE_MS, key);
  }

  end(key) {
    this.sql.exec("DELETE FROM activity WHERE key = ?", key);
  }

  // Starts an upload only if nobody else is uploading or downloading right now. Checking and
  // recording happen in one step, so two people can't both get in at the same moment.
  tryBeginUpload(key, client) {
    this.sql.exec("DELETE FROM activity WHERE until <= ?", Date.now());
    const others = this.sql
      .exec("SELECT COUNT(*) AS n FROM activity WHERE client = '' OR client != ?", client || "-")
      .one().n;
    if (others > 0) return false;
    this.begin(key, "upload", client);
    return true;
  }

  // What other people are doing right now (the asking visitor's own transfers are left out).
  current(client) {
    this.sql.exec("DELETE FROM activity WHERE until <= ?", Date.now());
    const rows = this.sql
      .exec("SELECT kind, COUNT(*) AS n, MIN(started) AS since FROM activity WHERE client = '' OR client != ? GROUP BY kind", client || "-")
      .toArray();
    const out = { uploading: 0, downloading: 0, since: null };
    for (const row of rows) {
      out[row.kind === "upload" ? "uploading" : "downloading"] = row.n;
      out.since = out.since === null ? row.since : Math.min(out.since, row.since);
    }
    out.busy = out.uploading + out.downloading > 0;
    return out;
  }
}

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim());
  if (!origin || !allowed.includes(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Upload-Token",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

// A small readable page, for errors people reach by clicking a download link.
function page(status, message) {
  const esc = message.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  return new Response(
    `<!DOCTYPE html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AnP vượt khó</title>` +
      `<body style="font-family:system-ui,sans-serif;background:#0f172a;color:#e2e8f0;display:grid;place-items:center;min-height:100vh;margin:0">` +
      `<p style="max-width:28rem;padding:1.5rem;background:#1e293b;border-radius:12px">${esc}<br><br><a style="color:#38bdf8" href="javascript:history.back()">Quay lại</a></p>`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'" } },
  );
}

function json(status, body, cors) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...cors },
  });
}

function newId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function cleanName(raw) {
  let name = "";
  try {
    name = decodeURIComponent(raw || "");
  } catch {}
  name = name.split(/[\\/]/).pop().replace(/[\x00-\x1f\x7f"]/g, "_").trim().slice(0, 200);
  return name || "file";
}

function contentDisposition(name) {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

// Returns the R2 object (or head) if it exists and hasn't expired; deletes it if expired.
async function getLive(env, id, ctx, headOnly = false) {
  if (!ID_RE.test(id)) return null;
  const obj = headOnly ? await env.FILES.head(id) : await env.FILES.get(id);
  if (!obj) return null;
  if (Date.now() >= Number(obj.customMetadata?.expiresAt || 0)) {
    ctx.waitUntil(env.FILES.delete(id));
    return null;
  }
  return obj;
}

// ---------- uploads ----------
// Cloudflare limits one request to 100 MB, so files are sent in pieces ("parts") using
// R2 multipart uploads:
//   POST /api/upload/start     { name, size }        -> { token, partSize, partCount }
//   PUT  /api/upload/part/:n   piece n (1-based)     -> { partNumber, etag }
//   POST /api/upload/complete  { parts: [...] }      -> { id, name, size, expiresAt }
//   POST /api/upload/abort
// The token (sent as X-Upload-Token) is signed by the Worker, so the file's size, and so
// the quota it was charged, can't be changed after the start.

const enc = new TextEncoder();
const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (str) => Uint8Array.from(atob(str.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

async function hmacKey(env) {
  if (!env.SIGNING_KEY) throw new Error("SIGNING_KEY secret is not set");
  return crypto.subtle.importKey("raw", enc.encode(env.SIGNING_KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

async function signToken(env, payload) {
  const body = b64url(enc.encode(JSON.stringify(payload)));
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(env), enc.encode(body)));
  return `${body}.${b64url(sig)}`;
}

async function readToken(env, token) {
  const [body, sig] = String(token || "").split(".");
  if (!body || !sig) return null;
  try {
    const ok = await crypto.subtle.verify("HMAC", await hmacKey(env), fromB64url(sig), enc.encode(body));
    if (!ok) return null;
    const payload = JSON.parse(new TextDecoder().decode(fromB64url(body)));
    return Date.now() < payload.expiresAt ? payload : null;
  } catch {
    return null;
  }
}

const partSizeOf = (env) => Math.max(5, Number(env.PART_MB) || 50) * 1024 * 1024;
const mb = (bytes) => (bytes >= 1073741824 ? `${+(bytes / 1073741824).toFixed(1)} GB` : `${+(bytes / 1048576).toFixed(1)} MB`);

async function startUpload(request, env, cors) {
  const { ttlMs, maxBytes } = settings(env);
  let body = {};
  try {
    body = await request.json();
  } catch {}
  const size = Number(body.size);
  if (!Number.isSafeInteger(size) || size <= 0) return json(400, { error: "Tệp trống hoặc không rõ kích thước" }, cors);
  if (size > maxBytes) return json(413, { error: `Tệp lớn hơn ${mb(maxBytes)}` }, cors);

  // Lock: only one transfer at a time. Refuse while anyone else is uploading or downloading.
  const id = newId();
  const client = cleanClient(body.client);
  if (!(await status(env).tryBeginUpload(`u:${id}`, client))) {
    return json(423, { error: "Đang bận: có người khác đang tải lên hoặc tải xuống. Việc tải lên bị khóa đến khi họ xong." }, cors);
  }
  try {
    const lim = limits(env);
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const mine = await quota(env, `ip:${ip}`).reserve(size, Date.now() + HOUR, lim.perHourCount, lim.perHourBytes);
    if (!mine.ok) {
      await status(env).end(`u:${id}`);
      return json(429, { error: `Đã đạt giới hạn tải lên (${lim.perHourCount} tệp hoặc ${mb(lim.perHourBytes)} mỗi giờ). Hãy thử lại sau.` }, cors);
    }
    // Only the newest file is kept: every new upload deletes all files already in the bucket.
    const deleted = await wipeBucket(env);
    if (deleted) console.log(`New upload: deleted ${deleted} old file(s)`);

    const name = cleanName(body.name);
    const expiresAt = Date.now() + ttlMs;
    const partSize = partSizeOf(env);
    const partCount = Math.ceil(size / partSize);
    const mp = await env.FILES.createMultipartUpload(id, {
      // contentDisposition makes the public r2.dev address save the file under its real name.
      httpMetadata: { contentType: "application/octet-stream", contentDisposition: contentDisposition(name) },
      customMetadata: { name, expiresAt: String(expiresAt) },
    });
    const token = await signToken(env, { id, uploadId: mp.uploadId, name, size, partSize, partCount, expiresAt });
    return json(201, { token, partSize, partCount }, cors);
  } catch (err) {
    await status(env).end(`u:${id}`);
    throw err;
  }
}

async function uploadPart(request, env, cors, n) {
  const t = await readToken(env, request.headers.get("X-Upload-Token"));
  if (!t) return json(403, { error: "Phiên tải lên không hợp lệ hoặc đã hết hạn" }, cors);
  const partNumber = Number(n);
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > t.partCount) return json(400, { error: "Số thứ tự phần không hợp lệ" }, cors);
  const expected = partNumber < t.partCount ? t.partSize : t.size - t.partSize * (t.partCount - 1);
  if (Number(request.headers.get("Content-Length")) !== expected) return json(400, { error: "Phần tải lên sai kích thước" }, cors);

  await status(env).touch(`u:${t.id}`);
  const part = await env.FILES.resumeMultipartUpload(t.id, t.uploadId).uploadPart(partNumber, request.body);
  await status(env).touch(`u:${t.id}`);
  return json(200, { partNumber: part.partNumber, etag: part.etag }, cors);
}

async function completeUpload(request, env, cors) {
  const t = await readToken(env, request.headers.get("X-Upload-Token"));
  if (!t) return json(403, { error: "Phiên tải lên không hợp lệ hoặc đã hết hạn" }, cors);
  let body = {};
  try {
    body = await request.json();
  } catch {}
  const parts = Array.isArray(body.parts) ? body.parts.map((p) => ({ partNumber: Number(p.partNumber), etag: String(p.etag) })) : [];
  if (parts.length !== t.partCount) return json(400, { error: "Thiếu một số phần của tệp" }, cors);

  const obj = await env.FILES.resumeMultipartUpload(t.id, t.uploadId).complete(parts);
  await status(env).end(`u:${t.id}`);
  if (obj.size !== t.size) {
    await env.FILES.delete(t.id);
    return json(400, { error: "Tệp tải lên sai kích thước" }, cors);
  }
  return json(201, { id: t.id, name: t.name, size: t.size, expiresAt: t.expiresAt }, cors);
}

async function abortUpload(request, env, cors) {
  const t = await readToken(env, request.headers.get("X-Upload-Token"));
  if (t) {
    await env.FILES.resumeMultipartUpload(t.id, t.uploadId).abort().catch(() => {});
    await status(env).end(`u:${t.id}`);
  }
  return json(200, { ok: true }, cors);
}

// Keeps an upload marked as busy while the browser is still sending (pieces can take a while).
async function pingUpload(request, env, cors) {
  const t = await readToken(env, request.headers.get("X-Upload-Token"));
  if (!t) return json(403, { error: "Phiên tải lên không hợp lệ hoặc đã hết hạn" }, cors);
  await status(env).touch(`u:${t.id}`);
  return json(200, { ok: true }, cors);
}

// Streams the file and keeps a "downloading" entry alive until the transfer ends.
async function streamDownload(env, ctx, obj, client) {
  const key = `d:${newId()}`;
  const st = status(env);
  await st.begin(key, "download", client);
  let last = Date.now();
  const pass = new TransformStream({
    transform(chunk, controller) {
      controller.enqueue(chunk);
      if (Date.now() - last > 20000) {
        last = Date.now();
        ctx.waitUntil(st.touch(key));
      }
    },
  });
  ctx.waitUntil(
    obj.body
      .pipeTo(pass.writable)
      .catch(() => {})
      .finally(() => st.end(key)),
  );
  return pass.readable;
}

async function cleanupExpired(env) {
  const now = Date.now();
  let cursor;
  do {
    const page = await env.FILES.list({ cursor, limit: 1000, include: ["customMetadata"] });
    const expired = page.objects.filter((o) => now >= Number(o.customMetadata?.expiresAt || 0)).map((o) => o.key);
    if (expired.length) await env.FILES.delete(expired);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
}

export default {
  async fetch(request, env, ctx) {
    const cors = corsHeaders(request, env);
    const { pathname } = new URL(request.url);
    const parts = pathname.split("/").filter(Boolean);

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    try {
      if (parts[0] === "api" && parts[1] === "upload") {
        if (!cors["Access-Control-Allow-Origin"]) return json(403, { error: "Chỉ được tải lên từ trang AnP vượt khó" }, cors);
        const step = parts.slice(2).join("/");
        if (request.method === "POST" && step === "start") return await startUpload(request, env, cors);
        if (request.method === "PUT" && parts[2] === "part" && parts.length === 4) return await uploadPart(request, env, cors, parts[3]);
        if (request.method === "POST" && step === "complete") return await completeUpload(request, env, cors);
        if (request.method === "POST" && step === "abort") return await abortUpload(request, env, cors);
        if (request.method === "POST" && step === "ping") return await pingUpload(request, env, cors);
        return json(404, { error: "Không tìm thấy" }, cors);
      }
      if (request.method !== "GET" && request.method !== "HEAD") return json(405, { error: "Phương thức không được hỗ trợ" }, cors);

      if (pathname === "/api/config") return json(200, settings(env), cors);
      if (pathname === "/api/status") {
        const client = cleanClient(new URL(request.url).searchParams.get("c"));
        return json(200, await status(env).current(client), cors);
      }

      if (parts.length === 3 && parts[0] === "api" && parts[1] === "files") {
        const obj = await getLive(env, parts[2], ctx, true);
        if (!obj) return json(404, { error: "Link này đã hết hạn hoặc không tồn tại" }, cors);
        return json(200, { name: obj.customMetadata.name, size: obj.size, expiresAt: Number(obj.customMetadata.expiresAt) }, cors);
      }

      if (parts.length === 2 && parts[0] === "f") {
        const obj = await getLive(env, parts[1], ctx, request.method === "HEAD");
        if (!obj) return page(404, "Link này đã hết hạn hoặc không tồn tại.");
        if (request.method === "GET") {
          const lim = limits(env);
          const ip = request.headers.get("CF-Connecting-IP") || "unknown";
          const mine = await quota(env, `dl:${ip}`).reserve(0, Date.now() + HOUR, lim.downloadsPerHour, Infinity);
          if (!mine.ok) return page(429, `Đã đạt giới hạn tải xuống (${lim.downloadsPerHour} lần mỗi giờ). Hãy thử lại sau.`);
        }
        const client = cleanClient(new URL(request.url).searchParams.get("c"));
        const body = request.method === "HEAD" ? null : await streamDownload(env, ctx, obj, client);
        return new Response(body, {
          headers: {
            "Content-Type": "application/octet-stream",
            "Content-Length": String(obj.size),
            "Content-Disposition": contentDisposition(obj.customMetadata.name),
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
            ...cors,
          },
        });
      }

      return json(404, { error: "Không tìm thấy" }, cors);
    } catch (err) {
      console.error(err);
      return json(500, { error: "Lỗi máy chủ" }, cors);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(cleanupExpired(env));
  },
};
