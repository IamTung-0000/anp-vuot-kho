// Address of the Quick Share API (the Cloudflare Worker).
window.QUICK_SHARE_API = ["localhost", "127.0.0.1"].includes(location.hostname)
  ? "http://localhost:8787"
  : "https://quick-share-api.quick-share-api.workers.dev";

// Public read-only address of the file bucket. Used for downloads when the API can't be reached.
window.R2_PUBLIC = "https://pub-4eec1b281b0e40679be04b8674135740.r2.dev";

// Shown when the browser can't reach the API at all (for example a company network or VPN blocks it).
window.UNREACHABLE_MESSAGE =
  `Can't reach the file server (${new URL(window.QUICK_SHARE_API).host}). ` +
  "Your network may be blocking it: this often happens on company networks, VPNs or security software. " +
  "Try another network, or ask your IT team to allow that address.";
