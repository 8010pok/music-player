/**
 * 端末間ライブラリ同期・バックアップサービス
 *
 * - iPad ↔ iPhone などの端末間でライブラリ（曲情報、メモ、Google Drive音源リンク、プレイリスト、お気に入り等）を同期
 * - Google Drive クラウド自動同期: ワンタップで Google Drive 経由で iPad ↔ iPhone 間を同期
 * - 自動同期スケジューラ: 編集後debounce、起動時、オンライン復帰時、バックグラウンド移行時に安全に自動同期
 * - 排他制御（Mutex）: 同時実行の防止と処理の安全な直列化
 * - Tombstone方式の削除同期: 端末Aでの削除が端末Bに確実に反映され、古い端末からの再復活を防止
 * - 競合検知とスマートマージ: keyShift, gainDb, enabled, memo, 愛聴度, 再生回数, アートワークを完全保護
 * - iOS Web Share API (AirDrop / iCloud Drive / ファイル共有) によるオフライン同期にも対応
 */

import {
  getAllTracks,
  putTrack,
  bulkPutTracks,
  getAllPlaylists,
  savePlaylist,
  updateTrack,
  deleteTrack,
  deletePlaylist,
  setSyncScope,
  setSyncRunning,
  onLibraryMutated,
} from "./library-db.js";
import { getPublic, setPublic } from "./settings.js";
import {
  isDriveConnected,
  saveOrUpdateDriveSyncFile,
  findDriveFileByName,
  fetchDriveTextFile,
  getOrCreateDriveFolder,
  isDriveImportBusy,
  writeImportDiag,
  readImportDiag,
  clearImportDiag,
} from "../gdrive/drive-service.js";
import { findDuplicateInList } from "./dedup-service.js";
import {
  getDeviceId,
  getTombstones,
  recordTombstone,
  mergeTombstones,
  isTombstoned,
} from "./tombstone.js";

import { appState } from "../state.js";

// 再生開始時の playCount / lastPlayedAt / duration / cached などシステム自動更新のみの
// 変更で毎曲6秒後に全曲JSONクラウド同期が発火して音切れ・UI重化を起こすのを防ぐ
const PLAYBACK_TELEMETRY_ONLY_KEYS = new Set([
  "playCount",
  "lastPlayedAt",
  "duration",
  "cached",
  "audioProps",
  "fileSize",
  "_metaParsed",
]);

export function isPlaybackTelemetryOnlyMutation(mutationType, details) {
  if (mutationType !== "track:update") return false;
  const patch = details && details.patch;
  if (!patch || typeof patch !== "object") return false;
  const keys = Object.keys(patch);
  if (keys.length === 0) return false;
  return keys.every((k) => PLAYBACK_TELEMETRY_ONLY_KEYS.has(k));
}

// 永続化層の共通変更通知を購読し、全変更経路で確実に dirty 状態を更新
onLibraryMutated((mutationType, details) => {
  const deferUpload = isPlaybackTelemetryOnlyMutation(mutationType, details);
  recordLibraryModified({ deferUpload });
});

const SYNC_FILE_NAME = "music-player-library-sync.json";
export const SYNC_SCHEMA_VERSION = 4; // スキーマ v4: アートワーク重複排除辞書方式

/**
 * 有効なアートワーク data URL かどうかを厳密に検証
 * - 文字列であること
 * - "data:image/" で始まること (画像MIMEタイプのみ許可、javascript: や text/html 等を排除)
 * - 最大サイズ上限 (15MB) を超える極端な巨大画像によるメモリ枯渇の防止
 *
 * @param {any} val
 * @returns {boolean}
 */
const RASTER_ARTWORK_DATAURL_RE = /^data:image\/(jpeg|jpg|png|webp|gif|avif|bmp);base64,/i;

export function isValidArtworkDataUrl(val) {
  if (typeof val !== "string") return false;
  if (!RASTER_ARTWORK_DATAURL_RE.test(val)) return false;
  const MAX_ARTWORK_DATAURL_LENGTH = 15 * 1024 * 1024;
  if (val.length > MAX_ARTWORK_DATAURL_LENGTH) return false;
  return true;
}

export function sanitizeCustomInvidiousUrl(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "https:") return "";
    if (u.username || u.password) return "";
    return u.origin;
  } catch {
    return "";
  }
}

const ALLOWED_SYNC_TRACK_FIELDS = [
  "id", "title", "artist", "album", "albumArtist", "trackNo", "discNo", "year", "genre",
  "duration", "format", "extension", "bitrate", "sampleRate", "channels", "fileSize", "size",
  "originalName", "fileName", "hash", "driveFileId", "source", "memo", "loved", "playCount",
  "lastPlayedAt", "addedAt", "updatedAt", "artworkUpdatedAt", "_noEmbeddedArt", "userEdited", "userEditedAt",
  "keyShift", "gainDb", "order", "manualOrder", "enabled", "lyrics", "syncedLyrics", "lrc",
  "normalized", "normalizedRmsDb", "normalizedPeakDb", "normalizedGainDb", "normalizedType",
  "normalizedAt", "originalRmsDb", "targetRmsDb", "originalPeakDb", "hasArtwork",
  "rating", "comments", "youtubeId", "mimeType", "mime",
];

function sanitizeIncomingTrack(raw) {
  const clean = {};
  for (const k of ALLOWED_SYNC_TRACK_FIELDS) {
    if (Object.hasOwn(raw, k) && raw[k] !== undefined) {
      clean[k] = raw[k];
    }
  }
  return clean;
}

/**
 * 高速・高衝突耐性フォールバックハッシュ (Web Crypto API が使えない環境用)
 * 全文字を走査し、64ビット (FNV-1a + Murmur3変種) + 長さでハッシュ化
 *
 * @param {string} str
 * @returns {string}
 */
function fallbackArtworkHash(str) {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  const len = str.length;
  for (let i = 0; i < len; i++) {
    const code = str.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code;
    h2 = Math.imul(h2, 0x5bd1e995);
    h2 ^= (h2 >>> 15);
  }
  const hex1 = (h1 >>> 0).toString(16).padStart(8, "0");
  const hex2 = (h2 >>> 0).toString(16).padStart(8, "0");
  return `art-fb-${hex1}${hex2}-${len}`;
}

/**
 * 画像データURLから一意なハッシュ文字列を生成 (スキーマv4での重複排除用)
 * Web Crypto API SHA-256 を使用し、256ビット (64文字16進) で衝突耐性を最大化。
 * Node.js (v18+) および全モダンブラウザ (Chrome / Safari / Firefox) の両方でネイティブ動作。
 *
 * @param {string} dataUrl
 * @returns {Promise<string|null>}
 */
export async function computeArtworkHash(dataUrl) {
  if (!dataUrl || typeof dataUrl !== "string") return null;
  try {
    if (typeof globalThis !== "undefined" && globalThis.crypto?.subtle?.digest) {
      const msgUint8 = new TextEncoder().encode(dataUrl);
      const hashBuffer = await globalThis.crypto.subtle.digest("SHA-256", msgUint8);
      const hashArray = Array.from(new Uint8Array(hashBuffer));
      const hex = hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
      return `art-sha256-${hex}`;
    }
  } catch (_) {}
  return fallbackArtworkHash(dataUrl);
}

/**
 * 同期フォールバックハッシュ関数 (同期処理が必要な箇所用)
 * @param {string} dataUrl
 * @returns {string|null}
 */
export function computeArtworkHashSync(dataUrl) {
  if (!dataUrl || typeof dataUrl !== "string") return null;
  return fallbackArtworkHash(dataUrl);
}

/**
 * ライブラリ全体のデータを JSON オブジェクトとしてエクスポート
 * (スキーマ v4: 各曲の artworkDataUrl をルートの artworks 辞書へ集約し、サイズ肥大化を完全防止)
 * @returns {Promise<object>}
 */
export async function exportLibraryData() {
  const tracks = await getAllTracks();
  const playlists = await getAllPlaylists();
  const pub = getPublic() || {};
  const tombstones = getTombstones();
  const deviceId = getDeviceId();

  const artworks = {};
  const hashCache = new Map();

  // artworkBlob (Blob) や 一時的な blob URL は JSON 破損防止のため除外し、Base64 は artworks 辞書へ集約
  const cleanTracks = [];
  for (const t of tracks) {
    const copy = { ...t };
    delete copy.artworkBlob;
    if (typeof copy.artworkDataUrl === "string") {
      if (copy.artworkDataUrl.startsWith("blob:")) {
        delete copy.artworkDataUrl;
      } else if (isValidArtworkDataUrl(copy.artworkDataUrl)) {
        let artId = hashCache.get(copy.artworkDataUrl);
        if (!artId) {
          artId = await computeArtworkHash(copy.artworkDataUrl);
          if (artId) hashCache.set(copy.artworkDataUrl, artId);
        }
        if (artId) {
          artworks[artId] = copy.artworkDataUrl;
          copy.artworkId = artId;
          delete copy.artworkDataUrl; // Track からは Base64 を除外して artworkId のみ保持
        }
      } else {
        // 不正な data URL (スクリプトや不正MIMEなど) は安全のため除外
        delete copy.artworkDataUrl;
      }
    }
    cleanTracks.push(copy);
  }

  return {
    app: "music-player",
    version: SYNC_SCHEMA_VERSION,
    schemaVersion: SYNC_SCHEMA_VERSION,
    deviceId,
    exportedAt: new Date().toISOString(),
    tracksCount: cleanTracks.length,
    playlistsCount: playlists.length,
    tombstonesCount: tombstones.length,
    artworksCount: Object.keys(artworks).length,
    artworks, // スキーマ v4 アートワーク辞書
    tracks: cleanTracks,
    playlists,
    tombstones,
    settings: {
      gdriveClientId: pub.gdriveClientId || "",
      gdriveAutoCache: pub.gdriveAutoCache !== false,
      theme: pub.theme || "system",
      customInvidiousUrl: pub.customInvidiousUrl || "",
    },
  };
}

/**
 * ライブラリデータを AirDrop / 共有シート または ファイルダウンロードで書き出し
 * @param {object} [data]
 * @returns {Promise<{ shared: boolean, downloaded: boolean, canceled: boolean }>}
 */
export async function shareOrDownloadLibrary(data) {
  const exportObj = data || (await exportLibraryData());
  const jsonStr = JSON.stringify(exportObj, null, 2);
  const blob = new Blob([jsonStr], { type: "application/json" });
  const filename = `music-player-library-${new Date().toISOString().slice(0, 10)}.json`;
  const file = new File([blob], filename, { type: "application/json" });

  // iOS Safari / iPadOS Safari では navigator.share で AirDrop を直接選択可能
  if (typeof navigator !== "undefined" && navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({
        files: [file],
        title: "MUSIC-PLAYER ライブラリ同期",
        text: "iPad / iPhone 間同期用ライブラリデータ",
      });
      return { shared: true, downloaded: false, canceled: false };
    } catch (e) {
      if (e && e.name === "AbortError") {
        return { shared: false, downloaded: false, canceled: true };
      }
      // シェア失敗時はダウンロードへフォールバック
    }
  }

  // フォールバック: 通常のダウンロードリンク
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  return { shared: false, downloaded: true, canceled: false };
}

/**
 * JSON 文字列またはオブジェクトからライブラリデータをインポート
 * (既存の音源Blobを保持しながら、変更された曲名・メモ・お気に入り等のメタデータをスマートマージ)
 *
 * @param {string|object} input
 * @param {object} [opts]
 * @param {boolean} [opts.deleteMissing=false] - 送信元に無い曲をローカルから削除するか
 * @returns {Promise<{ tracksCount: number, updatedCount: number, addedCount: number, playlistsCount: number, deletedCount: number, conflictsCount: number }>}
 */
export async function importLibraryData(input, { deleteMissing = false } = {}) {
  let data = input;
  if (typeof input === "string") {
    try {
      data = JSON.parse(input);
    } catch {
      throw new Error("無効な JSON フォーマットです。ファイルが破損していないか確認してください。");
    }
  }

  if (!data || typeof data !== "object") {
    throw new Error("ライブラリデータが不正です。");
  }

  if (!Array.isArray(data.tracks)) {
    throw new Error("曲データ (tracks) が含まれていません。");
  }

  // 同期インポート中のローカルDB書き込みでは dirty 通知を抑止し、再帰同期・無限ループを防止
  setSyncScope(true);
  try {
    return await doImportLibraryData(data, { deleteMissing });
  } finally {
    setSyncScope(false);
  }
}

async function doImportLibraryData(data, { deleteMissing = false } = {}) {
  // 1. Tombstone（削除履歴）のマージと後方互換対応
  if (Array.isArray(data.tombstones)) {
    mergeTombstones(data.tombstones);
  }

  // スキーマ v4: アートワーク辞書 (artworks) の取得
  const artworksDict = (data.artworks && typeof data.artworks === "object") ? data.artworks : {};

  const existingTracks = await getAllTracks();
  const existingMap = new Map(existingTracks.map((t) => [t.id, t]));

  const getSyncDriveId = (t) => {
    if (!t || typeof t !== "object") return "";
    if (typeof t.driveFileId === "string" && t.driveFileId.trim()) return t.driveFileId.trim();
    if (typeof t.id === "string" && t.id.startsWith("gd-")) return t.id.slice(3).trim();
    return "";
  };

  let updatedCount = 0;
  let addedCount = 0;
  let deletedCount = 0;
  let conflictsCount = 0;
  const incomingIds = new Set();
  const tracksToPut = [];

  // 2. リモートのTombstoneに基づいてローカルの削除を実行
  const allTombstones = getTombstones();
  for (const tomb of allTombstones) {
    if (tomb.type === "track") {
      const localTrack = existingMap.get(tomb.id);
      if (localTrack) {
        const localTime = localTrack.updatedAt || localTrack.addedAt || 0;
        if (tomb.deletedAt >= localTime) {
          await deleteTrack(tomb.id, { recordTombstone: false }).catch(() => {});
          existingMap.delete(tomb.id);
          deletedCount++;
        }
      }
    }
  }

  // Tombstone 削除反映後の有効なローカル曲のみを照合対象にする
  const activeExistingTracks = Array.from(existingMap.values());
  const existingByDriveIdMap = new Map();
  for (const t of activeExistingTracks) {
    const did = getSyncDriveId(t);
    if (!did) continue;
    const isOtherGdTrack = typeof t.id === "string" && t.id.startsWith("gd-") && t.id !== `gd-${did}`;
    if (!isOtherGdTrack && !existingByDriveIdMap.has(did)) {
      existingByDriveIdMap.set(did, t);
    }
  }

  // 受信一覧に完全一致 ID が含まれている既存曲を事前予約（他曲のあいまい照合による横取りを防止）
  const exactIncomingIds = new Set();
  for (const inc of data.tracks) {
    if (!inc || !inc.id) continue;
    const incTime = inc.updatedAt || inc.addedAt || 0;
    if (isTombstoned(inc.id, incTime, "track")) continue;
    if (existingMap.has(inc.id)) {
      exactIncomingIds.add(inc.id);
    }
  }
  // 1回の同期で複数の異なる受信曲が同一既存曲へ合流・上書きされるのを防ぐ
  const matchedExistingIds = new Set();

  // 3. トラックのマージ
  for (const incoming of data.tracks) {
    if (!incoming || !incoming.id) continue;
    incomingIds.add(incoming.id);

    // ★ Tombstone判定: 過去にローカルまたは他端末で削除された曲なら、古い同期JSONからの復活を防止 (複合キー track 照合)
    const incomingTime = incoming.updatedAt || incoming.addedAt || 0;
    if (isTombstoned(incoming.id, incomingTime, "track")) {
      continue;
    }

    // アートワークの復元 (スキーマ v4: artworkId 参照、v1/v2/v3: artworkDataUrl 直接)
    let incomingArt = null;
    if (typeof incoming.artworkDataUrl === "string" && isValidArtworkDataUrl(incoming.artworkDataUrl)) {
      incomingArt = incoming.artworkDataUrl;
    } else if (typeof incoming.artworkId === "string" && artworksDict && typeof artworksDict === "object" && Object.hasOwn(artworksDict, incoming.artworkId)) {
      const candidate = artworksDict[incoming.artworkId];
      if (typeof candidate === "string" && isValidArtworkDataUrl(candidate)) {
        incomingArt = candidate;
      }
    }

    let existing = existingMap.get(incoming.id);
    const incomingDriveId = getSyncDriveId(incoming);
    if (!existing && incomingDriveId) {
      const byDrive = existingByDriveIdMap.get(incomingDriveId);
      if (byDrive && !matchedExistingIds.has(byDrive.id) && !exactIncomingIds.has(byDrive.id)) {
        existing = byDrive;
      }
    }
    // ★ Google Drive 曲は全端末共通の一意ID (gd-<fileId>) を持つため、
    //   曲名ベースでのあいまい照合（別曲・別アルバムへの誤吸収）は一切行わない。
    //   ローカル曲同士 (driveFileId なし) のみ、同一アルバム等の厳格条件で未マッチ既存曲と照合する。
    if (!existing && !incomingDriveId) {
      const availableExisting = activeExistingTracks.filter(
        (t) => t && !matchedExistingIds.has(t.id) && !exactIncomingIds.has(t.id) && !getSyncDriveId(t)
      );
      const dup = findDuplicateInList(incoming, availableExisting);
      if (dup) {
        existing = dup;
      }
    }
    if (existing) {
      matchedExistingIds.add(existing.id);
      incomingIds.add(existing.id);
    }

    if (existing) {
      // 競合検知: 双方で memo または title が異なり、双方が編集されている場合
      if (
        existing.memo &&
        incoming.memo &&
        existing.memo !== incoming.memo &&
        existing.userEdited &&
        incoming.userEdited
      ) {
        conflictsCount++;
      }

      const isIncomingNewer = (incoming.updatedAt || incoming.addedAt || 0) >= (existing.updatedAt || existing.addedAt || 0);
      // ★ ローカルが手動編集済み (userEdited: true) で受信側が未編集の場合は、
      //   タイムスタンプに関わらずローカルの手動編集値を優先保護する
      const protectLocalEditedMeta = Boolean(existing.userEdited && !incoming.userEdited);
      const useIncomingMeta = !protectLocalEditedMeta && isIncomingNewer;

      // memo のスマートマージ: 片方に値がある場合は値がある方を優先。双方に値があり異なる場合は更新時刻が新しい方を優先
      let mergedMemo = existing.memo || "";
      if (incoming.memo && !existing.memo) {
        mergedMemo = incoming.memo;
      } else if (existing.memo && !incoming.memo) {
        mergedMemo = existing.memo;
      } else if (incoming.memo !== undefined) {
        mergedMemo = useIncomingMeta ? incoming.memo : (existing.memo || "");
      }

      // loved のスマートマージ: 手動編集保護が効かない場合、更新時刻が新しい方を優先（別端末での解除も反映）
      const mergedLoved = useIncomingMeta
        ? (incoming.loved !== undefined ? !!incoming.loved : !!existing.loved)
        : (existing.loved !== undefined ? !!existing.loved : !!incoming.loved);

      const pickStr = (incVal, extVal) => (useIncomingMeta ? (incVal || extVal) : (extVal || incVal));
      const pickDef = (incVal, extVal) => (useIncomingMeta ? (incVal !== undefined ? incVal : extVal) : (extVal !== undefined ? extVal : incVal));

      // 既存曲がある場合: メタデータを安全にマージ（新しい更新時刻を優先し、ローカル新規編集の先祖返りを防止）
      // 既存の音源 Blob や artworkBlob は絶対に破壊しない！
      const merged = {
        ...existing,
        title: pickStr(incoming.title, existing.title),
        artist: pickStr(incoming.artist, existing.artist),
        album: pickStr(incoming.album, existing.album),
        albumArtist: pickDef(incoming.albumArtist, existing.albumArtist),
        memo: mergedMemo,
        trackNo: pickStr(incoming.trackNo, existing.trackNo),
        discNo: pickStr(incoming.discNo, existing.discNo),
        year: pickStr(incoming.year, existing.year),
        genre: pickStr(incoming.genre, existing.genre),
        userEdited: Boolean(existing.userEdited || incoming.userEdited),
        loved: mergedLoved,
        order: useIncomingMeta
          ? (typeof incoming.order === "number" ? incoming.order : existing.order)
          : (typeof existing.order === "number" ? existing.order : incoming.order),
        enabled: pickDef(incoming.enabled, existing.enabled !== undefined ? existing.enabled : true),
        playCount: Math.max(existing.playCount || 0, incoming.playCount || 0),
        lastPlayedAt: Math.max(existing.lastPlayedAt || 0, incoming.lastPlayedAt || 0),
        updatedAt: Math.max(existing.updatedAt || existing.addedAt || 0, incoming.updatedAt || incoming.addedAt || 0),
      };

      // キーチェンジ & ノーマライズ情報の完全同期
      if (incoming.keyShift !== undefined) {
        if (incoming.keyShift !== 0 && (!existing.keyShift || existing.keyShift === 0)) {
          merged.keyShift = incoming.keyShift;
        } else if (useIncomingMeta) {
          merged.keyShift = incoming.keyShift;
        }
      }
      if (incoming.gainDb !== undefined) {
        if (incoming.gainDb !== 0 && (!existing.gainDb || existing.gainDb === 0)) {
          merged.gainDb = incoming.gainDb;
        } else if (useIncomingMeta) {
          merged.gainDb = incoming.gainDb;
        }
      }
      if (incoming.hasArtwork !== undefined && (useIncomingMeta || existing.hasArtwork === undefined)) {
        merged.hasArtwork = incoming.hasArtwork;
      }

      // 歌詞も同期
      if (incoming.lyrics && (!existing.lyrics || useIncomingMeta)) {
        merged.lyrics = incoming.lyrics;
      }

      // 音量ノーマライズ詳細情報の同期（新しい更新または未設定側のみ反映）
      if (incoming.normalized !== undefined && (useIncomingMeta || existing.normalized === undefined)) merged.normalized = incoming.normalized;
      if (incoming.normalizedGainDb !== undefined && (useIncomingMeta || existing.normalizedGainDb === undefined)) merged.normalizedGainDb = incoming.normalizedGainDb;
      if (incoming.originalRmsDb !== undefined && (useIncomingMeta || existing.originalRmsDb === undefined)) merged.originalRmsDb = incoming.originalRmsDb;
      if (incoming.targetRmsDb !== undefined && (useIncomingMeta || existing.targetRmsDb === undefined)) merged.targetRmsDb = incoming.targetRmsDb;
      if (incoming.originalPeakDb !== undefined && (useIncomingMeta || existing.originalPeakDb === undefined)) merged.originalPeakDb = incoming.originalPeakDb;

      // 評価・コメント・更新時刻
      if (incoming.rating !== undefined) {
        if (incoming.rating > 0 && (!existing.rating || existing.rating === 0)) {
          merged.rating = incoming.rating;
        } else if (useIncomingMeta) {
          merged.rating = incoming.rating;
        }
      }
      if (incoming.comments !== undefined) {
        merged.comments = useIncomingMeta ? incoming.comments : (existing.comments || incoming.comments);
      }
      if (incoming.userEditedAt) {
        merged.userEditedAt = Math.max(existing.userEditedAt || 0, incoming.userEditedAt || 0);
      }

      // artworkBlob は既存のものがあれば維持し、artworkDataUrl はタイムスタンプと明示削除を考慮してマージ
      const incomingArtTime = incoming.artworkUpdatedAt || 0;
      const existingArtTime = existing.artworkUpdatedAt || 0;
      let isIncomingArtNewer = false;
      if (incomingArtTime > 0 || existingArtTime > 0) {
        if (incomingArtTime > existingArtTime) {
          isIncomingArtNewer = true;
        } else if (incomingArtTime === existingArtTime) {
          isIncomingArtNewer = isIncomingNewer;
        } else {
          isIncomingArtNewer = false;
        }
      } else {
        isIncomingArtNewer = isIncomingNewer;
      }

      if (existing.artworkBlob instanceof Blob && !(incoming._noEmbeddedArt && isIncomingArtNewer)) {
        merged.artworkBlob = existing.artworkBlob;
      } else if (incoming._noEmbeddedArt && isIncomingArtNewer) {
        merged.artworkBlob = null;
      }

      if (incoming._noEmbeddedArt && !incomingArt && isIncomingArtNewer) {
        // 送信元で明示的に画像が削除されており、かつ画像更新時刻が最新の場合のみ削除を反映
        merged.artworkDataUrl = null;
        merged._noEmbeddedArt = true;
        merged.artworkUpdatedAt = Math.max(existingArtTime, incomingArtTime, incoming.updatedAt || 0);
      } else if (incomingArt && isValidArtworkDataUrl(incomingArt)) {
        if (!existing.artworkDataUrl || !isValidArtworkDataUrl(existing.artworkDataUrl)) {
          // ローカルに有効な画像が無い場合: ローカル側がより新しい明示削除でない限り受信画像を採用
          if (existing._noEmbeddedArt && existingArtTime > 0 && !isIncomingArtNewer) {
            merged.artworkDataUrl = null;
            merged._noEmbeddedArt = true;
            merged.artworkUpdatedAt = existingArtTime;
          } else {
            merged.artworkDataUrl = incomingArt;
            merged._noEmbeddedArt = false;
            if (incomingArtTime) {
              merged.artworkUpdatedAt = Math.max(existingArtTime, incomingArtTime);
            }
          }
        } else if (isIncomingArtNewer) {
          merged.artworkDataUrl = incomingArt;
          merged._noEmbeddedArt = false;
          if (incomingArtTime) {
            merged.artworkUpdatedAt = Math.max(existingArtTime, incomingArtTime);
          }
        } else {
          merged.artworkDataUrl = existing.artworkDataUrl;
          merged._noEmbeddedArt = false;
          if (existingArtTime) merged.artworkUpdatedAt = existingArtTime;
        }
      } else if (existing.artworkDataUrl && isValidArtworkDataUrl(existing.artworkDataUrl)) {
        // 受信データに画像が無い（画像なしまたは欠損）が明示削除ではない場合は、ローカルの有効な画像を保持優先
        merged.artworkDataUrl = existing.artworkDataUrl;
        merged._noEmbeddedArt = false;
        if (existingArtTime) merged.artworkUpdatedAt = existingArtTime;
      }
      delete merged.artworkId;

      // Google Drive 関連プロパティ（別ファイルの driveFileId で既存トラックを破壊上書きしない）
      const existingDriveId = getSyncDriveId(existing);
      if (incoming.driveFileId && (!existingDriveId || existingDriveId === incoming.driveFileId)) {
        merged.driveFileId = incoming.driveFileId;
      }
      if (incoming.source && (!existing.source || existing.id === incoming.id)) {
        merged.source = incoming.source;
      }

      existingMap.set(merged.id, merged);
      tracksToPut.push({ track: merged });
      updatedCount++;
    } else {
      // 新規曲: 許可リストに基づくフィールドのみ取り込み、任意プロパティ注入を防ぐ
      const newTrack = sanitizeIncomingTrack(incoming);
      if (incomingArt && isValidArtworkDataUrl(incomingArt)) {
        newTrack.artworkDataUrl = incomingArt;
      } else {
        delete newTrack.artworkDataUrl;
      }
      if (!newTrack.updatedAt) {
        newTrack.updatedAt = newTrack.addedAt || 0;
      }
      existingMap.set(newTrack.id, newTrack);
      matchedExistingIds.add(newTrack.id);
      const newDriveId = getSyncDriveId(newTrack);
      if (newDriveId && !existingByDriveIdMap.has(newDriveId)) {
        existingByDriveIdMap.set(newDriveId, newTrack);
      }
      tracksToPut.push({ track: newTrack });
      addedCount++;
    }
  }

  // 単一トランザクションで一括投入
  if (tracksToPut.length > 0) {
    await bulkPutTracks(tracksToPut);
  }

  // 4. deleteMissing オプションによる明示的削除（指定された場合のみ）
  if (deleteMissing) {
    for (const existing of existingTracks) {
      if (!incomingIds.has(existing.id)) {
        await deleteTrack(existing.id, { recordTombstone: false }).catch(() => {});
        deletedCount++;
      }
    }
  }

  // 5. プレイリストの同期
  let playlistsCount = 0;
  if (Array.isArray(data.playlists)) {
    const existingPlaylists = await getAllPlaylists();
    const existingPlMap = new Map(existingPlaylists.map((p) => [p.id, p]));

    // Tombstone によるプレイリスト削除 (複合キー playlist 照合)
    for (const tomb of allTombstones) {
      if (tomb.type === "playlist") {
        if (existingPlMap.has(tomb.id)) {
          await deletePlaylist(tomb.id, { recordTombstone: false }).catch(() => {});
          existingPlMap.delete(tomb.id);
        }
      }
    }

    for (const pl of data.playlists) {
      if (!pl || !pl.id || !pl.name) continue;
      if (isTombstoned(pl.id, pl.updatedAt || pl.createdAt || 0, "playlist")) continue;

      const curPl = existingPlMap.get(pl.id);
      if (!curPl || (pl.updatedAt || 0) > (curPl.updatedAt || 0)) {
        const cleanPl = {
          id: String(pl.id),
          name: String(pl.name),
          trackIds: Array.isArray(pl.trackIds) ? pl.trackIds.filter((tid) => typeof tid === "string") : [],
          createdAt: typeof pl.createdAt === "number" ? pl.createdAt : Date.now(),
          updatedAt: typeof pl.updatedAt === "number" ? pl.updatedAt : (typeof pl.createdAt === "number" ? pl.createdAt : 0),
        };
        await savePlaylist(cleanPl);
        playlistsCount++;
      }
    }
  }

  // 6. 公開設定の引き継ぎ
  if (data.settings && typeof data.settings === "object") {
    const patch = {};
    if (data.settings.gdriveClientId) patch.gdriveClientId = data.settings.gdriveClientId;
    if (typeof data.settings.gdriveAutoCache === "boolean") patch.gdriveAutoCache = data.settings.gdriveAutoCache;
    if (data.settings.customInvidiousUrl) {
      const safeInv = sanitizeCustomInvidiousUrl(data.settings.customInvidiousUrl);
      if (safeInv) patch.customInvidiousUrl = safeInv;
    }
    setPublic(patch);
  }

  try {
    if (typeof window !== "undefined" && typeof window.dispatchEvent === "function" && typeof CustomEvent === "function") {
      window.dispatchEvent(
        new CustomEvent("music-player:library-synced", {
          detail: { updatedCount, addedCount, deletedCount, conflictsCount },
        })
      );
    }
  } catch (_) {}

  return {
    tracksCount: data.tracks.length,
    updatedCount,
    addedCount,
    playlistsCount,
    deletedCount,
    conflictsCount,
  };
}

/**
 * Google Drive 上の同期ファイルの情報を取得
 * @returns {Promise<{ exists: boolean, modifiedTime?: string, size?: number, id?: string }>}
 */
export async function getDriveSyncFileInfo() {
  const connected = await isDriveConnected();
  if (!connected) return { exists: false };

  try {
    let folderId = null;
    try {
      folderId = await getOrCreateDriveFolder("MUSIC-PLAYER");
    } catch (_) {}

    let file = null;
    if (folderId) {
      try {
        file = await findDriveFileByName(SYNC_FILE_NAME, folderId);
      } catch (_) {}
    }
    if (!file) {
      file = await findDriveFileByName(SYNC_FILE_NAME, null);
    }

    if (file) {
      return {
        exists: true,
        id: file.id,
        modifiedTime: file.modifiedTime,
        size: file.size,
      };
    }
  } catch (e) {
    console.warn("[sync-service] Drive同期ファイル情報取得失敗:", e);
    return { exists: false, error: e };
  }

  return { exists: false };
}

/**
 * Google Drive へライブラリの最新データを保存（クラウド書き出し）
 * @returns {Promise<{ id: string, modifiedTime: string, tracksCount: number, playlistsCount: number }>}
 */
export async function exportLibraryToDrive() {
  const connected = await isDriveConnected();
  if (!connected) {
    throw new Error("Google Drive に接続されていません。設定画面から接続してください。");
  }

  const exportObj = await exportLibraryData();
  const jsonStr = JSON.stringify(exportObj, null, 2);

  const res = await saveOrUpdateDriveSyncFile(SYNC_FILE_NAME, jsonStr, "MUSIC-PLAYER");

  return {
    id: res.id,
    modifiedTime: res.modifiedTime,
    tracksCount: exportObj.tracksCount,
    playlistsCount: exportObj.playlistsCount,
  };
}

/**
 * Google Drive から同期データを読み込み、ライブラリへ差分反映（クラウド読み込み）
 * @param {object} [opts]
 * @param {boolean} [opts.deleteMissing=false]
 * @returns {Promise<{ tracksCount: number, updatedCount: number, addedCount: number, playlistsCount: number, deletedCount: number, conflictsCount: number, modifiedTime?: string }>}
 */
export async function importLibraryFromDrive({ deleteMissing = false } = {}) {
  const connected = await isDriveConnected();
  if (!connected) {
    throw new Error("Google Drive に接続されていません。設定画面から接続してください。");
  }

  let folderId = null;
  try {
    folderId = await getOrCreateDriveFolder("MUSIC-PLAYER");
  } catch (_) {}

  let file = null;
  if (folderId) {
    try {
      file = await findDriveFileByName(SYNC_FILE_NAME, folderId);
    } catch (_) {}
  }
  if (!file) {
    file = await findDriveFileByName(SYNC_FILE_NAME, null);
  }

  if (!file || !file.id) {
    throw new Error("Google Drive 上に同期ファイルが見つかりません。先に iPad 等から「Google Drive へ書き出し」を実行してください。");
  }

  const jsonText = await fetchDriveTextFile(file.id);
  const result = await importLibraryData(jsonText, { deleteMissing });

  return {
    ...result,
    modifiedTime: file.modifiedTime,
  };
}

const STORAGE_KEY_LAST_SYNC = "music_player_last_sync_time";
const STORAGE_KEY_LAST_MODIFIED = "music_player_last_modified_time";
const STORAGE_KEY_DIRTY = "music_player_sync_dirty";
const STORAGE_KEY_GEN = "music_player_sync_gen";

// 同期中に発生した変更を検知するための世代番号カウンタ
let _currentGeneration = 0;

/**
 * ライブラリに変更があったことを記録（タイムスタンプ更新 ＆ 自動同期トリガー）
 */
export function recordLibraryModified({ deferUpload = false } = {}) {
  _currentGeneration++;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(STORAGE_KEY_LAST_MODIFIED, new Date().toISOString());
      localStorage.setItem(STORAGE_KEY_DIRTY, "true");
      localStorage.setItem(STORAGE_KEY_GEN, String(_currentGeneration));
    }
  } catch {}
  if (!deferUpload) {
    scheduleDebouncedAutoUpload();
  }
}

/**
 * 変更未同期フラグをクリア
 */
export function clearLibraryDirty() {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(STORAGE_KEY_DIRTY);
    }
  } catch {}
}

/**
 * 未同期の変更があるか判定
 * @returns {boolean}
 */
export function isLibraryDirty() {
  try {
    if (typeof localStorage !== "undefined") {
      return localStorage.getItem(STORAGE_KEY_DIRTY) === "true";
    }
  } catch {}
  return false;
}

/**
 * 最終同期時刻を取得
 * @returns {string|null}
 */
export function getLastSyncTime() {
  try {
    if (typeof localStorage !== "undefined") {
      return localStorage.getItem(STORAGE_KEY_LAST_SYNC) || null;
    }
  } catch {}
  return null;
}

/**
 * 最終同期時刻を更新
 * @param {string} [timeStr]
 */
export function setLastSyncTime(timeStr) {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(STORAGE_KEY_LAST_SYNC, timeStr || new Date().toISOString());
    }
  } catch {}
}

/**
 * 最終ローカル編集時刻を取得
 * @returns {string|null}
 */
export function getLastLocalModifiedTime() {
  try {
    if (typeof localStorage !== "undefined") {
      return localStorage.getItem(STORAGE_KEY_LAST_MODIFIED) || null;
    }
  } catch {}
  return null;
}

// 同期処理の重複実行防止ロック（Mutex）
let _activeSyncPromise = null;

// 自動アップロード用の debounce タイマー
let _debounceTimer = null;
const DEBOUNCE_DELAY_MS = 6000; // 変更後6秒待ってから自動アップロード

/**
 * 変更発生時に遅延して自動アップロードをスケジュール
 * @param {number} [delayMs]
 */
export function scheduleDebouncedAutoUpload(delayMs = DEBOUNCE_DELAY_MS) {
  if (typeof window === "undefined") return;
  if (_debounceTimer) {
    clearTimeout(_debounceTimer);
  }
  _debounceTimer = setTimeout(() => {
    _debounceTimer = null;
    // Drive 取り込み中または楽曲の読み込み中は自動同期を延期する（全件JSON生成と取り込み/
    // 再生立ち上がりが重なると iOS でのメモリ圧迫や再生開始遅延・音途切れの原因になるため）
    const pbStatus = appState?.get?.()?.playbackStatus;
    if (isDriveImportBusy() || pbStatus === "loading") {
      scheduleDebouncedAutoUpload(12000);
      return;
    }
    // オフラインの場合はエラーを出さず、オンライン復帰時に実行する
    if (typeof navigator !== "undefined" && !navigator.onLine) {
      return;
    }
    syncLibraryWithDrive({ force: false, silent: true }).catch((err) => {
      console.warn("[sync-service] 自動同期アップロード待機/スキップ:", err && err.message);
    });
  }, delayMs);
}

/**
 * Google Drive とライブラリの双方向スマート完全同期
 *
 * iPad と iPhone などの複数端末間で、Google Drive 上の同期ファイルとローカルライブラリを比較・同期。
 * 排他制御（Mutex）により、複数箇所の同時実行や自動同期と手動同期の衝突を防止し、直列化する。
 *
 * @param {object} [opts]
 * @param {boolean} [opts.force=false] - 手動同期ボタン等で即時双方向フル同期する場合
 * @param {boolean} [opts.silent=false] - エラー時に例外を投げずステータス返却する場合
 * @returns {Promise<{ action: "full-sync" | "downloaded" | "uploaded" | "synced" | "none", updatedCount?: number, addedCount?: number, playlistsCount?: number, deletedCount?: number, conflictsCount?: number, message: string }>}
 */
export function syncLibraryWithDrive({ force = false, silent = false } = {}) {
  // 既に同期処理が進行中の場合は、末尾の Promise に直列連結して排他制御する
  const prev = _activeSyncPromise || Promise.resolve();
  const next = prev.catch(() => {}).then(async () => {
    setSyncRunning(true);
    writeImportDiag("sync_start", { force: !!force, silent: !!silent });
    try {
      return await executeSync({ force, silent });
    } finally {
      setSyncRunning(false);
      const diag = readImportDiag();
      if (diag && diag.stage === "sync_start") clearImportDiag();
    }
  });
  const tracked = next.finally(() => {
    if (_activeSyncPromise === tracked) {
      _activeSyncPromise = null;
    }
  });
  _activeSyncPromise = tracked;
  return next;
}

async function executeSync({ force = false, silent = false } = {}) {
  // 同期開始時点の世代番号を記録（同期中にローカルで新たな変更が起きた場合を検知）
  const startGen = _currentGeneration;

  const maybeClearDirty = () => {
    if (_currentGeneration === startGen) {
      clearLibraryDirty();
    } else {
      console.log("[sync-service] 同期処理中に新たなローカル変更が発生したため dirty フラグを維持します");
    }
  };

  // オフライン時のガード: dirty は解除せず保持
  if (typeof navigator !== "undefined" && !navigator.onLine) {
    if (silent) return { action: "none", message: "オフラインのため同期をスキップしました" };
    throw new Error("オフラインのため Google Drive と同期できません。インターネット接続を確認してください。");
  }

  // 未接続時のガード: dirty は解除せず保持
  const connected = await isDriveConnected();
  if (!connected) {
    if (silent) return { action: "none", message: "Google Drive 未接続" };
    throw new Error("Google Drive に接続されていません。設定画面から接続してください。");
  }

  const driveFile = await getDriveSyncFileInfo();

  // 一時的な通信エラー・401 等で同期ファイル検索に失敗した場合は、初回アップロードでクラウドを上書きしない
  if (driveFile.error) {
    if (silent) {
      return { action: "none", message: "Google Drive の同期ファイル確認に失敗したためスキップしました" };
    }
    throw driveFile.error;
  }

  // ケース 1: Drive 上にまだ同期ファイルがない場合 → ローカルデータを初回アップロード
  if (!driveFile.exists) {
    const res = await exportLibraryToDrive();
    setLastSyncTime(res.modifiedTime || new Date().toISOString());
    maybeClearDirty();
    return {
      action: "uploaded",
      message: `Google Drive に初回同期データを保存しました (${res.tracksCount} 曲)`,
      tracksCount: res.tracksCount,
      playlistsCount: res.playlistsCount,
    };
  }

  const driveModifiedMs = driveFile.modifiedTime ? new Date(driveFile.modifiedTime).getTime() : 0;
  const lastSyncStr = getLastSyncTime();
  const lastSyncMs = lastSyncStr ? new Date(lastSyncStr).getTime() : 0;
  const lastLocalModStr = getLastLocalModifiedTime();
  const lastLocalModMs = lastLocalModStr ? new Date(lastLocalModStr).getTime() : 0;
  const isDirty = isLibraryDirty();

  // force: true の場合、または Drive 側がローカル同期時刻より新しい場合
  if (force || driveModifiedMs > lastSyncMs) {
    // まず Drive から最新データを取得してマージ
    const importRes = await importLibraryFromDrive({ deleteMissing: false });

    // force の場合、またはローカル側でも同期以降に変更があった場合は Drive へ再書き出ししてクラウドも最新状態に完全同期
    const shouldReExport = force || (lastLocalModMs > lastSyncMs) || isDirty || (importRes.addedCount > 0) || (importRes.deletedCount > 0);
    let exportRes = null;
    if (shouldReExport) {
      exportRes = await exportLibraryToDrive();
      setLastSyncTime(exportRes.modifiedTime || new Date().toISOString());
      maybeClearDirty();
    } else {
      setLastSyncTime(driveFile.modifiedTime || new Date().toISOString());
      maybeClearDirty();
    }

    const conflictMsg = importRes.conflictsCount > 0 ? ` (⚠️ ${importRes.conflictsCount}件の競合)` : "";
    return {
      action: shouldReExport ? "full-sync" : "downloaded",
      updatedCount: importRes.updatedCount,
      addedCount: importRes.addedCount,
      playlistsCount: importRes.playlistsCount,
      deletedCount: importRes.deletedCount,
      conflictsCount: importRes.conflictsCount,
      message: `${importRes.updatedCount} 曲を更新、${importRes.addedCount} 曲を追加、${importRes.deletedCount || 0} 曲を削除同期しました${conflictMsg}${shouldReExport ? " (Google Drive にも完全同期)" : ""}`,
    };
  }

  // Drive 側は更新されていないが、ローカルで変更がある場合 → アップロード
  if (lastLocalModMs > lastSyncMs || isDirty) {
    const res = await exportLibraryToDrive();
    setLastSyncTime(res.modifiedTime || new Date().toISOString());
    maybeClearDirty();
    return {
      action: "uploaded",
      message: `変更されたライブラリデータを Google Drive へ保存しました (${res.tracksCount} 曲)`,
      tracksCount: res.tracksCount,
      playlistsCount: res.playlistsCount,
    };
  }

  // どちらも更新なし
  return {
    action: "synced",
    message: "ライブラリは最新の状態です",
  };
}

// ライフサイクル連携: オンライン復帰時に未同期の変更があれば自動同期
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("online", () => {
    if (isLibraryDirty()) {
      scheduleDebouncedAutoUpload(2000);
    }
  });

  // バックグラウンド移行直前に未同期の変更があれば同期をキック
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden" && isLibraryDirty()) {
        scheduleDebouncedAutoUpload(0);
      }
    });
  }
}
