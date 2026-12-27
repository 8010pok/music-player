/**
 * 重複楽曲検出・統合・クリーンアップサービス
 *
 * - ライブラリ追加時（YouTube、ファイル、Google Drive）に重複曲の二重保存を防止
 * - 既存ライブラリ内の重複曲を安全にマージ（メモ、お気に入り、再生回数、歌詞を保護）して削除
 * - プレイリスト内の参照を自動置換
 */

import { getAllTracks, getBlob, putTrack, updateTrack, deleteTrack, getAllPlaylists, savePlaylist } from "./library-db.js";
import { releaseArtwork } from "../ui/artwork-cache.js";
import { appState } from "../state.js";

/**
 * 不明アーティスト文字列かどうかを判定
 * @param {string} str
 * @returns {boolean}
 */
function isUnknownArtist(str) {
  if (!str) return true;
  const s = String(str).trim().toLowerCase();
  return (
    !s ||
    s === "不明" ||
    s === "不明なアーティスト" ||
    s === "不明アーティスト" ||
    s === "(不明アーティスト)" ||
    s === "unknown" ||
    s === "unknown artist" ||
    s === "various artists" ||
    s === "va" ||
    s === "youtube"
  );
}

/**
 * 比較用に文字列を正規化
 * - 全角・半角統一 (NFKC)
 * - 小文字化
 * - 括弧付きタグ [Official Video], (MV), (Live) などの除去
 * - 記号や余分な空白の除去
 */
export function normalizeTrackString(str) {
  if (!str || typeof str !== "string") return "";
  return str
    .normalize("NFKC")
    .toLowerCase()
    // 括弧内の装飾テキスト [Official Video], (Lyric Video), (MV), 【公式】 等を除去
    .replace(/[\[\(\{\<【〔〈（［｛][^\]\)\}\>】〕〉）］\}]*[\]\)\}\>】〕〉）］\}]/g, " ")
    // 特殊記号や区切り文字を空白に変換
    .replace(/[_\-\/\|:：・,，.。]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * トラックから実効的な Google Drive ファイル ID を抽出（driveFileId または gd- プレフィックス）
 * @param {object} track
 * @returns {string}
 */
function getEffectiveDriveFileId(track) {
  if (!track || typeof track !== "object") return "";
  if (typeof track.driveFileId === "string" && track.driveFileId.trim()) {
    return track.driveFileId.trim();
  }
  if (typeof track.id === "string" && track.id.startsWith("gd-")) {
    return track.id.slice(3).trim();
  }
  return "";
}

/**
 * 比較用のアルバム名を正規化（プレースホルダー・未設定アルバムは空文字として扱う）
 * @param {unknown} album
 * @returns {string}
 */
export function normalizeComparableAlbum(album) {
  if (album == null || typeof album === "boolean") return "";
  let s = String(album);
  try {
    s = s.normalize("NFC");
  } catch {}
  s = s
    .replace(/[\u200B-\u200D\uFEFF\u0000-\u001F\u007F-\u009F]/g, "")
    .replace(/\u3000/g, " ")
    .replace(/\s+/g, " ")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .trim()
    .toLowerCase();
  if (
    !s ||
    s === "google drive" ||
    s === "gdrive" ||
    s === "マイドライブ" ||
    s === "不明なアルバム" ||
    s === "不明アルバム" ||
    s === "unknown" ||
    s === "unknown album" ||
    s === "root" ||
    s === "music-player" ||
    s === "true" ||
    s === "false" ||
    s === "null" ||
    s === "undefined"
  ) {
    return "";
  }
  return s;
}

/**
 * トラック番号・ディスク番号から正の整数スロットを抽出（例: "01/12" -> 1）
 * @param {unknown} value
 * @returns {number}
 */
function parseComparableSlot(value) {
  if (value == null) return 0;
  const m = String(value).trim().match(/^(\d+)/);
  if (!m) return 0;
  const n = parseInt(m[1], 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

const PROMO_BRACKET_TAG_RE = /^(?:official(?:\s+(?:music\s+)?(?:video|audio|mv|pv|lyric\s+video))?|music\s+video|lyric\s+video|lyrics?|mv|pv|公式|hd|4k|8k|hq|audio|full(?:\s+ver(?:sion)?)?)$/i;

/**
 * 曲名に含まれる音楽的バリエーション表記（Live / Instrumental / Acoustic / Remaster / Part 1 等）を抽出。
 * YouTube の動画装飾タグ ([Official Video], (MV), 【公式】 等) のみ除外し、別バージョン曲の誤統合を防ぐ。
 * @param {unknown} title
 * @returns {string}
 */
export function extractTrackVariantQualifier(title) {
  if (!title || typeof title !== "string") return "";
  const variants = [];
  const re = /[\[\(\{\<【〔〈（［｛]([^\]\)\}\>】〕〉）］\}]*)[\]\)\}\>】〕〉）］\}]/g;
  let m;
  while ((m = re.exec(title)) !== null) {
    const cleaned = String(m[1] || "")
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[_\-\/\|:：・,，.。]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!cleaned || PROMO_BRACKET_TAG_RE.test(cleaned)) continue;
    variants.push(cleaned);
  }
  return variants.join("|");
}

/**
 * 2つのトラックが同一曲（重複）かどうかを判定
 *
 * 判定基準:
 * 1. 同一 ID の場合 -> 一致
 * 2. メモが双方にあり内容が異なる場合 -> 別管理のため不一致
 * 3. Google Drive ファイルIDが双方にあり:
 *    - 同一なら一致
 *    - 異なるなら別ファイル（別アルバム・別バージョン等）として不一致
 * 4. アルバム名が双方にあり異なる場合 -> 別アルバムの同名曲保護のため不一致
 * 5. ディスク番号またはトラック番号が双方にあり異なる場合 -> アルバム内別スロット保護のため不一致
 * 6. 曲名のバージョン表記 (Live / Instrumental / Acoustic / Part 1 等) が異なる場合 -> 不一致
 * 7. 音源ハッシュ同一 / 同一ファイル名&サイズ / 動画抽出元ペア / タイトル&アーティスト&再生時間一致
 */
export function areTracksDuplicate(trackA, trackB) {
  if (!trackA || !trackB) return false;
  if (trackA.id && trackB.id && trackA.id === trackB.id) return true;

  // ★ 必須条件: memoが異なるだけの曲は、別バージョン・別管理の意図があるため自動重複・自動統合しない
  const memoA = (trackA.memo || "").trim();
  const memoB = (trackB.memo || "").trim();
  if (memoA && memoB && memoA !== memoB) {
    return false;
  }

  // ★ Google Drive ファイルID: 同一なら同一ファイル、異なれば物理的に別ファイルなので絶対に統合しない
  const driveIdA = getEffectiveDriveFileId(trackA);
  const driveIdB = getEffectiveDriveFileId(trackB);
  if (driveIdA && driveIdB) {
    return driveIdA === driveIdB;
  }

  // ★ アルバム保護: 異なるアルバムに属する同名曲（スタジオ盤とベスト盤・シングル・ライブ盤等）は絶対に重複とみなさない
  const albumA = normalizeComparableAlbum(trackA.album);
  const albumB = normalizeComparableAlbum(trackB.album);
  if (albumA && albumB && albumA !== albumB) {
    return false;
  }

  // ★ ディスク番号・トラック番号保護: 同一アルバム内の別ディスク・別トラック位置の同名曲は重複とみなさない
  const discA = parseComparableSlot(trackA.discNo ?? trackA.discNumber);
  const discB = parseComparableSlot(trackB.discNo ?? trackB.discNumber);
  if (discA > 0 && discB > 0 && discA !== discB) {
    return false;
  }
  const trackNoA = parseComparableSlot(trackA.trackNo ?? trackA.trackNumber);
  const trackNoB = parseComparableSlot(trackB.trackNo ?? trackB.trackNumber);
  if (trackNoA > 0 && trackNoB > 0 && trackNoA !== trackNoB) {
    return false;
  }

  // ★ バリエーション表記保護: (Live), (Instrumental), (Acoustic), (Part 1) 等の差異がある曲は重複とみなさない
  const variantA = extractTrackVariantQualifier(trackA.title);
  const variantB = extractTrackVariantQualifier(trackB.title);
  if (variantA !== variantB) {
    return false;
  }

  // 音源ハッシュ同一
  if (trackA.hash && trackB.hash && trackA.hash === trackB.hash) {
    return true;
  }

  // 同一ファイル名 & サイズ
  if (
    trackA.originalName &&
    trackB.originalName &&
    trackA.fileSize &&
    trackB.fileSize &&
    trackA.fileSize > 0 &&
    trackA.originalName === trackB.originalName &&
    trackA.fileSize === trackB.fileSize
  ) {
    return true;
  }

  // 動画抽出元と未変換動画の重複判定（例: video__123.mp4 と video__123.mp3、またはベースファイル名一致）
  if (trackA.originalName && trackB.originalName) {
    const baseA = trackA.originalName.replace(/\.[^.]+$/, "").toLowerCase();
    const baseB = trackB.originalName.replace(/\.[^.]+$/, "").toLowerCase();
    if (baseA && baseA === baseB) {
      const isVideoA = /^(mp4|mov|webm|avi|mkv)$/i.test(trackA.format || "") || /\.(mp4|mov|webm|avi|mkv)$/i.test(trackA.originalName || "");
      const isVideoB = /^(mp4|mov|webm|avi|mkv)$/i.test(trackB.format || "") || /\.(mp4|mov|webm|avi|mkv)$/i.test(trackB.originalName || "");
      if (isVideoA || isVideoB) {
        return true;
      }
    }
  }

  const titleA = normalizeTrackString(trackA.title);
  const titleB = normalizeTrackString(trackB.title);
  if (!titleA || !titleB || titleA !== titleB) return false;

  const artistA = normalizeTrackString(trackA.artist);
  const artistB = normalizeTrackString(trackB.artist);

  // アーティスト名のチェック（不明の場合はタイトル一致を重く見る）
  const isUnknownA = isUnknownArtist(artistA) || isUnknownArtist(trackA.artist);
  const isUnknownB = isUnknownArtist(artistB) || isUnknownArtist(trackB.artist);

  if (!isUnknownA && !isUnknownB && artistA !== artistB) {
    return false;
  }

  // 再生時間のチェック（両方に有効な duration がある場合、4秒以上の開きがあれば同名別曲の可能性が高い）
  const durA = Number(trackA.duration) || 0;
  const durB = Number(trackB.duration) || 0;
  if (durA > 0 && durB > 0) {
    const diff = Math.abs(durA - durB);
    if (diff > 4) {
      return false;
    }
  }

  return true;
}

/**
 * リストの中から target と重複するトラックを1件検索
 * @param {object} target
 * @param {Array<object>} list
 * @returns {object|null}
 */
export function findDuplicateInList(target, list) {
  if (!target || !Array.isArray(list)) return null;
  for (const item of list) {
    if (item.id === target.id) continue;
    if (areTracksDuplicate(target, item)) {
      return item;
    }
  }
  return null;
}

/**
 * トラックの「品質・優先度スコア」を算出
 * 重複した2曲のうち、どちらを残すべきかを決定する
 */
export function scoreTrackQuality(track) {
  let score = 0;

  // 0. 未変換動画ファイル（mp4, mov, webm など）は音楽トラックとして劣るためスコアを大幅減点
  const isVideo = /^(mp4|mov|webm|avi|mkv)$/i.test(track.format || "") ||
                  (track.mime && track.mime.startsWith("video/")) ||
                  /\.(mp4|mov|webm|avi|mkv)$/i.test(track.originalName || "") ||
                  /\.(mp4|mov|webm|avi|mkv)$/i.test(track.title || "");
  if (isVideo) {
    score -= 150;
  }

  // 1. ローカル音源（IndexedDBに本体Blobがある、オフライン再生可能）
  if (track.source !== "gdrive" && !String(track.id).startsWith("gd-")) {
    score += 100;
  }
  // 2. キャッシュ済み
  if (track.cached) {
    score += 40;
  }
  // 3. ユーザーが手動編集したメタデータ
  if (track.userEdited) {
    score += 30;
  }
  // 4. メモが入力されている
  if (track.memo && track.memo.trim()) {
    score += 25;
  }
  // 5. お気に入り (loved)
  if (track.loved) {
    score += 15;
  }
  // 6. 歌詞がある
  if (track.lyrics && track.lyrics.trim()) {
    score += 10;
  }
  // 7. アートワークがある (artworkBlob または artworkDataUrl)
  if (track.artworkBlob || track.artworkDataUrl) {
    score += 10;
  }
  // 8. 再生回数（最大20点）
  score += Math.min(track.playCount || 0, 20);

  return score;
}

/**
 * 全トラックの中から重複しているグループを抽出
 * @param {Array<object>} tracks
 * @returns {Array<{ primary: object, duplicates: Array<object>, all: Array<object> }>}
 */
export function findDuplicateGroups(tracks) {
  if (!Array.isArray(tracks) || tracks.length <= 1) return [];

  const visited = new Set();
  const groups = [];

  for (let i = 0; i < tracks.length; i++) {
    const tA = tracks[i];
    if (visited.has(tA.id)) continue;

    const cluster = [tA];
    for (let j = i + 1; j < tracks.length; j++) {
      const tB = tracks[j];
      if (visited.has(tB.id)) continue;

      if (areTracksDuplicate(tA, tB)) {
        cluster.push(tB);
        visited.add(tB.id);
      }
    }

    if (cluster.length > 1) {
      visited.add(tA.id);
      // スコアが最も高いトラックを primary（残す曲）にする
      cluster.sort((a, b) => {
        const diff = scoreTrackQuality(b) - scoreTrackQuality(a);
        if (diff !== 0) return diff;
        return (a.addedAt || 0) - (b.addedAt || 0); // スコア同じなら先に追加された方を優先
      });

      const primary = cluster[0];
      const duplicates = cluster.slice(1);
      groups.push({ primary, duplicates, all: cluster });
    }
  }

  return groups;
}

/**
 * 重複する2曲のメタデータを安全にマージして1曲を残し、もう1曲を削除する
 *
 * @param {object} primary - 残す側のトラック
 * @param {object} duplicate - 削除する側のトラック
 * @param {Array<object>} [playlists] - 全プレイリスト（省略時は内部で取得）
 * @returns {Promise<object>} 更新された primary トラック
 */
export async function mergeAndDeduplicate(primary, duplicate, playlists = null) {
  // メタデータ・情報のマージ（duplicate 側にしかない情報を primary に引き継ぐ）
  const patch = {};

  if (!primary.memo && duplicate.memo) {
    patch.memo = duplicate.memo;
    primary.memo = duplicate.memo;
  } else if (primary.memo && duplicate.memo && primary.memo !== duplicate.memo) {
    // 異なるメモが双方にある手動マージ時は両方の意図を保護
    patch.memo = `${primary.memo} / ${duplicate.memo}`;
    primary.memo = patch.memo;
  }
  if (!primary.loved && duplicate.loved) {
    patch.loved = true;
    primary.loved = true;
  }
  if (primary.enabled === undefined && duplicate.enabled !== undefined) {
    patch.enabled = duplicate.enabled;
    primary.enabled = duplicate.enabled;
  }
  if ((primary.keyShift === undefined || primary.keyShift === 0) && duplicate.keyShift !== undefined && duplicate.keyShift !== 0) {
    patch.keyShift = duplicate.keyShift;
    primary.keyShift = duplicate.keyShift;
  }
  if ((primary.gainDb === undefined || primary.gainDb === 0) && duplicate.gainDb !== undefined && duplicate.gainDb !== 0) {
    patch.gainDb = duplicate.gainDb;
    primary.gainDb = duplicate.gainDb;
  }
  if (!primary.lyrics && duplicate.lyrics) {
    patch.lyrics = duplicate.lyrics;
    primary.lyrics = duplicate.lyrics;
  }
  if (!primary.artworkBlob && duplicate.artworkBlob) {
    patch.artworkBlob = duplicate.artworkBlob;
    primary.artworkBlob = duplicate.artworkBlob;
  }
  if (!primary.artworkDataUrl && duplicate.artworkDataUrl) {
    patch.artworkDataUrl = duplicate.artworkDataUrl;
    primary.artworkDataUrl = duplicate.artworkDataUrl;
  }
  if (!primary.driveFileId && duplicate.driveFileId) {
    patch.driveFileId = duplicate.driveFileId;
    primary.driveFileId = duplicate.driveFileId;
  }

  // 再生回数・最終再生日時は大きい方を採用
  const maxPlayCount = Math.max(primary.playCount || 0, duplicate.playCount || 0);
  if (maxPlayCount !== (primary.playCount || 0)) {
    patch.playCount = maxPlayCount;
    primary.playCount = maxPlayCount;
  }

  const maxLastPlayed = Math.max(primary.lastPlayedAt || 0, duplicate.lastPlayedAt || 0);
  if (maxLastPlayed !== (primary.lastPlayedAt || 0)) {
    patch.lastPlayedAt = maxLastPlayed;
    primary.lastPlayedAt = maxLastPlayed;
  }

  // 音源 Blob / ノーマライズ情報の引き継ぎ
  // primary が未キャッシュで duplicate がキャッシュ済の場合、または duplicate のみノーマライズ済の場合
  let transferredBlob = null;
  if ((!primary.cached && duplicate.cached) || (!primary.normalized && duplicate.normalized)) {
    try {
      const dupBlob = await getBlob(duplicate.id);
      if (dupBlob && dupBlob.size > 0) {
        transferredBlob = dupBlob;
        patch.cached = true;
        primary.cached = true;
        patch.fileSize = dupBlob.size;
        primary.fileSize = dupBlob.size;
        if (duplicate.normalized) {
          patch.normalized = true;
          if (duplicate.normalizedType) {
            patch.normalizedType = duplicate.normalizedType;
            primary.normalizedType = duplicate.normalizedType;
          }
          patch.normalizedGainDb = duplicate.normalizedGainDb;
          patch.normalizedAt = duplicate.normalizedAt;
          patch.originalRmsDb = duplicate.originalRmsDb;
          patch.originalPeakDb = duplicate.originalPeakDb;
          patch.normalizedRmsDb = duplicate.normalizedRmsDb;
          patch.normalizedPeakDb = duplicate.normalizedPeakDb;
          patch.format = duplicate.format || "mp3";
          patch.mime = duplicate.mime || "audio/mpeg";
          primary.normalized = true;
          primary.normalizedGainDb = duplicate.normalizedGainDb;
        }
      }
    } catch (_) {}
  }

  if (transferredBlob) {
    const merged = { ...primary, ...patch };
    await putTrack(merged, transferredBlob);
  } else if (Object.keys(patch).length > 0) {
    await updateTrack(primary.id, patch);
  }

  // プレイリストの参照更新（duplicate.id を primary.id に置換し、順序を保ったまま重複を完全除去）
  const allPl = playlists || (await getAllPlaylists().catch(() => []));
  for (const pl of allPl) {
    if (!Array.isArray(pl.trackIds)) continue;
    let modified = false;
    const seen = new Set();
    const newTrackIds = [];
    for (const tid of pl.trackIds) {
      const mapped = tid === duplicate.id ? primary.id : tid;
      if (tid === duplicate.id) modified = true;
      if (!seen.has(mapped)) {
        seen.add(mapped);
        newTrackIds.push(mapped);
      } else {
        modified = true;
      }
    }
    if (modified) {
      const nextPl = { ...pl, trackIds: newTrackIds, updatedAt: Date.now() };
      await savePlaylist(nextPl);
      pl.trackIds = newTrackIds;
      pl.updatedAt = nextPl.updatedAt;
    }
  }

  // 再生中トラック・キュー内の参照を primary に切り替え
  const current = appState.get().currentTrack;
  if (current && current.id === duplicate.id) {
    appState.set({ currentTrack: primary });
  }
  try {
    const { replaceTrackInQueue } = await import("../player/audio-engine.js");
    replaceTrackInQueue(duplicate.id, primary);
  } catch {}

  // アートワークキャッシュ解放とトラック削除
  releaseArtwork(duplicate.id);
  await deleteTrack(duplicate.id);

  return primary;
}

/**
 * ライブラリ全体の重複楽曲を一括クリーンアップ
 *
 * @param {object} [opts]
 * @param {(progress: { current: number, total: number }) => void} [opts.onProgress]
 * @returns {Promise<{ groupsCount: number, removedCount: number }>}
 */
export async function cleanDuplicateTracks({ onProgress } = {}) {
  const tracks = await getAllTracks();
  const groups = findDuplicateGroups(tracks);

  if (groups.length === 0) {
    return { groupsCount: 0, removedCount: 0 };
  }

  const playlists = await getAllPlaylists().catch(() => []);
  let removedCount = 0;
  const totalDuplicates = groups.reduce((acc, g) => acc + g.duplicates.length, 0);

  for (const group of groups) {
    const primary = group.primary;
    for (const dup of group.duplicates) {
      await mergeAndDeduplicate(primary, dup, playlists);
      removedCount++;
      if (typeof onProgress === "function") {
        onProgress({ current: removedCount, total: totalDuplicates });
      }
    }
  }

  return {
    groupsCount: groups.length,
    removedCount,
  };
}
