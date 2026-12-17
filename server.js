// Simple file-sharing server: upload a file, get a link, link expires after a set time.
// No dependencies — runs on plain Node.js 18+.
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = Number(process.env.PORT) || 3000;
const TTL_MS = (Number(process.env.TTL_MINUTES) || 120) * 60 * 1000; // default 2 hours
const MAX_BYTES = (Number(process.env.MAX_MB) || 100) * 1024 * 1024; // default 100 MB
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, "data"));
const PUBLIC_DIR = path.join(__dirname, "public");
const ID_RE = /^[A-Za-z0-9_-]{22}$/;

fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------- storage ----------
const blobPath = (id) => path.join(DATA_DIR, `${id}.bin`);
const metaPath = (id) => path.join(DATA_DIR, `${id}.json`);

function readMeta(id) {
  if (!ID_RE.test(id)) return null;
  try {
    const meta = JSON.parse(fs.readFileSync(metaPath(id), "utf8"));
    if (Date.now() >= meta.expiresAt) {
      removeFile(id);
      return null;
    }
    return meta;
  } catch {
    return null;
  }
}

function removeFile(id) {
  fs.rm(blobPath(id), { force: true }, () => {});
  fs.rm(metaPath(id), { force: true }, () => {});
}

function cleanupExpired() {
  const now = Date.now();
  for (const name of fs.readdirSync(DATA_DIR)) {
    const id = name.replace(/\.(bin|json|part)$/, "");
    if (!ID_RE.test(id)) continue;
    if (name.endsWith(".json")) {
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(DATA_DIR, name), "utf8"));
        if (now >= meta.expiresAt) removeFile(id);
      } catch {
        removeFile(id);
      }
    } else if (!fs.existsSync(metaPath(id))) {
      // orphaned blob or abandoned partial upload older than an hour
      const full = path.join(DATA_DIR, name);
      try {
        if (now - fs.statSync(full).mtimeMs > 60 * 60 * 1000) fs.rmSync(full, { force: true });
      } catch {}
    }
  }
}
cleanupExpired();
setInterval(cleanupExpired, 60 * 1000).unref();

// ---------- helpers ----------
function sendJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

const PAGE_HEADERS = {
  "Content-Security-Policy": "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
};
const STATIC = {
  "/style.css": ["style.css", "text/css; charset=utf-8"],
  "/upload.js": ["upload.js", "text/javascript; charset=utf-8"],
  "/download.js": ["download.js", "text/javascript; charset=utf-8"],
};

function sendPage(res, file, type = "text/html; charset=utf-8") {
  fs.readFile(path.join(PUBLIC_DIR, file), (err, data) => {
    if (err) return sendJson(res, 500, { error: "Server error" });
    res.writeHead(200, { "Content-Type": type, ...PAGE_HEADERS });
    res.end(data);
  });
}

function cleanName(raw) {
  let name = "file";
  try {
    name = decodeURIComponent(raw || "");
  } catch {}
  name = path.basename(name).replace(/[\x00-\x1f\x7f"\\/]/g, "_").trim().slice(0, 200);
  return name || "file";
}

function contentDisposition(name) {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

// ---------- handlers ----------
function handleUpload(req, res) {
  const declared = Number(req.headers["content-length"]);
  if (declared > MAX_BYTES) {
    req.resume();
    return sendJson(res, 413, { error: `File is larger than ${MAX_BYTES / 1024 / 1024} MB` });
  }

  const id = crypto.randomBytes(16).toString("base64url");
  const name = cleanName(req.headers["x-filename"]);
  const partPath = path.join(DATA_DIR, `${id}.part`);
  const out = fs.createWriteStream(partPath);
  let size = 0;
  let failed = false;

  const fail = (status, message) => {
    if (failed) return;
    failed = true;
    out.destroy();
    fs.rm(partPath, { force: true }, () => {});
    sendJson(res, status, { error: message });
    req.destroy();
  };

  req.on("data", (chunk) => {
    size += chunk.length;
    if (size > MAX_BYTES) fail(413, `File is larger than ${MAX_BYTES / 1024 / 1024} MB`);
  });
  req.on("aborted", () => fail(400, "Upload cancelled"));
  out.on("error", () => fail(500, "Could not save file"));
  req.pipe(out);

  out.on("finish", () => {
    if (failed) return;
    if (size === 0) return fail(400, "File is empty");
    const meta = { id, name, size, uploadedAt: Date.now(), expiresAt: Date.now() + TTL_MS };
    fs.renameSync(partPath, blobPath(id));
    fs.writeFileSync(metaPath(id), JSON.stringify(meta));
    sendJson(res, 201, { id, name, size, expiresAt: meta.expiresAt, url: `/d/${id}` });
  });
}

function handleDownload(res, id) {
  const meta = readMeta(id);
  if (!meta) return sendJson(res, 404, { error: "This link has expired or does not exist" });
  res.writeHead(200, {
    "Content-Type": "application/octet-stream",
    "Content-Length": meta.size,
    "Content-Disposition": contentDisposition(meta.name),
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
  });
  fs.createReadStream(blobPath(id)).on("error", () => res.destroy()).pipe(res);
}

// ---------- router ----------
const server = http.createServer((req, res) => {
  const { pathname } = new URL(req.url, "http://localhost");
  const parts = pathname.split("/").filter(Boolean);

  if (req.method === "POST" && pathname === "/api/upload") return handleUpload(req, res);
  if (req.method !== "GET" && req.method !== "HEAD") return sendJson(res, 405, { error: "Method not allowed" });

  if (pathname === "/") return sendPage(res, "index.html");
  if (STATIC[pathname]) return sendPage(res, ...STATIC[pathname]);
  if (pathname === "/api/config") return sendJson(res, 200, { maxBytes: MAX_BYTES, ttlMs: TTL_MS });
  if (pathname === "/healthz") return sendJson(res, 200, { ok: true });

  if (parts.length === 3 && parts[0] === "api" && parts[1] === "files") {
    const meta = readMeta(parts[2]);
    if (!meta) return sendJson(res, 404, { error: "This link has expired or does not exist" });
    return sendJson(res, 200, { name: meta.name, size: meta.size, expiresAt: meta.expiresAt });
  }
  if (parts.length === 2 && parts[0] === "d") return sendPage(res, "download.html");
  if (parts.length === 2 && parts[0] === "f") return handleDownload(res, parts[1]);

  sendJson(res, 404, { error: "Not found" });
});

server.requestTimeout = 0; // allow long uploads on slow connections
server.listen(PORT, () => {
  console.log(`File share running at http://localhost:${PORT} (links last ${TTL_MS / 60000} min, max ${MAX_BYTES / 1024 / 1024} MB)`);
});
