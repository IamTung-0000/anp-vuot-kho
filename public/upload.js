const $ = (id) => document.getElementById(id);
const API = window.QUICK_SHARE_API;
let maxBytes = 8 * 1024 * 1024 * 1024;

const fmtSize = (b) => b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : b < 1073741824 ? `${+(b / 1048576).toFixed(1)} MB` : `${+(b / 1073741824).toFixed(1)} GB`;
const fmtDuration = (ms) => { const m = Math.round(ms / 60000); return m % 60 === 0 ? `${m / 60} hour${m === 60 ? "" : "s"}` : `${m} minutes`; };

fetch(`${API}/api/config`).then((r) => r.json()).then((c) => {
  maxBytes = c.maxBytes;
  $("limit").textContent = `Max ${fmtSize(c.maxBytes)}`;
  $("ttl").textContent = fmtDuration(c.ttlMs);
}).catch(() => {});

function setStatus(text, isError = false) {
  $("status").textContent = text;
  $("status").className = "small" + (isError ? " error" : "");
}

// Sends one piece with XMLHttpRequest so we get progress events. Resolves with the parsed JSON.
function send(method, url, body, token, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, url);
    if (token) xhr.setRequestHeader("X-Upload-Token", token);
    if (typeof body === "string") xhr.setRequestHeader("Content-Type", "application/json");
    if (onProgress) xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded);
    xhr.onload = () => {
      let data = {};
      try { data = JSON.parse(xhr.responseText); } catch {}
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else reject(Object.assign(new Error(data.error || "Upload failed."), { status: xhr.status }));
    };
    xhr.onerror = () => reject(new Error(`Upload failed. ${window.UNREACHABLE_MESSAGE}`));
    xhr.send(body);
  });
}

async function upload(file) {
  if (!file) return;
  if (file.size === 0) return setStatus("That file is empty.", true);
  if (file.size > maxBytes) return setStatus(`That file is too big (max ${fmtSize(maxBytes)}).`, true);

  // Uploads are locked while anyone else is uploading or downloading (the server enforces it too).
  await window.refreshStatus?.();
  if ((window.SITE_STATUS || {}).busy) {
    $("file").value = "";
    return setStatus("Uploads are locked while someone else is uploading or downloading. Try again when it says Free.", true);
  }

  uploading = true;
  $("drop").classList.add("disabled");
  $("progress").hidden = false;
  $("bar").style.width = "0";
  setStatus(`Uploading ${file.name}…`);

  let token, ping;
  try {
    const start = await send("POST", `${API}/api/upload/start`, JSON.stringify({ name: file.name, size: file.size, client: window.CLIENT_ID }));
    token = start.token;
    // Tell the server every 20 s that this upload is still running (keeps the Busy status on).
    ping = setInterval(() => send("POST", `${API}/api/upload/ping`, "{}", token).catch(() => {}), 20000);

    // Upload up to 3 pieces at a time; retry each piece up to 3 times.
    const loaded = new Array(start.partCount).fill(0);
    const showProgress = () => {
      const done = loaded.reduce((a, b) => a + b, 0);
      $("bar").style.width = `${(done / file.size) * 100}%`;
      setStatus(`Uploading ${file.name}… ${Math.floor((done / file.size) * 100)}% of ${fmtSize(file.size)}`);
    };
    const results = [];
    let next = 0;
    const worker = async () => {
      while (next < start.partCount) {
        const i = next++;
        const piece = file.slice(i * start.partSize, Math.min((i + 1) * start.partSize, file.size));
        for (let attempt = 1; ; attempt++) {
          try {
            results[i] = await send("PUT", `${API}/api/upload/part/${i + 1}`, piece, token, (n) => { loaded[i] = n; showProgress(); });
            loaded[i] = piece.size;
            showProgress();
            break;
          } catch (err) {
            loaded[i] = 0;
            if (attempt >= 3 || (err.status && err.status < 500)) throw err;
            await new Promise((r) => setTimeout(r, 1000 * attempt));
          }
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, start.partCount) }, worker));

    const data = await send("POST", `${API}/api/upload/complete`, JSON.stringify({ parts: results }), token);
    clearInterval(ping);
    uploading = false;
    $("progress").hidden = true;
    setStatus(`Uploaded ${data.name} (${fmtSize(data.size)}).`);
    $("drop").hidden = true;
    $("result").hidden = false;
    const info = new URLSearchParams({ id: data.id, n: data.name, s: data.size, e: data.expiresAt });
    $("link").value = new URL(`download.html#${info}`, location.href).href;
    $("expires").textContent = `Expires at ${new Date(data.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.`;
  } catch (err) {
    clearInterval(ping);
    uploading = false;
    if (token) send("POST", `${API}/api/upload/abort`, "{}", token).catch(() => {});
    $("progress").hidden = true;
    $("drop").classList.remove("disabled");
    setStatus(err.message || "Upload failed.", true);
  }
}

// Lock the upload box while someone else is uploading or downloading.
let uploading = false;
const DROP_TEXT = "Drop a file here or click to choose";
window.onSiteStatus = (s) => {
  if (uploading) return;
  const locked = !!s.busy;
  $("drop").classList.toggle("locked", locked);
  $("file").disabled = locked;
  $("drop").querySelector(".drop-title").textContent = locked ? "Locked: someone else is using it. Please wait…" : DROP_TEXT;
};

$("file").addEventListener("change", (e) => upload(e.target.files[0]));
const drop = $("drop");
["dragenter", "dragover"].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add("over"); }));
["dragleave", "drop"].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.remove("over"); }));
drop.addEventListener("drop", (e) => { if (!$("file").disabled) upload(e.dataTransfer.files[0]); });

$("copy").addEventListener("click", async () => {
  try { await navigator.clipboard.writeText($("link").value); } catch { $("link").select(); document.execCommand("copy"); }
  $("copy").textContent = "Copied!";
  setTimeout(() => ($("copy").textContent = "Copy"), 1500);
});

$("again").addEventListener("click", () => {
  $("result").hidden = true;
  $("drop").hidden = false;
  $("drop").classList.remove("disabled");
  $("file").value = "";
  window.onSiteStatus(window.SITE_STATUS || {});
  setStatus("");
});
