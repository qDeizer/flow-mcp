#!/usr/bin/env node
// flow-mcp — exposes Google Flow's applet SDK (flow-sdk) to AI agents over MCP.
//
// Flow tools talk to the Flow host page through a stable message protocol
// ({type: 'FLOW_*', id, payload} → {type: 'FLOW_RESPONSE', id, payload|error}).
// The "Flow MCP Bridge" Chrome extension injects into that protocol on
// flow.google.com, so every call runs in the user's own signed-in session and
// subscription. This process is the MCP server (stdio) and a small local
// WebSocket hub on 127.0.0.1:17345 the extension connects to. If another
// flow-mcp instance already owns the hub, this one joins it as a peer, so
// several agents can share one browser.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { WebSocketServer, WebSocket } from 'ws';
import { z } from 'zod';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const PORT = Number(process.env.FLOW_MCP_PORT || 17345);
const HOME_DIR = path.join(os.homedir(), '.flow-mcp');
const OUT_DIR = process.env.FLOW_MCP_OUT_DIR || path.join(os.homedir(), 'Pictures', 'flow-mcp');
const DEFAULT_IMAGE_MODEL = process.env.FLOW_MCP_IMAGE_MODEL || '🍌 Nano Banana 3';
// Model display names as Flow shows them (11 Dec 2026). An unknown image model name is
// not rejected up front: the generation fails later, so stick to these.
const IMAGE_MODELS = ['🍌 Nano Banana 3', '🍌 Nano Banana 2.1', '🍌 Nano Banana 2 Lite'];
const VIDEO_MODELS = ['Omni 1.2 Flash', 'Veo 3.1 - Lite'];
const log = (...a) => process.stderr.write(`[flow-mcp] ${a.join(' ')}\n`);

// ---------------------------------------------------------------- hub / peer

function token() {
  fs.mkdirSync(HOME_DIR, { recursive: true, mode: 0o700 });
  const f = path.join(HOME_DIR, 'token');
  if (!fs.existsSync(f)) fs.writeFileSync(f, crypto.randomBytes(24).toString('hex'), { mode: 0o600 });
  return fs.readFileSync(f, 'utf8').trim();
}
const TOKEN = token();

let mode = 'starting'; // 'hub' | 'peer'
let extSocket = null; // hub: the extension's newest socket
const extSockets = new Set();
let extVersion = null;
let peerSocket = null; // peer: socket to the hub
const waiting = new Map(); // our request id -> {resolve, reject, timer}
let seq = 0;

function settle(msg) {
  const w = waiting.get(msg.id);
  if (!w) return false;
  waiting.delete(msg.id);
  clearTimeout(w.timer);
  if (msg.ok) w.resolve(msg.result);
  else w.reject(new Error(msg.error || 'unknown error'));
  return true;
}

function startHub() {
  return new Promise((resolve, reject) => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: PORT });
    const relayed = new Map(); // forwarded id -> {sock, origId}
    wss.once('listening', () => {
      mode = 'hub';
      log(`hub listening on 127.0.0.1:${PORT}`);
      resolve();
    });
    wss.once('error', reject);
    wss.on('connection', (sock, req) => {
      const origin = req.headers.origin || '';
      const isExt = req.url === '/ext' && origin.startsWith('chrome-extension://');
      const isPeer = req.url === `/peer?token=${TOKEN}`;
      if (!isExt && !isPeer) return sock.close(4003, 'forbidden');
      if (isExt) {
        // Keep older extension sockets open (closing them makes the worker reconnect in a loop);
        // the newest one is used for new requests, replies are matched by id on any socket.
        extSocket = sock;
        extSockets.add(sock);
        log(`extension connected (${origin}), open: ${extSockets.size}`);
      }
      sock.on('message', (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw);
        } catch {
          return;
        }
        if (isExt) {
          if (msg.kind === 'hello') {
            extVersion = msg.version;
            return;
          }
          if (settle(msg)) return;
          const r = relayed.get(msg.id);
          if (r) {
            relayed.delete(msg.id);
            if (r.sock.readyState === WebSocket.OPEN) r.sock.send(JSON.stringify({ ...msg, id: r.origId }));
          }
          return;
        }
        // peer request → forward to extension
        if (msg.op === 'hubStatus') {
          return sock.send(JSON.stringify({ id: msg.id, ok: true, result: hubStatus() }));
        }
        if (!extSocket || extSocket.readyState !== WebSocket.OPEN) {
          return sock.send(JSON.stringify({ id: msg.id, ok: false, error: EXT_MISSING }));
        }
        const fid = `p${++seq}`;
        relayed.set(fid, { sock, origId: msg.id });
        extSocket.send(JSON.stringify({ ...msg, id: fid }));
      });
      sock.on('close', () => {
        extSockets.delete(sock);
        if (sock === extSocket) {
          extSocket = [...extSockets].pop() || null;
          log(`extension socket closed, open: ${extSockets.size}`);
        }
      });
    });
  });
}

function startPeer() {
  return new Promise((resolve, reject) => {
    const sock = new WebSocket(`ws://127.0.0.1:${PORT}/peer?token=${TOKEN}`);
    sock.once('open', () => {
      mode = 'peer';
      peerSocket = sock;
      log('joined existing hub as peer');
      resolve();
    });
    sock.once('error', reject);
    sock.on('message', (raw) => {
      try {
        settle(JSON.parse(raw));
      } catch {}
    });
    sock.on('close', () => {
      peerSocket = null;
      mode = 'starting';
      setTimeout(() => connectTransport().catch(() => {}), 500);
    });
  });
}

async function connectTransport() {
  try {
    await startHub();
  } catch (e) {
    if (e.code !== 'EADDRINUSE') throw e;
    await startPeer();
  }
}

const EXT_MISSING =
  'EXTENSION_NOT_CONNECTED: "Flow MCP Bridge" eklentisi bağlı değil. Chrome açık mı, eklenti yüklü mü, bir flow.google.com sekmesi var mı?';

function hubStatus() {
  return { mode, extensionConnected: !!(extSocket && extSocket.readyState === WebSocket.OPEN), extensionVersion: extVersion };
}

/** Send one request to the extension (directly or via the hub). */
function ext(op, fields = {}, timeoutMs = 30000) {
  const id = `m${process.pid}-${++seq}`;
  const msg = { id, op, ...fields };
  return new Promise((resolve, reject) => {
    let sock;
    if (mode === 'hub') sock = extSocket;
    else if (mode === 'peer') sock = peerSocket;
    if (!sock || sock.readyState !== WebSocket.OPEN) return reject(new Error(mode === 'peer' ? 'HUB_UNAVAILABLE' : EXT_MISSING));
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new Error(`TIMEOUT: ${op}${fields.type ? ' ' + fields.type : ''}`));
    }, timeoutMs + 5000);
    waiting.set(id, { resolve, reject, timer });
    sock.send(JSON.stringify(msg));
  });
}

const bridge = (bridgeOp, extra = {}, timeoutMs = 30000) => ext('bridge', { bridgeOp, ...extra, timeoutMs }, timeoutMs);

// ------------------------------------------------------------ workspace state
// Which account / project / tool the hidden worker tab uses. Nothing is tied to
// one hardcoded link: the project and tool are picked (or created) on demand.
const STATE_FILE = path.join(HOME_DIR, 'state.json');
function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return {}; }
}
function saveState(patch) {
  const next = { ...loadState(), ...patch };
  try { fs.mkdirSync(HOME_DIR, { recursive: true }); fs.writeFileSync(STATE_FILE, JSON.stringify(next, null, 2)); } catch {}
  return next;
}
function withAuth(url) {
  const au = loadState().authuser;
  if (au === undefined || au === null || String(au) === '0') return url;
  const u = new URL(url);
  u.searchParams.set('authuser', String(au));
  return u.toString();
}
const sameTarget = (a, b) => (a || '').split('?')[0] === (b || '').split('?')[0];

/** Make sure some Flow page is bridged (the worker opens the home page if none is). */
async function ensureFlowPage() {
  const s = await bridge('status', {}, 5000).catch(() => null);
  if (s) return s;
  await ext('navigate', { url: withAuth('https://flow.google.com/') }, 40000);
  for (let i = 0; i < 40; i++) {
    const t = await bridge('status', {}, 5000).catch(() => null);
    if (t) return t;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('NO_FLOW_TAB: Flow sayfası açılamadı (Chrome açık mı, eklenti yüklü mü?).');
}

async function openTool(projectId, toolId) {
  const url = withAuth(`https://flow.google.com/project/${projectId}/tool/${toolId}`);
  const r = await ext('navigate', { url }, 40000);
  // Flow may redirect: /u/N/ instead of ?authuser=N, or a template tool opened
  // as the account's own copy under a new id. Accept any tool of this project
  // and remember the id that actually opened.
  const inProject = (u) => new RegExp(`/project/${projectId}/tool/([0-9a-f-]{36})`).exec(u || '');
  for (let i = 0; i < 60; i++) {
    const s = await bridge('status', { tabId: r.tabId }, 5000).catch(() => null);
    const m = s && s.hasApplet && inProject(s.appletUrl);
    if (m) {
      if (m[1] !== toolId) saveState({ projectId, toolId: m[1] });
      return { ...r, url: s.appletUrl, toolId: m[1], bridge: s };
    }
    await new Promise((res) => setTimeout(res, 500));
  }
  throw new Error(`NO_APPLET: araç açılmadı (${url}).`);
}

/** Tools (applets) of the account. Their module loads on project pages, so the
 *  worker opens one if the current page (e.g. the home page) lacks it. */
async function listTools(projectHint) {
  try {
    return await pageOp('projects', { type: 'tools', payload: {} }, 30000);
  } catch (e) {
    if (!/DEEP_UNAVAILABLE/.test(String(e.message))) throw e;
    let pid = projectHint || loadState().projectId;
    if (!pid) {
      const p = await pageOp('projects', { type: 'list', payload: {} }, 30000);
      pid = p.projects && p.projects[0] && p.projects[0].id;
    }
    if (!pid) throw e;
    const r = await ext('navigate', { url: withAuth(`https://flow.google.com/project/${pid}`) }, 40000);
    for (let i = 0; i < 40; i++) {
      try { return await bridge('projects', { type: 'tools', payload: {} }, 30000); } catch (e2) { if (!/DEEP_UNAVAILABLE|NO_FLOW_TAB|NO_INJECTOR/.test(String(e2.message))) throw e2; }
      await new Promise((res) => setTimeout(res, 750));
    }
    throw e;
  }
}

let ensuring = null;
/** Open the saved (or first available) project and tool in the hidden worker tab. */
function ensureApplet() {
  if (ensuring) return ensuring;
  ensuring = (async () => {
    const s = await bridge('status', {}, 5000).catch(() => null);
    if (s && s.hasApplet) return s;
    const st = loadState();
    let projectId = st.projectId || process.env.FLOW_MCP_PROJECT_ID;
    let toolId = st.toolId || process.env.FLOW_MCP_TOOL_ID;
    if (!projectId || !toolId) {
      await ensureFlowPage();
      // Project first: the tool list loads on project pages.
      if (!projectId) {
        const p = await pageOp('projects', { type: 'list', payload: {} }, 30000);
        projectId = p.projects && p.projects[0] && p.projects[0].id;
        if (!projectId) projectId = (await pageOp('projects', { type: 'create', payload: { title: 'flow-mcp' } }, 30000)).id;
        saveState({ projectId });
      }
      if (!toolId) {
        const t = await listTools(projectId);
        toolId = t.tools && t.tools[0] && t.tools[0].id;
        if (!toolId) throw new Error('NO_TOOL: Bu hesapta hiç Flow aracı yok; Flow\'da bir araç ekle ya da flow_projects open ile tool_id ver.');
      }
      saveState({ projectId, toolId });
    }
    return openTool(projectId, toolId);
  })().finally(() => { ensuring = null; });
  return ensuring;
}

async function flowCall(type, payload, timeoutMs, upgrade) {
  const send = () => bridge('call', { type, payload, ...(upgrade ? { upgrade } : {}) }, timeoutMs);
  try {
    return await send();
  } catch (e) {
    if (!/NO_APPLET|NO_FLOW_TAB/.test(String(e.message))) throw e;
    await ensureApplet();
    return send();
  }
}
/** Bridge ops that need a Flow page (any page) but no tool. */
async function pageOp(op, extra, timeoutMs = 30000) {
  try {
    return await bridge(op, extra, timeoutMs);
  } catch (e) {
    if (!/NO_FLOW_TAB/.test(String(e.message))) throw e;
    await ensureFlowPage();
    return bridge(op, extra, timeoutMs);
  }
}

// ---------------------------------------------------------------- helpers

const EXT_BY_MIME = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/svg+xml': 'svg',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'audio/wav': 'wav', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a',
};
const MIME_BY_EXT = Object.fromEntries(Object.entries(EXT_BY_MIME).map(([m, e]) => [e, m]));
MIME_BY_EXT.jpeg = 'image/jpeg';

function sniffMime(b64, fallback = 'application/octet-stream') {
  if (b64.startsWith('iVBORw0KGgo')) return 'image/png';
  if (b64.startsWith('/9j/')) return 'image/jpeg';
  if (b64.startsWith('UklGR')) return 'image/webp';
  if (b64.startsWith('R0lGOD')) return 'image/gif';
  if (b64.slice(4, 16).includes('ZnR5c')) return 'video/mp4';
  return fallback;
}

function stripDataUrl(s) {
  if (s.startsWith('data:')) {
    const i = s.indexOf(',');
    return { base64: s.slice(i + 1), mimeType: s.slice(5, i).split(';')[0] };
  }
  return { base64: s };
}

function slug(s, n = 40) {
  return (s || 'flow').toLowerCase().normalize('NFKD').replace(/[^\w]+/g, '-').replace(/^-|-$/g, '').slice(0, n) || 'flow';
}

async function writeMedia({ base64, mimeType }, { label, mediaId, outDir }) {
  const clean = stripDataUrl(base64);
  const mime = mimeType || clean.mimeType || sniffMime(clean.base64);
  const dir = outDir || OUT_DIR;
  await fsp.mkdir(dir, { recursive: true });
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const file = path.join(dir, `${stamp}-${slug(label)}-${(mediaId || '').slice(0, 8) || 'x'}.${EXT_BY_MIME[mime] || 'bin'}`);
  const buf = Buffer.from(clean.base64, 'base64');
  await fsp.writeFile(file, buf);
  const size = mime.startsWith('image/') ? imageSize(buf) : null;
  return { file, mimeType: mime, bytes: buf.length, ...(size || {}) };
}

async function readLocalFile(p) {
  const abs = path.resolve(p.replace(/^~(?=$|\/)/, os.homedir()));
  const buf = await fsp.readFile(abs);
  const ext = path.extname(abs).slice(1).toLowerCase();
  return { base64: buf.toString('base64'), mimeType: MIME_BY_EXT[ext] || sniffMime(buf.toString('base64', 0, 32)), name: path.basename(abs) };
}

/** Accept a mix of Flow media ids and local file paths; upload files (hidden) and return media ids. */
async function toMediaIds(items, collectionId) {
  if (!items || !items.length) return undefined;
  const ids = [];
  for (const it of items) {
    if (looksLikeFile(it)) {
      const f = await readLocalFile(it);
      const r = await flowCall('FLOW_UPLOAD', { base64: f.base64, mimeType: f.mimeType, name: f.name, isHidden: true, collectionId }, 120000);
      ids.push(r.id);
    } else ids.push(it);
  }
  return ids;
}
const looksLikeFile = (s) => typeof s === 'string' && (s.startsWith('/') || s.startsWith('~') || s.startsWith('./') || /\.(png|jpe?g|webp|gif|mp4|webm|wav|mp3|m4a)$/i.test(s));
const one = async (item, collectionId) => (item ? (await toMediaIds([item], collectionId))[0] : undefined);

/** Read pixel size from PNG/JPEG/WebP bytes (no dependencies). */
function imageSize(buf) {
  try {
    if (buf[0] === 0x89 && buf.toString('ascii', 1, 4) === 'PNG') return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    if (buf[0] === 0xff && buf[1] === 0xd8) {
      let i = 2;
      while (i < buf.length) {
        if (buf[i] !== 0xff) { i++; continue; }
        const m = buf[i + 1];
        if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
        i += 2 + buf.readUInt16BE(i + 2);
      }
    }
    if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
      const t = buf.toString('ascii', 12, 16);
      if (t === 'VP8X') return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
      if (t === 'VP8 ') return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
      if (t === 'VP8L') { const b = buf.readUInt32LE(21); return { width: 1 + (b & 0x3fff), height: 1 + ((b >> 14) & 0x3fff) }; }
    }
  } catch {}
  return null;
}

/** Persist a generate result (inline base64 or by media id) and return a compact description. */
// Flow answers generate requests with a mediaId right away and keeps generating in
// the background; FLOW_MEDIA_GET_BASE64 waits for the result (and fails if it failed).
/**
 * Fetch a media file as base64. Some media (e.g. "<id>_upsampled") come back from the
 * base64 call as an HTML page; the signed content URL still serves the file.
 */
async function fetchMedia(mediaId, waitMs = 180000) {
  let media = await flowCall('FLOW_MEDIA_GET_BASE64', { mediaId }, waitMs).catch((e) => { if (String(e.message).includes('FLOW_ERROR ')) throw e; return null; });
  const clean = media && media.base64 ? stripDataUrl(media.base64) : null;
  const head = clean ? Buffer.from(clean.base64.slice(0, 64), 'base64').toString('latin1') : '';
  if (clean && !/^\s*</.test(head) && !/html/i.test(media.mimeType || '')) return media;
  const u = await flowCall('FLOW_MEDIA_GET_URL', { mediaId }, 60000);
  const res = await fetch(u.url || u);
  const type = res.headers.get('content-type') || '';
  if (!res.ok || /html/i.test(type)) throw new Error(`MEDIA_NOT_READY: ${mediaId} henüz hazır değil (${res.status} ${type})`);
  return { base64: Buffer.from(await res.arrayBuffer()).toString('base64'), mimeType: type.split(';')[0] };
}

async function materialize(result, { label, outDir, save = true, waitMs = 300000 }) {
  const out = { mediaId: result.mediaId };
  if (!save) return out;
  let media = result.base64 ? { base64: result.base64, mimeType: result.mimeType } : null;
  if (!media) media = await fetchMedia(result.mediaId, waitMs);
  Object.assign(out, await writeMedia(media, { label, mediaId: result.mediaId, outDir }));
  return out;
}

/** Materialize the main result plus any extra outputs the deep layer added (count > 1). */
async function materializeAll(r, opts, requested = {}) {
  const items = [await materialize(r, opts)];
  for (const id of (r.deep && r.deep.extraMediaIds) || []) {
    try {
      items.push(await materialize({ mediaId: id }, opts));
    } catch (e) {
      items.push({ mediaId: id, error: e.message });
    }
  }
  const out = items.length === 1 ? { ...items[0] } : { outputs: items };
  if (r.deep) {
    const d = r.deep;
    out.path = d.used ? 'derin katman' : 'SDK (normal yol)';
    if (d.applied) out.applied = d.applied;
    if (!d.used && d.reason) out.fallbackReason = d.reason;
  }
  if (requested.resolution === '2k' && items[0].width) {
    const long = Math.max(items[0].width, items[0].height);
    out.resolutionCheck = long > 1500 ? `2K doğrulandı (${items[0].width}×${items[0].height})` : `2K istenmişti ama ${items[0].width}×${items[0].height} geldi; normal yola düşüldü`;
  }
  return out;
}

function imageUpgrade(a) {
  const up = {};
  if (a.resolution === '2k') up.resolution = '2k';
  if (a.thinking) up.thinking = a.thinking;
  if (a.count > 1) up.count = a.count;
  return Object.keys(up).length ? up : undefined;
}
function videoUpgrade(a) {
  const up = {};
  if (a.resolution === '1080p' || a.resolution === '4k') up.resolution = a.resolution;
  if (a.count > 1) up.count = a.count;
  return Object.keys(up).length ? up : undefined;
}

const ok = (obj) => ({ content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] });
const CATEGORY_TR = {
  quota: 'kredi / kota sınırı',
  plan: 'abonelik bu özelliği kapsamıyor',
  policy: 'içerik politikası reddi',
  busy: 'Flow yoğun ya da geçici sorun',
  account: 'hesap kısıtı',
  input: 'girdi uygun değil',
  failed: 'üretim başarısız',
  other: 'Flow hatası',
};
function flowError(e) {
  const m = String(e && e.message ? e.message : e);
  const i = m.indexOf('FLOW_ERROR ');
  if (i < 0) return null;
  try { return JSON.parse(m.slice(i + 11)); } catch { return null; }
}
const fail = (e) => {
  const info = flowError(e);
  if (info) {
    const head = `Hata [${info.category}${info.code ? ' · ' + info.code : ''}] ${CATEGORY_TR[info.category] || ''}: ${info.message || ''}`;
    return { content: [{ type: 'text', text: `${head}\n${JSON.stringify({ error: info }, null, 2)}` }], isError: true };
  }
  return { content: [{ type: 'text', text: `Hata: ${e && e.message ? e.message : e}` }], isError: true };
};
const wrap = (fn) => async (args) => {
  try {
    return ok(await fn(args || {}));
  } catch (e) {
    return fail(e);
  }
};

// ---------------------------------------------------------------- MCP tools

const server = new McpServer({ name: 'flow-mcp', version: '0.3.0' });
const CREDITS = ' Google Flow abonelik kredisi harcar.';
const outDirArg = z.string().optional().describe(`Dosyanın yazılacağı klasör. Varsayılan: ${OUT_DIR}`);
const mediaList = z.array(z.string()).optional().describe('Flow mediaId ya da yerel dosya yolu listesi; dosyalar gizli olarak yüklenir.');

server.registerTool(
  'flow_status',
  {
    title: 'Flow köprü durumu',
    description: 'Eklenti bağlantısını, açık Flow sekmelerini ve aktif aracı (applet) gösterir. Diğer araçlar hata verirse önce bunu çağır.',
    inputSchema: {},
  },
  wrap(async () => {
    const hub = mode === 'peer' ? await ext('hubStatus', {}, 5000).catch((e) => ({ error: e.message })) : hubStatus();
    if (!(hub.extensionConnected)) return { mode, hub, hint: EXT_MISSING };
    const tabs = await ext('tabs', {}, 10000);
    const bridgeStatus = await bridge('status', {}, 10000).catch((e) => ({ error: e.message }));
    const deep = await bridge('deepStatus', {}, 20000).catch((e) => ({ ok: false, reason: e.message }));
    return {
      deepLayer: deep.ok ? { ok: true, dispatcher: deep.dispatcher, appletKey: deep.appletKey, thinkKey: deep.thinkKey } : { ok: false, reason: deep.reason || deep.error || 'eklenti eski sürüm (0.1): flow_reload_extension çağır' },
      mode,
      hub,
      tabs,
      bridge: bridgeStatus,
      outDir: OUT_DIR,
      hint: bridgeStatus.hasApplet ? 'Hazır.' : 'Araç açık değil; ilk üretimde seçili (yoksa en son) proje ve ilk araç gizli çalışma sekmesinde kendiliğinden açılır.',
    };
  }),
);

server.registerTool(
  'flow_open',
  {
    title: 'Flow sayfası aç (gizli çalışma sekmesi)',
    description: 'Verilen Flow adresini MCP\'nin kendi çalışma sekmesinde açar (simge durumundaki ayrı pencere; senin sekmelerine dokunmaz). Genelde gerekmez: üretim araçları gerekli projeyi ve aracı kendileri açar. focus:true pencereyi gösterir.',
    inputSchema: {
      url: z.string().describe('flow.google.com adresi'),
      focus: z.boolean().optional().describe('Çalışma penceresini öne getir (varsayılan false).'),
    },
  },
  wrap(async ({ url, focus }) => {
    if (!/^https:\/\/flow\.google\.com\//.test(url)) throw new Error('Yalnız https://flow.google.com/ adresleri.');
    const target = withAuth(url);
    const r = await ext('navigate', { url: target, focus: focus === true }, 40000);
    const m = url.match(/\/project\/([0-9a-f-]{36})(?:\/tool\/([0-9a-f-]{36}))?/);
    if (m && m[2]) saveState({ projectId: m[1], toolId: m[2] });
    for (let i = 0; i < 40; i++) {
      const s = await bridge('status', { tabId: r.tabId }, 5000).catch(() => null);
      if (s && (!m || !m[2] || (s.hasApplet && sameTarget(s.appletUrl, target)))) return { ...r, bridge: s };
      await new Promise((res) => setTimeout(res, 500));
    }
    return { ...r, warning: 'Sayfa açıldı ama köprü 20 sn içinde hazır olmadı; flow_status ile kontrol et.' };
  }),
);

server.registerTool(
  'flow_account',
  {
    title: 'Hesap ve kredi',
    description: "Flow'da açık Google hesabını, kalan krediyi ve hesap işlemlerini yönetir (DOM yok). action: info (e-posta, ad, authuser, kredi: abonelik + ek) | accounts (Chrome'da oturum açık Google hesapları) | switch (account: e-posta ya da authuser sırası; çalışma sekmesi o hesaba geçer, proje/araç seçimi sıfırlanır) | add (Google hesap seçicisini görünür sekmede açar; giriş bilgilerini sen girersin).",
    inputSchema: {
      action: z.enum(['info', 'accounts', 'switch', 'add']).optional().describe('Varsayılan info.'),
      account: z.union([z.string(), z.number()]).optional().describe('switch için e-posta ya da authuser sırası (0, 1, …).'),
    },
  },
  wrap(async ({ action = 'info', account }) => {
    if (action === 'info') return pageOp('account', {}, 30000);
    if (action === 'accounts') {
      const [list, cur] = await Promise.all([ext('accounts', {}, 20000), pageOp('account', {}, 30000).catch(() => null)]);
      return { current: cur ? { email: cur.email, authuser: cur.authuser } : null, accounts: list.accounts, ...(list.debug ? { debug: list.debug } : {}) };
    }
    if (action === 'add') {
      const r = await ext('openVisible', { url: 'https://accounts.google.com/AccountChooser?continue=' + encodeURIComponent('https://flow.google.com/') }, 20000);
      return { ...r, next: 'Açılan sekmede hesabı seç ya da ekle (şifreyi sen girersin). Sonra flow_account switch ile o hesaba geç.' };
    }
    if (action === 'switch') {
      if (account === undefined || account === '') throw new Error('account gerekli (e-posta ya da authuser sırası)');
      const { accounts } = await ext('accounts', {}, 20000);
      const hit = typeof account === 'number' || /^\d+$/.test(String(account))
        ? accounts.find((x) => x.authuser === Number(account))
        : accounts.find((x) => (x.email || '').toLowerCase() === String(account).toLowerCase());
      if (!hit) throw new Error(`ACCOUNT_NOT_FOUND: ${account} bu Chrome profilinde oturum açık değil. flow_account add ile ekle. Açık hesaplar: ${accounts.map((x) => x.email).join(', ') || '-'}`);
      saveState({ authuser: hit.authuser, projectId: null, toolId: null });
      await ext('navigate', { url: withAuth('https://flow.google.com/') }, 40000);
      let info = null;
      // Wait until the new page's services are up (injector + credits), not just the email.
      for (let i = 0; i < 30; i++) {
        info = await bridge('account', {}, 15000).catch(() => null);
        if (info && info.email && info.injector && info.credits) break;
        await new Promise((r) => setTimeout(r, 1000));
      }
      const okSwitch = info && (info.email || '').toLowerCase() === (hit.email || '').toLowerCase();
      return { switched: !!okSwitch, requested: hit.email, active: info, ...(okSwitch ? {} : { warning: 'Çalışma sekmesi istenen hesaba geçmedi; Flow o hesapta açılmamış olabilir.' }) };
    }
    throw new Error('bilinmeyen action ' + action);
  }),
);

server.registerTool(
  'flow_errors',
  {
    title: 'Flow hata kataloğu',
    description: "Flow'un kendi hata kodlarını (kredi/kota, abonelik, içerik politikası: telif, cinsel, tanınmış kişi, reşit olmayan; yoğunluk, girdi…) Flow'un kendi mesajlarıyla listeler ve bu sayfa oturumundaki son başarısız üretimleri gösterir. Araçların döndürdüğü hatalar aynı biçimde gelir: {code, category, message}. category: quota | plan | policy | busy | account | input | failed | other.",
    inputSchema: { category: z.string().optional().describe('Yalnız bu kategoriyi listele.') },
  },
  wrap(async ({ category }) => {
    const r = await pageOp('errors', {}, 30000);
    const catalog = (r.catalog || []).filter((x) => !category || x.category === category);
    return { count: catalog.length, catalog, recentFailures: r.failures, recentCodes: r.recent };
  }),
);

server.registerTool(
  'flow_projects',
  {
    title: 'Projeler ve araçlar',
    description: "Flow projelerini ve araçlarını yönetir (DOM yok, Flow'un kendi sorguları). action: list (page_token ile sayfalı) | create (title; open:true ise hemen çalışma alanı yapar) | open (project_id, isteğe bağlı tool_id: bundan sonraki üretimler bu projeye gider) | current (seçili hesap/proje/araç) | tools (hesaptaki araçlar). Üretim araçları seçili proje yoksa en son projeyi ve ilk aracı kendileri açar.",
    inputSchema: {
      action: z.enum(['list', 'create', 'open', 'current', 'tools']),
      title: z.string().optional(),
      project_id: z.string().optional(),
      tool_id: z.string().optional(),
      page_token: z.string().optional(),
      open: z.boolean().optional().describe('create için: oluşturunca çalışma alanı yap.'),
    },
  },
  wrap(async (a) => {
    if (a.action === 'current') {
      const st = loadState();
      const w = await ext('worker', {}, 10000).catch(() => null);
      return { authuser: st.authuser ?? 0, projectId: st.projectId || null, toolId: st.toolId || null, workerTab: w };
    }
    if (a.action === 'list') return pageOp('projects', { type: 'list', payload: { page_token: a.page_token } }, 30000);
    if (a.action === 'tools') return listTools();
    if (a.action === 'create') {
      const r = await pageOp('projects', { type: 'create', payload: { title: a.title } }, 30000);
      if (a.open && r.id) {
        const toolId = a.tool_id || loadState().toolId || ((await listTools(r.id)).tools[0] || {}).id;
        if (!toolId) return { ...r, warning: 'Proje oluştu ama açacak araç yok.' };
        saveState({ projectId: r.id, toolId });
        const o = await openTool(r.id, toolId);
        return { ...r, opened: { projectId: r.id, toolId, tabId: o.tabId } };
      }
      return r;
    }
    if (a.action === 'open') {
      if (!a.project_id) throw new Error('project_id gerekli');
      const toolId = a.tool_id || loadState().toolId || ((await listTools(a.project_id)).tools[0] || {}).id;
      if (!toolId) throw new Error('NO_TOOL: açacak araç yok; tool_id ver.');
      saveState({ projectId: a.project_id, toolId });
      const o = await openTool(a.project_id, toolId);
      return { projectId: a.project_id, toolId: o.toolId || toolId, tabId: o.tabId, worker: o.worker };
    }
    throw new Error('bilinmeyen action');
  }),
);

server.registerTool(
  'flow_library',
  {
    title: 'Kütüphane işlemleri',
    description: "Flow projesindeki öğeleri listeler ve yönetir; arayüzün kullandığı depodan gider (DOM yok). action: list | rename | favorite | move | trash | restore | create_character | add_character_reference | create_scene | add_to_scene | upscale (yükseltilmiş kopyayı dosyaya yazar) | upscale_video (kredi harcar; yeni videoyu dosyaya yazar) | trim_video | crop (oranla, 0–1) | save_frame (videodan kare → görsel) | set_project_cover | raw. id: öğe kimliği ya da mediaId. move için collection_id (kimlik ya da koleksiyon adı; boş = köke). Bu sayfa oturumunda önce bir üretim yapılmış olmalı (görsel 0 kredi).",
    inputSchema: {
      action: z.enum(['list', 'rename', 'favorite', 'move', 'trash', 'restore', 'create_character', 'add_character_reference', 'create_scene', 'add_to_scene', 'upscale', 'upscale_video', 'trim_video', 'crop', 'save_frame', 'set_project_cover', 'raw']),
      top: z.number().optional().describe('crop: üst kenar 0–1'),
      left: z.number().optional().describe('crop: sol kenar 0–1'),
      bottom: z.number().optional().describe('crop: alt kenar 0–1 (varsayılan 1)'),
      right: z.number().optional().describe('crop: sağ kenar 0–1 (varsayılan 1)'),
      seconds: z.number().optional().describe('save_frame: videodaki saniye'),
      resolution: z.enum(['2k', '4k', '1080p']).optional().describe('upscale: 2k | 4k (4k aboneliğe bağlı). upscale_video: 1080p | 4k (kredi harcar).'),
      start: z.number().optional().describe('trim_video için başlangıç saniyesi (null = baştan).'),
      end: z.number().optional().describe('trim_video için bitiş saniyesi (null = sona kadar).'),
      out_dir: outDirArg,
      media_ids: z.array(z.string()).optional().describe('create_scene / add_to_scene için klip olacak medyalar (mediaId ya da öğe kimliği).'),
      media_id: z.string().optional().describe('add_character_reference için referans medya (mediaId).'),
      slot: z.number().int().optional().describe('add_character_reference için referans yuvası (varsayılan 0).'),
      position: z.number().int().optional().describe('add_to_scene için ekleme konumu (varsayılan 0).'),
      aspect_ratio: z.enum(['16:9', '9:16']).optional().describe('create_scene için oran.'),
      id: z.string().optional().describe('Öğe kimliği ya da mediaId (list dışında gerekli).'),
      name: z.string().optional().describe('rename için yeni ad; create_character için karakter adı.'),
      mutation: z.record(z.string(), z.any()).optional().describe('raw için: Flow deposuna olduğu gibi gönderilecek işlem ({"type":"…", …}); {"$date":""} bir Date olur. Kaçış kapısı, dikkatli kullan.'),
      value: z.boolean().optional().describe('favorite için: true ekler, false kaldırır (varsayılan true).'),
      collection_id: z.string().optional().describe('move için hedef koleksiyon kimliği ya da adı; boş bırakılırsa köke taşır.'),
      query: z.string().optional().describe('list için ada göre süzgeç.'),
      include_trashed: z.boolean().optional().describe('list için çöptekileri de göster.'),
    },
  },
  wrap(async (a) => {
    const { action, out_dir, ...rest } = a;
    if (!['list', 'create_character', 'create_scene', 'raw'].includes(action) && !rest.id) throw new Error('id gerekli');
    const r = await pageOp('library', { type: action, payload: rest }, action === 'upscale' ? 180000 : 60000);
    if (action === 'upscale_video' && r.outputs) {
      const files = [];
      for (const o of r.outputs) {
        if (!o.mediaId) continue;
        // Upscaling runs for a few minutes; poll until the file is served.
        const until = Date.now() + 15 * 60 * 1000;
        let item;
        for (;;) {
          try {
            item = await materialize({ mediaId: o.mediaId }, { label: `upscaled-${r.resolution}`, outDir: out_dir });
            break;
          } catch (e) {
            if (!/MEDIA_NOT_READY|geçici olarak/i.test(e.message) || Date.now() > until) { item = { mediaId: o.mediaId, error: e.message }; break; }
            await new Promise((res) => setTimeout(res, 15000));
          }
        }
        files.push(item);
      }
      return { ...r, files };
    }
    if (action === 'upscale' && r.base64) {
      const f = await writeMedia({ base64: r.base64 }, { label: `upscaled-${r.resolution}`, mediaId: r.mediaId, outDir: out_dir });
      return { mediaId: r.mediaId, resolution: r.resolution, ...f };
    }
    return r;
  }),
);

server.registerTool(
  'flow_agent',
  {
    title: 'Flow ajanı',
    description: "Flow'un kendi ajanına (sohbet paneli) mesaj gönderir ve yanıtını döndürür. Ajan projeyi görebilir; istenirse kendisi üretim de başlatabilir (kredi harcayabilir). session_id verilirse aynı sohbet sürer. Bu sayfa oturumunda önce bir üretim yapılmış olmalı (görsel 0 kredi).",
    inputSchema: {
      prompt: z.string(),
      session_id: z.string().optional().describe('Önceki yanıttaki session_id; verilmezse yeni sohbet açılır.'),
      attachments: z.array(z.string()).optional().describe('Mesaja eklenecek proje öğeleri (mediaId, öğe kimliği ya da adı): görsel, video ya da karakter. Yükleme yapılmaz; arayüzde isteme sürüklemekle aynı.'),
      timeout_ms: z.number().int().optional().describe('Yanıt için en çok bekleme (varsayılan 180000).'),
    },
  },
  wrap(async (a) => pageOp('agent', { payload: a }, (a.timeout_ms || 180000) + 10000)),
);

server.registerTool(
  'flow_reload_extension',
  {
    title: 'Eklentiyi yeniden yükle',
    description: 'Flow MCP Bridge eklentisini yeniden yükler ve köprülü Flow sekmelerini yeniler (eklenti kodu güncellenince). Eklenti 0.2+ gerekir.',
    inputSchema: {},
  },
  wrap(async () => {
    const r = await ext('reload', {}, 10000);
    return { ...r, hint: 'Birkaç saniye sonra flow_status ile kontrol et.' };
  }),
);

server.registerTool(
  'flow_generate_image',
  {
    title: 'Görsel üret',
    description: `Flow'da görsel üretir (varsayılan model ${DEFAULT_IMAGE_MODEL}), sonucu yerel dosyaya yazar ve yolunu + mediaId'yi döndürür. mediaId sonraki çağrılarda referans olarak kullanılabilir.${CREDITS}`,
    inputSchema: {
      prompt: z.string(),
      aspect_ratio: z.enum(['1:1', '1:4', '4:1', '1:8', '8:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9']).optional().describe('Varsayılan 1:1.'),
      references: mediaList,
      model: z.string().optional().describe(`Flow görsel modeli: ${IMAGE_MODELS.join(' | ')}. Varsayılan "${DEFAULT_IMAGE_MODEL}". Abonelikte görsel 0 kredi.`),
      resolution: z.enum(['1k', '2k']).optional().describe('Varsayılan 1k. 2k derin katmandan gider (1:1 → 2048×2048); bulunamazsa normal 1k yola düşer ve yanıtta söylenir.'),
      thinking: z.enum(['low', 'medium', 'high']).optional().describe('Arayüzdeki düşünme düzeyi (Düşük/Orta/Yüksek). Derin katmandan gider.'),
      count: z.number().int().min(1).max(4).optional().describe('Kaç görsel (x1–x4). 1\'den fazlası derin katmandan gider; hepsi dosyaya yazılır.'),
      collection_id: z.string().optional(),
      save: z.boolean().optional().describe('Dosyaya yaz (varsayılan true). false ise yalnız mediaId döner.'),
      out_dir: outDirArg,
    },
  },
  wrap(async (a) => {
    const referenceImageMediaIds = await toMediaIds(a.references, a.collection_id);
    const r = await flowCall('FLOW_GEN_IMAGE', {
      prompt: a.prompt,
      modelDisplayName: a.model || DEFAULT_IMAGE_MODEL,
      aspectRatio: a.aspect_ratio || '1:1',
      referenceImageMediaIds,
      collectionId: a.collection_id,
    }, 300000, imageUpgrade(a));
    return materializeAll(r, { label: a.prompt, outDir: a.out_dir, save: a.save !== false }, { resolution: a.resolution });
  }),
);

server.registerTool(
  'flow_generate_video',
  {
    title: 'Video üret',
    description: `Flow'da video üretir, dosyaya yazar. Mod otomatik: first_frame/last_frame varsa kareden video, source_video + source_video_mode='extend' ise uzatma, yoksa referanslı (içerik öğeleri). Dakikalar sürebilir. Arayüzdeki kredi: Veo 3.1 - Lite 10, Omni 1.2 Flash 720p/12 sn 42.${CREDITS}`,
    inputSchema: {
      prompt: z.string(),
      model: z.string().optional().describe(`Flow video modeli: ${VIDEO_MODELS.join(' | ')}. Boşsa Flow varsayılanı.`),
      first_frame: z.string().optional().describe('İlk kare: mediaId ya da dosya yolu.'),
      last_frame: z.string().optional().describe('Son kare: mediaId ya da dosya yolu.'),
      references: mediaList,
      source_video: z.string().optional().describe('Kaynak video: mediaId ya da dosya yolu.'),
      source_video_mode: z.enum(['edit', 'extend']).optional().describe("extend: source_video'yu duration_seconds kadar uzatır (kare verilemez)."),
      audio_references: mediaList,
      aspect_ratio: z.enum(['16:9', '9:16']).optional(),
      duration_seconds: z.number().int().positive().optional().describe('Modelin izin verdiği sürelerden biri olmalı (Omni 1.2 Flash arayüzde 12 sn\'ye kadar).'),
      resolution: z.enum(['360p', '720p', '1080p', '4k']).optional().describe('360p/720p normal yol. 1080p/4k derin katmandan gider; model desteklemiyorsa Flow reddeder (doğrulanmadı).'),
      count: z.number().int().min(1).max(4).optional().describe('Kaç video (x1–x4); 1\'den fazlası derin katmandan gider ve her biri ayrıca kredi harcar.'),
      collection_id: z.string().optional(),
      save: z.boolean().optional(),
      out_dir: outDirArg,
    },
  },
  wrap(async (a) => {
    const c = a.collection_id;
    const r = await flowCall('FLOW_GEN_VIDEO', {
      prompt: a.prompt,
      modelDisplayName: a.model,
      firstFrameImageMediaId: await one(a.first_frame, c),
      lastFrameImageMediaId: await one(a.last_frame, c),
      referenceImageMediaIds: await toMediaIds(a.references, c),
      sourceVideoMediaId: await one(a.source_video, c),
      sourceVideoMode: a.source_video_mode,
      audioReferenceMediaIds: await toMediaIds(a.audio_references, c),
      aspectRatio: a.aspect_ratio,
      durationSeconds: a.duration_seconds,
      resolution: ['360p', '720p'].includes(a.resolution) ? a.resolution : undefined,
      collectionId: c,
    }, 120000, videoUpgrade(a));
    return materializeAll(r, { label: a.prompt, outDir: a.out_dir, save: a.save !== false, waitMs: 1200000 });
  }),
);

server.registerTool(
  'flow_generate_video_experimental',
  {
    title: 'Deneysel video',
    description: `Flow'un deneysel video yolu (Flow.generate.videoExperimental). experimental_settings ör. {"experiments":{"codec":"prores"}} ProRes (.mov) ya da "dnxhr" (.mxf) çıktı ister.${CREDITS}`,
    inputSchema: {
      model: z.string().describe(`Video modeli: ${VIDEO_MODELS.join(' | ')}`),
      prompt: z.string().optional(),
      first_frame: z.string().optional(),
      last_frame: z.string().optional(),
      references: mediaList,
      source_video: z.string().optional(),
      audio_references: mediaList,
      aspect_ratio: z.enum(['16:9', '9:16']).optional(),
      experimental_settings: z.record(z.string(), z.any()).optional(),
      experimental_media_inputs: z.record(z.string(), z.string()).optional(),
      out_dir: outDirArg,
    },
  },
  wrap(async (a) => {
    const r = await flowCall('FLOW_GEN_VIDEO_EXPERIMENTAL', {
      modelDisplayName: a.model,
      prompt: a.prompt,
      firstFrameImageMediaId: await one(a.first_frame),
      lastFrameImageMediaId: await one(a.last_frame),
      referenceImageMediaIds: await toMediaIds(a.references),
      sourceVideoMediaId: await one(a.source_video),
      audioReferenceMediaIds: await toMediaIds(a.audio_references),
      aspectRatio: a.aspect_ratio,
      experimentalSettings: a.experimental_settings,
      experimentalMediaInputs: a.experimental_media_inputs,
    }, 120000);
    return materialize(r, { label: a.prompt || 'video', outDir: a.out_dir, waitMs: 1200000 });
  }),
);

server.registerTool(
  'flow_generate_text',
  {
    title: 'Metin üret (Gemini)',
    description: 'Flow\'un metin modeliyle (Gemini) yanıt üretir. Görsel/video/ses dosyalarını girdi olarak verebilirsin.',
    inputSchema: {
      prompt: z.string(),
      system_instruction: z.string().optional(),
      thinking_level: z.enum(['low', 'medium', 'high']).optional(),
      images: z.array(z.string()).optional().describe('Yerel görsel dosya yolları.'),
      videos: z.array(z.string()).optional().describe('Yerel video dosya yolları.'),
      audios: z.array(z.string()).optional().describe('Yerel ses dosya yolları.'),
    },
  },
  wrap(async (a) => {
    const load = async (list) => (list && list.length ? Promise.all(list.map(async (p) => {
      const f = await readLocalFile(p);
      return { base64: f.base64, mimeType: f.mimeType };
    })) : undefined);
    const r = await flowCall('FLOW_GEN_TEXT', {
      prompt: a.prompt,
      systemInstruction: a.system_instruction,
      thinkingLevel: a.thinking_level,
      images: await load(a.images),
      videos: await load(a.videos),
      audios: await load(a.audios),
    }, 300000);
    return { text: r.text };
  }),
);

server.registerTool(
  'flow_decompose_layers',
  {
    title: 'Görseli katmanlara ayır',
    description: `Bir görseli saydam PNG katmanlarına ayırır (Flow imageLayers). Katmanlar dosyaya yazılır.${CREDITS}`,
    inputSchema: {
      image: z.string().describe('mediaId ya da yerel dosya yolu.'),
      prompt: z.string().optional(),
      collection_id: z.string().optional(),
      out_dir: outDirArg,
    },
  },
  wrap(async (a) => {
    const mediaId = await one(a.image, a.collection_id);
    const r = await flowCall('FLOW_DECOMPOSE_IMAGE_LAYERS', { mediaId, prompt: a.prompt, collectionId: a.collection_id }, 600000);
    const layers = [];
    let i = 0;
    for (const l of r.layers || []) layers.push(await materialize(l, { label: `layer-${i++}`, outDir: a.out_dir }));
    return { workflowId: r.workflowId, collectionId: r.collectionId, layers };
  }),
);

server.registerTool(
  'flow_generate_svg_layers',
  {
    title: 'Katmanlı SVG üret',
    description: `İstemden (ve isteğe bağlı temel görselden) katmanlı SVG üretir; SVG dosyaya yazılır.${CREDITS}`,
    inputSchema: {
      prompt: z.string(),
      aspect_ratio: z.string().optional(),
      base_image: z.string().optional().describe('mediaId ya da dosya yolu.'),
      references: mediaList,
      collection_id: z.string().optional(),
      out_dir: outDirArg,
    },
  },
  wrap(async (a) => {
    const c = a.collection_id;
    const r = await flowCall('FLOW_GENERATE_SVG_LAYERS', {
      prompt: a.prompt,
      aspectRatio: a.aspect_ratio,
      baseImageMediaId: await one(a.base_image, c),
      referenceImageMediaIds: await toMediaIds(a.references, c),
      collectionId: c,
    }, 600000);
    const svg = await writeMedia({ base64: Buffer.from(r.svgCode).toString('base64'), mimeType: 'image/svg+xml' }, { label: a.prompt, outDir: a.out_dir });
    return { ...svg, layerCount: (r.layers || []).length, layers: r.layers, previewImageUri: r.previewImageUri };
  }),
);

server.registerTool(
  'flow_upload',
  {
    title: 'Dosya yükle',
    description: 'Yerel dosyayı Flow\'a yükler ve mediaId döndürür. hidden=true (varsayılan) ise Kitaplık\'ta görünmez; görünür kayıt için flow_save kullan.',
    inputSchema: {
      file: z.string(),
      name: z.string().optional(),
      hidden: z.boolean().optional(),
      collection_id: z.string().optional(),
    },
  },
  wrap(async (a) => {
    const f = await readLocalFile(a.file);
    const r = await flowCall('FLOW_UPLOAD', { base64: f.base64, mimeType: f.mimeType, name: a.name || f.name, isHidden: a.hidden !== false, collectionId: a.collection_id }, 180000);
    return { mediaId: r.id };
  }),
);

server.registerTool(
  'flow_save',
  {
    title: 'Projeye kaydet',
    description: 'Yerel dosyayı Flow projesine görünür medya olarak kaydeder, mediaId döndürür.',
    inputSchema: { file: z.string(), name: z.string().optional(), collection_id: z.string().optional() },
  },
  wrap(async (a) => {
    const f = await readLocalFile(a.file);
    const r = await flowCall('FLOW_SAVE', { base64: f.base64, mimeType: f.mimeType, name: a.name || f.name, collectionId: a.collection_id }, 180000);
    return { mediaId: r.id };
  }),
);

server.registerTool(
  'flow_get_media',
  {
    title: 'Medyayı indir',
    description: 'Bir Flow mediaId\'sini yerel dosyaya yazar (base64 sohbete dökülmez).',
    inputSchema: { media_id: z.string(), label: z.string().optional(), out_dir: outDirArg },
  },
  wrap(async (a) => {
    const m = await fetchMedia(a.media_id);
    return { mediaId: a.media_id, ...(await writeMedia(m, { label: a.label || 'media', mediaId: a.media_id, outDir: a.out_dir })) };
  }),
);

server.registerTool(
  'flow_get_media_url',
  {
    title: 'Medya adresi',
    description: 'Bir mediaId için Flow\'un verdiği adresi döndürür.',
    inputSchema: { media_id: z.string() },
  },
  wrap(async (a) => flowCall('FLOW_MEDIA_GET_URL', { mediaId: a.media_id }, 60000)),
);

server.registerTool(
  'flow_collection',
  {
    title: 'Koleksiyon',
    description: 'Başlığa göre Flow koleksiyonu bulur ya da oluşturur; collectionId döndürür. Üretimleri gruplamak için.',
    inputSchema: { title: z.string(), create_new: z.boolean().optional() },
  },
  wrap(async (a) => flowCall(a.create_new ? 'FLOW_COLLECTION_CREATE' : 'FLOW_COLLECTION_GET_OR_CREATE', { title: a.title }, 60000)),
);

server.registerTool(
  'flow_pull_tool_source',
  {
    title: 'Araç kaynağını çek',
    description: 'Açık Flow aracının kaynak dosyalarını (React/TS, flow-sdk kullanan) yerel klasöre yazar. tool_url verilirse önce o aracı açar. Bu kodu inceleyip araçların kendi işlevlerini MCP\'ye taşıyabilirsin.',
    inputSchema: {
      tool_url: z.string().optional(),
      out_dir: z.string().optional().describe('Varsayılan: <çıktı klasörü>/tools/<toolId>'),
    },
  },
  wrap(async (a) => {
    if (a.tool_url) await ext('navigate', { url: a.tool_url }, 40000);
    let c = null;
    for (let i = 0; i < 40; i++) {
      c = await bridge('getCompile', {}, 5000).catch(() => null);
      if (c && (!a.tool_url || c.url.split('?')[0] === a.tool_url.split('?')[0])) break;
      c = null;
      await new Promise((r) => setTimeout(r, 500));
    }
    if (!c) throw new Error('Araç kaynağı yakalanamadı. Bir aracı açıp (flow_open) tekrar dene.');
    const toolId = (c.url.match(/\/tool\/([^/?#]+)/) || [])[1] || 'tool';
    const dir = a.out_dir || path.join(OUT_DIR, 'tools', toolId);
    for (const f of c.files) {
      const p = path.join(dir, f.path.replace(/^\/+/, ''));
      if (!p.startsWith(dir)) continue;
      await fsp.mkdir(path.dirname(p), { recursive: true });
      await fsp.writeFile(p, f.content);
    }
    return { dir, toolUrl: c.url, entryPoint: c.entryPoint, files: c.files.map((f) => f.path) };
  }),
);

server.registerTool(
  'flow_request',
  {
    title: 'Ham flow-sdk isteği',
    description: 'Doğrudan flow-sdk isteği gönderir (ör. FLOW_STORAGE_KEYS, FLOW_GEN_VIDEO_EXPERIMENTAL). payload flow-sdk biçimindedir. Uzun base64 yanıtları kısaltılır; medya için flow_get_media kullan.',
    inputSchema: {
      type: z.string().regex(/^FLOW_[A-Z_]+$/),
      payload: z.record(z.string(), z.any()).optional(),
      timeout_ms: z.number().optional(),
    },
  },
  wrap(async (a) => {
    const r = await flowCall(a.type, a.payload || {}, a.timeout_ms || 120000);
    return JSON.parse(JSON.stringify(r ?? null, (k, v) => (typeof v === 'string' && v.length > 2000 ? `${v.slice(0, 200)}…(${v.length} karakter)` : v)));
  }),
);

// ---------------------------------------------------------------- main

await connectTransport();
await server.connect(new StdioServerTransport());
// The MCP client owns our lifetime: exit when it closes stdin (peers re-elect a hub).
process.stdin.on('end', () => process.exit(0));
process.stdin.on('close', () => process.exit(0));
log(`MCP ready (${mode}), output: ${OUT_DIR}`);
