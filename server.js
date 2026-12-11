// 聽見公車 後端：保管 TDX 金鑰、向 TDX 抓到站資料，並提供前端網頁
// 需要 Node.js 21.7 以上（使用內建 fetch 與 process.loadEnvFile），不用安裝任何套件
//
// GET /api/eta?lat=..&lon=..   查這個位置附近的站牌（半徑 RADIUS 公尺）
// GET /api/direct?dest=臺北車站[&lat=..&lon=..]  附近站牌有哪些公車直達目的地；沒有直達時找轉乘一次
// GET /api/legs?q=[{stop,route,dir,src}]  轉乘那班車在轉乘站的剩餘時間
// GET /api/ride?src=..&route=RouteUID&dir=0  這條路線每台車目前在哪一站（下車提醒）
// GET /api/status              TDX 呼叫額度使用情形（每分鐘上限、排隊數）
// GET /api/raw                 除錯用：看 TDX 回傳的原始欄位
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

// 站牌和路網這種「不常變」的大資料，壓縮後存在 data/ 資料夾，而且要放進 git：
// Render 每次部署、重啟或睡醒都會清掉伺服器上的檔案，有這份資料才不用一啟動就重新下載（以前要等三分鐘）。
// 每天在背景向 TDX 更新一次，更新期間繼續用舊資料。剩餘時間、公車位置這些即時資料則每次都向 TDX 查，不會存在這裡
const DATA = path.join(__dirname, 'data');
const DAY = 24 * 3600 * 1000;
function readData(name) {
  let best = null;   // data/ 的壓縮檔和舊版的 .json 都試，用比較新的那份
  for (const [file, gz] of [[path.join(DATA, name + '.json.gz'), true], [path.join(__dirname, name + '.json'), false]]) {
    try {
      const buf = fs.readFileSync(file);
      const d = JSON.parse(gz ? zlib.gunzipSync(buf) : buf);
      if (!best || d.at > best.at) best = d;
    } catch { /* 沒有這個檔案 */ }
  }
  return best;
}
function writeData(name, obj) {
  fs.mkdir(DATA, { recursive: true }, () => zlib.gzip(JSON.stringify(obj), { level: 9 }, (err, buf) => {
    if (err) return console.warn(`[${name}] 無法壓縮：`, err.message);
    fs.writeFile(path.join(DATA, name + '.json.gz'), buf, e => { if (e) console.warn(`[${name}] 無法寫入：`, e.message); });
  }));
}
const ageText = at => { const h = Math.round((Date.now() - at) / 3600000); return h < 24 ? `${h} 小時前` : `${Math.round(h / 24)} 天前`; };

try { process.loadEnvFile(path.join(__dirname, '.env')); } catch { /* 沒有 .env 就用模擬模式 */ }
const ID = (process.env.TDX_CLIENT_ID || '').trim();
const SECRET = (process.env.TDX_CLIENT_SECRET || '').trim();
const STOP_NAME = (process.env.STOP_NAME || '國立臺北教育大學').trim();
const RADIUS = Math.min(800, Math.max(100, Number(process.env.RADIUS) || 300));
const PORT = Number(process.env.PORT) || 3000;
// 監聽位址：本機開發用 127.0.0.1（只有自己的電腦連得到）。
// 在 Render 上（平台會設 RENDER 環境變數）自動改用 0.0.0.0，外面的連線才進得來；其他平台可以自己設 HOST=0.0.0.0
const HOST = (process.env.HOST || (process.env.RENDER ? '0.0.0.0' : '127.0.0.1')).trim();
const LIVE = Boolean(ID && SECRET);

const BASE = 'https://tdx.transportdata.tw/api/basic/v2/Bus';
const ADV = 'https://tdx.transportdata.tw/api/advanced/v2/Bus';
const TOKEN_URL = 'https://tdx.transportdata.tw/auth/realms/TDXConnect/protocol/openid-connect/token';
// 大臺北公車包含臺北市、新北市的市區公車，1550A 這類屬於公路客運（InterCity）
const SOURCES = ['City/Taipei', 'City/NewTaipei', 'InterCity'];
const BEARING = { E: '向東', W: '向西', S: '向南', N: '向北', NE: '向東北', NW: '向西北', SE: '向東南', SW: '向西南' };
const MAX_GROUPS = 6;               // 附近站位最多列幾個
// 到站資料多久向 TDX 更新一次（秒），前端也照這個間隔來拿；額度不夠就調大
const REFRESH = Math.max(15, Number(process.env.REFRESH) || 60);
const ETA_TTL = REFRESH * 1000;
const META_TTL = 12 * 3600 * 1000;  // 站位、路線終點快取 12 小時

// ---------- 工具 ----------
const odataStr = s => `'${String(s).replace(/'/g, "''")}'`;
const zh = o => (o && (o.Zh_tw ?? o)) || '';
const byName = (a, b) => a.route.localeCompare(b.route, 'zh-Hant', { numeric: true });
function meters(lat1, lon1, lat2, lon2) {
  const R = 6371000, rad = d => d * Math.PI / 180;
  const a = Math.sin(rad(lat2 - lat1) / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lon2 - lon1) / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(a)));
}
function parseLoc(u) {
  if (!u.searchParams.has('lat')) return null;
  const lat = Number(u.searchParams.get('lat')), lon = Number(u.searchParams.get('lon'));
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) throw new Error('座標格式錯誤');
  return { lat: Math.round(lat * 1e5) / 1e5, lon: Math.round(lon * 1e5) / 1e5 };  // 約 1 公尺精度就夠了
}

// ---------- TDX ----------
let token = null, tokenExp = 0;
async function getToken() {
  if (token && Date.now() < tokenExp) return token;
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: ID, client_secret: SECRET })
  });
  if (!res.ok) throw new Error(`換 Token 失敗（HTTP ${res.status}），請檢查 .env 的金鑰`);
  const j = await res.json();
  token = j.access_token;
  tokenExp = Date.now() + Math.max(60, (j.expires_in || 3600) - 300) * 1000; // 提早 5 分鐘換新
  return token;
}
// TDX 有呼叫次數上限（超過會回 HTTP 429）。這裡用「任何 61 秒內最多 perMinute 次」來控制：
// 額度還有剩就馬上呼叫（不必每次等 12 秒），用完才排隊等。
// 排隊分兩種優先順序：使用者正在等的查詢（USER）先走，背景下載路網、站牌、路線終點（BG）在後面。
// 使用者的查詢預估要等太久（超過 MAX_WAIT）就直接回「人太多」，不要讓請求越積越多
// 啟動時先用 .env 的 TDX_PER_MINUTE（預設 5），讀到 TDX 回傳的實際上限後再自動調整
const START_LIMIT = Math.max(1, Number(process.env.TDX_PER_MINUTE) || 5);
const USER = 0, BG = 1;
const WINDOW = 61000, MIN_GAP = 250, MAX_WAIT = 20000;   // 使用者最多排隊 20 秒，超過就請他稍後再試（前端會自動重試）
let perMinute = START_LIMIT;
const RESERVE_MAX = 2;
let RESERVE = Math.min(RESERVE_MAX, START_LIMIT - 1);
const recent = [];            // 最近 61 秒內每次呼叫的時間
const queue = [[], []];       // [使用者, 背景]
let pumpTimer = null;
function learnLimit(res) {
  const lim = Number(res.headers.get('x-ratelimit-limit-minute'));
  if (lim > 0 && lim !== perMinute) {
    perMinute = lim;
    RESERVE = Math.min(RESERVE_MAX, lim - 1);
    console.log(`TDX 每分鐘上限 ${lim} 次`);
  }
  // 同一組金鑰可能也在別的地方使用（例如另一台伺服器），TDX 說剩下的次數比我們算的少，就照 TDX 的
  const rem = res.headers.get('x-ratelimit-remaining-minute');
  if (rem != null && Number.isFinite(+rem)) {
    prune();
    while (recent.length < perMinute - Number(rem)) recent.push(Date.now());
    recent.sort((a, b) => a - b);
  }
}
function prune() { const t = Date.now() - WINDOW; while (recent.length && recent[0] <= t) recent.shift(); }
function slotWait() {
  prune();
  const gap = recent.length ? recent[recent.length - 1] + MIN_GAP - Date.now() : 0;
  if (recent.length < perMinute) return Math.max(0, gap);
  return Math.max(gap, recent[recent.length - perMinute] + WINDOW - Date.now());
}
// 預估排在後面的使用者查詢要等多久（毫秒）
function estimateWait() {
  prune();
  const k = recent.length + queue[USER].length - perMinute;   // 前面還要先用掉幾次
  if (k < 0) return 0;
  if (k < recent.length) return Math.max(0, recent[k] + WINDOW - Date.now());
  return Math.ceil((k - recent.length + 1) / perMinute) * WINDOW;
}
function pump() {
  clearTimeout(pumpTimer); pumpTimer = null;
  for (;;) {
    const q = queue[USER].length ? queue[USER] : queue[BG].length ? queue[BG] : null;
    if (!q) return;
    let w = Math.max(slotWait(), coolUntil - Date.now());
    // 背景工作只用到「上限減 RESERVE」，留幾次給隨時可能進來的使用者
    if (q === queue[BG] && recent.length >= perMinute - RESERVE) w = Math.max(w, recent[recent.length - (perMinute - RESERVE)] + WINDOW - Date.now(), 50);
    if (w > 0) { pumpTimer = setTimeout(pump, w); return; }
    recent.push(Date.now());
    q.shift()();
  }
}
function throttle(prio) {
  if (prio === USER) {
    const w = Math.max(estimateWait(), coolUntil - Date.now());
    if (w > MAX_WAIT) return Promise.reject(busyError(w));
  }
  return new Promise(resolve => { queue[prio].push(resolve); pump(); });
}
const busyError = w => Object.assign(new Error('現在查詢的人比較多，請稍後再試'), { busy: true, retry: Math.ceil(w / 1000) });
const status = () => { prune(); return { perMinute, usedLastMinute: recent.length, waitingUser: queue[USER].length, waitingBackground: queue[BG].length }; };
// 被限流（429）時暫停呼叫一段時間，不要一直重試，以免把額度用得更兇
let coolUntil = 0;
const coolError = () => new Error('TDX 呼叫次數到上限，請稍後再試');
async function tdx(p, params = {}, prio = USER) {
  if (prio === USER && Date.now() + MAX_WAIT < coolUntil) throw coolError();
  // NearBy 這類進階 API 在 /api/advanced 底下
  const url = `${p.startsWith('adv:') ? ADV + '/' + p.slice(4) : BASE + '/' + p}?${new URLSearchParams({ ...params, $format: 'JSON' })}`;
  const auth = 'Bearer ' + await getToken();
  await throttle(prio);
  const res = await fetch(url, { headers: { authorization: auth } });
  learnLimit(res);
  if (res.status === 429) {
    const ra = Number(res.headers.get('retry-after'));
    coolUntil = Date.now() + Math.max(15, Number.isFinite(ra) && ra > 0 ? ra : 60) * 1000;
    const info = [...res.headers].filter(([k]) => /retry|rate|limit|quota/i.test(k)).map(([k, v]) => `${k}: ${v}`).join('，');
    const body = (await res.text().catch(() => '')).slice(0, 200);
    console.warn(`[429] ${p}｜${info || '沒有限流標頭'}｜${body}`);
    throw coolError();
  }
  if (res.status === 401) token = null;
  if (!res.ok) throw new Error(`TDX ${p} 回應 HTTP ${res.status}`);
  return res.json();
}

// 站位：用站名或用座標找出站牌（每個 StopUID 是一根站牌）
// 站牌位置很少變動，所以快取 12 小時；座標取到小數第 3 位（約 100 公尺）共用快取，
// 查詢半徑多加 150 公尺，再用使用者的精確位置篩選，才不會漏掉邊緣的站牌
// 站牌和路線資料存成 cache.json，重開伺服器時不必重查，省下額度
const CACHE_FILE = path.join(__dirname, 'cache.json');
const poleCache = new Map(), routeCache = new Map();
try {
  const c = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
  for (const [k, v] of c.poles || []) poleCache.set(k, v);
  for (const [k, v] of c.routes || []) routeCache.set(k, v);
} catch { /* 第一次執行還沒有快取檔 */ }
let saveTimer = null;
function saveCache() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    fs.writeFile(CACHE_FILE, JSON.stringify({ poles: [...poleCache], routes: [...routeCache] }), err => {
      if (err) console.warn('[cache] 無法寫入 cache.json：', err.message);
    });
  }, 1000);
}

const CELL = 0.002;   // 約 200 公尺一格，用來找附近的站牌
const cellOf = (lat, lon) => Math.round(lat / CELL) + ',' + Math.round(lon / CELL);
// 全部站牌（含方向 Bearing）一次下載存成 data/stops.json.gz，每天在背景更新一次。
// 有這份資料後，找附近站牌完全在本機計算，不用呼叫 TDX；還沒下載好之前，才改用逐一查詢
const STOPS_TTL = DAY;   // 每天更新一次
let stopList = null, stopGrid = null, stopsLoading = null;
function indexStops(list) {
  const g = new Map();
  for (const p of list) {
    if (!Number.isFinite(p[4])) continue;
    const c = cellOf(p[4], p[5]);
    if (!g.has(c)) g.set(c, []);
    g.get(c).push(p);
  }
  return g;
}
function loadStops() {
  if (stopList && Date.now() - stopList.at < STOPS_TTL) return;
  if (stopsLoading || !LIVE) return;
  stopsLoading = (async () => {
    console.log('下載全部站牌中（每個來源 1 次呼叫，背景進行）…');
    const list = [];
    for (const src of SOURCES) {
      const base = { $top: 200000 };
      let rows;
      try { rows = await tdx(`Stop/${src}`, { ...base, $select: 'StopUID,StopName,StopPosition,Bearing' }, BG); }
      catch (e) { if (!/HTTP 400/.test(e.message)) throw e; rows = await tdx(`Stop/${src}`, base, BG); }
      // [StopUID, 來源, 站名, 方向, 緯度, 經度]
      for (const r of rows) list.push([r.StopUID, src, zh(r.StopName), r.Bearing || '', r.StopPosition?.PositionLat ?? null, r.StopPosition?.PositionLon ?? null]);
      console.log(`  站牌 ${src}：${rows.length} 個`);
    }
    stopList = { at: Date.now(), list };
    stopGrid = indexStops(list);
    writeData('stops', stopList);
  })().catch(e => console.warn('[stops]', e.message)).finally(() => { stopsLoading = null; });
}
stopList = readData('stops');
if (stopList) { stopGrid = indexStops(stopList.list); console.log(`已載入站牌（${stopList.list.length} 個，${ageText(stopList.at)}更新）`); }
// 本機找附近站牌：RADIUS 公尺內，用 200 公尺一格的格子只看附近幾格
function localPoles(loc) {
  const [cy, cx] = cellOf(loc.lat, loc.lon).split(',').map(Number);
  const span = Math.ceil(RADIUS / 200) + 1, out = [];
  for (let dy = -span; dy <= span; dy++) for (let dx = -span; dx <= span; dx++) {
    for (const [uid, src, name, bearing, lat, lon] of stopGrid.get(`${cy + dy},${cx + dx}`) || []) {
      const dist = meters(loc.lat, loc.lon, lat, lon);
      if (dist <= RADIUS) out.push({ uid, src, name, bearing, lat, lon, dist });
    }
  }
  return out;
}

async function findPoles(loc) {
  if (loc && stopGrid) return localPoles(loc);
  if (loc) loadStops();   // 背景下載，下一次就能在本機找
  const ck = loc ? `${loc.lat.toFixed(3)},${loc.lon.toFixed(3)}` : 'name:' + STOP_NAME;
  let raw = poleCache.get(ck);
  if (!raw || Date.now() - raw.at > META_TTL) {
    const params = loc
      ? { $spatialFilter: `nearby(${loc.lat.toFixed(3)}, ${loc.lon.toFixed(3)}, ${RADIUS + 150})` }
      : { $filter: `StopName/Zh_tw eq ${odataStr(STOP_NAME)}` };
    const list = [], errors = [];
    for (const src of SOURCES) {
      try {
        for (const s of await tdx(`Stop/${src}`, params)) {
          const p = s.StopPosition || {};
          list.push({ uid: s.StopUID, src, name: zh(s.StopName), bearing: s.Bearing || '', lat: p.PositionLat, lon: p.PositionLon });
        }
      } catch (e) { errors.push(e.message); }
    }
    if (errors.length) console.warn('[stop]', errors.join('；'));
    if (!list.length && errors.length) throw new Error(errors[0]);
    raw = { at: Date.now(), list };
    if (!errors.length) { poleCache.set(ck, raw); saveCache(); }   // 有錯就不快取，下次重查
    if (poleCache.size > 500) poleCache.delete(poleCache.keys().next().value);
  }
  return raw.list
    .map(p => ({ ...p, dist: loc && Number.isFinite(p.lat) ? meters(loc.lat, loc.lon, p.lat, p.lon) : null }))
    .filter(p => !loc || (p.dist != null && p.dist <= RADIUS));
}

// 路線終點（RouteUID → 路線資料）。在背景查，不讓使用者等；查到後下一次更新就會顯示「往 哪裡」
let routesBusy = false;
async function getRoutes(rows) {
  if (routesBusy) return;
  routesBusy = true;
  try {
    for (const src of SOURCES) {
      const need = [...new Set(rows.filter(r => r._src === src).map(r => r.RouteUID))]
        .filter(u => u && !(routeCache.get(u)?.at > Date.now() - META_TTL));
      for (let i = 0; i < need.length; i += 20) {   // 一次最多查 20 條，避免網址太長
        const part = need.slice(i, i + 20);
        const list = await tdx(`Route/${src}`, { $filter: part.map(u => `RouteUID eq ${odataStr(u)}`).join(' or ') }, BG).catch(() => []);
        for (const r of list) routeCache.set(r.RouteUID, { at: Date.now(), r });
        if (list.length) saveCache();
      }
    }
  } finally { routesBusy = false; }
}
function destination(row) {
  const r = routeCache.get(row.RouteUID)?.r;
  if (!r) return '';
  const sub = (r.SubRoutes || []).find(s => s.SubRouteUID === row.SubRouteUID && s.Direction === row.Direction);
  const head = sub && zh(sub.Headsign);
  if (head) return String(head).replace(/^.*?往/, '').trim() || head;
  // 去程（0）往終點站，返程（1）往起點站
  return row.Direction === 1 ? (r.DepartureStopNameZh || '') : (r.DestinationStopNameZh || '');
}

// ---------- 路網：直達與轉乘一次 ----------
// 一次下載每個來源「所有路線依序停靠的站」（StopOfRoute），3 次呼叫就有整個路網，
// 存成 network.json，每天更新一次。之後直達、轉乘都在本機計算，幾乎不用額度
const NET_TTL = DAY;   // 每天更新一次
let net = null, netIdx = null, netLoading = null;

async function fetchStopOfRoute(src) {
  const base = { $top: 100000 };
  try { return await tdx(`StopOfRoute/${src}`, { ...base, $select: 'RouteUID,RouteName,SubRouteUID,Direction,Stops' }, BG); }
  catch (e) {
    if (!/HTTP 400/.test(e.message)) throw e;
    return tdx(`StopOfRoute/${src}`, base, BG);   // 不支援 $select 時改抓完整資料
  }
}
function getNetwork() {
  if (net && Date.now() - net.at < NET_TTL) return Promise.resolve(net);
  if (!netLoading) {
    netLoading = (async () => {
      console.log('下載公車路網中（每個來源 1 次呼叫）…');
      const seqs = [];
      for (const src of SOURCES) {
        const list = await fetchStopOfRoute(src);
        for (const r of list) {
          seqs.push({
            uid: r.RouteUID, sub: r.SubRouteUID || r.RouteUID, dir: r.Direction, src,
            name: zh(r.RouteName),
            stops: (r.Stops || []).slice().sort((a, b) => (a.StopSequence ?? 0) - (b.StopSequence ?? 0))
              .map(x => [x.StopUID, zh(x.StopName), x.StopPosition?.PositionLat ?? null, x.StopPosition?.PositionLon ?? null])
          });
        }
        console.log(`  ${src}：${list.length} 條（含方向）`);
      }
      net = { at: Date.now(), seqs };
      netIdx = buildIndex(seqs);
      writeData('network', net);
      return net;
    })().finally(() => { netLoading = null; });
    netLoading.catch(e => console.warn('[network]', e.message));
  }
  return net ? Promise.resolve(net) : netLoading;   // 有舊路網就先用，背景更新
}

// 站名比對：台→臺、拿掉空白和括號、捷運站不分「捷運」和「站」，兩邊用同樣規則處理
const norm = s => String(s || '').replace(/台/g, '臺').replace(/[(（].*?[)）]/g, '').replace(/\s/g, '').replace(/^捷運/, '').replace(/站$/, '');
function buildIndex(seqs) {
  const bySub = new Map(), byName = new Map(), grid = new Map();
  seqs.forEach((q, si) => {
    bySub.set(q.sub + '|' + q.dir, si);
    if (!bySub.has(q.uid + '|' + q.dir)) bySub.set(q.uid + '|' + q.dir, si);
    q.stops.forEach(([, name, lat, lon], i) => {
      const n = norm(name);
      if (!byName.has(n)) byName.set(n, []);
      byName.get(n).push([si, i]);
      if (Number.isFinite(lat)) {
        const c = cellOf(lat, lon);
        if (!grid.has(c)) grid.set(c, []);
        grid.get(c).push([si, i]);
      }
    });
  });
  return { bySub, byName, grid };
}

// 啟動時讀取上次存的路網
net = readData('network');
if (net) { netIdx = buildIndex(net.seqs); console.log(`已載入路網（${net.seqs.length} 條路線方向，${ageText(net.at)}更新）`); }

const GONE = new Set([2, 3, 4]);   // TDX StopStatus：2 交管不停靠、3 末班車已過、4 今日未營運，這些車搭不到
const WALK = 0.8;          // 視障者步行速度抓每秒 0.8 公尺
const RIDE = 100;          // 公車每站大約 100 秒，只用來排序和粗估
const XFER_NEAR = 30;      // 30 公尺內算「同一個站牌」轉乘
const XFER_MAX = 200;      // 轉乘最多走 200 公尺
const CROSS_PENALTY = 300; // 要換到別的站牌（可能要過馬路）時，排序上多算 5 分鐘

// 某條路線（si）在某站（i）附近，有哪些「別的路線」可以轉乘：同名站牌，或 XFER_MAX 公尺內的站牌
function transfersAt(si, i) {
  const [, name, lat, lon] = net.seqs[si].stops[i];
  const out = new Map();   // sj → { j, walk }
  const add = (sj, j) => {
    if (sj === si) return;
    const [, , la, lo] = net.seqs[sj].stops[j];
    const d = Number.isFinite(lat) && Number.isFinite(la) ? meters(lat, lon, la, lo) : 0;
    if (d > XFER_MAX) return;
    const old = out.get(sj);
    if (!old || d < old.walk) out.set(sj, { j, walk: d });
  };
  for (const [sj, j] of netIdx.byName.get(norm(name)) || []) add(sj, j);
  if (Number.isFinite(lat)) {
    const [cy, cx] = cellOf(lat, lon).split(',').map(Number);
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      for (const [sj, j] of netIdx.grid.get(`${cy + dy},${cx + dx}`) || []) add(sj, j);
    }
  }
  return out;
}

// 轉乘站的到站時間：指定「站牌 + 路線 + 方向」查剩餘時間。同一個來源的全部項目合成一次呼叫
const legCache = new Map();
const legKey = l => `${l.stop}|${l.route}|${l.dir}`;
async function legEtas(legs) {
  const out = {}, need = new Map();
  for (const l of legs) {
    const k = legKey(l), hit = legCache.get(k);
    if (hit && Date.now() - hit.at < ETA_TTL) continue;
    if (!need.has(l.src)) need.set(l.src, new Map());
    need.get(l.src).set(k, l);
  }
  for (const [src, m] of need) {
    const list = [...m.values()];
    for (let i = 0; i < list.length; i += 20) {
      const part = list.slice(i, i + 20);
      const filter = part.map(l => `(StopUID eq ${odataStr(l.stop)} and RouteUID eq ${odataStr(l.route)} and Direction eq ${Number(l.dir)})`).join(' or ');
      const rows = await tdx(`EstimatedTimeOfArrival/${src}`, { $filter: filter });
      const at = Date.now();
      for (const l of part) legCache.set(legKey(l), { at, eta: null, status: null });   // 查不到就記成沒有資料
      for (const r of rows) {
        const k = legKey({ stop: r.StopUID, route: r.RouteUID, dir: r.Direction });
        const old = legCache.get(k); if (!old) continue;
        const eta = Number.isFinite(r.EstimateTime) ? r.EstimateTime : null;
        if (old.eta == null || (eta != null && eta < old.eta)) legCache.set(k, { at, eta, status: Number.isFinite(r.StopStatus) ? r.StopStatus : 0 });
      }
    }
  }
  for (const l of legs) {
    const hit = legCache.get(legKey(l)); if (!hit) continue;
    const pass = Math.floor((Date.now() - hit.at) / 1000);
    out[legKey(l)] = { eta: hit.eta == null ? null : Math.max(0, hit.eta - pass), status: hit.status };
  }
  if (legCache.size > 500) legCache.delete(legCache.keys().next().value);
  return out;
}

// 一段搭車路程：從上車站到下車站依序經過的站牌（下車提醒用）
function seg(si, a, b) {
  const q = net.seqs[si];
  return { src: q.src, uid: q.uid, dir: q.dir, route: q.name, stops: q.stops.slice(a, b + 1) };
}

// ---------- 公車目前位置（下車提醒） ----------
// RealTimeNearStop：每台車目前在哪一站（進站或離站）。同一路線同一方向的所有車一次查完，15 秒內共用
const rideCache = new Map();
const RIDE_TTL = 15000;
async function rideBuses(src, route, dir) {
  const k = `${src}|${route}|${dir}`, hit = rideCache.get(k);
  if (hit && Date.now() - hit.at < RIDE_TTL) return hit.buses;
  const rows = await tdx(`RealTimeNearStop/${src}`, { $filter: `RouteUID eq ${odataStr(route)} and Direction eq ${dir}` });
  const buses = rows.filter(r => r.PlateNumb && r.PlateNumb !== '-1').map(r => ({
    plate: r.PlateNumb, stop: r.StopUID, name: zh(r.StopName), seq: r.StopSequence ?? null,
    event: r.A2EventType ?? null,   // 0 離站、1 進站
    time: r.GPSTime || r.SrcUpdateTime || null
  }));
  rideCache.set(k, { at: Date.now(), buses });
  if (rideCache.size > 200) rideCache.delete(rideCache.keys().next().value);
  return buses;
}

async function plan(loc, dest) {
  const nd = norm(dest);
  if (!nd) throw new Error('請輸入目的地');
  // 沒有路網資料時馬上告訴使用者，不要讓人空等下載；路網過期的話這次先用舊的，背景再更新
  if (!net) { getNetwork().catch(() => {}); throw Object.assign(new Error('路線資料準備中，請稍後再試'), { busy: true, retry: 60 }); }
  getNetwork().catch(() => {});
  await liveEta(loc);   // 確保附近站牌和到站資料已經在快取裡
  const hit = etaCache.get(loc ? `${loc.lat},${loc.lon}` : 'name');
  if (!hit) throw new Error('附近站牌資料還沒準備好，請稍後再試');
  const now = adjust(hit);

  // 目的地：每條路線上「符合目的地」最早出現的位置。站名完全相符優先，沒有才用部分相符
  const destOf = (exactOnly) => {
    const m = new Map();
    net.seqs.forEach((q, si) => q.stops.forEach(([, name], i) => {
      const n = norm(name);
      if (n === nd || (!exactOnly && nd.length >= 2 && n.includes(nd))) {
        if (!m.has(si)) m.set(si, []);
        m.get(si).push(i);
      }
    }));
    return m;
  };
  let dmap = destOf(true);
  const exact = dmap.size > 0;
  if (!exact) dmap = destOf(false);
  const firstAfter = (si, k) => (dmap.get(si) || []).find(i => i > k);
  const matches = [...new Set([...dmap].flatMap(([si, is]) => is.map(i => net.seqs[si].stops[i][1])))].slice(0, 8);

  // 起點：附近站牌上每條路線（含方向、上車的站）
  // 搭不到的車不推薦：交管不停靠（2）、末班車已過（3）、今日未營運（4）。
  // 尚未發車（1）可能等一下就發車，保留但排在有到站時間的車後面
  const cands = [], gone = [];
  hit.data.stops.forEach((s, gi) => s.routes.forEach((r, ri) => {
    if (!r._k) return;
    const [uid, sub, dir, stopUID] = r._k;
    const si = netIdx.bySub.get(sub + '|' + dir) ?? netIdx.bySub.get(uid + '|' + dir);
    if (si == null) return;
    const from = net.seqs[si].stops.findIndex(([u]) => u === stopUID);
    if (from < 0) return;
    if (GONE.has(r.status)) { gone.push({ si, from, route: r.route, status: r.status }); return; }
    cands.push({ g: now.stops[gi], r: now.stops[gi].routes[ri], si, from });
  }));
  // 本來可以直達、但今天搭不到的路線，告訴使用者為什麼沒列出
  const skipped = [...new Map(gone.filter(x => firstAfter(x.si, x.from) != null).map(x => [x.route, { route: x.route, status: x.status }])).values()];
  const skippedXfer = [];
  const walkTo = g => (g.dist != null ? Math.round(g.dist / WALK) : 0);
  const board = c => {
    const walk = walkTo(c.g);
    return {
      stopId: c.g.id, stopName: c.g.name, dist: c.g.dist, lat: c.g.lat, lon: c.g.lon,
      route: c.r.route, to: c.r.to, eta: c.r.eta, status: c.r.status, walk,
      mayMiss: c.r.eta != null && c.g.dist != null && c.r.eta < walk,
      plate: c.r.plate || null   // 下一班車的車牌，上車時用來認出是哪一台
    };
  };
  const start = c => (c.r.eta == null ? null : Math.max(c.r.eta, walkTo(c.g)));

  // 直達
  const directBest = new Map();
  for (const c of cands) {
    const i = firstAfter(c.si, c.from);
    if (i == null) continue;
    const s0 = start(c);
    const score = (s0 ?? 3600) + (i - c.from) * RIDE;
    const key = c.r.route + '|' + net.seqs[c.si].dir;
    const old = directBest.get(key);
    if (!old || score < old.score) directBest.set(key, { score, opt: { ...board(c), alight: net.seqs[c.si].stops[i][1], stops: i - c.from, ride: seg(c.si, c.from, i) } });
  }
  const direct = [...directBest.values()].sort((a, b) => a.score - b.score).map(x => x.opt);

  // 轉乘一次（只在沒有直達時計算）
  let transfers = [];
  if (!direct.length) {
    const best = new Map();
    for (const c of cands) {
      const A = net.seqs[c.si];
      for (let j = c.from + 1; j < A.stops.length && j <= c.from + 45; j++) {
        for (const [sj, t] of transfersAt(c.si, j)) {
          const B = net.seqs[sj];
          if (B.name === A.name) continue;
          const k = firstAfter(sj, t.j);
          if (k == null) continue;
          const s0 = start(c);
          const score = (s0 ?? 3600) + (j - c.from) * RIDE + t.walk / WALK + (t.walk > XFER_NEAR ? CROSS_PENALTY : 0) + (k - t.j) * RIDE;
          const key = A.name + '|' + A.dir + '>' + B.name + '|' + B.dir;
          const old = best.get(key);
          if (!old || score < old.score) {
            best.set(key, {
              score, opt: {
                ...board(c),
                alight: A.stops[j][1], stops: j - c.from, ride: seg(c.si, c.from, j),
                transfer: {
                  route: B.name, board: B.stops[t.j][1], walk: t.walk, sameStop: t.walk <= XFER_NEAR,
                  leg: { stop: B.stops[t.j][0], route: B.uid, dir: B.dir, src: B.src },
                  arrive: s0 == null ? null : Math.round(s0 + (j - c.from) * RIDE + t.walk / WALK),   // 粗估幾秒後走到轉乘站牌
                  lat: B.stops[t.j][2], lon: B.stops[t.j][3],
                  alight: B.stops[k][1], stops: k - t.j, to: B.stops[B.stops.length - 1][1],
                  ride: seg(sj, t.j, k)
                },
                minutes: Math.round(((s0 ?? 0) + (j - c.from) * RIDE + t.walk / WALK + (k - t.j) * RIDE) / 60)
              }
            });
          }
        }
      }
    }
    // 依總時間排序（換站牌轉乘已多算 5 分鐘）；同一條第一段路線最多留 2 個方案，避免清單都是同一班車
    const perFirst = new Map();
    transfers = [...best.values()]
      .sort((a, b) => a.score - b.score)
      .filter(x => { const n = perFirst.get(x.opt.route) || 0; perFirst.set(x.opt.route, n + 1); return n < 2; })
      .slice(0, 5).map(x => x.opt);
  }
  if (transfers.length) {
    try {
      const legs = await legEtas(transfers.map(o => o.transfer.leg));
      for (const o of transfers) {
        const x = o.transfer;
        Object.assign(x, legs[legKey(x.leg)] || { eta: null, status: null });
        // 第二段停駛（尚未發車、交管不停靠、末班車已過、今日未營運）就標記起來
        x.unavailable = [1, 2, 3, 4].includes(x.status);
        // 有第二段的即時時間時，總時間改成：走到轉乘站牌和第二班車到站，取比較晚的，再加上第二段車程
        if (x.eta != null && x.arrive != null) {
          o.minutes = Math.round((Math.max(x.arrive, x.eta) + x.stops * RIDE) / 60);
          x.wait = Math.max(0, x.eta - x.arrive);   // 粗估在轉乘站要等多久
        }
      }
      // 第二段搭不到（交管不停靠、末班車已過、今日未營運）的方案直接拿掉
      transfers = transfers.filter(o => {
        if (!GONE.has(o.transfer.status)) return true;
        if (!skippedXfer.some(x => x.route === o.transfer.route)) skippedXfer.push({ route: o.transfer.route, status: o.transfer.status });
        return false;
      });
      // 能搭的排前面，再依總時間排序
      transfers.sort((p, q) => (p.transfer.unavailable - q.transfer.unavailable) || (p.minutes - q.minutes));
    } catch (e) {
      console.warn('[legs]', e.message);
      for (const o of transfers) o.transfer.legPending = true;   // 前端會顯示「稍後更新」並自動再查
    }
  }
  return { dest, exact, matches, direct, options: direct, transfers, skipped, skippedXfer, checked: cands.length, networkAge: Math.round((Date.now() - net.at) / 60000), refresh: REFRESH };
}


// 到站時間依「站牌」快取：附近的使用者、同一個人位置稍微移動，都共用同一份資料。
// 同時有好幾個請求要查同一個站牌時，只向 TDX 查一次，其他請求等同一個結果
const ETA_BATCH = 80;   // 一次呼叫最多查幾個站牌（臺北市同一根站牌每條路線各有一個 StopUID，附近常有上百個）
const uidEta = new Map(), uidWait = new Map();   // StopUID → { at, rows } / 查詢中的 Promise
// 有使用者位置時，先試 EstimatedTimeOfArrival/NearBy：一次呼叫就拿到附近所有縣市、客運的到站時間
// （不然臺北市、新北市、公路客運要各查一次）。TDX 不支援時自動改回逐一查詢
let nearbyOK = true;
const nearWait = new Map();
async function etaNearby(loc, poles) {
  const srcOf = new Map(poles.map(p => [p.uid, p.src]));
  const ck = loc.lat.toFixed(3) + ',' + loc.lon.toFixed(3);   // 100 公尺內同時查詢只呼叫一次
  if (!nearWait.has(ck)) {
    // 以格子中心查詢，半徑多 150 公尺，涵蓋這一格內所有使用者的範圍
    const job = tdx('adv:EstimatedTimeOfArrival/NearBy', { $spatialFilter: `nearby(${loc.lat.toFixed(3)}, ${loc.lon.toFixed(3)}, ${RADIUS + 150})`, $top: 5000 })
      .finally(() => nearWait.delete(ck));
    nearWait.set(ck, job);
  }
  const data = await nearWait.get(ck);
  const at = Date.now(), by = new Map(poles.map(p => [p.uid, []]));
  for (const r of data) { const src = srcOf.get(r.StopUID); if (src) by.get(r.StopUID).push({ ...r, _src: src }); }
  for (const [u, rows] of by) if (rows.length || !uidEta.has(u) || at - uidEta.get(u).at >= ETA_TTL) uidEta.set(u, { at, rows });
}
async function etaRows(poles, loc) {
  if (loc && nearbyOK && poles.some(p => !(uidEta.get(p.uid)?.at > Date.now() - ETA_TTL) && !uidWait.has(p.uid))) {
    try { await etaNearby(loc, poles); }
    catch (e) {
      if (/HTTP (400|404|405)/.test(e.message)) { nearbyOK = false; console.warn('[eta] TDX 不支援 NearBy，改用逐一查詢：', e.message); }
      else if (e.busy) return { rows: [], warnings: [e.message], busy: e.retry };
      else console.warn('[eta nearby]', e.message);
    }
  }
  const need = new Map(), waits = new Set();
  for (const p of poles) {
    const hit = uidEta.get(p.uid);
    if (hit && Date.now() - hit.at < ETA_TTL) continue;
    if (uidWait.has(p.uid)) { waits.add(uidWait.get(p.uid)); continue; }
    if (!need.has(p.src)) need.set(p.src, []);
    need.get(p.src).push(p.uid);
  }
  for (const [src, uids] of need) {
    for (let i = 0; i < uids.length; i += ETA_BATCH) {
      const part = uids.slice(i, i + ETA_BATCH);
      const job = tdx(`EstimatedTimeOfArrival/${src}`, { $filter: part.map(u => `StopUID eq ${odataStr(u)}`).join(' or ') }).then(data => {
        const at = Date.now(), by = new Map(part.map(u => [u, []]));
        for (const r of data) by.get(r.StopUID)?.push({ ...r, _src: src });
        for (const [u, rows] of by) uidEta.set(u, { at, rows });
      }).finally(() => { for (const u of part) if (uidWait.get(u) === job) uidWait.delete(u); });
      for (const u of part) uidWait.set(u, job);
      waits.add(job);
    }
  }
  const warnings = []; let busy = 0;
  for (const r of await Promise.allSettled(waits)) if (r.status === 'rejected') { warnings.push(r.reason.message); if (r.reason.busy) busy = Math.max(busy, r.reason.retry); }
  if (uidEta.size > 20000) for (const [u, v] of uidEta) if (Date.now() - v.at > 10 * 60 * 1000) uidEta.delete(u);
  // 每筆的秒數扣掉「這份資料已經放了幾秒」，換算成現在的剩餘時間
  const rows = [];
  for (const p of poles) {
    const hit = uidEta.get(p.uid); if (!hit) continue;
    const pass = Math.floor((Date.now() - hit.at) / 1000);
    for (const r of hit.rows) rows.push(Number.isFinite(r.EstimateTime) ? { ...r, EstimateTime: Math.max(0, r.EstimateTime - pass) } : r);
  }
  return { rows, warnings: [...new Set(warnings)], busy };
}

const etaCache = new Map(), inflight = new Map();
function liveEta(loc) {
  const ck = loc ? `${loc.lat},${loc.lon}` : 'name';
  const hit = etaCache.get(ck);
  const age = hit ? Date.now() - hit.at : Infinity;
  if (age < (hit?.partial ? 15000 : ETA_TTL)) return Promise.resolve(adjust(hit));
  if (!inflight.has(ck)) {   // 同時有好幾個請求時，只向 TDX 查一次
    const job = buildEta(loc, ck)
      .catch(e => { lastError.set(ck, e.message); throw e; })
      .finally(() => inflight.delete(ck));
    job.catch(() => {});
    inflight.set(ck, job);
  }
  // 有 10 分鐘內的舊資料就先給（秒數扣掉經過的時間），背景更新完下次就是新的；
  // 超過一個更新週期還沒更新成功，就標示 stale，前端會告訴使用者
  if (age < 10 * 60 * 1000) {
    const d = adjust(hit);
    return Promise.resolve(age > ETA_TTL * 2 ? { ...d, stale: true, warnings: [lastError.get(ck) || 'TDX 資料更新中'] } : d);
  }
  return inflight.get(ck);
}
const lastError = new Map();
// 快取資料的 eta 是查詢當下的秒數，回傳前扣掉已經過了幾秒
// 終點也在這裡才填，所以背景查到路線資料後，下一次回傳就會有「往 哪裡」
function adjust(hit) {
  const pass = Math.max(0, Math.floor((Date.now() - hit.at) / 1000));
  const { _src, ...data } = hit.data;
  return {
    ...data,
    stops: data.stops.map(s => ({
      ...s,
      routes: s.routes.map(({ _k, ...r }) => ({
        ...r,
        to: r.to || (_k ? destination({ RouteUID: _k[0], SubRouteUID: _k[1], Direction: _k[2] }) : ''),
        eta: r.eta == null ? null : Math.max(0, r.eta - pass)
      }))
    }))
  };
}
async function buildEta(loc, ck) {

  // 1. 找站牌，同名同方向的站牌合併成一個站位（臺北市、新北市可能各有一根）
  const poles = await findPoles(loc);
  const groups = new Map();
  for (const p of poles) {
    const gid = p.name + '|' + (p.bearing || p.uid);
    if (!groups.has(gid)) groups.set(gid, { id: gid, name: p.name, dir: BEARING[p.bearing] || '方向未知', dist: p.dist, lat: null, lon: null, uids: [] });
    const g = groups.get(gid);
    g.uids.push(p);
    if (p.dist != null && (g.dist == null || p.dist < g.dist)) g.dist = p.dist;
    // 站位座標：用最近（或第一根）有座標的站牌，給「帶我走到站牌」用
    if (Number.isFinite(p.lat) && (g.lat == null || (p.dist != null && p.dist <= g.dist))) { g.lat = p.lat; g.lon = p.lon; }
  }
  let list = [...groups.values()];
  if (loc) list = list.sort((a, b) => a.dist - b.dist).slice(0, MAX_GROUPS);

  // 2. 抓這些站牌的到站時間
  const { rows, warnings, busy } = await etaRows(list.flatMap(g => g.uids), loc);
  if (warnings.length) console.warn('[eta]', warnings.join('；'));
  if (!rows.length && warnings.length) throw Object.assign(new Error(warnings[0]), busy ? { busy: true, retry: busy } : {});
  getRoutes(rows).catch(() => {});   // 不等它，路線終點在背景補上
  const srcPairs = [...new Map(rows.map(r => [r.RouteUID, r._src])).entries()];

  // 3. 整理成前端要的格式
  const groupOf = new Map(list.flatMap(g => g.uids.map(p => [p.uid, g])));
  const routesOf = new Map(list.map(g => [g.id, new Map()]));
  for (const row of rows) {
    const g = groupOf.get(row.StopUID); if (!g) continue;
    const m = routesOf.get(g.id);
    const item = {
      route: zh(row.RouteName),
      to: '',
      _k: [row.RouteUID, row.SubRouteUID, row.Direction, row.StopUID],   // 查終點、查直達用，不會送給前端
      eta: Number.isFinite(row.EstimateTime) ? row.EstimateTime : null,
      status: Number.isFinite(row.StopStatus) ? row.StopStatus : 0,
      plate: row.PlateNumb && row.PlateNumb !== '-1' ? row.PlateNumb : null
    };
    const old = m.get(item.route);  // 同一路線出現多筆時，留下最快到的那班
    if (!old || (item.eta != null && (old.eta == null || item.eta < old.eta))) m.set(item.route, item);
  }
  const data = {
    mode: 'live',
    refresh: REFRESH,
    by: loc ? 'location' : 'name',
    radius: loc ? RADIUS : null,
    updated: new Date().toISOString(),
    warnings,
    _src: srcPairs,   // RouteUID → 資料來源，查直達用，不會送給前端
    stops: list
      .map(g => ({ id: g.id, name: g.name, dir: g.dir, dist: g.dist, lat: g.lat, lon: g.lon, routes: [...routesOf.get(g.id).values()].sort(byName) }))
      .filter(s => s.routes.length)
      .sort((a, b) => loc ? a.dist - b.dist : a.dir.localeCompare(b.dir, 'zh-Hant'))
  };
  const entry = { at: Date.now(), data, partial: warnings.length > 0 };   // 有部分沒查到時，15 秒後就重查
  etaCache.set(ck, entry);
  if (etaCache.size > 200) etaCache.delete(etaCache.keys().next().value);
  return adjust(entry);
}

// ---------- 模擬模式（.env 沒填金鑰時）----------
// 站位與路線依「大臺北公車」網站 2026-12-09 查詢結果；座標是概略位置；到站時間是假的
const MOCK = [
  { id: 'E', dir: '向東', lat: 25.02440, lon: 121.54530, go: { '18': '捷運麟光站', '52': '聯合醫院中興院區(塔城)', '72': '麟光', '207': '內湖(新湖二路)', '211': '捷運麟光站', '235': '國父紀念館', '278': '捷運內湖站', '278區': '新益里', '284': '汐止社后', '568': '捷運麟光站', '663': '國父紀念館', '680': '麟光', '685': '麟光新村', '688': '建國北路', '紅57': '捷運科技大樓站', '和平幹線': '萬芳社區' } },
  { id: 'S', dir: '向南', lat: 25.02520, lon: 121.54350, go: { '237': '富德', '295': '富德', '295副': '富德', '1550A': '基隆轉運站' } },
  { id: 'W', dir: '向西', lat: 25.02455, lon: 121.54490, go: { '18': '萬華', '52': '景明街口', '72': '大直', '211': '二重', '235': '新莊', '284': '景美', '568': '萬華', '663': '新莊', '680': '天母', '685': '天母', '和平幹線': '衡陽路' } }
];
const NOT_DEPARTED = new Set(['663', '1550A']);
function mockEta(loc) {
  const t = Date.now() / 1000;
  const stops = MOCK.map(s => ({
    id: s.id, name: '國立臺北教育大學', dir: s.dir, lat: s.lat, lon: s.lon,
    dist: loc ? meters(loc.lat, loc.lon, s.lat, s.lon) : null,
    routes: Object.entries(s.go).map(([route, to], i) => {
      if (NOT_DEPARTED.has(route)) return { route, to, eta: null, status: 1, plate: null };
      const head = 420 + ((route.length * 97 + i * 131) % 900);
      const off = (i * 211 + s.id.charCodeAt(0) * 37) % head;
      return { route, to, eta: Math.round(head - ((t + off) % head)), status: 0, plate: null };
    })
  }));
  // 模擬模式只有這三個站位，所以不管在哪裡都列出來，方便測試；距離照實際計算
  if (loc) stops.sort((a, b) => a.dist - b.dist);
  return { mode: 'mock', refresh: REFRESH, by: loc ? 'location' : 'name', radius: loc ? RADIUS : null, updated: new Date().toISOString(), warnings: [], stops };
}

// ---------- HTTP ----------
const PUB = path.join(__dirname, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };
// 回應超過 1 KB 而且瀏覽器支援時用 gzip 壓縮，手機網路比較快（網頁 58 KB 壓完約 15 KB）
function send(req, res, code, headers, body) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  if (buf.length > 1024 && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    return res.writeHead(code, { ...headers, 'content-encoding': 'gzip', vary: 'Accept-Encoding' }).end(zlib.gzipSync(buf));
  }
  res.writeHead(code, headers).end(buf);
}
const json = (res, code, data, extra = {}) => send(res.req || { headers: {} }, res, code, { 'content-type': MIME['.json'], 'cache-control': 'no-store', ...extra }, JSON.stringify(data));
// TDX 太忙（排隊太久）回 503 並告訴前端幾秒後再試；其他 TDX 錯誤回 502
const fail = (res, e) => e.busy ? json(res, 503, { error: e.message, retry: e.retry }, { 'retry-after': String(e.retry) }) : json(res, 502, { error: e.message });

// ---------- 每個使用者的請求次數限制 ----------
// 每個 IP 有一個「次數桶」：最多存 LIMIT_BURST 點，每秒補回 LIMIT_RATE 點，每個 API 扣不同點數。
// 正常使用（每分鐘更新幾次）遠低於上限；同一個人狂按、或程式大量呼叫時才會被擋
const LIMIT_BURST = 20, LIMIT_RATE = 20 / 60;
const COST = { '/api/eta': 1, '/api/direct': 3, '/api/legs': 1, '/api/ride': 1, '/api/raw': 5 };
const buckets = new Map();
// 部署在 Render 這類平台時，請求是經過平台的代理轉進來的，真正的使用者 IP 在 x-forwarded-for
const TRUST_PROXY = Boolean(process.env.RENDER || process.env.TRUST_PROXY);
const clientIp = req => (TRUST_PROXY && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || '?';
function takeToken(req, cost) {
  const ip = clientIp(req), now = Date.now();
  const b = buckets.get(ip) || { t: LIMIT_BURST, at: now };
  b.t = Math.min(LIMIT_BURST, b.t + (now - b.at) / 1000 * LIMIT_RATE); b.at = now;
  buckets.set(ip, b);
  if (b.t < cost) return Math.ceil((cost - b.t) / LIMIT_RATE);   // 還要等幾秒
  b.t -= cost;
  return 0;
}
setInterval(() => { const now = Date.now(); for (const [ip, b] of buckets) if (now - b.at > 10 * 60 * 1000) buckets.delete(ip); }, 60 * 1000).unref();

const server = http.createServer(async (req, res) => {
  let u;
  try { u = new URL(req.url, 'http://localhost'); } catch { return json(res, 400, { error: '網址格式錯誤' }); }
  if (u.pathname === '/api/status') return json(res, 200, { tdx: status(), stopsReady: Boolean(stopGrid), networkReady: Boolean(net) });
  const cost = COST[u.pathname];
  if (cost && LIVE) {
    const wait = takeToken(req, cost);
    if (wait) return json(res, 429, { error: '查詢太頻繁了，請稍後再試', retry: wait }, { 'retry-after': String(wait) });
  }

  if (u.pathname === '/api/eta') {
    let loc;
    try { loc = parseLoc(u); } catch (e) { return json(res, 400, { error: e.message }); }
    if (!loc) return json(res, 400, { error: '需要你的位置才能找附近站牌，請先按「用我的位置找站牌」' });
    try { return json(res, 200, LIVE ? await liveEta(loc) : mockEta(loc)); }
    catch (e) { console.error('[eta]', e.message); return fail(res, e); }
  }
  if (u.pathname === '/api/direct') {
    if (!LIVE) return json(res, 400, { error: '查直達和轉乘需要 TDX 的路線停靠站資料，請先在 .env 填入金鑰（模擬模式沒有這份資料）' });
    let loc;
    try { loc = parseLoc(u); } catch (e) { return json(res, 400, { error: e.message }); }
    if (!loc) return json(res, 400, { error: '需要你的位置才能找附近站牌，請先按「用我的位置找站牌」' });
    const dest = (u.searchParams.get('dest') || '').trim().slice(0, 40);
    try { return json(res, 200, await plan(loc, dest)); }
    catch (e) { console.error('[direct]', e.message); return e.message === '請輸入目的地' ? json(res, 400, { error: e.message }) : fail(res, e); }
  }
  if (u.pathname === '/api/legs') {   // 等車時更新轉乘那班車的剩餘時間
    if (!LIVE) return json(res, 400, { error: '模擬模式沒有轉乘資料' });
    let legs;
    try {
      legs = JSON.parse(u.searchParams.get('q') || '[]');
      if (!Array.isArray(legs) || legs.length > 10) throw 0;
      legs = legs.map(l => ({ stop: String(l.stop).slice(0, 40), route: String(l.route).slice(0, 40), dir: Number(l.dir) === 1 ? 1 : 0, src: l.src }));
      if (legs.some(l => !SOURCES.includes(l.src))) throw 0;
    } catch { return json(res, 400, { error: '參數格式錯誤' }); }
    try { return json(res, 200, { legs: await legEtas(legs), refresh: REFRESH }); }
    catch (e) { return fail(res, e); }
  }
  if (u.pathname === '/api/ride') {   // 下車提醒：這條路線這個方向的每台車目前在哪一站
    if (!LIVE) return json(res, 400, { error: '模擬模式沒有公車位置資料' });
    const src = u.searchParams.get('src'), route = (u.searchParams.get('route') || '').slice(0, 40);
    const dir = Number(u.searchParams.get('dir')) === 1 ? 1 : 0;
    if (!SOURCES.includes(src) || !route) return json(res, 400, { error: '參數格式錯誤' });
    try { return json(res, 200, { buses: await rideBuses(src, route, dir), at: new Date().toISOString() }); }
    catch (e) { return fail(res, e); }
  }
  if (u.pathname === '/api/raw') {
    if (!LIVE) return json(res, 400, { error: '模擬模式沒有原始資料，請先在 .env 填入金鑰' });
    const out = {};
    for (const src of SOURCES) {
      const f = { $filter: `StopName/Zh_tw eq ${odataStr(STOP_NAME)}`, $top: 3 };
      out[src] = {
        stop: await tdx(`Stop/${src}`, f, BG).catch(e => e.message),
        eta: await tdx(`EstimatedTimeOfArrival/${src}`, f, BG).catch(e => e.message)
      };
    }
    return json(res, 200, out);
  }

  let file;
  try { file = path.normalize(path.join(PUB, decodeURIComponent(u.pathname === '/' ? '/index.html' : u.pathname))); }
  catch { return json(res, 400, { error: '網址格式錯誤' }); }
  if (!file.startsWith(PUB + path.sep)) return res.writeHead(403).end();
  fs.readFile(file, (err, buf) => {
    if (err) return res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('找不到檔案');
    send(req, res, 200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' }, buf);
  });
});
server.on('error', e => {
  if (e.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} 已被占用：http://localhost:${PORT} 已經有程式在跑（可能是另一個終端機的 npm start / nodemon）。`);
    console.error('請先關掉那個程式（在它的終端機按 Ctrl+C），或在 .env 把 PORT 改成別的數字，例如 3001。');
    process.exit(1);
  }
  throw e;
});
server.listen(PORT, HOST, () => {
  console.log(HOST === '127.0.0.1' ? `聽見公車：http://localhost:${PORT}` : `聽見公車：監聽 ${HOST}:${PORT}（部署模式，請用平台提供的 HTTPS 網址開啟）`);
  console.log(LIVE ? `即時模式：依使用者位置找站牌，半徑 ${RADIUS} 公尺，每 ${REFRESH} 秒更新` : '模擬模式：.env 沒有填 TDX_CLIENT_ID / TDX_CLIENT_SECRET，資料是假的');
  // 背景檢查站牌和路網：超過一天就更新，之後每小時檢查一次（沒過期不會呼叫 TDX）
  const refresh = () => { if (LIVE) { loadStops(); getNetwork().catch(() => {}); } };
  refresh();
  setInterval(refresh, 3600 * 1000).unref();
});
