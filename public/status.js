// Live "Free / Busy" banner. Asks the API every few seconds (only while the tab is visible)
// whether someone else is uploading or downloading right now.
(() => {
  const KEY = "anp-client-id";
  let id = localStorage.getItem(KEY);
  if (!id || !/^[A-Za-z0-9_-]{8,40}$/.test(id)) {
    id = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("");
    localStorage.setItem(KEY, id);
  }
  window.CLIENT_ID = id;
  window.SITE_STATUS = { busy: false, uploading: 0, downloading: 0 };

  const el = document.getElementById("busy");
  const ago = (t) => {
    const m = Math.floor((Date.now() - t) / 60000);
    return m < 1 ? "just now" : m < 60 ? `${m} min ago` : `${Math.floor(m / 60)} h ${m % 60} min ago`;
  };

  function render(s) {
    window.SITE_STATUS = s;
    window.onSiteStatus?.(s);
    if (!el) return;
    if (!s.busy) {
      el.className = "busy free";
      el.innerHTML = "<strong>Free</strong> · Nobody else is using it right now.";
      return;
    }
    const what = [];
    if (s.uploading) what.push(s.uploading > 1 ? `${s.uploading} people are uploading` : "someone is uploading");
    if (s.downloading) what.push(s.downloading > 1 ? `${s.downloading} people are downloading` : "someone is downloading");
    el.className = "busy on";
    el.textContent = "";
    const b = document.createElement("strong");
    b.textContent = "Busy";
    el.append(b, ` · ${what.join(" and ")} (started ${ago(s.since)}). Please wait until they finish.`);
  }

  async function poll() {
    if (document.hidden) return;
    try {
      const r = await fetch(`${window.QUICK_SHARE_API}/api/status?c=${id}`, { cache: "no-store" });
      if (r.ok) render(await r.json());
      else throw new Error();
    } catch {
      if (el) {
        el.className = window.STATUS_UNAVAILABLE_TEXT ? "busy" : "busy off";
        el.textContent = window.STATUS_UNAVAILABLE_TEXT || window.UNREACHABLE_MESSAGE;
      }
    }
  }

  window.refreshStatus = poll;
  poll();
  setInterval(poll, 5000);
  document.addEventListener("visibilitychange", poll);
})();
