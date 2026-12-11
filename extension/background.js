// Flow MCP Bridge — background service worker.
// Connects to the local MCP hub over WebSocket and routes requests to the
// Flow tab's relay port. All normal operations run directly through Flow's
// services on https://flow.google.com/ (no /tool/ applet tab needed).
const WS_URL = 'ws://127.0.0.1:17345/ext';
const VERSION = chrome.runtime.getManifest().version;

/** tabId -> {port, url, at} */
const tabs = new Map();
/** rid -> {wsId, tabId} */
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
    // Reject any in-flight requests bound to this disconnected tab instead of
    // letting them sit until timeout.
    for (const [rid, entry] of [...inflight.entries()]) {
      if (entry.tabId === tabId) {
        inflight.delete(rid);
        send({ id: entry.wsId, ok: false, error: 'NO_FLOW_TAB: Flow sekmesi kapandı ya da yenilendi.' });
      }
    }
  });
});

function send(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

async function flowTabs() {
  const list = await chrome.tabs.query({ url: 'https://flow.google.com/*' });
  const wId = await loadWorker();
  return list.map((t) => ({ tabId: t.id, url: t.url, active: t.active, worker: t.id === wId, bridged: tabs.has(t.id) }));
}

// Flow work runs in one quiet worker tab of our own, kept in a minimized window
// on https://flow.google.com/ so it never takes focus, never opens /tool/ URLs,
// and never navigates tabs the user is reading. Remembered across SW restarts.
let workerTabId = null;
async function loadWorker() {
  if (workerTabId != null) return workerTabId;
  try {
    const { workerTab } = await chrome.storage.local.get('workerTab');
    if (workerTab != null) workerTabId = workerTab;
  } catch {}
  return workerTabId;
}
async function workerAlive() {
  const id = await loadWorker();
  if (id == null) return null;
  try {
    const t = await chrome.tabs.get(id);
    return t && /^https:\/\/flow\.google\.com\//.test(t.url || t.pendingUrl || '') ? t : null;
  } catch {
    return null;
  }
}
async function openWorker(url, show) {
  let t = await workerAlive();
  if (t) {
    tabs.delete(t.id);
    t = await chrome.tabs.update(t.id, { url });
  } else {
    const w = await chrome.windows.create({ url, focused: !!show, state: show ? 'normal' : 'minimized' });
    t = w.tabs[0];
    workerTabId = t.id;
    await chrome.storage.local.set({ workerTab: t.id }).catch(() => {});
  }
  if (show) {
    await chrome.windows.update(t.windowId, { state: 'normal', focused: true }).catch(() => {});
    await chrome.tabs.update(t.id, { active: true }).catch(() => {});
  }
  return t;
}

async function pickTab(tabId, preferApplet = false) {
  if (tabId && tabs.has(tabId)) return tabId;
  const w = await workerAlive();
  if (w && tabs.has(w.id) && (!preferApplet || /\/tool\//.test(w.url || ''))) return w.id;
  const list = await chrome.tabs.query({ url: 'https://flow.google.com/*' });
  const bridged = list.filter((t) => tabs.has(t.id)).sort((a, b) => tabs.get(b.id).at - tabs.get(a.id).at);
  if (preferApplet) {
    const toolTab = bridged.find((t) => /\/tool\//.test(t.url || ''));
    if (toolTab) return toolTab.id;
  }
  return (bridged[0] || {}).id;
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
      // Always the worker tab (never a tab the user opened), unless a tabId is given.
      let tab;
      if (msg.tabId) {
        tabs.delete(msg.tabId);
        tab = await chrome.tabs.update(msg.tabId, { url: msg.url });
      } else {
        tab = await openWorker(msg.url, msg.focus === true);
      }
      const ok = await waitForBridge(tab.id, 30000);
      return send({ id, ok: true, result: { tabId: tab.id, bridged: ok, worker: tab.id === workerTabId } });
    }

    // Open a page for the user to act on (e.g. Google's account chooser to add
    // an account). Visible on purpose; nothing is filled in.
    if (op === 'openVisible') {
      if (!/^https:\/\/(flow\.google\.com|accounts\.google\.com)\//.test(msg.url || '')) throw new Error('izin verilmeyen adres');
      const tab = await chrome.tabs.create({ url: msg.url, active: true });
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
      return send({ id, ok: true, result: { tabId: tab.id } });
    }

    // Google accounts signed in to this Chrome profile, in authuser order.
    if (op === 'accounts') {
      const variants = [
        'https://accounts.google.com/ListAccounts?source=ChromiumAccountReconcilor&json=standard',
        'https://accounts.google.com/ListAccounts?gpsia=1&source=ogb&json=standard',
        'https://accounts.google.com/ListAccounts?gpsia=1&source=ogb&mo=1&mn=1&hl=tr',
      ];
      let list = [], debug = [];
      for (const u of variants) {
        let text = '', status = 0;
        try {
          const r = await fetch(u, { method: 'POST', credentials: 'include' });
          status = r.status;
          text = await r.text();
        } catch (e) {
          debug.push({ error: String(e) });
          continue;
        }
        try {
          const data = JSON.parse(text.slice(text.indexOf('[')));
          const rows = Array.isArray(data[1]) ? data[1] : [];
          list = rows
            .map((row, i) => ({ authuser: typeof row[7] === 'number' ? row[7] : i, name: row[2] || null, email: row[3] || null, signedIn: row[9] === 1 }))
            .filter((x) => x.email);
        } catch {}
        if (list.length) break;
        debug.push({ status, length: text.length, head: text.slice(0, 80).replace(/[\w.+-]+@[\w.-]+/g, '<email>') });
      }
      return send({ id, ok: true, result: { accounts: list, ...(list.length ? {} : { debug }) } });
    }

    if (op === 'worker') {
      const t = await workerAlive();
      return send({ id, ok: true, result: t ? { tabId: t.id, windowId: t.windowId, url: t.url, bridged: tabs.has(t.id) } : null });
    }

    if (op === 'bridge') {
      const preferApplet = msg.bridgeOp === 'call' || msg.bridgeOp === 'getCompile';
      const tabId = await pickTab(msg.tabId, preferApplet);
      if (!tabId) {
        return send({ id, ok: false, error: 'NO_FLOW_TAB: Chrome\'da açık bir flow.google.com sekmesi yok.' });
      }
      const rid = `r${++ridSeq}`;
      inflight.set(rid, { wsId: id, tabId });
      tabs.get(tabId).port.postMessage({
        rid,
        op: msg.bridgeOp,
        type: msg.type,
        payload: msg.payload,
        timeoutMs: msg.timeoutMs,
        upgrade: msg.upgrade,
      });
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

// Google's account list answers only same-origin POSTs. For this extension's own
// ListAccounts request (and nothing else) send the accounts.google.com origin.
(async () => {
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [1],
      addRules: [{
        id: 1,
        priority: 1,
        action: { type: 'modifyHeaders', requestHeaders: [{ header: 'origin', operation: 'set', value: 'https://accounts.google.com' }] },
        condition: { urlFilter: '|https://accounts.google.com/ListAccounts', initiatorDomains: [chrome.runtime.id], resourceTypes: ['xmlhttprequest', 'other'] },
      }],
    });
  } catch {}
})();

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
