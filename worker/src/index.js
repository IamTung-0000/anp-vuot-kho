// Quick Share API: a Cloudflare Worker that stores uploads in R2 and expires them.
// Routes:
//   GET  /api/config      -> { maxBytes, ttlMs }
//   POST /api/upload      -> raw file body, name in X-Filename (URL-encoded) -> { id, name, size, expiresAt }
//   GET  /api/files/:id   -> { name, size, expiresAt }
//   GET  /f/:id           -> the file, as a download
const ID_RE = /^[A-Za-z0-9_-]{22}$/;

const settings = (env) => ({
  ttlMs: (Number(env.TTL_MINUTES) || 120) * 60 * 1000,
  maxBytes: (Number(env.MAX_MB) || 100) * 1024 * 1024,
});

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim());
  if (!origin || !allowed.includes(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Filename",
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

async function handleUpload(request, env, cors) {
  const { ttlMs, maxBytes } = settings(env);
  const size = Number(request.headers.get("Content-Length"));
  if (!size) return json(411, { error: "File is empty or its size is unknown" }, cors);
  if (size > maxBytes) return json(413, { error: `File is larger than ${maxBytes / 1048576} MB` }, cors);

  const id = newId();
  const name = cleanName(request.headers.get("X-Filename"));
  const expiresAt = Date.now() + ttlMs;
  await env.FILES.put(id, request.body, {
    httpMetadata: { contentType: "application/octet-stream" },
    customMetadata: { name, expiresAt: String(expiresAt) },
  });
  return json(201, { id, name, size, expiresAt }, cors);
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
      if (request.method === "POST" && pathname === "/api/upload") {
        if (!cors["Access-Control-Allow-Origin"]) return json(403, { error: "Uploads are only allowed from the Quick Share site" }, cors);
        return await handleUpload(request, env, cors);
      }
      if (request.method !== "GET" && request.method !== "HEAD") return json(405, { error: "Method not allowed" }, cors);

      if (pathname === "/api/config") return json(200, settings(env), cors);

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
