const $ = (id) => document.getElementById(id);
const API = window.QUICK_SHARE_API;
const ID_RE = /^[A-Za-z0-9_-]{22}$/;
const fmtSize = (b) => b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : b < 1073741824 ? `${+(b / 1048576).toFixed(1)} MB` : `${+(b / 1073741824).toFixed(1)} GB`;

// Links look like download.html#id=…&n=name&s=size&e=expiry (older links: download.html#id).
const hash = location.hash.slice(1);
const q = hash.includes("=") ? new URLSearchParams(hash) : new URLSearchParams({ id: hash });
const id = q.get("id") || "";
const hint = { name: q.get("n"), size: Number(q.get("s")) || null, expiresAt: Number(q.get("e")) || null };

function showGone() { $("info").hidden = true; $("unreachable").hidden = true; $("gone").hidden = false; }
function showUnreachable() {
  $("unreachable-text").textContent = window.UNREACHABLE_MESSAGE;
  $("unreachable").hidden = false;
  $("busy").hidden = true; // the same message is in the banner; show it once
}

function show(f, href) {
  $("name").textContent = f.name || "tệp";
  $("size").textContent = f.size ? fmtSize(f.size) : "";
  $("download").href = href;
  $("info").hidden = false;
  if (!f.expiresAt) { $("expiry").hidden = true; return; }
  const tick = () => {
    const left = f.expiresAt - Date.now();
    if (left <= 0) return showGone();
    const h = Math.floor(left / 3600000), m = Math.floor((left % 3600000) / 60000), s = Math.floor((left % 60000) / 1000);
    $("countdown").textContent = h ? `${h} giờ ${m} phút` : `${m} phút ${String(s).padStart(2, "0")} giây`;
    setTimeout(tick, 1000);
  };
  tick();
}

// Name from a Content-Disposition header (prefers the UTF-8 filename*).
function nameFrom(cd) {
  const star = /filename\*=UTF-8''([^;]+)/i.exec(cd || "");
  if (star) try { return decodeURIComponent(star[1]); } catch {}
  const plain = /filename="([^"]*)"/i.exec(cd || "");
  return plain ? plain[1] : null;
}

// Fallback when the API is blocked: read the file straight from the public r2.dev address.
async function viaPublicBucket() {
  if (!ID_RE.test(id)) return showGone();
  if (hint.expiresAt && hint.expiresAt <= Date.now()) return showGone();
  let r;
  try {
    r = await fetch(`${window.R2_PUBLIC}/${id}`, { method: "HEAD", cache: "no-store" });
  } catch {
    return showUnreachable();
  }
  if (r.status === 404) return showGone();
  if (!r.ok) return showUnreachable();
  window.STATUS_UNAVAILABLE_TEXT = "Không xem được trạng thái Rảnh / Bận trên mạng này, nhưng bạn vẫn tải xuống được.";
  $("busy").className = "busy";
  $("busy").textContent = window.STATUS_UNAVAILABLE_TEXT;
  show(
    { name: hint.name || nameFrom(r.headers.get("Content-Disposition")), size: hint.size || Number(r.headers.get("Content-Length")), expiresAt: hint.expiresAt },
    `${window.R2_PUBLIC}/${id}`,
  );
}

fetch(`${API}/api/files/${encodeURIComponent(id)}`)
  .then(
    async (r) => {
      if (r.status === 404) return showGone();
      if (!r.ok) return viaPublicBucket();
      show(await r.json(), `${API}/f/${encodeURIComponent(id)}?c=${window.CLIENT_ID}`);
    },
    () => viaPublicBucket(),
  );
