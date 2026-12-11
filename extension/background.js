// Flow MCP Bridge — background service worker.
// Connects to the local MCP hub over WebSocket and routes requests to the
// Flow tab's relay port.
const WS_URL = 'ws://127.0.0.1:17345/ext';
const VERSION = chrome.runtime.getManifest().version;

/** tabId -> {port, url, at} */
const tabs = new Map();
/** rid -> {wsId} */
const inflight = new Map();
let ws = null;
let ridSeq = 0;

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'flow-mcp' || !port.sender || !port.sender.tab) return;
  const tabId = port.sender.tab.id;
  tabs.set(tabId, { port, url: port.sender.url, at: Date.now() });
  port.onMessage.addListener((m) => {
    if (!m || m.kind !== 'res') return;
    const { rid, ok, result, error } = m.msg;
    const entry = inflight.get(rid);
    if (!entry) return;
    inflight.delete(rid);
    send({ id: entry.wsId, ok, result, error });
  });
  port.onDisconnect.addListener(() => {
    const cur = tabs.get(tabId);
    if (cur && cur.port === port) tabs.delete(tabId);
  });
});

function send(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

async function flowTabs() {
  const list = await chrome.tabs.query({ url: 'https://flow.google.com/*' });
  return list.map((t) => ({ tabId: t.id, url: t.url, active: t.active, bridged: tabs.has(t.id) }));
}

async function pickTab(tabId) {
  if (tabId && tabs.has(tabId)) return tabId;
  const list = await chrome.tabs.query({ url: 'https://flow.google.com/*' });
  // Newest bridge first: an old background tab's applet can go stale and answer
  // every call with "service unavailable".
  const bridged = list.filter((t) => tabs.has(t.id)).sort((a, b) => tabs.get(b.id).at - tabs.get(a.id).at);
  const toolTab = bridged.find((t) => /\/tool\//.test(t.url || ''));
  return (toolTab || bridged[0] || {}).id;
}

function waitForBridge(tabId, timeoutMs) {
  return new Promise((resolve) => {
    const start = Date.now();
    const iv = setInterval(() => {
      if (tabs.has(tabId) || Date.now() - start > timeoutMs) {
        clearInterval(iv);
        resolve(tabs.has(tabId));
      }
    }, 250);
  });
}

async function handle(msg) {
  const { id, op } = msg;
  try {
    if (op === 'tabs') return send({ id, ok: true, result: await flowTabs() });

    // Reload the extension itself (picks up new main.js/relay.js), then reload
    // bridged Flow tabs so the new content scripts attach at document_start.
    if (op === 'reload') {
      const ids = [...tabs.keys()];
      await chrome.storage.local.set({ reloadTabs: ids }).catch(() => {});
      send({ id, ok: true, result: { reloading: true, tabs: ids } });
      setTimeout(() => chrome.runtime.reload(), 300);
      return;
    }

    if (op === 'navigate') {
      const target = msg.tabId || (await pickTab()) || null;
      let tab;
      if (target) {
        tabs.delete(target);
        tab = await chrome.tabs.update(target, { url: msg.url, active: msg.focus !== false });
      } else {
        tab = await chrome.tabs.create({ url: msg.url, active: msg.focus !== false });
      }
      const ok = await waitForBridge(tab.id, 30000);
      return send({ id, ok: true, result: { tabId: tab.id, bridged: ok } });
    }

    if (op === 'bridge') {
      const tabId = await pickTab(msg.tabId);
      if (!tabId) {
        return send({ id, ok: false, error: 'NO_FLOW_TAB: Chrome\'da açık bir flow.google.com sekmesi yok.' });
      }
      const rid = `r${++ridSeq}`;
      inflight.set(rid, { wsId: id });
      tabs.get(tabId).port.postMessage({ rid, op: msg.bridgeOp, type: msg.type, payload: msg.payload, timeoutMs: msg.timeoutMs, upgrade: msg.upgrade });
      return;
    }

    send({ id, ok: false, error: 'unknown op ' + op });
  } catch (e) {
    send({ id, ok: false, error: String(e && e.message ? e.message : e) });
  }
}

function connect() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  try {
    ws = new WebSocket(WS_URL);
  } catch {
    ws = null;
    setTimeout(connect, 3000);
    return;
  }
  const sock = ws;
  sock.onopen = () => send({ kind: 'hello', role: 'extension', version: VERSION });
  sock.onmessage = (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    handle(msg);
  };
  sock.onclose = () => {
    if (ws !== sock) return; // an older socket; the current one is fine
    ws = null;
    setTimeout(connect, 3000);
  };
  sock.onerror = () => {};
}

chrome.alarms.create('flow-mcp-keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => {
  if (!ws || ws.readyState === WebSocket.CLOSED) connect();
});

connect();

// After a self-reload, refresh the Flow tabs that were bridged before it
// (runs at every worker start; the list is written only by the reload op).
(async () => {
  try {
    const { reloadTabs } = await chrome.storage.local.get('reloadTabs');
    if (!reloadTabs || !reloadTabs.length) return;
    await chrome.storage.local.remove('reloadTabs');
    for (const t of reloadTabs) chrome.tabs.reload(t).catch(() => {});
  } catch {}
})();
