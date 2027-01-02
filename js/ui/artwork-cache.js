/**
 * アートワーク Blob → Object URL のキャッシュ
 *
 * 同じトラックを複数箇所（再生画面 / ミニプレイヤー / ライブラリ一覧）で
 * 表示するたびに createObjectURL/revokeObjectURL を繰り返すと、
 *   - URL 切替の隙間で画像が一瞬消える
 *   - blob URL を共有先で先に revoke してしまい <img> がロード失敗する
 * といった不具合が起きる。
 *
 * このモジュールは「ID -> URL」を保持し、同じ ID なら同じ URL を返す。
 * メモリリークになり得るが、音楽プレイヤーの想定規模では問題にならない。
 */

const idToUrl = new Map();
const brokenAttempts = new Map();
// 大きな Base64 Data URL を軽量な blob: Object URL に1回だけ変換キャッシュし、
// 一覧描画 (innerHTML) 時の数十MB文字列生成・HTMLパース負荷を劇的に削減する。
// 同一アルバム内の複数曲が同じジャケット Base64 を持つ場合は fingerprint 単位で
// 1つの Blob URL を参照カウント共有し、重複デコードとメモリ消費を排除する。
const idToFastDataUrl = new Map(); // id -> { fp: string, url: string }
const fpToFastEntry = new Map();   // fp -> { url: string, ids: Set<string> }

function dataUrlFingerprint(dataUrl) {
  const len = dataUrl.length;
  return `${len}:${dataUrl.slice(0, 48)}:${dataUrl.slice(-32)}`;
}

function decodeBase64DataUrlToBlob(dataUrl) {
  const commaIdx = dataUrl.indexOf(",");
  if (commaIdx < 0) return null;
  const header = dataUrl.slice(0, commaIdx);
  const mimeMatch = header.match(/^data:([^;]+);base64/i);
  if (!mimeMatch) return null;
  try {
    const b64 = dataUrl.slice(commaIdx + 1);
    let bytes;
    if (typeof Uint8Array !== "undefined" && typeof Uint8Array.fromBase64 === "function") {
      bytes = Uint8Array.fromBase64(b64);
    } else {
      const bin = atob(b64);
      bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    }
    return new Blob([bytes], { type: mimeMatch[1] });
  } catch {
    return null;
  }
}

function detachFastEntryForId(id) {
  const fast = idToFastDataUrl.get(id);
  if (!fast) return;
  idToFastDataUrl.delete(id);
  const shared = fpToFastEntry.get(fast.fp);
  if (shared) {
    shared.ids.delete(id);
    if (shared.ids.size === 0) {
      fpToFastEntry.delete(fast.fp);
      try { URL.revokeObjectURL(shared.url); } catch {}
    }
  } else {
    try { URL.revokeObjectURL(fast.url); } catch {}
  }
}

/**
 * トラックに対応するアートワーク URL を返す。
 * 無ければ null。
 *
 * @param {object} track  { id, artworkDataUrl?, artworkUrl?, artworkBlob? }
 * @returns {string|null}
 */
const RASTER_DATA_URL_RE = /^data:image\/(jpeg|jpg|png|webp|gif|avif|bmp);base64,/i;

export function getArtworkUrl(track) {
  if (!track || !track.id) return null;
  if (brokenAttempts.has(track.id)) return null;

  // 1. Base64 ラスター画像 Data URL があれば最優先（SVG/HTML 等の非ラスター data: を除外）
  if (track.artworkDataUrl && typeof track.artworkDataUrl === "string" && RASTER_DATA_URL_RE.test(track.artworkDataUrl)) {
    return track.artworkDataUrl;
  }

  // 2. 外部 URL は HTTPS または安全なラスター画像 Data URL のみ許可
  if (track.artworkUrl && typeof track.artworkUrl === "string" && (track.artworkUrl.startsWith("https://") || RASTER_DATA_URL_RE.test(track.artworkUrl))) {
    return track.artworkUrl;
  }

  if (!track.artworkBlob) return null;

  const cached = idToUrl.get(track.id);
  if (cached) return cached;

  const blob = normalizeBlob(track.artworkBlob);
  if (!blob || blob.size < 8) return null;

  try {
    const u = URL.createObjectURL(blob);
    idToUrl.set(track.id, u);
    return u;
  } catch {
    return null;
  }
}

/**
 * 一覧・グリッド描画専用の超軽量アートワーク URL 取得。
 * - 数十KBの Base64 artworkDataUrl を初回のみ短い blob: URL に変換・キャッシュし、
 *   画面切替・リスト描画時の HTML 文字列サイズとメモリコピーを 100 分の 1 以下に抑える。
 * - 同一ジャケット (fingerprint 一致) のトラック群はデコード結果の blob: URL を共有する。
 * - Blob / URL.createObjectURL が使えない環境では getArtworkUrl にフォールバック。
 *
 * @param {object} track
 * @returns {string|null}
 */
export function getFastArtworkUrl(track) {
  if (!track || !track.id) return null;
  if (brokenAttempts.has(track.id)) return null;
  const canDecodeBase64 = typeof atob === "function" || (typeof Uint8Array !== "undefined" && typeof Uint8Array.fromBase64 === "function");
  if (
    track.artworkDataUrl &&
    typeof track.artworkDataUrl === "string" &&
    RASTER_DATA_URL_RE.test(track.artworkDataUrl) &&
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function" &&
    typeof Blob !== "undefined" &&
    canDecodeBase64
  ) {
    const fp = dataUrlFingerprint(track.artworkDataUrl);
    const cached = idToFastDataUrl.get(track.id);
    if (cached && cached.fp === fp) {
      return cached.url;
    }
    if (cached) {
      detachFastEntryForId(track.id);
    }
    const existingShared = fpToFastEntry.get(fp);
    if (existingShared) {
      existingShared.ids.add(track.id);
      idToFastDataUrl.set(track.id, { fp, url: existingShared.url });
      return existingShared.url;
    }
    const blob = decodeBase64DataUrlToBlob(track.artworkDataUrl);
    if (blob && blob.size >= 8) {
      try {
        const objUrl = URL.createObjectURL(blob);
        fpToFastEntry.set(fp, { url: objUrl, ids: new Set([track.id]) });
        idToFastDataUrl.set(track.id, { fp, url: objUrl });
        return objUrl;
      } catch {}
    }
  }
  return getArtworkUrl(track);
}

/**
 * 画像ロード失敗時に呼び出し、壊れた URL のキャッシュを破棄して再生成・フォールバックを促す。
 * @param {string} id
 */
export function markArtworkBroken(id) {
  if (!id) return;
  const count = (brokenAttempts.get(id) || 0) + 1;
  brokenAttempts.set(id, count);
  const u = idToUrl.get(id);
  if (u) {
    try { URL.revokeObjectURL(u); } catch {}
    idToUrl.delete(id);
  }
  detachFastEntryForId(id);
}

/**
 * 指定 ID のキャッシュ URL を破棄する（トラック削除時やアートワーク差し替え時など）。
 */
export function releaseArtwork(id) {
  if (!id) return;
  brokenAttempts.delete(id);
  const u = idToUrl.get(id);
  if (u) {
    try { URL.revokeObjectURL(u); } catch {}
    idToUrl.delete(id);
  }
  detachFastEntryForId(id);
}

/**
 * 全キャッシュ URL を破棄する（全データ削除など、ライブラリ全消去時）。
 * releaseArtwork は単一 ID 用なので、全削除では idToUrl に溜まった全 Object URL が
 * revoke されず blob がページ寿命まで残存する。この関数で全件 revoke して map を空に
 * する。解放後に再描画されれば getArtworkUrl が遅延再生成するため表示には影響しない。
 */
export function releaseAllArtwork() {
  brokenAttempts.clear();
  for (const u of idToUrl.values()) {
    try { URL.revokeObjectURL(u); } catch {}
  }
  idToUrl.clear();
  const revokedUrls = new Set();
  for (const entry of fpToFastEntry.values()) {
    revokedUrls.add(entry.url);
    try { URL.revokeObjectURL(entry.url); } catch {}
  }
  fpToFastEntry.clear();
  for (const fast of idToFastDataUrl.values()) {
    if (!revokedUrls.has(fast.url)) {
      try { URL.revokeObjectURL(fast.url); } catch {}
    }
  }
  idToFastDataUrl.clear();
}

function normalizeBlob(b) {
  if (!b) return null;
  if (typeof Blob !== "undefined" && b instanceof Blob) return b;
  try {
    if (b.buffer instanceof ArrayBuffer) {
      return new Blob([b]);
    }
    if (b instanceof ArrayBuffer) {
      return new Blob([b]);
    }
    if (Array.isArray(b) || (b.data && Array.isArray(b.data))) {
      return new Blob([new Uint8Array(b.data || b)]);
    }
  } catch {}
  return null;
}

// === 画像変更エラー診断ログ（画像本体・ローカルパス・個人情報は一切記録しない） ===
let _lastArtworkDiagnostics = {
  targetType: null,     // "track" | "album" | "artist" | "multi"
  targetIdTail: null,   // 末尾6文字のみ
  fileType: null,
  fileSize: 0,
  decoded: false,
  resized: false,
  saved: false,
  recordUpdated: false,
  syncQueued: false,
  rendered: false,
  errorName: null,
  timestamp: 0,
};

export function sanitizeTargetIdTail(rawId) {
  if (!rawId) return "none";
  const str = String(rawId).trim();
  if (!str) return "none";
  return str.length > 6 ? str.slice(-6) : str;
}

export function recordArtworkDiagnostics(patch = {}) {
  const next = {
    ..._lastArtworkDiagnostics,
    ...patch,
    timestamp: Date.now(),
  };
  if (patch.targetId !== undefined) {
    next.targetIdTail = sanitizeTargetIdTail(patch.targetId);
    delete next.targetId;
  } else if (patch.targetIdTail !== undefined) {
    next.targetIdTail = sanitizeTargetIdTail(patch.targetIdTail);
  }
  // 画像本体やローカルパスが誤って混入しないよう保護
  delete next.dataUrl;
  delete next.artworkDataUrl;
  delete next.blob;
  delete next.filePath;
  delete next.fileName;
  _lastArtworkDiagnostics = next;
  return { ..._lastArtworkDiagnostics };
}

export function getLastArtworkDiagnostics() {
  return { ..._lastArtworkDiagnostics };
}
