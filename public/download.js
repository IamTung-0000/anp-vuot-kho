const $ = (id) => document.getElementById(id);
const API = window.QUICK_SHARE_API;
const id = location.hash.slice(1);
const fmtSize = (b) => b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : b < 1073741824 ? `${+(b / 1048576).toFixed(1)} MB` : `${+(b / 1073741824).toFixed(1)} GB`;

function showGone() { $("info").hidden = true; $("gone").hidden = false; }
function showUnreachable() {
  $("unreachable-text").textContent = window.UNREACHABLE_MESSAGE;
  $("unreachable").hidden = false;
  $("busy").hidden = true; // the same message is in the banner; show it once
}

fetch(`${API}/api/files/${encodeURIComponent(id)}`)
  .catch(() => Promise.reject("unreachable"))
  .then((r) => (r.ok ? r.json() : Promise.reject(r.status === 404 ? "gone" : "unreachable")))
  .then((f) => {
    $("name").textContent = f.name;
    $("size").textContent = fmtSize(f.size);
    $("download").href = `${API}/f/${encodeURIComponent(id)}?c=${window.CLIENT_ID}`;
    $("info").hidden = false;
    const tick = () => {
      const left = f.expiresAt - Date.now();
      if (left <= 0) return showGone();
      const h = Math.floor(left / 3600000), m = Math.floor((left % 3600000) / 60000), s = Math.floor((left % 60000) / 1000);
      $("countdown").textContent = h ? `${h}h ${m}m` : `${m}m ${String(s).padStart(2, "0")}s`;
      setTimeout(tick, 1000);
    };
    tick();
  })
  .catch((why) => (why === "gone" ? showGone() : showUnreachable()));
