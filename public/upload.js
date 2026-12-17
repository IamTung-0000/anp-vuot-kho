const $ = (id) => document.getElementById(id);
const API = window.QUICK_SHARE_API;
let maxBytes = 100 * 1024 * 1024;

const fmtSize = (b) => b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : `${+(b / 1048576).toFixed(1)} MB`;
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

function upload(file) {
  if (!file) return;
  if (file.size === 0) return setStatus("That file is empty.", true);
  if (file.size > maxBytes) return setStatus(`That file is too big (max ${fmtSize(maxBytes)}).`, true);

  $("drop").classList.add("disabled");
  $("progress").hidden = false;
  $("bar").style.width = "0";
  setStatus(`Uploading ${file.name}…`);

  const xhr = new XMLHttpRequest();
  xhr.open("POST", `${API}/api/upload`);
  xhr.setRequestHeader("X-Filename", encodeURIComponent(file.name));
  xhr.upload.onprogress = (e) => { if (e.lengthComputable) $("bar").style.width = `${(e.loaded / e.total) * 100}%`; };
  xhr.onload = () => {
    $("progress").hidden = true;
    let data = {};
    try { data = JSON.parse(xhr.responseText); } catch {}
    if (xhr.status !== 201) {
      $("drop").classList.remove("disabled");
      return setStatus(data.error || "Upload failed.", true);
    }
    setStatus(`Uploaded ${data.name} (${fmtSize(data.size)}).`);
    $("drop").hidden = true;
    $("result").hidden = false;
    $("link").value = new URL(`download.html#${data.id}`, location.href).href;
    $("expires").textContent = `Expires at ${new Date(data.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.`;
  };
  xhr.onerror = () => {
    $("progress").hidden = true;
    $("drop").classList.remove("disabled");
    setStatus("Network error — upload failed.", true);
  };
  xhr.send(file);
}

$("file").addEventListener("change", (e) => upload(e.target.files[0]));
const drop = $("drop");
["dragenter", "dragover"].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add("over"); }));
["dragleave", "drop"].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.remove("over"); }));
drop.addEventListener("drop", (e) => upload(e.dataTransfer.files[0]));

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
  setStatus("");
});
