/**
 * Vercel Edge Function: Bilibili 無変換 M4A (DASH audio/mp4) 取得 & プロキシ中継
 *
 * - クライアントからの CORS / Referer 制限を解消
 * - 動画情報 API (/x/web-interface/view) + DASH playurl API (/x/player/wbi/playurl & /x/player/playurl) から
 *   最高ビットレートの無変換 M4A (audio/mp4) ストリーム URL を抽出
 * - SSRF 防止: 許可された Bilibili CDN ホストのみ HTTPS 接続・リダイレクト追従を許可
 * - 変換・再エンコードなし（無劣化パススルー）
 */

export const config = {
  runtime: "edge",
};

const BILI_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const BILI_REFERER = "https://www.bilibili.com/";
const BILI_ORIGIN = "https://www.bilibili.com";
const BILI_ACCEPT_LANG = "zh-CN,zh;q=0.9,ja;q=0.8,en;q=0.7";
const BVID_RE = /^BV[0-9A-Za-z]{10}$/;

const WBI_MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
  61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
  36, 20, 34, 44, 52,
];

let cachedVisitorCookie = { value: "", expiresAt: 0 };

/** テスト用: キャッシュ済みビジター Cookie をクリアする */
export function _resetBiliVisitorCookieCache() {
  cachedVisitorCookie = { value: "", expiresAt: 0 };
}

export function isValidBvid(bvid) {
  return typeof bvid === "string" && BVID_RE.test(bvid);
}

/**
 * 許可された Bilibili 音声 CDN URL のみ通過させる（SSRF / オープンプロキシ防止）
 * @param {string} rawUrl
 * @returns {boolean}
 */
export function isAllowedBilibiliAudioUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.port && parsed.port !== "443") return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  if (!host) return false;
  if (/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[0-1])\.|0\.|\[::1\]|169\.254\.)/.test(host)) {
    return false;
  }
  if (/^(?:[a-z0-9-]+\.)+bilivideo\.com$/.test(host)) return true;
  if (/^(?:[a-z0-9-]+\.)+bilivideo\.cn$/.test(host)) return true;
  if (/^(?:[a-z0-9-]+\.)+acgvideo\.com$/.test(host)) return true;
  if (/^(?:[a-z0-9-]+\.)+hdslb\.com$/.test(host)) return true;
  if (/^(?:[a-z0-9-]+\.)+biliapi\.net$/.test(host)) return true;
  return false;
}

/**
 * 許可された Bilibili 短縮 URL (b23.tv) かどうかを判定
 * @param {string} rawUrl
 * @returns {boolean}
 */
export function isAllowedB23Url(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    if (parsed.port && parsed.port !== "443") return false;
    if (parsed.username || parsed.password) return false;
    return parsed.hostname.toLowerCase() === "b23.tv" && /^\/[0-9A-Za-z_-]{4,32}$/.test(parsed.pathname);
  } catch {
    return false;
  }
}

function isAllowedBilibiliPageHost(hostname) {
  const h = String(hostname || "").toLowerCase();
  return h === "bilibili.com" || h.endsWith(".bilibili.com");
}

function isSafeAudioContentType(ct) {
  const mime = String(ct || "").split(";")[0].trim().toLowerCase();
  if (!mime) return true;
  if (mime.startsWith("audio/")) return true;
  if (mime === "application/octet-stream" || mime === "binary/octet-stream") return true;
  if (mime === "video/mp4") return true;
  return false;
}

function verifySameOrigin(req) {
  const secFetchSite = req.headers.get("sec-fetch-site");
  if (secFetchSite && secFetchSite === "cross-site") {
    return { ok: false, allowOrigin: null };
  }
  const reqUrl = new URL(req.url);
  const reqHost = req.headers.get("host") || reqUrl.host;
  const origin = req.headers.get("origin");
  if (!origin) {
    const referer = req.headers.get("referer");
    if (referer) {
      try {
        const refUrl = new URL(referer);
        if (refUrl.host !== reqHost) {
          return { ok: false, allowOrigin: null };
        }
      } catch {
        return { ok: false, allowOrigin: null };
      }
    }
    return { ok: true, allowOrigin: null };
  }
  try {
    const originUrl = new URL(origin);
    if (originUrl.host !== reqHost) {
      return { ok: false, allowOrigin: null };
    }
    const isLocal = originUrl.hostname === "localhost" || originUrl.hostname === "127.0.0.1";
    if (!isLocal && originUrl.protocol !== "https:") {
      return { ok: false, allowOrigin: null };
    }
    return { ok: true, allowOrigin: origin };
  } catch {
    return { ok: false, allowOrigin: null };
  }
}

function baseHeaders(allowOrigin, extra = {}) {
  const h = {
    "X-Content-Type-Options": "nosniff",
    ...extra,
  };
  if (allowOrigin) {
    h["Access-Control-Allow-Origin"] = allowOrigin;
    h["Vary"] = "Origin";
  }
  return h;
}

function buildBiliApiHeaders(cookie = "", referer = BILI_REFERER) {
  const headers = {
    "User-Agent": BILI_UA,
    "Referer": referer,
    "Origin": BILI_ORIGIN,
    "Accept": "application/json, text/plain, */*",
    "Accept-Language": BILI_ACCEPT_LANG,
    "Sec-Fetch-Dest": "empty",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Site": "same-site",
  };
  if (cookie) headers["Cookie"] = cookie;
  return headers;
}

function buildBiliPageHeaders(cookie = "") {
  const headers = {
    "User-Agent": BILI_UA,
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": BILI_ACCEPT_LANG,
    "Sec-Fetch-Dest": "document",
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Site": "none",
    "Upgrade-Insecure-Requests": "1",
  };
  if (cookie) headers["Cookie"] = cookie;
  return headers;
}

function extractSetCookies(res) {
  const pairs = [];
  let rawList = [];
  if (typeof res?.headers?.getSetCookie === "function") {
    rawList = res.headers.getSetCookie();
  } else {
    const combined = res?.headers?.get?.("set-cookie");
    if (combined) {
      rawList = combined.split(/,(?=\s*[^;\s]+=)/);
    }
  }
  for (const item of rawList) {
    const first = String(item || "").split(";")[0].trim();
    if (/^[A-Za-z0-9_.-]+=/.test(first)) pairs.push(first);
  }
  return pairs;
}

function mergeCookieStrings(...cookieParts) {
  const map = new Map();
  for (const part of cookieParts) {
    if (!part) continue;
    const segments = Array.isArray(part) ? part : String(part).split(";");
    for (const seg of segments) {
      const s = seg.trim();
      const eq = s.indexOf("=");
      if (eq <= 0) continue;
      const k = s.slice(0, eq).trim();
      const v = s.slice(eq + 1).trim();
      if (k && v) map.set(k, v);
    }
  }
  return Array.from(map.entries()).map(([k, v]) => `${k}=${v}`).join("; ");
}

/**
 * Bilibili 公開ビジター API (x/frontend/finger/spi) とトップページの Set-Cookie から
 * 匿名セッション Cookie (buvid3 / buvid4 / b_nut) を取得・キャッシュする（HTTP 412 対策）。
 */
async function getBiliVisitorCookie({ forceRefresh = false } = {}) {
  const now = Date.now();
  if (!forceRefresh && cachedVisitorCookie.value && cachedVisitorCookie.expiresAt > now) {
    return cachedVisitorCookie.value;
  }

  let cookie = "";
  const nowSec = Math.floor(now / 1000);

  // 1. x/frontend/finger/spi で buvid3 / buvid4 を取得
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 5000);
    try {
      const res = await fetch("https://api.bilibili.com/x/frontend/finger/spi", {
        headers: buildBiliApiHeaders("", BILI_REFERER),
        signal: ctrl.signal,
      });
      if (res.ok) {
        const setCookies = extractSetCookies(res);
        const json = await res.json();
        const b3 = json?.data?.b_3;
        const b4 = json?.data?.b_4;
        const spiParts = [];
        if (b3) spiParts.push(`buvid3=${b3}`);
        if (b4) spiParts.push(`buvid4=${b4}`);
        cookie = mergeCookieStrings(cookie, setCookies, spiParts);
      }
    } finally {
      clearTimeout(t);
    }
  } catch {}

  // 2. buvid3 が未取得なら www.bilibili.com から匿名 Set-Cookie を取得
  if (!cookie.includes("buvid3=")) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 5000);
      try {
        const res = await fetch("https://www.bilibili.com/", {
          method: "GET",
          headers: buildBiliPageHeaders(cookie),
          redirect: "follow",
          signal: ctrl.signal,
        });
        const setCookies = extractSetCookies(res);
        try { res.body?.cancel?.().catch(() => {}); } catch {}
        cookie = mergeCookieStrings(cookie, setCookies);
      } finally {
        clearTimeout(t);
      }
    } catch {}
  }

  if (cookie && !cookie.includes("b_nut=")) {
    cookie = mergeCookieStrings(cookie, `b_nut=${nowSec}`);
  }

  if (cookie) {
    cachedVisitorCookie = { value: cookie, expiresAt: now + 30 * 60 * 1000 };
  }
  return cookie;
}

/**
 * HTML 文字列中の指定マーカー直後に現れる JSON オブジェクトを括弧バランスで安全に抽出する
 * @param {string} html
 * @param {string} marker 例: "window.__INITIAL_STATE__="
 * @returns {object|null}
 */
export function extractJsonObjectAfter(html, marker) {
  if (typeof html !== "string" || !marker) return null;
  const idx = html.indexOf(marker);
  if (idx === -1) return null;
  const start = html.indexOf("{", idx + marker.length);
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

// Pure-JS MD5 for WBI signing (works identically on Edge Runtime and Node.js)
function md5Hex(input) {
  const bytes = new TextEncoder().encode(String(input));
  const len = bytes.length;
  const wordLen = (((len + 8) >>> 6) + 1) << 4;
  const words = new Uint32Array(wordLen);
  for (let i = 0; i < len; i++) {
    words[i >>> 2] |= bytes[i] << ((i & 3) << 3);
  }
  words[len >>> 2] |= 0x80 << ((len & 3) << 3);
  words[wordLen - 2] = (len << 3) >>> 0;
  words[wordLen - 1] = len >>> 29;

  const s = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];
  const k = new Uint32Array(64);
  for (let i = 0; i < 64; i++) {
    k[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;
  }

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  for (let i = 0; i < wordLen; i += 16) {
    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;
    for (let j = 0; j < 64; j++) {
      let f = 0;
      let g = 0;
      if (j < 16) {
        f = (b & c) | (~b & d);
        g = j;
      } else if (j < 32) {
        f = (d & b) | (~d & c);
        g = (5 * j + 1) & 15;
      } else if (j < 48) {
        f = b ^ c ^ d;
        g = (3 * j + 5) & 15;
      } else {
        f = c ^ (b | ~d);
        g = (7 * j) & 15;
      }
      const temp = d;
      d = c;
      c = b;
      const sum = (a + f + k[j] + words[i + g]) >>> 0;
      const rot = ((sum << s[j]) | (sum >>> (32 - s[j]))) >>> 0;
      b = (b + rot) >>> 0;
      a = temp;
    }
    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }

  const out = new Uint8Array(16);
  const view = new DataView(out.buffer);
  view.setUint32(0, a0, true);
  view.setUint32(4, b0, true);
  view.setUint32(8, c0, true);
  view.setUint32(12, d0, true);
  return Array.from(out, (b) => b.toString(16).padStart(2, "0")).join("");
}

function getMixinKey(orig) {
  let acc = "";
  for (const idx of WBI_MIXIN_KEY_ENC_TAB) {
    acc += orig[idx] || "";
  }
  return acc.slice(0, 32);
}

export function signWbiParams(params, imgKey, subKey, wtsOverride = null) {
  const mixinKey = getMixinKey(`${imgKey}${subKey}`);
  const wts = wtsOverride ?? Math.round(Date.now() / 1000);
  const next = { ...params, wts };
  const query = Object.keys(next)
    .sort()
    .map((key) => {
      const value = String(next[key]).replace(/[!'()*]/g, "");
      return `${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
    })
    .join("&");
  const w_rid = md5Hex(query + mixinKey);
  return `${query}&w_rid=${w_rid}`;
}

async function resolveB23ShortUrl(shortUrl) {
  if (!isAllowedB23Url(shortUrl)) {
    throw new Error("不正な b23.tv 短縮 URL です");
  }
  const cookie = await getBiliVisitorCookie();
  let currentUrl = shortUrl;
  const MAX_HOPS = 3;
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 5000);
    let res;
    try {
      res = await fetch(currentUrl, {
        method: "GET",
        headers: buildBiliPageHeaders(cookie),
        redirect: "manual",
        signal: ctrl.signal,
      });
    } finally {
      clearTimeout(t);
    }
    const loc = res.headers.get("location");
    try { res.body?.cancel?.().catch(() => {}); } catch {}
    if (!loc) {
      throw new Error(`b23.tv のリダイレクト先が見つかりません (HTTP ${res.status})`);
    }
    const resolved = new URL(loc, currentUrl);
    if (isAllowedBilibiliPageHost(resolved.hostname)) {
      const m = resolved.pathname.match(/\/video\/(BV[0-9A-Za-z]{10})/);
      if (!m) {
        throw new Error("短縮 URL から BV ID を抽出できませんでした");
      }
      const pRaw = parseInt(resolved.searchParams.get("p") || "1", 10);
      return { bvid: m[1], page: Number.isFinite(pRaw) && pRaw >= 1 ? pRaw : 1 };
    }
    if (resolved.hostname.toLowerCase() === "b23.tv" && isAllowedB23Url(resolved.href.split(/[?#]/)[0])) {
      currentUrl = resolved.href;
      continue;
    }
    throw new Error("b23.tv のリダイレクト先が Bilibili ではありません");
  }
  throw new Error("b23.tv のリダイレクト回数が上限を超えました");
}

async function fetchJsonWithTimeout(url, { timeoutMs = 8000, cookie = "", referer = BILI_REFERER, retryOn412 = true } = {}) {
  const activeCookie = cookie || await getBiliVisitorCookie();
  const attempt = async (ck) => {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        headers: buildBiliApiHeaders(ck, referer),
        signal: ctrl.signal,
      });
      if (!res.ok) {
        const err = new Error(`Bilibili API HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      return await res.json();
    } finally {
      clearTimeout(t);
    }
  };

  try {
    return await attempt(activeCookie);
  } catch (err) {
    if (retryOn412 && err?.status === 412) {
      const refreshedCookie = await getBiliVisitorCookie({ forceRefresh: true });
      return await attempt(refreshedCookie);
    }
    throw err;
  }
}

async function fetchBiliVideoPageState(bvid, page = 1, cookie = "") {
  const activeCookie = cookie || await getBiliVisitorCookie();
  const pageUrl = page > 1
    ? `https://www.bilibili.com/video/${encodeURIComponent(bvid)}/?p=${encodeURIComponent(String(page))}`
    : `https://www.bilibili.com/video/${encodeURIComponent(bvid)}/`;
  const attempt = async (ck) => {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 8000);
    try {
      const res = await fetch(pageUrl, {
        headers: buildBiliPageHeaders(ck),
        redirect: "follow",
        signal: ctrl.signal,
      });
      if (!res.ok) {
        const err = new Error(`Bilibili ページ HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      const html = await res.text();
      const initialState = extractJsonObjectAfter(html, "window.__INITIAL_STATE__=");
      const playInfo = extractJsonObjectAfter(html, "window.__playinfo__=");
      return { initialState, playInfo };
    } finally {
      clearTimeout(t);
    }
  };

  try {
    return await attempt(activeCookie);
  } catch (err) {
    if (err?.status === 412) {
      const refreshedCookie = await getBiliVisitorCookie({ forceRefresh: true });
      return await attempt(refreshedCookie);
    }
    throw err;
  }
}

async function fetchWbiKeys(cookie = "") {
  const json = await fetchJsonWithTimeout("https://api.bilibili.com/x/web-interface/nav", {
    timeoutMs: 5000,
    cookie,
    retryOn412: false,
  });
  const wbiImg = json?.data?.wbi_img;
  if (!wbiImg?.img_url || !wbiImg?.sub_url) return null;
  const imgKey = wbiImg.img_url.slice(wbiImg.img_url.lastIndexOf("/") + 1, wbiImg.img_url.lastIndexOf("."));
  const subKey = wbiImg.sub_url.slice(wbiImg.sub_url.lastIndexOf("/") + 1, wbiImg.sub_url.lastIndexOf("."));
  if (!imgKey || !subKey) return null;
  return { imgKey, subKey };
}

function pickBestDashAudio(playData) {
  const list = playData?.dash?.audio;
  if (!Array.isArray(list) || list.length === 0) return null;
  const sorted = [...list].sort((a, b) => (Number(b?.bandwidth) || 0) - (Number(a?.bandwidth) || 0));
  for (const item of sorted) {
    const candidates = [item?.baseUrl, item?.base_url, ...(Array.isArray(item?.backupUrl) ? item.backupUrl : []), ...(Array.isArray(item?.backup_url) ? item.backup_url : [])];
    const allowed = candidates.find((u) => typeof u === "string" && isAllowedBilibiliAudioUrl(u));
    if (allowed) {
      return {
        audioUrl: allowed,
        bandwidth: Number(item?.bandwidth) || 0,
        codecs: item?.codecs || "mp4a.40.2",
        mimeType: "audio/mp4",
      };
    }
  }
  return null;
}

function formatBiliError(err, fallback = "動画情報の取得に失敗しました") {
  const status = err?.status;
  const msg = err?.message || String(err || "");
  if (status === 412 || /\b412\b/.test(msg)) {
    return "Bilibili 側のアクセス制限 (HTTP 412) により取得できませんでした。少し時間を置くか、別の URL / 回線でお試しください";
  }
  return msg || fallback;
}

async function resolveBilibiliInfo(bvid, requestedPage = 1) {
  if (!isValidBvid(bvid)) {
    throw new Error("不正な Bilibili BV ID です");
  }

  const videoReferer = `https://www.bilibili.com/video/${encodeURIComponent(bvid)}/`;
  await getBiliVisitorCookie();

  let videoData = null;
  let pagePlayInfo = null;
  let pageStateFetched = false;
  let viewError = null;
  let cachedKeys = null;

  const ensureWbiKeys = async () => {
    if (cachedKeys) return cachedKeys;
    try {
      cachedKeys = await fetchWbiKeys();
    } catch {}
    return cachedKeys;
  };

  // 1. 通常 view API（ビジター Cookie + ブラウザ互換ヘッダー付き）
  try {
    const viewJson = await fetchJsonWithTimeout(
      `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`,
      { timeoutMs: 8000, referer: videoReferer }
    );
    if (viewJson?.code === 0 && viewJson?.data) {
      videoData = viewJson.data;
    } else {
      viewError = new Error(`動画情報の取得に失敗しました (${viewJson?.message || `code=${viewJson?.code}`})`);
    }
  } catch (err) {
    viewError = err;
  }

  // 2. WBI 署名付き view API フォールバック
  if (!videoData) {
    try {
      const keys = await ensureWbiKeys();
      if (keys) {
        const signed = signWbiParams({ bvid }, keys.imgKey, keys.subKey);
        const wbiViewJson = await fetchJsonWithTimeout(
          `https://api.bilibili.com/x/web-interface/wbi/view?${signed}`,
          { timeoutMs: 8000, referer: videoReferer }
        );
        if (wbiViewJson?.code === 0 && wbiViewJson?.data) {
          videoData = wbiViewJson.data;
        } else {
          viewError = new Error(`動画情報の取得に失敗しました (${wbiViewJson?.message || `code=${wbiViewJson?.code}`})`);
        }
      }
    } catch (err) {
      viewError = err;
    }
  }

  // 3. 動画ページ HTML (__INITIAL_STATE__ / __playinfo__) フォールバック（HTTP 412 回避に有効）
  if (!videoData) {
    try {
      pageStateFetched = true;
      const { initialState, playInfo } = await fetchBiliVideoPageState(bvid, requestedPage);
      if (initialState?.videoData) {
        videoData = initialState.videoData;
      }
      if (playInfo) {
        pagePlayInfo = playInfo;
      }
    } catch (err) {
      if (!viewError) viewError = err;
    }
  }

  if (!videoData) {
    throw new Error(formatBiliError(viewError));
  }

  const d = videoData;
  const pages = Array.isArray(d.pages) && d.pages.length > 0
    ? d.pages.map((p, idx) => ({
        page: p.page || idx + 1,
        cid: p.cid,
        part: p.part || `Part ${idx + 1}`,
        duration: Number(p.duration) || 0,
      }))
    : [{ page: 1, cid: d.cid, part: d.title || "Part 1", duration: Number(d.duration) || 0 }];

  const safePageIdx = Math.min(Math.max(0, (Number(requestedPage) || 1) - 1), pages.length - 1);
  const activePage = pages[safePageIdx];
  const cid = activePage.cid || d.cid;

  let bestAudio = null;
  let lastCode = null;
  let lastMsg = null;

  // 1. HTML フォールバックで既に __playinfo__ が取れていれば即利用
  if (pagePlayInfo) {
    bestAudio = pickBestDashAudio(pagePlayInfo?.data || pagePlayInfo?.result || pagePlayInfo);
  }

  // 2. WBI 署名付き playurl（現在の Bilibili 標準・高音質 DASH audio/mp4）
  if (!bestAudio) {
    try {
      const keys = await ensureWbiKeys();
      if (keys) {
        const signed = signWbiParams(
          { bvid, cid, qn: 0, fnval: 16, fnver: 0, fourk: 0 },
          keys.imgKey,
          keys.subKey
        );
        const wbiJson = await fetchJsonWithTimeout(
          `https://api.bilibili.com/x/player/wbi/playurl?${signed}`,
          { timeoutMs: 8000, referer: videoReferer }
        );
        lastCode = wbiJson?.code;
        lastMsg = wbiJson?.message;
        if (wbiJson?.code === 0 && wbiJson?.data) {
          bestAudio = pickBestDashAudio(wbiJson.data);
        }
      }
    } catch (err) {
      lastMsg = formatBiliError(err);
    }
  }

  // 3. 非署名 playurl フォールバック
  if (!bestAudio) {
    try {
      const legacyUrl = `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(bvid)}&cid=${encodeURIComponent(String(cid))}&fnval=16&fnver=0&fourk=0`;
      const legacyJson = await fetchJsonWithTimeout(legacyUrl, {
        timeoutMs: 8000,
        referer: videoReferer,
      });
      lastCode = legacyJson?.code;
      lastMsg = legacyJson?.message;
      if (legacyJson?.code === 0 && legacyJson?.data) {
        bestAudio = pickBestDashAudio(legacyJson.data);
      }
    } catch (err) {
      lastMsg = formatBiliError(err);
    }
  }

  // 4. API が弾かれた場合、まだ HTML を取得していなければ動画ページ __playinfo__ を取得
  if (!bestAudio && !pageStateFetched) {
    try {
      const { playInfo } = await fetchBiliVideoPageState(bvid, activePage.page);
      if (playInfo) {
        bestAudio = pickBestDashAudio(playInfo?.data || playInfo?.result || playInfo);
      }
    } catch (err) {
      if (!lastMsg) lastMsg = formatBiliError(err);
    }
  }

  if (!bestAudio) {
    throw new Error(`DASH 音声 (M4A) ストリームを取得できませんでした${lastCode !== null ? ` (code=${lastCode})` : ""}${lastMsg ? `: ${lastMsg}` : ""}`);
  }

  const rawPic = typeof d.pic === "string" ? d.pic.replace(/^http:\/\//i, "https://") : "";
  const thumbnailUrl = rawPic && isAllowedBilibiliAudioUrl(rawPic) ? rawPic : "";

  return {
    bvid,
    cid,
    page: activePage.page,
    pages,
    title: pages.length > 1 ? `${d.title || bvid} - ${activePage.part}` : (d.title || bvid),
    author: d.owner?.name || "Bilibili",
    duration: activePage.duration || Number(d.duration) || 0,
    thumbnailUrl,
    audioUrl: bestAudio.audioUrl,
    bandwidth: bestAudio.bandwidth,
    codecs: bestAudio.codecs,
    mimeType: "audio/mp4",
  };
}

export default async function handler(req) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return new Response(JSON.stringify({ error: "Method Not Allowed" }), {
      status: 405,
      headers: { "Content-Type": "application/json", "Allow": "GET, HEAD" },
    });
  }

  const originCheck = verifySameOrigin(req);
  if (!originCheck.ok) {
    return new Response(JSON.stringify({ error: "Forbidden" }), {
      status: 403,
      headers: { "Content-Type": "application/json" },
    });
  }
  const allowOrigin = originCheck.allowOrigin;

  const url = new URL(req.url);
  const action = url.searchParams.get("action") || "info";
  let bvid = url.searchParams.get("bvid") || "";
  const shortUrl = url.searchParams.get("shortUrl") || "";
  const targetUrl = url.searchParams.get("url") || "";
  const pageParam = parseInt(url.searchParams.get("p") || "1", 10);
  const page = Number.isFinite(pageParam) && pageParam >= 1 ? pageParam : 1;

  if (action === "stream") {
    let audioUrl = targetUrl;

    if (audioUrl && !isAllowedBilibiliAudioUrl(audioUrl)) {
      return new Response(JSON.stringify({ error: "許可されていないストリーム URL です" }), {
        status: 400,
        headers: baseHeaders(allowOrigin, { "Content-Type": "application/json" }),
      });
    }

    if (!audioUrl && bvid) {
      if (!isValidBvid(bvid)) {
        return new Response(JSON.stringify({ error: "有効な Bilibili BV ID (例: BV1xxxxxxxxx) が必要です" }), {
          status: 400,
          headers: baseHeaders(allowOrigin, { "Content-Type": "application/json" }),
        });
      }
      try {
        const info = await resolveBilibiliInfo(bvid, page);
        audioUrl = info.audioUrl;
      } catch (e) {
        return new Response(JSON.stringify({ error: `音源URL解決失敗: ${e.message}` }), {
          status: 502,
          headers: baseHeaders(allowOrigin, { "Content-Type": "application/json" }),
        });
      }
    }

    if (!audioUrl) {
      return new Response(JSON.stringify({ error: "bvid または url パラメータが必要です" }), {
        status: 400,
        headers: baseHeaders(allowOrigin, { "Content-Type": "application/json" }),
      });
    }

    if (!isAllowedBilibiliAudioUrl(audioUrl)) {
      return new Response(JSON.stringify({ error: "解決された音源 URL は許可ドメイン外です" }), {
        status: 502,
        headers: baseHeaders(allowOrigin, { "Content-Type": "application/json" }),
      });
    }

    const abortCtrl = new AbortController();
    const onClientAbort = () => {
      try { abortCtrl.abort(); } catch {}
    };
    const cleanupAbort = () => {
      if (req.signal) req.signal.removeEventListener("abort", onClientAbort);
    };

    try {
      const fetchHeaders = {
        "User-Agent": BILI_UA,
        "Referer": BILI_REFERER,
        "Origin": "https://www.bilibili.com",
      };
      const rangeHeader = req.headers.get("range");
      if (rangeHeader && /^bytes=\d*-\d*$/.test(rangeHeader.trim())) {
        fetchHeaders["Range"] = rangeHeader.trim();
      }

      if (req.signal) {
        if (req.signal.aborted) {
          return new Response(null, { status: 499 });
        }
        req.signal.addEventListener("abort", onClientAbort, { once: true });
      }

      let currentUrl = audioUrl;
      let remoteRes = null;
      const MAX_REDIRECTS = 3;
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        remoteRes = await fetch(currentUrl, {
          method: req.method === "HEAD" ? "HEAD" : "GET",
          headers: fetchHeaders,
          redirect: "manual",
          signal: abortCtrl.signal,
        });
        if ([301, 302, 303, 307, 308].includes(remoteRes.status)) {
          try { remoteRes.body?.cancel?.().catch(() => {}); } catch {}
          if (hop >= MAX_REDIRECTS) {
            cleanupAbort();
            return new Response(JSON.stringify({ error: "リダイレクト回数が上限を超えました" }), {
              status: 502,
              headers: baseHeaders(allowOrigin, { "Content-Type": "application/json" }),
            });
          }
          const loc = remoteRes.headers.get("location");
          if (!loc) break;
          let resolvedLoc;
          try {
            resolvedLoc = new URL(loc, currentUrl).href;
          } catch {
            cleanupAbort();
            return new Response(JSON.stringify({ error: "不正なリダイレクト先です" }), {
              status: 502,
              headers: baseHeaders(allowOrigin, { "Content-Type": "application/json" }),
            });
          }
          if (!isAllowedBilibiliAudioUrl(resolvedLoc)) {
            cleanupAbort();
            return new Response(JSON.stringify({ error: "リダイレクト先が許可ドメイン外です" }), {
              status: 502,
              headers: baseHeaders(allowOrigin, { "Content-Type": "application/json" }),
            });
          }
          currentUrl = resolvedLoc;
          continue;
        }
        break;
      }

      if (!remoteRes.ok) {
        try { remoteRes.body?.cancel?.().catch(() => {}); } catch {}
        cleanupAbort();
        return new Response(JSON.stringify({ error: `Bilibili CDN HTTP ${remoteRes.status}` }), {
          status: 502,
          headers: baseHeaders(allowOrigin, { "Content-Type": "application/json" }),
        });
      }

      const rawCt = remoteRes.headers.get("content-type") || "audio/mp4";
      if (!isSafeAudioContentType(rawCt)) {
        try { remoteRes.body?.cancel?.().catch(() => {}); } catch {}
        cleanupAbort();
        return new Response(JSON.stringify({ error: "音声以外のレスポンスは中継できません" }), {
          status: 502,
          headers: baseHeaders(allowOrigin, { "Content-Type": "application/json" }),
        });
      }

      const responseHeaders = new Headers();
      if (allowOrigin) {
        responseHeaders.set("Access-Control-Allow-Origin", allowOrigin);
        responseHeaders.set("Vary", "Origin");
      }
      responseHeaders.set("Access-Control-Allow-Headers", "Content-Type, Range");
      responseHeaders.set("Access-Control-Expose-Headers", "Content-Range, Content-Length, Accept-Ranges");
      responseHeaders.set("X-Content-Type-Options", "nosniff");
      responseHeaders.set("Content-Disposition", "attachment");
      responseHeaders.set("Accept-Ranges", "bytes");
      responseHeaders.set("Content-Type", "audio/mp4");

      const contentEncoding = remoteRes.headers.get("content-encoding");
      const cl = remoteRes.headers.get("content-length");
      if (cl && !contentEncoding) responseHeaders.set("Content-Length", cl);
      const cr = remoteRes.headers.get("content-range");
      if (cr) responseHeaders.set("Content-Range", cr);
      responseHeaders.set("Cache-Control", "private, max-age=1800");

      if (req.method === "HEAD") {
        try { remoteRes.body?.cancel?.().catch(() => {}); } catch {}
        cleanupAbort();
        return new Response(null, { status: remoteRes.status, headers: responseHeaders });
      }

      return new Response(remoteRes.body, {
        status: remoteRes.status,
        headers: responseHeaders,
      });
    } catch (e) {
      cleanupAbort();
      if (req.signal?.aborted || e?.name === "AbortError") {
        return new Response(null, { status: 499 });
      }
      return new Response(JSON.stringify({ error: `ストリーム取得エラー: ${e.message}` }), {
        status: 502,
        headers: baseHeaders(allowOrigin, { "Content-Type": "application/json" }),
      });
    }
  }

  // action=info
  let resolvedPage = page;
  if (!bvid && shortUrl) {
    try {
      const resolved = await resolveB23ShortUrl(shortUrl);
      bvid = resolved.bvid;
      if (!url.searchParams.has("p")) resolvedPage = resolved.page;
    } catch (e) {
      return new Response(JSON.stringify({ error: e.message }), {
        status: 400,
        headers: baseHeaders(allowOrigin, { "Content-Type": "application/json" }),
      });
    }
  }

  if (!bvid || !isValidBvid(bvid)) {
    return new Response(JSON.stringify({ error: "有効な Bilibili BV ID (例: BV1xxxxxxxxx) または b23.tv URL が必要です" }), {
      status: 400,
      headers: baseHeaders(allowOrigin, { "Content-Type": "application/json" }),
    });
  }

  try {
    const info = await resolveBilibiliInfo(bvid, resolvedPage);
    return new Response(JSON.stringify(info), {
      status: 200,
      headers: baseHeaders(allowOrigin, {
        "Content-Type": "application/json",
        "Cache-Control": "private, max-age=600",
      }),
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: e.message }), {
      status: 502,
      headers: baseHeaders(allowOrigin, { "Content-Type": "application/json" }),
    });
  }
}
