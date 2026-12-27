/**
 * Bilibili 無変換 M4A (audio/mp4) 取得サービス
 *
 * - Bilibili URL / BV ID / b23.tv 短縮 URL の解析
 * - /api/bilibili 経由での動画情報・DASH M4A 音声取得（進捗通知・破損検証付き）
 * - 再エンコードなし（無変換パススルー）
 */

const BVID_MATCH_RE = /(?:^|[^0-9A-Za-z])(BV[0-9A-Za-z]{10})(?=$|[^0-9A-Za-z])/;
const B23_MATCH_RE = /https?:\/\/b23\.tv\/[0-9A-Za-z_-]{4,32}(?:\?[^\s\u3000】」）】]*)?/i;

/**
 * Bilibili の URL / BV ID / シェア文（例: 【タイトル-哔哩哔哩】 https://b23.tv/xxx）から
 * { bvid, page, shortUrl } を抽出する
 * @param {string} input
 * @returns {{ bvid: string|null, page: number, shortUrl: string|null }|null}
 */
export function extractBilibiliId(input) {
  if (!input || typeof input !== "string") return null;
  const str = input.trim();

  // 短縮 URL: https://b23.tv/xxxxxx（先頭にタイトル等が付いたシェア文にも対応）
  const shortMatch = str.match(B23_MATCH_RE);
  if (shortMatch) {
    const rawShort = shortMatch[0].replace(/^http:\/\//i, "https://");
    const cleanShort = rawShort.split(/[?#]/)[0];
    let page = 1;
    const pMatch = rawShort.match(/[?&]p=(\d+)/i);
    if (pMatch) {
      const parsed = parseInt(pMatch[1], 10);
      if (Number.isFinite(parsed) && parsed >= 1) page = parsed;
    }
    return { bvid: null, page, shortUrl: cleanShort };
  }

  // 直接 BV ID または bilibili.com URL（シェア文内に含まれる場合にも対応）
  const bvMatch = str.match(BVID_MATCH_RE);
  if (!bvMatch) return null;

  let page = 1;
  const pMatch = str.match(/[?&]p=(\d+)/i);
  if (pMatch) {
    const parsed = parseInt(pMatch[1], 10);
    if (Number.isFinite(parsed) && parsed >= 1) page = parsed;
  }

  return { bvid: bvMatch[1], page, shortUrl: null };
}

/**
 * Bilibili のシェア文（例: 【タイトル-哔哩哔哩】 https://b23.tv/xxx）からタイトル候補を抽出する
 * @param {string} input
 * @returns {string}
 */
export function extractBilibiliShareTitle(input) {
  if (!input || typeof input !== "string") return "";
  const m = input.match(/【([^】]+)】/);
  if (!m) return "";
  return m[1]
    .replace(/[-_](?:哔哩哔哩|bilibili)(?:[-_]bilibili)?\s*$/i, "")
    .trim();
}

/**
 * Bilibili の動画情報および最高音質 DASH M4A 音声 URL を取得
 * @param {string} input URL または BV ID
 * @param {{ page?: number }} [opts]
 * @returns {Promise<object>}
 */
export async function fetchBilibiliInfo(input, { page = null } = {}) {
  const parsed = extractBilibiliId(input);
  if (!parsed) {
    throw new Error("有効な Bilibili URL または BV ID（例: BV1xxxxxxxxx）を入力してください");
  }

  const explicitPage = (typeof page === "number" && page >= 1) ? page : null;
  const targetPage = explicitPage ?? (parsed.page > 1 ? parsed.page : null);
  const qs = new URLSearchParams({ action: "info" });
  if (targetPage !== null) qs.set("p", String(targetPage));
  if (parsed.bvid) {
    qs.set("bvid", parsed.bvid);
  } else if (parsed.shortUrl) {
    qs.set("shortUrl", parsed.shortUrl);
  }

  const res = await fetch(`/api/bilibili?${qs.toString()}`);
  let data = null;
  try {
    data = await res.json();
  } catch {}
  if (!res.ok || !data || data.error) {
    throw new Error(data?.error || `Bilibili 動画情報の取得に失敗しました (HTTP ${res.status})`);
  }
  return data;
}

/**
 * Bilibili の無変換 M4A (audio/mp4) をストリームダウンロードして Blob を返す
 * @param {object} info fetchBilibiliInfo の戻り値
 * @param {{ onProgress?: (pct: number, loaded: number, total: number) => void, signal?: AbortSignal|null }} [opts]
 * @returns {Promise<Blob>}
 */
export async function downloadBilibiliM4a(info, { onProgress = null, signal = null } = {}) {
  if (!info || (!info.audioUrl && !info.bvid)) {
    throw new Error("Bilibili の音源情報が不足しています");
  }

  const buildStreamUrl = (useFallbackBvid = false) => {
    const qs = new URLSearchParams({ action: "stream" });
    if (!useFallbackBvid && info.audioUrl) {
      qs.set("url", info.audioUrl);
    } else {
      qs.set("bvid", info.bvid);
      qs.set("p", String(info.page || 1));
    }
    return `/api/bilibili?${qs.toString()}`;
  };

  let res = await fetch(buildStreamUrl(false), {
    signal: signal || undefined,
  });
  if (!res.ok && info.audioUrl && info.bvid && [403, 410, 502].includes(res.status)) {
    try { res.body?.cancel?.().catch(() => {}); } catch {}
    res = await fetch(buildStreamUrl(true), {
      signal: signal || undefined,
    });
  }
  if (!res.ok) {
    let msg = `Bilibili 音源のダウンロードに失敗しました (HTTP ${res.status})`;
    try {
      const errJson = await res.json();
      if (errJson?.error) msg = errJson.error;
    } catch {}
    throw new Error(msg);
  }

  const ct = String(res.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
  if (ct.includes("text/html") || ct.includes("application/json")) {
    throw new Error("Bilibili から音声ではないデータが返されました");
  }

  const hasEncoding = Boolean(res.headers.get("Content-Encoding"));
  const clHeader = res.headers.get("Content-Length");
  const expectedTotal = (!hasEncoding && clHeader) ? parseInt(clHeader, 10) : 0;

  let blob;
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks = [];
    let loaded = 0;
    let lastEmit = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.length;
      const now = Date.now();
      if (typeof onProgress === "function" && (now - lastEmit >= 100 || (expectedTotal > 0 && loaded >= expectedTotal))) {
        lastEmit = now;
        const pct = expectedTotal > 0 ? Math.min(99, Math.round((loaded / expectedTotal) * 100)) : 0;
        try { onProgress(pct, loaded, expectedTotal); } catch {}
      }
    }
    if (expectedTotal > 0 && loaded < expectedTotal) {
      throw new Error(`ダウンロードが途中で切断されました (${loaded}/${expectedTotal} bytes)`);
    }
    blob = new Blob(chunks, { type: "audio/mp4" });
    if (typeof onProgress === "function") {
      try { onProgress(100, loaded, expectedTotal || loaded); } catch {}
    }
  } else {
    const raw = await res.blob();
    if (expectedTotal > 0 && raw.size < expectedTotal) {
      throw new Error(`ダウンロードが途中で切断されました (${raw.size}/${expectedTotal} bytes)`);
    }
    blob = new Blob([raw], { type: "audio/mp4" });
    if (typeof onProgress === "function") {
      try { onProgress(100, blob.size, blob.size); } catch {}
    }
  }

  if (!blob || blob.size <= 0) {
    throw new Error("空の音源データが返されました");
  }

  // 先頭バイトで HTML/JSON エラー応答の混入を防止
  try {
    const head = new Uint8Array(await blob.slice(0, 32).arrayBuffer());
    let headStr = "";
    for (let i = 0; i < head.length; i++) headStr += String.fromCharCode(head[i]);
    const trimmed = headStr.trimStart().toLowerCase();
    if (trimmed.startsWith("<!doctype") || trimmed.startsWith("<html") || trimmed.startsWith('{"error"')) {
      throw new Error("Bilibili から音声ではないデータが返されました");
    }
  } catch (checkErr) {
    if (checkErr?.message?.includes("音声ではない")) throw checkErr;
  }

  return blob;
}

/**
 * サムネイル画像 Blob を取得（失敗時は null を返し保存を妨げない）
 * @param {string} thumbnailUrl
 * @returns {Promise<Blob|null>}
 */
export async function fetchBilibiliArtworkBlob(thumbnailUrl) {
  if (!thumbnailUrl || typeof thumbnailUrl !== "string") return null;
  try {
    const safeUrl = thumbnailUrl.replace(/^http:\/\//i, "https://");
    const res = await fetch(safeUrl);
    if (!res.ok) return null;
    const blob = await res.blob();
    if (!blob || blob.size < 16) return null;
    const t = String(blob.type || "").toLowerCase();
    if (!t.startsWith("image/")) return null;
    return blob;
  } catch {
    return null;
  }
}
