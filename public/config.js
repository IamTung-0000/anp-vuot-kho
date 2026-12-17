// Address of the Quick Share API (the Cloudflare Worker).
window.QUICK_SHARE_API = ["localhost", "127.0.0.1"].includes(location.hostname)
  ? "http://localhost:8787"
  : "https://quick-share-api.WORKERS_SUBDOMAIN.workers.dev";
