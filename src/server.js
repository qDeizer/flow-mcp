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
const flowCall = (type, payload, timeoutMs, upgrade) => bridge('call', { type, payload, ...(upgrade ? { upgrade } : {}) }, timeoutMs);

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
  let media = await flowCall('FLOW_MEDIA_GET_BASE64', { mediaId }, waitMs).catch(() => null);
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
const fail = (e) => ({ content: [{ type: 'text', text: `Hata: ${e && e.message ? e.message : e}` }], isError: true });
const wrap = (fn) => async (args) => {
  try {
    return ok(await fn(args || {}));
  } catch (e) {
    return fail(e);
  }
};

// ---------------------------------------------------------------- MCP tools

const server = new McpServer({ name: 'flow-mcp', version: '0.1.0' });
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
      hint: bridgeStatus.hasApplet ? 'Hazır.' : 'Bir Flow aracı açılmalı: flow_open ile bir araç adresi aç (…/project/<id>/tool/<id>).',
    };
  }),
);

server.registerTool(
  'flow_open',
  {
    title: 'Flow aracını aç',
    description: 'Chrome\'daki Flow sekmesini (yoksa yeni sekme) verilen adrese götürür. Köprünün çalışması için bir aracın (…/project/<projectId>/tool/<toolId>) açık olması gerekir. Araç kaynağını çekmek için de kullanılır.',
    inputSchema: {
      url: z.string().describe('flow.google.com adresi, ör. https://flow.google.com/project/<projectId>/tool/<toolId>'),
      focus: z.boolean().optional().describe('Sekmeyi öne getir (varsayılan true).'),
    },
  },
  wrap(async ({ url, focus }) => {
    if (!/^https:\/\/flow\.google\.com\//.test(url)) throw new Error('Yalnız https://flow.google.com/ adresleri.');
    const r = await ext('navigate', { url, focus }, 40000);
    for (let i = 0; i < 40; i++) {
      const s = await bridge('status', { tabId: r.tabId }, 5000).catch(() => null);
      if (s && s.hasApplet && s.appletUrl && s.appletUrl.split('?')[0] === url.split('?')[0]) return { ...r, bridge: s };
      await new Promise((res) => setTimeout(res, 500));
    }
    return { ...r, warning: 'Sayfa açıldı ama aracın köprüsü 20 sn içinde hazır olmadı; flow_status ile kontrol et.' };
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
    const r = await bridge('library', { type: action, payload: rest }, action === 'upscale' ? 180000 : 60000);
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
  wrap(async (a) => bridge('agent', { payload: a }, (a.timeout_ms || 180000) + 10000)),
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
