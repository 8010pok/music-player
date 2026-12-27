/**
 * アルバム集計・正規化・ソート用ユーティリティ
 *
 * - 既存の tracks 配列からインメモリでアルバム情報を動的に抽出・集計
 * - 副作用のない純粋関数として実装（単体テスト容易性を確保）
 */

/**
 * アルバム識別比較用テキスト正規化（安全な比較用正規化）
 * - 表示用テキストは変更せず、グループキー比較時のみ適用
 * - 安全な正規化のみ行い、波ダッシュ・ハイフン類・Edition等は意図的に統一しない
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeAlbumText(value) {
  if (value == null) return "";
  let s = String(value);

  // 1. Unicode NFC 正規化 (濁点・半濁点の結合文字 NFD などを統一)
  try {
    s = s.normalize("NFC");
  } catch (_) {}

  // 2. ゼロ幅文字・BOM・不可視制御文字を除去
  s = s.replace(/[\u200B-\u200D\uFEFF\u0000-\u001F\u007F-\u009F]/g, "");

  // 3. 全角スペースを半角スペースへ変換
  s = s.replace(/\u3000/g, " ");

  // 4. 連続空白を単一の半角スペースへ統一
  s = s.replace(/\s+/g, " ");

  // 5. スマートクォートを通常クォートへ統一
  s = s.replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"');

  // 6. 前後の空白を除去し、英字の大文字小文字を統一
  return s.trim().toLowerCase();
}

/**
 * トラック番号またはディスク番号の文字列から整数を抽出する
 * - "1", "01", "1/12", "2/2" などの先頭数値をパース
 * - 解析不能時は fallback を返す
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
export function parseTrackIndex(value, fallback = 0) {
  if (value == null) return fallback;
  const str = String(value).trim();
  if (!str) return fallback;
  const match = str.match(/^(\d+)/);
  if (!match) return fallback;
  const n = parseInt(match[1], 10);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * 不正または無意味なアルバム/アーティスト文字列（boolean true/false の文字列化等）かどうかを判定
 * @param {unknown} val
 * @returns {boolean}
 */
export function isInvalidAlbumValue(val) {
  if (val == null || typeof val === "boolean") return true;
  const s = String(val).trim();
  if (!s) return true;
  const lower = s.toLowerCase();
  return (
    lower === "true" ||
    lower === "false" ||
    lower === "null" ||
    lower === "undefined"
  );
}

/**
 * トラックからアルバムアーティスト名を取得する（表示用）
 * - albumArtist || artist || "不明なアーティスト"
 * - タグの元の表記（大文字小文字など）を維持
 * @param {object} track
 * @returns {string}
 */
export function getAlbumArtist(track) {
  if (!track) return "不明なアーティスト";
  const aa = !isInvalidAlbumValue(track.albumArtist) ? String(track.albumArtist || "").trim() : "";
  if (aa) return aa;
  const a = !isInvalidAlbumValue(track.artist) ? String(track.artist || "").trim() : "";
  if (a) return a;
  return "不明なアーティスト";
}

/**
 * トラックからアルバム名を取得する（表示用）
 * - album || "不明なアルバム"
 * - タグの元の表記を維持
 * @param {object} track
 * @returns {string}
 */
export function getAlbumTitle(track) {
  if (!track || isInvalidAlbumValue(track.album)) return "不明なアルバム";
  const alb = String(track.album || "").trim();
  return alb || "不明なアルバム";
}

/**
 * アルバム識別用の一意キーを生成する
 * - albumArtist (または artist) と album の組み合わせ
 * - 前後空白・大文字小文字を正規化して同一判定
 * - year は初期版ではアルバムキーに含めない
 * @param {object} track
 * @returns {string}
 */
export function getAlbumKey(track) {
  const normArtist = normalizeAlbumText(getAlbumArtist(track));
  const normAlbum = normalizeAlbumText(getAlbumTitle(track));
  return `alb:${encodeURIComponent(normArtist)}:${encodeURIComponent(normAlbum)}`;
}

const JA_COLLATOR = typeof Intl !== "undefined" && typeof Intl.Collator === "function"
  ? new Intl.Collator("ja")
  : { compare: (a, b) => String(a).localeCompare(String(b), "ja") };

let _cachedAlbumsVer = -1;
let _cachedAlbumsLen = -1;
let _cachedAlbumsSourceRef = null;
let _cachedAlbumsResult = null;

/**
 * ライブラリキャッシュバージョンに連動したメモ化版 groupTracksIntoAlbums
 * （画面移動ごとの全曲再グループ化・ソート計算を O(1) に短縮）
 * @param {Array<object>} tracks
 * @param {number} version
 * @returns {Array<object>}
 */
export function getCachedAlbums(tracks, version) {
  if (
    typeof version === "number" &&
    version >= 0 &&
    _cachedAlbumsResult &&
    _cachedAlbumsVer === version &&
    _cachedAlbumsSourceRef === tracks &&
    Array.isArray(tracks) &&
    _cachedAlbumsLen === tracks.length
  ) {
    return _cachedAlbumsResult;
  }
  const result = groupTracksIntoAlbums(tracks);
  if (typeof version === "number" && version >= 0 && Array.isArray(tracks)) {
    _cachedAlbumsVer = version;
    _cachedAlbumsLen = tracks.length;
    _cachedAlbumsSourceRef = tracks;
    _cachedAlbumsResult = result;
  }
  return result;
}

/**
 * アルバム内の曲順ソート比較関数
 * 1. discNo (未指定は Disc 1 扱い)
 * 2. trackNo (番号あり優先、未指定は番号付きの後ろ)
 * 3. title (五十音/アルファベット順)
 * 4. originalName (ファイル名順)
 * @param {object} a
 * @param {object} b
 * @returns {number}
 */
export function compareAlbumTracks(a, b) {
  // 1. discNo / discNumber (未指定は Disc 1)
  const discA = parseTrackIndex(a?.discNo != null ? a.discNo : a?.discNumber, 1);
  const discB = parseTrackIndex(b?.discNo != null ? b.discNo : b?.discNumber, 1);
  if (discA !== discB) return discA - discB;

  // 2. trackNo / trackNumber の有無判定
  const rawA = a?.trackNo != null ? a.trackNo : a?.trackNumber;
  const rawB = b?.trackNo != null ? b.trackNo : b?.trackNumber;
  const strA = rawA != null ? String(rawA).trim() : "";
  const strB = rawB != null ? String(rawB).trim() : "";
  const hasA = /^\d+/.test(strA);
  const hasB = /^\d+/.test(strB);

  if (hasA && hasB) {
    const numA = parseTrackIndex(strA, 999);
    const numB = parseTrackIndex(strB, 999);
    if (numA !== numB) return numA - numB;
  } else if (hasA !== hasB) {
    // trackNo がある曲が前、ない曲が後ろ
    return hasA ? -1 : 1;
  }

  // 3. title
  const titleA = String(a?.title || "").trim();
  const titleB = String(b?.title || "").trim();
  const cmpTitle = JA_COLLATOR.compare(titleA, titleB);
  if (cmpTitle !== 0) return cmpTitle;

  // 4. originalName
  const origA = String(a?.originalName || "").trim();
  const origB = String(b?.originalName || "").trim();
  return JA_COLLATOR.compare(origA, origB);
}

/**
 * 全トラック配列をアルバム単位に動的グループ化する
 * - 元の tracks 配列を破壊しない
 * - アルバムごとに曲一覧を compareAlbumTracks で整列
 * - artworkTrack には artworkBlob を持つ最初の曲を採用
 * @param {Array<object>} tracks
 * @returns {Array<{key: string, title: string, albumArtist: string, year: string, tracks: Array<object>, trackCount: number, discCount: number, artworkTrack: object|null}>}
 */
export function groupTracksIntoAlbums(tracks) {
  if (!Array.isArray(tracks)) return [];
  const map = new Map();

  for (const t of tracks) {
    if (!t) continue;
    const key = getAlbumKey(t);
    let album = map.get(key);
    if (!album) {
      album = {
        key,
        title: getAlbumTitle(t),
        albumArtist: getAlbumArtist(t),
        year: String(t.year || "").trim(),
        tracks: [],
        trackCount: 0,
        discCount: 1,
        artworkTrack: null,
      };
      map.set(key, album);
    }
    // 初回に year が空だった場合、後続トラックで値があれば反映
    if (!album.year && t.year) {
      album.year = String(t.year).trim();
    }
    album.tracks.push(t);
  }

  const result = [];
  for (const album of map.values()) {
    // トラック配列のコピーを作ってソート（入力不変）
    album.tracks.sort(compareAlbumTracks);
    album.trackCount = album.tracks.length;

    // ディスク数集計
    const discs = new Set(album.tracks.map((t) => parseTrackIndex(t.discNo != null ? t.discNo : t?.discNumber, 1)));
    album.discCount = Math.max(1, discs.size);

    // artworkBlob または artworkDataUrl を持つ先頭トラック
    album.artworkTrack = album.tracks.find((t) => t && (t.artworkBlob || t.artworkDataUrl || t.artworkUrl)) || null;

    result.push(album);
  }

  return result;
}

/**
 * アルバム一覧の並び替え
 * - 元の albums 配列を破壊しない
 * @param {Array<object>} albums
 * @param {string} sortKey "title-asc" | "title-desc" | "artist-asc" | "year-desc" | "year-asc" | "recent"
 * @returns {Array<object>}
 */
export function sortAlbums(albums, sortKey = "title-asc") {
  if (!Array.isArray(albums)) return [];
  const list = albums.slice();

  switch (sortKey) {
    case "title-desc":
      return list.sort((a, b) => JA_COLLATOR.compare(b.title || "", a.title || ""));
    case "artist-asc":
      return list.sort((a, b) => {
        const c = JA_COLLATOR.compare(a.albumArtist || "", b.albumArtist || "");
        if (c !== 0) return c;
        return JA_COLLATOR.compare(a.title || "", b.title || "");
      });
    case "year-desc":
      return list.sort((a, b) => {
        const yA = parseInt(a.year, 10) || 0;
        const yB = parseInt(b.year, 10) || 0;
        if (yB !== yA) return yB - yA;
        return JA_COLLATOR.compare(a.title || "", b.title || "");
      });
    case "year-asc":
      return list.sort((a, b) => {
        const yA = parseInt(a.year, 10) || 99999;
        const yB = parseInt(b.year, 10) || 99999;
        if (yA !== yB) return yA - yB;
        return JA_COLLATOR.compare(a.title || "", b.title || "");
      });
    case "recent":
    case "added-desc":
      return list.sort((a, b) => {
        const maxA = Math.max(0, ...a.tracks.map((t) => t.addedAt || 0));
        const maxB = Math.max(0, ...b.tracks.map((t) => t.addedAt || 0));
        if (maxB !== maxA) return maxB - maxA;
        return JA_COLLATOR.compare(a.title || "", b.title || "");
      });
    case "title-asc":
    default:
      return list.sort((a, b) => JA_COLLATOR.compare(a.title || "", b.title || ""));
  }
}
