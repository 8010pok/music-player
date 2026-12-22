/**
 * クリップボード＆コピペ統合ユーティリティ
 *
 * - ジャケット画像のコピー（OSクリップボード PNG 書込 + アプリ内画像クリップボード）
 * - ジャケット画像の貼り付け（OSクリップボード画像 / pasteイベント / 画像URL / D&D / アプリ内クリップボード）
 * - メタデータ（タグ）のコピー＆貼り付け（曲間・アルバム間の高速コピペ）
 * - トラックリストテキストの一括解析（Wikipedia / Apple Music / Discogs 等のコピペ対応）
 * - 曲名・ファイル名の自動整形（番号・ディスク番号・拡張子分離）
 */

const TAG_CLIPBOARD_KEY = "music_player_tag_clipboard_v1";

/** @type {{ blob: Blob|null, dataUrl: string|null, copiedAt: number } | null} */
let _inAppArtworkClipboard = null;

/** @type {object | null} */
let _inAppTagClipboard = null;

/**
 * テキストをOSクリップボードにコピー（フォールバック付き）
 * @param {string} text
 * @returns {Promise<boolean>}
 */
export async function copyTextToClipboard(text) {
  const str = String(text ?? "");
  if (!str) return false;
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(str);
      return true;
    }
  } catch {}
  try {
    if (typeof document !== "undefined" && document.body) {
      const ta = document.createElement("textarea");
      ta.value = str;
      ta.style.cssText = "position:fixed;left:-9999px;top:-9999px;opacity:0;";
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return !!ok;
    }
  } catch {}
  return false;
}

/**
 * Data URL を Blob に変換（同期・fetch不要）
 * @param {string} dataUrl
 * @returns {Blob|null}
 */
export function dataUrlToBlob(dataUrl) {
  if (!dataUrl || typeof dataUrl !== "string" || !dataUrl.startsWith("data:")) return null;
  const commaIdx = dataUrl.indexOf(",");
  if (commaIdx < 0) return null;
  const header = dataUrl.slice(0, commaIdx);
  const b64 = dataUrl.slice(commaIdx + 1);
  const mimeMatch = header.match(/^data:([^;]+);base64/i);
  if (!mimeMatch) return null;
  const mime = mimeMatch[1];
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return new Blob([bytes], { type: mime });
  } catch {
    return null;
  }
}

/**
 * 画像 Blob / URL を PNG Blob に変換（OS ClipboardItem 用）
 * @param {Blob|string} source
 * @returns {Promise<Blob|null>}
 */
async function toPngBlobForOsClipboard(source) {
  try {
    let blob = null;
    if (source instanceof Blob) {
      blob = source;
    } else if (typeof source === "string" && source.startsWith("data:")) {
      blob = dataUrlToBlob(source);
    } else if (typeof source === "string" && source.startsWith("http")) {
      const res = await fetch(source);
      if (res.ok) blob = await res.blob();
    }
    if (!blob) return null;
    if (blob.type === "image/png") return blob;

    // canvas 経由で PNG へ変換（多くのブラウザは ClipboardItem で image/png のみ受理）
    if (typeof document === "undefined" || typeof Image === "undefined") return blob;
    const objUrl = URL.createObjectURL(blob);
    try {
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error("img decode failed"));
        el.src = objUrl;
      });
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth || img.width || 500;
      canvas.height = img.naturalHeight || img.height || 500;
      const ctx = canvas.getContext("2d");
      if (!ctx) return blob;
      ctx.drawImage(img, 0, 0);
      return await new Promise((resolve) => {
        if (typeof canvas.toBlob === "function") {
          canvas.toBlob((b) => resolve(b || blob), "image/png");
        } else {
          resolve(blob);
        }
      });
    } finally {
      try { URL.revokeObjectURL(objUrl); } catch {}
    }
  } catch {
    return null;
  }
}

/**
 * ジャケット画像をコピー（アプリ内クリップボード + 可能なら OS クリップボードへ PNG 書込）
 * @param {Blob|string} source  Blob、data:image/...、または https://... URL
 * @returns {Promise<{ ok: boolean, osCopied: boolean, inAppCopied: boolean }>}
 */
export async function copyArtworkToClipboard(source) {
  if (!source) return { ok: false, osCopied: false, inAppCopied: false };
  let blob = null;
  let dataUrl = null;

  if (source instanceof Blob) {
    blob = source;
  } else if (typeof source === "string" && source.startsWith("data:image/")) {
    dataUrl = source;
    blob = dataUrlToBlob(source);
  } else if (typeof source === "string" && (source.startsWith("https://") || source.startsWith("blob:"))) {
    try {
      const res = await fetch(source);
      if (res.ok) blob = await res.blob();
    } catch {}
  }

  if (!blob && !dataUrl) {
    return { ok: false, osCopied: false, inAppCopied: false };
  }

  _inAppArtworkClipboard = {
    blob: blob || null,
    dataUrl: dataUrl || null,
    copiedAt: Date.now(),
  };

  let osCopied = false;
  try {
    if (
      typeof navigator !== "undefined" &&
      navigator.clipboard &&
      typeof navigator.clipboard.write === "function" &&
      typeof ClipboardItem !== "undefined"
    ) {
      const pngBlob = await toPngBlobForOsClipboard(blob || dataUrl);
      if (pngBlob) {
        await navigator.clipboard.write([new ClipboardItem({ "image/png": pngBlob })]);
        osCopied = true;
      }
    }
  } catch {
    // OSクリップボード権限拒否・Safari制限時はアプリ内クリップボードで確実に動作
  }

  return { ok: true, osCopied, inAppCopied: true };
}

/**
 * アプリ内クリップボードにコピー済みアートワークがあるか
 */
export function hasInAppCopiedArtwork() {
  return !!(_inAppArtworkClipboard && (_inAppArtworkClipboard.blob || _inAppArtworkClipboard.dataUrl));
}

/**
 * アプリ内クリップボードのコピー済みアートワークを取得
 */
export function getInAppCopiedArtwork() {
  return _inAppArtworkClipboard;
}

/**
 * URL文字列が画像URLとして妥当か判定し Blob 取得を試行
 * @param {string} rawText
 * @returns {Promise<Blob|null>}
 */
export async function fetchImageBlobFromText(rawText) {
  const s = String(rawText || "").trim();
  if (!s) return null;
  if (s.startsWith("data:image/")) {
    return dataUrlToBlob(s);
  }
  if (/^https?:\/\/\S+/i.test(s)) {
    try {
      const res = await fetch(s);
      if (!res.ok) return null;
      const contentType = res.headers?.get?.("content-type") || "";
      const blob = await res.blob();
      if (!blob || blob.size < 64) return null;
      if (contentType && !contentType.startsWith("image/") && !blob.type.startsWith("image/")) {
        return null;
      }
      return blob;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * paste / drop イベントの DataTransfer から画像 Blob または画像 URL を抽出
 * @param {DataTransfer|null|undefined} dt
 * @returns {Promise<{ blob: Blob, source: "event-image"|"event-url" } | null>}
 */
export async function extractImageFromDataTransfer(dt) {
  if (!dt) return null;

  // 1. items から画像 Blob を優先取得
  if (dt.items && dt.items.length > 0) {
    for (const item of Array.from(dt.items)) {
      if (item.kind === "file" && item.type && item.type.startsWith("image/")) {
        const file = item.getAsFile();
        if (file && file.size > 0) {
          return { blob: file, source: "event-image" };
        }
      }
    }
  }

  // 2. files から画像ファイルを取得
  if (dt.files && dt.files.length > 0) {
    for (const file of Array.from(dt.files)) {
      if (file && file.type && file.type.startsWith("image/") && file.size > 0) {
        return { blob: file, source: "event-image" };
      }
    }
  }

  // 3. テキストとして画像URLまたは data:image URL が貼られた場合
  if (typeof dt.getData === "function") {
    const uriText = dt.getData("text/uri-list") || dt.getData("text/plain") || "";
    const trimmed = uriText.trim();
    if (trimmed && (trimmed.startsWith("data:image/") || /^https?:\/\/\S+/i.test(trimmed))) {
      const blob = await fetchImageBlobFromText(trimmed);
      if (blob) {
        return { blob, source: "event-url" };
      }
    }
  }

  return null;
}

/**
 * クリップボード（OSクリップボード優先 → アプリ内コピー済み画像）から画像を読み取る
 * @returns {Promise<{ blob: Blob, source: "os-image"|"os-url"|"in-app" } | null>}
 */
export async function readImageFromClipboard() {
  // 1. OS クリップボードから画像 / URL 読み取りを試行
  if (typeof navigator !== "undefined" && navigator.clipboard) {
    if (typeof navigator.clipboard.read === "function") {
      try {
        const items = await navigator.clipboard.read();
        for (const item of items) {
          const imgType = item.types.find((t) => t.startsWith("image/"));
          if (imgType) {
            const blob = await item.getType(imgType);
            if (blob && blob.size > 0) {
              return { blob, source: "os-image" };
            }
          }
        }
        // 画像が無ければテキストから画像URLを探す
        for (const item of items) {
          if (item.types.includes("text/plain")) {
            const textBlob = await item.getType("text/plain");
            const text = (await textBlob.text()).trim();
            if (text && (text.startsWith("data:image/") || /^https?:\/\/\S+/i.test(text))) {
              const imgBlob = await fetchImageBlobFromText(text);
              if (imgBlob) return { blob: imgBlob, source: "os-url" };
            }
          }
        }
      } catch {
        // 権限未許可・iOS Safari 非対応時は次へフォールバック
      }
    } else if (typeof navigator.clipboard.readText === "function") {
      try {
        const text = (await navigator.clipboard.readText()).trim();
        if (text && (text.startsWith("data:image/") || /^https?:\/\/\S+/i.test(text))) {
          const imgBlob = await fetchImageBlobFromText(text);
          if (imgBlob) return { blob: imgBlob, source: "os-url" };
        }
      } catch {}
    }
  }

  // 2. フォールバック: アプリ内でコピー済みのジャケット画像
  if (_inAppArtworkClipboard) {
    const blob = _inAppArtworkClipboard.blob || dataUrlToBlob(_inAppArtworkClipboard.dataUrl);
    if (blob) {
      return { blob, source: "in-app" };
    }
  }

  return null;
}

/**
 * トラック/アルバムのメタデータ（タグ一式）をアプリ内クリップボードへコピー
 * @param {object} tags
 */
export function copyTrackTags(tags) {
  if (!tags || typeof tags !== "object") return null;
  const payload = {
    title: String(tags.title || "").trim(),
    artist: String(tags.artist || "").trim(),
    album: String(tags.album || "").trim(),
    albumArtist: String(tags.albumArtist || "").trim(),
    trackNo: String(tags.trackNo || "").trim(),
    discNo: String(tags.discNo || "").trim(),
    year: String(tags.year || "").trim(),
    genre: String(tags.genre || "").trim(),
    memo: String(tags.memo || "").trim(),
    artworkDataUrl: typeof tags.artworkDataUrl === "string" && tags.artworkDataUrl.startsWith("data:image/")
      ? tags.artworkDataUrl
      : null,
    artworkBlob: tags.artworkBlob instanceof Blob ? tags.artworkBlob : null,
    copiedAt: Date.now(),
  };
  _inAppTagClipboard = payload;

  // sessionStorage にもテキスト系メタデータを退避（別画面移動や一時リロードでも維持）
  try {
    if (typeof sessionStorage !== "undefined") {
      const serializable = { ...payload, artworkBlob: null, artworkDataUrl: null };
      sessionStorage.setItem(TAG_CLIPBOARD_KEY, JSON.stringify(serializable));
    }
  } catch {}
  return payload;
}

/**
 * コピー済みメタデータ（タグ一式）を取得
 * @returns {object|null}
 */
export function getCopiedTrackTags() {
  if (_inAppTagClipboard) return _inAppTagClipboard;
  try {
    if (typeof sessionStorage !== "undefined") {
      const raw = sessionStorage.getItem(TAG_CLIPBOARD_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          _inAppTagClipboard = parsed;
          return parsed;
        }
      }
    }
  } catch {}
  return null;
}

/**
 * コピー済みタグがあるか
 */
export function hasCopiedTrackTags() {
  return !!getCopiedTrackTags();
}

/**
 * 貼り付けられたトラックリスト文字列を自動解析（曲名・トラック番号・ディスク番号・アーティスト）
 *
 * 対応フォーマット例:
 *   - "Disc 1" / "DISC 2:" / "CD 2" / "ディスク2"
 *   - "1. アイドル" / "01. アイドル (3:33)" / "01 - アイドル"
 *   - "2-01. 群青" (Disc 2, Track 1)
 *   - "1\t夜に駆ける\tYOASOBI\t4:21" (タブ区切り)
 *   - "「怪物」 3:26"
 *
 * @param {string} rawText
 * @returns {Array<{ discNo: string, trackNo: string, title: string, artist: string }>}
 */
export function parseTracklistText(rawText) {
  if (!rawText || typeof rawText !== "string") return [];
  const lines = rawText
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  const items = [];
  let currentDisc = "";
  let autoTrackNo = 1;

  for (const line of lines) {
    // Disc ヘッダー行の検出 (例: "Disc 1", "DISC 2:", "CD2", "ディスク 2", "[Disc 2]")
    const discHeaderMatch = line.match(
      /^[\[\(【\-\s*=]*(?:disc|disk|cd|ディスク)\s*#?\s*(\d+)\b[^a-zA-Z0-9\u3040-\u9FAF]*$/i
    );
    if (discHeaderMatch) {
      currentDisc = String(parseInt(discHeaderMatch[1], 10));
      autoTrackNo = 1;
      continue;
    }

    // タブ区切り (Wikipediaテーブル / Excel / スプレッドシート)
    if (line.includes("\t")) {
      const cols = line.split("\t").map((c) => c.trim()).filter(Boolean);
      if (cols.length === 0) continue;
      // ヘッダー行スキップ ("No." "Title" "曲名" など)
      if (/^(?:#|no\.?|track|番号|曲順)$/i.test(cols[0]) && cols.length >= 2) continue;

      let discNo = currentDisc || "";
      let trackNo = "";
      let title = "";
      let artist = "";

      let idx = 0;
      const firstDiscTrack = cols[0].match(/^(\d+)-(\d+)\.?$/);
      if (firstDiscTrack) {
        discNo = String(parseInt(firstDiscTrack[1], 10));
        trackNo = String(parseInt(firstDiscTrack[2], 10));
        idx = 1;
      } else if (/^\d{1,3}\.?$/.test(cols[0])) {
        trackNo = String(parseInt(cols[0], 10));
        idx = 1;
      }

      // 末尾の再生時間列 (3:45 / 04:12) を除外
      const rest = cols.slice(idx).filter((c) => !/^\(?\d{1,2}:\d{2}(?::\d{2})?\)?$/.test(c));
      title = stripMatchingQuotes(rest[0] || "");
      artist = rest[1] ? stripMatchingQuotes(rest[1]) : "";

      if (title) {
        items.push({
          discNo: discNo || currentDisc || "",
          trackNo: trackNo || String(autoTrackNo),
          title,
          artist,
        });
        autoTrackNo++;
      }
      continue;
    }

    // 通常テキスト行
    let rest = line;
    let discNo = currentDisc || "";
    let trackNo = "";

    // "2-01. 曲名" / "1-03 曲名" 形式
    const discTrackPrefix = rest.match(/^(\d+)-(\d{1,3})(?:[\.\)\]:\s\-–—]+)(.+)$/);
    if (discTrackPrefix) {
      discNo = String(parseInt(discTrackPrefix[1], 10));
      trackNo = String(parseInt(discTrackPrefix[2], 10));
      rest = discTrackPrefix[3].trim();
    } else {
      // "Track 01: 曲名" / "01. 曲名" / "1) 曲名" / "01 - 曲名" / "01 曲名"
      const numPrefix = rest.match(/^(?:track\s*)?(\d{1,3})(?:[\.\)\]:：]|[\s\-–—]+)(.+)$/i);
      if (numPrefix) {
        trackNo = String(parseInt(numPrefix[1], 10));
        rest = numPrefix[2].replace(/^[\s.\-_–—:：]+/, "").trim();
      } else {
        // 先頭箇条書き記号除去
        rest = rest.replace(/^[•・●○◆◇▶▷\-*]\s+/, "").trim();
      }
    }

    // 末尾の再生時間除去 (例: "曲名 3:45", "曲名 (03:45)", "曲名 [4:12]", "曲名 - 3:45")
    rest = rest
      .replace(/\s*[-–—]?\s*[\(\[（]?\d{1,2}:\d{2}(?::\d{2})?[\)\]）]?\s*$/, "")
      .trim();

    const title = stripMatchingQuotes(rest);
    if (!title) continue;

    items.push({
      discNo: discNo || currentDisc || "",
      trackNo: trackNo || String(autoTrackNo),
      title,
      artist: "",
    });
    autoTrackNo++;
  }

  return items;
}

function stripMatchingQuotes(str) {
  let s = String(str || "").trim();
  const pairs = [
    ['"', '"'],
    ["'", "'"],
    ["「", "」"],
    ["『", "』"],
    ["“", "”"],
  ];
  for (const [open, close] of pairs) {
    if (s.length >= 2 && s.startsWith(open) && s.endsWith(close)) {
      s = s.slice(open.length, s.length - close.length).trim();
    }
  }
  return s;
}

/**
 * ファイル名や乱雑な曲名から、曲名・トラック番号・ディスク番号・アーティストを自動抽出・整形
 * 例: "01. YOASOBI - アイドル (Official Video).flac" -> { trackNo: "1", artist: "YOASOBI", title: "アイドル", discNo: "" }
 * 例: "2-05 群青.mp3" -> { discNo: "2", trackNo: "5", title: "群青", artist: "" }
 * @param {string} raw
 * @returns {{ discNo: string, trackNo: string, title: string, artist: string }}
 */
export function cleanTrackTitleAndNumber(raw) {
  let s = String(raw || "").trim();
  if (!s) return { discNo: "", trackNo: "", title: "", artist: "" };

  // 拡張子除去
  s = s.replace(/\.(mp3|flac|m4a|m4b|aac|ogg|oga|opus|wav|webm|wma|alac|mp4)$/i, "").trim();
  // Google Drive / YouTube ノイズ除去
  s = s
    .replace(/\(Google Drive\)/gi, "")
    .replace(/\s*[\(\[（【](?:official\s+(?:music\s+)?video|official\s+audio|mv|pv|lyric\s+video|高音質|フル|full(?:\s+ver\.?)?|hd|hq)[\)\]）】]/gi, "")
    .trim();

  let discNo = "";
  let trackNo = "";

  // "2-05 曲名" / "Disc2-05 曲名"
  const dm = s.match(/^(?:disc\s*)?(\d+)[-_. ](\d{1,3})[\s.\-_–—]+(.+)$/i);
  if (dm) {
    discNo = String(parseInt(dm[1], 10));
    trackNo = String(parseInt(dm[2], 10));
    s = dm[3].trim();
  } else {
    const tm = s.match(/^(\d{1,3})(?:[\.\)\]]\s*|\s*[-–—_]\s+|\s+)(.+)$/);
    if (tm) {
      trackNo = String(parseInt(tm[1], 10));
      s = tm[2].trim();
    }
  }

  let artist = "";
  let title = s;

  // "Artist - Title" パターン（前後にスペースがあるハイフンのみ分離して "B-DASH" 等の誤爆を防止）
  const dashIdx = s.indexOf(" - ");
  if (dashIdx > 0 && dashIdx < s.length - 3) {
    const left = s.slice(0, dashIdx).trim();
    const right = s.slice(dashIdx + 3).trim();
    if (left && right) {
      artist = left;
      title = right;
    }
  }

  return { discNo, trackNo, title: title.trim(), artist: artist.trim() };
}
