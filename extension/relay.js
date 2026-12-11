// Flow MCP Bridge — ISOLATED world relay between the page bridge (main.js)
// and the extension background worker. Strings only cross the world boundary.
(() => {
  const REQ_EVENT = 'flow-mcp:req';
  const RES_EVENT = 'flow-mcp:res';
  let port = null;

  function connect() {
    try {
      port = chrome.runtime.connect({ name: 'flow-mcp' });
    } catch {
      return; // extension reloaded; this content script is orphaned
    }
    port.onMessage.addListener((m) => {
      document.dispatchEvent(new CustomEvent(REQ_EVENT, { detail: JSON.stringify(m) }));
    });
    port.onDisconnect.addListener(() => {
      port = null;
      setTimeout(connect, 1000);
    });
  }

  document.addEventListener(RES_EVENT, (e) => {
    if (!port) return;
    try {
      port.postMessage({ kind: 'res', msg: JSON.parse(e.detail) });
    } catch {}
  });

  // Keep the service worker (and its WebSocket) alive while a Flow tab is open.
  setInterval(() => {
    try {
      port && port.postMessage({ kind: 'ping' });
    } catch {}
  }, 20000);

  connect();
})();
