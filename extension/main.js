// Flow MCP Bridge — runs in the page's MAIN world on flow.google.com at document_start.
//
// Direct-service architecture (0.4+):
// - Hooks Flow's Angular inject function at document_start to capture the root
//   EnvironmentInjector (`INJ.env`), so all Flow services are reachable on any
//   flow.google.com page (even the home page https://flow.google.com/).
// - Loads Flow's lazy route modules (projects / project) in-memory on demand via
//   Flow's own module loader — zero URL navigation, zero /tool/ applet tab,
//   zero esbuild-wasm iframe.
// - Calls Flow's own root Angular services directly (ProjectTilesService,
//   MediaService, UrlSigner, ProjectMetaService, ImageService, VideoService,
//   Credits, Profile, Agent, etc.), passing `projectId` per request so multiple
//   projects and concurrent requests scale cleanly on a single Flow tab.
// - Never touches the DOM; discovers all internal symbols by content signatures.
// - Keeps the passive MessagePort hook only for legacy/escape-hatch tools
//   (`flow_pull_tool_source` and raw `flow_request`).
(() => {
  if (window.__flowMcpBridge) return;

  const REQ_EVENT = 'flow-mcp:req';
  const RES_EVENT = 'flow-mcp:res';
  const ID_BASE = 1_500_000_000;

  const nativePost = MessagePort.prototype.postMessage;
  const onmessageDesc = Object.getOwnPropertyDescriptor(MessagePort.prototype, 'onmessage');
  const fnToString = Function.prototype.toString;

  // ------------------------------------------------------------ root injector
  const INJ = { name: 'p', env: null, via: null, byToken: new Map() };
  try { INJ.name = localStorage.getItem('flowMcp.injectName') || 'p'; } catch {}
  const INJECT_SHAPE = /^function\s*\(a,b\)\s*\{return [\w$]+\(a,[\w$]+\(b\)\)\}$/;
  const isEnvInjector = (x) => !!x && typeof x === 'object' && typeof x.get === 'function' && x.scopes instanceof Set;
  function toEnvInjector(x, depth = 0) {
    if (!x || typeof x !== 'object' || depth > 3) return null;
    if (isEnvInjector(x)) return x;
    for (const v of Array.isArray(x) ? x : Object.values(x)) {
      if (v && typeof v === 'object' && (typeof v.get === 'function' || Array.isArray(v))) {
        const e = toEnvInjector(v, depth + 1);
        if (e) return e;
      }
    }
    return null;
  }
  function rootOf(env) {
    let e = env;
    while (e && !e.scopes.has('root') && isEnvInjector(e.parent)) e = e.parent;
    return e && e.scopes.has('root') ? e : env;
  }
  function captureInjector(r) {
    if (INJ.env || !r || typeof r !== 'object') return;
    if (isEnvInjector(r)) { INJ.env = rootOf(r); INJ.via = 'inject'; return; }
    for (const k of Object.keys(r)) {
      const v = r[k];
      if (v && v !== r && typeof v === 'object' && typeof v.get === 'function') {
        try {
          if (v.get(r.constructor) === r) {
            const e = toEnvInjector(v);
            if (e) { INJ.env = rootOf(e); INJ.via = 'service'; return; }
          }
        } catch {}
      }
    }
  }
  function hookNamespace(obj) {
    if (!obj || typeof obj !== 'object' || obj.__flowMcpHooked) return;
    Object.defineProperty(obj, '__flowMcpHooked', { value: true });
    let cur = obj[INJ.name];
    try {
      Object.defineProperty(obj, INJ.name, {
        configurable: true,
        enumerable: true,
        get() { return cur; },
        set(f) {
          if (typeof f === 'function' && !f.__flowMcp && INJECT_SHAPE.test(fnToString.call(f))) {
            const orig = f;
            cur = function (a, b) {
              const r = orig.call(this, a, b);
              if (!INJ.env) captureInjector(r);
              if (typeof a === 'function' && r && typeof r === 'object' && !INJ.byToken.has(a)) INJ.byToken.set(a, r);
              return r;
            };
            cur.__flowMcp = true;
          } else cur = f;
        },
      });
    } catch {}
  }
  (() => {
    const NS = 'default_AiSandboxAngularFrontend';
    if (window[NS]) return hookNamespace(window[NS]);
    let held;
    try {
      Object.defineProperty(window, NS, {
        configurable: true,
        enumerable: true,
        get() { return held; },
        set(v) {
          held = v;
          hookNamespace(v);
          Object.defineProperty(window, NS, { value: v, writable: true, configurable: true, enumerable: true });
        },
      });
    } catch {}
  })();

  // -------------------------------------- passive MessagePort hook (optional)
  // Kept only for flow_pull_tool_source (captures applet compile sources) and
  // the raw flow_request escape hatch. Normal MCP tools do not use this.
  const hostPorts = [];
  const pending = new Map();
  let nextId = ID_BASE;
  let lastCompile = null;

  function isAppletHostHandler(h) {
    try { return fnToString.call(h).includes('FLOW_CANCEL'); } catch { return false; }
  }

  Object.defineProperty(MessagePort.prototype, 'onmessage', {
    configurable: true,
    enumerable: true,
    get() { return onmessageDesc.get.call(this); },
    set(h) {
      if (typeof h === 'function' && isAppletHostHandler(h)) {
        hostPorts.push({ port: this, handler: h, at: Date.now(), url: location.href });
        if (hostPorts.length > 8) hostPorts.shift();
      }
      return onmessageDesc.set.call(this, h);
    },
  });

  MessagePort.prototype.postMessage = function (data, ...rest) {
    try {
      if (data && typeof data === 'object') {
        if (data.type === 'compile' && Array.isArray(data.files)) {
          lastCompile = {
            url: location.href,
            entryPoint: data.entryPoint || 'App.tsx',
            files: data.files.map((f) => ({ path: f.path, content: f.content })),
            at: Date.now(),
          };
        } else if (typeof data.id === 'number' && pending.has(data.id)) {
          const p = pending.get(data.id);
          pending.delete(data.id);
          clearTimeout(p.timer);
          if (data.error !== undefined) p.reject(new Error(String(data.error)));
          else p.resolve(data.payload);
          return;
        }
      }
    } catch {}
    return nativePost.call(this, data, ...rest);
  };

  function activeHost() {
    return hostPorts.length ? hostPorts[hostPorts.length - 1] : null;
  }

  function callApplet(type, payload, timeoutMs) {
    const host = activeHost();
    if (!host) return Promise.reject(new Error('NO_APPLET: Bu ham FLOW_* isteği için açık bir araç (tool) sekmesi yok.'));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        try { host.handler.call(host.port, new MessageEvent('message', { data: { type: 'FLOW_CANCEL', id } })); } catch {}
        reject(new Error(`TIMEOUT: ${type} ${timeoutMs} ms içinde yanıt vermedi.`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        host.handler.call(host.port, new MessageEvent('message', { data: { type, id, payload: payload || {} } }));
      } catch (e) {
        clearTimeout(timer);
        pending.delete(id);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  // ----------------------------------------- chunk cache & in-memory modules
  const deep = { state: null, chunks: 0, loadedMods: new Set(), scopedCache: new Map(), extraMuts: null };
  const chunkCache = new Map(); // url -> text
  const VIDEO_RES = { '360p': 4, '720p': 1, '1080p': 2, '4k': 3 };

  async function loadFlowSource() {
    const urls = [...new Set(
      performance.getEntriesByType('resource')
        .map((e) => e.name)
        .filter((u) => /gstatic\.com\/_\/mss\/boq-[^/]+\/_\/js\//.test(u)),
    )];
    const missing = urls.filter((u) => !chunkCache.has(u));
    if (missing.length) {
      await Promise.all(missing.map(async (u) => {
        try {
          const txt = await fetch(u).then((r) => r.text());
          if (txt) chunkCache.set(u, txt);
        } catch {}
      }));
    }
    return urls.map((u) => chunkCache.get(u) || '').join('');
  }

  function findNamespace() {
    for (const k of Object.keys(window)) {
      if (/^default_\w+Frontend$/.test(k) && window[k] && typeof window[k] === 'object') return window[k];
    }
    return null;
  }

  /** Load Flow's lazy route module(s) in-memory without changing the tab URL. */
  async function ensureModules(need = 'project') {
    let st = await deepInit();
    const ns = findNamespace();
    if (!ns || !st.modules || !st.modules.loader) return st;
    const loader = ns[st.modules.loader];
    if (typeof loader !== 'function') return st;
    const targets = [];
    if ((need === 'projects' || need === 'all') && st.modules.projects) targets.push(['projects', st.modules.projects]);
    if ((need === 'project' || need === 'all') && st.modules.project) targets.push(['project', st.modules.project]);
    if (need === 'tool' && st.modules.tool) targets.push(['tool', st.modules.tool]);
    let loadedAny = false;
    for (const [label, modId] of targets) {
      if (deep.loadedMods.has(label)) continue;
      try {
        await loader(modId);
        deep.loadedMods.add(label);
        loadedAny = true;
      } catch {}
    }
    if (loadedAny) st = await deepInit(true);
    return st;
  }

  async function deepInit(force = false) {
    const curUrls = performance.getEntriesByType('resource')
      .filter((e) => /gstatic\.com\/_\/mss\/boq-[^/]+\/_\/js\//.test(e.name)).length;
    if (!force && deep.state && deep.state.ok && curUrls === deep.chunks) return deep.state;
    const st = { ok: false, at: Date.now() };
    deep.state = st;
    try {
      const ns = findNamespace();
      if (!ns) throw new Error('namespace yok');
      const src = await loadFlowSource();
      deep.chunks = chunkCache.size;
      if (!src) throw new Error('Flow kaynağı okunamadı');
      const esc = (x) => x.replace(/\$/g, '\\$');

      // Route table: module loader + lazy module IDs (always present in base bundle).
      const mProjList = src.match(/path:"projects",[\w$]+:\(\)=>\(0,_\.([\w$]+)\)\("([\w$]+)"\)/);
      const mProject = src.match(/path:"project\/:projectId",[\w$]+:\(\)=>\(0,_\.([\w$]+)\)\("([\w$]+)"\)\.then\(\(\)=>_\.([\w$]+)\)/);
      const mTool = src.match(/path:"tool\/:appletId",[\w$]+:\(\)=>\(0,_\.([\w$]+)\)\("([\w$]+)"\)/);
      st.modules = {
        loader: (mProject && mProject[1]) || (mProjList && mProjList[1]) || null,
        projects: mProjList ? mProjList[2] : null,
        project: mProject ? mProject[2] : null,
        tool: mTool ? mTool[2] : null,
        shellComp: mProject && typeof ns[mProject[3]] === 'function' ? ns[mProject[3]] : null,
      };

      // Inject function name (cached for next page load's early document_start hook).
      const ij = src.match(/_\.([\w$]+)=function\(a,b\)\{return ([\w$]+)\(a,([\w$]+)\(b\)\)\};\3=function\(a\)\{return typeof a==="undefined"\|\|typeof a==="number"\?a:0\|\(a\.optional&&8\)/);
      if (ij) { st.injectName = ij[1]; try { localStorage.setItem('flowMcp.injectName', ij[1]); } catch {} }
      const INJN = (ij && ij[1]) || INJ.name || 'p';

      const classAround = (marker) => {
        const i = src.indexOf(marker);
        if (i < 0) return null;
        const k = src.lastIndexOf('=class{constructor(){', i);
        if (k < 0) return null;
        const m = src.slice(Math.max(0, k - 24), k).match(/_\.([\w$]+)$/);
        return m && typeof ns[m[1]] === 'function' ? ns[m[1]] : null;
      };
      const classWith = (marker) => Object.values(ns).find((v) => {
        try { if (typeof v !== 'function') return false; const t = fnToString.call(v); return t.startsWith('class') && t.includes(marker); } catch { return false; }
      }) || classAround(marker);

      // Core direct services (root-provided in Flow).
      const mTiles = src.match(/_\.([\w$]+)=class\{constructor\(\)\{[\s\S]{0,2200}?queryKey\(a\)\{return\["PROJECT_TILES",a\]\}/);
      const mZm = src.match(/queryKey\(a\)\{return\["PROJECT_TILES",a\]\}[\s\S]{0,160}?([\w$]+)\(a,b\)\{var c=this;return _\.[\w$]+\(function\*\(\)\{switch\(b\.type\)\{case "create_collection":/);
      const mTilesQ = src.match(/_\.([\w$]+)=function\(a,b\)\{var c=b\(\),d=a\.[\w$]+\.[\w$]+\(\)[\s\S]{0,160}?queryKey:a\.queryKey\(c\)/);
      const mMedia = src.match(/_\.([\w$]+)=class\{constructor\(\)\{[\s\S]{0,650}?queryKey:\["MEDIA",c\]/);
      const mSignCls = src.match(/_\.([\w$]+)=class\{constructor\(\)\{[\s\S]{0,450}?this\.[\w$]+=_\.[\w$]+\(new Set\)\}\};_\.\1\.[\w$]+=function/);
      const mProjMeta = src.match(/_\.([\w$]+)=class\{constructor\(\)\{[\s\S]{0,750}?tools\/PINHOLE\/projects\/\$\{c\}/);
      const mProjMetaKey = src.match(/queryKey:_\.([\w$]+)\(a\(\)\)[\s\S]{0,350}?tools\/PINHOLE\/projects\/\$\{c\}/);
      const mProjMetaMut = src.match(/_\.([\w$]+)=function\(a,\{[\w$]+:b,[\w$]+:c\}\)\{return _\.([\w$]+)\(\(\)=>\(\{enabled:!!b\(\),[\s\S]{0,100}?mutationKey:\["MUTATE_PROJECT",b\(\)\],mutationFn:d=>a\.([\w$]+)\(b\(\),d\)/);
      const mUpImg = src.match(/_\.([\w$]+)=function\(a\)\{return _\.([\w$]+)\(\(\)=>\(\{mutationKey:\["UPLOAD_IMAGE"\],retry:!1/);
      const mImgSvc = src.match(/_\.([\w$]+)=class\{constructor\(\)\{[\s\S]{0,550}?\}[\w$]+\(a\)\{return [\w$]+\(this\.[\w$]+,\(\)=>[\w$]+\(this,a\)\)\}\};_\.\1\.[\w$]+=function/);
      const mModelCfg = src.match(/([\w$]+)=\["MODEL_CONFIG"\][\s\S]{0,5000}?_\.([\w$]+)=class\{constructor\(\)\{[\s\S]{0,350}?queryKey:\1/);
      const mUserSet = src.match(/([\w$]+)=\["USER_SETTINGS"\][\s\S]{0,2000}?_\.([\w$]+)=class\{constructor\(\)\{[\s\S]{0,600}?queryKey:\1/);
      const idName = Object.keys(ns).find((k) => {
        try { const s = fnToString.call(ns[k]); return typeof ns[k] === 'function' && s.includes('return{seed:') && s.includes('id:yield'); } catch { return false; }
      });
      const mToPrompt = src.match(/_\.([\w$]+)=function\(a\)\{return\{[\w$]+:\[\{type:"text",content:a\}\]\}\}/);
      const mToAR = src.match(/_\.([\w$]+)=function\(a,b\)\{b=b!=null\?b:_\.[\w$]+\.[\w$]+;if\(!a\)return b;var c,d;return\(d=\(c=_\.([\w$]+)\[a\]\)!=null\?c:_\.\2\[a\.toUpperCase\(\)\]\)!=null\?d:b\}/);
      const mARNum = src.match(/_\.([\w$]+)=function\(a\)\{switch\(a\)\{case _\.[\w$]+\.[\w$]+:return 14;case _\.[\w$]+\.[\w$]+:return 12;/);
      const mFailed = src.match(/_\.([\w$]+)=function\(a\)\{switch\(_\.([\w$]+)\(a\)\)\{case 4:case 7:case 5:return!0/);
      const mMediaErr = src.match(/_\.([\w$]+)=function\(a\)\{var b,c;a=\(b=_\.[\w$]+\(a\)\)==null\?void 0:\(c=_\.[\w$]+\(b\)\)==null\?void 0:_\.[\w$]+\(c,_\.[\w$]+,2\);return _\.[\w$]+\(a\)\|\|\(a==null\?void 0:a\.[\w$]+\(\)\)\}/);
      const mMediaUrl = src.match(/_\.([\w$]+)=function\(a\)\{var b=_\.([\w$]+)\(a\);switch\(b\)\{case 7:switch/);
      const mSignDl = src.match(/_\.([\w$]+)=function\(a,b\)\{if\(!_\.[\w$]+\(a,b\)\)return b;a=_\.[\w$]+\(a,b\);return _\.[\w$]+\(_\.[\w$]+\(\{url:a,options:"d"\}\)\)\}/);
      const mSignImg = src.match(/_\.([\w$]+)=function\(a,\{[\w$]+:b,[\w$]+:c\}\)\{if\(!_\.[\w$]+\(a,b\)\)return b;[\s\S]{0,120}?options:`mm,/);
      const mSignVid = src.match(/_\.([\w$]+)=function\(a,b\)\{if\(!_\.[\w$]+\(a,b\)\)return b;a=_\.[\w$]+\(a,b\);return _\.[\w$]+\(_\.[\w$]+\(\{url:a,options:"s0"\}\)\)\}/);
      const mElemRef = src.match(/_\.([\w$]+)=class\{constructor\(a\)\{this\.[\w$]+=a\}\};_\.\1\.[\w$]+=function\(\)\{return [\w$]+\(/);
      const mProvKeys = src.match(/"flow-project-shell"[\s\S]{0,1000}?\{([\w$]+):_\.[\w$]+,([\w$]+):!0\}/);
      const mQcGet = src.match(/_\.([\w$]+)=function\(a,b\)\{b=_\.[\w$]+\(a,\{queryKey:b\}\);var c;return\(c=a\.queryCache\.get\(b\.queryHash\)\)==null\?void 0:c\.state\.data\}/);
      const mQcSet = src.match(/_\.([\w$]+)=function\(a,b,c,d\)\{b=_\.[\w$]+\(a,\{queryKey:b\}\);[\s\S]{0,140}?a\.queryCache\.build\(a,b\)\.setData\(c/);

      st.core = {
        tilesSvc: mTiles && typeof ns[mTiles[1]] === 'function' ? ns[mTiles[1]] : null,
        tilesMethod: mZm ? mZm[1] : null,
        tilesQuery: mTilesQ && typeof ns[mTilesQ[1]] === 'function' ? ns[mTilesQ[1]] : null,
        mediaSvc: mMedia && typeof ns[mMedia[1]] === 'function' ? ns[mMedia[1]] : null,
        urlSigner: mSignCls && typeof ns[mSignCls[1]] === 'function' ? ns[mSignCls[1]] : null,
        projectMetaSvc: mProjMeta && typeof ns[mProjMeta[1]] === 'function' ? ns[mProjMeta[1]] : null,
        projectMetaKey: mProjMetaKey && typeof ns[mProjMetaKey[1]] === 'function' ? ns[mProjMetaKey[1]] : null,
        projectMetaMut: mProjMetaMut ? mProjMetaMut[1] : null,
        projectMetaWrap: mProjMetaMut ? mProjMetaMut[2] : null,
        projectMetaMethod: mProjMetaMut ? mProjMetaMut[3] : null,
        imageSvc: mImgSvc && typeof ns[mImgSvc[1]] === 'function' ? ns[mImgSvc[1]] : null,
        uploadImgFn: mUpImg ? mUpImg[1] : null,
        uploadImgWrap: mUpImg ? mUpImg[2] : null,
        modelConfigSvc: mModelCfg && typeof ns[mModelCfg[2]] === 'function' ? ns[mModelCfg[2]] : null,
        userSettingsSvc: mUserSet && typeof ns[mUserSet[2]] === 'function' ? ns[mUserSet[2]] : null,
        newId: idName && typeof ns[idName] === 'function' ? ns[idName] : null,
        toPrompt: mToPrompt && typeof ns[mToPrompt[1]] === 'function' ? ns[mToPrompt[1]] : null,
        toAspectRatio: mToAR && typeof ns[mToAR[1]] === 'function' ? ns[mToAR[1]] : null,
        aspectMap: mToAR && ns[mToAR[2]] ? ns[mToAR[2]] : null,
        aspectToEnum: mARNum && typeof ns[mARNum[1]] === 'function' ? ns[mARNum[1]] : null,
        mediaFailed: mFailed && typeof ns[mFailed[1]] === 'function' ? ns[mFailed[1]] : null,
        mediaStatus: mFailed && typeof ns[mFailed[2]] === 'function' ? ns[mFailed[2]] : null,
        mediaErr: mMediaErr && typeof ns[mMediaErr[1]] === 'function' ? ns[mMediaErr[1]] : null,
        mediaRawUrl: mMediaUrl && typeof ns[mMediaUrl[1]] === 'function' ? ns[mMediaUrl[1]] : null,
        mediaKind: mMediaUrl && typeof ns[mMediaUrl[2]] === 'function' ? ns[mMediaUrl[2]] : null,
        signDownload: mSignDl && typeof ns[mSignDl[1]] === 'function' ? ns[mSignDl[1]] : null,
        signImage: mSignImg && typeof ns[mSignImg[1]] === 'function' ? ns[mSignImg[1]] : null,
        signVideo: mSignVid && typeof ns[mSignVid[1]] === 'function' ? ns[mSignVid[1]] : null,
        elementRefCls: mElemRef && typeof ns[mElemRef[1]] === 'function' ? ns[mElemRef[1]] : null,
        provideKey: mProvKeys ? mProvKeys[1] : null,
        useValueKey: mProvKeys ? mProvKeys[2] : null,
        qcGet: mQcGet && typeof ns[mQcGet[1]] === 'function' ? ns[mQcGet[1]] : null,
        qcSet: mQcSet && typeof ns[mQcSet[1]] === 'function' ? ns[mQcSet[1]] : null,
      };
      deep.newId = st.core.newId;

      // Field names for direct image / video / upload / text / decompose / svg mutations.
      const mThink = src.match(/thinkingLevel:a\.([\w$]+)[,}]/);
      const mImgF = src.match(/\{oa:[\w$]+,\s*([\w$]+):_\.[\w$]+\([\w$]+\),\s*aspectRatio:[\w$]+,\s*imageModelFamilyId:[\w$]+\(\{payload:[\w$]+,\s*key:"modelDisplayName"\}\),\s*imageResolution:"1k",\s*references:[\w$]+,\s*count:1,\s*submittedAt:new Date,\s*destination:[\w$]+\?\{([\w$]+):[\w$]+\}:void 0/);
      const mImgM = src.match(/\{type:"generate_image",\s*inputs:[\w$]+,\s*([\w$]+):\[[\w$]+\],\s*([\w$]+):\[[\w$]+\],\s*([\w$]+):[\w$]+\}/);
      const mVidF = src.match(/videoModelFamilyId:[\w$]+\(\{payload:[\w$]+,\s*key:"modelDisplayName"\}\),\s*firstFrame:[\w$]+,\s*([\w$]+):[\w$]+,\s*references:[\w$]+\([\w$]+\),\s*count:1,\s*destination:[\w$]+\?\{([\w$]+):[\w$]+\}:void 0,\s*duration:[\w$]+==="extend"\?void 0:[\w$]+,\s*([\w$]+):[\w$]+==="extend"\?[\w$]+:void 0/);
      const mVidExp = src.match(/submittedAt:new Date,\s*[\w$]+:[\w$]+\([\w$]+\),\s*([\w$]+):!0,\s*([\w$]+):[\w$]+\(\{payload:[\w$]+,\s*key:"experimentalSettings"\}\),\s*([\w$]+):[\w$]+\(\{payload:[\w$]+,\s*key:"experimentalMediaInputs"\}\)/);
      const mVidOut = src.match(/[\w$]+\.type==="generate_videos"\?\([\w$]+=\([\w$]+=\([\w$]+=[\w$]+\.([\w$]+)\[0\]\)/);
      st.gen = {
        thinkKey: mThink ? mThink[1] : null,
        promptKey: mImgF ? mImgF[1] : null,
        collKey: (mImgF && mImgF[2]) || (mVidF && mVidF[2]) || null,
        zpKey: mImgM ? mImgM[1] : null,
        pnKey: mImgM ? mImgM[2] : null,
        wfKey: mImgM ? mImgM[3] : null,
        lastFrameKey: mVidF ? mVidF[1] : null,
        extDurKey: mVidF ? mVidF[3] : null,
        vidOutKey: mVidOut ? mVidOut[1] : null,
        expFlagKey: mVidExp ? mVidExp[1] : null,
        expSettingsKey: mVidExp ? mVidExp[2] : null,
        expMediaKey: mVidExp ? mVidExp[3] : null,
      };

      const mUpHid = src.match(/\{oa:[\w$]+,\s*mimeType:[\w$]+,\s*([\w$]+):[\w$]+,\s*([\w$]+):[\w$]+,\s*isHidden:!0,\s*([\w$]+):!1,\s*([\w$]+):[\w$]+\.seed,\s*([\w$]+):[\w$]+\.seed,\s*source:"APPLET",\s*([\w$]+):[\w$]+,\s*aspectRatio:[\w$]+,\s*fileName:[\w$]+\}/);
      const mUpImgM = src.match(/\{type:"upload_image",\s*oa:[\w$]+,\s*([\w$]+):[\w$]+,\s*([\w$]+):[\w$]+,\s*mimeType:[\w$]+,\s*fileName:[\w$]+,\s*aspectRatio:[\w$]+,\s*([\w$]+):[\w$]+,\s*([\w$]+):[\w$]+,\s*([\w$]+):[\w$]+,\s*([\w$]+):new Date,\s*source:"APPLET",\s*([\w$]+):[\w$]+\}/);
      const mUpVidM = src.match(/\{type:"upload_video",\s*oa:[\w$]+,\s*([\w$]+):[\w$]+,\s*([\w$]+):[\w$]+,\s*mimeType:[\w$]+,\s*fileName:[\w$]+,\s*aspectRatio:[\w$]+,\s*([\w$]+):[\w$]+,\s*([\w$]+):[\w$]+,\s*([\w$]+):new Date,\s*source:"APPLET",\s*([\w$]+):[\w$]+,\s*([\w$]+):[\w$]+\}/);
      st.upload = {
        hidden: mUpHid ? { bytes: mUpHid[1], coll: mUpHid[2], rj: mUpHid[3], uj: mUpHid[4], nr: mUpHid[5], dims: mUpHid[6] } : null,
        image: mUpImgM ? { wg: mUpImgM[1], jj: mUpImgM[2], eq: mUpImgM[3], coll: mUpImgM[4], fp: mUpImgM[5], oc: mUpImgM[6], dims: mUpImgM[7] } : null,
        video: mUpVidM ? { wg: mUpVidM[1], jj: mUpVidM[2], eq: mUpVidM[3], fp: mUpVidM[4], oc: mUpVidM[5], dims: mUpVidM[6], qf: mUpVidM[7] } : null,
      };

      const mText = src.match(/\{prompt:[\w$]+,\s*([\w$]+):[\w$]+,\s*([\w$]+):[\w$]+,\s*images:[\w$]+,\s*([\w$]+):[\w$]+,\s*([\w$]+):[\w$]+,\s*[\w$]+:/);
      const mDecomp = src.match(/\{mediaId:[\w$]+,\s*prompt:[\w$]+,\s*oa:[\w$]+,\s*([\w$]+):[\w$]+,\s*[\w$]+:[\w$]+\([\w$]+\),\s*([\w$]+):[\w$]+\.seed\}/);
      const mSvg = src.match(/\{prompt:[\w$]+,\s*([\w$]+):[\w$]+,\s*([\w$]+):[\w$]+,\s*([\w$]+):[\w$]+\.length>0\?[\w$]+:void 0,\s*oa:[\w$]+,\s*([\w$]+):[\w$]+/);
      st.extra = {
        text: mText ? { sys: mText[1], think: mText[2], vid: mText[3], aud: mText[4] } : null,
        decomp: mDecomp ? { coll: mDecomp[1], seed: mDecomp[2] } : null,
        svg: mSvg ? { ar: mSvg[1], base: mSvg[2], refs: mSvg[3], coll: mSvg[4] } : null,
      };

      // Library & edit signatures (all work directly on QN + projectId).
      const em = src.match(/find\(g=>g\.id===c\.([\w$]+)\),f=c\.([\w$]+);switch\(f\.type\)\{case "set_favorited":return [\w$]+\(a,b,e,f\.([\w$]+)\);case "set_trashed":return [\w$]+\(a,b,e,f\.([\w$]+),f\.([\w$]+),f\.([\w$]+)\);case "set_display_name":return [\w$]+\(a,b,e,f\.displayName\);[\s\S]{0,200}?case "set_parent_collection_id":return [\w$]+\(a,b,e,f\.([\w$]+)\)/);
      if (em) st.lib = { id: em[1], sub: em[2], fav: em[3], trash: em[4], at: em[5], mode: em[6], coll: em[7] };
      const mCollOut = src.match(/c\.type!==\s*"create_collection"\)throw Error\("[^"]+"\);return\{collectionId:c\.([\w$]+)\.id/);
      if (mCollOut) st.collOut = mCollOut[1];
      const ce = src.match(/\{oa:b,([\w$]+):c\.\1,displayName:c\.displayName,[\w$]+:c\.[\w$]+,[\w$]+:c\.[\w$]+,[\w$]+:c\.[\w$]+\}\);if\(c\.\1===2\)/);
      if (ce) st.entityKind = ce[1];
      const sc = src.match(/\.[\w$]+\(`projects\/\$\{a\}`\);m=_\.[\w$]+\(m,2,b\.([\w$]+)\);m=_\.[\w$]+\(m,3,b\.([\w$]+)\)/);
      const as = src.match(/k=_\.[\w$]+\(k,1,b\);k=_\.[\w$]+\(k,2,c\.([\w$]+)\);k=_\.[\w$]+\(k,3,c\.([\w$]+)\);k=_\.[\w$]+\(k,4,c\.position\)/);
      const en = src.match(/var c=b\.oa,d=b\.mutation,e=d\.([\w$]+),f=d\.([\w$]+),[\s\S]{0,400}?d\.mediaId\);[\s\S]{0,120}?m=_\.[\w$]+\(m,10,d\.([\w$]+)\.seed\);m=_\.[\w$]+\(m,11,d\.([\w$]+)\.seed\)/);
      const so = src.match(/case "create_scene":return [\w$]+\(a,\[[\w$]+\(\{id:b\.([\w$]+)\.id,[\w$]+:b\.[\w$]+,aspectRatio:b\.aspectRatio,([\w$]+):b\.\2\}\)\]\)/);
      const kindFn = (k) => { const x = src.match(new RegExp('_\\.[\\w$]+\\([\\w$]+,_\\.([\\w$]+),"Tile is not a ' + k + ' tile"\\)')); return x && typeof ns[x[1]] === 'function' ? ns[x[1]] : null; };
      st.kindFns = { scene: kindFn('scene'), character: kindFn('character'), video: kindFn('video') };
      if (sc && so) st.scene = { workflows: sc[1], coll: sc[2], newId: so[1], at: so[2] };
      if (as) st.addScene = { scene: as[1], workflows: as[2] };
      if (en) st.entityMedia = { entity: en[1], slot: en[2], a: en[3], b: en[4] };

      const up = src.match(/([\w$]+)=function\(a\)\{return _\.[\w$]+\(\(\)=>\(\{mutationKey:\["UPSAMPLE_IMAGE"\]/);
      if (up) {
        const pm = src.match(new RegExp('this\\.([\\w$]+)=' + esc(up[1]) + '\\(this\\.[\\w$]+\\)'));
        if (pm) {
          const k = src.lastIndexOf('=class{constructor(){', pm.index);
          const cm = src.slice(Math.max(0, k - 16), k).match(/_\.([\w$]+)$/);
          if (cm && typeof ns[cm[1]] === 'function') st.upscale = { cls: ns[cm[1]], prop: pm[1] };
        }
      }
      const uvf = src.match(/([\w$]+)=function\(\)\{var a=_\.[\w$]+\(_\.[\w$]+\),b=a\.[\w$]+\.[\w$]+\(\);return\{[\w$]+:[\s\S]{0,120}?mutationKey:\["UPSAMPLE_VIDEO"\]/);
      if (uvf) {
        const pm = src.match(new RegExp('this\\.([\\w$]+)=' + esc(uvf[1]) + '\\(\\)'));
        if (pm) {
          const k = src.lastIndexOf('=class{constructor(){', pm.index);
          const cm = src.slice(Math.max(0, k - 16), k).match(/_\.([\w$]+)$/);
          if (cm && typeof ns[cm[1]] === 'function') st.upscaleVideo = { cls: ns[cm[1]], prop: pm[1] };
        }
      }
      const tr = src.match(/c=_\.[\w$]+\(a,b\.mediaId\);var d=c\.[\w$]+;b\.([\w$]+)!==void 0&&\(d=b\.\1===null\?void 0:b\.\1\);var e=c\.[\w$]+;b\.([\w$]+)!==void 0/);
      if (tr) st.trim = { start: tr[1], end: tr[2] };
      const th = src.match(/a\.([\w$]+)\.mutate\(\{type:"set_project_thumbnail",([\w$]+):\(f=[\w$]+\(b\)\)!=null\?f:"",([\w$]+):!1\}\)/);
      if (th) st.thumb = { store: th[1], media: th[2], flag: th[3] };
      const fr = src.match(/\{oa:c\.oa,([\w$]+):c\.\1,([\w$]+):c\.\2,[\w$]+:c\.([\w$]+)\.seed,[\w$]+:c\.([\w$]+)\.seed,([\w$]+):c\.\5,aspectRatio:c\.aspectRatio,fileName:c\.displayName\}/);
      if (fr) st.frame = { video: fr[1], at: fr[2], a: fr[3], b: fr[4], dims: fr[5] };
      const cr = src.match(/[\w$]+\(a,\{oa:b,workflowId:c\.workflowId,[\w$]+:new Date\}\);_\.[\w$]+\(a,b,c\);let d=\(yield a\.[\w$]+\.mf\(\{mediaId:c\.([\w$]+),[\w$]+:1,([\w$]+):c\.\2,[\w$]+:c\.([\w$]+)\.seed\}\)\)/);
      if (cr) st.crop = { media: cr[1], rect: cr[2], id: cr[3] };

      // Account & Projects & Tools.
      st.creditsClass = classWith('queryKey:["CREDITS"]');
      st.profileClass = classWith('queryKey:["USER_PROFILE"]');
      const cp = src.match(/_\.([\w$]+)=function\(a\)\{return _\.([\w$]+)\(\(\)=>\(\{enabled:!0,mutationKey:\["CREATE_PROJECT"\]/);
      if (cp) {
        const owner = src.match(new RegExp('this\\.([\\w$]+)=_\\.[\\w$]+\\(_\\.([\\w$]+)\\);[^{}]{0,160}?this\\.[\\w$]+=_\\.' + esc(cp[1]) + '\\(this\\.\\1\\)'));
        if (owner && typeof ns[owner[2]] === 'function') st.projects = { create: cp[1], wrapMutation: cp[2], svc: ns[owner[2]] };
      }
      const pl = src.match(/_\.([\w$]+)=function\(a,b\)\{return\(\)=>\{var c=b\(\);return\{queryKey:c!==void 0\?\["PROJECTS",c\]:_\.[\w$]+,queryFn:\(\{([\w$]+):d\}\)=>/);
      if (pl && st.projects) Object.assign(st.projects, { list: pl[1], pageKey: pl[2] });
      const ap = src.match(/_\.([\w$]+)=function\(a\)\{return _\.([\w$]+)\(\(\)=>\(\{queryKey:\["APPLETS"\],staleTime:[\w.]+,queryFn:/);
      if (ap) {
        const owner = src.match(new RegExp('this\\.([\\w$]+)=_\\.[\\w$]+\\(_\\.([\\w$]+)\\);[\\s\\S]{0,600}?this\\.[\\w$]+=_\\.' + esc(ap[1]) + '\\(this\\.\\1\\)'));
        if (owner && typeof ns[owner[2]] === 'function') st.applets = { fn: ap[1], wrapQuery: ap[2], svc: ns[owner[2]] };
      }

      // Errors: failed-media builder, code extractor, code table and message function.
      const fm = src.match(/_\.([\w$]+)\(\{mediaId:[\w$.]+,workflowId:[\w$]+,inputs:[\w$.]+,ng:_\.([\w$]+)\([\w$]+\)\}\)/);
      const yr = src.match(/_\.([\w$]+)=\{PUBLIC_ERROR_UNSPECIFIED:0,/);
      const di = src.match(/_\.([\w$]+)=function\(a,b,c\)\{return _\.[\w$]+\(\{[\w$]+:a,source:b,[\w$]+:c\}\)\.message\}/);
      const srcTok = src.match(/case "FLOW_GEN_IMAGE":case "FLOW_DECOMPOSE_IMAGE_LAYERS":case "FLOW_GENERATE_SVG_LAYERS":case "FLOW_GET_LAYERED_SVG":var v=_\.([\w$]+);break b;case "FLOW_GEN_VIDEO":case "FLOW_GEN_VIDEO_EXPERIMENTAL":v=_\.([\w$]+)/);
      st.errors = {
        table: yr && ns[yr[1]] && typeof ns[yr[1]] === 'object' ? ns[yr[1]] : null,
        message: di && typeof ns[di[1]] === 'function' ? ns[di[1]] : null,
        extract: fm && typeof ns[fm[2]] === 'function' ? ns[fm[2]] : null,
        imageSource: srcTok ? ns[srcTok[1]] : undefined,
        videoSource: srcTok ? ns[srcTok[2]] : undefined,
      };
      if (fm) installErrorHooks(ns, fm[1], fm[2]);

      st.ok = true;
    } catch (e) {
      st.reason = String(e && e.message ? e.message : e);
    }
    return st;
  }

  // ------------------------------------------------------------------ errors
  const errs = { failures: new Map(), recent: [] };
  function installErrorHooks(ns, failName, extractName) {
    const fb = ns[failName];
    if (typeof fb === 'function' && !fb.__flowMcp) {
      const w = function (a) {
        try {
          if (a && a.mediaId) {
            errs.failures.set(a.mediaId, { code: a.ng || null, at: Date.now() });
            if (errs.failures.size > 200) errs.failures.delete(errs.failures.keys().next().value);
          }
        } catch {}
        return fb.apply(this, arguments);
      };
      w.__flowMcp = true;
      ns[failName] = w;
    }
    const xr = ns[extractName];
    if (typeof xr === 'function' && !xr.__flowMcp) {
      const w = function () {
        const r = xr.apply(this, arguments);
        try {
          if (typeof r === 'string' && r) {
            errs.recent.push({ code: r, at: Date.now() });
            if (errs.recent.length > 50) errs.recent.shift();
          }
        } catch {}
        return r;
      };
      w.__flowMcp = true;
      ns[extractName] = w;
    }
  }

  const CATEGORY_RULES = [
    ['quota', /QUOTA|CONCURRENT_LIMIT|CREDIT|PUBLISH_TIME_LIMIT/],
    ['plan', /MODEL_ACCESS_DENIED|ACCOUNT_INELIGIBLE|ROLE_NOT_GRANTED|ENTERPRISE_NOT_ENABLED|NOT_ALLOWLISTED|IAM_POLICY_DENIED|ADMIN_DISABLED/],
    ['account', /USER_BANNED|USER_MINOR|REGION_DISALLOWED|ACKNOWLEDGEMENT_REQUIRED/],
    ['policy', /SEXUAL|MINOR|PROMINENT_PEOPLE|_IP_|IP_FILTER|IP_INPUT|VIOLENCE|DANGER|UNSAFE|REPUTATIONAL|PHOTOREAL|AUDIO_FILTERED|SAFETY_FILTER|UNDERSPECIFIED_ANIMAL/],
    ['busy', /TRAFFIC|OVERLOADED|THROTTLED|UNUSUAL_ACTIVITY|SERVICE_UNAVAILABLE|APP_UNAVAILABLE|ALREADY_IN_PROGRESS|TIMED_OUT/],
    ['input', /TOO_LARGE|TOO_SMALL|TOO_LONG|FILE_FORMAT|NON_ENGLISH|UNSUPPORTED|COLLECTION_|HANDLE_|SPEECH_EDIT|VIDEO_EDIT/],
  ];

  function explainCode(code, type) {
    const E = (deep.state && deep.state.errors) || {};
    const c = String(code || '');
    const category = (CATEGORY_RULES.find(([, re]) => re.test(c)) || ['other'])[0];
    let message = null;
    try {
      const n = E.table && E.table[c];
      const source = /VIDEO/.test(type || '') ? E.videoSource : E.imageSource;
      if (E.message && typeof n === 'number' && n > 0) message = E.message(n, source);
    } catch {}
    return { code: c || null, category, message };
  }

  function errorCatalog() {
    const E = (deep.state && deep.state.errors) || {};
    if (!E.table) return null;
    return Object.keys(E.table).filter((k) => E.table[k] > 0).map((k) => explainCode(k, 'FLOW_GEN_IMAGE'));
  }

  function typedFrom(e, type, extra) {
    const text = String(e && e.message ? e.message : e);
    if (text.startsWith('FLOW_ERROR ')) return e instanceof Error ? e : new Error(text);
    const E = (deep.state && deep.state.errors) || {};
    let code = null;
    try { code = E.extract ? E.extract(e) : null; } catch {}
    if (!code) {
      const m = text.match(/\b(PUBLIC_ERROR_[A-Z0-9_]+)\b/);
      if (m) code = m[1];
    }
    if (!code) return e instanceof Error ? e : new Error(text);
    const ex = Object.assign(explainCode(code, type), extra || {});
    if (!ex.message) ex.message = text;
    return new Error('FLOW_ERROR ' + JSON.stringify(ex));
  }

  function decorateError(err, type, payload) {
    const text = String(err && err.message ? err.message : err);
    if (text.startsWith('FLOW_ERROR ')) return err;
    let code = null;
    const mid = payload && payload.mediaId;
    if (mid && errs.failures.has(mid)) code = errs.failures.get(mid).code;
    if (!code) {
      const r = errs.recent.filter((x) => Date.now() - x.at < 8000 && /^PUBLIC_ERROR_/.test(x.code)).pop();
      if (r) code = r.code;
    }
    if (!code) {
      const cat = errorCatalog() || [];
      const hit = cat.find((x) => x.message && x.message === text.replace(/^Error:\s*/, ''));
      if (hit) code = hit.code;
    }
    if (!code && mid && errs.failures.has(mid)) {
      return new Error('FLOW_ERROR ' + JSON.stringify({ code: null, category: 'failed', message: 'Flow bu üretimi başarısız olarak işaretledi (neden kodu yok).', mediaId: mid }));
    }
    if (!code) return err;
    const ex = explainCode(code, type);
    if (!ex.message) ex.message = text;
    if (mid) ex.mediaId = mid;
    return new Error('FLOW_ERROR ' + JSON.stringify(ex));
  }

  // ---------------------------------------------------------- services (DI)
  function envInjector() {
    return INJ.env;
  }

  function isRootProvided(cls) {
    if (typeof cls !== 'function') return false;
    try {
      for (const v of Object.values(cls)) {
        if (v && typeof v === 'object' && v.token === cls) {
          return Object.values(v).includes('root');
        }
      }
    } catch {}
    return false;
  }

  async function service(cls, what) {
    const st = await deepInit();
    const env = envInjector();
    if (!env) throw new Error('NO_INJECTOR: Flow servislerine ulaşılamadı; Flow sekmesini yenile (flow_reload_extension).');
    if (!cls) throw new Error('DEEP_UNAVAILABLE: ' + what + ' imzası bulunamadı' + (st.reason ? ' (' + st.reason + ')' : ''));
    return env.get(cls);
  }

  /** Collect transitive non-root class dependencies injected by `cls`. */
  function collectScopedDeps(cls, ns, injName, visited = new Set()) {
    if (typeof cls !== 'function' || visited.has(cls)) return visited;
    visited.add(cls);
    let body = '';
    try { body = fnToString.call(cls); } catch { return visited; }
    const re = new RegExp('_\\.' + injName.replace(/\$/g, '\\$') + '\\(_\\.([\\w$]+)(?:,\\{optional:!0\\})?\\)', 'g');
    let m;
    while ((m = re.exec(body)) !== null) {
      const tok = ns[m[1]];
      if (typeof tok === 'function' && !isRootProvided(tok)) {
        // Check that it's actually an @Injectable class (has a def with token === tok)
        const hasDef = Object.values(tok).some((v) => v && typeof v === 'object' && v.token === tok);
        if (hasDef) collectScopedDeps(tok, ns, injName, visited);
      }
    }
    return visited;
  }

  /** Resolve a component-scoped Flow service cleanly from the root injector (no page navigation). */
  async function resolveScoped(cls, what) {
    if (!cls) throw new Error('DEEP_UNAVAILABLE: ' + what + ' imzası bulunamadı');
    if (INJ.byToken.has(cls)) return INJ.byToken.get(cls);
    if (deep.scopedCache.has(cls)) return deep.scopedCache.get(cls);
    const env = envInjector();
    if (!env) throw new Error('NO_INJECTOR: Flow servislerine ulaşılamadı; Flow sekmesini yenile (flow_reload_extension).');
    if (isRootProvided(cls)) return env.get(cls);
    try { return env.get(cls); } catch {}
    const ns = findNamespace();
    const st = deep.state || {};
    const injName = st.injectName || INJ.name || 'p';
    const shellProvs = st.modules && st.modules.shellComp ? cmpProviders(findCmpDef(st.modules.shellComp)) : [];
    const extraDeps = [...collectScopedDeps(cls, ns, injName)].filter((d) => !shellProvs.includes(d));
    const providers = [...shellProvs, ...extraDeps];
    if (st.core && st.core.elementRefCls && st.core.provideKey && st.core.useValueKey) {
      providers.push({ [st.core.provideKey]: st.core.elementRefCls, [st.core.useValueKey]: new st.core.elementRefCls(document.createElement('div')) });
    }
    if (!deep.shellInj) {
      deep.shellInj = new env.constructor(providers, env, 'flow-mcp-shell', new Set(['environment']));
    }
    let inst;
    try {
      inst = deep.shellInj.get(cls);
    } catch {
      const child = new env.constructor(providers, env, 'flow-mcp-scoped', new Set(['environment']));
      inst = child.get(cls);
    }
    deep.scopedCache.set(cls, inst);
    return inst;
  }

  function builderOptions(ns, builder, wrapper, svc, arg) {
    if (wrapper === '__none__') {
      const f = ns[builder](svc, arg);
      return typeof f === 'function' ? f() : f;
    }
    const orig = ns[wrapper];
    ns[wrapper] = (f) => f;
    try {
      const f = arg === undefined ? ns[builder](svc) : ns[builder](svc, arg);
      return typeof f === 'function' ? f() : f;
    } finally {
      ns[wrapper] = orig;
    }
  }

  function findCmpDef(cls) {
    if (typeof cls !== 'function') return null;
    for (const v of Object.values(cls)) {
      if (v && typeof v === 'object' && v.type === cls && ('template' in v || 'dependencies' in v)) return v;
    }
    return null;
  }

  function cmpDeps(def) {
    if (!def || !def.dependencies) return [];
    try { return typeof def.dependencies === 'function' ? def.dependencies() : def.dependencies; } catch { return []; }
  }

  function cmpProviders(def) {
    if (!def) return [];
    for (const v of Object.values(def)) {
      if (typeof v === 'function' && v.length === 2) {
        let captured = null;
        try {
          v(def, (p) => { captured = p; throw '__FLOW_MCP_CAP__'; });
        } catch {}
        if (Array.isArray(captured)) return captured;
      }
    }
    return [];
  }

  /**
   * Extract stateless mutationFns for GENERATE_TEXT, DECOMPOSE_IMAGE_LAYERS and
   * GENERATE_SVG_LAYERS directly from the applet-view component class in-memory,
   * without opening /tool/ or mounting any iframe.
   */
  async function extractExtraMutations() {
    if (deep.extraMuts) return deep.extraMuts;
    const st = await ensureModules('project');
    const ns = findNamespace();
    const env = envInjector();
    if (!env) throw new Error('NO_INJECTOR: Flow servislerine ulaşılamadı.');
    const shell = st.modules && st.modules.shellComp;
    if (!shell) throw new Error('DEEP_UNAVAILABLE: flow-project-shell bileşeni bulunamadı.');
    const wrapName = (st.core && (st.core.uploadImgWrap || st.core.projectMetaWrap)) || (st.projects && st.projects.wrapMutation);
    if (!wrapName || typeof ns[wrapName] !== 'function') throw new Error('DEEP_UNAVAILABLE: mutasyon sarmalayıcısı bulunamadı.');

    // Walk shell -> keep-alive -> applet-view component def via standard Angular `dependencies`.
    let viewCls = null;
    const seen = new Set();
    const q = [shell];
    while (q.length && !viewCls) {
      const c = q.shift();
      if (!c || seen.has(c)) continue;
      seen.add(c);
      const def = findCmpDef(c);
      if (!def) continue;
      const sels = JSON.stringify(Object.values(def).filter(Array.isArray));
      if (sels.includes('flow-applet-view-page')) { viewCls = c; break; }
      for (const d of cmpDeps(def)) q.push(d);
    }
    if (!viewCls) throw new Error('DEEP_UNAVAILABLE: flow-applet-view-page bileşeni bulunamadı.');

    const eDef = findCmpDef(viewCls);
    const injName = st.injectName || INJ.name || 'p';
    const providers = [...collectScopedDeps(viewCls, ns, injName), ...cmpProviders(eDef)];
    if (st.core.elementRefCls && st.core.provideKey && st.core.useValueKey) {
      providers.push({ [st.core.provideKey]: st.core.elementRefCls, [st.core.useValueKey]: new st.core.elementRefCls(document.createElement('div')) });
    }
    const found = {};
    const wanted = new Set(['GENERATE_TEXT', 'DECOMPOSE_IMAGE_LAYERS', 'GENERATE_SVG_LAYERS']);
    const origWrap = ns[wrapName];
    const tempInj = new env.constructor(providers, env, 'flow-mcp-extra', new Set(['environment']));
    ns[wrapName] = (fn) => {
      try {
        const opts = typeof fn === 'function' ? fn() : fn;
        const key = opts && Array.isArray(opts.mutationKey) && opts.mutationKey[0];
        if (key && wanted.has(key) && typeof opts.mutationFn === 'function') {
          found[key] = opts.mutationFn;
          if (Object.keys(found).length >= wanted.size) throw '__FLOW_MCP_DONE__';
        }
      } catch (e) {
        if (e === '__FLOW_MCP_DONE__') throw e;
      }
      return origWrap(fn);
    };
    try {
      tempInj.get(viewCls);
    } catch (e) {
      if (e !== '__FLOW_MCP_DONE__') {
        // Ignore post-capture constructor errors if we already captured at least one mutation.
        if (!Object.keys(found).length) throw e;
      }
    } finally {
      ns[wrapName] = origWrap;
      try { tempInj.destroy(); } catch {}
    }
    if (!Object.keys(found).length) throw new Error('DEEP_UNAVAILABLE: ek mutasyonlar (GENERATE_TEXT / DECOMPOSE / SVG) çıkarılamadı.');
    deep.extraMuts = found;
    return found;
  }

  // ------------------------------------------------ proto & project helpers
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  function protoStrings(msg) {
    const out = [];
    if (!msg || typeof msg !== 'object') return out;
    for (let o = Object.getPrototypeOf(msg); o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
      for (const k of Object.getOwnPropertyNames(o)) {
        if (k === 'constructor' || k === 'toString') continue;
        try {
          const v = o[k];
          if (typeof v === 'function' && v.length === 0) {
            const x = v.call(msg);
            if (typeof x === 'string' && x) out.push(x);
          }
        } catch {}
      }
    }
    return out;
  }
  const protoId = (msg) => {
    for (const s of protoStrings(msg)) {
      if (UUID.test(s)) return s;
      const m = s.match(/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/);
      if (m) return m[1];
    }
    return null;
  };
  function protoTitle(msg) {
    const cand = protoStrings(msg).filter((s) => !UUID.test(s) && !/^https?:/.test(s) && !/^[\w-]+\/[\w-]/.test(s));
    let ts = '';
    try { ts = String(msg.toString()); } catch {}
    return cand.find((s) => ts.startsWith(s)) || cand[0] || '';
  }

  function currentPageProjectId() {
    const m = location.pathname.match(/\/project\/([0-9a-f-]{36})/);
    return m ? m[1] : null;
  }
  function requireProjectId(args) {
    const pid = (args && (args.projectId || args.project_id)) || currentPageProjectId();
    if (!pid) throw new Error('PROJECT_REQUIRED: project_id gerekli.');
    return pid;
  }

  function findQueryClient(svc) {
    if (!svc || typeof svc !== 'object') return null;
    return Object.values(svc).find((v) => v && typeof v === 'object' && v.queryCache && typeof v.queryCache.get === 'function' && typeof v.queryCache.build === 'function') || null;
  }

  /** Wait until QN's prerequisite queries (profile tier, model config, user settings) are ready. */
  async function ensureGenReady(st, QN) {
    const env = envInjector();
    const ns = findNamespace();
    const C = st.core || {};
    try {
      if (st.profileClass) {
        const p = env.get(st.profileClass);
        if (p && p.query && typeof p.query.refetch === 'function' && (!p.serviceTier || !p.serviceTier())) {
          await p.query.refetch();
        }
      }
    } catch {}
    try {
      if (C.modelConfigSvc) {
        const mc = env.get(C.modelConfigSvc);
        if (mc && typeof mc.Ey === 'function') await mc.Ey();
      }
    } catch {}
    try {
      if (C.userSettingsSvc && C.qcGet && C.qcSet) {
        const us = env.get(C.userSettingsSvc);
        const qc = findQueryClient(us);
        const wrapQ = st.applets && st.applets.wrapQuery;
        if (us && qc && wrapQ && typeof us.Bc === 'function') {
          const orig = ns[wrapQ];
          ns[wrapQ] = (f) => f;
          let opts;
          try { opts = us.Bc()(); } finally { ns[wrapQ] = orig; }
          if (opts && opts.queryKey && !C.qcGet(qc, opts.queryKey) && typeof opts.queryFn === 'function') {
            const val = await opts.queryFn();
            if (val !== undefined) C.qcSet(qc, opts.queryKey, val);
          }
        }
      }
    } catch {}
    // Wait briefly for QN's own `{ yk, mutation }` readiness wrappers (Vc/Hc/yc).
    // Raw injectQuery/injectMutation objects also expose a `.yk()` method (status),
    // so filter strictly to wrappers that hold a `.mutation` object.
    const readiness = Object.values(QN).filter((v) => v && typeof v === 'object' && typeof v.yk === 'function' && v.mutation && typeof v.mutation === 'object');
    if (readiness.length) {
      for (let i = 0; i < 15; i++) {
        if (readiness.every((v) => { try { return !!v.yk(); } catch { return true; } })) break;
        await new Promise((r) => setTimeout(r, 300));
      }
    }
  }

  /** Fetch & populate TanStack QueryClient cache for a project's tiles without navigating. */
  async function ensureProjectTiles(projectId, forceRefresh = false) {
    const st = await ensureModules('project');
    const C = st.core;
    if (!C || !C.tilesSvc || !C.tilesQuery) throw new Error('DEEP_UNAVAILABLE: proje karo servisi imzası bulunamadı');
    const QN = await service(C.tilesSvc, 'proje karo servisi');
    const qc = findQueryClient(QN);
    const qk = QN.queryKey(projectId);
    let data = !forceRefresh && qc && C.qcGet ? C.qcGet(qc, qk) : undefined;
    if (!data) {
      const opts = C.tilesQuery(QN, () => projectId);
      data = await opts.queryFn();
      if (qc && C.qcSet && data) C.qcSet(qc, qk, data);
    }
    const tiles = (data && Object.values(data).find((v) => Array.isArray(v) && (!v.length || (v[0] && typeof v[0].id === 'string')))) || [];
    const map = new Map();
    for (const t of tiles) map.set(t.id, t);
    return { QN, qc, data, tiles, map };
  }

  function findTileIn(map, ref) {
    if (!ref) return null;
    return map.get(ref) || [...map.values()].find((t) =>
      t.primaryMediaId === ref || t.workflowId === ref || t.displayName === ref ||
      (t.primaryMediaId && String(t.primaryMediaId).endsWith(ref)),
    ) || null;
  }

  function base64ToBlob(b64, mimeType) {
    const clean = b64.startsWith('data:') ? b64.slice(b64.indexOf(',') + 1) : b64;
    const bin = atob(clean);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type: mimeType });
  }

  function bufferToBase64(buf) {
    const bytes = new Uint8Array(buf);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(bin);
  }

  // --------------------------------------------------- direct Flow operations

  async function generateImage(args) {
    const projectId = requireProjectId(args);
    const st = await ensureModules('project');
    const C = st.core, G = st.gen;
    if (!C || !C.tilesSvc || !C.tilesMethod || !C.newId || !C.toPrompt || !C.toAspectRatio || !G || !G.promptKey || !G.zpKey) {
      throw new Error('DEEP_UNAVAILABLE: doğrudan görsel üretim imzaları eksik');
    }
    const QN = await service(C.tilesSvc, 'proje karo servisi');
    await ensureGenReady(st, QN);
    const count = Math.min(Math.max(Number(args.count) || 1, 1), 4);
    const [zp, pn] = await Promise.all([
      Promise.all(Array.from({ length: count }, () => C.newId())),
      Promise.all(Array.from({ length: count }, () => C.newId())),
    ]);
    const refs = (args.referenceImageMediaIds || []).map((id) => ({
      id, mediaId: id, mediaType: 'IMAGE', aspectRatio: 1, jc: new Date(),
    }));
    const inputs = {
      oa: projectId,
      [G.promptKey]: C.toPrompt(String(args.prompt || '')),
      aspectRatio: C.toAspectRatio(args.aspectRatio || '1:1'),
      imageModelFamilyId: args.modelDisplayName,
      imageResolution: args.resolution === '2k' ? '2k' : '1k',
      references: refs,
      count,
      submittedAt: new Date(),
      destination: args.collectionId && G.collKey ? { [G.collKey]: args.collectionId } : undefined,
    };
    if (args.thinking && G.thinkKey) inputs[G.thinkKey] = args.thinking;

    const wf = Promise.withResolvers();
    let res;
    try {
      res = await QN[C.tilesMethod](projectId, {
        type: 'generate_image',
        inputs,
        [G.zpKey]: zp,
        [G.pnKey]: pn,
        [G.wfKey]: wf,
      });
    } catch (e) {
      throw typedFrom(e, 'FLOW_GEN_IMAGE');
    }
    if (res && res.type === 'async_generate_image_immediate_failure') {
      throw typedFrom(res.error, 'FLOW_GEN_IMAGE');
    }
    let mediaIds = zp.map((x) => x.id);
    if (res && res.type === 'no_op') {
      // Sync path (S5b): wait for generation promise so immediate errors surface cleanly.
      try {
        const tile = await wf.promise;
        if (mediaIds.length === 1 && tile) {
          const tid = tile.primaryMediaId || (tile.lc && tile.lc.id);
          if (tid) mediaIds = [tid];
        }
      } catch (e) {
        throw typedFrom(e, 'FLOW_GEN_IMAGE', { mediaId: mediaIds[0] });
      }
    } else if (res && res.type === 'async_generate_image') {
      const tiles = Object.values(res).find(Array.isArray) || [];
      if (tiles.length) {
        mediaIds = tiles.map((t, i) => (t && (t.primaryMediaId || (t.lc && t.lc.id))) || (zp[i] && zp[i].id)).filter(Boolean);
      }
    }
    return {
      projectId,
      mediaId: mediaIds[0],
      mediaIds,
      applied: {
        resolution: inputs.imageResolution,
        ...(args.thinking && G.thinkKey ? { thinking: args.thinking } : {}),
        ...(count > 1 ? { count } : {}),
      },
    };
  }

  async function generateVideo(args) {
    const projectId = requireProjectId(args);
    const st = await ensureModules('project');
    const C = st.core, G = st.gen;
    if (!C || !C.tilesSvc || !C.tilesMethod || !C.newId || !C.toPrompt || !C.toAspectRatio || !G || !G.promptKey || !G.zpKey) {
      throw new Error('DEEP_UNAVAILABLE: doğrudan video üretim imzaları eksik');
    }
    const QN = await service(C.tilesSvc, 'proje karo servisi');
    await ensureGenReady(st, QN);
    const count = Math.min(Math.max(Number(args.count) || 1, 1), 4);
    const [zp, pn] = await Promise.all([
      Promise.all(Array.from({ length: count }, () => C.newId())),
      Promise.all(Array.from({ length: count }, () => C.newId())),
    ]);
    const isExp = !!args.experimental;
    const isExtend = !isExp && args.sourceVideoMode === 'extend';
    if (isExtend) {
      if (!args.sourceVideoMediaId) throw new Error('source_video gerekli (extend modu)');
      if (args.firstFrameImageMediaId || args.lastFrameImageMediaId) throw new Error('extend modunda first_frame/last_frame verilemez');
    }
    const mode = isExtend ? 'VIDEO_EXTEND' : (args.firstFrameImageMediaId || args.lastFrameImageMediaId) ? 'VIDEO_FRAMES' : 'VIDEO_REFERENCES';
    let defaultAr = C.toAspectRatio('16:9');
    if (args.sourceVideoMediaId && !args.aspectRatio) {
      try {
        const { map } = await ensureProjectTiles(projectId);
        const srcTile = findTileIn(map, args.sourceVideoMediaId);
        if (srcTile && srcTile.aspectRatio && srcTile.aspectRatio < 1) defaultAr = C.toAspectRatio('9:16');
      } catch {}
    }
    const refs = [
      ...(args.referenceImageMediaIds || []).map((id) => ({ id, mediaId: id, mediaType: 'IMAGE', aspectRatio: 1, jc: new Date() })),
      ...(args.sourceVideoMediaId ? [{ id: args.sourceVideoMediaId, mediaId: args.sourceVideoMediaId, mediaType: 'VIDEO', aspectRatio: 1, jc: new Date() }] : []),
      ...(args.audioReferenceMediaIds || []).map((id) => {
        const clean = String(id).replace(/^voices\//i, '');
        return { id: clean, mediaId: clean, mediaType: 'AUDIO', aspectRatio: 1, jc: new Date() };
      }),
    ];
    const resNum = args.resolution && VIDEO_RES[args.resolution] !== undefined ? VIDEO_RES[args.resolution] : 1;
    const inputs = {
      oa: projectId,
      [G.promptKey]: C.toPrompt(String(args.prompt || '')),
      mode,
      aspectRatio: isExp
        ? (args.aspectRatio ? C.toAspectRatio(args.aspectRatio) : undefined)
        : C.toAspectRatio(args.aspectRatio, defaultAr),
      resolution: isExp ? 1 : resNum,
      videoModelFamilyId: args.modelDisplayName,
      firstFrame: args.firstFrameImageMediaId ? { id: args.firstFrameImageMediaId, mediaId: args.firstFrameImageMediaId, mediaType: 'IMAGE', aspectRatio: 1, jc: new Date() } : undefined,
      references: refs,
      count,
      destination: args.collectionId && G.collKey ? { [G.collKey]: args.collectionId } : undefined,
      submittedAt: new Date(),
    };
    if (args.lastFrameImageMediaId && G.lastFrameKey) {
      inputs[G.lastFrameKey] = { id: args.lastFrameImageMediaId, mediaId: args.lastFrameImageMediaId, mediaType: 'IMAGE', aspectRatio: 1, jc: new Date() };
    }
    if (args.durationSeconds != null && !isExp) {
      if (isExtend && G.extDurKey) inputs[G.extDurKey] = args.durationSeconds;
      else inputs.duration = args.durationSeconds;
    }
    if (isExp) {
      if (G.expFlagKey) inputs[G.expFlagKey] = true;
      if (G.expSettingsKey && args.experimentalSettings) inputs[G.expSettingsKey] = args.experimentalSettings;
      if (G.expMediaKey && args.experimentalMediaInputs) inputs[G.expMediaKey] = args.experimentalMediaInputs;
    }

    let res;
    try {
      res = await QN[C.tilesMethod](projectId, {
        type: 'generate_videos',
        inputs,
        [G.zpKey]: zp,
        [G.pnKey]: pn,
      });
    } catch (e) {
      throw typedFrom(e, 'FLOW_GEN_VIDEO');
    }
    if (res && res.type === 'generate_videos_immediate_failure') {
      throw typedFrom(res.error, 'FLOW_GEN_VIDEO');
    }
    const tiles = (res && G.vidOutKey && res[G.vidOutKey]) || (res && Object.values(res).find(Array.isArray)) || [];
    const mediaIds = tiles.length
      ? tiles.map((t, i) => (t && (t.primaryMediaId || (t.lc && t.lc.id))) || (zp[i] && zp[i].id)).filter(Boolean)
      : zp.map((x) => x.id);
    return {
      projectId,
      mediaId: mediaIds[0],
      mediaIds,
      applied: {
        ...(args.resolution ? { resolution: args.resolution } : {}),
        ...(count > 1 ? { count } : {}),
      },
    };
  }

  async function generateText(args) {
    const st = await ensureModules('project');
    const muts = await extractExtraMutations();
    const fn = muts.GENERATE_TEXT;
    const T = st.extra && st.extra.text;
    if (!fn || !T) throw new Error('DEEP_UNAVAILABLE: metin üretim imzası bulunamadı');
    const payload = {
      prompt: String(args.prompt || ''),
      [T.sys]: args.systemInstruction,
      [T.think]: args.thinkingLevel,
      images: args.images,
      [T.vid]: args.videos,
      [T.aud]: args.audios,
    };
    try {
      const r = await fn(payload);
      return { text: r && typeof r.text === 'string' ? r.text : '' };
    } catch (e) {
      throw typedFrom(e, 'FLOW_GEN_TEXT');
    }
  }

  async function decomposeLayers(args) {
    const projectId = requireProjectId(args);
    const st = await ensureModules('project');
    const C = st.core, D = st.extra && st.extra.decomp;
    const muts = await extractExtraMutations();
    const fn = muts.DECOMPOSE_IMAGE_LAYERS;
    if (!fn || !C || !C.newId || !D) throw new Error('DEEP_UNAVAILABLE: katman ayırma imzası bulunamadı');
    const seed = (await C.newId()).seed;
    let res;
    try {
      res = await fn({
        mediaId: String(args.mediaId || '').trim(),
        prompt: args.prompt,
        oa: projectId,
        [D.coll]: args.collectionId,
        [D.seed]: seed,
      });
    } catch (e) {
      throw typedFrom(e, 'FLOW_GEN_IMAGE');
    }
    const items = (res && typeof res.Th === 'function' ? res.Th() : null) || [];
    const layers = items.map((m) => ({
      mediaId: (typeof m.getName === 'function' && m.getName()) || protoId(m),
      mimeType: 'image/png',
    })).filter((x) => x.mediaId);
    const workflowId = (res && typeof res.Jd === 'function' && res.Jd()) || undefined;
    return { projectId, workflowId, collectionId: args.collectionId, layers };
  }

  async function generateSvgLayers(args) {
    const projectId = requireProjectId(args);
    const st = await ensureModules('project');
    const C = st.core, S = st.extra && st.extra.svg;
    const muts = await extractExtraMutations();
    const fn = muts.GENERATE_SVG_LAYERS;
    if (!fn || !C || !S) throw new Error('DEEP_UNAVAILABLE: SVG katman imzası bulunamadı');
    const ar = args.aspectRatio && C.toAspectRatio && C.aspectToEnum ? C.aspectToEnum(C.toAspectRatio(args.aspectRatio)) : undefined;
    const refs = args.referenceImageMediaIds || [];
    let res;
    try {
      res = await fn({
        prompt: String(args.prompt || ''),
        [S.ar]: ar,
        [S.base]: args.baseImageMediaId,
        [S.refs]: refs.length ? refs : undefined,
        oa: projectId,
        [S.coll]: args.collectionId,
      });
    } catch (e) {
      throw typedFrom(e, 'FLOW_GEN_IMAGE');
    }
    const svgCode = (typeof res.ka === 'function' && res.ka()) || protoStrings(res).find((x) => x.trim().startsWith('<svg')) || '';
    const rawLayers = (typeof res.ha === 'function' && res.ha()) || [];
    const layers = rawLayers.map((f) => ({
      displayName: typeof f.Nd === 'function' ? f.Nd() : undefined,
      mediaId: typeof f.Ed === 'function' ? f.Ed() || undefined : undefined,
      imageUri: typeof f.iI === 'function' ? f.iI() : undefined,
    }));
    const previewImageUri = typeof res.ma === 'function' ? res.ma() || undefined : undefined;
    return { projectId, svgCode, layers, previewImageUri };
  }

  async function uploadMedia(args) {
    const projectId = requireProjectId(args);
    const st = await ensureModules('project');
    const C = st.core, U = st.upload;
    const ns = findNamespace();
    if (!C || !C.tilesSvc || !C.tilesMethod || !C.newId || !U) {
      throw new Error('DEEP_UNAVAILABLE: yükleme imzaları eksik');
    }
    const mimeType = args.mimeType || 'image/png';
    const fileName = args.name || 'upload';
    const blob = base64ToBlob(args.base64, mimeType);
    const isVideo = mimeType.startsWith('video/') || mimeType === 'application/mxf';
    let dims = undefined, aspectRatio = isVideo ? 16 / 9 : 1;
    if (mimeType.startsWith('image/')) {
      try {
        const bmp = await createImageBitmap(blob);
        dims = { width: bmp.width, height: bmp.height };
        if (bmp.height > 0) aspectRatio = bmp.width / bmp.height;
        bmp.close();
      } catch {}
    }
    const [id1, id2] = await Promise.all([C.newId(), C.newId()]);
    if (isVideo) {
      const UV = U.video;
      if (!UV) throw new Error('DEEP_UNAVAILABLE: video yükleme imzası bulunamadı');
      const QN = await service(C.tilesSvc, 'proje karo servisi');
      const fp = Promise.withResolvers();
      const mut = {
        type: 'upload_video',
        oa: projectId,
        [UV.wg]: id1,
        [UV.jj]: id2,
        mimeType,
        fileName,
        aspectRatio,
        [UV.eq]: blob,
        [UV.fp]: fp,
        [UV.oc]: new Date(),
        source: 'UPLOAD',
        [UV.dims]: dims,
      };
      if (args.collectionId && st.gen && st.gen.collKey) mut[st.gen.collKey] = args.collectionId;
      await QN[C.tilesMethod](projectId, mut);
      const tile = await fp.promise;
      const mid = (tile && (tile.primaryMediaId || (tile.lc && tile.lc.id))) || id2.id;
      return { id: mid, mediaId: mid, projectId };
    }
    if (args.isHidden) {
      const UH = U.hidden;
      if (!UH || !C.imageSvc || !C.uploadImgFn || !C.uploadImgWrap) {
        throw new Error('DEEP_UNAVAILABLE: gizli görsel yükleme imzası bulunamadı');
      }
      const imgSvc = await service(C.imageSvc, 'görsel servisi');
      const opts = builderOptions(ns, C.uploadImgFn, C.uploadImgWrap, imgSvc);
      const r = await opts.mutationFn({
        oa: projectId,
        mimeType,
        [UH.bytes]: blob,
        [UH.coll]: args.collectionId,
        isHidden: true,
        [UH.rj]: false,
        [UH.uj]: id1.seed,
        [UH.nr]: id2.seed,
        source: 'UPLOAD',
        [UH.dims]: dims,
        aspectRatio,
        fileName,
      });
      let mid = null;
      const walk = (x, d) => {
        if (mid || !x || typeof x !== 'object' || d > 4) return;
        if (typeof x.getName === 'function') { try { const n = x.getName(); if (n) { mid = String(n).replace(/^media\//, ''); return; } } catch {} }
        for (const v of Object.values(x)) if (v && typeof v === 'object') walk(v, d + 1);
      };
      walk(r, 0);
      if (!mid) mid = protoId(r) || id2.id;
      return { id: mid, mediaId: mid, projectId };
    }
    const UI = U.image;
    if (!UI) throw new Error('DEEP_UNAVAILABLE: görünür görsel yükleme imzası bulunamadı');
    const QN = await service(C.tilesSvc, 'proje karo servisi');
    const fp = Promise.withResolvers();
    await QN[C.tilesMethod](projectId, {
      type: 'upload_image',
      oa: projectId,
      [UI.wg]: id1,
      [UI.jj]: id2,
      mimeType,
      fileName,
      aspectRatio,
      [UI.eq]: blob,
      [UI.coll]: args.collectionId,
      [UI.fp]: fp,
      [UI.oc]: new Date(),
      source: 'UPLOAD',
      [UI.dims]: dims,
    });
    const tile = await fp.promise;
    const mid = (tile && (tile.primaryMediaId || (tile.lc && tile.lc.id))) || id2.id;
    return { id: mid, mediaId: mid, projectId };
  }

  function signMediaUrl(st, YJ, media) {
    const C = st.core;
    const raw = C.mediaRawUrl ? C.mediaRawUrl(media) : null;
    if (!raw) return null;
    if (C.signDownload && YJ) {
      try { return C.signDownload(YJ, raw); } catch {}
    }
    return raw;
  }

  /** Poll Flow's MediaService directly until media is ready (or fails with exact PUBLIC_ERROR_*). */
  async function getMedia(args) {
    const mediaId = String(args.mediaId || '').trim();
    if (!mediaId) throw new Error('mediaId gerekli');
    const projectId = args.projectId || currentPageProjectId() || undefined;
    const waitMs = Number(args.waitMs || 300000);
    const needBase64 = !!args.needBase64;
    const st = await ensureModules('project');
    const C = st.core;
    if (!C || !C.mediaSvc || !C.mediaRawUrl) throw new Error('DEEP_UNAVAILABLE: medya servisi imzası bulunamadı');
    const EK = await service(C.mediaSvc, 'medya servisi');
    const YJ = C.urlSigner ? await service(C.urlSigner, 'URL imzalayıcı').catch(() => null) : null;

    const t0 = Date.now();
    let lastStatus = null;
    while (Date.now() - t0 < waitMs) {
      let media;
      try {
        media = await EK.fetch({ mediaId, oa: projectId });
      } catch (e) {
        const te = typedFrom(e, 'FLOW_GEN_IMAGE', { mediaId });
        if (String(te.message).startsWith('FLOW_ERROR ')) throw te;
        // Transient fetch/404 right after async creation: retry briefly before failing.
        if (Date.now() - t0 > Math.min(waitMs, 30000)) throw te;
        await new Promise((r) => setTimeout(r, 2000));
        continue;
      }
      const status = C.mediaStatus ? C.mediaStatus(media) : undefined;
      lastStatus = status;
      const failed = C.mediaFailed ? C.mediaFailed(media) : (status === 4 || status === 5 || status === 7);
      if (failed) {
        const errCode = (C.mediaErr && C.mediaErr(media)) || (errs.failures.get(mediaId) && errs.failures.get(mediaId).code) || null;
        if (errCode) {
          const ex = explainCode(errCode, C.mediaKind && C.mediaKind(media) === 7 ? 'FLOW_GEN_VIDEO' : 'FLOW_GEN_IMAGE');
          ex.mediaId = mediaId;
          throw new Error('FLOW_ERROR ' + JSON.stringify(ex));
        }
        throw new Error('FLOW_ERROR ' + JSON.stringify({ code: null, category: 'failed', message: 'Flow bu üretimi başarısız olarak işaretledi.', mediaId }));
      }
      const pending = status === 1 || status === 2 || status === 6;
      if (!pending) {
        let url = null;
        try { url = signMediaUrl(st, YJ, media); } catch {}
        if (url) {
          if (!needBase64) return { mediaId, url };
          try {
            let res = await fetch(url, { credentials: 'omit' });
            if (!res.ok) res = await fetch(url, { credentials: 'include' });
            const ct = res.headers.get('content-type') || '';
            if (res.ok && !/html/i.test(ct)) {
              const buf = await res.arrayBuffer();
              return { mediaId, url, base64: bufferToBase64(buf), mimeType: ct.split(';')[0] || undefined };
            }
          } catch {}
        }
      }
      await new Promise((r) => setTimeout(r, 2500));
    }
    throw new Error(`MEDIA_NOT_READY: ${mediaId} ${waitMs} ms içinde hazır olmadı (son durum: ${lastStatus})`);
  }

  async function collectionOp(args) {
    const projectId = requireProjectId(args);
    const title = String(args.title || '').trim();
    if (!title) throw new Error('title gerekli');
    const st = await ensureModules('project');
    const C = st.core;
    if (!C || !C.tilesSvc || !C.tilesMethod || !C.newId) throw new Error('DEEP_UNAVAILABLE: koleksiyon imzası bulunamadı');
    const { QN, tiles } = await ensureProjectTiles(projectId, true);
    const K = st.lib || {};
    const kf = st.kindFns || {};
    if (!args.createNew) {
      const hit = tiles.find((t) =>
        !t.primaryMediaId &&
        !(K.trash && t[K.trash]) &&
        !(K.coll && t[K.coll]) &&
        !(kf.scene && (() => { try { return kf.scene(t); } catch { return false; } })()) &&
        !(kf.character && (() => { try { return kf.character(t); } catch { return false; } })()) &&
        (t.displayName || '').trim() === title,
      );
      if (hit) return { collectionId: hit.id, title: hit.displayName, projectId, created: false };
    }
    const { id } = await C.newId();
    const r = await QN[C.tilesMethod](projectId, { type: 'create_collection', id, displayName: title });
    const node = (r && st.collOut && r[st.collOut]) || (r && Object.values(r).find((v) => v && typeof v === 'object' && v.id));
    return { collectionId: (node && node.id) || id, title: (node && node.displayName) || title, projectId, created: true };
  }

  // ------------------------------------------------ account / projects / lib
  async function account() {
    const st = await deepInit();
    const w = window.WIZ_global_data || {};
    const out = { email: w.oPEP7c || null, authuser: w.QrtxK != null ? String(w.QrtxK) : null };
    try {
      const p = await service(st.profileClass, 'profil');
      if (p.query && typeof p.query.refetch === 'function' && !p.query.data()) await p.query.refetch();
      out.email = p.email() || out.email;
      out.displayName = p.displayName() || null;
    } catch (e) { out.profileError = String(e.message || e); }
    try {
      const c = await service(st.creditsClass, 'kredi');
      if (c.query && typeof c.query.refetch === 'function') await c.query.refetch();
      const sub = c.subscriptionCredits(), top = c.topUpCredits();
      out.credits = { subscription: sub ?? null, topUp: top ?? null, total: (sub || 0) + (top || 0) };
    } catch (e) { out.creditsError = String(e.message || e); }
    out.injector = INJ.via;
    return out;
  }

  async function projects(action, args = {}) {
    const st = await ensureModules(action === 'tools' ? 'project' : 'projects');
    const ns = findNamespace();
    if (action === 'tools') {
      const A = st.applets;
      if (!A) throw new Error('DEEP_UNAVAILABLE: araç listesi imzası bulunamadı');
      const asvc = await service(A.svc, 'araç servisi');
      const opts = builderOptions(ns, A.fn, A.wrapQuery, asvc);
      const r = await opts.queryFn({});
      const list = (r && (r.applets || Object.values(r).find(Array.isArray))) || [];
      return { tools: list.map((a) => ({ id: protoId(a), name: protoTitle(a) })).filter((t) => t.id) };
    }
    const P = st.projects;
    if (!P) throw new Error('DEEP_UNAVAILABLE: proje imzaları bulunamadı');
    const svc = await service(P.svc, 'proje servisi');
    if (action === 'list') {
      if (!P.list) throw new Error('DEEP_UNAVAILABLE: proje listesi imzası bulunamadı');
      const opts = builderOptions(ns, P.list, '__none__', svc, () => undefined);
      const r = await opts.queryFn({ [P.pageKey]: args.page_token || '' });
      const items = Object.values(r).find(Array.isArray) || [];
      const next = Object.values(r).find((v) => typeof v === 'string') || null;
      return {
        projects: items.map((p) => { let md = null; try { md = p.getMetadata(); } catch {} return { id: protoId(p), title: md ? protoTitle(md) : '' }; }),
        next_page_token: next,
      };
    }
    if (action === 'create') {
      const opts = builderOptions(ns, P.create, P.wrapMutation, svc);
      const title = String(args.title || 'flow-mcp');
      const created = await opts.mutationFn(title);
      try { if (opts.onSuccess) opts.onSuccess(created, title); } catch {}
      return { id: protoId(created), title };
    }
    throw new Error('unknown projects action ' + action);
  }

  async function library(action, args = {}) {
    const projectId = requireProjectId(args);
    const st = await ensureModules('project');
    const C = st.core, K = st.lib;
    if (!st.ok || !C || !C.tilesSvc || !C.tilesMethod || !K) {
      throw new Error('DEEP_UNAVAILABLE: ' + (st.reason || 'kütüphane imzaları bulunamadı'));
    }
    const { QN, map } = await ensureProjectTiles(projectId, true);
    const kf = st.kindFns || {};
    const kindOf = (t) => {
      try {
        if (kf.scene && kf.scene(t)) return 'scene';
        if (kf.character && kf.character(t)) return 'character';
      } catch {}
      return 'collection';
    };
    const view = (t) => ({
      id: t.id,
      name: t.displayName || '',
      mediaId: t.primaryMediaId || null,
      kind: t.primaryMediaId ? 'media' : kindOf(t),
      favorited: !!t[K.fav],
      trashed: !!t[K.trash],
      collectionId: t[K.coll] || null,
    });
    if (action === 'list') {
      let items = [...map.values()].map(view);
      if (!args.include_trashed) items = items.filter((x) => !x.trashed);
      if (args.query) items = items.filter((x) => x.name.toLowerCase().includes(String(args.query).toLowerCase()));
      return { projectId, count: items.length, items };
    }
    if (action === 'raw') {
      const revive = (v) => (v && typeof v === 'object'
        ? (v.$date !== undefined ? new Date(v.$date || Date.now()) : Array.isArray(v) ? v.map(revive) : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, revive(x)])))
        : v);
      const r = await QN[C.tilesMethod](projectId, revive(args.mutation));
      const slim = (x, d = 0) => (x == null || typeof x !== 'object' ? x : d > 2 ? '[…]' : x instanceof Date ? x.toISOString() : Array.isArray(x) ? x.slice(0, 10).map((y) => slim(y, d + 1)) : Object.fromEntries(Object.entries(x).filter(([, y]) => typeof y !== 'function').slice(0, 30).map(([k, y]) => [k, slim(y, d + 1)])));
      return { projectId, result: slim(r), keys: K };
    }
    if (action === 'create_character') {
      if (!st.entityKind) throw new Error('DEEP_UNAVAILABLE: karakter imzası bulunamadı');
      const r = await QN[C.tilesMethod](projectId, { type: 'create_entity', [st.entityKind]: 1, displayName: String(args.name || 'Karakter') });
      const created = (r && Object.values(r).find((v) => v && typeof v === 'object' && v.id)) || null;
      return { projectId, result: r && r.type, item: created ? view(created) : null };
    }
    const findTile = (ref) => findTileIn(map, ref);
    const workflowsOf = (refs) => (refs || []).map((r) => {
      const t = findTile(r);
      if (!t || !t.workflowId) throw new Error('NOT_FOUND: medya ' + r);
      return t;
    });
    if (action === 'create_scene') {
      const S = st.scene;
      if (!S || !C.newId) throw new Error('DEEP_UNAVAILABLE: sahne imzası bulunamadı');
      const tiles = workflowsOf(args.media_ids);
      const ratio = args.aspect_ratio === '9:16' ? 0.5625 : 16 / 9;
      const m = { type: 'create_scene', aspectRatio: ratio, [S.workflows]: tiles.map((t) => t.workflowId), [S.newId]: await C.newId(), [S.at]: new Date() };
      if (args.collection_id) { const c = findTile(args.collection_id); if (c) m[S.coll] = c.id; }
      const r = await QN[C.tilesMethod](projectId, m);
      const created = (r && Object.values(r).find((v) => v && typeof v === 'object' && v.id)) || null;
      if (created && args.name) {
        await ensureProjectTiles(projectId, true);
        await QN[C.tilesMethod](projectId, { type: 'single_tile', [K.id]: created.id, [K.sub]: { type: 'set_display_name', displayName: String(args.name) } });
      }
      const { map: freshMap } = await ensureProjectTiles(projectId, true);
      const fresh = created && freshMap.get(created.id);
      return { projectId, result: r && r.type, item: fresh ? Object.assign(view(fresh), { kind: 'scene' }) : (created ? view(created) : null) };
    }
    if (action === 'add_to_scene') {
      const A = st.addScene;
      if (!A) throw new Error('DEEP_UNAVAILABLE: sahne imzası bulunamadı');
      const scene = findTile(args.id);
      if (!scene) throw new Error('NOT_FOUND: sahne ' + args.id);
      const tiles = workflowsOf(args.media_ids);
      const r = await QN[C.tilesMethod](projectId, { type: 'add_workflows_to_scene', [A.scene]: scene.id, [A.workflows]: tiles.map((t) => t.workflowId), position: Number.isInteger(args.position) ? args.position : 0 });
      return { projectId, result: r && r.type };
    }
    if (action === 'add_character_reference') {
      const E = st.entityMedia;
      if (!E || !C.newId) throw new Error('DEEP_UNAVAILABLE: karakter referans imzası bulunamadı');
      const ch = findTile(args.id);
      if (!ch) throw new Error('NOT_FOUND: karakter ' + args.id);
      const media = findTile(args.media_id);
      const mediaId = media ? media.primaryMediaId : args.media_id;
      const [x, y] = [await C.newId(), await C.newId()];
      const wf = Promise.withResolvers();
      const r = await QN[C.tilesMethod](projectId, { type: 'copy_media_into_entity', [E.entity]: ch.id, [E.slot]: Number.isInteger(args.slot) ? args.slot : 0, mediaId, [E.a]: x, [E.b]: y, wf });
      return { projectId, result: r && r.type };
    }
    if (action === 'upscale') {
      const U = st.upscale;
      if (!U) throw new Error('DEEP_UNAVAILABLE: yükseltme imzası bulunamadı');
      const svc = await resolveScoped(U.cls, 'yükseltme servisi');
      const t = findTile(args.id);
      const mediaId = t ? t.primaryMediaId : args.id;
      const io = args.resolution === '4k' ? 2 : 1;
      let r;
      try {
        r = await svc[U.prop].mf({ mediaId, Io: io, oa: projectId });
      } catch (e) {
        throw typedFrom(e, 'FLOW_GEN_IMAGE', { mediaId, action: 'upscale ' + (args.resolution || '2k') });
      }
      let b64 = null;
      const w = (x, d) => {
        if (b64 || d > 8 || x == null) return;
        if (typeof x === 'string') { if (/^(\/9j\/|iVBOR|UklGR)/.test(x)) b64 = x; return; }
        if (typeof x === 'object') for (const v of Object.values(x)) if (typeof v !== 'function') w(v, d + 1);
      };
      w(r, 0);
      if (!b64) throw new Error('UPSCALE: yanıtta görsel yok');
      return { projectId, mediaId, resolution: args.resolution || '2k', base64: b64 };
    }
    if (action === 'upscale_video') {
      const V = st.upscaleVideo;
      if (!V) throw new Error('DEEP_UNAVAILABLE: video yükseltme imzası bulunamadı');
      const svc = await service(V.cls, 'video yükseltme servisi');
      const t = findTile(args.id);
      if (!t || !t.primaryMediaId) throw new Error('NOT_FOUND: video ' + args.id);
      const io = { '1080p': 2, '4k': 3 }[args.resolution || '1080p'];
      if (!io) throw new Error('resolution 1080p ya da 4k olmalı');
      let res;
      try {
        res = await svc[V.prop].mutation.mf({
          oa: projectId, mC: t.primaryMediaId, Io: io,
          aspectRatio: t.aspectRatio && t.aspectRatio < 1 ? 1 : 2,
          destination: t.workflowId ? { workflowId: t.workflowId } : undefined,
          nR: String(Math.floor(Math.random() * 2147483647)),
        });
      } catch (e) {
        throw typedFrom(e, 'FLOW_GEN_VIDEO', { mediaId: t.primaryMediaId, action: 'upscale_video ' + (args.resolution || '1080p') });
      }
      const ids = new Set();
      const walk = (x, d) => {
        if (!x || typeof x !== 'object' || d > 4) return;
        if (typeof x.getName === 'function') { try { const n = x.getName(); if (n) ids.add(String(n).replace(/^media\//, '')); } catch {} }
        for (const v of Object.values(x)) if (v && typeof v === 'object') walk(v, d + 1);
      };
      walk(res, 0);
      return { projectId, sourceMediaId: t.primaryMediaId, resolution: args.resolution || '1080p', outputs: [...ids].map((mediaId) => ({ mediaId })) };
    }
    if (action === 'trim_video') {
      const T = st.trim;
      if (!T) throw new Error('DEEP_UNAVAILABLE: kesme imzası bulunamadı');
      const t = findTile(args.id);
      if (!t || !t.primaryMediaId) throw new Error('NOT_FOUND: video ' + args.id);
      const sub = { type: 'set_video_trim_seconds', mediaId: t.primaryMediaId, [T.start]: args.start == null ? null : Number(args.start), [T.end]: args.end == null ? null : Number(args.end), source: 'media_upload' };
      const r = await QN[C.tilesMethod](projectId, { type: 'single_tile', [K.id]: t.id, [K.sub]: sub });
      return { projectId, result: r && r.type };
    }
    if (action === 'crop') {
      const CR = st.crop;
      if (!CR || !C.newId) throw new Error('DEEP_UNAVAILABLE: kırpma imzası bulunamadı');
      const t = findTile(args.id);
      if (!t || !t.primaryMediaId || !t.workflowId) throw new Error('NOT_FOUND: görsel ' + args.id);
      const rect = { top: +args.top || 0, left: +args.left || 0, bottom: args.bottom == null ? 1 : +args.bottom, right: args.right == null ? 1 : +args.right };
      const wf = Promise.withResolvers();
      await QN[C.tilesMethod](projectId, { type: 'crop_image', workflowId: t.workflowId, [CR.media]: t.primaryMediaId, [CR.rect]: rect, [CR.id]: await C.newId(), wf });
      const tile = await Promise.race([wf.promise, new Promise((_, rej) => setTimeout(() => rej(new Error('CROP: zaman aşımı')), 90000))]);
      const { map: afterMap } = await ensureProjectTiles(projectId, true);
      const after = afterMap.get(t.id);
      return { projectId, result: 'crop_image', item: after ? view(after) : null, newMediaId: (tile && (tile.id || tile.primaryMediaId)) || null };
    }
    if (action === 'save_frame') {
      const F = st.frame;
      if (!F || !C.newId) throw new Error('DEEP_UNAVAILABLE: kare imzası bulunamadı');
      const t = findTile(args.id);
      if (!t || !t.primaryMediaId) throw new Error('NOT_FOUND: video ' + args.id);
      const fp = Promise.withResolvers();
      await QN[C.tilesMethod](projectId, { type: 'save_video_frame', oa: projectId, [F.video]: t.primaryMediaId, [F.at]: Math.max(0, +args.seconds || 0), [F.a]: await C.newId(), [F.b]: await C.newId(), [F.dims]: { width: 1280, height: 720 }, aspectRatio: t.aspectRatio, displayName: String(args.name || (t.displayName || 'kare') + ' @' + (+args.seconds || 0) + 's'), Fp: fp });
      const tile = await Promise.race([fp.promise, new Promise((_, rej) => setTimeout(() => rej(new Error('FRAME: zaman aşımı')), 90000))]);
      return { projectId, result: 'save_video_frame', item: tile ? view(tile) : null };
    }
    if (action === 'set_project_cover') {
      const TH = st.thumb;
      if (!TH || !C.projectMetaSvc || !C.projectMetaMethod) throw new Error('DEEP_UNAVAILABLE: kapak imzası bulunamadı');
      const t = findTile(args.id);
      if (!t || !t.primaryMediaId) throw new Error('NOT_FOUND: medya ' + args.id);
      const nk = await service(C.projectMetaSvc, 'proje meta servisi');
      const qc = findQueryClient(nk);
      if (qc && C.qcGet && C.qcSet && C.projectMetaKey && !C.qcGet(qc, C.projectMetaKey(projectId))) {
        const ns = findNamespace();
        const wrapQ = st.applets && st.applets.wrapQuery;
        if (wrapQ && typeof nk.Bc === 'function') {
          const orig = ns[wrapQ];
          ns[wrapQ] = (f) => f;
          let opts;
          try { opts = nk.Bc(() => projectId)(); } finally { ns[wrapQ] = orig; }
          if (opts && opts.queryFn) {
            const pdata = await opts.queryFn();
            C.qcSet(qc, C.projectMetaKey(projectId), pdata);
          }
        }
      }
      await nk[C.projectMetaMethod](projectId, { type: 'set_project_thumbnail', [TH.media]: t.primaryMediaId, [TH.flag]: true });
      return { projectId, result: 'ok' };
    }
    const tile = findTile(args.id);
    if (!tile) throw new Error('NOT_FOUND: ' + args.id);
    let sub;
    if (action === 'rename') sub = { type: 'set_display_name', displayName: String(args.name || '') };
    else if (action === 'favorite') sub = { type: 'set_favorited', [K.fav]: args.value !== false };
    else if (action === 'trash') sub = { type: 'set_trashed', [K.trash]: true, [K.at]: new Date(), [K.mode]: { mode: 'root' } };
    else if (action === 'restore') sub = { type: 'set_trashed', [K.trash]: false, [K.at]: new Date() };
    else if (action === 'move') {
      let target = args.collection_id || '';
      if (target) {
        const c = map.get(target) || [...map.values()].find((x) => !x.primaryMediaId && x.displayName === target);
        if (!c) throw new Error('NOT_FOUND: koleksiyon ' + target);
        target = c.id;
      }
      sub = { type: 'set_parent_collection_id', [K.coll]: target };
    } else throw new Error('unknown library action ' + action);
    const r = await QN[C.tilesMethod](projectId, { type: 'single_tile', [K.id]: tile.id, [K.sub]: sub });
    const { map: afterMap } = await ensureProjectTiles(projectId, true);
    const after = afterMap.get(tile.id);
    return { projectId, result: r && r.type, item: after ? view(after) : null };
  }

  // ------------------------------------------------------------- Flow agent
  const agentState = { sig: null };
  async function agentSig() {
    if (agentState.sig) return agentState.sig;
    const st = await ensureModules('project');
    if (!st.ok) throw new Error('DEEP_UNAVAILABLE: ' + st.reason);
    const ns = findNamespace();
    const src = await loadFlowSource();
    const pick = (re) => { const m = src.match(re); return m && typeof ns[m[1]] === 'function' ? ns[m[1]] : null; };
    const register = pick(/k&&!F&&_\.([\w$]+)\(b,c,f\)/);
    const toContent = pick(/sendMessage\(Object\.assign\(\{\},\{oa:b,Db:d,Of:_\.([\w$]+)\(e\),Pp:g\}/);
    const toPrompt = pick(/Pc:_\.([\w$]+)\(c\),aspectRatio:f,imageModelFamilyId/);
    const Cls = Object.values(ns).find((v) => typeof v === 'function' && v.prototype && typeof v.prototype.sendMessage === 'function' && fnToString.call(v.prototype.sendMessage).includes('"CREATION_AGENT_SESSION"'));
    if (!register || !toContent || !toPrompt || !Cls || !st.core || !st.core.newId) throw new Error('DEEP_UNAVAILABLE: ajan imzaları eksik');
    const svc = await resolveScoped(Cls, 'ajan servisi');
    const storeKey = Object.keys(svc).find((k) => {
      try {
        const v = svc[k];
        if (!v || typeof v.ha !== 'function' || typeof v.reset !== 'function') return false;
        const m = v.ha();
        return !!m && typeof m.get === 'function';
      } catch { return false; }
    });
    if (!storeKey) throw new Error('DEEP_UNAVAILABLE: ajan durum deposu bulunamadı');
    agentState.sig = { service: svc, register, toContent, toPrompt, store: svc[storeKey] };
    return agentState.sig;
  }

  function readTurn(turn) {
    const out = { answer: '', thoughts: [], error: turn && turn.errorMessage ? String(turn.errorMessage) : null };
    const reply = turn && Object.values(turn).find((v) => v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).some((x) => x && typeof x === 'object' && typeof x.text === 'string'));
    if (reply) {
      for (const v of Object.values(reply)) {
        if (Array.isArray(v)) v.forEach((x) => x && typeof x.text === 'string' && out.thoughts.push(x.text));
        else if (v && typeof v === 'object' && typeof v.text === 'string') out.answer += v.text;
      }
    }
    return out;
  }

  async function agentAttachments(projectId, refs) {
    if (!refs || !refs.length) return [];
    const { map } = await ensureProjectTiles(projectId);
    const kf = (deep.state && deep.state.kindFns) || {};
    return refs.map((ref) => {
      const t = findTileIn(map, ref);
      if (!t) throw new Error('NOT_FOUND: ek ' + ref);
      if (kf.character && (() => { try { return kf.character(t); } catch { return false; } })()) return { mediaType: 'CHARACTER', nc: t.id };
      if (!t.primaryMediaId) throw new Error('UNSUPPORTED: ' + ref + ' görsel, video ya da karakter değil');
      return { mediaType: kf.video && (() => { try { return kf.video(t); } catch { return false; } })() ? 'VIDEO' : 'IMAGE', mediaId: t.primaryMediaId };
    });
  }

  async function agentAsk({ projectId: rawPid, project_id, prompt, session_id, attachments, timeout_ms = 180000 }) {
    const projectId = requireProjectId({ projectId: rawPid || project_id });
    const S = await agentSig();
    const kc = await agentAttachments(projectId, attachments);
    let sid = session_id;
    if (!sid) {
      sid = (await deep.state.core.newId()).id;
      S.register(S.service, sid, projectId);
    }
    const before = S.store.ha().get(sid);
    const turnIndex = before && Array.isArray(before[Object.keys(before).find((k) => Array.isArray(before[k]))])
      ? before[Object.keys(before).find((k) => Array.isArray(before[k]))].length : 0;
    let sendErr = null;
    S.service.sendMessage({ oa: projectId, Db: sid, Of: S.toContent({ Pc: S.toPrompt(String(prompt)), kc }), Af: 'CHAT_PAGE', Tq: turnIndex })
      .catch((e) => { sendErr = String(e); });
    const t0 = Date.now();
    let last = '', stableSince = Date.now(), turn = null;
    while (Date.now() - t0 < timeout_ms) {
      await new Promise((r) => setTimeout(r, 1000));
      if (sendErr) throw new Error('AGENT: ' + sendErr);
      const st = S.store.ha().get(sid);
      const arr = st && st[Object.keys(st).find((k) => Array.isArray(st[k]))];
      turn = arr && arr[turnIndex];
      if (!turn) continue;
      const r = readTurn(turn);
      if (r.error) return { projectId, session_id: sid, turn: turnIndex, ...r };
      const sig = r.answer + '|' + r.thoughts.length;
      if (sig !== last) { last = sig; stableSince = Date.now(); }
      else if (r.answer && Date.now() - stableSince > 6000) return { projectId, session_id: sid, turn: turnIndex, ...r };
    }
    return { projectId, session_id: sid, turn: turnIndex, ...readTurn(turn), timedOut: true };
  }

  // ------------------------------------------------ diagnostics & status
  async function signatureReport() {
    const st = await ensureModules('all');
    const C = st.core || {}, G = st.gen || {}, U = st.upload || {}, E = st.errors || {}, P = st.projects || {}, M = st.modules || {};
    const r = {
      page: location.pathname.replace(/[0-9a-f-]{36}/g, '<id>'),
      init: st.ok ? 'ok' : (st.reason || 'başarısız'),
      injector: INJ.via || null,
      injectName: st.injectName || null,
      modules: { loader: !!M.loader, projects: !!M.projects, project: !!M.project, shellComp: !!M.shellComp, loaded: [...deep.loadedMods] },
      core: { tilesSvc: !!C.tilesSvc, tilesMethod: !!C.tilesMethod, tilesQuery: !!C.tilesQuery, qcGet: !!C.qcGet, qcSet: !!C.qcSet, mediaSvc: !!C.mediaSvc, urlSigner: !!C.urlSigner, projectMetaSvc: !!C.projectMetaSvc, imageSvc: !!C.imageSvc, newId: !!C.newId, toPrompt: !!C.toPrompt, toAspectRatio: !!C.toAspectRatio },
      generation: { promptKey: !!G.promptKey, collKey: !!G.collKey, zpKey: !!G.zpKey, pnKey: !!G.pnKey, wfKey: !!G.wfKey, thinkKey: !!G.thinkKey, lastFrameKey: !!G.lastFrameKey, extDurKey: !!G.extDurKey, expKeys: !!(G.expFlagKey && G.expSettingsKey && G.expMediaKey) },
      upload: { hidden: !!U.hidden, image: !!U.image, video: !!U.video },
      media: { status: !!C.mediaStatus, failed: !!C.mediaFailed, err: !!C.mediaErr, rawUrl: !!C.mediaRawUrl, signDownload: !!C.signDownload },
      library: { tiles: !!st.lib, collOut: !!st.collOut, kinds: !!(st.kindFns && st.kindFns.scene && st.kindFns.character), video: !!(st.kindFns && st.kindFns.video), character: !!st.entityKind, characterRef: !!st.entityMedia, scene: !!st.scene, addScene: !!st.addScene },
      edit: { upscale: !!st.upscale, upscaleVideo: !!st.upscaleVideo, trim: !!st.trim, crop: !!st.crop, frame: !!st.frame, cover: !!st.thumb },
      account: { profile: !!st.profileClass, credits: !!st.creditsClass },
      projects: { create: !!P.create, list: !!P.list, tools: !!st.applets },
      errors: { table: !!E.table, message: !!E.message, extract: !!E.extract, sources: E.imageSource !== undefined },
    };
    try { await agentSig(); r.agent = true; } catch (e) { r.agent = false; r.agentNote = String(e.message || e).slice(0, 160); }
    try {
      const m = await extractExtraMutations();
      r.extra = { text: !!m.GENERATE_TEXT, decompose: !!m.DECOMPOSE_IMAGE_LAYERS, svg: !!m.GENERATE_SVG_LAYERS };
    } catch (e) {
      r.extra = { text: false, decompose: false, svg: false, note: String(e.message || e).slice(0, 160) };
    }
    return r;
  }

  function status() {
    const w = window.WIZ_global_data || {};
    const host = activeHost();
    return {
      url: location.href,
      email: w.oPEP7c || null,
      authuser: w.QrtxK != null ? String(w.QrtxK) : null,
      injector: INJ.via || null,
      modulesLoaded: [...deep.loadedMods],
      hasApplet: !!host,
      appletUrl: host ? host.url : null,
      compileAvailable: !!lastCompile,
      compileUrl: lastCompile ? lastCompile.url : null,
      visible: document.visibilityState,
    };
  }

  function reply(rid, ok, value) {
    const msg = ok ? { rid, ok: true, result: value } : { rid, ok: false, error: String(value && value.message ? value.message : value) };
    document.dispatchEvent(new CustomEvent(RES_EVENT, { detail: JSON.stringify(msg) }));
  }

  document.addEventListener(REQ_EVENT, (e) => {
    let msg;
    try { msg = JSON.parse(e.detail); } catch { return; }
    const { rid, op } = msg;
    const handle = (p, errType) => p.then(
      (r) => reply(rid, true, r),
      (err) => reply(rid, false, errType ? typedFrom(err, errType) : err),
    );
    if (op === 'status') return reply(rid, true, status());
    if (op === 'getCompile') return reply(rid, true, lastCompile);
    if (op === 'generateImage') return handle(generateImage(msg.payload || {}), 'FLOW_GEN_IMAGE');
    if (op === 'generateVideo') return handle(generateVideo(msg.payload || {}), 'FLOW_GEN_VIDEO');
    if (op === 'generateText') return handle(generateText(msg.payload || {}), 'FLOW_GEN_TEXT');
    if (op === 'decomposeLayers') return handle(decomposeLayers(msg.payload || {}), 'FLOW_GEN_IMAGE');
    if (op === 'generateSvgLayers') return handle(generateSvgLayers(msg.payload || {}), 'FLOW_GEN_IMAGE');
    if (op === 'upload') return handle(uploadMedia(msg.payload || {}), 'FLOW_GEN_IMAGE');
    if (op === 'getMedia') return handle(getMedia(msg.payload || {}));
    if (op === 'collection') return handle(collectionOp(msg.payload || {}), 'FLOW_GEN_IMAGE');
    if (op === 'agent') return handle(agentAsk(msg.payload || {}));
    if (op === 'library') return handle(library(msg.type, msg.payload || {}), 'FLOW_GEN_IMAGE');
    if (op === 'account') return handle(account());
    if (op === 'projects') return handle(projects(msg.type, msg.payload || {}), 'FLOW_GEN_IMAGE');
    if (op === 'errors') {
      return handle(ensureModules('project').then(() => ({
        catalog: errorCatalog(),
        recent: errs.recent.slice(-10),
        failures: [...errs.failures].slice(-10).map(([k, v]) => ({ mediaId: k, ...v })),
      })));
    }
    if (op === 'signatures') return handle(signatureReport());
    if (op === 'source') {
      return handle(ensureModules('all').then(() => loadFlowSource()).then((src) => ({ url: location.href, length: src.length, source: src })));
    }
    if (op === 'deepStatus') {
      return handle(ensureModules('project').then((st) => ({
        ok: !!(st.ok && st.core && st.core.tilesSvc && st.core.mediaSvc),
        direct: true,
        injector: INJ.via || null,
        modulesLoaded: [...deep.loadedMods],
        reason: st.reason || null,
      })));
    }
    if (op === 'call') {
      return callApplet(msg.type, msg.payload, msg.timeoutMs || 300000).then(
        (r) => reply(rid, true, r),
        (err) => reply(rid, false, decorateError(err, msg.type, msg.payload)),
      );
    }
    reply(rid, false, new Error('unknown op ' + op));
  });

  Object.defineProperty(window, '__flowMcpBridge', { value: { status }, enumerable: false });
})();
