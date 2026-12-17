// Quick Share API: a Cloudflare Worker that stores uploads in R2 and expires them.
// Routes:
//   GET  /api/config      -> { maxBytes, ttlMs }
//   POST /api/upload/...  -> upload in pieces (see "uploads" below)
//   GET  /api/files/:id   -> { name, size, expiresAt }
//   GET  /f/:id           -> the file, as a download
import { DurableObject } from "cloudflare:workers";

const ID_RE = /^[A-Za-z0-9_-]{22}$/;
const HOUR = 60 * 60 * 1000;

// Keeps upload counts in its own small SQLite database. One instance per uploader IP
// ("ip:<address>": uploads in the last hour) and one shared instance ("global": bytes
// currently stored, wiped when over the limit), so limits hold even with many uploads at once.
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

  // Used by the "global" instance. Records an upload of `bytes`; if that would push the
  // bucket past `maxBytes`, first deletes EVERY file in the bucket and starts counting
  // from zero. Other uploads wait while the wipe runs. Returns { wiped, deleted }.
  async reserveOrWipe(bytes, until, maxBytes) {
    return this.ctx.blockConcurrencyWhile(async () => {
      this.sql.exec("DELETE FROM entries WHERE until <= ?", Date.now());
      const used = this.sql.exec("SELECT COALESCE(SUM(bytes), 0) AS b FROM entries").one().b;
      let wiped = false;
      let deleted = 0;
      if (used + bytes > maxBytes) {
        deleted = await wipeBucket(this.env);
        this.sql.exec("DELETE FROM entries");
        wiped = true;
        console.log(`Storage limit reached (${used} bytes in use): deleted all ${deleted} files`);
      }
      this.sql.exec("INSERT INTO entries (until, bytes) VALUES (?, ?)", until, bytes);
      return { wiped, deleted };
    });
  }

  // Bytes currently counted as stored (files that haven't expired yet).
  usage() {
    this.sql.exec("DELETE FROM entries WHERE until <= ?", Date.now());
    return this.sql.exec("SELECT COALESCE(SUM(bytes), 0) AS b FROM entries").one().b;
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
  ttlMs: (Number(env.TTL_MINUTES) || 120) * 60 * 1000,
  maxBytes: (Number(env.MAX_MB) || 2048) * 1024 * 1024,
});

const limits = (env) => ({
  perHourCount: Number(env.UPLOADS_PER_HOUR) || 10,
  perHourBytes: (Number(env.MB_PER_HOUR) || 2048) * 1024 * 1024,
  totalBytes: (Number(env.TOTAL_STORAGE_MB) || 8192) * 1024 * 1024,
});

const quota = (env, name) => env.QUOTA.get(env.QUOTA.idFromName(name));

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
  if (!Number.isSafeInteger(size) || size <= 0) return json(400, { error: "File is empty or its size is unknown" }, cors);
  if (size > maxBytes) return json(413, { error: `File is larger than ${mb(maxBytes)}` }, cors);

  const lim = limits(env);
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const mine = await quota(env, `ip:${ip}`).reserve(size, Date.now() + HOUR, lim.perHourCount, lim.perHourBytes);
  if (!mine.ok) {
    return json(429, { error: `Upload limit reached (${lim.perHourCount} files or ${mb(lim.perHourBytes)} per hour). Try again later.` }, cors);
  }
  // Past the total storage limit, every stored file is deleted to make room.
  await quota(env, "global").reserveOrWipe(size, Date.now() + ttlMs, lim.totalBytes);

  const id = newId();
  const name = cleanName(body.name);
  const expiresAt = Date.now() + ttlMs;
  const partSize = partSizeOf(env);
  const partCount = Math.ceil(size / partSize);
  const mp = await env.FILES.createMultipartUpload(id, {
    httpMetadata: { contentType: "application/octet-stream" },
    customMetadata: { name, expiresAt: String(expiresAt) },
  });
  const token = await signToken(env, { id, uploadId: mp.uploadId, name, size, partSize, partCount, expiresAt });
  return json(201, { token, partSize, partCount }, cors);
}

async function uploadPart(request, env, cors, n) {
  const t = await readToken(env, request.headers.get("X-Upload-Token"));
  if (!t) return json(403, { error: "Upload session is invalid or has expired" }, cors);
  const partNumber = Number(n);
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > t.partCount) return json(400, { error: "Bad part number" }, cors);
  const expected = partNumber < t.partCount ? t.partSize : t.size - t.partSize * (t.partCount - 1);
  if (Number(request.headers.get("Content-Length")) !== expected) return json(400, { error: "Part has the wrong size" }, cors);

  const part = await env.FILES.resumeMultipartUpload(t.id, t.uploadId).uploadPart(partNumber, request.body);
  return json(200, { partNumber: part.partNumber, etag: part.etag }, cors);
}

async function completeUpload(request, env, cors) {
  const t = await readToken(env, request.headers.get("X-Upload-Token"));
  if (!t) return json(403, { error: "Upload session is invalid or has expired" }, cors);
  let body = {};
  try {
    body = await request.json();
  } catch {}
  const parts = Array.isArray(body.parts) ? body.parts.map((p) => ({ partNumber: Number(p.partNumber), etag: String(p.etag) })) : [];
  if (parts.length !== t.partCount) return json(400, { error: "Some parts are missing" }, cors);

  const obj = await env.FILES.resumeMultipartUpload(t.id, t.uploadId).complete(parts);
  if (obj.size !== t.size) {
    await env.FILES.delete(t.id);
    return json(400, { error: "Uploaded file has the wrong size" }, cors);
  }
  return json(201, { id: t.id, name: t.name, size: t.size, expiresAt: t.expiresAt }, cors);
}

async function abortUpload(request, env, cors) {
  const t = await readToken(env, request.headers.get("X-Upload-Token"));
  if (t) await env.FILES.resumeMultipartUpload(t.id, t.uploadId).abort().catch(() => {});
  return json(200, { ok: true }, cors);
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
        if (!cors["Access-Control-Allow-Origin"]) return json(403, { error: "Uploads are only allowed from the Quick Share site" }, cors);
        const step = parts.slice(2).join("/");
        if (request.method === "POST" && step === "start") return await startUpload(request, env, cors);
        if (request.method === "PUT" && parts[2] === "part" && parts.length === 4) return await uploadPart(request, env, cors, parts[3]);
        if (request.method === "POST" && step === "complete") return await completeUpload(request, env, cors);
        if (request.method === "POST" && step === "abort") return await abortUpload(request, env, cors);
        return json(404, { error: "Not found" }, cors);
      }
      if (request.method !== "GET" && request.method !== "HEAD") return json(405, { error: "Method not allowed" }, cors);

      if (pathname === "/api/config") {
        const usedBytes = await quota(env, "global").usage();
        return json(200, { ...settings(env), totalBytes: limits(env).totalBytes, usedBytes }, cors);
      }

      if (parts.length === 3 && parts[0] === "api" && parts[1] === "files") {
        const obj = await getLive(env, parts[2], ctx, true);
        if (!obj) return json(404, { error: "This link has expired or does not exist" }, cors);
        return json(200, { name: obj.customMetadata.name, size: obj.size, expiresAt: Number(obj.customMetadata.expiresAt) }, cors);
      }

      if (parts.length === 2 && parts[0] === "f") {
        const obj = await getLive(env, parts[1], ctx, request.method === "HEAD");
        if (!obj) return json(404, { error: "This link has expired or does not exist" }, cors);
        return new Response(request.method === "HEAD" ? null : obj.body, {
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

      return json(404, { error: "Not found" }, cors);
    } catch (err) {
      console.error(err);
      return json(500, { error: "Server error" }, cors);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(cleanupExpired(env));
  },
};
