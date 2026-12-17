// Address of the Quick Share API (the Cloudflare Worker).
window.QUICK_SHARE_API = ["localhost", "127.0.0.1"].includes(location.hostname)
  ? "http://localhost:8787"
  : "https://quick-share-api.quick-share-api.workers.dev";

// Shown when the browser can't reach the API at all (for example a company network or VPN blocks it).
window.UNREACHABLE_MESSAGE =
  `Can't reach the file server (${new URL(window.QUICK_SHARE_API).host}). ` +
  "Your network may be blocking it: this often happens on company networks, VPNs or security software. " +
  "Try another network, or ask your IT team to allow that address.";
