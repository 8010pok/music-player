/**
 * アーティスト集計・正規化・ソート用ユーティリティ
 *
 * - 既存の tracks 配列からインメモリでアーティスト情報（アルバム一覧・曲一覧）を動的に抽出・集計
 * - 副作用のない純粋関数として実装（単体テスト容易性を確保）
 */

import { getAlbumArtist, groupTracksIntoAlbums, sortAlbums } from "./album-util.js";

/**
 * アーティスト識別比較用テキスト正規化
 * - アルバム正規化とは独立したアーティスト専用の安全な正規化
 * - アポストロフィ系表記揺れ（B'z / B’z / Bʼz 等）や全角空白・不可視文字を統一
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeArtistText(value) {
  if (value == null) return "";
  let s = String(value);

  // 1. Unicode NFC 正規化 (結合文字を統一)
  try {
    s = s.normalize("NFC");
  } catch (_) {}

  // 2. ゼロ幅文字・BOM・不可視制御文字を除去
  s = s.replace(/[\u200B-\u200D\uFEFF\u0000-\u001F\u007F-\u009F]/g, "");

  // 3. 全角スペースを半角スペースへ変換
  s = s.replace(/\u3000/g, " ");

  // 4. 連続空白を単一の半角スペースへ統一
  s = s.replace(/\s+/g, " ");

  // 5. アポストロフィ系・スマートクォートを通常クォートへ統一
  s = s.replace(/[\u2018\u2019\u02BC\uFF07\u2032]/g, "'").replace(/[\u201C\u201D\uFF02]/g, '"');

  // 6. 前後の空白を除去し、英字の大文字小文字を統一
  return s.trim().toLowerCase();
}

/**
 * アーティスト識別用の一意キーを生成（URLエンコードから独立した raw キー）
 * @param {string} artistName
 * @returns {string}
 */
export function getArtistKey(artistName) {
  const norm = normalizeArtistText(artistName || "不明なアーティスト");
  return `art:${norm}`;
}

const JA_COLLATOR = typeof Intl !== "undefined" && typeof Intl.Collator === "function"
  ? new Intl.Collator("ja")
  : { compare: (a, b) => String(a).localeCompare(String(b), "ja") };

let _cachedArtistsVer = -1;
let _cachedArtistsLen = -1;
let _cachedArtistsResult = null;

/**
 * ライブラリキャッシュバージョンに連動したメモ化版 groupTracksIntoArtists
 * @param {Array<object>} tracks
 * @param {number} version
 * @returns {Array<object>}
 */
export function getCachedArtists(tracks, version) {
  if (
    typeof version === "number" &&
    version >= 0 &&
    _cachedArtistsResult &&
    _cachedArtistsVer === version &&
    Array.isArray(tracks) &&
    _cachedArtistsLen === tracks.length
  ) {
    return _cachedArtistsResult;
  }
  const result = groupTracksIntoArtists(tracks);
  if (typeof version === "number" && version >= 0 && Array.isArray(tracks)) {
    _cachedArtistsVer = version;
    _cachedArtistsLen = tracks.length;
    _cachedArtistsResult = result;
  }
  return result;
}

/**
 * 全トラック配列をアーティスト単位にグループ化する
 * - 元の tracks 配列を破壊しない
 * - 各アーティストに所属するアルバム一覧（groupTracksIntoAlbums）と曲一覧を集計
 * - artworkTrack には artworkBlob または artworkUrl を持つ最初の曲を採用
 * @param {Array<object>} tracks
 * @returns {Array<{key: string, name: string, albums: Array<object>, albumCount: number, tracks: Array<object>, trackCount: number, artworkTrack: object|null}>}
 */
export function groupTracksIntoArtists(tracks) {
  if (!Array.isArray(tracks)) return [];
  const map = new Map();

  for (const t of tracks) {
    if (!t) continue;
    const name = getAlbumArtist(t);
    const key = getArtistKey(name);
    let artist = map.get(key);
    if (!artist) {
      artist = {
        key,
        name,
        tracks: [],
        albums: [],
        albumCount: 0,
        trackCount: 0,
        artworkTrack: null,
      };
      map.set(key, artist);
    }
    artist.tracks.push(t);
  }

  const result = [];
  for (const artist of map.values()) {
    // アルバム一覧を抽出 (リリース年・新しい順にデフォルト整列)
    artist.albums = sortAlbums(groupTracksIntoAlbums(artist.tracks), "year-desc");
    artist.albumCount = artist.albums.length;
    artist.trackCount = artist.tracks.length;

    // アートワークを持つ先頭トラック（アルバムのアートワーク優先、なければ曲から）
    const albumWithArt = artist.albums.find((a) => a.artworkTrack);
    artist.artworkTrack = albumWithArt ? albumWithArt.artworkTrack : (artist.tracks.find((t) => t && (t.artworkBlob || t.artworkDataUrl || t.artworkUrl)) || null);

    result.push(artist);
  }

  return result;
}

/**
 * アーティスト一覧の並び替え
 * - 元の artists 配列を破壊しない
 * @param {Array<object>} artists
 * @param {string} sortKey "name-asc" | "name-desc" | "tracks-desc" | "albums-desc"
 * @returns {Array<object>}
 */
export function sortArtists(artists, sortKey = "name-asc") {
  if (!Array.isArray(artists)) return [];
  const list = artists.slice();

  switch (sortKey) {
    case "name-desc":
      return list.sort((a, b) => JA_COLLATOR.compare(b.name || "", a.name || ""));
    case "tracks-desc":
      return list.sort((a, b) => {
        const diff = (b.trackCount || 0) - (a.trackCount || 0);
        if (diff !== 0) return diff;
        return JA_COLLATOR.compare(a.name || "", b.name || "");
      });
    case "albums-desc":
      return list.sort((a, b) => {
        const diff = (b.albumCount || 0) - (a.albumCount || 0);
        if (diff !== 0) return diff;
        return JA_COLLATOR.compare(a.name || "", b.name || "");
      });
    case "name-asc":
    default:
      return list.sort((a, b) => JA_COLLATOR.compare(a.name || "", b.name || ""));
  }
}

/**
 * 日本の五十音・アルファベット標準インデックス文字リスト
 */
export const JAPANESE_INDEX_CHARS = [
  "あ", "か", "さ", "た", "な", "は", "ま", "や", "ら", "わ",
  "A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "M",
  "N", "O", "P", "Q", "R", "S", "T", "U", "V", "W", "X", "Y", "Z",
  "#"
];

/**
 * アーティスト名（またはテキスト）から五十音またはアルファベットのインデックス文字を判定
 * - カタカナはひらがなに正規化
 * - 英字は A-Z の大文字
 * - 数字・記号・漢字等は "#"
 *
 * @param {string} text
 * @returns {string}
 */
export function getIndexChar(text) {
  if (!text || typeof text !== "string") return "#";
  const trimmed = text.trim();
  if (!trimmed) return "#";

  // 先頭の記号・括弧・引用符をスキップ
  const stripped = trimmed.replace(/^["'「『（(【\[\s]+/, "");
  const first = stripped[0] || trimmed[0];
  if (!first) return "#";

  // 英字 (A-Z)
  if (/[a-zA-Z]/.test(first)) {
    return first.toUpperCase();
  }

  // カタカナをひらがなに変換
  let hira = first;
  const code = first.charCodeAt(0);
  if (code >= 0x30a1 && code <= 0x30f6) {
    hira = String.fromCharCode(code - 0x60);
  }

  // ひらがな五十音判定
  if (/^[あいうえおぁぃぅぇぉゔヴ]$/.test(hira)) return "あ";
  if (/^[かきくけこがぎぐげごヵヶ]$/.test(hira)) return "か";
  if (/^[さしすせそざじずぜぞ]$/.test(hira)) return "さ";
  if (/^[たちつてとだぢづでどっ]$/.test(hira)) return "た";
  if (/^[なにぬねの]$/.test(hira)) return "な";
  if (/^[はひふへほばびぶべぼぱぴぷぺぽ]$/.test(hira)) return "は";
  if (/^[まみむめも]$/.test(hira)) return "ま";
  if (/^[やゆよゃゅょ]$/.test(hira)) return "や";
  if (/^[らりるれろ]$/.test(hira)) return "ら";
  if (/^[わをんゎゐゑ]$/.test(hira)) return "わ";

  return "#";
}

