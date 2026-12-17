// Address of the Quick Share API (the Cloudflare Worker).
window.QUICK_SHARE_API = ["localhost", "127.0.0.1"].includes(location.hostname)
  ? "http://localhost:8787"
  : "https://quick-share-api.quick-share-api.workers.dev";

// Public read-only address of the file bucket. Used for downloads when the API can't be reached.
window.R2_PUBLIC = "https://pub-4eec1b281b0e40679be04b8674135740.r2.dev";

// Shown when the browser can't reach the API at all (for example a company network or VPN blocks it).
window.UNREACHABLE_MESSAGE =
  `Không kết nối được tới máy chủ tệp (${new URL(window.QUICK_SHARE_API).host}). ` +
  "Mạng của bạn có thể đang chặn địa chỉ này: thường gặp ở mạng công ty, VPN hoặc phần mềm bảo mật. " +
  "Hãy thử mạng khác, hoặc nhờ bộ phận IT cho phép địa chỉ đó.";
