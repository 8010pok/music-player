/**
 * 音声再生エンジン
 *
 * === 設計原則（最重要） ===
 * iOS のロック画面 / バックグラウンド再生を維持するため、
 *   - 音声経路は <audio> 要素を直接スピーカに接続するルートのみ
 *   - AudioContext を音声経路に挟まない（EQ ON 時を除く）
 *   - 解析（スペクトラム / RMS / Peak）は decodeAudioData による
 *     別系統の PCM を currentTime で同期参照する
 *
 * EQ など AudioContext 経由になる機能は enableAudioEffects=true 時のみ
 * 有効化される。設定画面で警告つきで切替可能だが、iOS 端末ではデフォルト
 * オフ（バックグラウンド再生が止まるため）。
 *
 * === iOS ロック画面の挙動対策 ===
 * - MediaSession の play / pause action は「discrete」ハンドラ（toggle しない）
 * - 「ユーザが明示的に pause した」フラグを保持し、visibilitychange での
 *   自動 resume を抑止する
 * - 「currentTrack なしで再生」要求が来たら自動的に先頭曲を再生する
 *   （統合前 mp3player の挙動を踏襲）
 */

import { appState } from "../state.js";
import { getBlob, saveBlob, getTrack, getMemoryBlob, putMemoryBlob, evictMemoryBlob, deleteCachedBlob, hasCachedBlob, hasCachedBlobSync, cacheDriveTrackInBackground, isSuspectPartialHeaderDuration, recordHistory, updateTrack, getAllTracks } from "../store/library-db.js";
import {
  applyEffectsSetting,
  applyEqGains,
  applyPreamp,
  applyBassBoost,
  applyCompressor,
  applyPan,
  applyMidSide,
  applyNoiseReduction,
  applyKeyShift,
  resetPitchShifter,
  getCurrentKeyShift,
  isEqWired,
  setAudioOutputDevice,
  resumeEqContext,
  getEqContextState,
  onEqContextStateChange,
  getOutputRms,
  recoverAudioGraph,
  recreateAudioContext,
} from "./eq.js";
import { getPublic, setPublic } from "../store/settings.js";
// アートワーク URL は UI と共通の「ID 単位で安定なキャッシュ」を使う。
// 毎回 createObjectURL / revokeObjectURL を繰り返すと、iOS の
// 背景フェッチ（ロック画面メタデータ反映）と競合し、リピートで同じ曲に
// 戻ったときに lockscreen のアートワーク画像が空白になる事象を起こす。
import { getArtworkUrl, releaseArtwork, getLastArtworkDiagnostics } from "../ui/artwork-cache.js";
// 再生エラー時のスキップ通知。components.js は UI レイヤだが、
// ユーザに「読み込めない曲をスキップした」ことを知らせるために最小依存で使う。
import { toast, openModal } from "../ui/components.js";
import { APP_VERSION } from "../version.js";
import {
  getDriveToken,
  getDriveStreamUrl,
  promptDriveReconnectModal,
  isDriveTrack,
  getDriveFileId,
  resolveDriveFileId,
  driveFileIdFromTrackId,
  isFlacMagic,
  checkBlobFlac,
  detectAudioMimeFromMagic,
  getDriveStreamSessionStatus,
  isDriveStreamSessionReady,
  ensureDriveStreamSession,
  getDriveProxyStreamUrl,
  getLastSilentRefreshFailure,
  getLastTokenResolution,
  getDriveSessionDiagnostics,
  getDriveTokenDiagnostics,
  getLastDriveSessionDiagnostic,
} from "../gdrive/drive-service.js";

export function isDirectStreamingActive() {
  const st = activePlaybackSession?.sourceType;
  return st === "drive_stream" || st === "drive_proxy_stream";
}

export function replaceTrackInQueue(oldId, newTrack) {
  if (!oldId || !newTrack || !Array.isArray(state.queue)) return false;
  let replaced = false;
  for (let i = 0; i < state.queue.length; i++) {
    if (state.queue[i] && state.queue[i].id === oldId) {
      state.queue[i] = newTrack;
      replaced = true;
    }
  }
  if (replaced) {
    appState.set({ queue: [...state.queue] });
  }
  return replaced;
}

/**
 * PWA standalone モード（ホーム画面追加アイコンからの起動）判定
 * @returns {boolean}
 */
export function isPwaStandalone() {
  if (typeof window === "undefined") return false;
  try {
    return Boolean(
      (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) ||
      window.navigator.standalone === true
    );
  } catch {
    return false;
  }
}

/**
 * iOS / iPadOS デバイス判定（Safari / WebKit）
 * @returns {boolean}
 */
export function isAppleDevice() {
  if (typeof window === "undefined" || typeof navigator === "undefined") return false;
  try {
    const ua = navigator.userAgent || "";
    return /iPad|iPhone|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  } catch {
    return false;
  }
}

/**
 * トラック拡張子を取得
 * @param {object} track
 * @returns {string} 小文字の拡張子（例: 'flac', 'mp3'）
 */
export function getTrackExtension(track) {
  if (!track) return "";
  const name = track.originalName || track.driveFileName || track.fileName || track.name || track.title || "";
  const m = String(name).match(/\.([a-zA-Z0-9]+)(?:[?#]|$)/);
  if (m) return m[1].toLowerCase();
  if (track.format) return String(track.format).toLowerCase();
  const rawMime = track.mime || track.mimeType || track.type;
  if (rawMime) {
    const mimeMatch = String(rawMime).match(/audio\/([a-zA-Z0-9_-]+)/);
    if (mimeMatch) return mimeMatch[1].toLowerCase();
  }
  return "";
}

/**
 * トラックが FLAC 音源か判定（拡張子、format、または MIME タイプ）
 * @param {object} track
 * @returns {boolean}
 */
export function isFlacTrack(track) {
  if (!track) return false;
  const ext = getTrackExtension(track);
  if (ext === "flac") return true;
  const fmt = String(track.format || "").toLowerCase();
  if (fmt.includes("flac")) return true;
  const mime = String(track.mime || track.mimeType || track.type || "").toLowerCase();
  if (mime.includes("flac")) return true;
  return false;
}

const EXT_TO_AUDIO_MIME = {
  mp3: "audio/mpeg",
  flac: "audio/flac",
  m4a: "audio/mp4",
  mp4: "audio/mp4",
  aac: "audio/aac",
  wav: "audio/wav",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/opus",
  webm: "audio/webm",
};

/**
 * トラック情報から iOS/iPadOS Safari が確実に認識できる audio/* MIME タイプを解決する。
 * @param {object|null} track
 * @returns {string}
 */
export function resolvePlayableAudioMime(track) {
  const rawMime = String(track?.mime || track?.mimeType || "").split(";")[0].trim().toLowerCase();
  if (rawMime.startsWith("audio/") && rawMime !== "audio/octet-stream") {
    return rawMime;
  }
  const ext = getTrackExtension(track);
  if (ext && EXT_TO_AUDIO_MIME[ext]) {
    return EXT_TO_AUDIO_MIME[ext];
  }
  if (isFlacTrack(track)) return "audio/flac";
  return "audio/mpeg";
}

/**
 * Blob の MIME タイプが欠落または application/octet-stream の場合に正しい audio/* へ補正する。
 * （iOS/iPadOS WebKit は octet-stream や空 MIME の blob: URL を MEDIA_ERR_SRC_NOT_SUPPORTED で拒否するため）
 * @param {Blob|null} blob
 * @param {object|null} [track]
 * @returns {Blob|null}
 */
export function ensurePlayableAudioBlob(blob, track = null) {
  if (!blob) return null;
  if (typeof blob.size === "number" && blob.size <= 0) return null;
  const curType = String(blob.type || "").split(";")[0].trim().toLowerCase();
  if (curType.startsWith("audio/") && curType !== "audio/octet-stream") {
    return blob;
  }
  // HTML / JSON エラー応答が誤ってキャッシュされていた場合は再生不可として弾く
  if (curType.includes("text/html") || curType.includes("application/json")) {
    return null;
  }
  const fixedMime = resolvePlayableAudioMime(track);
  try {
    return new Blob([blob], { type: fixedMime });
  } catch {
    return blob;
  }
}

/**
 * 再生可能な MIME 補正済み Object URL を生成する。空/不正 Blob の場合は null。
 * @param {Blob|null} blob
 * @param {object|null} [track]
 * @returns {string|null}
 */
function createPlayableBlobUrl(blob, track = null) {
  const playable = ensurePlayableAudioBlob(blob, track);
  if (!playable) return null;
  return URL.createObjectURL(playable);
}

/**
 * キャッシュ済み Blob が空・HTML/JSONエラー・または途中切断で不完全（fileSize 比 98% 未満）かを判定する。
 * @param {Blob|null} blob
 * @param {object|null} [track]
 * @returns {boolean}
 */
export function isCachedBlobSuspect(blob, track = null) {
  if (!blob) return true;
  if (typeof blob.size !== "number" || blob.size <= 0) return true;
  const curType = String(blob.type || "").split(";")[0].trim().toLowerCase();
  if (curType.includes("text/html") || curType.includes("application/json")) return true;
  // Google Drive 曲で既知の fileSize (>100KB) があり、キャッシュ済み Blob が 98% 未満なら途中切断と判定
  if (track && isDriveTrack(track)) {
    const expectedSize = Number(track.fileSize || 0);
    if (isFinite(expectedSize) && expectedSize > 100_000 && blob.size < expectedSize * 0.98) {
      return true;
    }
  }
  return false;
}

const MAX_DETACH_BLOB_BYTES = 100 * 1024 * 1024; // 100MB (PC)
const MAX_DETACH_BLOB_BYTES_APPLE = 16 * 1024 * 1024; // 16MB (iPhone/iPad WebKit OOM防止)

function getMaxDetachBlobBytes() {
  return isAppleDevice() ? MAX_DETACH_BLOB_BYTES_APPLE : MAX_DETACH_BLOB_BYTES;
}

function isGarbageHeadBytes(head) {
  let headStr = "";
  for (let i = 0; i < Math.min(head.length, 32); i++) {
    headStr += String.fromCharCode(head[i]);
  }
  const trimmed = headStr.trimStart().toLowerCase();
  return trimmed.startsWith("<!doctype") || trimmed.startsWith("<html") || trimmed.startsWith('{"error"');
}

/**
 * iOS / iPadOS WebKit の IndexedDB ファイルバック Blob ハンドル失効・途中読出停止を防ぐため、
 * 小〜中サイズ (Apple 16MB 以下) はインメモリ ArrayBuffer にデタッチしつつマジックバイト検証と MIME 補正を行う。
 * 大容量 FLAC 等 (>16MB on Apple) は全量二重コピーによる Jetsam OOM クラッシュを防ぐため、
 * 先頭 64 バイトのみ読み出して検証しゼロコピー slice で MIME 補正する。
 * HTML/JSON 等の不正データが紛れ込んでいた場合は null を返す。
 * @param {Blob|null} blob
 * @param {object|null} [track]
 * @returns {Promise<Blob|null>}
 */
export async function detachIdbBlobForPlayback(blob, track = null) {
  if (!blob) return null;
  if (typeof blob.size !== "number" || blob.size <= 0) return null;
  if (blob._detachedInMemory) {
    return ensurePlayableAudioBlob(blob, track);
  }
  // 大容量 Blob (>16MB on Apple / >100MB on PC) は全量 arrayBuffer コピーせず先頭64バイトのみ検証
  if (typeof blob.arrayBuffer !== "function" || blob.size > getMaxDetachBlobBytes()) {
    try {
      if (typeof blob.slice === "function") {
        const headSlice = blob.slice(0, Math.min(blob.size, 64));
        if (typeof headSlice.arrayBuffer === "function") {
          const headAb = await headSlice.arrayBuffer();
          const head = new Uint8Array(headAb);
          if (isGarbageHeadBytes(head)) return null;
          const detectedMime = detectAudioMimeFromMagic(head) || resolvePlayableAudioMime(track);
          if (detectedMime && blob.type !== detectedMime) {
            const relabeled = blob.slice(0, blob.size, detectedMime);
            try { relabeled._headerVerified = true; } catch {}
            return relabeled;
          }
        }
      }
      const playable = ensurePlayableAudioBlob(blob, track);
      if (playable) {
        try { playable._headerVerified = true; } catch {}
      }
      return playable;
    } catch (err) {
      console.warn("[audio-engine] 大容量 Blob ヘッダ検証失敗:", track?.id, err);
      return null;
    }
  }
  try {
    const ab = await blob.arrayBuffer();
    if (!ab || ab.byteLength <= 0) return null;
    const head = new Uint8Array(ab, 0, Math.min(ab.byteLength, 64));
    if (isGarbageHeadBytes(head)) {
      return null;
    }
    const detectedMime = detectAudioMimeFromMagic(head) || resolvePlayableAudioMime(track);
    const clean = new Blob([ab], { type: detectedMime });
    try { clean._detachedInMemory = true; } catch {}
    return clean;
  } catch (err) {
    console.warn("[audio-engine] detachIdbBlobForPlayback 失敗:", track?.id, err);
    return null;
  }
}

/**
 * 同期再生ファストパス向けの安全なインメモリ Blob 取得ヘルパ。
 * - 空 / HTML / 途中切断 (fileSize 比 98% 未満) の破損キャッシュは即座に破棄して null を返す
 * - Apple 端末で未デタッチの IDB ファイルバック Blob が入っている場合は null を返し、
 *   loadAndPlay() 側で確実に ArrayBuffer デタッチ＆再キャッシュさせる
 * @param {object|null} track
 * @returns {Blob|null}
 */
function getUsableMemoryBlob(track) {
  if (!track || !track.id) return null;
  const memBlob = getMemoryBlob(track.id);
  if (!memBlob) return null;
  if (isCachedBlobSuspect(memBlob, track)) {
    evictMemoryBlob(track.id);
    if (isDriveTrack(track)) deleteCachedBlob(track.id).catch(() => {});
    return null;
  }
  if (isAppleDevice() && !memBlob._detachedInMemory && !memBlob._headerVerified) {
    return null;
  }
  return memBlob;
}

/**
 * 未キャッシュの Google Drive ストリーミングをバイパスして即時 Blob 取得を行うべきか判定
 * - iOS / iPadOS (Safari / WebKit) または PWA standalone: Google Drive の Range ストリーミング (application/octet-stream) を
 *   WebKit が直接デコードできず 10〜15秒の stall / watchdog 待ちが発生することが実証されているため即時 Blob 取得する
 * - FLAC 音源: 全プラットフォームにおいて直接ストリーミングより Blob 取得が安全・確実
 * @param {object} track
 * @returns {boolean}
 */
export function shouldBypassDriveStreaming(track) {
  if (!track) return false;
  if (isPwaStandalone() || isAppleDevice()) return true;
  if (isFlacTrack(track)) return true;
  return false;
}

const LAST_PLAYBACK_DIAG_KEY = "music-player.last-playback-diag";
const LAST_SW_RELOAD_KEY = "music-player.last-sw-reload-at";
let lastPlaybackDiagnostics = null;

function savePersistedPlaybackDiag(payload) {
  if (!payload || typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(LAST_PLAYBACK_DIAG_KEY, JSON.stringify(payload));
  } catch {}
}

function loadPersistedPlaybackDiag() {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(LAST_PLAYBACK_DIAG_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function readLastSwReloadAt() {
  if (typeof localStorage === "undefined") return null;
  try {
    return localStorage.getItem(LAST_SW_RELOAD_KEY) || null;
  } catch {
    return null;
  }
}

function persistLiveDiagEvent(reason, detail = "") {
  const snap = buildLivePlaybackSnapshot();
  if (!snap) return;
  savePersistedPlaybackDiag({
    savedAt: new Date().toISOString(),
    appVersion: APP_VERSION,
    reason,
    detail: detail || null,
    livePlayback: snap,
  });
}

/**
 * 現在の再生セッション・<audio> 要素のライブ診断スナップショットを生成（秘密情報なし）。
 * 致命的エラーが発生しない途中無音・途中停止でも設定画面の「診断コピー」で原因を即座に特定できる。
 * @returns {object|null}
 */
export function buildLivePlaybackSnapshot() {
  const session = activePlaybackSession;
  const track = appState.get().currentTrack || session?.track || null;
  const curEl = getAudioElement();
  if (!session && !track) return null;

  const bufferedRanges = [];
  try {
    if (curEl?.buffered && curEl.buffered.length > 0) {
      for (let i = 0; i < Math.min(curEl.buffered.length, 8); i++) {
        bufferedRanges.push(`${curEl.buffered.start(i).toFixed(1)}-${curEl.buffered.end(i).toFixed(1)}`);
      }
    }
  } catch {}

  const pub = getPublic() || {};
  const st = appState.get();
  return {
    capturedAt: new Date().toISOString(),
    appVersion: APP_VERSION,
    displayMode: isPwaStandalone() ? "standalone" : "browser",
    online: typeof navigator !== "undefined" ? navigator.onLine : true,
    visibilityState: typeof document !== "undefined" ? document.visibilityState : "unknown",
    proxyEnabled: Boolean(pub.driveProxyStreamEnabled),
    enableAudioEffects: Boolean(pub.enableAudioEffects),
    keyShift: session?.appliedKeyShift ?? st.currentKeyShift ?? 0,
    sourceType: session?.sourceType || (state.isDirectStream ? "direct_stream" : (state.currentObjectUrl ? "blob" : "none")),
    activeElement: curEl === streamAudioEl ? "streamAudioEl" : (curEl === mainAudioEl ? "mainAudioEl" : "unknown"),
    isSilentPrimer: isAudioElementPlayingSilentPrimer(curEl),
    isDriveTrack: isDriveTrack(track),
    cached: Boolean(session?.isCached),
    cachedBlobSize: session?.cachedBlobSize ?? null,
    trackFileSize: Number(track?.fileSize || 0) || null,
    trackDuration: Number(track?.duration || 0) ? Number(Number(track.duration).toFixed(2)) : null,
    trackExtension: getTrackExtension(track),
    trackMimeType: track?.mimeType || "",
    currentTime: (curEl && typeof curEl.currentTime === "number" && isFinite(curEl.currentTime))
      ? Number(curEl.currentTime.toFixed(2))
      : null,
    audioDuration: (curEl && typeof curEl.duration === "number" && isFinite(curEl.duration))
      ? Number(curEl.duration.toFixed(2))
      : null,
    bufferedRanges,
    paused: curEl ? Boolean(curEl.paused) : null,
    ended: curEl ? Boolean(curEl.ended) : null,
    uiIsPlaying: Boolean(st.isPlaying),
    playbackStatus: st.playbackStatus || "idle",
    transitioning: Boolean(state.transitioning),
    userPausedExplicitly: Boolean(state.userPausedExplicitly),
    lastSwReloadAt: readLastSwReloadAt(),
    readyState: curEl?.readyState ?? null,
    networkState: curEl?.networkState ?? null,
    volume: (curEl && typeof curEl.volume === "number" && isFinite(curEl.volume)) ? Number(curEl.volume.toFixed(3)) : null,
    muted: curEl ? Boolean(curEl.muted) : null,
    playbackRate: (curEl && typeof curEl.playbackRate === "number" && isFinite(curEl.playbackRate)) ? Number(curEl.playbackRate.toFixed(2)) : null,
    audioContextState: getEqContextState(),
    mediaErrorCode: curEl?.error?.code ?? null,
    prematureEndRecoveryCount: state.prematureEndRecoveryCount || 0,
    stallRecoveryCount: state.stallRecoveryCount || 0,
    timeline: (session?.timeline && session.timeline.length > 0)
      ? session.timeline.slice(-25).map((item) => {
          const detailStr = item.detail
            ? ` (${typeof item.detail === "string" ? item.detail : JSON.stringify(item.detail)})`
            : "";
          return `+${item.ms}ms: ${item.event}${detailStr}`;
        })
      : [],
  };
}

/**
 * 最後に記録された再生診断情報を取得（UIやテスト用）
 * @returns {object|null}
 */
export function getLastPlaybackDiagnostics() {
  const livePlayback = buildLivePlaybackSnapshot();
  const previousDiagnostics = !lastPlaybackDiagnostics ? loadPersistedPlaybackDiag() : null;
  if (!lastPlaybackDiagnostics) {
    const out = {
      appVersion: APP_VERSION,
      livePlayback,
      artworkDiagnostics: getLastArtworkDiagnostics(),
    };
    if (previousDiagnostics) out.previousDiagnostics = previousDiagnostics;
    return out;
  }
  return {
    ...lastPlaybackDiagnostics,
    livePlayback,
    artworkDiagnostics: getLastArtworkDiagnostics(),
  };
}

/**
 * play() reject 時の安全な診断情報を構築（URL、token、fileId、Cookie は一切記録しない）
 * @param {Error|object} err
 * @param {HTMLAudioElement|null} curEl
 * @param {PlaybackSession|null} [session]
 * @returns {object}
 */
export function buildSafePlayRejectDiagnostics(err, curEl, session = activePlaybackSession) {
  const rawMsg = err && typeof err.message === "string" ? err.message : String(err || "");
  const safeMsg = rawMsg
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[redacted-url]")
    .replace(/ya29\.[A-Za-z0-9._-]+/g, "[redacted-token]")
    .replace(/fileId=[^\s&"'<>]+/gi, "fileId=[redacted]")
    .slice(0, 200);
  return {
    name: err?.name || "Error",
    message: safeMsg,
    activeElement: curEl === streamAudioEl ? "streamAudioEl" : (curEl === mainAudioEl ? "mainAudioEl" : "unknown"),
    sourceType: session?.sourceType || "none",
    documentHidden: typeof document !== "undefined" ? Boolean(document.hidden) : false,
    audioContextState: getEqContextState(),
    readyState: curEl?.readyState ?? null,
    networkState: curEl?.networkState ?? null,
    paused: curEl ? Boolean(curEl.paused) : true,
    hasCurrentSrc: Boolean(curEl?.currentSrc || curEl?.src),
  };
}

const MAX_DIAGNOSTICS_HISTORY = 50;
let diagnosticsHistory = [];

export function recordPlaybackDiagnosticsHistory(diag) {
  if (!diag) return;
  diagnosticsHistory.unshift(diag);
  if (diagnosticsHistory.length > MAX_DIAGNOSTICS_HISTORY) {
    diagnosticsHistory.length = MAX_DIAGNOSTICS_HISTORY;
  }
}

export function getPlaybackDiagnosticsHistory() {
  return diagnosticsHistory.slice();
}

export function clearPlaybackDiagnosticsHistory() {
  diagnosticsHistory.length = 0;
}

/**
 * エラー発生時の安全な再生診断メタデータを生成
 * （アクセストークン、URL全文、file ID全文、秘密情報は一切含めない）
 * @param {object} session
 * @param {object} track
 * @param {Error|object} error
 * @param {object} [extra]
 * @returns {object}
 */
export function generatePlaybackDiagnostics(session, track, error, extra = {}) {
  const resolvedEl = (session && session.activeElement) ? session.activeElement : getAudioElement();
  const curEl = resolvedEl || getAudioElement();
  const rawId = resolveDriveFileId(track);
  const bufferedEnd = (curEl?.buffered && curEl.buffered.length > 0)
    ? Number(curEl.buffered.end(curEl.buffered.length - 1).toFixed(2))
    : 0;
  const rawSid = session?.sessionId || session?.id || "";

  const tokenDiag = typeof getDriveTokenDiagnostics === "function" ? getDriveTokenDiagnostics() : {};
  const proxyDiag = typeof getDriveSessionDiagnostics === "function" ? getDriveSessionDiagnostics() : {};
  const lastSessionDiag = typeof getLastDriveSessionDiagnostic === "function" ? getLastDriveSessionDiagnostic() : null;
  const transitionDiag = loadTransitionDiag();
  const isOnline = typeof navigator !== "undefined" ? navigator.onLine : true;

  const currentSrcPath = curEl?.currentSrc
    ? (() => { try { return new URL(curEl.currentSrc).pathname; } catch { return "[redacted]"; } })()
    : null;

  const rawErrMsg = error ? (error.message || String(error)) : "";
  const sanitizedErrorMsg = rawErrMsg
    ? rawErrMsg
        .replace(/ya29\.[a-zA-Z0-9_.-]+/g, "[redacted-token]")
        .replace(/[a-zA-Z0-9_.+-]+@[a-zA-Z0-9-]+\.[a-zA-Z0-9-.]+/g, "[redacted-email]")
        .replace(/(?:cookie:?\s*)?[a-zA-Z0-9_-]*session=[a-zA-Z0-9_.-]+/gi, "[redacted-cookie]")
        .replace(/\?[^ \n\r"']+/g, "")
    : null;

  const sanitizedFileId = rawId
    ? (rawId.length > 8 ? `${rawId.slice(0, 4)}...${rawId.slice(-4)}` : rawId)
    : null;

  const tokenAcquiredAt = tokenDiag.acquiredAt || null;
  const tokenExpiresAt = tokenDiag.expiresAt || null;
  const tokenRemainingMs = typeof tokenDiag.remainingMs === "number" ? tokenDiag.remainingMs : null;

  const proxySessionCreatedAt = proxyDiag.createdAt || null;
  const proxySessionExpiresAt = proxyDiag.expiresAt || null;
  const proxySessionRemainingMs = typeof proxyDiag.remainingMs === "number" ? proxyDiag.remainingMs : null;

  const diag = {
    appVersion: APP_VERSION,
    displayMode: isPwaStandalone() ? "standalone" : "browser",
    online: isOnline,
    visibilityState: typeof document !== "undefined" ? document.visibilityState : "unknown",
    proxyEnabled: Boolean(getPublic()?.driveProxyStreamEnabled),
    sessionStatus: getDriveStreamSessionStatus ? getDriveStreamSessionStatus() : "unknown",
    sourceType: session?.sourceType || (state.isDirectStream ? "direct_stream" : (state.currentObjectUrl ? "blob" : "none")),
    proxySessionCreated: Boolean(session?.proxySessionCreated),
    proxyRequestStarted: Boolean(session?.proxyRequestStarted),
    proxyFirstByteMs: session?.proxyFirstByteMs ?? null,
    proxyStatus: session?.lastHttpStatus ?? null,
    proxyContentType: session?.lastContentType ?? null,
    requestedRange: session?.requestedRange ?? null,
    fallbackAttempted: session?.blobFallbackAttempted ?? false,
    blobFetchStarted: Boolean(session?.blobFetchStarted),
    backgroundCacheStarted: Boolean(session?.backgroundCacheStarted),
    activeElement: curEl === streamAudioEl ? "streamAudioEl" : (curEl === mainAudioEl ? "mainAudioEl" : "unknown"),
    audioContextState: getEqContextState(),
    mediaSessionAction: session?.lastMediaSessionAction || null,
    playPromiseResult: session?.lastPlayPromiseResult || null,
    playingEventReceived: Boolean(session?.playingEventReceived),
    pendingExternalResume: Boolean(session?.pendingExternalResume || state.pendingExternalResume),
    lastPlayReject: session?.lastPlayRejectInfo || null,
    readyState: curEl?.readyState ?? null,
    networkState: curEl?.networkState ?? null,
    currentSrcPath,
    bufferedEnd,
    trackExtension: getTrackExtension(track),
    trackMimeType: track?.mimeType || "",
    isDriveTrack: isDriveTrack(track),
    hasDriveFileId: Boolean(rawId),
    sanitizedFileId,
    cached: session?.isCached ?? false,
    tokenState: session?.hasToken ? "present" : (session?.tokenError ? "expired" : "unknown"),
    errorName: error?.name || (error instanceof Error ? error.constructor.name : ""),
    errorMessage: sanitizedErrorMsg,
    mediaErrorCode: curEl?.error?.code || (typeof error?.code === "number" ? error.code : null),
    canPlayType: curEl && typeof curEl.canPlayType === "function" ? curEl.canPlayType("audio/flac") : null,
    sessionId: rawSid ? rawSid.slice(-4) : "",
    currentPlayAttemptIdSuffix: (state.currentPlayAttemptId || "").slice(-6),
    playRejectName: session?.lastPlayRejectInfo?.name || error?.name || null,

    // ★ Section 15 必須診断項目
    tokenAcquiredAt,
    tokenExpiresAt,
    tokenRemainingMs,
    tokenRemainingMin: tokenRemainingMs !== null ? Number((tokenRemainingMs / 60000).toFixed(1)) : null,
    expiryMarginMs: 180000,
    tokenResolutionOutcome: tokenDiag.lastResolutionOutcome ?? null,
    tokenGateHasIdentity: tokenDiag.lastResolutionHasIdentity ?? null,
    tokenGateHasClientId: tokenDiag.lastResolutionHasClientId ?? null,
    identityProbeAt: tokenDiag.identityProbeAt ?? null,
    identityAboutOk: tokenDiag.identityAboutOk ?? null,
    identityAboutStatus: tokenDiag.identityAboutStatus ?? null,
    identityAboutNetworkError: tokenDiag.identityAboutNetworkError ?? null,
    identityAboutHasEmail: tokenDiag.identityAboutHasEmail ?? null,
    identityAboutHasName: tokenDiag.identityAboutHasName ?? null,
    identityUserinfoAttempted: tokenDiag.identityUserinfoAttempted ?? null,
    identityUserinfoStatus: tokenDiag.identityUserinfoStatus ?? null,
    identityUserinfoNetworkError: tokenDiag.identityUserinfoNetworkError ?? null,
    identityUserinfoHasEmail: tokenDiag.identityUserinfoHasEmail ?? null,
    identityUserinfoHasName: tokenDiag.identityUserinfoHasName ?? null,
    // 曲間遷移の診断 (記録のみ): 最後の遷移の方式・ギャップ時間・スタンバイ状態
    transitionVia: transitionDiag?.via ?? null,
    transitionType: transitionDiag?.type ?? null,
    transitionGapMs: transitionDiag?.gapMs ?? null,
    transitionStandbyPrepared: transitionDiag?.standbyPrepared ?? null,
    transitionStandbyReady: transitionDiag?.standbyReady ?? null,
    transitionAt: transitionDiag?.at ?? null,
    proxySessionCreatedAt,
    proxySessionExpiresAt,
    proxySessionRemainingMs,
    proxySessionRemainingMin: proxySessionRemainingMs !== null ? Number((proxySessionRemainingMs / 60000).toFixed(1)) : null,
    disconnectDecisionSource: extra.disconnectDecisionSource || session?.disconnectDecisionSource || null,
    pendingDriveTime: pendingDriveResume?.time ?? null,
    isTrackTransition: Boolean(extra.isTrackTransition || session?.isTrackTransition),

    // ★ Proxy Session 詳細診断項目（秘密情報・Cookie値・トークン・URL・fileIdは一切除外）
    proxyRequestStartedAt: lastSessionDiag?.proxyRequestStartedAt ?? null,
    proxyRequestCompletedAt: lastSessionDiag?.proxyRequestCompletedAt ?? null,
    proxyDurationMs: lastSessionDiag?.proxyDurationMs ?? null,
    proxyTimedOut: Boolean(lastSessionDiag?.proxyTimedOut),
    proxyFetchErrorName: lastSessionDiag?.proxyFetchErrorName ?? null,
    proxyFetchErrorCategory: lastSessionDiag?.proxyFetchErrorCategory ?? null,
    proxyResponseOk: lastSessionDiag?.proxyResponseOk ?? null,
    proxyResponseCode: lastSessionDiag?.proxyResponseCode ?? null,
    proxyResponseBodyCode: lastSessionDiag?.proxyResponseBodyCode ?? null,
    sessionReadyBefore: lastSessionDiag?.sessionReadyBefore ?? null,
    sessionReadyAfter: lastSessionDiag?.sessionReadyAfter ?? null,
    sessionTokenMatched: lastSessionDiag?.sessionTokenMatched ?? null,
    sessionExpiryRemainingMs: lastSessionDiag?.sessionExpiryRemainingMs ?? null,
    configuredTimeoutMs: lastSessionDiag?.configuredTimeoutMs ?? null,

    timeline: (session?.timeline && session.timeline.length > 0)
      ? session.timeline.map((item) => {
          const detailStr = item.detail
            ? ` (${typeof item.detail === "string" ? item.detail : JSON.stringify(item.detail)})`
            : "";
          if (typeof item.deltaMs === "number" && item.at) {
            return `${item.at} (+${item.deltaMs}ms): ${item.event}${detailStr}`;
          }
          return `+${item.ms}ms: ${item.event}${detailStr}`;
        })
      : [],
    timelineRaw: Array.isArray(session?.timeline) ? session.timeline.map((item) => ({ ...item })) : [],
    artworkDiagnostics: getLastArtworkDiagnostics(),
  };

  recordPlaybackDiagnosticsHistory(diag);
  lastPlaybackDiagnostics = diag;
  if (typeof window !== "undefined") {
    window.__getLastPlaybackDiagnostics = () => lastPlaybackDiagnostics;
    window.__getPlaybackDiagnosticsHistory = () => getPlaybackDiagnosticsHistory();
  }
  return diag;
}

/**
 * iOS PWA などクリップボードAPIがブロックされる環境でも確実に診断情報を取得できるよう、
 * 画面中央に全選択可能なテキストエリアを含むモーダルを表示する
 * @param {object|string} diag
 */
export function showDiagnosticsModal(diag) {
  if (typeof document === "undefined") return;
  let diagStr = "";
  try {
    diagStr = typeof diag === "string" ? diag : JSON.stringify(diag, null, 2);
  } catch (e) {
    diagStr = `{"error":"diagnostics_serialize_failed","message":${JSON.stringify(String(e?.message || e))}}`;
  }
  if (diagStr.length > 32768) {
    diagStr = diagStr.slice(0, 32768) + "\n... (truncated)";
  }

  // まずクリップボードへの書き込みを試行
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      navigator.clipboard.writeText(diagStr).catch(() => {});
    }
  } catch {}

  const wrap = document.createElement("div");
  wrap.style.display = "flex";
  wrap.style.flexDirection = "column";
  wrap.style.gap = "10px";

  const p = document.createElement("p");
  p.textContent = "以下の診断情報をコピーして共有してください（秘密情報は含まれません）：";
  p.style.margin = "0";
  p.style.fontSize = "13px";
  p.style.opacity = "0.85";
  wrap.appendChild(p);

  const ta = document.createElement("textarea");
  ta.readOnly = true;
  ta.value = diagStr;
  ta.style.width = "100%";
  ta.style.height = "160px";
  ta.style.boxSizing = "border-box";
  ta.style.background = "rgba(0, 0, 0, 0.4)";
  ta.style.color = "#fff";
  ta.style.border = "1px solid rgba(255, 255, 255, 0.25)";
  ta.style.borderRadius = "6px";
  ta.style.padding = "8px";
  ta.style.fontFamily = "monospace";
  ta.style.fontSize = "11px";
  ta.onclick = () => ta.select();
  wrap.appendChild(ta);

  openModal({
    title: "再生診断情報",
    body: wrap,
    actions: [
      {
        label: "すべて選択",
        primary: true,
        onClick: () => {
          ta.select();
          try {
            document.execCommand("copy");
            toast("コピーしました", "ok", 2000);
          } catch {
            toast("テキストを長押ししてコピーしてください", "info", 3000);
          }
          return false;
        },
      },
      {
        label: "閉じる",
        onClick: () => true,
      },
    ],
  });

  setTimeout(() => {
    try { ta.select(); } catch {}
  }, 120);
}

/**
 * 再生エラーを 5 つの主要原因に分類し、適切なユーザー向け通知メッセージを返す
 * @param {Error|object} error
 * @param {object} [context]
 * @returns {{ category: string, message: string }}
 */
export function categorizePlaybackError(error, context = {}) {
  const errStr = error ? (error.message || String(error)) : "";
  const errName = error?.name || "";
  const code = error?.code || context.mediaErrorCode || 0;

  // 1. 認証エラー
  if (/401|403|トークン|期限|認証/.test(errStr) || context.tokenExpired || context.authError) {
    return {
      category: "auth",
      message: "Google Driveとの接続が切れています。再接続してください。",
    };
  }
  // 2. Drive取得エラー
  if (/Drive|ストリームURL|ダウンロード失敗|fileId|取得/.test(errStr) || context.driveFetchError) {
    return {
      category: "drive_fetch",
      message: "Google Driveから音源を取得できませんでした。",
    };
  }
  // 3. ネットワークエラー
  if (code === 2 || errName === "NetworkError" || /network|net::|通信|タイムアウト|timeout/i.test(errStr)) {
    return {
      category: "network",
      message: "通信に失敗しました。接続を確認してください。",
    };
  }
  // 4. デコードエラー
  if (code === 3 || /decode|demux|破損/i.test(errStr)) {
    return {
      category: "decode",
      message: "音源データを読み込めませんでした。",
    };
  }
  // 5. 本当にブラウザ非対応の形式
  if (code === 4 || errName === "NotSupportedError" || /not supported|unsupported|codec/i.test(errStr)) {
    return {
      category: "unsupported",
      message: "この音源をブラウザで再生できませんでした",
    };
  }
  return {
    category: "general",
    message: "再生を開始できませんでした。もう一度お試しください",
  };
}

/**
 * Google Drive 再接続・復帰用の保留中状態
 * @type {{
 *   trackId: string,
 *   time: number,
 *   queueIndex: number,
 *   reason: string,
 *   sourcePlayAttemptId: string | null,
 *   createdAt: number,
 *   reconnectInProgress: boolean,
 *   promptShown: boolean
 * } | null}
 */
let pendingDriveResume = null;

export function getPendingDriveResume() {
  return pendingDriveResume ? { ...pendingDriveResume } : null;
}

export function clearPendingDriveResume() {
  pendingDriveResume = null;
}

export function _setPendingDriveResumeForTest(pending) {
  pendingDriveResume = pending;
}

export function _setActivePlaybackSessionForTest(session) {
  activePlaybackSession = session;
  if (session && session.playAttemptId) {
    state.currentPlayAttemptId = session.playAttemptId;
  }
}

export function _setCurrentPlayAttemptIdForTest(id) {
  state.currentPlayAttemptId = id;
}

export function _setTransitionTokenForTest(val) {
  state.transitionToken = val;
}

/**
 * オーディオ要素がアンロック用無音WAV (SILENT_AUDIO_URI) を再生中か判定
 * @param {HTMLAudioElement|null} el
 * @returns {boolean}
 */
export function isAudioElementPlayingSilentPrimer(el) {
  if (!el) return false;
  const src = el.currentSrc || el.src || "";
  if (!src) return false;
  if (src === SILENT_AUDIO_URI || src.startsWith("data:audio/wav")) {
    return true;
  }
  return false;
}

/**
 * Drive曲の実音源中継ストリームが正しく playing へ到達したか厳格に検証
 * 最低条件：
 * 1. activePlaybackSession が存在
 * 2. activePlaybackSession.sourceType === "drive_proxy_stream"
 * 3. 現在の active audio element からの playing
 * 4. currentSrc pathname === "/api/drive-stream"
 * 5. appState.currentTrack.id === activePlaybackSession.trackId
 * 6. state.currentPlayAttemptId === activePlaybackSession.playAttemptId
 * 7. activePlaybackSession.isStale !== true
 * @param {PlaybackSession|null} session
 * @param {HTMLAudioElement|null} targetEl
 * @returns {boolean}
 */
export function isDriveStreamPlaybackSuccess(session, targetEl = null) {
  if (!session) return false;
  if (session.isStale === true) return false;
  if (session.sourceType && session.sourceType !== "drive_proxy_stream") return false;

  const el = targetEl || session.activeElement || activeAudioEl || getAudioElement();
  if (!el) return false;

  // 無音WAVは実音源ではない
  if (isAudioElementPlayingSilentPrimer(el)) {
    return false;
  }

  // pathname が /api/drive-stream であること
  const curSrc = el.currentSrc || el.src || "";
  if (!curSrc) return false;
  try {
    const base = (typeof window !== "undefined" && window.location && window.location.href)
      ? window.location.href
      : "https://localhost";
    const url = new URL(curSrc, base);
    if (url.pathname !== "/api/drive-stream") {
      return false;
    }
  } catch {
    return false;
  }

  const curTrack = appState.get().currentTrack;
  const trackId = session.trackId || session.track?.id;
  if (!curTrack || !trackId || curTrack.id !== trackId) {
    return false;
  }

  if (state.currentPlayAttemptId && session.playAttemptId && state.currentPlayAttemptId !== session.playAttemptId) {
    return false;
  }

  return true;
}

/**
 * pendingDriveResume の解除条件判定
 * 解除してよいタイミング：
 * - 同じ曲 (appState.currentTrack.id === pendingDriveResume.trackId)
 * - 復帰用に作成された新 Session (activePlaybackSession.trackId === pendingDriveResume.trackId)
 * - stale ではない (activePlaybackSession.isStale !== true)
 * - 現在の active audio element から発火した playing イベント
 * - 正しい再生試行 (currentPlayAttemptId === activePlaybackSession.playAttemptId)
 * - 復帰試行時の世代情報 (transitionToken / sessionId / playAttemptId) が現在値と一致
 * - 実音源の /api/drive-stream が playing へ到達
 *
 * 解除してはいけないケース：
 * - 無音WAV (SILENT_AUDIO_URI) の playing
 * - 古い Session の playing
 * - 別曲の playing
 * - 通常のローカル曲の playing
 * - Google 認証成功時 / Proxy Session 作成成功時
 * - loadedmetadata / startTime の seek 完了時
 * - NotAllowedError
 * - 再接続キャンセル / 失敗
 * @param {Event} [event]
 * @returns {boolean}
 */
export function shouldClearPendingDriveResume(event = null) {
  if (!pendingDriveResume) return false;

  const curTrack = appState.get().currentTrack;
  if (!curTrack || curTrack.id !== pendingDriveResume.trackId) return false;

  if (!activePlaybackSession) return false;

  const sessionTrackId = activePlaybackSession.trackId || activePlaybackSession.track?.id;
  if (sessionTrackId !== pendingDriveResume.trackId) return false;

  if (activePlaybackSession.isStale === true) return false;

  const activeEl = activePlaybackSession.activeElement || activeAudioEl || getAudioElement();
  if (event && event.target && activeEl) {
    if (event.target !== activeEl && event.currentTarget !== activeEl) {
      return false;
    }
  }

  if (state.currentPlayAttemptId !== activePlaybackSession.playAttemptId) return false;

  if (pendingDriveResume.resumeTransitionToken !== undefined && pendingDriveResume.resumeTransitionToken !== null) {
    if (pendingDriveResume.resumeTransitionToken !== state.transitionToken) return false;
  }

  if (pendingDriveResume.resumeSessionId && pendingDriveResume.resumeSessionId !== activePlaybackSession.sessionId) {
    return false;
  }

  if (pendingDriveResume.resumePlayAttemptId && pendingDriveResume.resumePlayAttemptId !== activePlaybackSession.playAttemptId) {
    return false;
  }

  // ★ 要件 # 10: 無音WAV (SILENT_AUDIO_URI) では pendingDriveResume を絶対に解除しない
  if (isAudioElementPlayingSilentPrimer(activeEl)) {
    return false;
  }

  // 実音源URLが設定されている場合、/api/drive-stream であることを検証
  const curSrc = activeEl?.currentSrc || activeEl?.src || "";
  if (curSrc) {
    try {
      const base = (typeof window !== "undefined" && window.location && window.location.href)
        ? window.location.href
        : "https://localhost";
      const url = new URL(curSrc, base);
      if (url.pathname !== "/api/drive-stream") {
        return false;
      }
    } catch {
      return false;
    }
  }

  if (activePlaybackSession.sourceType && activePlaybackSession.sourceType !== "drive_proxy_stream") {
    return false;
  }

  return true;
}

/**
 * 切断時・エラー時の安全な復帰位置を決定
 * streamAudioEl.currentTime > 0 ならその値、なければ appState.currentTime > 0、無効なら 0
 * 0 <= time < duration に安全に clamp
 */
export function resolveSafeResumePosition(targetEl, track) {
  const elTime = targetEl?.currentTime;
  const stateTime = appState.get().currentTime;
  let pos = 0;
  if (typeof elTime === "number" && isFinite(elTime) && elTime > 0) {
    pos = elTime;
  } else if (typeof stateTime === "number" && isFinite(stateTime) && stateTime > 0) {
    pos = stateTime;
  }
  const dur = (track && typeof track.duration === "number" && isFinite(track.duration) && track.duration > 0)
    ? track.duration
    : (targetEl && isFinite(targetEl.duration) && targetEl.duration > 0 ? targetEl.duration : 0);
  if (dur > 0) {
    pos = Math.max(0, Math.min(pos, Math.max(0, dur - 0.1)));
  } else {
    pos = Math.max(0, pos);
  }
  return pos;
}

/**
 * Drive ストリーミングのエラーを優先順位に従って分類
 * @param {Error|object} error
 * @param {{ mediaErrorCode?: number|null, isMidTrack?: boolean }} [context]
 * @returns {{ type: string, needsReconnect: boolean, title: string, message: string }}
 */
export function classifyDriveStreamError(error, context = {}) {
  const isOnline = typeof navigator !== "undefined" ? navigator.onLine : true;
  if (!isOnline) {
    return {
      type: "offline",
      needsReconnect: false,
      title: "オフラインのため再生できません",
      message: "インターネット接続を確認してください。",
    };
  }

  const errStr = error ? (error.message || String(error)) : "";
  const code = context.mediaErrorCode || (typeof error?.code === "number" ? error.code : 0);

  // 1. 明示的なレート制限 (429)
  if (/429|rate_limited|RATE_LIMIT/i.test(errStr)) {
    return {
      type: "rate_limited",
      needsReconnect: false,
      title: "アクセス制限が発生しました",
      message: "Google Drive へのリクエストが集中しています。しばらく待ってから再開してください。",
    };
  }

  // 2. 明示的な 5xx サーバーエラー
  if (/5\d\d|STREAM_ERROR|Upstream|SERVER_ERROR/i.test(errStr)) {
    return {
      type: "drive_server_5xx",
      needsReconnect: false,
      title: "中継サーバーエラーが発生しました",
      message: "サーバーとの通信に一時的な問題が発生しました。しばらく待ってから再開してください。",
    };
  }

  // 3. タイムアウト (AbortError / timeout_aborted / proxy_session_timeout)
  // ※ token_expired や proxy_401 に誤分類させず、専用メッセージと安全な復帰待機状態へ導く
  const isTimeout = context.proxyFetchErrorCategory === "timeout_aborted" ||
    context.proxyTimedOut === true ||
    error?.name === "AbortError" ||
    error?.isProxyTimeout === true ||
    /timeout.*abort|AbortError|drive.*session.*timeout|中継セッション.*タイムアウト/i.test(errStr);
  if (isTimeout) {
    return {
      type: "proxy_session_timeout",
      needsReconnect: true,
      title: "Drive音源の準備に時間がかかっています",
      message: "Google Driveとの接続準備が完了しませんでした。再度接続すると、選択した曲から再生できます。",
    };
  }

  // 4. トークン期限切れ (有効期限チェック または 明示的エラー)
  const pub = getPublic() || {};
  const now = Date.now();
  const tokenExpiry = context.tokenExpiry || pub.gdriveTokenExpiry || 0;
  if ((tokenExpiry > 0 && now >= tokenExpiry) || /token.*expired|トークン.*期限/i.test(errStr)) {
    return {
      type: "token_expired",
      needsReconnect: true,
      title: "Drive音源の再生を続けるには接続確認が必要です",
      message: "再生位置とキューは保持されています。接続すると、この曲から再開します。",
    };
  }

  // 4. サイレントリフレッシュ失敗
  const lastSilentFailure = context.lastSilentFailure || (typeof getLastSilentRefreshFailure === "function" ? getLastSilentRefreshFailure() : null);
  if ((lastSilentFailure && (now - lastSilentFailure.at < 60000)) || /silent.*refresh.*fail/i.test(errStr)) {
    return {
      type: "silent_refresh_failed",
      needsReconnect: true,
      title: "Drive音源の再生を続けるには接続確認が必要です",
      message: "再生位置とキューは保持されています。接続すると、この曲から再開します。",
    };
  }

  // 5. Google 401 認証エラー
  if (/401|AUTH_REQUIRED|DRIVE_TOKEN_EXPIRED|認証/.test(errStr)) {
    return {
      type: "google_401",
      needsReconnect: true,
      title: "Drive音源の再生を続けるには接続確認が必要です",
      message: "再生位置とキューは保持されています。接続すると、この曲から再開します。",
    };
  }

  // 6. Cookie 欠落 / プロキシセッション失効
  if (/cookie_missing|COOKIE_REQUIRED|proxy.*session/i.test(errStr)) {
    return {
      type: "proxy_session_expired",
      needsReconnect: true,
      title: "Drive音源の再生を続けるには接続確認が必要です",
      message: "再生位置とキューは保持されています。接続すると、この曲から再開します。",
    };
  }

  // 7. 曲頭（非途中）でのデコード / 非対応フォーマットエラー
  if (!context.isMidTrack && (code === 3 || code === 4 || /decode|support/i.test(errStr))) {
    return {
      type: "decode_error",
      needsReconnect: false,
      title: "音源のデコードに失敗しました",
      message: "この音源ファイル形式はブラウザで再生できない可能性があります。",
    };
  }

  // 8. プロキシセッション準備状態チェック (途中切断時の状態確認)
  const sessionReady = typeof context.isSessionReady === "boolean"
    ? context.isSessionReady
    : (typeof isDriveStreamSessionReady === "function" ? isDriveStreamSessionReady() : true);
  if (context.isMidTrack && !sessionReady) {
    return {
      type: "proxy_session_expired",
      needsReconnect: true,
      title: "Drive音源の再生を続けるには接続確認が必要です",
      message: "再生位置とキューは保持されています。接続すると、この曲から再開します。",
    };
  }

  // 9. 不明な途中切断 (HTMLAudioElement error のみ)
  return {
    type: context.isMidTrack ? "unknown_stream_error" : "unknown_playback_error",
    needsReconnect: true,
    title: "Drive音源の再生を続けるには接続確認が必要です",
    message: "再生位置とキューは保持されています。接続を確認すると、この曲から再開できます。",
  };
}

/**
 * ユーザーの明示的な再接続アクションを実行し、同じ曲・位置から復帰
 * @returns {Promise<boolean>}
 */
export async function triggerDrivePlaybackReconnect() {
  if (!pendingDriveResume) return false;
  if (pendingDriveResume.reconnectInProgress) return false;
  pendingDriveResume.reconnectInProgress = true;

  try {
    const curTrack = appState.get().currentTrack || state.queue[pendingDriveResume.queueIndex];
    const { promptDriveReconnectModal, ensureDriveStreamSession, isDriveStreamSessionReady } = await import("../gdrive/drive-service.js");

    const token = await promptDriveReconnectModal({
      track: curTrack,
      reason: pendingDriveResume.reason,
      title: "Drive音源の再生を続けるには接続確認が必要です",
      bodyText: "再生位置とキューは保持されています。接続すると、この曲から再開します。",
    });

    if (!token) {
      pendingDriveResume.reconnectInProgress = false;
      return false;
    }

    // 明示的な再接続時はメモリ上のセッションキャッシュを信用せず、
    // HttpOnly Cookie を確実に再発行する（Cookie 消失による無限再接続ループ防止）
    const sessionReady = await ensureDriveStreamSession(token, { force: true, timeoutMs: 5000 });

    if (!sessionReady) {
      toast("Drive 中継セッションの確立に失敗しました", "err");
      pendingDriveResume.reconnectInProgress = false;
      return false;
    }

    const resumeTrackId = pendingDriveResume.trackId;
    const resumeTime = pendingDriveResume.time;
    const resumeQueueIndex = pendingDriveResume.queueIndex;

    const track = state.queue.find((t) => t.id === resumeTrackId) || curTrack;
    if (!track) {
      pendingDriveResume.reconnectInProgress = false;
      return false;
    }

    state.queueIndex = resumeQueueIndex;
    appState.set({ queueIndex: resumeQueueIndex });

    pendingDriveResume.reconnectInProgress = false;

    // loadAndPlay は内部で beginPlaybackSession を呼び新 Session を生成
    await loadAndPlay(track, { startTime: resumeTime });

    return true;
  } catch (err) {
    console.warn("[audio-engine] Drive 復帰処理失敗:", err);
    if (pendingDriveResume) pendingDriveResume.reconnectInProgress = false;
    return false;
  }
}

const UNCACHED_STREAM_TOAST_KEY = "music_player_uncached_fast_stream_notified";
function notifyUncachedFastStreamOnce() {
  try {
    if (typeof sessionStorage !== "undefined") {
      if (sessionStorage.getItem(UNCACHED_STREAM_TOAST_KEY)) return;
      sessionStorage.setItem(UNCACHED_STREAM_TOAST_KEY, "1");
    }
  } catch {}
  try {
    toast("未キャッシュ曲のため高速再生中です。EQ・キー変更は次回再生から適用されます。", "info", 4000);
  } catch {}
}

let activeBackgroundCacheController = null;
let activeBackgroundCacheTrackId = null;
const backgroundCacheDoneCallbacks = new Map(); // trackId -> Set<fn>（完了時通知）

function abortActiveBackgroundCache(exceptTrackId = null) {
  // 再生開始する曲自身のキャッシュ取得は中断しない（次曲先行キャッシュの継続）
  if (exceptTrackId && activeBackgroundCacheTrackId === exceptTrackId) return;
  if (activeBackgroundCacheController) {
    try { activeBackgroundCacheController.abort(); } catch {}
    activeBackgroundCacheController = null;
    activeBackgroundCacheTrackId = null;
  }
}

/**
 * 現在プロキシストリーミング再生中の音声要素が、裏でフルダウンロード（50MB+ FLAC 等）を
 * 走らせても音切れしないだけの十分な先行バッファを確保できているか判定する。
 */
export function isStreamBufferHealthyForBgCache(el = null, session = null) {
  const activeSess = session || activePlaybackSession;
  if (!activeSess || activeSess.sourceType !== "drive_proxy_stream") return true;
  if (state.isWaitingOrStalled || state.transitioning) return false;
  const targetEl = el || streamAudioEl;
  if (!targetEl || targetEl.paused || targetEl.ended) return false;
  if (typeof targetEl.readyState === "number" && targetEl.readyState < 3) return false;
  const cur = (typeof targetEl.currentTime === "number" && isFinite(targetEl.currentTime)) ? targetEl.currentTime : 0;
  const dur = (typeof targetEl.duration === "number" && isFinite(targetEl.duration) && targetEl.duration > 0) ? targetEl.duration : 0;
  const buf = targetEl.buffered;
  if (!buf || typeof buf.length !== "number" || buf.length === 0) return false;
  let aheadSec = 0;
  let maxEnd = 0;
  for (let i = 0; i < buf.length; i++) {
    try {
      const s = buf.start(i);
      const e = buf.end(i);
      if (e > maxEnd) maxEnd = e;
      if (cur >= s - 1 && cur <= e + 0.5) {
        aheadSec = Math.max(aheadSec, e - cur);
      }
    } catch {}
  }
  // 曲末尾付近までバッファ完了しているか、現在位置より 25 秒以上先行バッファ済みなら安全
  if (dur > 0 && maxEnd >= dur - 5) return true;
  return aheadSec >= 25;
}

function startBackgroundDriveCache(trackId, t0, onDone = null) {
  if (!trackId || typeof trackId !== "string" || !trackId.startsWith("gd-")) return;
  if (onDone) {
    if (!backgroundCacheDoneCallbacks.has(trackId)) backgroundCacheDoneCallbacks.set(trackId, new Set());
    backgroundCacheDoneCallbacks.get(trackId).add(onDone);
  }
  if (activeBackgroundCacheTrackId === trackId) return;
  activeBackgroundCacheTrackId = trackId;
  const controller = new AbortController();
  activeBackgroundCacheController = controller;
  logPerfMark(trackId, "background_cache_started", t0);

  // プロキシストリーミング再生中に裏で 50MB+ の FLAC フルダウンロードが同時に走ると
  // モバイル回線・IDB I/O を奪い合い音がプツプツ途切れる。
  // 再生開始直後は回線を 100% ストリーミングへ譲り、十分な先行バッファ (25秒以上または曲末まで)
  // が確保されてからバックグラウンドキャッシュを開始する。
  const isProxyStreamingNow = activePlaybackSession?.sourceType === "drive_proxy_stream";
  const isStreamingSameTrack = isProxyStreamingNow && appState.get().currentTrack?.id === trackId;

  const sleepAbortable = (ms) => new Promise((resolve) => {
    if (controller.signal.aborted) { resolve(); return; }
    const timer = setTimeout(() => {
      controller.signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (typeof timer?.unref === "function") timer.unref();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    controller.signal.addEventListener("abort", onAbort, { once: true });
  });

  const waitForSafeBandwidth = async () => {
    if (!isProxyStreamingNow) return;
    // 同曲は最低 8 秒、次曲先行でも最低 4 秒は立ち上がり帯域を保護
    await sleepAbortable(isStreamingSameTrack ? 8000 : 4000);
    const deadline = Date.now() + 45000;
    while (!controller.signal.aborted && Date.now() < deadline) {
      if (isStreamBufferHealthyForBgCache()) return;
      await sleepAbortable(2000);
    }
  };

  waitForSafeBandwidth()
    .then(() => {
      if (controller.signal.aborted) return;
      return cacheDriveTrackInBackground(trackId, { signal: controller.signal });
    })
    .then(() => {
      if (!controller.signal.aborted) {
        logPerfMark(trackId, "background_cache_completed", t0);
        const cbs = backgroundCacheDoneCallbacks.get(trackId);
        if (cbs) {
          backgroundCacheDoneCallbacks.delete(trackId);
          for (const cb of cbs) { try { cb(trackId); } catch {} }
        }
        // ★ 重要: 再生中の audioEl.src は絶対に途中で Blob URL に差し替えない！
        // 音途切れ・位置飛び・Last.fm二重送信・ギャップレス破損を防止。
        // 次回再生時から自動的に IndexedDB キャッシュ (Blob URL) が使われる。
      }
    })
    .catch((e) => {
      if (e?.name !== "AbortError") {
        console.warn("[audio-engine] バックグラウンドDriveキャッシュエラー:", e);
      }
    })
    .finally(() => {
      if (controller.signal.aborted) {
        backgroundCacheDoneCallbacks.delete(trackId);
      }
      if (activeBackgroundCacheController === controller) {
        activeBackgroundCacheController = null;
        activeBackgroundCacheTrackId = null;
      }
    });
}

let mainAudioEl = typeof document !== "undefined" ? document.getElementById("audio-el") : null;
if (!mainAudioEl && typeof document !== "undefined") {
  // index.html の <audio id="audio-el"> は iOS バックグラウンド再生の生命線で
  // あり、これが無い場合は他の全機能が動かない。警告ではなく throw して
  // 起動シーケンス全体を中断し、ユーザに明示的に異常を伝える。
  // (app.js の main().catch() で起動失敗トーストが表示される)
  throw new Error("audio-el 要素が DOM に存在しません。index.html を確認してください。");
}

let streamAudioEl = typeof document !== "undefined" ? document.getElementById("stream-audio-el") : null;
if (!streamAudioEl && typeof document !== "undefined" && typeof document.createElement === "function") {
  try {
    streamAudioEl = document.createElement("audio");
    streamAudioEl.id = "stream-audio-el";
    streamAudioEl.preload = "auto";
    streamAudioEl.setAttribute("playsinline", "");
    if (document.body) {
      document.body.appendChild(streamAudioEl);
    }
  } catch {}
}

let activeAudioEl = mainAudioEl;
let audioEl = activeAudioEl;

let pendingPlaybackState = null;

export function getPendingPlayback() {
  return pendingPlaybackState ? { ...pendingPlaybackState } : null;
}

export function clearPendingPlayback() {
  pendingPlaybackState = null;
}

export function setPendingPlayback(track, queue = [], queueIndex = -1, originalRoute = null) {
  pendingPlaybackState = {
    pendingTrackId: track?.id || null,
    pendingQueue: (queue || []).map((t) => (typeof t === "string" ? t : t?.id || null)).filter(Boolean),
    pendingQueueIndex: queueIndex,
    originalRoute: originalRoute || (typeof window !== "undefined" ? window.location.hash : ""),
    retryOnAuthSuccess: true,
  };
}

let sessionCounter = 0;

/**
 * 1回の再生セッション（曲の決定から再生・終了まで）のライフサイクルを一元追跡するクラス
 */
export class PlaybackSession {
  constructor({ track, queueIndex, startTime = 0 }) {
    this.sessionId = `sess-${Date.now()}-${++sessionCounter}`;
    this.playAttemptId = `att-${Date.now()}-${++playAttemptCounter}`;
    this.track = track;
    this.trackId = track?.id || null;
    this.queueIndex = queueIndex;
    this.startTime = startTime;
    this.activeElement = null; // mainAudioEl or streamAudioEl
    this.sourceType = "none";  // "memory_blob", "prewarm_cache", "cached_blob", "drive_stream", "drive_proxy_stream", "direct_url"
    this.isDrive = isDriveTrack(track);
    this.isCached = false;
    this.requestedKeyShift = (track && typeof track.keyShift === "number" && !isNaN(track.keyShift)) ? track.keyShift : 0;
    this.appliedKeyShift = 0;
    this.playbackStatus = "loading";
    this.startedAt = Date.now();
    this.playingAt = 0;
    this.endedHandled = false;
    this.nextTransitionStarted = false;
    this.abortController = new AbortController();
    this.bgCacheController = null;
    this.watchdogId = null;
    this.silenceCheckTimer = null;
    this.silenceSampleInterval = null;
    this.silenceSamples = [];
    this.hasRecoveredSilence = false;
    this.t0 = (typeof performance !== "undefined" && typeof performance.now === "function") ? performance.now() : Date.now();
    this.timeline = [{ event: "session_created", ms: 0 }];
    this.lastDiagPerfAt = this.t0;
    this.lastDiagWallAt = Date.now();
    this.lastMediaSessionAction = null;
    this.lastPlayPromiseResult = null;
    this.lastPlayRejectInfo = null;
    this.playingEventReceived = false;
    this.waitingForExternalPlaying = false;
    this.pendingExternalResume = false;
    this.externalResumeAttemptedOnVisible = false;
    this.nearEndCheckPos = null;
    this.nearEndCheckAt = null;
    this.objectUrl = null;
    this.isStale = false;
  }

  destroy() {
    this.isStale = true;
    this.pendingExternalResume = false;
    this.waitingForExternalPlaying = false;
    if (this.watchdogId) {
      clearTimeout(this.watchdogId);
      this.watchdogId = null;
    }
    if (this.silenceCheckTimer) {
      clearTimeout(this.silenceCheckTimer);
      this.silenceCheckTimer = null;
    }
    if (this.silenceSampleInterval) {
      clearInterval(this.silenceSampleInterval);
      this.silenceSampleInterval = null;
    }
    if (this.abortController) {
      try { this.abortController.abort(); } catch {}
    }
    if (this.bgCacheController) {
      try { this.bgCacheController.abort(); } catch {}
    }
    if (this.objectUrl && this.objectUrl.startsWith("blob:")) {
      try { URL.revokeObjectURL(this.objectUrl); } catch {}
      this.objectUrl = null;
    }
  }
}

let activePlaybackSession = null;

export function getCurrentPlaybackSession() {
  return activePlaybackSession;
}

/**
 * 無音監視タイマーのみを安全に解除（pause 時にセッションを破棄せずタイマーだけ止める）
 * @param {PlaybackSession|null} [session]
 */
function clearSilenceTimers(session = activePlaybackSession) {
  if (!session) return;
  if (session.silenceCheckTimer) {
    clearTimeout(session.silenceCheckTimer);
    session.silenceCheckTimer = null;
  }
  if (session.silenceSampleInterval) {
    clearInterval(session.silenceSampleInterval);
    session.silenceSampleInterval = null;
  }
}

/**
 * 新しいセッションを開始し、前セッションのタイマーや非同期処理、ピッチシフター状態を完全に破棄する
 */
export function beginPlaybackSession(track, queueIndex, startTime = 0) {
  if (activePlaybackSession) {
    activePlaybackSession.destroy();
  }
  state.externalPlayInFlight = false;
  state.externalPlayInFlightAt = 0;
  state.playAttemptRetryCount = 0;
  clearPendingExternalResume();
  // ★ 前曲のピッチシフター（バッファ・半音値）を必ず即時リセット
  try { resetPitchShifter(); } catch {}

  activePlaybackSession = new PlaybackSession({ track, queueIndex, startTime });
  state.currentPlayAttemptId = activePlaybackSession.playAttemptId;
  state.currentPlayAttemptStartTime = (typeof performance !== "undefined" && typeof performance.now === "function") ? performance.now() : Date.now();
  return activePlaybackSession;
}

const SILENCE_RMS_THRESHOLD = 1e-5; // -100 dB 以下（デジタル無音相当）
const SILENCE_SAMPLES_REQUIRED = 4; // 連続4回無音で判定

/**
 * 安全な無音監視と自動復旧スケジューラ
 * 誤検知（曲頭無音、フェードイン、極小音量、バッファリング、一時停止）を完全排除
 * @param {PlaybackSession} session
 */
function scheduleSilenceCheck(session) {
  if (!session || session.isStale || session.hasRecoveredSilence) return;
  if (session.activeElement !== mainAudioEl) return; // stream-audio-el は対象外

  const pub = getPublic() || {};
  const needsWebAudio = !!pub.enableAudioEffects || session.requestedKeyShift !== 0;
  if (!needsWebAudio) return; // Web Audio 接続経路でなければ対象外

  if (session.silenceCheckTimer) {
    clearTimeout(session.silenceCheckTimer);
    session.silenceCheckTimer = null;
  }
  if (session.silenceSampleInterval) {
    clearInterval(session.silenceSampleInterval);
    session.silenceSampleInterval = null;
  }

  // 1. 曲頭の意図的な無音（イントロ無音、10秒フェードイン等）を排除するため、
  //    再生開始直後はサンプリングせず、3.5秒後に第1段階（進捗確認）を実行。
  session.silenceCheckTimer = setTimeout(() => {
    if (session.isStale || session !== activePlaybackSession) return;
    const curAudio = getAudioElement();
    if (!curAudio || curAudio !== mainAudioEl || curAudio.paused) return;
    if (curAudio.volume <= 0 || curAudio.muted) return;
    if (curAudio.readyState < 3) return; // HAVE_FUTURE_DATA (3) 未満は除外
    if (state.isWaitingOrStalled) return; // バッファリング中は除外
    if (curAudio.currentTime < 2.5) return; // 曲頭無音誤検知防止

    const t0Pos = curAudio.currentTime;

    // 2. 「時間が継続して進んでいるか」を確認（1.2秒後に比較）
    session.silenceCheckTimer = setTimeout(() => {
      if (session.isStale || session !== activePlaybackSession) return;
      const curAudioAfter = getAudioElement();
      if (!curAudioAfter || curAudioAfter !== mainAudioEl || curAudioAfter.paused) return;
      if (curAudioAfter.volume <= 0 || curAudioAfter.muted) return;
      if (curAudioAfter.readyState < 3 || state.isWaitingOrStalled) return;

      const progress = curAudioAfter.currentTime - t0Pos;
      // 時間が進んでいないなら（バッファ遅延等）、Web Audio の無音スタックではない
      if (progress < 0.8) return;

      // 3. RMS 連続サンプリング開始 (400ms間隔で4回測定)
      session.silenceSamples = [];
      session.silenceSampleInterval = setInterval(() => {
        if (session.isStale || session !== activePlaybackSession) {
          clearInterval(session.silenceSampleInterval);
          session.silenceSampleInterval = null;
          return;
        }
        const a = getAudioElement();
        if (!a || a !== mainAudioEl || a.paused || a.muted || a.volume <= 0 || a.readyState < 3 || state.isWaitingOrStalled) {
          clearInterval(session.silenceSampleInterval);
          session.silenceSampleInterval = null;
          return;
        }

        const rms = getOutputRms();
        if (rms < 0) return;

        // フェードインや微小音量（アンビエント等）が検出されたら即座に正常判定で終了
        if (rms >= SILENCE_RMS_THRESHOLD) {
          clearInterval(session.silenceSampleInterval);
          session.silenceSampleInterval = null;
          session.silenceSamples = [];
          return;
        }

        session.silenceSamples.push(rms);
        if (session.silenceSamples.length >= SILENCE_SAMPLES_REQUIRED) {
          clearInterval(session.silenceSampleInterval);
          session.silenceSampleInterval = null;

          // ★ 4回すべて無音閾値未満かつ時間が進んでいる → Web Audio 出力スタックと確定
          // ただしバックグラウンド中 (document.hidden) は User Gesture が無いため自動 play() 復旧を控え、
          // フォアグラウンド復帰時または手動操作に委ねる（バックグラウンド再生強制停止防止）
          if (typeof document !== "undefined" && document.hidden) {
            return;
          }
          if (!session.hasRecoveredSilence) {
            session.hasRecoveredSilence = true;
            console.warn(`[audio-engine] Web Audio 無音状態を確定検知（連続${SILENCE_SAMPLES_REQUIRED}回 RMS < ${SILENCE_RMS_THRESHOLD}）。自動復旧を実行 (1/1):`, session.trackId);
            try {
              // 1. 再生を一旦停止
              a.pause();
              const curPos = a.currentTime;
              // 2. AudioContextはcloseせず、既存sourceを再利用してグラフを安全に再結線
              recoverAudioGraph(mainAudioEl, { keyShift: session.appliedKeyShift });
              a.currentTime = curPos;
              a.playbackRate = getEffectivePlaybackRate();
              applyTrackVolume(a, session.track);
              const p = a.play();
              if (p && typeof p.catch === "function") {
                p.catch((recErr) => {
                  handleSilenceRecoveryFailure(session, recErr);
                });
              }
              toast("音声出力を再接続しました", "info", 2500);
            } catch (recErr) {
              handleSilenceRecoveryFailure(session, recErr);
            }
          }
        }
      }, 400);
    }, 1200);
  }, 3500);
}

/**
 * 無音自動復旧失敗時の安全な保守的フォールバック
 * @param {PlaybackSession} session
 * @param {Error} err
 */
function handleSilenceRecoveryFailure(session, err) {
  console.warn("[audio-engine] 無音自動復旧失敗:", err);
  if (session) {
    session.playbackStatus = "error";
  }
  appState.set({ isPlaying: false, playbackStatus: "error", loadingTrackId: null });
  if (mainAudioEl) {
    try { mainAudioEl.pause(); } catch (_) {}
  }
  promptAudioReconnectAction(session);
}

/**
 * ユーザーへ手動再接続アクション（ボタン）を提示
 * @param {PlaybackSession} [session]
 */
export function promptAudioReconnectAction(session) {
  if (typeof document === "undefined") {
    toast("音声が途切れました。再接続してください。", "err", 5000);
    return;
  }
  const root = document.getElementById("toast-root");
  if (!root) {
    toast("音声が途切れました。再接続してください。", "err", 5000);
    return;
  }
  const el = document.createElement("div");
  el.className = "toast is-err";
  el.style.display = "flex";
  el.style.alignItems = "center";
  el.style.gap = "8px";

  const span = document.createElement("span");
  span.textContent = "音声が途切れました";
  el.appendChild(span);

  const btn = document.createElement("button");
  btn.textContent = "再接続";
  btn.className = "btn btn-sm btn-primary";
  btn.style.marginLeft = "8px";
  btn.style.padding = "2px 8px";
  btn.style.fontSize = "12px";
  btn.onclick = async (e) => {
    e.stopPropagation();
    el.remove();
    await reconnectAudioGraphManually();
  };
  el.appendChild(btn);

  root.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transition = "opacity 0.2s";
    setTimeout(() => el.remove(), 220);
  }, 8000);
}

/**
 * ユーザー操作 (User Gesture) 内で手動再接続を実行
 * @returns {Promise<boolean>}
 */
export async function reconnectAudioGraphManually() {
  const session = activePlaybackSession;
  const curAudio = getAudioElement() || mainAudioEl;
  if (!curAudio) return false;

  try {
    await resumeEqContext();
    const curPos = curAudio.currentTime;
    // AudioContextはcloseせず、既存sourceを再利用してグラフのみ再結線
    recoverAudioGraph(curAudio, { keyShift: session?.appliedKeyShift ?? 0 });
    curAudio.currentTime = curPos;
    curAudio.playbackRate = getEffectivePlaybackRate();
    if (session?.track) {
      applyTrackVolume(curAudio, session.track);
    }
    await curAudio.play();
    if (session) {
      session.playbackStatus = "playing";
      session.playingAt = Date.now();
    }
    appState.set({ isPlaying: true, playbackStatus: "playing", loadingTrackId: null });
    toast("音声出力を再接続しました", "ok", 2500);
    return true;
  } catch (err) {
    console.warn("[audio-engine] 手動再接続失敗:", err);
    if (session) session.playbackStatus = "error";
    appState.set({ isPlaying: false, playbackStatus: "error", loadingTrackId: null });
    toast("音声の初期化に失敗しました。ページを再読み込みしてください。", "err", 5000);
    return false;
  }
}

export function getMainAudioElement() { return mainAudioEl; }
export function getStreamAudioElement() { return streamAudioEl; }

/**
 * テスト専用: mainAudioEl / streamAudioEl の注入とリスナー登録
 * @param {object} mockMain
 * @param {object} mockStream
 */
export function _setAudioElementsForTest(mockMain, mockStream) {
  mainAudioEl = mockMain;
  streamAudioEl = mockStream;
  activeAudioEl = mockMain;
  audioEl = mockMain;
  if (mockMain) attachElementListeners(mockMain);
  if (mockStream) attachElementListeners(mockStream);
}

/**
 * アクティブな再生要素を切り替え、待機側要素を確実に停止・消音する（排他制御）
 * @param {HTMLAudioElement} targetEl
 * @returns {HTMLAudioElement}
 */
function setActiveAudioElement(targetEl) {
  if (!targetEl) targetEl = mainAudioEl;
  if (targetEl !== mainAudioEl && targetEl !== streamAudioEl) {
    targetEl = mainAudioEl;
  }
  const standbyEl = targetEl === mainAudioEl ? streamAudioEl : mainAudioEl;
  if (standbyEl) {
    try { standbyEl.pause(); } catch {}
    try { standbyEl.removeAttribute("src"); } catch {}
    try { standbyEl.currentTime = 0; } catch {}
    try { standbyEl.load(); } catch {} // 待機側要素のネットワーク通信・デコーダを確実に中止
  }
  activeAudioEl = targetEl;
  audioEl = activeAudioEl;
  return activeAudioEl;
}

/**
 * 相対URLやパスを完全修飾絶対URLに変換する（iOS MediaSession / ロック画面用）
 * @param {string} url
 * @returns {string}
 */
export function toAbsoluteUrl(url) {
  if (!url || typeof url !== "string") return "";
  if (url.startsWith("data:") || url.startsWith("blob:") || url.startsWith("http://") || url.startsWith("https://")) {
    return url;
  }
  if (typeof window !== "undefined" && window.location) {
    try {
      return new URL(url, window.location.href).href;
    } catch (_) {}
  }
  return url;
}

/**
 * 再生パフォーマンス計測 & 再生イベント詳細ログ用ヘルパー
 */
function isPerfDebugEnabled() {
  try {
    if (typeof localStorage !== "undefined" && localStorage.getItem("debug_audio_perf") === "true") {
      return true;
    }
  } catch (_) {}
  return false;
}

let playAttemptCounter = 0;

/**
 * 再生イベントの詳細ログを記録（セキュリティ配慮: トークン・フルURL等は一切出力しない）
 */
function logPlaybackEvent(event, { targetEl = activeAudioEl, track = null, attemptId = null, error = null, playPromiseResult = null, extra = null } = {}) {
  // ★ パフォーマンス最優先: デバッグフラグ (debug_audio_perf) が false かつエラーでなければ即時リターンし、
  //   毎フレーム・毎秒の大量イベント (timeupdate/progress 等) によるオブジェクト生成・文字列フォーマット負荷を完全根絶
  if (!error && !isPerfDebugEnabled()) return;

  const currentAttemptId = attemptId || state.currentPlayAttemptId || "none";
  const curTrack = track || appState.get().currentTrack;
  const trackId = curTrack?.id || "none";
  const element = targetEl === streamAudioEl ? "streamAudioEl" : (targetEl === mainAudioEl ? "mainAudioEl" : "unknown");
  const elapsedMs = state.currentPlayAttemptStartTime ? (performance.now() - state.currentPlayAttemptStartTime).toFixed(1) : "0.0";
  const readyState = targetEl?.readyState ?? -1;
  const networkState = targetEl?.networkState ?? -1;
  const paused = targetEl?.paused ?? true;
  const hasSrc = !!(targetEl?.src);
  let srcType = "none";
  if (hasSrc) {
    if (targetEl.src.startsWith("blob:")) srcType = "blob_url";
    else if (targetEl.src.startsWith("data:")) srcType = "data_url";
    else if (targetEl.src.includes("googleapis.com")) srcType = "drive_stream";
    else srcType = "other_url";
  }
  const isCached = !trackId ? false : (!trackId.startsWith("gd-") || (state.isDirectStream === false));
  let tokenExpiryState = "not_drive";
  if (trackId && typeof trackId === "string" && trackId.startsWith("gd-")) {
    tokenExpiryState = "checked";
  }
  const errorStr = error ? (error.name ? `${error.name}: ${error.message || ""}` : String(error)) : null;

  if (isPerfDebugEnabled() || error) {
    console.log(
      `[AudioPlayback] [${event}] attempt=${currentAttemptId} track=${trackId} el=${element} +${elapsedMs}ms ` +
      `ready=${readyState} net=${networkState} paused=${paused} hasSrc=${hasSrc} src=${srcType} ` +
      `cached=${isCached} tokenState=${tokenExpiryState}` +
      (errorStr ? ` err=${errorStr}` : "") +
      (playPromiseResult ? ` promise=${playPromiseResult}` : "") +
      (extra ? ` extra=${JSON.stringify(extra)}` : "")
    );
  }
}

function logPerfMark(trackId, markName, startTime) {
  if (activePlaybackSession && Array.isArray(activePlaybackSession.timeline)) {
    const t0 = startTime || activePlaybackSession.t0;
    const now = (typeof performance !== "undefined" && typeof performance.now === "function") ? performance.now() : Date.now();
    const ms = Math.max(0, Math.round(now - t0));
    activePlaybackSession.lastDiagPerfAt = now;
    activePlaybackSession.lastDiagWallAt = Date.now();
    activePlaybackSession.timeline.push({ event: markName, ms });
  }
  if (!isPerfDebugEnabled()) return;
  const elapsed = startTime ? (performance.now() - startTime).toFixed(1) : "0.0";
  console.log(`[AudioPerf] [${trackId}] ${markName}: +${elapsed}ms`);
}

/**
 * MediaSession / Visibility 診断イベントを PlaybackSession タイムラインへ記録
 * （tap 起点ではなく MediaSession 操作時刻と前イベントからの経過時間を記録）
 * @param {string} eventName
 * @param {string|object|null} [detail]
 */
function recordSessionDiagEvent(eventName, detail = null) {
  const session = activePlaybackSession;
  if (!session || !Array.isArray(session.timeline)) return;
  const nowPerf = (typeof performance !== "undefined" && typeof performance.now === "function")
    ? performance.now()
    : Date.now();
  const nowWall = Date.now();
  const isoTime = new Date(nowWall).toISOString();
  const deltaMs = typeof session.lastDiagPerfAt === "number"
    ? Math.max(0, Math.round(nowPerf - session.lastDiagPerfAt))
    : 0;
  session.lastDiagPerfAt = nowPerf;
  session.lastDiagWallAt = nowWall;

  const entry = {
    event: eventName,
    at: isoTime,
    timestamp: nowWall,
    deltaMs,
    ms: Math.max(0, Math.round(nowPerf - session.t0)),
  };
  if (detail !== null && detail !== undefined && detail !== "") {
    entry.detail = detail;
  }
  session.timeline.push(entry);
}

function markPendingExternalResume(session = activePlaybackSession) {
  if (!session || session.isStale) return;
  session.pendingExternalResume = true;
  state.pendingExternalResume = true;
  state.pendingExternalResumeSessionId = session.sessionId;
}

function clearPendingExternalResume() {
  state.pendingExternalResume = false;
  state.pendingExternalResumeSessionId = null;
  if (activePlaybackSession) {
    activePlaybackSession.pendingExternalResume = false;
  }
}

/**
 * visible 復帰時も User Gesture が必要な場合に「再生を再開」ボタンを提示
 */
export function promptExternalResumeAction() {
  try {
    toast("バックグラウンドからの再開にはタップが必要です", "info", 8000, {
      label: "再生を再開",
      onClick: () => {
        executePlay({ fromUserGesture: true }).catch(() => {});
      },
    });
  } catch {}
}

// primeAudioElement の play() プロミス追跡用（AbortError 防止）
let primePromise = null;

// 内部状態
const state = {
  userVolume: 1.0,        // ユーザー設定音量 (0.0〜1.0)
  currentObjectUrl: null,
  isDirectStream: false,  // 現在再生中の URL が Google Drive HTTP Range などのストリーミング URL かどうか
  streamFallbackInProgress: false, // ストリーミング失敗時の Blob ダウンロードフォールバック処理中フラグ
  currentPlayAttemptId: null,      // 現在の再生試行固有ID (stale イベント・競合防止)
  currentPlayAttemptStartTime: 0,  // 現在の再生試行開始 timestamp (performance.now())
  playAttemptRetryCount: 0,        // 現在の再生試行のタイムアウト再試行回数 (最大1回)
  playingWatchdogTimer: null,      // play() 後の playing 未到達監視タイマー (10秒)
  pendingExternalResume: false,    // アプリ外再開がバックグラウンド制約で失敗し visible 復帰待ちかどうか
  pendingExternalResumeSessionId: null, // 保留中の外部再開対象 sessionId
  externalPlayInFlight: false,     // executePlay 実行中排他フラグ
  // ※ artwork URL は artwork-cache モジュールが ID 単位で管理する。
  //   ここで個別に保持・revoke すると iOS ロック画面と競合するため持たない。
  sessionStartedAt: 0,
  sessionPlayed: 0,
  lastTickAt: 0,
  queue: [],
  queueIndex: -1,
  origQueue: null,
  onScrobble: null,
  onNowPlaying: null,
  // 再生セッション固有ID（べき等キー）と二重Scrobble防止用同期フラグ
  playSessionId: null,
  hasScrobbledSession: false,
  // 「ユーザが明示的に pause した」フラグ。
  // visibility 復帰時の自動 resume 抑止に使う
  userPausedExplicitly: false,
  // mediaSession.setPositionState スロットリング用
  lastPositionUpdateAt: 0,
  // 再開ウォッチドッグのタイマ ID。
  // リモート(ロック画面/イヤホン)やアプリ内の「再開」で play() を要求した後、
  // 実際に再生が進んだかを 1 秒後に確認し、進んでいなければ自動で再試行する。
  // (iOS コールドスタート時の「1 回目の再開だけ失敗する」既知挙動への対策)
  resumeWatchdogTimer: null,
  resumeWatchdogInnerTimer: null,
  // 「loadAndPlay / playPreloadedSync の最中」フラグ。
  // 遷移中に発火する pause/timeupdate 由来の setPositionState や
  // playbackState="paused" の誤通知 (iOS 無音化原因) を抑止する。
  transitioning: false,
  // transitioning の世代トークン。曲遷移が短時間に複数回起きたとき
  // (ロック画面「次へ」連打 / ended と「次へ」がほぼ同時 など)、古い遷移の
  // play promise 解決やタイムアウトが「新しい遷移の最中」に transitioning を
  // false へ戻してしまうと、その隙に遅延 pause が playbackState="paused" を
  // iOS に送り 2 曲目以降が無音になる。各遷移は自分のトークンを保持し、
  // 自分が最新世代のときだけ transitioning を解除する。
  transitionToken: 0,
  // 連続スキップ回数。読み込めない・再生できない曲が現れた場合、
  // 自動的に次の曲に進む（プレイリスト・シャッフル再生中に 1 曲のロード失敗で
  // 全体が停止しないように）。
  // ただし全曲読み込めない異常状態で無限ループしないよう、上限で停止する。
  consecutiveSkips: 0,

  // === 次曲プリロード（iOS バックグラウンド自動遷移の生命線） ===
  //   現在の曲が再生開始したら、すぐに「次に再生される曲」の blob を取得して
  //   object URL を作り、ここに保持しておく。
  //   ended で次曲へ移る際、await getBlob() / await waitForLoadedMetadata() を
  //   経由せず、同期的に audioEl.src = preloadUrl → audioEl.play() できる。
  //   これにより iOS Safari が「音声停止 → JS suspend / audio session 解放」を
  //   行う前に次曲の再生を開始でき、画面オフのまま確実に次曲へ切り替わる。
  preloadTrackId: null,   // プリロード済みトラックの id
  preloadUrl: null,       // プリロード済み object URL（未使用なら revoke 対象）
  preloadToken: 0,        // プリロード要求の世代カウンタ（in-flight の stale 破棄用）
  preloadingId: null,     // 現在 getBlob 取得中のトラック id（二重取得防止）
  preloadMissId: null,    // 次曲プリロードで blob が無かったトラック id（再確認スロットリング用）
  preloadMissAt: 0,       // 上記ミスの記録時刻 (ms)
  lastSessionSaveAt: 0,   // 再生セッション状態の localStorage 自動保存スロットリング用
  isWaitingOrStalled: false, // バッファリング中または stall 状態
  isSeeking: false,          // シーク操作中フラグ
  prematureEndRecoveryTrackId: null, // 途中切断 ended からの自動復帰対象トラックID
  prematureEndRecoveryCount: 0,      // 同一トラックの途中切断 ended 自動復帰試行回数
  cachedBlobRecoveryTrackId: null,   // cached_blob 再生エラー (code 3/4) 自己修復対象トラックID
  cachedBlobRecoveryStage: 0,        // 0=未試行, 1=IDB再読込+MIME補正済, 2=破損キャッシュ破棄→Drive再取得済
  externalPlayInFlightAt: 0,         // executePlay 実行開始タイムスタンプ（デッドロック解除判定用）
  stallRecoveryTrackId: null,        // 再生中ストール/無音フリーズ復帰対象トラックID
  stallRecoveryCount: 0,             // 同一トラックのストール復帰試行回数
  internalResumeRetryPause: false,   // armResumeWatchdog の内部 pause->play 再試行中フラグ
};

// スリープタイマー管理 (オフ / 15分 / 30分 / 60分 / 曲終了時)
let sleepTimerId = null;
let sleepTimerTargetTime = 0;
let sleepTimerMode = "off";

// Pre-warm（先行事前取得）インメモリキャッシュ (最大30曲のLRU)
const prewarmCache = new Map();
const MAX_PREWARM_ENTRIES = 30;

function trimPrewarmCache() {
  const maxEntries = isAppleDevice() ? 5 : MAX_PREWARM_ENTRIES;
  while (prewarmCache.size > maxEntries) {
    const oldestKey = prewarmCache.keys().next().value;
    const e = prewarmCache.get(oldestKey);
    if (e && e.objectUrl) {
      if (e.objectUrl !== state.currentObjectUrl && e.objectUrl !== state.preloadUrl) {
        try { URL.revokeObjectURL(e.objectUrl); } catch {}
      }
    }
    prewarmCache.delete(oldestKey);
  }
}

/**
 * ユーザーが曲をタップ（pointerdown / touchstart）した瞬間に
 * 先行して Blob 取得 / Object URL 生成を開始する
 * @param {string} trackId
 * @param {{ onlyIfCached?: boolean }} [options]
 */
export function prewarmTrack(trackId, { onlyIfCached = false } = {}) {
  if (!trackId || prewarmCache.has(trackId)) return;
  const entry = {
    promise: null,
    objectUrl: null,
    isStream: false,
    createdAt: Date.now(),
  };

  entry.promise = (async () => {
    try {
      const isDrive = typeof trackId === "string" && trackId.startsWith("gd-");

      const trackObj = (state.queue && state.queue.find((t) => t && t.id === trackId))
        || (appState.get().currentTrack?.id === trackId ? appState.get().currentTrack : { id: trackId });

      // 1. インメモリ Blob キャッシュにある場合は 0ms で即座に Object URL を生成
      let memBlob = getMemoryBlob(trackId);
      if (memBlob) {
        if (isCachedBlobSuspect(memBlob, trackObj)) {
          evictMemoryBlob(trackId);
          if (isDrive) deleteCachedBlob(trackId).catch(() => {});
        } else {
          if (isAppleDevice() && !memBlob._detachedInMemory && !memBlob._headerVerified) {
            memBlob = await detachIdbBlobForPlayback(memBlob, trackObj);
            if (!memBlob || prewarmCache.get(trackId) !== entry) {
              if (prewarmCache.get(trackId) === entry) prewarmCache.delete(trackId);
              return null;
            }
            putMemoryBlob(trackId, memBlob);
          }
          const url = createPlayableBlobUrl(memBlob, trackObj);
          if (!url) {
            prewarmCache.delete(trackId);
            return null;
          }
          entry.objectUrl = url;
          entry.isStream = false;
          return url;
        }
      }

      // 2. Google Drive 曲の事前準備
      if (isDrive) {
        const cached = await hasCachedBlob(trackId);
        if (!cached) {
          if (onlyIfCached) {
            prewarmCache.delete(trackId);
            return null;
          }
          const pub = getPublic() || {};
          // ★ driveProxyStreamEnabled が有効な場合は、タップ時の全量 Blob 取得を絶対に開始しない（Range中継に専念）
          if (pub.driveProxyStreamEnabled) {
            prewarmCache.delete(trackId);
            return null;
          }
          // iOS / PWA または FLAC の場合:
          // タップ時 (onlyIfCached: false) はダイレクトストリーム URL ではなく Blob 取得を先行開始して待機時間を短縮
          if (shouldBypassDriveStreaming(trackObj)) {
            const fileId = resolveDriveFileId(trackObj) || driveFileIdFromTrackId(trackId);
            if (fileId) {
              const { fetchDriveAudioBlob } = await import("../gdrive/drive-service.js");
              const blobPromise = fetchDriveAudioBlob(fileId, { maxRetries: 2 });
              entry.promise = blobPromise.then(async (b) => {
                if (!b) return null;
                const isFlac = await checkBlobFlac(b);
                const corrected = (isFlac || isFlacTrack(trackObj))
                  ? new Blob([b], { type: "audio/flac" })
                  : ensurePlayableAudioBlob(b, trackObj);
                if (!corrected) return null;
                saveBlob(trackId, corrected).catch(() => {});
                if (prewarmCache.get(trackId) !== entry) return null;
                const url = createPlayableBlobUrl(corrected, trackObj);
                entry.objectUrl = url;
                return url;
              });
              return entry.promise;
            }
            prewarmCache.delete(trackId);
            return null;
          }
          // 未キャッシュでも、EQ 無効時はダイレクトストリーム URL を事前生成して即時再生可能にする
          if (!getPublic().enableAudioEffects) {
            try {
              const { getDriveToken, getDriveStreamUrl } = await import("../gdrive/drive-service.js");
              const token = await getDriveToken();
              if (token) {
                const streamUrl = await getDriveStreamUrl(trackId, token);
                if (streamUrl) {
                  entry.objectUrl = streamUrl;
                  entry.isStream = true;
                  return streamUrl;
                }
              }
            } catch (_) {}
          }
          if (onlyIfCached) {
            prewarmCache.delete(trackId);
            return null;
          }
        }
      }

      let blob = await getBlob(trackId);
      if (!blob || prewarmCache.get(trackId) !== entry) {
        if (prewarmCache.get(trackId) === entry) prewarmCache.delete(trackId);
        return null;
      }
      if (isCachedBlobSuspect(blob, trackObj)) {
        evictMemoryBlob(trackId);
        if (isDrive) deleteCachedBlob(trackId).catch(() => {});
        if (prewarmCache.get(trackId) === entry) prewarmCache.delete(trackId);
        return null;
      }
      if (isAppleDevice() && !blob._detachedInMemory && !blob._headerVerified) {
        blob = await detachIdbBlobForPlayback(blob, trackObj);
        if (!blob || prewarmCache.get(trackId) !== entry) {
          if (prewarmCache.get(trackId) === entry) prewarmCache.delete(trackId);
          return null;
        }
        putMemoryBlob(trackId, blob);
      }
      const url = createPlayableBlobUrl(blob, trackObj);
      if (!url) {
        if (prewarmCache.get(trackId) === entry) prewarmCache.delete(trackId);
        return null;
      }
      entry.objectUrl = url;
      return url;
    } catch (e) {
      prewarmCache.delete(trackId);
      console.warn("[audio-engine] prewarm 失敗", trackId, e);
      return null;
    }
  })();

  prewarmCache.set(trackId, entry);
  trimPrewarmCache();
}

/**
 * 複数トラックの音源を先行プリウォーム（画面表示時の即時再生用）
 * - すでにローカル（IndexedDB）にキャッシュされている曲（最大3〜5曲まで）のみを対象とし、
 *   未キャッシュのGoogle Drive曲を勝手にバックグラウンド通信でフェッチしない
 * @param {Array<string>} trackIds
 * @param {number} [limit=5]
 */
export function prewarmTracks(trackIds, limit = 5) {
  if (!Array.isArray(trackIds)) return;
  const requested = Math.min(Math.max(1, limit), 5);
  const max = isAppleDevice() ? Math.min(requested, 3) : requested;
  const targets = trackIds.slice(0, max);
  for (const id of targets) {
    if (id) prewarmTrack(id, { onlyIfCached: true });
  }
}

// 連続スキップで停止する閾値。これ以上連続でスキップしたら、無限ループの
// 可能性があると判断して停止し、ユーザに通知する。
const MAX_CONSECUTIVE_SKIPS = 5;

// イベントリスナー二重登録防止のための WeakSet
const attachedAudioElements = new WeakSet();
let audioEngineInitialized = false;

// === 再生安定化ウォッチドッグ (iOS / モバイル ストール・バッファ待ち・途中無音フリーズからの自動復旧) ===
let stallRecoveryTimer = null;
let stallRecoverySession = null;
let stallRecoveryReconnectArmed = false;
const MAX_STALL_RECONNECTS = 2;

function clearStallRecoveryTimer() {
  if (stallRecoveryTimer) {
    clearTimeout(stallRecoveryTimer);
    stallRecoveryTimer = null;
  }
  stallRecoverySession = null;
  stallRecoveryReconnectArmed = false;
}

const onStallOrWaiting = (target) => {
  if (target !== getAudioElement()) return;
  if (state.userPausedExplicitly || !appState.get().isPlaying || state.transitioning) return;
  // 再生ストリームがバッファ待ち・ストールした瞬間に、裏で走っている 50MB+ の
  // Drive フルダウンロードを即中断して回線帯域とディスク I/O を再生側へ返還する
  if (activeBackgroundCacheTrackId) {
    recordSessionDiagEvent("bg_cache_aborted_on_stall", activeBackgroundCacheTrackId);
    abortActiveBackgroundCache();
  }
  const baseSession = activePlaybackSession;
  // 再シーク (curEl.currentTime = curPos) によって再発火した waiting/stalled が
  // 進行中の 4.5s 再接続タイマーを打ち消して無限ループ化するのを防ぐ
  if (stallRecoveryTimer && stallRecoveryReconnectArmed && stallRecoverySession === baseSession) {
    return;
  }
  const baseTrack = appState.get().currentTrack;
  const baseTrackId = baseTrack?.id || null;
  const stallStartPos = (target && typeof target.currentTime === "number" && isFinite(target.currentTime))
    ? target.currentTime
    : 0;

  clearStallRecoveryTimer();
  stallRecoverySession = baseSession;
  stallRecoveryTimer = setTimeout(() => {
    stallRecoveryTimer = null;
    if (state.userPausedExplicitly || !appState.get().isPlaying || state.transitioning) {
      clearStallRecoveryTimer();
      return;
    }
    if (baseSession && (baseSession.isStale || baseSession !== activePlaybackSession)) {
      clearStallRecoveryTimer();
      return;
    }
    const curEl = getAudioElement();
    const curTrack = appState.get().currentTrack;
    if (!curEl || !curTrack || curTrack.id !== baseTrackId) {
      clearStallRecoveryTimer();
      return;
    }

    // 1. 要素が一時停止状態に落ちている場合は即座に play() 再開
    if (curEl.paused && curEl.readyState >= 2) {
      clearStallRecoveryTimer();
      console.warn("[audio-engine] ストール状態から再生を自動復帰します");
      setupAudioSession();
      curEl.play().catch((err) => console.warn("[audio-engine] ストール復帰失敗", err));
      return;
    }

    // 2. !paused のまま currentTime が 3.5 秒以上完全に凍結している（途中無音フリーズ / ストリーム切断）
    const curPos = (typeof curEl.currentTime === "number" && isFinite(curEl.currentTime)) ? curEl.currentTime : 0;
    if (!curEl.paused && Math.abs(curPos - stallStartPos) < 0.05) {
      if (state.stallRecoveryTrackId !== baseTrackId) {
        state.stallRecoveryTrackId = baseTrackId;
        state.stallRecoveryCount = 0;
      }
      if (state.stallRecoveryCount >= MAX_STALL_RECONNECTS) {
        clearStallRecoveryTimer();
        return;
      }

      console.warn(`[audio-engine] 再生途中の無音フリーズ (${curPos.toFixed(1)}s) を検知。再シークでストリーム復帰を試みます:`, baseTrackId);
      recordSessionDiagEvent("stall_freeze_nudge", `pos=${curPos.toFixed(1)}s`);
      setupAudioSession();

      // 先に再接続タイマーと保護フラグをセットしてから再シークする（同期 waiting/stalled による打消し防止）
      stallRecoverySession = baseSession;
      stallRecoveryReconnectArmed = true;
      stallRecoveryTimer = setTimeout(() => {
        clearStallRecoveryTimer();
        if (state.userPausedExplicitly || !appState.get().isPlaying || state.transitioning) return;
        if (baseSession && (baseSession.isStale || baseSession !== activePlaybackSession)) return;
        const elAfter = getAudioElement();
        const trackAfter = appState.get().currentTrack;
        if (!elAfter || !trackAfter || trackAfter.id !== baseTrackId) return;
        const posAfter = (typeof elAfter.currentTime === "number" && isFinite(elAfter.currentTime)) ? elAfter.currentTime : 0;
        if (Math.abs(posAfter - curPos) < 0.05 && state.stallRecoveryCount < MAX_STALL_RECONNECTS) {
          state.stallRecoveryCount++;
          console.warn(`[audio-engine] 再シーク後も進行なし (${posAfter.toFixed(1)}s)。同位置から再接続します (${state.stallRecoveryCount}/${MAX_STALL_RECONNECTS}):`, baseTrackId);
          recordSessionDiagEvent("stall_freeze_reconnect", `pos=${posAfter.toFixed(1)}s`);
          persistLiveDiagEvent("stall_freeze_reconnect", `pos=${posAfter.toFixed(1)}s`);
          if (baseSession) baseSession.isStale = true;
          loadAndPlay(trackAfter, { startTime: posAfter }).catch((err) => {
            console.warn("[audio-engine] 無音フリーズ再接続失敗:", err);
          });
        }
      }, 4500);
      if (typeof stallRecoveryTimer?.unref === "function") stallRecoveryTimer.unref();

      try {
        // 同一位置へ再シークすることで iOS AVPlayer に新しい HTTP Range リクエストを発行させる
        curEl.currentTime = curPos;
      } catch {}
      try {
        const p = curEl.play();
        if (p && typeof p.catch === "function") p.catch(() => {});
      } catch {}
    } else {
      clearStallRecoveryTimer();
    }
  }, 3500);
  if (typeof stallRecoveryTimer?.unref === "function") stallRecoveryTimer.unref();
};

// === 無音フリーズ進行監視（waiting/stalled を発火せず currentTime が凍結する iOS/iPadOS 対策） ===
let progressFreezeTimer = null;
let progressFreezeLastPos = -1;

function stopProgressFreezeMonitor() {
  if (progressFreezeTimer) {
    clearTimeout(progressFreezeTimer);
    progressFreezeTimer = null;
  }
  progressFreezeLastPos = -1;
}

function startProgressFreezeMonitor() {
  if (progressFreezeTimer) {
    clearTimeout(progressFreezeTimer);
    progressFreezeTimer = null;
  }
  if (typeof setTimeout !== "function") return;
  if (state.userPausedExplicitly || !appState.get().isPlaying || state.transitioning || state.isSeeking) {
    return;
  }
  const curEl = getAudioElement();
  if (!curEl || curEl.paused || curEl.ended || isAudioElementPlayingSilentPrimer(curEl)) return;
  progressFreezeLastPos = (typeof curEl.currentTime === "number" && isFinite(curEl.currentTime))
    ? curEl.currentTime
    : -1;

  progressFreezeTimer = setTimeout(() => {
    progressFreezeTimer = null;
    if (state.userPausedExplicitly || !appState.get().isPlaying || state.transitioning || state.isSeeking) {
      return;
    }
    const el = getAudioElement();
    const session = activePlaybackSession;
    const curTrack = appState.get().currentTrack;
    if (!el || !curTrack || (session && session.isStale)) return;
    if (isAudioElementPlayingSilentPrimer(el) || el.ended) return;
    if (el.paused) {
      recordSessionDiagEvent("unexpected_pause_detected", `pos=${(el.currentTime || 0).toFixed(1)}s`);
      persistLiveDiagEvent("unexpected_pause_detected", `pos=${(el.currentTime || 0).toFixed(1)}s`);
      return;
    }
    const curPos = (typeof el.currentTime === "number" && isFinite(el.currentTime)) ? el.currentTime : 0;
    if (progressFreezeLastPos >= 0 && curPos > 0.5 && Math.abs(curPos - progressFreezeLastPos) < 0.05 && !stallRecoveryTimer) {
      const bufEnd = (el.buffered && el.buffered.length > 0) ? el.buffered.end(el.buffered.length - 1).toFixed(1) : "0";
      recordSessionDiagEvent(
        "silent_freeze_detected",
        `pos=${curPos.toFixed(1)}s buf=${bufEnd}s rs=${el.readyState} ns=${el.networkState} src=${session?.sourceType || "none"}`
      );
      persistLiveDiagEvent(
        "silent_freeze_detected",
        `pos=${curPos.toFixed(1)}s buf=${bufEnd}s rs=${el.readyState} ns=${el.networkState} src=${session?.sourceType || "none"}`
      );
      onStallOrWaiting(el);
    }
  }, 5000);
  if (typeof progressFreezeTimer?.unref === "function") {
    progressFreezeTimer.unref();
  }
}

let proxyHangNudgeTimer = null;

function clearPlayingWatchdog() {
  if (state.playingWatchdogTimer) {
    clearTimeout(state.playingWatchdogTimer);
    state.playingWatchdogTimer = null;
  }
  if (proxyHangNudgeTimer) {
    clearTimeout(proxyHangNudgeTimer);
    proxyHangNudgeTimer = null;
  }
  if (activePlaybackSession && activePlaybackSession.proxyNudgeInProgress) {
    activePlaybackSession.proxyNudgeInProgress = false;
  }
}

/**
 * 未キャッシュ Google Drive FLAC の直接ストリーミング失敗時に Blob フォールバックを試行すべきか判定
 * @param {object} session
 * @param {object} track
 * @param {Error|object} error
 * @returns {boolean}
 */
export function shouldAttemptBlobFallback(session, track, error) {
  if (!session || session !== activePlaybackSession) return false;
  // ★ 既にフォールバック処理が進行中なら待機対象として受理
  if (session.blobFallbackPromise) return true;
  if (session.blobFallbackAttempted) return false;
  if (!isDriveTrack(track)) return false;
  const fileId = resolveDriveFileId(track);
  if (!fileId) return false;

  const isFlac = isFlacTrack(track) || Boolean(session.isFlacDetected);
  if (!isFlac) return false;

  const curEl = getAudioElement();
  const code = curEl?.error?.code || (typeof error?.code === "number" ? error.code : 0);
  const errStr = error ? (error.message || String(error)) : "";
  const errName = error?.name || "";

  // 認証エラーやユーザー操作による明示的中断はフォールバック対象外
  if (/401|403|トークン|期限|認証/.test(errStr) || (errName === "AbortError" && state.userPausedExplicitly)) {
    return false;
  }

  // ★ 再生途中の drive_proxy_stream エラー、トークン/セッション期限切れ、オフライン、レート制限等は Blob フォールバック禁止
  const curTime = curEl?.currentTime || appState.get().currentTime || 0;
  if (session.sourceType === "drive_proxy_stream" && curTime > 0) {
    return false;
  }
  if (typeof navigator !== "undefined" && !navigator.onLine) {
    return false;
  }
  const pub = getPublic() || {};
  if (pub.gdriveTokenExpiry && Date.now() >= pub.gdriveTokenExpiry) {
    return false;
  }
  if (typeof isDriveStreamSessionReady === "function" && !isDriveStreamSessionReady()) {
    return false;
  }
  if (/cookie_missing|COOKIE_REQUIRED|rate_limited|RATE_LIMIT|429/i.test(errStr)) {
    return false;
  }

  // ★ 要件 # 7: Range 中継 (drive_proxy_stream) 再生時のガード:
  //   単なるタイムアウトや loadstart 前の一過性エラーで即全量Blobへ切り替えない
  if (session.sourceType === "drive_proxy_stream") {
    // 明確な確定エラー (MEDIA_ERR_SRC_NOT_SUPPORTED=4, MEDIA_ERR_DECODE=3, またはHTTP確定エラー) のみ受理
    const isDefiniteMediaError = code === 4 || code === 3 || errName === "NotSupportedError";
    const isDefiniteHttpError = /502|404|STREAM_ERROR|Upstream/i.test(errStr);
    if (!isDefiniteMediaError && !isDefiniteHttpError) {
      return false;
    }
  }

  const isSupportOrStreamError =
    errName === "NotSupportedError" ||
    code === 4 || // MEDIA_ERR_SRC_NOT_SUPPORTED
    code === 3 || // MEDIA_ERR_DECODE
    code === 2 || // MEDIA_ERR_NETWORK on direct stream
    /support|codec|decode|format|src|HTMLAudioElement error/i.test(errStr);

  return isSupportOrStreamError;
}

/**
 * 未キャッシュ Google Drive FLAC 用の安全な Blob フォールバック処理 (最大1回のみ)
 * 1. トースト表示: 「ストリーミング再生に失敗したため、音源を取得しています…」
 * 2. 進行中の10秒ウォッチドッグを完全解除（ダウンロード中のタイムアウト競合を根治）
 * 3. 二重発火（errorイベントとplay rejection）を Promise 排他ロックで一本化
 * 4. Google Drive から全量 Blob を取得 (CORS プリフライト拒絶時はクエリパラメータ形式へフォールバック)
 * 5. FLAC マジック fLaC を確認 & Blob.type を audio/flac へ補正
 * 6. Blob URL を作成し mainAudioEl で再生
 * 7. 成功した Blob を IndexedDB (blobs ストア) へキャッシュ
 * @param {object} session
 * @param {object} track
 * @param {string} myAttemptId
 * @param {Error|object} triggerError
 * @returns {Promise<boolean>} 成功時 true, 失敗時 false
 */
export async function attemptDriveFlacBlobFallback(session, track, myAttemptId, triggerError) {
  if (!session || session !== activePlaybackSession) return false;
  // ★ 既にフォールバック処理が走っている場合は、その Promise を待機して返す（二重実行・割り込み防止）
  if (session.blobFallbackPromise) {
    return session.blobFallbackPromise;
  }
  if (session.blobFallbackAttempted) return false;
  session.blobFallbackAttempted = true;

  // ★ 10秒ウォッチドッグタイマーを直ちに完全解除（FLACの全量取得中にタイムアウトで殺されないようにする）
  clearPlayingWatchdog();

  logPerfMark(track?.id, "blob_fallback_start", session.t0);
  console.warn("[audio-engine] 未キャッシュDrive FLACのダイレクトストリーミングが失敗したため、Blobフォールバックを実行します:", track?.id, triggerError);

  session.blobFallbackPromise = (async () => {
    try {
      const isFastFallback = triggerError?.isFastFallback || (triggerError instanceof Error && (triggerError.message === "PWA FLAC fast fallback" || triggerError.message === "Fast Drive fetch"));

      const { updateProgressToast, dismissProgressToast } = await import("../ui/components.js");
      updateProgressToast("☁ Google Driveから音源の取得を開始しています…");

      const token = await getDriveToken();
      if (!token) {
        dismissProgressToast();
        session.tokenError = true;
        throw new Error("Google Drive に接続されていません。再接続してください。");
      }
      session.hasToken = true;

      const fileId = resolveDriveFileId(track);
      if (!fileId) {
        dismissProgressToast();
        throw new Error("Google Drive fileId が見つかりません");
      }

      const { fetchDriveAudioBlob } = await import("../gdrive/drive-service.js");
      const fetchStart = (typeof performance !== "undefined" && performance.now) ? performance.now() : Date.now();
      let lastProgressUpdate = 0;

      let blob = await fetchDriveAudioBlob(fileId, {
        maxRetries: 2,
        onProgress: (loaded, total) => {
          const now = (typeof performance !== "undefined" && performance.now) ? performance.now() : Date.now();
          if (now - lastProgressUpdate < 100 && loaded < total) return;
          lastProgressUpdate = now;
          const loadedMb = (loaded / (1024 * 1024)).toFixed(1);
          if (total > 0) {
            const totalMb = (total / (1024 * 1024)).toFixed(1);
            const pct = Math.min(100, Math.round((loaded / total) * 100));
            const elapsed = Math.max(0.1, (now - fetchStart) / 1000);
            const speed = (loaded / (1024 * 1024) / elapsed).toFixed(1);
            updateProgressToast(`☁ 音源を取得中: ${loadedMb}MB / ${totalMb}MB (${pct}%) [${speed}MB/s]`);
          } else {
            updateProgressToast(`☁ 音源を取得中: ${loadedMb}MB 受信済…`);
          }
        },
      });
      dismissProgressToast();
      if (!blob) throw new Error("Google Drive から音源を取得できませんでした。");

      const fetchElapsedSec = (((typeof performance !== "undefined" && performance.now ? performance.now() : Date.now()) - fetchStart) / 1000).toFixed(1);
      const blobSizeMb = (blob.size / (1024 * 1024)).toFixed(1);
      logPerfMark(track?.id, "blob_fallback_done", session.t0);
      toast(`⏱ 音源取得完了: ${fetchElapsedSec}秒 (${blobSizeMb}MB) - 再生開始`, "ok", 2500);

      // レスポンスが JSON や HTML のエラーページでないことを確認
      if (blob.type && (blob.type.includes("json") || blob.type.includes("html"))) {
        throw new Error("Google Drive から音声ではないデータが返されました");
      }

      // FLAC マジック確認 & MIME タイプ補正
      const isFlac = await checkBlobFlac(blob);
      if (isFlac || isFlacTrack(track)) {
        blob = new Blob([blob], { type: "audio/flac" });
      } else if (!blob.type || blob.type === "application/octet-stream") {
        const fallbackMime = track?.mime || track?.mimeType || (getTrackExtension(track) === "mp3" ? "audio/mpeg" : "audio/flac");
        blob = new Blob([blob], { type: fallbackMime });
      }

      // 最新セッションであることを再確認
      if (session !== activePlaybackSession || (myAttemptId && myAttemptId !== state.currentPlayAttemptId)) {
        return false;
      }

      const blobUrl = URL.createObjectURL(blob);
      const oldUrl = state.currentObjectUrl;
      state.currentObjectUrl = blobUrl;
      session.sourceType = "drive_blob_fallback";

      // streamAudioEl を安全に停止・クリーンアップ
      try { streamAudioEl.pause(); } catch {}
      if (streamAudioEl.src) {
        streamAudioEl.removeAttribute("src");
        try { streamAudioEl.load(); } catch {}
      }

      // mainAudioEl へ切り替え
      setActiveAudioElement(mainAudioEl);

      // mainAudioEl 切り替え前に Web Audio / keyShift 状態をリセット
      session.appliedKeyShift = 0;
      applyKeyShift(0, mainAudioEl);
      appState.set({ currentKeyShift: 0 });

      // primeAudioElement の play() プロミスが未完了なら待機して AbortError を防ぐ
      if (primePromise) {
        try { await primePromise; } catch {}
        primePromise = null;
        if (session !== activePlaybackSession || session.isStale || (myAttemptId && myAttemptId !== state.currentPlayAttemptId)) {
          try { URL.revokeObjectURL(blobUrl); } catch {}
          return false;
        }
      }

      mainAudioEl.src = blobUrl;
      mainAudioEl.loop = false;
      mainAudioEl.playbackRate = getEffectivePlaybackRate();
      applyTrackVolume(mainAudioEl, track);

      const playPromise = mainAudioEl.play();
      if (playPromise && typeof playPromise.then === "function") {
        await playPromise;
      }

      console.log("[audio-engine] FLAC Blob フォールバック再生に成功しました:", track?.id);
      state.transitioning = false;
      appState.set({ isPlaying: true, loadingTrackId: null, playbackStatus: "playing" });

      if (oldUrl && oldUrl !== blobUrl && oldUrl.startsWith("blob:")) {
        setTimeout(() => { try { URL.revokeObjectURL(oldUrl); } catch {} }, 2000);
      }

      // 成功した Blob を IndexedDB に非同期保存（次回以降はローカルキャッシュから即時再生）
      saveBlob(track.id, blob).catch((cacheErr) => {
        console.warn("[audio-engine] Blob キャッシュ保存失敗 (再生は継続):", cacheErr);
      });

      return true;
    } catch (fallbackErr) {
      console.warn("[audio-engine] FLAC Blob フォールバック失敗:", fallbackErr);
      session.fallbackError = fallbackErr;
      return false;
    } finally {
      session.blobFallbackPromise = null;
    }
  })();

  return session.blobFallbackPromise;
}

/**
 * キャッシュ済み Blob (blob: URL) の再生が MEDIA_ERR_SRC_NOT_SUPPORTED (4) や
 * MEDIA_ERR_DECODE (3) で失敗した場合の自動自己修復 (最大2段階・無限ループ防止):
 * - 段階1: 古いメモリ/IDB Blob ハンドルを破棄し、IndexedDB から再読出 + ArrayBuffer デタッチ +
 *          マジックバイト MIME 補正を行って再再生する（iOS/iPadOS WebKit の IDB Blob 失効・octet-stream 拒絶を修復）
 * - 段階2: Google Drive 曲で段階1も失敗またはキャッシュ自体が破損/空/HTMLゴミだった場合、
 *          壊れたローカルキャッシュを削除して Google Drive ストリーミングからクリーンに再再生する
 * @param {PlaybackSession} session
 * @param {object} track
 * @param {string} myAttemptId
 * @param {Error|object} triggerError
 * @returns {Promise<boolean>}
 */
export async function attemptCachedBlobRecovery(session, track, myAttemptId, triggerError) {
  if (!session || session !== activePlaybackSession || session.isStale) return false;
  if (!track || !track.id) return false;
  if (session.cachedBlobRecoveryPromise) return session.cachedBlobRecoveryPromise;

  const curEl = getAudioElement();
  const srcStr = curEl?.currentSrc || curEl?.src || "";
  const isBlobSource = session.sourceType === "cached_blob" || srcStr.startsWith("blob:");
  if (!isBlobSource) return false;

  const code = curEl?.error?.code || (typeof triggerError?.code === "number" ? triggerError.code : 0);
  const errName = triggerError?.name || "";
  const errStr = triggerError ? (triggerError.message || String(triggerError)) : "";
  const isMediaOrSrcError =
    code === 4 ||
    code === 3 ||
    errName === "NotSupportedError" ||
    /MEDIA_ERR|MediaError|NotSupported|decode|src|HTMLAudioElement error/i.test(errStr);
  if (!isMediaOrSrcError) return false;

  if (state.cachedBlobRecoveryTrackId !== track.id) {
    state.cachedBlobRecoveryTrackId = track.id;
    state.cachedBlobRecoveryStage = 0;
  }
  if (state.cachedBlobRecoveryStage >= 2) {
    return false;
  }

  const resumeTime = resolveSafeResumePosition(curEl, track);
  clearPlayingWatchdog();

  const memBlobBeforeEvict = getMemoryBlob(track.id);
  const wasAlreadyDetached = Boolean(memBlobBeforeEvict && memBlobBeforeEvict._detachedInMemory);

  session.cachedBlobRecoveryPromise = (async () => {
    try {
      // 古いプリウォームURL・インメモリBlobハンドル・プリロードを破棄
      prewarmCache.delete(track.id);
      evictMemoryBlob(track.id);
      if (state.preloadTrackId === track.id) {
        clearPreload();
      }

      // 既に ArrayBuffer デタッチ済みの Drive キャッシュが MEDIA_ERR_DECODE (code 3) で失敗した場合は、
      // 同一バイト列を IDB から再読込しても再失敗するため段階1をスキップして即座に破棄→Driveストリーミングへ復旧する
      if (state.cachedBlobRecoveryStage === 0 && wasAlreadyDetached && code === 3 && isDriveTrack(track)) {
        state.cachedBlobRecoveryStage = 1;
      }

      // 段階1: IndexedDB から新規読出 + ArrayBuffer デタッチ + マジックバイト MIME 補正
      if (state.cachedBlobRecoveryStage === 0) {
        state.cachedBlobRecoveryStage = 1;
        const hasIdb = isDriveTrack(track) ? await hasCachedBlob(track.id).catch(() => false) : true;
        if (hasIdb) {
          let freshBlob = null;
          try {
            freshBlob = await getBlob(track.id);
          } catch {}
          if (freshBlob && freshBlob.size > 0) {
            try {
              const cleanBlob = await detachIdbBlobForPlayback(freshBlob, track);
              if (cleanBlob) {
                const detectedMime = cleanBlob.type || resolvePlayableAudioMime(track);
                putMemoryBlob(track.id, cleanBlob);
                if (freshBlob.type !== detectedMime) {
                  await saveBlob(track.id, cleanBlob).catch(() => {});
                }
                if (session !== activePlaybackSession || (myAttemptId && myAttemptId !== state.currentPlayAttemptId)) {
                  return false;
                }
                console.warn(`[audio-engine] cached_blob 再生エラー (code=${code}) を検知。Blob を再読込・MIME補正(${detectedMime})して自動復旧します:`, track.id);
                recordSessionDiagEvent("cached_blob_recovery_detached", detectedMime);
                session.isStale = true;
                await loadAndPlay(track, { startTime: resumeTime });
                return true;
              }
            } catch (readErr) {
              console.warn("[audio-engine] cached_blob ArrayBuffer 読出失敗（破損/失効キャッシュ）:", track.id, readErr);
            }
          }
        }
      }

      // 段階2: Google Drive 曲のローカルキャッシュが破損・再生不能な場合は破棄して Drive ストリーミングで再再生
      if (state.cachedBlobRecoveryStage <= 1 && isDriveTrack(track)) {
        state.cachedBlobRecoveryStage = 2;
        if (session !== activePlaybackSession || (myAttemptId && myAttemptId !== state.currentPlayAttemptId)) {
          return false;
        }
        console.warn("[audio-engine] Google Drive 曲の破損キャッシュを破棄し、Drive ストリーミングで自動復旧します:", track.id);
        recordSessionDiagEvent("cached_blob_recovery_drive_evict", track.id);
        await deleteCachedBlob(track.id).catch(() => {});
        prewarmCache.delete(track.id);
        session.isStale = true;
        await loadAndPlay(track, { startTime: resumeTime });
        return true;
      }

      return false;
    } catch (recErr) {
      console.warn("[audio-engine] cached_blob 自己修復失敗:", recErr);
      return false;
    } finally {
      session.cachedBlobRecoveryPromise = null;
    }
  })();

  return session.cachedBlobRecoveryPromise;
}

/**
 * 再生失敗の最終処理（勝手に次曲へスキップせず、ユーザーへ分かりやすく通知して停止）
 */
function handlePlaybackFinalFailure(attemptId, track, error, extra = {}) {
  clearPlayingWatchdog();
  if (attemptId && attemptId !== state.currentPlayAttemptId) return;
  state.transitioning = false;
  if (state.cachedBlobRecoveryTrackId === track?.id) {
    state.cachedBlobRecoveryTrackId = null;
    state.cachedBlobRecoveryStage = 0;
  }
  appState.set({ isPlaying: false, loadingTrackId: null, playbackStatus: "error" });
  if (navigator.mediaSession) {
    try { navigator.mediaSession.playbackState = track ? "paused" : "none"; } catch {}
  }
  if (track) {
    ensureMediaSessionActions();
  }
  const curEl = getAudioElement();
  try { curEl.pause(); } catch {}
  if (curEl && isAudioElementPlayingSilentPrimer(curEl)) {
    try { curEl.loop = false; curEl.removeAttribute("src"); } catch {}
  }

  const session = activePlaybackSession;
  const diag = generatePlaybackDiagnostics(session, track, error, extra);
  const { message: userMsg } = categorizePlaybackError(error, {
    mediaErrorCode: curEl?.error?.code,
    authError: /401|403|トークン|期限|認証/.test(error?.message || ""),
    driveFetchError: /Drive|ストリームURL|取得/.test(error?.message || ""),
  });

  try {
    toast(userMsg, "err", 8000, {
      label: "診断情報をコピー",
      onClick: () => {
        showDiagnosticsModal(diag);
      },
    });
  } catch {}
}

/**
 * play() 呼び出し後の playing 未到達監視タイマー (10秒)
 * 10秒以内に音が鳴らない場合、最大1回だけ安全な再試行を実行
 */
function startPlayingWatchdog(attemptId, track, startTime, isDirectStream) {
  clearPlayingWatchdog();
  const baseSession = activePlaybackSession;
  if (baseSession?.sourceType === "drive_proxy_stream" && track?.id) {
    proxyHangNudgeTimer = setTimeout(() => {
      proxyHangNudgeTimer = null;
      if (attemptId !== state.currentPlayAttemptId) return;
      if (state.userPausedExplicitly || appState.get().playbackStatus === "playing") return;
      if (baseSession.isStale || baseSession !== activePlaybackSession) return;
      const curEl = getAudioElement();
      if (!curEl || curEl !== streamAudioEl) return;
      // 8.5秒経っても readyState===0 かつ 1バイトもバッファされていない場合のみキャッシュバスタ付きで1回だけ再接続
      // （4.5秒だと 50MB+ の大型 FLAC の正常な初回読み込みを途中で強制切断して2倍時間がかかるため 8.5秒に緩和）
      if (curEl.readyState > 0 || (curEl.buffered && curEl.buffered.length > 0)) return;
      const retryBaseUrl = getDriveProxyStreamUrl(track);
      if (!retryBaseUrl) return;
      const sep = retryBaseUrl.includes("?") ? "&" : "?";
      const bustUrl = `${retryBaseUrl}${sep}_r=${Date.now()}`;
      console.warn("[audio-engine] Drive中継が8.5秒間 readyState=0 のため再接続を試行します:", track.id);
      recordSessionDiagEvent("proxy_hang_nudge_retry", track.id);
      baseSession.proxyNudgeInProgress = true;
      // 8.5s で再接続した直後の 10.0s (わずか 1.5 秒後) に playingWatchdogTimer が即死させるのを防ぐため、
      // 再接続完了用の 8 秒猶予タイマーへ安全に延長する
      if (state.playingWatchdogTimer) {
        clearTimeout(state.playingWatchdogTimer);
        state.playingWatchdogTimer = setTimeout(() => {
          state.playingWatchdogTimer = null;
          if (attemptId !== state.currentPlayAttemptId) return;
          if (state.userPausedExplicitly || appState.get().playbackStatus === "playing") return;
          if (baseSession.isStale || baseSession !== activePlaybackSession) return;
          const elCheck = getAudioElement();
          if (elCheck && (!elCheck.paused || elCheck.readyState >= 2)) return;
          logPlaybackEvent("playing_timeout", { track, attemptId, error: new Error("16.5s proxy reconnect watchdog timeout") });
          logPerfMark(track?.id, "proxy_watchdog_timeout", state.currentPlayAttemptStartTime);
          handlePlaybackFinalFailure(attemptId, track, new Error("中継ストリーミングの再生待機タイムアウト (再接続後8s)"));
        }, 8000);
        if (typeof state.playingWatchdogTimer?.unref === "function") state.playingWatchdogTimer.unref();
      }
      try {
        curEl.preload = "auto";
        curEl.src = bustUrl;
        curEl.load();
        if (startTime > 0) {
          const onNudgeMeta = () => {
            if (attemptId !== state.currentPlayAttemptId || state.userPausedExplicitly) return;
            if (baseSession.isStale || baseSession !== activePlaybackSession) return;
            try { curEl.currentTime = startTime; } catch {}
          };
          curEl.addEventListener("loadedmetadata", onNudgeMeta, { once: true });
        }
        const p = curEl.play();
        if (p && typeof p.then === "function") {
          p.then(() => {
            baseSession.proxyNudgeInProgress = false;
            if (attemptId !== state.currentPlayAttemptId || state.userPausedExplicitly) return;
            if (baseSession.isStale || baseSession !== activePlaybackSession) return;
            state.transitioning = false;
            state.consecutiveSkips = 0;
            armResumeWatchdog();
          }).catch((nudgeErr) => {
            baseSession.proxyNudgeInProgress = false;
            if (nudgeErr?.name === "NotAllowedError" && attemptId === state.currentPlayAttemptId && !state.userPausedExplicitly) {
              clearPlayingWatchdog();
              state.transitioning = false;
              baseSession.playbackStatus = "paused";
              appState.set({ isPlaying: false, loadingTrackId: null, playbackStatus: "paused", currentTime: startTime || 0 });
              if (navigator.mediaSession) {
                try { navigator.mediaSession.playbackState = "paused"; } catch {}
              }
              ensureMediaSessionActions();
            }
          });
        } else {
          baseSession.proxyNudgeInProgress = false;
        }
      } catch {
        baseSession.proxyNudgeInProgress = false;
      }
    }, 8500);
    if (typeof proxyHangNudgeTimer?.unref === "function") proxyHangNudgeTimer.unref();
  }
  state.playingWatchdogTimer = setTimeout(async () => {
    if (attemptId !== state.currentPlayAttemptId) return;
    if (state.userPausedExplicitly || appState.get().playbackStatus === "playing") return;

    // ★ playing 直前ガード: 要素がすでにデータを受信している (readyState >= 2)
    // または再生移行中 (!curEl.paused) の場合、playing 直前に強制解除して切断しない
    const curEl = getAudioElement();
    if (curEl && (!curEl.paused || curEl.readyState >= 2)) {
      return;
    }

    logPlaybackEvent("playing_timeout", { track, attemptId, error: new Error("10s watchdog timeout") });

    const session = activePlaybackSession;
    const isProxyStream = session?.sourceType === "drive_proxy_stream";

    // ★ 中継ストリーミング (drive_proxy_stream) 再生時の重要な保護:
    //   中継再生中にタイムアウトした場合、直接 Google Drive ストリーム URL (getDriveStreamUrl) で
    //   再試行することは絶対に禁止（iOS PWA では octet-stream で確実に stall し、30秒待機の原因となるため）。
    //   勝手に全量 Blob 取得にも逃げず、中継がタイムアウトした事実を明確に診断情報に記録し停止する。
    if (isProxyStream) {
      logPerfMark(track?.id, "proxy_watchdog_timeout", state.currentPlayAttemptStartTime);
      console.warn("[audio-engine] 中継ストリーミングが10秒以内に再生開始しなかったため停止します:", track?.id);
      handlePlaybackFinalFailure(attemptId, track, new Error("中継ストリーミングの再生待機タイムアウト (10s)"));
      return;
    }

    if (state.playAttemptRetryCount < 1) {
      state.playAttemptRetryCount++;
      console.warn(`[audio-engine] 10秒間 playing が発生しなかったため、安全な再試行を実行します (試行 ${state.playAttemptRetryCount}/1):`, track?.id);

      const newAttemptId = `att-${Date.now()}-${++playAttemptCounter}`;
      state.currentPlayAttemptId = newAttemptId;
      if (activePlaybackSession) {
        activePlaybackSession.playAttemptId = newAttemptId;
      }

      const curEl = getAudioElement();
      try { curEl.pause(); } catch {}
      try { curEl.removeAttribute("src"); } catch {}
      try { curEl.load(); } catch {}

      let retryUrl = null;
      if (isDirectStream && track?.id) {
        try {
          const token = await getDriveToken();
          if (token) {
            retryUrl = await getDriveStreamUrl(track.id, token);
          }
        } catch (_) {}
      } else if (track?.id) {
        try {
          let b = await getBlob(track.id);
          if (b && isCachedBlobSuspect(b, track)) {
            b = await detachIdbBlobForPlayback(b, track);
          }
          if (b) retryUrl = createPlayableBlobUrl(b, track);
        } catch (_) {}
      }

      if (retryUrl && newAttemptId === state.currentPlayAttemptId && !state.userPausedExplicitly) {
        const prevUrl = state.currentObjectUrl;
        state.currentObjectUrl = retryUrl;
        if (prevUrl && prevUrl !== retryUrl && prevUrl.startsWith("blob:")) {
          setTimeout(() => { try { URL.revokeObjectURL(prevUrl); } catch {} }, 8000);
        }
        curEl.src = retryUrl;
        try { curEl.load(); } catch {}
        if (startTime > 0) {
          if (curEl.readyState >= 1) {
            try { curEl.currentTime = startTime; } catch {}
          } else {
            const onMetaSeek = () => {
              if (state.currentPlayAttemptId !== newAttemptId || state.userPausedExplicitly) return;
              try { curEl.currentTime = startTime; } catch {}
            };
            curEl.addEventListener("loadedmetadata", onMetaSeek, { once: true });
          }
        }
        startPlayingWatchdog(newAttemptId, track, startTime, isDirectStream);
        try {
          const p = curEl.play();
          if (p && typeof p.then === "function") {
            p.catch((retryErr) => {
              console.warn("[audio-engine] 再試行 play 失敗:", retryErr);
              handlePlaybackFinalFailure(newAttemptId, track, retryErr);
            });
          }
        } catch (retryErr) {
          console.warn("[audio-engine] 再試行 play 例外:", retryErr);
          handlePlaybackFinalFailure(newAttemptId, track, retryErr);
        }
        return;
      } else if (retryUrl && retryUrl.startsWith("blob:")) {
        try { URL.revokeObjectURL(retryUrl); } catch {}
      }
    }

    handlePlaybackFinalFailure(attemptId, track, new Error("Playback failed to start within timeout"));
  }, 10000);
}

/**
 * ブラウザから報告された duration を曲メタデータとして採用してよいか判定する。
 * - Infinity, NaN, <= 0 は拒否
 * - seek 中の一時的な duration 変動は拒否
 * - 既存の妥当な duration (> 10s) がある場合、部分 Range レスポンスの短尺 (< 75%) による破壊的上書きを拒否
 * - 保存 duration 不明 (0 / null) 時の実測値採用は許可
 * - 短尺曲（15秒等）の実測値反映は壊さない
 * @param {number|null} existingDuration
 * @param {number} incomingD
 * @param {{ isSeeking?: boolean }} [opts]
 * @returns {boolean}
 */
export function shouldAcceptAudioDuration(existingDuration, incomingD, { isSeeking = false, fileSize = 0, isFlac = false } = {}) {
  if (isSeeking) return false;
  if (typeof incomingD !== "number" || !isFinite(incomingD) || incomingD <= 0) {
    return false;
  }
  const hasValidExisting = typeof existingDuration === "number" && isFinite(existingDuration) && existingDuration > 10;
  if (hasValidExisting && incomingD < existingDuration * 0.75) {
    return false; // 部分 Range レスポンスによる短尺上書きを拒否
  }
  // 保存 duration が未取得 (0 / null) でも、ファイルサイズに対して物理的に不自然な極短尺
  // （例: 10MB MP3 なのに 39秒 = 2Mbps 超、40MB FLAC なのに 10秒 = 32Mbps 超）は部分 Range 仮値として拒否
  if (typeof fileSize === "number" && fileSize > 2_200_000 && incomingD < 120) {
    const estimatedBitrateBps = (fileSize * 8) / incomingD;
    const maxPlausibleBps = isFlac ? 12_000_000 : 800_000;
    if (estimatedBitrateBps > maxPlausibleBps) {
      return false;
    }
  }
  return true;
}

/**
 * デュアル <audio> 用イベントリスナー登録
 * - WeakSet により同一要素への二重登録を完全防止
 * - スタンバイ要素の遅延イベントがアクティブ要素の再生状態を汚染しないよう厳密にガード
 * @param {HTMLAudioElement} el
 */
export function attachElementListeners(el) {
  if (!el || attachedAudioElements.has(el)) return;
  attachedAudioElements.add(el);

  // 非アクティブ要素から遅れて届いたイベントが現在の状態を上書きしないようガード
  const isFromActive = (e) => (e.currentTarget === getAudioElement() || (!e.currentTarget && e.target === getAudioElement()));

  el.addEventListener("loadstart", (e) => {
    if (!isFromActive(e)) return;
    logPlaybackEvent("loadstart", { targetEl: e.currentTarget || el });
  });

  el.addEventListener("loadeddata", (e) => {
    if (!isFromActive(e)) return;
    logPlaybackEvent("loadeddata", { targetEl: e.currentTarget || el });
  });

  el.addEventListener("play", (e) => {
    if (!isFromActive(e)) return;
    logPlaybackEvent("play", { targetEl: e.currentTarget || el });
    onPlay(e);
  });

  el.addEventListener("playing", (e) => {
    if (!isFromActive(e)) return;
    state.isWaitingOrStalled = false;
    // 曲間遷移の診断: 次曲の playing 到達でギャップ時間を確定する (記録のみ)
    if (lastTransitionDiag && lastTransitionDiag.gapMs == null && lastTransitionDiag.startedAtMs) {
      lastTransitionDiag.gapMs = Date.now() - lastTransitionDiag.startedAtMs;
      saveTransitionDiag();
    }
    logPlaybackEvent("playing", { targetEl: e.currentTarget || el });
    clearPlayingWatchdog();
    clearStallRecoveryTimer();
    onPlaying(e);
  });

  el.addEventListener("pause", (e) => {
    logPlaybackEvent("pause", { targetEl: e.currentTarget || el });
    if (!isFromActive(e)) return;
    onPause(e);
  });

  el.addEventListener("timeupdate", (e) => {
    if (!isFromActive(e)) return;
    state.isWaitingOrStalled = false;
    startProgressFreezeMonitor();
    onTimeUpdate(e);
  });

  const syncRealAudioDuration = (e) => {
    if (!isFromActive(e)) return;
    if (activePlaybackSession && activePlaybackSession.isStale) return;
    const curAudio = getAudioElement();
    if (state.transitioning || (curAudio?.src && curAudio.src.startsWith("data:audio/wav"))) return;
    const d = curAudio?.duration;
    const cur = appState.get().currentTrack;
    if (!shouldAcceptAudioDuration(cur?.duration, d, { isSeeking: state.isSeeking, fileSize: cur?.fileSize || 0, isFlac: isFlacTrack(cur) })) {
      return;
    }

    appState.set({ duration: d });
    // DB 上の duration が未設定、または 1.5MB ヘッダ由来の 0:39 (39秒) 等で実測値とズレている場合は即座に修正・永続化
    if (cur && cur.id && (!cur.duration || isSuspectPartialHeaderDuration(cur) || Math.abs(cur.duration - d) > 1.5)) {
      cur.duration = d;
      updateTrack(cur.id, { duration: d }).catch(() => {});
      updateMediaPositionState({ duration: d });
    }
  };

  el.addEventListener("loadedmetadata", (e) => {
    logPlaybackEvent("loadedmetadata", { targetEl: e.currentTarget || el });
    syncRealAudioDuration(e);
  });

  el.addEventListener("durationchange", (e) => {
    logPlaybackEvent("durationchange", { targetEl: e.currentTarget || el });
    syncRealAudioDuration(e);
  });

  el.addEventListener("canplay", (e) => {
    logPlaybackEvent("canplay", { targetEl: e.currentTarget || el });
    if (!isFromActive(e)) return;
    state.isWaitingOrStalled = false;
    const cur = appState.get().currentTrack;
    if (cur && cur.id) {
      logPerfMark(cur.id, "canplay", state.currentPlayAttemptStartTime);
    }
  });

  el.addEventListener("canplaythrough", (e) => {
    if (!isFromActive(e)) return;
    logPlaybackEvent("canplaythrough", { targetEl: e.currentTarget || el });
  });

  el.addEventListener("ratechange", (e) => {
    if (!isFromActive(e)) return;
    const curAudio = getAudioElement();
    if (curAudio && isFinite(curAudio.playbackRate)) {
      appState.set({ playbackRate: curAudio.playbackRate });
    }
  });

  el.addEventListener("volumechange", (e) => {
    if (!isFromActive(e)) return;
    if (applyingInternalVolume) return;
    const curAudio = getAudioElement();
    if (curAudio && isFinite(curAudio.volume)) {
      if (Date.now() - lastInternalVolumeAt < 350 && Math.abs(curAudio.volume - lastInternalVolumeValue) < 0.002) {
        return;
      }
      state.userVolume = clampVolume(curAudio.volume);
    }
  });

  el.addEventListener("waiting", (e) => {
    if (!isFromActive(e)) return;
    state.isWaitingOrStalled = true;
    logPlaybackEvent("waiting", { targetEl: e.currentTarget || el });
    onStallOrWaiting(e.currentTarget || e.target);
  });

  el.addEventListener("stalled", (e) => {
    if (!isFromActive(e)) return;
    state.isWaitingOrStalled = true;
    logPlaybackEvent("stalled", { targetEl: e.currentTarget || el });
    onStallOrWaiting(e.currentTarget || e.target);
  });

  el.addEventListener("seeking", (e) => {
    if (!isFromActive(e)) return;
    state.isSeeking = true;
    const session = activePlaybackSession;
    if (session) {
      session.nearEndCheckPos = null;
      session.nearEndCheckAt = null;
    }
  });

  el.addEventListener("seeked", (e) => {
    if (!isFromActive(e)) return;
    state.isSeeking = false;
    const session = activePlaybackSession;
    if (session) {
      session.nearEndCheckPos = null;
      session.nearEndCheckAt = null;
    }
  });

  el.addEventListener("suspend", (e) => {
    if (!isFromActive(e)) return;
    logPlaybackEvent("suspend", { targetEl: e.currentTarget || el });
  });

  el.addEventListener("ended", (e) => {
    logPlaybackEvent("ended", { targetEl: e.currentTarget || el });
    if (!isFromActive(e)) return;
    onEnded(e);
  });

  el.addEventListener("error", async (e) => {
    const curAudio = e.currentTarget || el;
    logPlaybackEvent("error", { targetEl: curAudio, error: curAudio?.error });
    if (!isFromActive(e)) return;
    clearPlayingWatchdog();
    if (isAudioElementPlayingSilentPrimer(curAudio)) return;
    const cur = appState.get().currentTrack;
    console.warn("[audio-engine] audio error", e, curAudio?.error);

    const session = activePlaybackSession;
    if (session && session.isStale) return;
    const err = curAudio?.error || new Error("HTMLAudioElement error event");

    // ★ Drive Proxy 再生エラー時の 1 回限りのサイレント自動復旧:
    //   HttpOnly Cookie の消失・短期期限切れや一時的な中継エラーで毎曲モーダルが出るのを防ぐため、
    //   有効なトークンが残っていればセッション Cookie を force 再発行して 1 回だけ再接続する。
    const isProxyStream = session?.sourceType === "drive_proxy_stream";
    const resumeTime = resolveSafeResumePosition(curAudio, cur);
    const isMidTrack = resumeTime >= 1.5;

    if (
      isProxyStream &&
      !session?.proxyErrorRetried &&
      !pendingDriveResume &&
      !state.userPausedExplicitly &&
      cur?.id &&
      typeof getDriveToken === "function" &&
      typeof ensureDriveStreamSession === "function" &&
      typeof getDriveProxyStreamUrl === "function"
    ) {
      if (session) session.proxyErrorRetried = true;
      try {
        const token = await getDriveToken({ allowSilentRefresh: true });
        if (
          token &&
          !state.userPausedExplicitly &&
          session === activePlaybackSession &&
          !session.isStale
        ) {
          const refreshed = await ensureDriveStreamSession(token, { force: true, timeoutMs: 5000 });
          if (
            refreshed &&
            !state.userPausedExplicitly &&
            session === activePlaybackSession &&
            !session.isStale
          ) {
            const retryBaseUrl = getDriveProxyStreamUrl(cur);
            if (retryBaseUrl) {
              const sep = retryBaseUrl.includes("?") ? "&" : "?";
              const bustUrl = `${retryBaseUrl}${sep}_r=${Date.now()}`;
              recordSessionDiagEvent("proxy_error_silent_refresh_retry", `${cur.id}@${resumeTime.toFixed(1)}`);
              session.proxyNudgeInProgress = true;
              curAudio.preload = "auto";
              curAudio.src = bustUrl;
              curAudio.load();
              if (resumeTime > 0) {
                const onRetryMeta = () => {
                  if (session !== activePlaybackSession || session.isStale || state.userPausedExplicitly) return;
                  try { curAudio.currentTime = resumeTime; } catch {}
                };
                curAudio.addEventListener("loadedmetadata", onRetryMeta, { once: true });
              }
              startPlayingWatchdog(state.currentPlayAttemptId, cur, resumeTime, true);
              const rp = curAudio.play();
              if (rp && typeof rp.then === "function") {
                rp.then(() => {
                  session.proxyNudgeInProgress = false;
                  if (session !== activePlaybackSession || session.isStale || state.userPausedExplicitly) return;
                  armResumeWatchdog();
                }).catch(() => {
                  session.proxyNudgeInProgress = false;
                });
              } else {
                session.proxyNudgeInProgress = false;
              }
              return;
            }
          }
        }
      } catch (retryErr) {
        console.warn("[audio-engine] Drive proxy silent refresh retry 失敗:", retryErr);
      }
    }

    // ★ Drive Proxy 再生途中の切断判定
    if (isProxyStream && isMidTrack && !pendingDriveResume) {
      const classification = classifyDriveStreamError(err, {
        mediaErrorCode: curAudio?.error?.code,
        isMidTrack: true,
      });

      try { curAudio.pause(); } catch {}
      if (session) session.isStale = true;

      pendingDriveResume = {
        trackId: cur?.id,
        time: resumeTime,
        queueIndex: state.queueIndex,
        reason: classification.type,
        sourcePlayAttemptId: state.currentPlayAttemptId,
        createdAt: Date.now(),
        reconnectInProgress: false,
        promptShown: true,
      };

      appState.set({
        isPlaying: false,
        loadingTrackId: null,
        playbackStatus: "drive_reconnect_required",
        currentTime: resumeTime,
      });
      if (navigator.mediaSession) {
        try { navigator.mediaSession.playbackState = "paused"; } catch {}
      }
      updateMediaPositionState({ position: resumeTime, duration: cur?.duration });

      generatePlaybackDiagnostics(session, cur, err, { disconnectDecisionSource: classification.type });

      // 再接続案内を 1 回だけ表示
      triggerDrivePlaybackReconnect().catch(() => {});
      return;
    }

    // ★ 未キャッシュDrive FLACのBlobフォールバック判定
    if (shouldAttemptBlobFallback(session, cur, err)) {
      const recovered = await attemptDriveFlacBlobFallback(session, cur, state.currentPlayAttemptId, err);
      if (recovered) return;
    }

    // ★ キャッシュ済み Blob (blob: URL) の失効・MIME不備・破損キャッシュからの自己修復
    if (await attemptCachedBlobRecovery(session, cur, state.currentPlayAttemptId, err)) {
      return;
    }

    handlePlaybackFinalFailure(state.currentPlayAttemptId, cur, err);
  });
}

/**
 * 初期化（一度だけ呼ぶ）
 */
export function initAudioEngine({ onNowPlaying, onScrobble } = {}) {
  state.onNowPlaying = onNowPlaying || state.onNowPlaying || null;
  state.onScrobble = onScrobble || state.onScrobble || null;

  if (!audioEngineInitialized) {
    audioEngineInitialized = true;
    setupAudioSession();
    setupMediaSession();
    setupVisibilityGuard();
    setupTerminationCleanup();

    // ★ EQ/キー変更用の AudioContext が再生途中に通知・Siri・イヤホン等で interrupted/suspended
    //   へ落ちた場合、再生継続中であれば即座に resume して無音化を防ぐ
    onEqContextStateChange((ctxState) => {
      if (ctxState !== "suspended" && ctxState !== "interrupted") return;
      if (state.userPausedExplicitly || state.transitioning) return;
      if (activeAudioEl === mainAudioEl && mainAudioEl && !mainAudioEl.paused) {
        resumeEqContext().catch(() => {});
        resumeSessionActivator().catch(() => {});
      }
    });

    // ★ IndexedDB のトラック更新・端末間同期完了時に、現在曲・キュー・ミニプレイヤー・ロック画面へ即時反映
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("music-player:track-updated", (e) => {
        const detail = e?.detail;
        if (detail && detail.track) {
          applyUpdatedTrackToPlayer(detail.track, detail.patch);
        }
      });
      window.addEventListener("music-player:library-synced", () => {
        refreshPlayerMetadataFromDb().catch(() => {});
      });
    }
  }

  attachElementListeners(mainAudioEl);
  attachElementListeners(streamAudioEl);

  state.userVolume = clampVolume(mainAudioEl?.volume ?? 1.0);
  if (mainAudioEl) applyTrackVolume(mainAudioEl);
  if (streamAudioEl) streamAudioEl.volume = state.userVolume;

  // 起動時に EQ 設定（有効化時のみ初期化）と保存済みエフェクトを全て反映
  const pub = getPublic();
  if (pub.enableAudioEffects && mainAudioEl) {
    applyEffectsSetting(mainAudioEl, true);
    applyEqGains(pub.eqGains || {});
    applyPreamp(pub.preamp || 0);
    applyBassBoost(pub.bassBoost || 0);
    applyCompressor(pub.compressor || "off");
    applyPan(pub.pan || 0);
    applyMidSide({
      stereoWidth: pub.stereoWidth ?? 1,
      vocalRemove: pub.vocalRemove || 0,
      mono: !!pub.mono,
    });
    applyNoiseReduction(pub.noiseReduction || "off");
  }

  // 出力デバイス選択 (Androidのみ対応、iOSでは何もしない)
  if (pub.audioOutputDeviceId) {
    if (mainAudioEl) {
      setAudioOutputDevice(mainAudioEl, pub.audioOutputDeviceId).catch((e) => {
        // 失敗時は端末既定の出力に fallback。診断のためログのみ残す
        console.warn("[audio-engine] mainAudioEl 出力デバイス設定失敗", e);
      });
    }
    if (streamAudioEl) {
      setAudioOutputDevice(streamAudioEl, pub.audioOutputDeviceId).catch(() => {});
    }
  }

  // 再生速度・ピッチ維持 (audio要素プロパティのみ、AudioContext 不要)
  // ← これは iPhone ロック画面・バックグラウンド再生に影響しない安全な機能
  try {
    const rate = Number(pub.playbackRate) || 1.0;
    const preserves = pub.preservesPitch !== false;
    if (mainAudioEl) {
      mainAudioEl.playbackRate = rate;
      setPreservesPitch(mainAudioEl, preserves);
    }
    if (streamAudioEl) {
      streamAudioEl.playbackRate = rate;
      setPreservesPitch(streamAudioEl, preserves);
    }
  } catch (e) {
    // 一部の古いブラウザで playbackRate / preservesPitch が未サポート。
    // 機能が動かないだけで再生継続には影響しないので warn のみ
    console.warn("[audio-engine] playbackRate/preservesPitch 設定失敗", e);
  }

  // audio.loop は使わない（iOS のロック画面挙動に影響するため）。
  // 単曲リピートは onEnded → advanceFromEnded の JS 制御で実装する。
  if (mainAudioEl) mainAudioEl.loop = false;
  if (streamAudioEl) streamAudioEl.loop = false;
}

/**
 * トラック情報の更新（バックグラウンドメタデータ抽出・編集・同期）を
 * 再生中キュー・appState.currentTrack・ミニプレイヤー・ロック画面(MediaSession)へ即時反映する
 * @param {object} updatedTrack
 * @param {object} [patch]
 */
export function applyUpdatedTrackToPlayer(updatedTrack, patch = null) {
  if (!updatedTrack || !updatedTrack.id) return;
  const id = updatedTrack.id;

  // キュー内の該当トラックを最新情報に更新
  for (let i = 0; i < state.queue.length; i++) {
    if (state.queue[i] && state.queue[i].id === id) {
      state.queue[i] = { ...state.queue[i], ...updatedTrack };
    }
  }
  if (Array.isArray(state.origQueue)) {
    for (let i = 0; i < state.origQueue.length; i++) {
      if (state.origQueue[i] && state.origQueue[i].id === id) {
        state.origQueue[i] = { ...state.origQueue[i], ...updatedTrack };
      }
    }
  }

  const cur = appState.get().currentTrack;
  if (!cur || cur.id !== id) return;

  // playCount / lastPlayedAt のみの更新時は UI 再描画やアートワーク破棄を起こさない
  if (patch && typeof patch === "object") {
    const keys = Object.keys(patch);
    if (keys.length > 0 && keys.every((k) => k === "playCount" || k === "lastPlayedAt" || k === "_noEmbeddedArt")) {
      Object.assign(cur, patch);
      return;
    }
  }

  // アートワークが更新・補完された場合は ID キャッシュを解放して新 URL を生成させる
  if (
    !patch ||
    patch.artworkBlob !== undefined ||
    patch.artworkDataUrl !== undefined ||
    (!cur.artworkBlob && updatedTrack.artworkBlob) ||
    (!cur.artworkDataUrl && updatedTrack.artworkDataUrl)
  ) {
    releaseArtwork(id);
  }

  const mergedCur = { ...cur, ...updatedTrack };
  const nextDur = (mergedCur.duration && mergedCur.duration > 0)
    ? mergedCur.duration
    : (appState.get().duration || 0);

  appState.set({
    currentTrack: mergedCur,
    duration: nextDur,
  });
  updateMediaSessionMetadata(mergedCur);
}

/**
 * IndexedDB から指定トラックの最新レコードを読み出し、プレイヤー状態に反映する（非同期・ノンブロッキング）
 * @param {string} trackId
 */
function hydrateTrackMetadata(trackId) {
  if (!trackId) return;
  getTrack(trackId)
    .then((dbTrack) => {
      if (dbTrack && dbTrack.id === trackId) {
        applyUpdatedTrackToPlayer(dbTrack);
      }
    })
    .catch(() => {});
}

/**
 * ライブラリ同期完了時などに IndexedDB の全トラック最新メタデータを現在曲とキューに再反映する
 */
export async function refreshPlayerMetadataFromDb() {
  try {
    const cur = appState.get().currentTrack;
    if (!cur && state.queue.length === 0) return;
    const allTracks = await getAllTracks();
    if (!Array.isArray(allTracks) || allTracks.length === 0) return;
    const trackMap = new Map(allTracks.map((t) => [t.id, t]));

    for (let i = 0; i < state.queue.length; i++) {
      const fresh = trackMap.get(state.queue[i]?.id);
      if (fresh) state.queue[i] = { ...state.queue[i], ...fresh };
    }
    if (Array.isArray(state.origQueue)) {
      for (let i = 0; i < state.origQueue.length; i++) {
        const fresh = trackMap.get(state.origQueue[i]?.id);
        if (fresh) state.origQueue[i] = { ...state.origQueue[i], ...fresh };
      }
    }
    if (cur && trackMap.has(cur.id)) {
      applyUpdatedTrackToPlayer(trackMap.get(cur.id));
    }
  } catch (e) {
    console.warn("[audio-engine] refreshPlayerMetadataFromDb 失敗", e);
  }
}

/**
 * preservesPitch 属性をセット (Safari は webkitPreservesPitch)
 */
function setPreservesPitch(el, val) {
  if (!el) return;
  if ("preservesPitch" in el) el.preservesPitch = val;
  if ("mozPreservesPitch" in el) el.mozPreservesPitch = val;
  if ("webkitPreservesPitch" in el) el.webkitPreservesPitch = val;
}

/**
 * 再生速度・ピッチ維持を更新する外部 API
 * @param {number} rate
 * @param {boolean} preservePitch
 */
export function setPlaybackRate(rate, preservePitch = true) {
  const r = Math.max(0.25, Math.min(4, Number(rate) || 1));
  const preserves = !!preservePitch;
  if (mainAudioEl) {
    try {
      mainAudioEl.playbackRate = r;
      setPreservesPitch(mainAudioEl, preserves);
    } catch (e) {
      console.warn("mainAudioEl playbackRate 適用失敗", e);
    }
  }
  if (streamAudioEl) {
    try {
      streamAudioEl.playbackRate = r;
      setPreservesPitch(streamAudioEl, preserves);
    } catch (e) {
      console.warn("streamAudioEl playbackRate 適用失敗", e);
    }
  }
}

/**
 * 現在再生中の曲のキー（音程）を変更し、曲データに固定保存する
 * @param {number} semitones -12 〜 +12 (0 で原曲キーに戻す)
 * @returns {number} 適用された半音シフト量
 */
export function setKeyShift(semitones) {
  const shift = Math.max(-12, Math.min(12, Math.round(Number(semitones) || 0)));
  const cur = appState.get().currentTrack;
  if (cur && cur.id) {
    cur.keyShift = shift;
    updateTrack(cur.id, { keyShift: shift }).catch(() => {});
  }
  // ギャップレス待機要素 (streamAudioEl) でローカル／キャッシュ曲を再生中の場合、
  // streamAudioEl は Web Audio 非接続のため、キーシフト有効化時に mainAudioEl へシームレスに引き継ぐ
  if (
    shift !== 0 &&
    audioEl &&
    streamAudioEl &&
    audioEl === streamAudioEl &&
    mainAudioEl &&
    activePlaybackSession?.sourceType === "cached_blob" &&
    cur
  ) {
    const resumeTime = audioEl.currentTime || 0;
    const wasPlaying = !audioEl.paused;
    appState.set({ currentKeyShift: shift });
    teardownStandby();
    if (wasPlaying) {
      loadAndPlay(cur, { startTime: resumeTime }).catch(() => {});
    } else {
      setActiveAudioElement(mainAudioEl);
      applyKeyShift(shift, mainAudioEl);
    }
    return shift;
  }
  applyKeyShift(shift, audioEl);
  appState.set({ currentKeyShift: shift });
  return shift;
}

/**
 * 現在適用中のキーシフト量を取得 (半音単位, 0 = 原曲)
 * @returns {number}
 */
export function getKeyShift() {
  return getCurrentKeyShift();
}

function clampVolume(v) {
  if (!isFinite(v)) return 1;
  return Math.max(0, Math.min(1, v));
}

/**
 * ユーザー音量設定とトラック情報から実効音量を計算
 * 非破壊ノーマライズ適用曲の場合は normalizedGainDb (<= 0.05) に応じて減衰
 * @param {number} userVol ユーザー設定音量 (0.0〜1.0)
 * @param {object} [track] 対象トラック
 * @returns {number}
 */
export function computeTrackVolume(userVol, track) {
  const base = clampVolume(isFinite(userVol) ? userVol : 1.0);
  if (!track) return base;
  if (track.normalized && track.normalizedType === "non-destructive" && typeof track.normalizedGainDb === "number") {
    const gainLinear = Math.min(1.0, Math.pow(10, track.normalizedGainDb / 20));
    return clampVolume(base * gainLinear);
  }
  return base;
}

/**
 * 対象の <audio> 要素に実効音量を適用
 * @param {HTMLAudioElement} [targetEl]
 * @param {object} [targetTrack]
 */
let applyingInternalVolume = false;
let lastInternalVolumeValue = 1.0;
let lastInternalVolumeAt = 0;

export function applyTrackVolume(targetEl = audioEl, targetTrack = appState.get().currentTrack) {
  if (!targetEl) return;
  const nextVol = computeTrackVolume(state.userVolume, targetTrack);
  applyingInternalVolume = true;
  lastInternalVolumeValue = nextVol;
  lastInternalVolumeAt = Date.now();
  try {
    targetEl.volume = nextVol;
  } finally {
    // volumechange はブラウザによって非同期(macrotask)配送されるため、
    // microtask 解除後も lastInternalVolumeValue / At で保護する
    Promise.resolve().then(() => { applyingInternalVolume = false; });
  }
}

/**
 * 保存された設定から実効再生速度を取得
 * @returns {number}
 */
export function getEffectivePlaybackRate() {
  const pub = getPublic();
  return Math.max(0.25, Math.min(4, Number(pub.playbackRate) || 1.0));
}

/**
 * iOS Safari / WebKit の CoreAudio が確実に有効な音声ストリームとして認識・再生維持できる
 * 100ms (8000Hz, 8bit Mono, 800サンプル) の無音 PCM WAV Data URI を生成する。
 * (0サンプルの空WAVヘッダでは iOS で即座に終了・エラーとなり User Gesture 保持に失敗するため)
 */
function createSilentWavDataUri() {
  const numSamples = 800;
  const buf = new Uint8Array(44 + numSamples);
  const view = new DataView(buf.buffer);
  buf.set([0x52, 0x49, 0x46, 0x46], 0); // "RIFF"
  view.setUint32(4, 36 + numSamples, true);
  buf.set([0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20], 8); // "WAVEfmt "
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 8000, true);
  view.setUint32(28, 8000, true);
  view.setUint16(32, 1, true);
  view.setUint16(34, 8, true);
  buf.set([0x64, 0x61, 0x74, 0x61], 36); // "data"
  view.setUint32(40, numSamples, true);
  buf.fill(0x80, 44);
  let bin = "";
  for (let i = 0; i < buf.length; i++) {
    bin += String.fromCharCode(buf[i]);
  }
  const b64 = typeof btoa === "function" ? btoa(bin) : Buffer.from(buf).toString("base64");
  return "data:audio/wav;base64," + b64;
}

const SILENT_AUDIO_URI = createSilentWavDataUri();

let audioElementsUnlocked = false;
const unlockedAudioElements = new WeakSet();

/**
 * ユーザーの最初の操作（pointerdown / click / keydown）で
 * mainAudioEl と streamAudioEl の両方を安全にアンロックする（iOS Safari Autoplay解除）
 */
export function unlockAudioElementsOnUserGesture() {
  setupAudioSession();

  const elements = [mainAudioEl, streamAudioEl].filter(Boolean);
  if (elements.length === 0) return;

  let allHandled = true;
  for (const el of elements) {
    if (unlockedAudioElements.has(el)) continue;
    if (!el.paused && el.src && !el.src.startsWith("data:audio/wav")) {
      unlockedAudioElements.add(el);
      continue;
    }
    if (state.transitioning) {
      allHandled = false;
      continue;
    }
    unlockedAudioElements.add(el);
    try {
      if (!el.src || el.src === "" || el.src.startsWith("data:audio/wav")) {
        el.loop = false;
        el.src = SILENT_AUDIO_URI;
      }
      const p = el.play();
      if (p && typeof p.then === "function") {
        p.catch(() => {});
      }
    } catch (_) {}
  }
  if (allHandled) {
    audioElementsUnlocked = true;
  }
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  const unlockOnce = () => {
    unlockAudioElementsOnUserGesture();
    window.removeEventListener("pointerdown", unlockOnce, true);
    window.removeEventListener("click", unlockOnce, true);
    window.removeEventListener("keydown", unlockOnce, true);
  };
  window.addEventListener("pointerdown", unlockOnce, { capture: true, once: true });
  window.addEventListener("click", unlockOnce, { capture: true, once: true });
  window.addEventListener("keydown", unlockOnce, { capture: true, once: true });
}

/**
 * ユーザー操作 (click / tap) の同期コールスタック内で audio 要素を即座に起動する。
 *
 * モバイルブラウザ (iOS Safari / WebKit / Android Chrome 等) は、ユーザー操作起点で
 * 直ちに play() を呼ばないと、直後の await (IndexedDB や Drive 通信) で User Gesture
 * トークンが失効し、その後の play() が Autoplay 制限でブロックされて一時停止状態のままになる。
 * 同期スタック内で 100ms 無音 WAV ループを再生開始しておくことで、非同期ロード完了後に
 * 本体の音源を即座にワンタップで鳴らすことができる。
 * @param {HTMLAudioElement} [targetEl]
 */
function primeAudioElement() {
  try {
    setupAudioSession();
    unlockAudioElementsOnUserGesture();
    if (audioEl) {
      // 既にアクティブ再生中の場合は無音WAV代入をスキップ（音切れ・AbortError防止）
      if (!audioEl.paused && audioEl.src && !audioEl.src.startsWith("data:audio/wav")) {
        return;
      }
      state.transitioning = true;
      state.userPausedExplicitly = false;
      audioEl.loop = true;
      if (audioEl.src !== SILENT_AUDIO_URI) {
        audioEl.src = SILENT_AUDIO_URI;
      }
      primePromise = audioEl.play();
      if (primePromise && typeof primePromise.catch === "function") {
        primePromise.catch(() => {});
      }
    }
  } catch (e) {
    console.warn("[audio-engine] primeAudioElement 失敗", e);
  }
}

/* ============ 外部API ============ */

export async function playTrackImmediate(track) {
  if (!track) return;
  unlockAudioElementsOnUserGesture();
  const memBlob = getUsableMemoryBlob(track);
  if (memBlob) {
    const objectUrl = createPlayableBlobUrl(memBlob, track);
    if (objectUrl) {
      playPreloadedSync(state.queueIndex, track, objectUrl);
      return;
    }
  }
  const prewarmed = prewarmCache.get(track.id);
  if (prewarmed && prewarmed.objectUrl) {
    if (prewarmed.isStream && shouldBypassDriveStreaming(track)) {
      prewarmCache.delete(track.id);
    } else {
      prewarmCache.delete(track.id);
      playPreloadedSync(state.queueIndex, track, prewarmed.objectUrl, { isDirectStream: prewarmed.isStream });
      return;
    }
  }
  primeAudioElement();
  await loadAndPlay(track);
}

export async function setQueueAndPlay(tracks, startIndex = 0) {
  unlockAudioElementsOnUserGesture();
  // ユーザー操作(曲タップ等)起点でセッションアクティベータを生成しておく。
  resumeSessionActivator();
  // 新しいキューを開始するので、旧キュー由来のプリロードは破棄
  clearPreload();
  state.consecutiveSkips = 0;
  state.queue = tracks.slice();
  state.queueIndex = Math.max(0, Math.min(startIndex, tracks.length - 1));
  state.origQueue = null;
  appState.set({ queue: state.queue.map((t) => t.id), queueIndex: state.queueIndex });
  if (appState.get().shuffleMode) {
    shuffleCurrentQueue();
  }
  const cur = state.queue[state.queueIndex];
  if (!cur) return;

  // ★ ユーザー操作（タップ）の同期コールスタックで即座に再生を開始（再生ボタンを押さずに即再生）
  // 1. インメモリ Blob キャッシュにある場合は 0ms で即座に再生 (User Gesture 100% 保持・ラグ 0ms)
  const memBlob = getUsableMemoryBlob(cur);
  if (memBlob) {
    const objectUrl = createPlayableBlobUrl(memBlob, cur);
    if (objectUrl) {
      playPreloadedSync(state.queueIndex, cur, objectUrl);
      return;
    }
  }

  // 2. もし prewarmCache に既に URL (Object URL または ダイレクトストリーム URL) があれば完全同期で即座に再生 (ラグ 0ms)
  const prewarmed = prewarmCache.get(cur.id);
  if (prewarmed && prewarmed.isStream && shouldBypassDriveStreaming(cur)) {
    prewarmCache.delete(cur.id);
    prewarmed.objectUrl = null;
  }
  if (prewarmed && prewarmed.objectUrl) {
    prewarmCache.delete(cur.id);
    playPreloadedSync(state.queueIndex, cur, prewarmed.objectUrl, { isDirectStream: prewarmed.isStream });
    return;
  }

  // 2.5. 未キャッシュ確定 (cached === false または _cachedBlobKeySet で不在確定) の Drive 曲で
  //      プロキシセッション確立済みなら同期開始（IDB 往復・primeAudioElement 待ちを完全省略）
  const pubStart = getPublic() || {};
  const knownUncached = cur.cached === false || hasCachedBlobSync(cur.id) === false;
  if (
    pubStart.driveProxyStreamEnabled &&
    isDriveTrack(cur) &&
    knownUncached &&
    isDriveStreamSessionReady()
  ) {
    const proxyUrl = getDriveProxyStreamUrl(cur);
    if (proxyUrl) {
      playPreloadedSync(state.queueIndex, cur, proxyUrl, { isDirectStream: true });
      return;
    }
  }

  // 3. まだメモリにない場合: ユーザー操作コンテキスト内で同期プライミングを行い
  //    ブラウザの User Gesture 失効を防ぎ、ワンタップで即座に再生させる
  primeAudioElement();

  await loadAndPlay(cur);
}

/**
 * 「次へ」ボタン用：ユーザが明示的に次の曲を要求している。
 * リピートモードに依らず必ず次の曲に進む（末尾なら停止 or all 時は先頭へ）。
 *
 * 注: 自然終了時の挙動は onEnded → advanceFromEnded で別途扱う。
 *     repeat="one" の効果はそちら（曲ループ）にのみ適用する。
 */
export async function playNext() {
  unlockAudioElementsOnUserGesture();
  if (state.queue.length === 0) return;
  const repeat = appState.get().repeatMode;
  let next = state.queueIndex + 1;
  if (next >= state.queue.length) {
    if (repeat === "all" || state.queue.length === 1) {
      next = 0;
    } else {
      // 複数曲・リピートなしの末尾で「次へ」が押された場合:
      // iOS ロック画面でスキップボタンが消える・無効化されるのを防ぐため先頭曲へ戻す
      next = 0;
    }
  }
  // 単一曲キューで同一曲の場合は頭出しシーク＆再生
  if (state.queue.length === 1 || next === state.queueIndex) {
    state.userPausedExplicitly = false;
    try { audioEl.currentTime = 0; } catch {}
    try { await audioEl.play(); } catch {}
    return;
  }
  const t = state.queue[next];
  if (!t) return;
  // ギャップレス: スタンバイ要素が次曲を読み込み済みなら要素切替だけで遷移
  const sb = consumeStandby(t);
  if (sb) {
    noteTransition("next", "standby", t);
    playPreloadedSync(next, t, sb.url, { standbyEl: sb.el });
    return;
  }
  // プリロード済みの曲なら同期高速パスで即再生 (ロック画面の「次へ」操作でも
  // 音が途切れないように)。それ以外は通常の loadAndPlay。
  if (state.preloadUrl && state.preloadTrackId === t.id) {
    noteTransition("next", "preloaded", t);
    playPreloadedSync(next, t, state.preloadUrl);
    return;
  }
  const memBlob = getUsableMemoryBlob(t);
  if (memBlob) {
    const objectUrl = createPlayableBlobUrl(memBlob, t);
    if (objectUrl) {
      noteTransition("next", "preloaded", t);
      playPreloadedSync(next, t, objectUrl);
      return;
    }
  }
  const prewarmed = prewarmCache.get(t.id);
  if (prewarmed && prewarmed.objectUrl) {
    if (prewarmed.isStream && shouldBypassDriveStreaming(t)) {
      prewarmCache.delete(t.id);
    } else {
      prewarmCache.delete(t.id);
      noteTransition("next", "preloaded", t);
      playPreloadedSync(next, t, prewarmed.objectUrl, { isDirectStream: prewarmed.isStream });
      return;
    }
  }
  const pubNext = getPublic() || {};
  const nextKnownUncached = !t.cached || hasCachedBlobSync(t.id) === false;
  if (
    pubNext.driveProxyStreamEnabled &&
    isDriveTrack(t) &&
    isDriveStreamSessionReady() &&
    nextKnownUncached &&
    hasCachedBlobSync(t.id) !== true
  ) {
    const proxyUrl = getDriveProxyStreamUrl(t);
    if (proxyUrl) {
      noteTransition("next", "preloaded", t);
      playPreloadedSync(next, t, proxyUrl, { isDirectStream: true });
      return;
    }
  }
  noteTransition("next", "load", t);
  state.queueIndex = next;
  appState.set({ queueIndex: next });
  primeAudioElement();
  await loadAndPlay(t);
}

/**
 * 「自然終了時に次に再生されるべきトラックの index」を返す（再生用）。
 *   - repeat="one"  : 同一曲ループは呼出側 (advanceFromEnded) が別途処理 → -1
 *   - キュー末尾 + repeat="all" : 先頭 (0) へ
 *   - キュー末尾 + repeat!="all": 次は無い → -1
 * シャッフルは shuffleCurrentQueue で事前に並べ替え済みのため、次曲は
 * 決定的 (queueIndex + 1) であり、プリロードできる。
 *
 * ★ 単一曲キュー + repeat="all" のときは next === queueIndex (= 同一曲) を返す。
 *   この「次が現在と同じ」ケースは advanceFromEnded が同期ループ再生で扱い、
 *   schedulePreload は「現在曲のプリロードは不要」としてスキップする。
 *   (以前ここで -1 を返していたため単一曲 repeat=all が停止する回帰があった)
 */
function computeNextIndex() {
  if (state.queue.length === 0) return -1;
  const repeat = appState.get().repeatMode;
  if (repeat === "one") return -1; // 同一曲ループは advanceFromEnded が処理
  let next = state.queueIndex + 1;
  if (next >= state.queue.length) {
    if (repeat === "all") next = 0;
    else return -1;
  }
  return next;
}

/**
 * プリロード済み object URL を破棄してフィールドをクリアする。
 * in-flight の getBlob を無効化するため token も進める。
 */
function clearPreload() {
  teardownStandby();
  if (state.preloadUrl) {
    try { URL.revokeObjectURL(state.preloadUrl); } catch {}
  }
  state.preloadUrl = null;
  state.preloadTrackId = null;
  state.preloadingId = null;
  state.preloadToken++; // in-flight の getBlob を stale 化して破棄させる
}

/* ============ ギャップレス用スタンバイ要素 (次曲の先読み再生) ============ */

// 次曲を「非アクティブ側の要素」に src セット + load() 済みの状態で待機させる
// ための記録。URL プリロード (state.preloadUrl) と対になる仕組みで、
// 遷移時は要素を切り替えて play() するだけで次曲が鳴る (読み込み時間が消える)。
// 制約:
//   - Web Audio グラフ (EQ / キーチェンジ) が未接続のときだけ有効。
//     グラフは createMediaElementSource で要素に固定されるため、接続済みの
//     セッションでは従来の playPreloadedSync (同一要素への src 差替) に任せる。
//   - 対象は blob 経路 (ローカル / キャッシュ済み) のみ。Drive ストリームは対象外。
let standbyState = null; // { trackId, el, url, ready, onReady, onError } | null

/**
 * スタンバイを破棄する。待機要素がアクティブ要素でなければ src を外して
 * デコーダを解放し、object URL を revoke する。
 * 消費済み (standbyState = null 化済み) の場合は何もしない。
 */
function teardownStandby() {
  const rec = standbyState;
  if (!rec) return;
  standbyState = null;
  const el = rec.el;
  if (el) {
    try { el.removeEventListener("canplay", rec.onReady); } catch {}
    try { el.removeEventListener("error", rec.onError); } catch {}
    if (el !== activeAudioEl) {
      try { el.pause(); } catch {}
      try { el.removeAttribute("src"); } catch {}
      try { el.currentTime = 0; } catch {}
      try { el.load(); } catch {}
    }
  }
  if (rec.url) {
    try { URL.revokeObjectURL(rec.url); } catch {}
  }
}

/**
 * 次曲を非アクティブ要素へ先読みする (schedulePreload の getBlob 完了時に呼ぶ)。
 * blob からスタンバイ専用の object URL を作るため、state.preloadUrl の
 * ライフサイクルとは独立に破棄できる。
 */
function prepareStandby(track, blob) {
  teardownStandby();
  if (!track || !track.id || !blob) return;
  // iPhone / iPad (iOS / iPadOS WebKit) では曲終了時に別 <audio> 要素へ切り替えると
  // AVAudioSession・ロック画面・コントロールセンターが途切れて無音化・操作不能になるため、
  // 同一要素の同期 src 差替 (playPreloadedSync) を優先する
  if (isAppleDevice()) return;
  const pub = getPublic() || {};
  if (pub.enableGaplessStandby === false) return;
  if (pub.enableAudioEffects) return;
  if (isEqWired()) return;
  const shift = (typeof track.keyShift === "number" && !isNaN(track.keyShift)) ? track.keyShift : 0;
  if (shift !== 0) return;
  const el = activeAudioEl === mainAudioEl ? streamAudioEl : mainAudioEl;
  if (!el || el === activeAudioEl) return;
  let url;
  try {
    url = createPlayableBlobUrl(blob, track);
    if (!url) return;
  } catch {
    return;
  }
  const rec = { trackId: track.id, el, url, ready: false, onReady: null, onError: null };
  rec.onReady = () => { if (standbyState === rec) rec.ready = true; };
  rec.onError = () => { if (standbyState === rec) teardownStandby(); };
  standbyState = rec;
  try {
    el.addEventListener("canplay", rec.onReady);
    el.addEventListener("error", rec.onError);
    el.preload = "auto";
    el.src = url;
    el.load();
  } catch {
    teardownStandby();
  }
}

/**
 * 遷移先トラックに対するスタンバイが使えるか検証し、使える場合は記録を
 * 消費 (URL の所有権は遷移先の currentObjectUrl へ移るため revoke しない)
 * して { el, url } を返す。使えない場合は null。
 * ゲートは準備時と同じ条件を遷移直前に再確認する (途中で EQ を有効化した等)。
 */
function consumeStandby(track) {
  const rec = standbyState;
  // 診断用: 消費前のスタンバイ状態を覗き見として残す (noteTransition が参照する)
  lastStandbyPeek = {
    trackId: track?.id ?? null,
    prepared: !!(rec && track && rec.trackId === track.id),
    ready: !!(rec && track && rec.trackId === track.id && rec.ready),
  };
  if (!rec || !track || rec.trackId !== track.id) return null;
  const pub = getPublic() || {};
  const shift = (typeof track.keyShift === "number" && !isNaN(track.keyShift)) ? track.keyShift : 0;
  const usable =
    !isAppleDevice() &&
    rec.ready &&
    rec.el &&
    rec.el !== activeAudioEl &&
    rec.el.src === rec.url &&
    pub.enableGaplessStandby !== false &&
    !pub.enableAudioEffects &&
    !isEqWired() &&
    shift === 0;
  if (!usable) {
    // 要素の src 不一致、または設定・EQ・キーシフト等でスタンバイ利用不可になった場合は確実に解放する
    if (isAppleDevice() || (rec.el && rec.el.src !== rec.url) || pub.enableGaplessStandby === false || pub.enableAudioEffects || isEqWired() || shift !== 0) {
      teardownStandby();
    }
    return null;
  }
  standbyState = null;
  try { rec.el.removeEventListener("canplay", rec.onReady); } catch {}
  try { rec.el.removeEventListener("error", rec.onError); } catch {}
  return { el: rec.el, url: rec.url };
}

/** テスト専用: スタンバイ準備を直接駆動し、現在の記録を返す */
export function _prepareStandbyForTest(track, blob) {
  prepareStandby(track, blob);
  return standbyState;
}

/** テスト専用: 現在のスタンバイ記録を返す */
export function _getStandbyForTest() {
  return standbyState;
}

/** テスト専用: スタンバイを破棄する */
export function _teardownStandbyForTest() {
  teardownStandby();
}

/* ============ 曲間遷移の診断記録 (記録のみ・再生挙動は変更しない) ============ */

// 最後の曲間遷移について、方式と所要時間を記録する。
// 「スタンバイが使われたか / 使われなかったなら準備はできていたか /
//   終了から次曲の playing まで何 ms か」を実機で切り分けるための証拠。
// 記録するのは方式・真偽値・ミリ秒・時刻のみ (§16: 秘密情報は含めない)。
// プロセスが死んでも残るよう localStorage の専用キーにも保存する
// (同期される設定とは分離した診断専用キー)。
const TRANSITION_DIAG_KEY = "music-player.transition-diag";
let lastTransitionDiag = null; // { via, type, gapMs, standbyPrepared, standbyReady, at, startedAtMs }
let lastStandbyPeek = null; // consumeStandby が最後に見たスタンバイ状態 { trackId, prepared, ready }

function saveTransitionDiag() {
  if (!lastTransitionDiag) return;
  try {
    const { via, type, gapMs, standbyPrepared, standbyReady, at } = lastTransitionDiag;
    localStorage.setItem(TRANSITION_DIAG_KEY, JSON.stringify({ via, type, gapMs, standbyPrepared, standbyReady, at }));
  } catch {}
}

function loadTransitionDiag() {
  if (lastTransitionDiag) return lastTransitionDiag;
  try {
    const raw = localStorage.getItem(TRANSITION_DIAG_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && typeof parsed.type === "string") {
      lastTransitionDiag = { ...parsed, startedAtMs: null };
      return lastTransitionDiag;
    }
  } catch {}
  return null;
}

/**
 * 曲間遷移の開始を記録する (advanceFromEnded / playNext の各分岐から呼ぶ)。
 * gapMs は次曲の 'playing' イベント受信時に埋まる。
 */
function noteTransition(via, type, track) {
  const peek = lastStandbyPeek && track && lastStandbyPeek.trackId === track.id ? lastStandbyPeek : null;
  lastTransitionDiag = {
    via,
    type,
    gapMs: null,
    standbyPrepared: peek ? peek.prepared : false,
    standbyReady: peek ? peek.ready : false,
    at: new Date().toISOString(),
    startedAtMs: Date.now(),
  };
  saveTransitionDiag();
}

/** テスト専用: 最後の曲間遷移の診断記録を返す */
export function _getLastTransitionDiagForTest() {
  return loadTransitionDiag();
}

/**
 * 「次に再生されるトラック」の blob を先読みして object URL を用意する。
 *
 * 現在の曲が再生開始した直後に呼ぶことで、ended までの数分間に余裕をもって
 * IndexedDB 読み出しを完了させ、ended 時には同期的に再生開始できる状態にする。
 *
 * - 既に正しい曲をプリロード済みなら何もしない
 * - 次曲が無い (末尾 + リピートなし / 単曲リピート) ならクリアのみ
 * - token で世代管理し、曲が変わって stale になった結果は破棄する
 */
function schedulePreload() {
  const nextIndex = computeNextIndex();
  if (nextIndex < 0) { clearPreload(); return; }
  // 次が現在と同じ曲 (単一曲キュー + repeat=all) は既にロード済みなのでプリロード不要。
  // advanceFromEnded が同期ループ再生で扱う。
  if (nextIndex === state.queueIndex) { clearPreload(); return; }
  const track = state.queue[nextIndex];
  if (!track || !track.id) { clearPreload(); return; }
  // 既に正しい曲をプリロード済み → 再取得不要
  if (state.preloadTrackId === track.id && state.preloadUrl) return;
  // 既に同じ曲を取得中 → 二重 getBlob を避ける (setShuffle/setRepeat 連打対策)
  if (state.preloadingId === track.id) return;
  // 次曲 blob が無い状態での再確認スロットリング:
  // timeupdate のプリロード監視が毎回 IndexedDB を叩き続けるのを防ぐ
  if (
    state.preloadMissId === track.id &&
    Date.now() - state.preloadMissAt < 15000 &&
    (!state.preloadUrl || state.preloadTrackId === track.id)
  ) return;

  // 古いプリロード (別曲) を破棄して新規取得 (clearPreload が token++ で in-flight を無効化)
  clearPreload();
  const token = state.preloadToken;
  const targetId = track.id;
  state.preloadingId = targetId;

  const pub = getPublic() || {};
  const shouldOnlyUseCached = Boolean(pub.driveProxyStreamEnabled && isDriveTrack(track));
  const preloadPromise = shouldOnlyUseCached
    ? hasCachedBlob(targetId).then((cached) => (cached ? getBlob(targetId) : null))
    : getBlob(targetId);

  preloadPromise
    .then(async (rawBlob) => {
      // 取得中に曲が変わっていたら破棄 (stale)
      if (token !== state.preloadToken) return;
      if (!rawBlob) {
        // ミスを記録し、再確認を15秒間隔に間引く（監視の IDB 連打防止）。
        // ended 時は従来通り fallback (loadAndPlay / 同期プロキシ遷移) で扱う。
        state.preloadMissId = targetId;
        state.preloadMissAt = Date.now();
        // プロキシ再生では次曲が未キャッシュのままだと遷移時にストリーム開始待ち
        // （数秒の曲間）になる。再生中に次曲を先行キャッシュし、完了したら
        // プリロードし直して blob 経路で遷移できるようにする。
        // 取得は端末から Drive へ直接行うため中継サーバーの転送量は増えない。
        if (
          shouldOnlyUseCached &&
          pub.gdriveAutoCache !== false &&
          !activeBackgroundCacheTrackId &&
          appState.get().playbackStatus === "playing"
        ) {
          startBackgroundDriveCache(targetId, Date.now(), () => {
            if (state.preloadMissId === targetId) {
              state.preloadMissId = null;
              state.preloadMissAt = 0;
            }
            schedulePreload();
          });
        }
        return;
      }
      if (state.preloadMissId === targetId) {
        state.preloadMissId = null;
        state.preloadMissAt = 0;
      }
      if (isCachedBlobSuspect(rawBlob, track)) {
        evictMemoryBlob(targetId);
        if (isDriveTrack(track)) deleteCachedBlob(targetId).catch(() => {});
        return;
      }
      let blob = rawBlob;
      if (isAppleDevice() && !blob._detachedInMemory && !blob._headerVerified) {
        blob = await detachIdbBlobForPlayback(blob, track);
        if (token !== state.preloadToken) return;
        if (!blob) {
          evictMemoryBlob(targetId);
          if (isDriveTrack(track)) deleteCachedBlob(targetId).catch(() => {});
          return;
        }
        putMemoryBlob(targetId, blob);
      }
      const url = createPlayableBlobUrl(blob, track);
      if (!url) return;
      // createObjectURL までの間に再度変化していないか最終確認
      if (token !== state.preloadToken) {
        try { URL.revokeObjectURL(url); } catch {}
        return;
      }
      state.preloadTrackId = targetId;
      state.preloadUrl = url;
      // ギャップレス: 同じ blob で非アクティブ要素も先読みしておく
      prepareStandby(track, blob);
    })
    .catch((e) => console.warn("[audio-engine] 次曲プリロード失敗", e))
    .finally(() => {
      // この取得が現在の世代のものであれば in-flight フラグを解除。
      // (古い世代なら、より新しい schedulePreload が preloadingId を所有しているので触らない)
      if (token === state.preloadToken) state.preloadingId = null;
    });
}

/**
 * プリロード済み URL を使って「同期的に」次曲を再生開始する。
 *
 * ★ iOS バックグラウンド自動遷移の核心。
 *   この関数は ended イベントハンドラの同期実行コンテキストから呼ばれ、
 *   await を一切挟まずに audioEl.src 差替 → audioEl.play() まで到達する。
 *   これにより iOS Safari が音声停止を検知して JS を suspend / audio session を
 *   解放する前に次曲再生を開始でき、画面オフのまま音が途切れず次へ進む。
 *
 *   getBlob (IndexedDB) や waitForLoadedMetadata は呼ばない (どちらも await が
 *   必要でバックグラウンドで遅延するため)。duration はパース済みの
 *   track.duration を使って MediaSession に渡すので loadedmetadata 待ちは不要。
 */
function playPreloadedSync(index, track, url, { isDirectStream = false, standbyEl = null } = {}) {
  // 防御: url が無い場合は同期再生できないので通常パスへフォールバック。
  // (呼び出し側は state.preloadUrl を真偽判定済みだが、念のため)
  if (!url) {
    state.queueIndex = index;
    appState.set({ queueIndex: index });
    loadAndPlay(track).catch((e) => console.warn("[audio-engine] loadAndPlay 失敗", e));
    return;
  }

  const useStandby = !!standbyEl;

  const session = beginPlaybackSession(track, index, 0);
  const myAttemptId = session.playAttemptId;

  resetSession(track?.id);
  // この遷移の世代トークンを採番。clearTransitioning はこの世代が最新の
  // ときだけ transitioning を解除する (連打時に古い遷移が新しい遷移の
  // フラグを倒さないようにするため)。
  const myToken = ++state.transitionToken;
  state.transitioning = true;

  const oldUrl = state.currentObjectUrl;
  state.queueIndex = index;
  state.currentObjectUrl = url;
  state.isDirectStream = !!isDirectStream;
  state.streamFallbackInProgress = false;
  // プリロード枠を消費 (URL は currentObjectUrl に移譲したので一致時は revoke しない。
  // 別 URL へ切り替える場合はリーク防止のため確実に revoke する)
  if (state.preloadUrl && state.preloadUrl !== url && state.preloadUrl.startsWith("blob:")) {
    try { URL.revokeObjectURL(state.preloadUrl); } catch {}
  }
  state.preloadUrl = null;
  state.preloadTrackId = null;
  state.preloadingId = null;
  state.preloadToken++;
  abortActiveBackgroundCache(track?.id);

  // ★ キーチェンジ（音程変更）の反映: track に固定された keyShift または 0 (前曲の値は絶対流用しない)
  const trackKeyShift = session.requestedKeyShift;

  const pub = getPublic() || {};
  const isEffectsActive = !!pub.enableAudioEffects;
  const isKeyShiftActive = trackKeyShift !== 0;
  const needsWebAudio = isEffectsActive || isKeyShiftActive;

  if (useStandby) {
    // ★ ギャップレス: スタンバイ要素は次曲を読み込み済み。src は差し替えず、
    //    アクティブ要素を切り替えるだけで即座に鳴らせる。
    //    呼出側 (consumeStandby) で EQ / キーチェンジ未使用を再確認済みのため
    //    Web Audio への接続は行わない (keyShift は 0 固定)。
    setActiveAudioElement(standbyEl);
    session.activeElement = standbyEl;
    session.sourceType = "cached_blob";
    session.isCached = true;
    session.appliedKeyShift = 0;
    applyKeyShift(0, standbyEl);
    appState.set({ currentKeyShift: 0 });
  } else if (isDirectStream) {
    teardownStandby();
    if (mainAudioEl && !mainAudioEl.paused) {
      try { mainAudioEl.pause(); } catch {}
    }
    setActiveAudioElement(streamAudioEl);
    session.activeElement = streamAudioEl;
    const isProxyUrl = typeof url === "string" && url.startsWith("/api/drive-stream");
    session.sourceType = isProxyUrl ? "drive_proxy_stream" : "drive_stream";
    if (isProxyUrl) {
      session.proxyEnabled = true;
      session.proxySessionCreated = true;
      session.proxyRequestStarted = true;
    }
    session.appliedKeyShift = 0;
    applyKeyShift(0, streamAudioEl);
    appState.set({ currentKeyShift: 0 });
    if (needsWebAudio) {
      notifyUncachedFastStreamOnce();
    }
    // 未キャッシュダイレクトストリーム時は Web Audio をバイパス（CORS無音化防止）
  } else {
    teardownStandby();
    setActiveAudioElement(mainAudioEl);
    session.activeElement = mainAudioEl;
    session.sourceType = "cached_blob";
    session.isCached = true;
    session.appliedKeyShift = trackKeyShift;
    // ★ 0 の場合も必ず Worklet リセットと完全バイパス直結を実施
    applyKeyShift(trackKeyShift, mainAudioEl);
    appState.set({ currentKeyShift: trackKeyShift });
    if (pub.enableAudioEffects && mainAudioEl) {
      try { applyEffectsSetting(mainAudioEl, true); } catch (_) {}
    }
    resumeEqContext().catch(() => {});
  }

  // ★ UI 状態 (currentTrack 等) は play() の前に同期で確定する。
  appState.set({
    currentTrack: track,
    queueIndex: index,
    duration: track.duration || 0,
    currentTime: 0,
    isPlaying: true,
    loadingTrackId: null,
    scrobbleProgress: 0,
    nowPlayingSent: false,
    scrobbledForCurrent: false,
    scrobbleResult: "none",
    scrobbleReason: null,
  });

  state.userPausedExplicitly = false;

  if (!useStandby && isDirectStream) audioEl.preload = "auto";
  if (!useStandby) audioEl.src = url;
  audioEl.loop = false;
  try { if (audioEl.muted) audioEl.muted = false; } catch {}
  audioEl.playbackRate = getEffectivePlaybackRate();
  applyTrackVolume(audioEl, track);

  updateMediaSessionMetadata(track);

  // 未キャッシュ Google Drive 曲のバックグラウンドキャッシュ開始（playing 到達時のみ・1回限定）
  // プロキシ再生中も行う: 取得は端末から Drive へ直接行うため中継転送量は増えず、
  // 次回再生・次曲遷移が blob 経路になって開始待ちが消える。
  // 帯域競合を避けるため開始は playing 到達後に限定する（従来通り）。
  if (isDirectStream && track?.id) {
    const onPlayingOnce = () => {
      audioEl.removeEventListener("playing", onPlayingOnce);
      if (myToken !== state.transitionToken) return;
      startBackgroundDriveCache(track.id, Date.now());
    };
    audioEl.addEventListener("playing", onPlayingOnce, { signal: session.abortController?.signal });
  }

  // ★ 無音検知と安全な自動復旧（Web Audio 接続時の無音化防止・1セッション最大1回）
  scheduleSilenceCheck(session);

  startPlayingWatchdog(myAttemptId, track, 0, isDirectStream);
  resumeSessionActivator().catch(() => {});

  logPlaybackEvent("play_called", { targetEl: audioEl, track, attemptId: myAttemptId });
  const playPromise = audioEl.play();
  // --- play() 発火完了。以降は同期でなくてもよい ---

  // play() の「後」は position state のみ再確定する (新 MediaMetadata は作らない)。
  // loadAndPlay の Phase4 と同じ扱い。
  updateMediaPositionState({ position: 0, duration: track.duration });

  const clearTransitioning = () => {
    if (myToken === state.transitionToken) state.transitioning = false;
  };

  // 旧 URL は再生が新 URL に確実に移ってから遅延 revoke (iOS/iPadOS WebKit の非同期デコーダ参照切れ防止)
  if (oldUrl && oldUrl !== url && oldUrl.startsWith("blob:")) {
    setTimeout(() => { try { URL.revokeObjectURL(oldUrl); } catch {} }, 8000);
  }

  if (playPromise && typeof playPromise.then === "function") {
    playPromise
      .then(() => {
        logPlaybackEvent("play_resolved", { targetEl: audioEl, track, attemptId: myAttemptId, playPromiseResult: "resolved" });
        clearTransitioning();
        state.consecutiveSkips = 0;
        if (session) {
          session.playbackStatus = "playing";
          session.playingAt = Date.now();
        }
        if (navigator.mediaSession) {
          try { navigator.mediaSession.playbackState = "playing"; } catch {}
        }
        ensureMediaSessionActions();
        hydrateTrackMetadata(track?.id);
        // 再生回数 / 最終再生日時を更新 (await 不要、失敗は無視)
        updateTrack(track.id, {
          playCount: (track.playCount || 0) + 1,
          lastPlayedAt: Date.now(),
        }).catch(() => {});
        armResumeWatchdog();
        schedulePreload();
      })
      .catch(async (e) => {
        if (e?.name === "AbortError" && session?.proxyNudgeInProgress && !state.userPausedExplicitly) {
          return;
        }
        logPlaybackEvent("play_rejected", { targetEl: audioEl, track, attemptId: myAttemptId, error: e, playPromiseResult: `rejected: ${e?.name || e?.message || e}` });
        clearTransitioning();
        clearPlayingWatchdog();
        if (await attemptCachedBlobRecovery(session, track, myAttemptId, e)) {
          return;
        }
        if (e?.name === "NotAllowedError" || e?.name === "AbortError") {
          if (!(e?.name === "AbortError" && state.userPausedExplicitly)) {
            persistLiveDiagEvent("preloaded_play_rejected_constraint", `${e.name}:${track?.id || ""}`);
            markPendingExternalResume(session);
          }
          if (session) {
            session.playbackStatus = "paused";
          }
          appState.set({
            isPlaying: false,
            loadingTrackId: null,
            playbackStatus: "paused",
          });
          if (navigator.mediaSession) {
            try { navigator.mediaSession.playbackState = "paused"; } catch {}
          }
          ensureMediaSessionActions();
          updateMediaPositionState({ position: 0, duration: track.duration });
          return;
        }
        if (session) {
          session.playbackStatus = "error";
        }
        handlePlaybackFinalFailure(myAttemptId, track, e);
        console.warn("[audio-engine] プリロード再生 play 失敗", e);
      });
  } else {
    // play() が promise を返さない古い実装 → 即クリア
    clearTransitioning();
    if (session) {
      session.playbackStatus = "playing";
      session.playingAt = Date.now();
    }
    schedulePreload();
  }
  // 保険: promise が解決しない異常時でも transitioning を必ず解除
  setTimeout(clearTransitioning, 1500);
}

/**
 * 自然終了時の自動遷移。repeat="one" ならループ。
 * 明示的「次へ」ボタンと挙動を分けるため独立した関数にする。
 *
 * ★ async ではなく同期関数にしてある。プリロード済みの通常ケースでは
 *   playPreloadedSync が同期的に play() まで到達することが重要 (iOS BG 対策)。
 */
function advanceFromEnded() {
  if (state.queue.length === 0) return;

  // ★ スリープタイマー: 「この曲の終わりで停止」
  if (sleepTimerMode === "end-of-track") {
    setSleepTimer("off");
    state.userPausedExplicitly = true;
    if (mainAudioEl) { try { mainAudioEl.pause(); } catch {} }
    if (streamAudioEl) { try { streamAudioEl.pause(); } catch {} }
    toast("曲の終了に合わせて再生を一時停止しました", "info");
    return;
  }

  const repeat = appState.get().repeatMode;
  const next = computeNextIndex();

  // 同一曲を頭から再生するケース:
  //   - repeat="one" (単曲リピート)
  //   - 単一曲キュー + repeat="all" (次が現在と同じ → 実質ループ)
  // どちらも reload せず同期で seek + play する (await ゼロ、iOS BG でも無音化しない)。
  if (repeat === "one" || (next >= 0 && next === state.queueIndex)) {
    state.userPausedExplicitly = false;
    const curTrack = state.queue[state.queueIndex];
    const prevSession = activePlaybackSession;
    const session = beginPlaybackSession(curTrack, state.queueIndex, 0);
    session.activeElement = audioEl;
    if (prevSession) {
      session.sourceType = prevSession.sourceType || "none";
      session.isCached = Boolean(prevSession.isCached);
      session.cachedBlobSize = prevSession.cachedBlobSize ?? null;
    }
    session.appliedKeyShift = audioEl === streamAudioEl ? 0 : session.requestedKeyShift;
    applyKeyShift(session.appliedKeyShift, audioEl);
    session.playbackStatus = "playing";
    session.playingAt = Date.now();
    resetSession(curTrack?.id);
    appState.set({
      currentTime: 0,
      scrobbleProgress: 0,
      nowPlayingSent: false,
      scrobbledForCurrent: false,
      scrobbleResult: "none",
      scrobbleReason: null,
      currentKeyShift: session.appliedKeyShift,
    });
    updateMediaPositionState({ position: 0, duration: curTrack?.duration });
    try { audioEl.currentTime = 0; } catch {}
    const p = audioEl.play();
    if (p && typeof p.catch === "function") {
      p.catch((e) => console.warn("[audio-engine] ループ再生 play 失敗", e));
    }
    return;
  }
  if (next < 0) {
    // キューが末尾まで再生完了（リピートなし）。
    // currentPlaylistId をクリアすることで、プレイリスト画面の
    // 「すべて再生」/「シャッフル再生」ハイライトが自動的にオフになる。
    appState.set({ isPlaying: false, currentPlaylistId: null, currentPlaylistName: null });
    return;
  }
  const track = state.queue[next];
  if (!track) return;

  // ★ ギャップレス: スタンバイ要素が次曲を読み込み済みなら要素切替だけで遷移
  const sb = consumeStandby(track);
  if (sb) {
    noteTransition("ended", "standby", track);
    playPreloadedSync(next, track, sb.url, { standbyEl: sb.el });
    return;
  }
  // ★ プリロード済みなら同期高速パス (iOS バックグラウンドで音が途切れない)
  if (state.preloadUrl && state.preloadTrackId === track.id) {
    noteTransition("ended", "preloaded", track);
    playPreloadedSync(next, track, state.preloadUrl);
    return;
  }
  const memBlob = getUsableMemoryBlob(track);
  if (memBlob) {
    const objectUrl = createPlayableBlobUrl(memBlob, track);
    if (objectUrl) {
      noteTransition("ended", "preloaded", track);
      playPreloadedSync(next, track, objectUrl);
      return;
    }
  }
  const prewarmed = prewarmCache.get(track.id);
  if (prewarmed && prewarmed.objectUrl) {
    if (prewarmed.isStream && shouldBypassDriveStreaming(track)) {
      prewarmCache.delete(track.id);
    } else {
      prewarmCache.delete(track.id);
      noteTransition("ended", "preloaded", track);
      playPreloadedSync(next, track, prewarmed.objectUrl, { isDirectStream: prewarmed.isStream });
      return;
    }
  }

  // 未キャッシュの Drive 曲を次曲へ切り替える際、フォアグラウンド・バックグラウンド問わず
  // 既にプロキシセッションが確立済みなら await を挟まず同期パスで /api/drive-stream を即座に開始する。
  // （キャッシュ済みの曲は上の preloadUrl / memBlob / prewarmCache が先にヒットするため競合しない）
  const pubEnded = getPublic() || {};
  const endedKnownUncached = !track.cached || hasCachedBlobSync(track.id) === false;
  if (
    pubEnded.driveProxyStreamEnabled &&
    isDriveTrack(track) &&
    isDriveStreamSessionReady() &&
    endedKnownUncached &&
    hasCachedBlobSync(track.id) !== true
  ) {
    const proxyUrl = getDriveProxyStreamUrl(track);
    if (proxyUrl) {
      noteTransition("ended", "preloaded", track);
      playPreloadedSync(next, track, proxyUrl, { isDirectStream: true });
      return;
    }
  }

  // フォールバック: プリロード未完了 (プリロードが間に合わなかった / blob 無し等)。
  // フォアグラウンドなら問題なく動作する。バックグラウンドで間に合わなかった
  // 場合は従来同様のリスクが残るが、通常は曲の長さに対し十分先読みが間に合う。
  noteTransition("ended", "load", track);
  state.queueIndex = next;
  appState.set({ queueIndex: next });
  loadAndPlay(track).catch((e) => console.warn("[audio-engine] loadAndPlay 失敗", e));
}

export async function playPrev() {
  unlockAudioElementsOnUserGesture();
  if (state.queue.length === 0) return;
  // 再生位置が 3 秒以上の場合は曲頭に戻すだけ（前曲には行かない）。
  // アプリ内操作および MediaSession (ロック画面/イヤホン) で完全統一
  const curTime = audioEl?.currentTime || appState.get().currentTime || 0;
  if (curTime >= 3) {
    try { audioEl.currentTime = 0; } catch {}
    appState.set({ currentTime: 0 });
    updateMediaPositionState({ position: 0 });
    return;
  }
  let prev = state.queueIndex - 1;
  if (prev < 0) {
    // キュー先頭での「前へ」: キューリピート時のみ末尾へ、それ以外は曲頭へ
    if (appState.get().repeatMode === "all") {
      prev = state.queue.length - 1;
    } else {
      try { audioEl.currentTime = 0; } catch {}
      appState.set({ currentTime: 0 });
      updateMediaPositionState({ position: 0 });
      return;
    }
  }
  state.queueIndex = prev;
  appState.set({ queueIndex: prev });
  const t = state.queue[prev];
  if (t) {
    const memBlob = getUsableMemoryBlob(t);
    if (memBlob) {
      const objectUrl = createPlayableBlobUrl(memBlob, t);
      if (objectUrl) {
        playPreloadedSync(prev, t, objectUrl);
        return;
      }
    }
    const prewarmed = prewarmCache.get(t.id);
    if (prewarmed && prewarmed.objectUrl) {
      if (prewarmed.isStream && shouldBypassDriveStreaming(t)) {
        prewarmCache.delete(t.id);
      } else {
        prewarmCache.delete(t.id);
        playPreloadedSync(prev, t, prewarmed.objectUrl, { isDirectStream: prewarmed.isStream });
        return;
      }
    }
    primeAudioElement();
    await loadAndPlay(t);
  }
}

/**
 * 共通一時停止処理（アプリ内操作・MediaSession リモート操作共通）
 * 1. resume watchdog / stall recovery / silence recovery / 自動play timer を全解除
 * 2. PlaybackSession / activeElement / src / currentTime / MediaMetadata 等を完全保持
 * 3. 現在の active audio 要素を pause
 * 4. appState と mediaSession.playbackState を paused へ更新
 * 5. 有効な値のときだけ position state を更新 (playbackRate > 0)
 * 6. セッション状態を保存
 */
export function executePause() {
  if (activePlaybackSession) {
    activePlaybackSession.lastMediaSessionAction = "pause";
    activePlaybackSession.playbackStatus = "paused";
    activePlaybackSession.waitingForExternalPlaying = false;
  }
  recordSessionDiagEvent("media_session_pause_received");

  state.userPausedExplicitly = true;
  state.transitioning = false;
  state.externalPlayInFlight = false;
  state.externalPlayInFlightAt = 0;
  clearPendingExternalResume();

  // 勝手な再開を起こすタイマーだけをすべて解除
  clearResumeWatchdog();
  clearStallRecoveryTimer();
  clearSilenceTimers(activePlaybackSession);
  clearPlayingWatchdog();

  const session = activePlaybackSession;
  const curEl = (session && session.activeElement) ? session.activeElement : (activeAudioEl || getAudioElement());
  const curTime = curEl?.currentTime || 0;
  const dur = curEl?.duration || appState.get().duration || 0;

  if (curEl) {
    try { curEl.pause(); } catch {}
  }
  if (mainAudioEl && mainAudioEl !== curEl && !mainAudioEl.paused) {
    try { mainAudioEl.pause(); } catch {}
  }
  if (streamAudioEl && streamAudioEl !== curEl && !streamAudioEl.paused) {
    try { streamAudioEl.pause(); } catch {}
  }

  appState.set({ isPlaying: false, loadingTrackId: null, playbackStatus: "paused" });
  if (navigator.mediaSession) {
    try { navigator.mediaSession.playbackState = "paused"; } catch {}
  }

  updateMediaPositionState({ position: curTime, duration: dur });
  ensureMediaSessionActions();
  saveSessionState();
  recordSessionDiagEvent("media_session_pause_completed", `pos=${Number(curTime).toFixed(2)}`);
}

/**
 * 共通再生再開処理（アプリ内操作・MediaSession リモート操作共通）
 * 1. media_session_play_received を記録
 * 2. activePlaybackSession と session.activeElement を確認
 * 3. streamAudioEl の場合は AudioContext を一切操作せず play() を 1回だけ呼ぶ
 * 4. mainAudioEl の場合は既存 AudioContext の状態を確認し、suspended/interrupted なら resumeEqContext() を 1回呼ぶ
 * 5. Context が running へ戻らなければ play() を呼ばず paused へ戻す
 * 6. play() Promise resolve だけでは playing へせず、playing イベント後にのみ UI と MediaSession を playing へする
 * 7. NotAllowedError / AbortError 時は pendingExternalResume = true を記録し visible 復帰時に 1回だけ再開を試行する
 */
export async function executePlay(options = {}) {
  // ★ Drive再接続待ち状態でユーザーが明示的に再生ボタンを押した場合は再接続フローを再表示
  if (pendingDriveResume && appState.get().playbackStatus === "drive_reconnect_required") {
    triggerDrivePlaybackReconnect().catch(() => {});
    return false;
  }

  const fromVisibilityResume = Boolean(options && options.fromVisibilityResume);
  const fromUserGesture = Boolean(options && options.fromUserGesture);
  if (state.externalPlayInFlight && !fromVisibilityResume) {
    const inFlightAgeMs = Date.now() - (state.externalPlayInFlightAt || 0);
    // 2 秒以上古いハング中のロックが残っていた場合は、端末プレイヤー/アプリ内問わず強制解除して操作を通す
    if (inFlightAgeMs < 2000) {
      return false;
    }
    state.externalPlayInFlight = false;
    state.externalPlayInFlightAt = 0;
  }

  if (activePlaybackSession) {
    activePlaybackSession.lastMediaSessionAction = "play";
  }
  recordSessionDiagEvent(
    "media_session_play_received",
    fromVisibilityResume ? "source=visibility_resume" : (fromUserGesture ? "source=user_gesture" : "source=media_session")
  );

  const curTrack = appState.get().currentTrack;
  if (!curTrack) {
    primeAudioElement();
    await autoStartFirstTrack();
    return false;
  }

  // ★ 要件 # 6 & # 10: 現在の PlaybackSession.activeElement を厳格に使用（別要素へ切り替えない）
  const session = activePlaybackSession;
  const targetSessionId = session ? session.sessionId : null;
  const curEl = (session && session.activeElement) ? session.activeElement : (activeAudioEl || getAudioElement());

  // ★ 再生ボタン押下時、Session が stale または要素・セッションにエラーがある場合は古い壊れた src へ play() せず、
  //   新 Session かつ退避された再生位置から loadAndPlay で安全に準備・再生する
  const isCurElErrored = Boolean(curEl && curEl.error);
  const isSessionStale = Boolean(session && session.isStale);
  const isSessionErrored = Boolean(session && session.playbackStatus === "error");

  if (isSessionStale || isCurElErrored || isSessionErrored) {
    if (pendingDriveResume && pendingDriveResume.trackId === curTrack.id) {
      primeAudioElement();
      const resumeTime = pendingDriveResume.time || appState.get().currentTime || 0;
      await loadAndPlay(curTrack, { startTime: resumeTime });
      return true;
    }
    if (!state.transitioning) {
      primeAudioElement();
      const resumeTime = resolveSafeResumePosition(curEl, curTrack);
      await loadAndPlay(curTrack, { startTime: resumeTime });
      return true;
    }
    return false;
  }

  if (!curEl || (curEl !== mainAudioEl && curEl !== streamAudioEl)) return false;

  const elName = curEl === streamAudioEl ? "streamAudioEl" : "mainAudioEl";
  recordSessionDiagEvent("media_session_play_active_element_resolved", elName);

  // 要素に実音源 src / currentSrc が無い場合（初回アンロックの無音 WAV しか残っていない場合を含む）、
  // または他アプリ再生（Twitter動画等）や放置で要素が破棄・終了済み (networkState===3 / ended) の場合は、
  // 保存位置から loadAndPlay で安全に復帰する。
  // 別トラックへの遷移中（state.transitioning）は競合を避けて対象外とする。
  const isSilentPrimer = isAudioElementPlayingSilentPrimer(curEl);
  const hasRealSrc = Boolean((curEl.src || curEl.currentSrc) && !isSilentPrimer);
  const isEvictedOrEnded = Boolean(
    hasRealSrc &&
    (
      curEl.networkState === 3 ||
      curEl.ended ||
      (
        session?.sourceType === "drive_proxy_stream" &&
        (curEl.readyState === 0 || (fromUserGesture && typeof isDriveStreamSessionReady === "function" && !isDriveStreamSessionReady()))
      )
    )
  );
  const hasLoadedSrc = Boolean((hasRealSrc && !isEvictedOrEnded) || (!session && state.currentObjectUrl && !isSilentPrimer));
  if (!hasLoadedSrc) {
    if (!session || isSilentPrimer || (pendingDriveResume && pendingDriveResume.trackId === curTrack.id) || !state.transitioning) {
      primeAudioElement();
      const startSec = (!isSilentPrimer && curEl.ended)
        ? 0
        : (
          (pendingDriveResume && pendingDriveResume.trackId === curTrack.id)
            ? (pendingDriveResume.time || 0)
            : (isSilentPrimer ? (appState.get().currentTime || 0) : (resolveSafeResumePosition(curEl, curTrack) || appState.get().currentTime || 0))
        );
      await loadAndPlay(curTrack, { startTime: startSec });
      return true;
    }
    appState.set({ isPlaying: false, loadingTrackId: null, playbackStatus: "paused" });
    if (navigator.mediaSession) {
      try { navigator.mediaSession.playbackState = "paused"; } catch {}
    }
    return false;
  }

  // sessionId が現在も有効か確認
  if (session && (session.isStale || session !== activePlaybackSession || session.sessionId !== targetSessionId)) {
    return false;
  }

  // activeAudioEl 参照を現在の session.activeElement と一致させる（待機側の load() 等は一切呼ばない）
  activeAudioEl = curEl;
  audioEl = curEl;

  clearResumeWatchdog();
  clearStallRecoveryTimer();

  state.externalPlayInFlight = true;
  state.externalPlayInFlightAt = Date.now();
  try {
    setupAudioSession();
    // 他アプリ（Twitter動画等）に AVAudioSession を奪われた後の端末プレイヤー再開でも
    // セッションを確実に再活性化するため、非ブロッキングでセッションアクティベータを起こす
    // （eq.js の AudioContext とは独立しており streamAudioEl の音声経路には一切接続しない）
    resumeSessionActivator().catch(() => {});

    // ★ 要件 # 6: mainAudioEl の場合のみ既存 AudioContext の状態を確認・resume
    //   streamAudioEl (Range中継等) の場合は AudioContext を一切操作しない
    if (curEl === mainAudioEl) {
      const beforeCtxState = getEqContextState();
      recordSessionDiagEvent("media_session_audio_context_before_resume", beforeCtxState);

      if (beforeCtxState === "suspended" || beforeCtxState === "interrupted") {
        const isHidden = typeof document !== "undefined" && Boolean(document.hidden);
        await resumeEqContext({ timeoutMs: isHidden ? 800 : 2500 });
      }

      const afterCtxState = getEqContextState();
      recordSessionDiagEvent("media_session_audio_context_after_resume", afterCtxState);

      // 既存 AudioContext が存在するのに running へ戻らなかった場合は play() を呼ばず paused へ戻す
      if (beforeCtxState !== "none" && afterCtxState !== "running") {
        if (session) {
          session.playbackStatus = "paused";
          session.lastPlayPromiseResult = `context_not_running:${afterCtxState}`;
        }
        if (!fromVisibilityResume) {
          markPendingExternalResume(session);
        } else {
          promptExternalResumeAction();
        }
        state.userPausedExplicitly = true;
        appState.set({ isPlaying: false, loadingTrackId: null, playbackStatus: "paused" });
        if (navigator.mediaSession) {
          try { navigator.mediaSession.playbackState = "paused"; } catch {}
        }
        return false;
      }

      // await 中にセッションが切り替わっていないか再確認
      if (session && (session.isStale || session !== activePlaybackSession || session.sessionId !== targetSessionId)) {
        return false;
      }
    }

    // play() 呼び出し前: playbackState を playing へしない（paused のまま維持）
    // 無音・ループ残留を防ぎ、iPad / iOS でも確実に音が出る状態を整える
    try { if (curEl.loop) curEl.loop = false; } catch {}
    try { if (curEl.muted) curEl.muted = false; } catch {}
    if (typeof curEl.volume === "number" && curEl.volume === 0 && state.userVolume > 0) {
      applyTrackVolume(curEl, curTrack);
    }

    state.userPausedExplicitly = false;
    if (session) {
      session.waitingForExternalPlaying = true;
    }

    recordSessionDiagEvent("media_session_play_called", elName);
    const p = curEl.play();
    if (p && typeof p.then === "function") {
      // iOS / iPadOS Safari でストール中の play() Promise が永遠に settle しない
      // デッドロックを防ぐため安全タイムアウト付きで待機する
      let playTimeoutId = null;
      const playTimeoutMs = fromUserGesture ? 4000 : 8000;
      try {
        await Promise.race([
          p,
          new Promise((_, reject) => {
            playTimeoutId = setTimeout(() => {
              const te = new Error("Audio play() timed out");
              te.name = "PlayTimeoutError";
              reject(te);
            }, playTimeoutMs);
          }),
        ]);
      } finally {
        if (playTimeoutId) clearTimeout(playTimeoutId);
      }
    }

    // ★ 要件 # 6, # 9, # 12: play() Promise resolve だけでは UI も MediaSession も playing へしない
    //   active element の playing イベント受信時 (onPlaying) にのみ playing へ遷移する
    recordSessionDiagEvent("media_session_play_resolved", elName);
    if (session) {
      session.lastPlayPromiseResult = "resolved";
    }
    // iOS で他アプリ割り込み後に play() が resolve したのに currentTime が凍結・無音化する
    // ゾンビ状態を自動復帰するため、進行監視ウォッチドッグを仕掛ける（正常進行時は no-op）
    armResumeWatchdog();
    return true;
  } catch (err) {
    const rejectInfo = buildSafePlayRejectDiagnostics(err, curEl, session);
    if (session) {
      session.lastPlayRejectInfo = rejectInfo;
      session.lastPlayPromiseResult = `rejected:${rejectInfo.name}`;
      session.waitingForExternalPlaying = false;
      session.playbackStatus = "paused";
    }
    recordSessionDiagEvent("media_session_play_rejected", rejectInfo);
    console.warn("[audio-engine] play 失敗", rejectInfo);

    const isConstraintError = err?.name === "NotAllowedError" || err?.name === "AbortError";

    // NotAllowedError / AbortError 以外の失敗（他アプリ割り込みによるデコーダ破棄・タイムアウト等）が
    // 発生した場合は、端末プレイヤー操作時も含め現在位置から安全に loadAndPlay で再構築する
    if (!isConstraintError && !state.transitioning && curTrack) {
      const resumePos = resolveSafeResumePosition(curEl, curTrack);
      state.externalPlayInFlight = false;
      state.externalPlayInFlightAt = 0;
      primeAudioElement();
      await loadAndPlay(curTrack, { startTime: resumePos });
      return true;
    }

    if (isConstraintError) {
      if (!fromVisibilityResume) {
        markPendingExternalResume(session);
      } else {
        promptExternalResumeAction();
      }
    }

    state.userPausedExplicitly = true;
    appState.set({ isPlaying: false, loadingTrackId: null, playbackStatus: "paused" });
    if (navigator.mediaSession) {
      try { navigator.mediaSession.playbackState = "paused"; } catch {}
    }
    return false;
  } finally {
    state.externalPlayInFlight = false;
    state.externalPlayInFlightAt = 0;
  }
}

/**
 * 再生ボタン or 「play」アクションハンドラ用のトグル。
 * - currentTrack が無い場合はライブラリ先頭曲を自動再生（mp3player 互換）
 * - 既に paused なら play、playing なら pause（無音アンロックWAVや UI 不整合のハング要素は再生中扱いしない）
 * - 起動時のセッション復元直後など src 未ロード状態の場合は、保存された秒数から再生開始
 */
export async function togglePlay() {
  const curEl = getAudioElement();
  const s = appState.get();
  const isPlayingRealAudio = Boolean(curEl && !curEl.paused && !isAudioElementPlayingSilentPrimer(curEl));
  const uiShowsPlaying = Boolean(s.isPlaying);
  const isLoading = Boolean(s.playbackStatus === "loading" && s.loadingTrackId && !state.userPausedExplicitly);
  if ((isPlayingRealAudio && uiShowsPlaying) || isLoading) {
    executePause();
  } else {
    // UI は「一時停止/再生待ち」表示なのに要素だけ !paused で詰まっている場合は解除してから再開する
    if (isPlayingRealAudio && !uiShowsPlaying) {
      try { curEl.pause(); } catch {}
      state.externalPlayInFlight = false;
      state.externalPlayInFlightAt = 0;
    }
    await executePlay({ fromUserGesture: true });
  }
}

/**
 * 任意のトラックを現在の曲の「次」に挿入する（割り込み再生）
 * @param {object} track
 */
export function playNextTrack(track) {
  if (!track || !track.id) return;
  if (state.queue.length === 0 || state.queueIndex < 0) {
    setQueueAndPlay([track], 0);
    return;
  }
  const insertIndex = state.queueIndex + 1;
  state.queue.splice(insertIndex, 0, track);
  if (state.origQueue) {
    state.origQueue.push(track);
  }
  appState.set({ queue: state.queue.map((t) => t.id) });
  saveSessionState();
  schedulePreload();
  toast(`「${track.title || "曲"}」を次に再生に設定しました`, "ok");
}

/**
 * 任意のトラックを再生キューの末尾に追加する
 * @param {object} track
 */
export function addToQueueEnd(track) {
  if (!track || !track.id) return;
  if (state.queue.length === 0 || state.queueIndex < 0) {
    setQueueAndPlay([track], 0);
    return;
  }
  state.queue.push(track);
  if (state.origQueue) {
    state.origQueue.push(track);
  }
  appState.set({ queue: state.queue.map((t) => t.id) });
  saveSessionState();
  schedulePreload();
  toast(`「${track.title || "曲"}」をキューの末尾に追加しました`, "ok");
}

/**
 * 再生キューから指定インデックスの曲を削除する
 * @param {number} index
 */
export async function removeFromQueue(index) {
  if (index < 0 || index >= state.queue.length) return;
  const removedTrack = state.queue[index];
  if (index === state.queueIndex) {
    if (state.queue.length === 1) {
      stopPlayback();
      return;
    }
    state.queue.splice(index, 1);
    if (state.origQueue && removedTrack) {
      const origIdx = state.origQueue.findIndex((t) => t.id === removedTrack.id);
      if (origIdx >= 0) state.origQueue.splice(origIdx, 1);
    }
    const nextIdx = index >= state.queue.length ? 0 : index;
    state.queueIndex = nextIdx;
    appState.set({ queue: state.queue.map((t) => t.id), queueIndex: state.queueIndex });
    saveSessionState();
    const nextTrack = state.queue[nextIdx];
    if (nextTrack) {
      await loadAndPlay(nextTrack);
    }
    return;
  }
  state.queue.splice(index, 1);
  if (state.origQueue && removedTrack) {
    const origIdx = state.origQueue.findIndex((t) => t.id === removedTrack.id);
    if (origIdx >= 0) state.origQueue.splice(origIdx, 1);
  }
  if (index < state.queueIndex) {
    state.queueIndex--;
  }
  appState.set({ queue: state.queue.map((t) => t.id), queueIndex: state.queueIndex });
  saveSessionState();
  schedulePreload();
}

/**
 * キューの指定インデックスへジャンプ再生
 * @param {number} index
 */
export async function jumpToQueueIndex(index) {
  unlockAudioElementsOnUserGesture();
  if (index < 0 || index >= state.queue.length) return;
  state.queueIndex = index;
  appState.set({ queueIndex: index });
  const track = state.queue[index];
  if (track) {
    const memBlob = getUsableMemoryBlob(track);
    if (memBlob) {
      const objectUrl = createPlayableBlobUrl(memBlob, track);
      if (objectUrl) {
        playPreloadedSync(index, track, objectUrl);
        return;
      }
    }
    const prewarmed = prewarmCache.get(track.id);
    if (prewarmed && prewarmed.objectUrl) {
      if (prewarmed.isStream && shouldBypassDriveStreaming(track)) {
        prewarmCache.delete(track.id);
      } else {
        prewarmCache.delete(track.id);
        playPreloadedSync(index, track, prewarmed.objectUrl, { isDirectStream: prewarmed.isStream });
        return;
      }
    }
    primeAudioElement();
    await loadAndPlay(track);
  }
}

/**
 * スリープタイマーを設定する
 * @param {"off" | "15" | "30" | "60" | "end-of-track" | number} mode
 */
export function setSleepTimer(mode) {
  if (sleepTimerId) {
    clearInterval(sleepTimerId);
    sleepTimerId = null;
  }
  sleepTimerMode = String(mode);
  if (!mode || sleepTimerMode === "off") {
    sleepTimerTargetTime = 0;
    appState.set({ sleepTimer: { mode: "off", remainingSec: 0, active: false } });
    toast("スリープタイマーをオフにしました", "info");
    return;
  }

  if (sleepTimerMode === "end-of-track") {
    sleepTimerTargetTime = 0;
    appState.set({ sleepTimer: { mode: "end-of-track", remainingSec: 0, active: true } });
    toast("現在の曲の終了で停止します", "ok");
    return;
  }

  const mins = parseInt(sleepTimerMode, 10);
  if (mins > 0) {
    const totalSec = mins * 60;
    sleepTimerTargetTime = Date.now() + totalSec * 1000;
    appState.set({ sleepTimer: { mode: sleepTimerMode, remainingSec: totalSec, active: true } });
    toast(`スリープタイマーを ${mins} 分に設定しました`, "ok");

    sleepTimerId = setInterval(() => {
      const remainingMs = sleepTimerTargetTime - Date.now();
      const remSec = Math.max(0, Math.ceil(remainingMs / 1000));
      if (remSec <= 0) {
        clearInterval(sleepTimerId);
        sleepTimerId = null;
        sleepTimerMode = "off";
        sleepTimerTargetTime = 0;
        appState.set({ sleepTimer: { mode: "off", remainingSec: 0, active: false } });
        state.userPausedExplicitly = true;
        if (mainAudioEl) { try { mainAudioEl.pause(); } catch {} }
        if (streamAudioEl) { try { streamAudioEl.pause(); } catch {} }
        toast("スリープタイマーにより再生を一時停止しました", "info");
      } else {
        appState.set({ sleepTimer: { mode: sleepTimerMode, remainingSec: remSec, active: true } });
      }
    }, 1000);
  }
}

export function getSleepTimerState() {
  return appState.get().sleepTimer || { mode: "off", remainingSec: 0, active: false };
}

/**
 * 「曲なし」状態で再生要求があった時に呼ぶ：ライブラリ先頭から再生
 */
async function autoStartFirstTrack() {
  try {
    const tracks = await getAllTracks();
    let enabled = tracks.filter((t) => t.enabled !== false);
    if (enabled.length === 0) return;
    enabled.sort((a, b) => {
      const ao = (typeof a.order === "number") ? a.order : (a.addedAt || 0);
      const bo = (typeof b.order === "number") ? b.order : (b.addedAt || 0);
      return ao - bo;
    });
    state.userPausedExplicitly = false;
    // autoStart はライブラリ由来。プレイリストコンテキストをクリア。
    appState.set({ currentPlaylistId: null, currentPlaylistName: null });
    await setQueueAndPlay(enabled, 0);
  } catch (e) {
    console.warn("auto-start failed", e);
  }
}

let seekClearTimer = null;

export function seekTo(sec) {
  if (!isFinite(sec)) return;
  const curEl = getAudioElement() || audioEl;
  const dur = (curEl && isFinite(curEl.duration) && curEl.duration > 0)
    ? curEl.duration
    : (appState.get().duration || appState.get().currentTrack?.duration || 0);
  const targetSec = Math.max(0, dur > 0 ? Math.min(sec, dur) : sec);

  state.isSeeking = true;
  if (seekClearTimer) {
    clearTimeout(seekClearTimer);
    seekClearTimer = null;
  }
  const session = activePlaybackSession;
  if (session) {
    session.nearEndCheckPos = null;
    session.nearEndCheckAt = null;
  }
  try {
    if (curEl && curEl.src && !isAudioElementPlayingSilentPrimer(curEl)) {
      curEl.currentTime = targetSec;
    }
    appState.set({ currentTime: targetSec });
    updateMediaPositionState({ position: targetSec, duration: dur || undefined });
  } catch (e) {
    console.warn("seek 失敗", e);
  } finally {
    seekClearTimer = setTimeout(() => {
      seekClearTimer = null;
      const elNow = getAudioElement() || audioEl;
      if (!elNow || !elNow.seeking) {
        state.isSeeking = false;
      }
    }, 450);
    if (typeof seekClearTimer?.unref === "function") seekClearTimer.unref();
  }
}

export function setVolume(v) {
  state.userVolume = clampVolume(v);
  if (mainAudioEl) applyTrackVolume(mainAudioEl);
  if (streamAudioEl) applyTrackVolume(streamAudioEl);
}

/**
 * シャッフル ON/OFF
 * - ON にすると現在のキューを「現在曲先頭固定」でランダムに並べ替える
 * - 単曲リピート (repeat="one") とは排他: シャッフル ON 時に repeat="one" なら
 *   キューリピート (repeat="all") に下げる。キューリピートとは共存可能。
 */
export function setShuffleMode(on) {
  // 排他: シャッフル ON + 単曲リピートは禁止
  // 単曲リピート中にシャッフルを ON にしたら、リピートはキューリピートに下げる
  if (on && appState.get().repeatMode === "one") {
    appState.set({ repeatMode: "all" });
  }
  appState.set({ shuffleMode: !!on });
  if (on) {
    shuffleCurrentQueue();
  } else if (state.origQueue) {
    const curId = state.queue[state.queueIndex]?.id;
    state.queue = state.origQueue.slice();
    let idx = state.queue.findIndex((t) => t.id === curId);
    if (idx < 0) {
      // 現在曲が原キューに見つからない異常時(queueIndex 不整合や外部削除)。
      // 先頭にフォールバックするが、無言だと原因追跡できないため警告を残す(挙動は従来と同じ)。
      console.warn("[audio-engine] シャッフル解除時に現在曲が原キューに見つかりません。先頭にフォールバックします", curId);
      idx = 0;
    }
    state.queueIndex = idx;
    state.origQueue = null;
    appState.set({ queue: state.queue.map((t) => t.id), queueIndex: state.queueIndex });
  }
  // 再生モードを設定に永続化する(起動時 app.js が getPublic から復元する契約に対応)。
  //   排他で shuffle/repeat が連動変更されるため確定後の両値を保存する。
  //   setPublic は localStorage への書込のみで音声経路(audio/MediaSession/AudioContext)に無関係。
  setPublic({ shuffleMode: appState.get().shuffleMode, repeatMode: appState.get().repeatMode });
  // キュー順が変わったので「次曲」も変わる → プリロードを取り直す
  schedulePreload();
}

/**
 * リピートモード変更
 * - "none" / "all" / "one" を順に循環
 * - "one" (単曲リピート) のときはシャッフルを OFF にする（排他）
 * - "all" (キューリピート) はシャッフルと共存可能
 *
 * 重要: 以前は audio.loop = true でループしていたが、iOS のロック画面で
 *       一時停止すると別のアプリの音声に切り替わるデグレが発生したため、
 *       loop 属性は使わず JS の onEnded → advanceFromEnded で実装する。
 */
export function setRepeatMode(mode) {
  if (!["none", "one", "all"].includes(mode)) return;
  // 排他: 単曲リピートにする場合はシャッフルを OFF にし、原順序を復元する
  if (mode === "one" && appState.get().shuffleMode) {
    appState.set({ shuffleMode: false });
    if (state.origQueue) {
      const curId = state.queue[state.queueIndex]?.id;
      state.queue = state.origQueue.slice();
      let idx = state.queue.findIndex((t) => t.id === curId);
      if (idx < 0) {
        // 現在曲が原キューに見つからない異常時。先頭にフォールバック(挙動は従来と同じ)し警告を残す。
        console.warn("[audio-engine] 単曲リピート移行時に現在曲が原キューに見つかりません。先頭にフォールバックします", curId);
        idx = 0;
      }
      state.queueIndex = idx;
      state.origQueue = null;
      appState.set({ queue: state.queue.map((t) => t.id), queueIndex: state.queueIndex });
    }
  }
  appState.set({ repeatMode: mode });
  // ★ iOS ロック画面挙動を壊す原因になっていたため、audio.loop は使わない。
  //    単曲リピートは onEnded → advanceFromEnded 内で currentTime=0 + play() で実装。
  audioEl.loop = false;
  // 再生モードを設定に永続化する(起動時 app.js が getPublic から復元する契約に対応)。
  //   排他で shuffle/repeat が連動変更されるため確定後の両値を保存する。
  //   setPublic は localStorage への書込のみで音声経路に無関係。
  setPublic({ shuffleMode: appState.get().shuffleMode, repeatMode: appState.get().repeatMode });
  // リピートモード変更で「次曲」の判定が変わる
  //   (one ⇄ all/none で末尾の wrap や同一曲ループ可否が変わる) → プリロード取り直し
  schedulePreload();
}

/**
 * 再生を完全に停止し、キュー・現在曲・MediaSession を初期化する。
 * - 曲削除時 / 全データ削除時に呼ぶ
 */
export function stopPlayback() {
  stopProgressFreezeMonitor();
  clearStallRecoveryTimer();
  clearPlayingWatchdog();
  clearResumeWatchdog();
  abortActiveBackgroundCache();
  clearPendingExternalResume();
  pendingDriveResume = null;
  if (activePlaybackSession) {
    activePlaybackSession.destroy();
    activePlaybackSession = null;
  }
  // ★ 進行中の loadAndPlay (await getBlob/loadedmetadata 中) を無効化する。
  //   transitionToken を進めることで、再開時の stale チェックで中断される
  //   (削除した曲が一瞬再生されたり、currentObjectUrl が再投入されるのを防ぐ)。
  //   transitioning も明示的に false に戻す (in-flight の finally は token 不一致で
  //   解除しないため、ここで確実にリセットしないと立ちっぱなしになる)。
  state.transitionToken++;
  state.transitioning = false;
  // 停止で再生コンテキストが終わるため連続スキップ計数も初期化(次回再生へ持ち越さない)。
  state.consecutiveSkips = 0;

  if (mainAudioEl) {
    try { mainAudioEl.pause(); } catch {}
    try { mainAudioEl.removeAttribute("src"); mainAudioEl.load(); } catch {}
  }
  if (streamAudioEl) {
    try { streamAudioEl.pause(); } catch {}
    try { streamAudioEl.removeAttribute("src"); streamAudioEl.load(); } catch {}
  }
  if (state.currentObjectUrl) {
    if (state.currentObjectUrl.startsWith("blob:")) {
      try { URL.revokeObjectURL(state.currentObjectUrl); } catch {}
    }
    state.currentObjectUrl = null;
  }
  state.isDirectStream = false;
  state.streamFallbackInProgress = false;
  // プリロード済み URL も破棄（リーク防止）
  clearPreload();
  applyKeyShift(0);
  appState.set({ currentKeyShift: 0 });
  // artwork URL は artwork-cache が ID 単位で管理しているため、ここでは
  // 明示 revoke しない（曲削除時 = releaseArtwork で個別に解放される）
  state.queue = [];
  state.queueIndex = -1;
  state.origQueue = null;
  state.userPausedExplicitly = true;
  state.sessionPlayed = 0;
  appState.set({
    currentTrack: null,
    isPlaying: false,
    loadingTrackId: null,
    playbackStatus: "paused",
    duration: 0,
    currentTime: 0,
    queue: [],
    queueIndex: -1,
    scrobbleProgress: 0,
    nowPlayingSent: false,
    scrobbledForCurrent: false,
    scrobbleResult: "none",
    scrobbleReason: null,
    // 再生コンテキスト（どのプレイリストから再生していたか）もクリア
    currentPlaylistId: null,
    currentPlaylistName: null,
  });
  if (navigator.mediaSession) {
    try { navigator.mediaSession.metadata = null; } catch {}
    try { navigator.mediaSession.playbackState = "none"; } catch {}
  }
  clearSessionState();
}

export function getAudioElement() { return activeAudioEl; }
export function getQueue() { return state.queue.slice(); }

/* ============ 内部実装 ============ */

/**
 * loadAndPlay の各 await 後に呼ぶ「世代 stale 判定 + 後始末」ヘルパ。
 *
 * await 中に別の遷移 (rapid playPrev/playNext 連打、ended→次曲、stopPlayback 等)
 * が始まっていたら myToken は最新でなくなる。その場合は自分が作った ownUrl が
 * 既に currentObjectUrl から外れていれば revoke してリークを防ぎ、true を返す。
 * 呼出側は true なら play せず return する。
 *
 * 2 箇所 (loadedmetadata 後 / resumeEqContext 後) で同一ロジックを使うため、
 * 判定と後始末を 1 関数に集約して両者が乖離しないようにする。
 */
function isSupersededTransition(myToken, ownUrl) {
  if (myToken === state.transitionToken) return false;
  // stale: 新しい遷移が currentObjectUrl を別 URL (or null) に置換済みのはず。
  // 自分の URL がもう使われていなければ revoke (二重 revoke は無害)。
  if (state.currentObjectUrl !== ownUrl && ownUrl && ownUrl.startsWith("blob:")) {
    try { URL.revokeObjectURL(ownUrl); } catch {}
  }
  return true;
}

async function loadAndPlay(track, { startTime = 0, _skipTruncatedCacheRetry = false } = {}) {
  if (!track) return;
  const t0 = (typeof performance !== "undefined" && typeof performance.now === "function") ? performance.now() : Date.now();
  const session = beginPlaybackSession(track, state.queueIndex, startTime);
  const myAttemptId = session.playAttemptId;
  state.currentPlayAttemptId = myAttemptId;

  logPerfMark(track.id, "tap", t0);
  logPerfMark(track.id, "track_resolved", t0);

  // 前曲のバックグラウンドキャッシュが進行中の場合、不要な通信を即座に中断
  // （再生開始する曲自身の先行キャッシュは継続させる）
  abortActiveBackgroundCache(track?.id);

  teardownStandby();
  setupAudioSession();
  // iOS/iPadOS で streamAudioEl (audioContextState=none) 再生開始時に無音で始まるのを防ぐため、
  // 音声経路に未接続の独立アクティベータで AVAudioSession を非ブロッキング再活性化する
  resumeSessionActivator().catch(() => {});
  resetSession(track?.id);

  const myToken = ++state.transitionToken;
  state.transitioning = true;
  state.userPausedExplicitly = false;
  state.isDirectStream = false;
  state.streamFallbackInProgress = false;

  // ★ pendingDriveResume の復帰試行世代情報を記録
  if (pendingDriveResume && pendingDriveResume.trackId === track?.id) {
    pendingDriveResume.resumeSessionId = session.sessionId;
    pendingDriveResume.resumePlayAttemptId = myAttemptId;
    pendingDriveResume.resumeTransitionToken = myToken;
  }

  appState.set({
    currentTrack: track,
    duration: track.duration || 0,
    currentTime: startTime || 0,
    isPlaying: false,
    loadingTrackId: track?.id || null,
    playbackStatus: "loading",
    scrobbleProgress: 0,
    nowPlayingSent: false,
    scrobbledForCurrent: false,
    scrobbleResult: "none",
    scrobbleReason: null,
  });

  updateMediaSessionMetadata(track);
  updateMediaPositionState({ position: startTime || 0, duration: track.duration });

  // ★ キーチェンジの反映: track から厳格に決定（未設定・null・NaNは必ず 0、前曲の値を流用しない）
  const trackKeyShift = session.requestedKeyShift;
  appState.set({ currentKeyShift: trackKeyShift });

  const pub = getPublic() || {};
  const isEffectsActive = !!pub.enableAudioEffects;
  const isKeyShiftActive = trackKeyShift !== 0;
  const needsWebAudio = isEffectsActive || isKeyShiftActive;

  // ★ Phase 0: 音源 URL / Blob の取得
  let targetUrl = null;
  let blobErr = null;
  let isDirectStream = false;
  let isUncachedDirectStream = false;
  const isDrive = session.isDrive;

  // 1. Prewarm キャッシュにあるか確認
  const prewarmed = prewarmCache.get(track.id);
  if (prewarmed) {
    if (pub.driveProxyStreamEnabled && (isDrive || isDriveTrack(track)) && (prewarmed.isStream || !prewarmed.objectUrl)) {
      // ★ Beta中継ON時は、未完了PromiseやストリームURLの待機を破棄して即時Range中継へ進む
      //   （すでにキャッシュ済みローカル Blob の objectUrl が完了済みなら 0ms ヒットとして活用する）
      prewarmCache.delete(track.id);
    } else if (prewarmed.isStream && shouldBypassDriveStreaming(track)) {
      prewarmCache.delete(track.id);
    } else {
      prewarmCache.delete(track.id);
      if (prewarmed.objectUrl) {
        targetUrl = prewarmed.objectUrl;
      } else if (prewarmed.promise) {
        targetUrl = await prewarmed.promise;
      }
      if (prewarmed.isStream) {
        isDirectStream = true;
        isUncachedDirectStream = true;
        state.isDirectStream = true;
        if (needsWebAudio) notifyUncachedFastStreamOnce();
      }
      if (targetUrl) {
        if (!prewarmed.isStream) session.isCached = true;
        logPerfMark(track.id, "prewarm_hit", t0);
      }
    }
  }

  // 1.5. インメモリ LRU Blob キャッシュ確認 (キャッシュ済み FLAC/MP3 を 0ms で URL 化)
  const isInCachedBlobRecovery = state.cachedBlobRecoveryTrackId === track.id && state.cachedBlobRecoveryStage >= 1;
  if (!targetUrl && !isInCachedBlobRecovery) {
    let memBlob = getMemoryBlob(track.id);
    if (memBlob) {
      if (isCachedBlobSuspect(memBlob, track)) {
        console.warn("[audio-engine] 不完全なメモリキャッシュ Blob を検知したため破棄します:", track.id, memBlob.size, track.fileSize);
        evictMemoryBlob(track.id);
        if (isDrive || isDriveTrack(track)) {
          deleteCachedBlob(track.id).catch(() => {});
        }
      } else {
        if (isAppleDevice() && !memBlob._detachedInMemory && !memBlob._headerVerified) {
          const detached = await detachIdbBlobForPlayback(memBlob, track);
          if (detached) {
            memBlob = detached;
            putMemoryBlob(track.id, memBlob);
          } else {
            evictMemoryBlob(track.id);
            if (isDrive || isDriveTrack(track)) deleteCachedBlob(track.id).catch(() => {});
            memBlob = null;
          }
        }
        if (memBlob) {
          targetUrl = createPlayableBlobUrl(memBlob, track);
          if (targetUrl) {
            session.isCached = true;
            session.cachedBlobSize = memBlob.size || 0;
            logPerfMark(track.id, "memory_lru_hit", t0);
          }
        }
      }
    }
  }

  // 2. 未キャッシュの Google Drive 曲:
  //    EQ または キーチェンジ が有効な場合でも、全量ダウンロード待機をバイパスし、
  //    ダイレクトストリーミング (HTTP Range) で最速で音出しを開始する。
  if (!targetUrl && (isDrive || isDriveTrack(track))) {
    logPerfMark(track.id, "cache_checked", t0);
    const cached = await hasCachedBlob(track.id).catch(() => false);
    session.isCached = cached;
    if (!cached) {
      logPerfMark(track.id, "auth_checked", t0);
      session.activeElement = streamAudioEl;
      setActiveAudioElement(streamAudioEl);
      try {
        let token = await getDriveToken();
        if (!token) {
          // ★ 診断記録: トークン取得失敗 (サイレント更新失敗を含む) は、従来どの診断生成経路
          //    (最終失敗 / 途中切断 / Proxy確立失敗) にも載らず、設定画面の診断コピーで
          //    失敗理由を確認できなかったため、再接続モーダル表示前にここで記録する。
          //    再生・再接続の挙動は変更しない (記録のみ)。
          session.tokenError = true;
          try {
            const silentFailure = typeof getLastSilentRefreshFailure === "function" ? getLastSilentRefreshFailure() : null;
            const resolution = typeof getLastTokenResolution === "function" ? getLastTokenResolution() : null;
            const diagError = new Error(silentFailure && silentFailure.error
              ? `silent_refresh_failed: ${silentFailure.error}`
              : (resolution && resolution.outcome ? `drive_token_unavailable: ${resolution.outcome}` : "drive_token_unavailable"));
            generatePlaybackDiagnostics(session, track, diagError);
          } catch {}
          // 未連携またはトークンなし: 再生を保留し、pending state を記録
          setPendingPlayback(track, state.queue, state.queueIndex);
          // ユーザー操作による再連携待ちの間、無音ループを一時解除してモーダルを表示
          try { audioEl.pause(); } catch {}
          token = await promptDriveReconnectModal({ track });
          if (!token) {
            clearPendingPlayback();
            // ユーザーがキャンセルした場合は勝手に次曲へスキップせず停止状態で待機
            if (myToken === state.transitionToken) {
              state.transitioning = false;
              if (audioEl && isAudioElementPlayingSilentPrimer(audioEl)) {
                try { audioEl.pause(); audioEl.loop = false; audioEl.removeAttribute("src"); } catch {}
              }
              session.playbackStatus = "paused";
              appState.set({ isPlaying: false, loadingTrackId: null, playbackStatus: "paused" });
              if (navigator.mediaSession) {
                try { navigator.mediaSession.playbackState = "none"; } catch {}
              }
            }
            return;
          }
          clearPendingPlayback();
          primeAudioElement(streamAudioEl);
        }

        session.hasToken = Boolean(token);
        session.isFlacDetected = isFlacTrack(track);

        // ★ iOS / PWA standalone、または FLAC 音源における未キャッシュ音源の最適化:
        if (shouldBypassDriveStreaming(track)) {
          // 【段階B】driveProxyStreamEnabled が有効な場合、同一オリジン Range 中継 (/api/drive-stream) を安全に試行
          if (pub.driveProxyStreamEnabled) {
            session.proxyEnabled = true;
            try {
              session.proxySessionCreated = false;
              session.proxyRequestStarted = false;
              logPerfMark(track.id, "proxy_session_check", t0);
              // セッションが事前確立済みなら 0ms で完了。未確立の場合のみ初期化（標準3500msタイムアウト）
              let sessionOk = isDriveStreamSessionReady();
              if (!sessionOk) {
                logPerfMark(track.id, "proxy_session_fetch", t0);
                sessionOk = await ensureDriveStreamSession(token);
                // 一時的なモバイル回線タイムアウト / 5xx で毎曲モーダルを出さないよう 1 回だけリトライ
                if (!sessionOk && myToken === state.transitionToken && !state.userPausedExplicitly) {
                  const lastDiag = typeof getLastDriveSessionDiagnostic === "function" ? getLastDriveSessionDiagnostic() : null;
                  const isClientAuthErr = lastDiag?.proxyResponseCode === 400 || lastDiag?.proxyResponseCode === 401 || lastDiag?.proxyResponseCode === 403;
                  if (!isClientAuthErr && (typeof navigator === "undefined" || navigator.onLine !== false)) {
                    logPerfMark(track.id, "proxy_session_retry", t0);
                    sessionOk = await ensureDriveStreamSession(token, { force: true, timeoutMs: 5000 });
                  }
                }
              }
              if (sessionOk && myToken === state.transitionToken) {
                session.proxySessionCreated = true;
                logPerfMark(track.id, "proxy_session_done", t0);
                const proxyUrl = getDriveProxyStreamUrl(track);
                if (proxyUrl) {
                  targetUrl = proxyUrl;
                  isDirectStream = true;
                  isUncachedDirectStream = true;
                  state.isDirectStream = true;
                  session.sourceType = "drive_proxy_stream";
                  session.proxyRequestStarted = true;
                  logPerfMark(track.id, "proxy_url_ready", t0);
                  if (needsWebAudio) notifyUncachedFastStreamOnce();
                }
              } else {
                logPerfMark(track.id, "proxy_session_failed", t0);
              }
            } catch (proxySetupErr) {
              logPerfMark(track.id, "proxy_session_error", t0);
              console.warn("[audio-engine] drive-stream プロキシセッション準備失敗:", proxySetupErr);
            }
          }

          if (!targetUrl) {
            // ★ 要件 # 2: Beta ON の未キャッシュFLACでは、再生開始前に全量Blob取得を絶対に開始しない！
            if (pub.driveProxyStreamEnabled) {
              const lastDiag = typeof getLastDriveSessionDiagnostic === "function" ? getLastDriveSessionDiagnostic() : null;
              const isTimeout = Boolean(lastDiag?.proxyTimedOut || lastDiag?.proxyFetchErrorCategory === "timeout_aborted");
              const err = new Error(isTimeout
                ? "Drive Range 中継セッションの確立に失敗しました (Session timeout: AbortError)"
                : "Drive Range 中継セッションの確立に失敗しました (Session cookie)");
              if (isTimeout) {
                err.name = "AbortError";
                err.isProxyTimeout = true;
              }
              throw err;
            }
            logPerfMark(track.id, "drive_fast_fallback", t0);
            const fastErr = new Error("Fast Drive fetch");
            fastErr.isFastFallback = true;
            const recovered = await attemptDriveFlacBlobFallback(session, track, myAttemptId, fastErr);
            if (recovered) {
              return;
            }
            handlePlaybackFinalFailure(myAttemptId, track, session.fallbackError || fastErr);
            return;
          }
        }

        // ダイレクトストリーミング URL を取得して即座に再生開始（FLAC 全量 DL を待たない）
        if (!targetUrl) {
          const streamUrl = await getDriveStreamUrl(track.id, token);
          if (streamUrl) {
            targetUrl = streamUrl;
            isDirectStream = true;
            isUncachedDirectStream = true;
            state.isDirectStream = true;
            session.sourceType = "drive_stream";
            logPerfMark(track.id, "stream_url_ready", t0);
            if (needsWebAudio) {
              notifyUncachedFastStreamOnce();
            }
          } else {
            throw new Error("ストリームURLの取得に失敗しました");
          }
        }
      } catch (driveErr) {
        console.warn("[audio-engine] Drive ストリーム準備失敗:", driveErr);
        if (myToken === state.transitionToken) {
          state.transitioning = false;
          if (audioEl && isAudioElementPlayingSilentPrimer(audioEl)) {
            try { audioEl.pause(); audioEl.loop = false; audioEl.removeAttribute("src"); } catch {}
          }
          if (pub.driveProxyStreamEnabled) {
            if (state.userPausedExplicitly) {
              session.playbackStatus = "paused";
              appState.set({ isPlaying: false, loadingTrackId: null, playbackStatus: "paused", currentTime: startTime || 0 });
              if (navigator.mediaSession) {
                try { navigator.mediaSession.playbackState = "paused"; } catch {}
              }
              return;
            }
            const lastDiag = typeof getLastDriveSessionDiagnostic === "function" ? getLastDriveSessionDiagnostic() : null;
            const classification = classifyDriveStreamError(driveErr, {
              isMidTrack: (startTime || 0) > 0,
              proxyFetchErrorCategory: lastDiag?.proxyFetchErrorCategory,
              proxyTimedOut: lastDiag?.proxyTimedOut,
            });
            session.isStale = true;
            pendingDriveResume = {
              trackId: track.id,
              time: startTime || 0,
              queueIndex: state.queueIndex,
              reason: classification.type,
              sourcePlayAttemptId: myAttemptId,
              createdAt: Date.now(),
              reconnectInProgress: false,
              promptShown: true,
            };
            session.playbackStatus = "drive_reconnect_required";
            appState.set({
              isPlaying: false,
              loadingTrackId: null,
              playbackStatus: "drive_reconnect_required",
              currentTime: startTime || 0,
            });
            if (navigator.mediaSession) {
              try { navigator.mediaSession.playbackState = "paused"; } catch {}
            }
            updateMediaPositionState({ position: startTime || 0, duration: track.duration });
            generatePlaybackDiagnostics(session, track, driveErr, { disconnectDecisionSource: classification.type });
            triggerDrivePlaybackReconnect().catch(() => {});
            return;
          }
          session.playbackStatus = "error";
          appState.set({ isPlaying: false, loadingTrackId: null, playbackStatus: "error" });
          toast(driveErr.message || "Google Drive の曲を読み込めませんでした", "err", 4000);
        }
        return; // ★ 再生失敗時に全量 getBlob へフォールバックしない（通信量・負荷爆発防止）
      }
    }
  }

  // 3. 音源 Blob 取得 (ローカル曲、キャッシュ済み Drive 曲)
  if (!targetUrl && !isUncachedDirectStream) {
    logPerfMark(track.id, "getBlob_start", t0);
    let blob = await getBlob(track.id).catch((e) => {
      console.warn("[audio-engine] getBlob 失敗", track.id, e);
      blobErr = e;
      return null;
    });
    logPerfMark(track.id, "getBlob_done", t0);
    // Drive 曲で 401 / 未接続エラーだった場合は、スキップせずその場で再連携モーダルを出して再試行
    if (!blob && isDrive && blobErr && /401|接続されていません|期限/.test(blobErr.message || "")) {
      try {
        try { audioEl.pause(); } catch {}
        const newToken = await promptDriveReconnectModal({ track, reason: blobErr.message });
        if (!newToken) {
          if (myToken === state.transitionToken) {
            state.transitioning = false;
            appState.set({ isPlaying: false, loadingTrackId: null, playbackStatus: "paused" });
            if (navigator.mediaSession) {
              try { navigator.mediaSession.playbackState = "none"; } catch {}
            }
          }
          return;
        }
        primeAudioElement();
        blobErr = null;
        blob = await getBlob(track.id).catch((e) => {
          blobErr = e;
          return null;
        });
      } catch (_) {}
    }
    if (blob) {
      if (!_skipTruncatedCacheRetry && (isDrive || isDriveTrack(track)) && isCachedBlobSuspect(blob, track)) {
        console.warn("[audio-engine] 不完全なキャッシュ Blob を検知したため破棄して Drive から再取得します:", track.id, blob.size, track.fileSize);
        recordSessionDiagEvent("truncated_cached_blob_evicted", `${blob.size}/${track.fileSize || 0}`);
        evictMemoryBlob(track.id);
        await deleteCachedBlob(track.id).catch(() => {});
        if (myToken === state.transitionToken) {
          session.isStale = true;
          return loadAndPlay(track, { startTime, _skipTruncatedCacheRetry: true });
        }
        return;
      }
      if (isAppleDevice() && !blob._detachedInMemory && !blob._headerVerified) {
        const detached = await detachIdbBlobForPlayback(blob, track);
        if (detached) {
          blob = detached;
          putMemoryBlob(track.id, blob);
        } else if (!_skipTruncatedCacheRetry && (isDrive || isDriveTrack(track))) {
          console.warn("[audio-engine] 読出不能なキャッシュ Blob を破棄して Drive から再取得します:", track.id);
          recordSessionDiagEvent("unreadable_cached_blob_evicted", track.id);
          evictMemoryBlob(track.id);
          await deleteCachedBlob(track.id).catch(() => {});
          if (myToken === state.transitionToken) {
            session.isStale = true;
            return loadAndPlay(track, { startTime, _skipTruncatedCacheRetry: true });
          }
          return;
        }
      }
      targetUrl = createPlayableBlobUrl(blob, track);
      if (targetUrl) {
        session.isCached = true;
        session.cachedBlobSize = blob.size || 0;
      }
    }
  }

  // 待機中にユーザーが別の曲をタップしていた場合は、古い遷移を破棄して終了
  if (isSupersededTransition(myToken, targetUrl)) {
    return;
  }

  if (!targetUrl) {
    state.transitioning = false;
    appState.set({ isPlaying: false, loadingTrackId: null, playbackStatus: "error" });
    if (navigator.mediaSession) {
      try { navigator.mediaSession.playbackState = "none"; } catch {}
    }
    try {
      audioEl.pause();
      audioEl.loop = false;
      audioEl.src = "";
    } catch {}
    console.warn("音源データ未発見", track.id);
    const reason = (blobErr && blobErr.message) ? blobErr.message : "ファイル本体が見つかりません";
    await skipToNextOnError(reason, track);
    return;
  }

  const clearTransitioning = () => {
    if (myToken === state.transitionToken) state.transitioning = false;
  };

  try {
    // === Phase 1〜2: URL 差替 & 即座に play() ===
    // ★ 注意: await getBlob の後に audioEl.pause() を呼んではいけない。
    //   primeAudioElement() が無音 WAV ループで維持している iOS の再生アクティブ状態を
    //   非同期コンテキストで pause() すると User Gesture 権限が失われ、直後の play() が
    //   NotAllowedError でブロックされて「2回タップしないと流れない」原因になる。
    // primeAudioElement の play() が実行中の場合、WebKit の AbortError (interrupted by load request) を
    // 防ぐため、play() の settle を待機してから src を差し替える。
    if (isUncachedDirectStream) {
      // 5. mainAudioEl を pause
      try { mainAudioEl.pause(); } catch {}
      // streamAudioEl へ切り替える際は mainAudioEl 用プライマーの完了を待たない（不要な開始遅延を除去）
      primePromise = null;
      // 6. mainAudioEl が非アクティブなら src 解除後に load
      if (mainAudioEl.src) {
        mainAudioEl.removeAttribute("src");
        try { mainAudioEl.load(); } catch {}
      }
      // 7. streamAudioEl をアクティブ化
      setActiveAudioElement(streamAudioEl);
      streamAudioEl.preload = "auto";
      // 8. streamAudioEl を pause
      try { streamAudioEl.pause(); } catch {}
      // 9. 古い src がある場合のみ src 解除
      // 10. 古い src を解除した場合のみ load
      if (streamAudioEl.src && streamAudioEl.src !== targetUrl) {
        streamAudioEl.removeAttribute("src");
        try { streamAudioEl.load(); } catch {}
      }
    } else {
      setActiveAudioElement(mainAudioEl);
      session.activeElement = mainAudioEl;
      if (!session.sourceType || session.sourceType === "none") {
        session.sourceType = "cached_blob";
      }
    }

    if (primePromise) {
      try {
        await primePromise;
      } catch (_) {}
      primePromise = null;
      if (isSupersededTransition(myToken, targetUrl)) {
        return;
      }
    }

    const oldUrl = state.currentObjectUrl;
    state.currentObjectUrl = targetUrl;
    audioEl.src = targetUrl;
    logPerfMark(track.id, "audio_src_set", t0);

    let startTimeApplied = startTime <= 0;
    const applyStartTimeOnce = () => {
      if (startTimeApplied || startTime <= 0 || myToken !== state.transitionToken) return;
      if (audioEl.readyState >= 1) {
        try {
          audioEl.currentTime = startTime;
          if (Math.abs((audioEl.currentTime || 0) - startTime) < 1.5) {
            startTimeApplied = true;
          }
        } catch {}
      }
    };

    const onMeta = () => {
      audioEl.removeEventListener("loadedmetadata", onMeta);
      if (myToken !== state.transitionToken) return;
      logPerfMark(track.id, "loadedmetadata", t0);
      applyStartTimeOnce();
    };
    const onCanPlay = () => {
      audioEl.removeEventListener("canplay", onCanPlay);
      if (myToken !== state.transitionToken) return;
      logPerfMark(track.id, "canplay", t0);
      applyStartTimeOnce();
    };
    let bgCacheTriggered = false;
    const triggerBgCache = () => {
      if (bgCacheTriggered) return;
      bgCacheTriggered = true;
      // プロキシ再生中もバックグラウンドキャッシュする（取得は端末から Drive へ直接。
      // 中継転送量は増えず、次回再生が blob 経路になって開始待ちが消える）。
      // 開始は playing 到達時のみで、ストリーム開始直後の帯域競合は避ける。
      if (isUncachedDirectStream && isDrive && myToken === state.transitionToken) {
        startBackgroundDriveCache(track.id, t0);
      }
    };
    const onPlaying = () => {
      audioEl.removeEventListener("playing", onPlaying);
      if (myToken !== state.transitionToken) return;
      logPerfMark(track.id, "playing", t0);
      clearPlayingWatchdog();
      if (session) {
        session.playingAt = Date.now();
        session.playbackStatus = "playing";
      }
      if (isPerfDebugEnabled()) {
        console.log(`[AudioPerf] [${track.id}] tap → playing: +${(performance.now() - t0).toFixed(1)}ms`);
      }
      appState.set({ isPlaying: true, loadingTrackId: null, playbackStatus: "playing" });
      if (navigator.mediaSession) {
        navigator.mediaSession.playbackState = "playing";
      }
      triggerBgCache();
      hydrateTrackMetadata(track.id);
      schedulePreload();
      updateTrack(track.id, {
        playCount: (track.playCount || 0) + 1,
        lastPlayedAt: Date.now(),
      }).catch(() => {});

      // ★ 無音検知と安全な自動復旧（Web Audio 接続時の無音化防止・1セッション最大1回）
      scheduleSilenceCheck(session);
    };
    const listenerOpts = session?.abortController?.signal ? { signal: session.abortController.signal } : undefined;
    audioEl.addEventListener("loadedmetadata", onMeta, listenerOpts);
    audioEl.addEventListener("canplay", onCanPlay, listenerOpts);
    audioEl.addEventListener("playing", onPlaying, listenerOpts);

    audioEl.loop = false;
    try { if (audioEl.muted) audioEl.muted = false; } catch {}
    audioEl.playbackRate = getEffectivePlaybackRate();
    applyTrackVolume(audioEl, track);

    if (startTime > 0) {
      try { audioEl.currentTime = startTime; } catch {}
    }

    if (isUncachedDirectStream) {
      // ★ 未キャッシュGoogle Driveダイレクトストリーム時:
      // CORS制約による無音化を防ぐため、初回再生時はWeb Audio APIをバイパス
      session.appliedKeyShift = 0;
      applyKeyShift(0, streamAudioEl);
      appState.set({ currentKeyShift: 0 });
      if (needsWebAudio) {
        notifyUncachedFastStreamOnce();
      }
    } else {
      // キャッシュ済み曲またはローカル曲: 安全にWeb Audioを接続 (mainAudioEl)
      // ★ 新曲の Track.keyShift を必ず反映（0 の場合も Worklet リセット＆完全バイパス化）
      session.appliedKeyShift = trackKeyShift;
      applyKeyShift(trackKeyShift, mainAudioEl);
      appState.set({ currentKeyShift: trackKeyShift });
      if (pub.enableAudioEffects && mainAudioEl) {
        try { applyEffectsSetting(mainAudioEl, true); } catch (_) {}
      }
      resumeEqContext().catch(() => {});
    }

    // getBlob 中にバックグラウンドメタデータ補完が走った可能性があるため最新 track を取得
    const latestTrack = state.queue[state.queueIndex]?.id === track.id
      ? state.queue[state.queueIndex]
      : (appState.get().currentTrack?.id === track.id ? appState.get().currentTrack : track);

    appState.set({
      currentTrack: latestTrack,
      duration: latestTrack.duration || 0,
      currentTime: startTime || 0,
    });

    // === play() の前に MediaSession を即座に同期設定 ===
    updateMediaSessionMetadata(latestTrack);
    updateMediaPositionState({ position: startTime || 0, duration: latestTrack.duration });

    logPerfMark(track.id, "play_called", t0);
    logPlaybackEvent("play_called", { targetEl: audioEl, track, attemptId: myAttemptId });
    if (isPerfDebugEnabled()) {
      console.log(`[AudioPerf] [${track.id}] tap → play_called: +${(performance.now() - t0).toFixed(1)}ms`);
    }

    if (state.userPausedExplicitly) {
      clearTransitioning();
      clearPlayingWatchdog();
      if (session) session.playbackStatus = "paused";
      appState.set({ isPlaying: false, loadingTrackId: null, playbackStatus: "paused" });
      if (navigator.mediaSession) {
        try { navigator.mediaSession.playbackState = "paused"; } catch {}
      }
      ensureMediaSessionActions();
      return;
    }

    startPlayingWatchdog(myAttemptId, track, startTime, isDirectStream);

    try {
      const p = audioEl.play();
      if (p && typeof p.then === "function") {
        p.then(() => {
          logPerfMark(track.id, "play_resolved", t0);
          logPlaybackEvent("play_resolved", { targetEl: audioEl, track, attemptId: myAttemptId, playPromiseResult: "resolved" });
          clearTransitioning();
          state.consecutiveSkips = 0;
          if (startTime > 0 && !startTimeApplied) {
            try {
              audioEl.currentTime = startTime;
              if (Math.abs((audioEl.currentTime || 0) - startTime) < 1.5) startTimeApplied = true;
            } catch {}
          }
          armResumeWatchdog();
        }).catch(async (err) => {
          if (err?.name === "AbortError" && session?.proxyNudgeInProgress && !state.userPausedExplicitly) {
            return;
          }
          logPlaybackEvent("play_rejected", { targetEl: audioEl, track, attemptId: myAttemptId, error: err, playPromiseResult: `rejected: ${err?.name || err?.message || err}` });
          clearTransitioning();
          clearPlayingWatchdog();
          console.warn("[audio-engine] play 失敗", err);

          if (err?.name === "AbortError" && state.userPausedExplicitly) {
            if (session) session.playbackStatus = "paused";
            appState.set({
              isPlaying: false,
              loadingTrackId: null,
              playbackStatus: "paused",
            });
            if (navigator.mediaSession) {
              try { navigator.mediaSession.playbackState = "paused"; } catch {}
            }
            ensureMediaSessionActions();
            return;
          }

          if (err?.name === "NotAllowedError") {
            persistLiveDiagEvent("play_rejected_not_allowed", track?.id || "");
            if (session) session.playbackStatus = "paused";
            appState.set({
              isPlaying: false,
              loadingTrackId: null,
              playbackStatus: "paused",
              currentTime: startTime || appState.get().currentTime || 0,
            });
            if (navigator.mediaSession) {
              try { navigator.mediaSession.playbackState = "paused"; } catch {}
            }
            updateMediaPositionState({ position: startTime || 0, duration: track.duration });
            toast(isDrive ? "Driveへ接続しました。再生ボタンを押すと続きから再開します" : "ブラウザの自動再生制限により一時停止しました。再生ボタンを押してください", "ok", 4000);
            return;
          }

          // ★ 未キャッシュDrive FLACのBlobフォールバック判定
          if (shouldAttemptBlobFallback(session, track, err)) {
            const recovered = await attemptDriveFlacBlobFallback(session, track, myAttemptId, err);
            if (recovered) return;
          }

          // ★ キャッシュ済み Blob (blob: URL) の失効・MIME不備・破損キャッシュからの自己修復
          if (await attemptCachedBlobRecovery(session, track, myAttemptId, err)) {
            return;
          }

          if (err?.name === "AbortError" && !state.userPausedExplicitly && myToken === state.transitionToken && !session.isStale && appState.get().currentTrack?.id === track.id) {
            const retryDelays = [200, 600];
            let lastRetryErr = err;
            for (const delayMs of retryDelays) {
              try {
                await new Promise((r) => setTimeout(r, delayMs));
                if (state.userPausedExplicitly || myToken !== state.transitionToken || session.isStale || appState.get().currentTrack?.id !== track.id) {
                  return;
                }
                await audioEl.play();
                state.consecutiveSkips = 0;
                armResumeWatchdog();
                return;
              } catch (retryErr) {
                lastRetryErr = retryErr;
                if (retryErr?.name !== "AbortError") break;
              }
            }
            if (myToken === state.transitionToken && !session.isStale) {
              if (lastRetryErr?.name === "NotAllowedError") {
                persistLiveDiagEvent("play_retry_not_allowed", track?.id || "");
                if (session) session.playbackStatus = "paused";
                appState.set({
                  isPlaying: false,
                  loadingTrackId: null,
                  playbackStatus: "paused",
                  currentTime: startTime || appState.get().currentTime || 0,
                });
                if (navigator.mediaSession) {
                  try { navigator.mediaSession.playbackState = "paused"; } catch {}
                }
                updateMediaPositionState({ position: startTime || 0, duration: track.duration });
                toast(isDrive ? "Driveへ接続しました。再生ボタンを押すと続きから再開します" : "ブラウザの自動再生制限により一時停止しました。再生ボタンを押してください", "ok", 4000);
                return;
              }
              if (shouldAttemptBlobFallback(session, track, lastRetryErr)) {
                const recovered = await attemptDriveFlacBlobFallback(session, track, myAttemptId, lastRetryErr);
                if (recovered) return;
              }
              if (await attemptCachedBlobRecovery(session, track, myAttemptId, lastRetryErr)) {
                return;
              }
              // AbortError が残った場合は MediaSession を "none" で殺さず paused で待機する
              if (lastRetryErr?.name === "AbortError") {
                persistLiveDiagEvent("play_retry_abort_paused", track?.id || "");
                if (session) session.playbackStatus = "paused";
                appState.set({
                  isPlaying: false,
                  loadingTrackId: null,
                  playbackStatus: "paused",
                  currentTime: startTime || appState.get().currentTime || 0,
                });
                if (navigator.mediaSession) {
                  try { navigator.mediaSession.playbackState = "paused"; } catch {}
                }
                ensureMediaSessionActions();
                updateMediaPositionState({ position: startTime || 0, duration: track.duration });
                return;
              }
              handlePlaybackFinalFailure(myAttemptId, track, lastRetryErr);
            }
          } else {
            handlePlaybackFinalFailure(myAttemptId, track, err);
          }
        });
      } else {
        clearTransitioning();
        state.consecutiveSkips = 0;
        if (startTime > 0) {
          try { audioEl.currentTime = startTime; } catch {}
        }
      }
    } catch (err) {
      clearTransitioning();
      clearPlayingWatchdog();
      console.warn("[audio-engine] play 例外", err);
      if (err?.name === "NotAllowedError") {
        if (session) session.playbackStatus = "paused";
        appState.set({
          isPlaying: false,
          loadingTrackId: null,
          playbackStatus: "paused",
          currentTime: startTime || appState.get().currentTime || 0,
        });
        if (navigator.mediaSession) {
          try { navigator.mediaSession.playbackState = "paused"; } catch {}
        }
        updateMediaPositionState({ position: startTime || 0, duration: track.duration });
        toast(isDrive ? "Driveへ接続しました。再生ボタンを押すと続きから再開します" : "ブラウザの自動再生制限により一時停止しました。再生ボタンを押してください", "ok", 4000);
        return;
      }
      if (shouldAttemptBlobFallback(session, track, err)) {
        const recovered = await attemptDriveFlacBlobFallback(session, track, myAttemptId, err);
        if (recovered) return;
      }
      if (await attemptCachedBlobRecovery(session, track, myAttemptId, err)) {
        return;
      }
      handlePlaybackFinalFailure(myAttemptId, track, err);
    }

    // 保険: promise が解決しない異常時でも 1.5 秒後に transitioning を解除
    setTimeout(clearTransitioning, 1500);

    // 旧 URL は再生が新 URL に確実に移ってから遅延 revoke (iOS/iPadOS WebKit の非同期デコーダ参照切れ防止)
    if (oldUrl && oldUrl !== targetUrl && oldUrl.startsWith("blob:")) {
      setTimeout(() => { try { URL.revokeObjectURL(oldUrl); } catch {} }, 8000);
    }
  } finally {
    // 状態更新は onPlaying または catch で確定済み
  }
}

/**
 * 「ファイル本体が見つからない (blob = null)」確定エラー時の次曲スキップ。
 *
 * 現在この関数を呼ぶのは loadAndPlay 内の `getBlob() → null` パスのみ。
 * audio.error / play() 失敗 では呼ばない (iOS バックグラウンド再生中に
 * 一過性で発火する誤検知で連鎖スキップする不具合を防ぐため。
 * GitHub の mp3player は audio.error/play 失敗時にスキップせず、
 * ログのみで再生継続する仕様)。
 *
 * シャッフル再生やプレイリスト再生中に 1 曲だけ blob が消失している等の
 * 確定的なエラー時、ended イベントが発火せず再生全体が止まる問題への対策。
 *
 * 無限ループ防止のため、連続スキップ回数が MAX_CONSECUTIVE_SKIPS を
 * 超えたら停止して toast で通知する。
 */
async function skipToNextOnError(reason, failedTrack) {
  state.consecutiveSkips++;
  if (state.consecutiveSkips >= MAX_CONSECUTIVE_SKIPS) {
    console.warn(`連続 ${state.consecutiveSkips} 曲スキップで停止: ${reason}`);
    state.consecutiveSkips = 0;
    appState.set({ isPlaying: false });
    try { toast("複数曲の読み込みに失敗しました。再生を停止します。", "err"); } catch {}
    return;
  }
  console.warn(`スキップ (${state.consecutiveSkips}/${MAX_CONSECUTIVE_SKIPS}): ${reason}`, failedTrack?.id);
  try {
    const t = (failedTrack && failedTrack.title) || "(無題)";
    toast(`「${t}」を再生できずスキップしました（${reason}）`, "info");
  } catch {}
  // 自然遷移と同じ経路で次曲決定 / 停止判定を委ねる
  // (repeat="one" でも次曲に進むのが意図に合う。元の曲が読み込めないため)
  // → repeat="one" の場合は、advanceFromEnded がループしようとするので
  //   キュー末尾なら停止する分岐を直接ここで実装する。
  if (state.queue.length === 0) {
    appState.set({ isPlaying: false });
    return;
  }
  const repeat = appState.get().repeatMode;
  let next = state.queueIndex + 1;
  if (next >= state.queue.length) {
    if (repeat === "all") {
      next = 0;
    } else {
      // キュー末尾でスキップしようとした → 停止
      appState.set({ isPlaying: false, currentPlaylistId: null, currentPlaylistName: null });
      return;
    }
  }
  state.queueIndex = next;
  appState.set({ queueIndex: next });
  const t = state.queue[next];
  if (t) await loadAndPlay(t);
}

/**
 * 新しい audio.src に対する loadedmetadata イベントを待つ。
 *
 * ★ 重要: ここで `audioEl.readyState >= 1` の早期 return をしてはいけない。
 *
 *    audio.src を変えた直後の readyState は、ブラウザが内部状態を
 *    リセットする「前」は前トラックの値（例: HAVE_METADATA = 1）を
 *    引きずったままになるため、即座に resolve すると
 *    audio.duration がまだ前トラックの値（例: Bravo の 1秒）のまま
 *    setPositionState を呼んでしまう。
 *    その状態で新トラック（例: Alpha 2秒）を再生開始すると、iOS は
 *    「duration=1 の曲を再生中」と認識し、ロック画面進捗バーが
 *    100%（MAX）/ 50% / 40% などにずれる原因になっていた。
 *
 *  対策: 常に loadedmetadata / error イベントの発火を待つ。
 *        blob URL の場合 audio.load() を呼んだ後に必ず loadedmetadata が
 *        発火するため、フォアグラウンドでは待ち時間も最小限。
 *
 *  タイムアウト: 8 秒
 *        iOS Safari のロック画面再生中、loadedmetadata の発火が
 *        3 秒以上遅延するケースが実機で確認された。短すぎる timeout で
 *        中断して play() を呼ぶと audio 内部が未準備のまま「再生中だが
 *        無音」状態になり、ロック画面解除まで音が出なくなる不具合の
 *        原因になっていた。
 *        通常時は数十 ms で loadedmetadata が発火するので、8 秒に
 *        延長してもフォアグラウンド動作には影響しない (発火即時 resolve)。
 */
function waitForLoadedMetadata(timeoutMs = 3000) {
  // すでにメタデータ取得済み (HAVE_METADATA 以上) ならイベントを待たずに即時解決
  if (audioEl.readyState >= 1) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      audioEl.removeEventListener("loadedmetadata", finish);
      audioEl.removeEventListener("error", finish);
      resolve();
    };
    audioEl.addEventListener("loadedmetadata", finish, { once: true });
    audioEl.addEventListener("error", finish, { once: true });
    // 万一 loadedmetadata が発火しないケース（ファイル破損等）の保険
    setTimeout(finish, timeoutMs);
  });
}

function resetSession(trackId) {
  state.sessionStartedAt = Date.now();
  state.sessionPlayed = 0;
  state.lastTickAt = state.sessionStartedAt;
  state.hasScrobbledSession = false;
  state.playSessionId = `${trackId || "track"}_${state.sessionStartedAt}_${Math.random().toString(36).slice(2, 8)}`;
}

function onPlay() {
  state.lastTickAt = Date.now();
  ensureMediaSessionActions();
  saveSessionState();
}

function onPlaying(e) {
  if (activePlaybackSession && activePlaybackSession.isStale) return;

  const targetEl = (e && (e.target || e.currentTarget)) || activePlaybackSession?.activeElement || activeAudioEl || getAudioElement();

  // ★ 要件 # 9 & 10: 無音WAV (SILENT_AUDIO_URI) の playing はオーディオ要素アンロックのみを目的とする。
  // 実音源の再生成功として扱わず、pendingDriveResume の解除、playingEventReceived、
  // playbackStatus="playing"、MediaSession playbackState="playing" の更新を完全抑止する。
  if (isAudioElementPlayingSilentPrimer(targetEl)) {
    return;
  }

  // ★ Drive 中継ストリーム (drive_proxy_stream) の場合のみ、実音源 (/api/drive-stream) への到達を厳格検証
  //    キャッシュ済み Blob (cached_blob) / 直接ストリーム / FLAC フォールバックはそのまま再生成功扱いとする
  if (activePlaybackSession?.sourceType === "drive_proxy_stream" && !isDriveStreamPlaybackSuccess(activePlaybackSession, targetEl)) {
    return;
  }

  if (pendingDriveResume && shouldClearPendingDriveResume(e)) {
    pendingDriveResume = null;
  }

  if (activePlaybackSession) {
    activePlaybackSession.playingEventReceived = true;
    activePlaybackSession.playbackStatus = "playing";
    activePlaybackSession.playingAt = Date.now();
    activePlaybackSession.pendingExternalResume = false;
    if (activePlaybackSession.waitingForExternalPlaying) {
      activePlaybackSession.waitingForExternalPlaying = false;
      const elName = activeAudioEl === streamAudioEl ? "streamAudioEl" : "mainAudioEl";
      recordSessionDiagEvent("media_session_playing_received", elName);
    }
  }
  clearPendingExternalResume();
  state.cachedBlobRecoveryTrackId = null;
  state.cachedBlobRecoveryStage = 0;
  state.stallRecoveryTrackId = null;
  state.stallRecoveryCount = 0;
  appState.set({
    isPlaying: true,
    loadingTrackId: null,
    playbackStatus: "playing",
  });
  state.lastTickAt = Date.now();
  if (navigator.mediaSession) {
    try { navigator.mediaSession.playbackState = "playing"; } catch {}
  }
  ensureMediaSessionActions();
  updateMediaPositionState();
  saveSessionState();
  startProgressFreezeMonitor();
}

function onPause() {
  stopProgressFreezeMonitor();
  const targetEl = getAudioElement();
  if (isAudioElementPlayingSilentPrimer(targetEl)) return;
  if (activePlaybackSession && activePlaybackSession.isStale) return;
  if (pendingDriveResume && appState.get().playbackStatus === "drive_reconnect_required") return;
  flushSessionPlayed();

  // ★ 遷移中 (loadAndPlay 内の src 切替に伴う audioEl.pause() 呼出) や
  //   armResumeWatchdog の内部 pause→play 再試行中は外部に「pause された」と通知してはいけない。
  if (state.transitioning || state.internalResumeRetryPause) return;

  const pauseDetail = state.userPausedExplicitly ? "user" : "system_interruption";
  recordSessionDiagEvent("audio_paused_event", pauseDetail);
  appState.set({ isPlaying: false, loadingTrackId: null, playbackStatus: "paused" });
  persistLiveDiagEvent("audio_paused_event", pauseDetail);

  // ユーザー明示pause・他アプリ割り込み(Twitter動画等)のいずれも playbackState="paused" と
  // アクションハンドラを再同期し、端末プレイヤーからの再生再開を受け取れる状態を維持する。
  if (navigator.mediaSession) {
    try { navigator.mediaSession.playbackState = "paused"; } catch {}
  }
  updateMediaPositionState();
  ensureMediaSessionActions();
  saveSessionState();
}

function flushSessionPlayed() {
  const now = Date.now();
  if (state.lastTickAt && !audioEl.paused) {
    // ★ 再生速度を乗じて「曲コンテンツの再生秒数」を積算する。
    state.sessionPlayed += ((now - state.lastTickAt) / 1000) * (audioEl.playbackRate || 1);
  }
  state.lastTickAt = now;
}

let lastTimeUpdateUiAt = 0;
let lastEqCtxCheckAt = 0;

function onTimeUpdate() {
  if (activePlaybackSession && activePlaybackSession.isStale) return;
  if (audioEl.src && audioEl.src.startsWith("data:audio/wav")) return;
  flushSessionPlayed();
  const track = appState.get().currentTrack;
  if (!track) return;

  // ★ 再生途中に iOS/iPadOS の通知・Siri・イヤホン切替等で AudioContext が
  //   suspended/interrupted のまま取り残されて無音化する事象を自動復旧する（2秒間隔）
  const checkNow = Date.now();
  if (
    checkNow - lastEqCtxCheckAt >= 2000 &&
    activeAudioEl === mainAudioEl &&
    !audioEl.paused &&
    !state.userPausedExplicitly &&
    !state.transitioning
  ) {
    lastEqCtxCheckAt = checkNow;
    const eqSt = getEqContextState();
    if (eqSt === "suspended" || eqSt === "interrupted") {
      resumeEqContext().catch(() => {});
      resumeSessionActivator().catch(() => {});
    }
  }

  const realAudioDur = (isFinite(audioEl.duration) && audioEl.duration > 0.5) ? audioEl.duration : 0;
  const isAcceptable = shouldAcceptAudioDuration(track.duration, realAudioDur, { isSeeking: state.isSeeking, fileSize: track.fileSize || 0, isFlac: isFlacTrack(track) });

  if (realAudioDur > 0 && isAcceptable && (!track.duration || isSuspectPartialHeaderDuration(track) || Math.abs(track.duration - realAudioDur) > 1.5)) {
    track.duration = realAudioDur;
    appState.set({ duration: realAudioDur });
    updateTrack(track.id, { duration: realAudioDur }).catch(() => {});
  }
  const dur = (realAudioDur > 0 && isAcceptable)
    ? realAudioDur
    : (isSuspectPartialHeaderDuration(track)
      ? Math.round(track.duration * (track.fileSize / 1572864))
      : (track.duration || 0));
  const cur = audioEl.currentTime || 0;

  // ★ 終端フォールバック (End-of-track fallback)
  // Google Drive Range ストリーミングや一部ブラウザで ended イベントが
  // ドロップした場合（曲末尾で再生が停滞）、確実に次曲へ進める。
  // 正常再生中のラストノートやフェードアウトを強制カットしないよう、
  // 「終端付近に達した上で、再生位置が一定時間進まなくなった（停滞した）」ことを確認する。
  const session = activePlaybackSession;
  if (
    session &&
    !session.endedHandled &&
    !session.nextTransitionStarted &&
    !state.userPausedExplicitly &&
    !state.transitioning &&
    !state.isSeeking &&
    !state.isWaitingOrStalled &&
    realAudioDur > 0 &&
    isAcceptable &&
    isFinite(dur) &&
    dur > 0 &&
    !audioEl.paused &&
    (audioEl.readyState >= 3 || audioEl.ended)
  ) {
    const endThreshold = Math.min(0.40, Math.max(0.08, dur * 0.015));
    if (cur >= dur - endThreshold) {
      const nowMs = Date.now();
      if (session.nearEndCheckPos === null || Math.abs(cur - session.nearEndCheckPos) > 0.04) {
        // 再生が前進している最中はフォールバックを発動せず、ブラウザ本来の ended を待つ
        session.nearEndCheckPos = cur;
        session.nearEndCheckAt = nowMs;
      } else if (nowMs - session.nearEndCheckAt >= 400) {
        // 終端付近で 400ms 以上 currentTime が進まなくなった（ended ドロップ停滞）
        // ※ endedHandled / nextTransitionStarted は onEnded() 側で冪等セットする
        onEnded();
        return;
      }
    } else {
      session.nearEndCheckPos = null;
      session.nearEndCheckAt = null;
    }
  }

  // ★ UI更新のスロットリング (200ms間引き) で描画負荷を大幅軽減
  const now = Date.now();
  if (now - lastTimeUpdateUiAt >= 200 || cur === 0 || cur >= dur - 0.5) {
    lastTimeUpdateUiAt = now;
    appState.set({ currentTime: cur });
  }

  // 周期的に position state を更新（iOS のロック画面プログレスバーと
  // セッション維持のため）。timeupdate は ~250ms 間隔で発火するが、
  // ~1 秒間隔に間引く。
  // ★ 遷移中 (loadAndPlay 内で audio が一瞬動いている可能性) は更新しない。
  if (!state.transitioning && now - state.lastPositionUpdateAt > 1000) {
    updateMediaPositionState();
    state.lastPositionUpdateAt = now;
  }

  // 5秒ごとに再生位置を保存 (不意のタスクキルでも最新位置を復元可能にする)
  if (!state.lastSessionSaveAt || now - state.lastSessionSaveAt > 5000) {
    saveSessionState();
    state.lastSessionSaveAt = now;
  }

  // ★ 次曲プリロード監視 (Preload Watchdog)
  // アルバム等で 1曲目が終わる前に 100% 確実に次曲の Object URL を待機させ、
  // ended 発火時に同期高速パス（playPreloadedSync）でギャップレスに2曲目へ進ませる
  if (!state.preloadUrl && !state.preloadingId && computeNextIndex() >= 0) {
    schedulePreload();
  }

  if (!appState.get().nowPlayingSent && cur >= 1) {
    appState.set({ nowPlayingSent: true });
    if (state.onNowPlaying) state.onNowPlaying(track);
  }

  // Last.fm 公式仕様: スクロブル対象は「30秒を超える」曲のみ ("The track must be
  // longer than 30 seconds.")。30.0 秒ちょうどは対象外のため >= ではなく > で判定する。
  if (dur > 30) {
    const ratio50 = Math.min(1, state.sessionPlayed / (dur * 0.5));
    const ratio4m = Math.min(1, state.sessionPlayed / (4 * 60));
    const progress = Math.max(ratio50, ratio4m);
    if (now - lastTimeUpdateUiAt <= 50 || progress >= 1) {
      appState.set({ scrobbleProgress: progress });
    }

    if (!state.hasScrobbledSession && !appState.get().scrobbledForCurrent && progress >= 1) {
      // ★ 同期ロックフラグを即座にセット（非同期処理前の最初の1行目で多重発火を完全防止）
      state.hasScrobbledSession = true;
      appState.set({ scrobbledForCurrent: true, scrobbleResult: "sending" });

      if (state.onScrobble) {
        state.onScrobble(track, dur, state.sessionStartedAt, state.playSessionId);
      }
      recordHistory({
        trackId: track.id,
        startedAt: state.sessionStartedAt,
        durationListened: state.sessionPlayed,
        scrobbled: true,
      }).catch((e) => console.warn("[audio-engine] recordHistory 失敗", e));
    }
  }
}

const MAX_PREMATURE_END_RETRIES = 3;

/**
 * 曲の途中でストリーミング切断や iPadOS / iOS WebKit の異常 EOF により
 * 本来の終端より大幅に手前で ended が誤発火したかを判定する。
 * @param {HTMLAudioElement|null} el
 * @param {object|null} track
 * @param {PlaybackSession|null} session
 * @returns {{ premature: boolean, currentTime: number, expectedDuration: number }}
 */
export function detectPrematureEnded(el, track, session) {
  const cur = (el && typeof el.currentTime === "number" && isFinite(el.currentTime)) ? el.currentTime : 0;
  if (cur < 0.5) {
    // 再生未進行状態は誤検知しない
    return { premature: false, currentTime: cur, expectedDuration: 0 };
  }
  const elDur = (el && typeof el.duration === "number" && isFinite(el.duration) && el.duration > 0) ? el.duration : 0;
  const trackDur = (track && typeof track.duration === "number" && isFinite(track.duration) && track.duration > 0 && !isSuspectPartialHeaderDuration(track))
    ? track.duration
    : 0;
  const isStreaming = Boolean(
    state.isDirectStream ||
    session?.sourceType === "drive_proxy_stream" ||
    session?.sourceType === "drive_stream"
  );
  // ストリーミング中は audioEl.duration と track.duration の大きい方を基準とし、
  // Google Drive のキャッシュ済み Blob も、途中切断で elDur が trackDur より大幅に短い場合は
  // trackDur を基準にして誤った次曲スキップを抑止する。
  const isTruncatedDriveCache = Boolean(
    track &&
    isDriveTrack(track) &&
    trackDur >= 15 &&
    elDur > 0 &&
    elDur < trackDur - 5 &&
    elDur < trackDur * 0.95
  );
  const expectedDur = (isStreaming || isTruncatedDriveCache)
    ? Math.max(elDur, trackDur)
    : (elDur > 0 ? elDur : trackDur);

  if (expectedDur < 15) {
    return { premature: false, currentTime: cur, expectedDuration: expectedDur, isTruncatedDriveCache: false };
  }
  // ストリーミング再生で実測 elDur (>15s) の終端付近まで到達しており、
  // trackDur との差が軽微 (elDur >= trackDur * 0.85) な場合はメタデータ尺ズレであり途中切断ではない
  if (isStreaming && elDur > 15 && cur >= elDur - 1.5 && (!trackDur || elDur >= trackDur * 0.85)) {
    return { premature: false, currentTime: cur, expectedDuration: elDur, isTruncatedDriveCache: false };
  }
  // 終端より 5秒以上 かつ 全体の 5%以上 手前で ended が発火した場合は途中切断と判定
  const margin = Math.max(5, expectedDur * 0.05);
  const premature = cur < expectedDur - margin;
  return { premature, currentTime: cur, expectedDuration: expectedDur, isTruncatedDriveCache };
}

function onEnded() {
  if (activePlaybackSession && activePlaybackSession.isStale) return;
  if (state.transitioning) return;
  if (audioEl.src && audioEl.src.startsWith("data:audio/wav")) return;

  const session = activePlaybackSession;
  if (state.isSeeking) return;
  const curEl = getAudioElement();
  const curTrack = appState.get().currentTrack;

  // ★ 途中切断ガード: ストリーミング途切れや iPadOS/iOS WebKit の異常 EOF で
  //   曲の途中に ended が発火した場合、勝手に次の曲へ飛ばさず同位置から自動復帰する
  if (!state.userPausedExplicitly && curTrack) {
    const prematureCheck = detectPrematureEnded(curEl, curTrack, session);
    if (prematureCheck.premature) {
      const resumePos = prematureCheck.currentTime;
      console.warn(
        `[audio-engine] 曲の途中 (${resumePos.toFixed(1)}s / ${prematureCheck.expectedDuration.toFixed(1)}s) で ended を検知したため次曲スキップを抑止します:`,
        curTrack.id
      );
      recordSessionDiagEvent(
        "premature_ended_detected",
        `pos=${resumePos.toFixed(1)}s/${prematureCheck.expectedDuration.toFixed(1)}s`
      );
      persistLiveDiagEvent(
        "premature_ended_detected",
        `pos=${resumePos.toFixed(1)}s/${prematureCheck.expectedDuration.toFixed(1)}s`
      );
      if (state.prematureEndRecoveryTrackId !== curTrack.id) {
        state.prematureEndRecoveryTrackId = curTrack.id;
        state.prematureEndRecoveryCount = 0;
      }
      if (state.prematureEndRecoveryCount < MAX_PREMATURE_END_RETRIES) {
        const attempt = state.prematureEndRecoveryCount;
        state.prematureEndRecoveryCount++;
        // Drive キャッシュ済み Blob が途中切断していた場合は同一要素でリシークしても先へ進めないため、
        // 即座に破損キャッシュを破棄して Drive から同位置で再再生する
        if (prematureCheck.isTruncatedDriveCache && session?.sourceType === "cached_blob" && isDriveTrack(curTrack)) {
          console.warn("[audio-engine] 途中切断した Drive キャッシュを破棄して同位置から復帰します:", curTrack.id, resumePos);
          recordSessionDiagEvent("truncated_cache_ended_evict", curTrack.id);
          evictMemoryBlob(curTrack.id);
          prewarmCache.delete(curTrack.id);
          if (session) session.isStale = true;
          const tokenBeforeDelete = state.transitionToken;
          deleteCachedBlob(curTrack.id)
            .catch(() => {})
            .finally(() => {
              if (
                tokenBeforeDelete !== state.transitionToken ||
                state.userPausedExplicitly ||
                appState.get().currentTrack?.id !== curTrack.id
              ) {
                return;
              }
              loadAndPlay(curTrack, { startTime: resumePos, _skipTruncatedCacheRetry: true }).catch((err) => {
                console.warn("[audio-engine] 途中切断キャッシュ破棄後の自動復帰失敗:", err);
              });
            });
          return;
        }
        // 1回目は同一要素で同期的に再シーク＋play()（バックグラウンド/ロック画面でも AudioSession を維持しやすい）
        // ※ ただし curEl.ended === true かつ resumePos が curEl.duration 付近のときに
        //    curEl.play() を呼ぶと HTML5 仕様により 0 秒へ巻き戻って同じ曲が2回連続で流れてしまうため、
        //    要素側にまだ先がある場合のみ同一要素リトライを行う。
        const curElDur = (curEl && typeof curEl.duration === "number" && isFinite(curEl.duration)) ? curEl.duration : 0;
        const canRetrySameElement = Boolean(
          curEl &&
          curEl.src &&
          !isAudioElementPlayingSilentPrimer(curEl) &&
          (!curEl.ended || (curElDur > 0 && curElDur > resumePos + 1.5))
        );
        if (attempt === 0 && canRetrySameElement) {
          try {
            setupAudioSession();
            curEl.currentTime = resumePos;
            const p = curEl.play();
            if (p && typeof p.catch === "function") {
              p.catch(() => {
                if (session && !session.isStale && appState.get().currentTrack?.id === curTrack.id) {
                  session.isStale = true;
                  loadAndPlay(curTrack, { startTime: resumePos }).catch(() => {});
                }
              });
            }
            return;
          } catch {}
        }
        if (session) session.isStale = true;
        loadAndPlay(curTrack, { startTime: resumePos }).catch((err) => {
          console.warn("[audio-engine] 途中切断 ended からの自動復帰失敗:", err);
        });
        return;
      }
      // リトライ上限超過: 勝手に次曲へ飛ばさず、現在位置で一時停止してユーザーへ通知
      if (session) {
        session.isStale = true;
        session.playbackStatus = "paused";
      }
      state.userPausedExplicitly = true;
      appState.set({
        isPlaying: false,
        loadingTrackId: null,
        playbackStatus: "paused",
        currentTime: resumePos,
      });
      if (navigator.mediaSession) {
        try { navigator.mediaSession.playbackState = "paused"; } catch {}
      }
      updateMediaPositionState({ position: resumePos, duration: prematureCheck.expectedDuration });
      saveSessionState();
      try {
        toast("再生が途中で中断されました。再生ボタンで続きから再開できます", "info", 5000);
      } catch {}
      return;
    }
  }

  stopProgressFreezeMonitor();
  state.prematureEndRecoveryTrackId = null;
  state.prematureEndRecoveryCount = 0;
  state.stallRecoveryTrackId = null;
  state.stallRecoveryCount = 0;

  if (session) {
    if (session.endedHandled && session.nextTransitionStarted) return;
    session.endedHandled = true;
    session.nextTransitionStarted = true;
  }

  if (!appState.get().scrobbledForCurrent) {
    const track = appState.get().currentTrack;
    if (track) {
      recordHistory({
        trackId: track.id,
        startedAt: state.sessionStartedAt,
        durationListened: state.sessionPlayed,
        scrobbled: false,
      }).catch((e) => console.warn("[audio-engine] recordHistory 失敗", e));
    }
  }
  // ユーザが明示的に pause していた場合は自動進行しない。
  // 「ロック画面 pause タップ」と「曲の自然終了 (ended)」が同時に発生した際に
  // 別の曲に切り替わる競合バグを防ぐ。
  if (state.userPausedExplicitly) return;

  // 自然終了は「ユーザが明示pause」ではない
  state.userPausedExplicitly = false;
  // 自然終了専用の遷移ロジック（repeat="one" ならループ）
  advanceFromEnded();
}

function shuffleCurrentQueue() {
  if (state.queue.length <= 1) return;
  const curId = state.queue[state.queueIndex]?.id;
  if (!state.origQueue) state.origQueue = state.queue.slice();
  const rest = state.queue.filter((t) => t.id !== curId);
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }
  const cur = state.queue[state.queueIndex];
  state.queue = cur ? [cur, ...rest] : rest;
  state.queueIndex = 0;
  appState.set({ queue: state.queue.map((t) => t.id), queueIndex: 0 });
}

/* ============ メディアセッション ============ */

/**
 * Audio Session API でブラウザに「playback (音楽再生)」セッションを宣言する。
 *
 * MDN: https://developer.mozilla.org/en-US/docs/Web/API/AudioSession
 *
 * 各タイプの意味:
 *   - "playback":     音楽・動画再生。他のオーディオと混在しない (本アプリ)
 *   - "auto":         デフォルト。ブラウザが推測
 *   - "transient":    通知音など短い音
 *   - "ambient":      他のオーディオと混在可能
 *   - "play-and-record": ビデオ会議など
 *
 * iOS 16.4+ Safari でサポート。設定しても害はないので、対応していれば必ず設定する。
 * 未対応環境 (navigator.audioSession === undefined) では feature detection で skip。
 *
 * iOS Safari でこれを設定する効果:
 *   - audio session を「長時間再生される音楽」として扱う
 *   - バックグラウンド・ロック画面再生中に audio session が早期解放されにくくなる
 *   - 他のアプリの一時的な音 (通知音等) と区別される
 */
let audioSessionStateListenerAttached = false;

function setupAudioSession() {
  if (typeof navigator === "undefined") return;
  if (!navigator.audioSession) return;
  try {
    navigator.audioSession.type = "playback";
  } catch (e) {
    // type プロパティが setter として動かない実装でも害なく無視
    console.warn("[audio-engine] audioSession.type 設定失敗", e);
  }
  if (!audioSessionStateListenerAttached && typeof navigator.audioSession.addEventListener === "function") {
    audioSessionStateListenerAttached = true;
    try {
      navigator.audioSession.addEventListener("statechange", () => {
        const st = navigator.audioSession?.state || "unknown";
        recordSessionDiagEvent("audio_session_statechange", st);
        // Twitter 動画等の他アプリ割り込み終了 (interrupted -> inactive/active) 時に
        // 端末プレイヤーの MediaSession アクションと playback type を再登録しておく
        if (st !== "interrupted" && appState.get().currentTrack) {
          try { navigator.audioSession.type = "playback"; } catch {}
          ensureMediaSessionActions();
        }
      });
    } catch {}
  }
}

/* ============ 再開ウォッチドッグ (iOS コールドスタート対策) ============ */

// 再開要求から進行確認までの待ち時間と、自動再試行の上限回数。
// iPhone 実機の観測では「1 回目の再開操作は失敗するが、2 回目の操作は成功する」
// ため、1 回の自動再試行でほぼ回復する。保険としてもう 1 回だけ試す(計 2 回)。
const RESUME_WATCHDOG_DELAY_MS = 1000;
const RESUME_WATCHDOG_MAX_RETRY = 2;

/**
 * 再開ウォッチドッグの解除。
 * ユーザの明示 pause / stop の際に呼び、保留中の自動再試行が
 * ユーザの意思(停止したい)を覆して再生してしまうのを防ぐ。
 */
function clearResumeWatchdog() {
  state.internalResumeRetryPause = false;
  if (state.resumeWatchdogTimer) {
    clearTimeout(state.resumeWatchdogTimer);
    state.resumeWatchdogTimer = null;
  }
  if (state.resumeWatchdogInnerTimer) {
    clearTimeout(state.resumeWatchdogInnerTimer);
    state.resumeWatchdogInnerTimer = null;
  }
}

/**
 * play() 要求後に「実際に再生が進んだか」を監視し、進んでいなければ
 * ユーザが手動で行うと成功する「pause → play のやり直し」を自動で再現する。
 *
 * 背景 (iPhone 実機で確認された不具合):
 *   PWA の初回起動直後や長期間未使用後のコールドスタート、あるいは他アプリ
 *   (Twitter 動画等) による AVAudioSession 割り込み後の最初のリモート再開
 *   (ロック画面/コントロールセンター/イヤホン)は、素の audioEl.play() だと
 *   「ロック画面の進捗バーは進む(=iOS の外挿表示)のに実際の currentTime は
 *   凍結し無音」になる (WebKit / AVAudioSession 再活性化の既知挙動)。
 *   失敗した 1 回目の試行自体がセッション再活性化を促すため 2 回目の操作は
 *   成功する。本ウォッチドッグはその「2 回目の操作」を自動化するもの。
 *
 * デグレ防止の設計:
 *   - 正常に再生が進んだ場合は読み取りチェックのみで何もしない (no-op)。
 *   - ユーザの明示 pause / 曲遷移中 / 自然終了 / 曲変更 / 位置の大幅な巻き
 *     戻り(単曲リピートのループバック等)を検知したら即座に身を引き、
 *     既存のロック画面・自動遷移ロジックには一切干渉しない。
 *   - MediaSession の metadata / playbackState / positionState には触れない
 *     (再試行中の pause()/play() が発火させる既存の onPause/onPlay に委ねる)。
 *
 * @param {number} retryCount これまでに実施した自動再試行の回数
 */
function armResumeWatchdog(retryCount = 0) {
  clearResumeWatchdog();
  const initialEl = getAudioElement();
  const baseSession = activePlaybackSession;
  const baseTime = initialEl?.currentTime || 0;
  const baseTrackId = appState.get().currentTrack?.id || null;
  const isFreshProxyStart = retryCount === 0 && baseTime < 0.2 && baseSession?.sourceType === "drive_proxy_stream";
  const delayMs = isFreshProxyStart ? 2500 : RESUME_WATCHDOG_DELAY_MS;
  state.resumeWatchdogTimer = setTimeout(() => {
    state.resumeWatchdogTimer = null;
    // --- 身を引くべき状況(他のロジックの管轄・状況が変わった) ---
    if (state.userPausedExplicitly) return;  // その後ユーザが明示 pause した
    if (state.transitioning) return;          // 曲切替中 (loadAndPlay 等の管轄)
    if (baseSession && (baseSession.isStale || baseSession !== activePlaybackSession)) return;
    const curEl = getAudioElement();
    if (!curEl || curEl.ended) return;        // 自然終了 (ended → 次曲ロジックの管轄)
    const curId = appState.get().currentTrack?.id || null;
    if (!curId || curId !== baseTrackId) return; // 監視開始時から曲が変わった
    const now = curEl.currentTime || 0;
    if (now + 1 < baseTime) return;           // 大幅な巻き戻り = ループ/シーク等が介入
    // --- 進行確認: 再生中かつ currentTime が進んでいれば正常 ---
    const progressed = now > baseTime + 0.1;
    if (!curEl.paused && progressed) return;
    // バッファリング中 / 初回フレームデコード待機中の正常な要素を誤って pause() しない
    if (!curEl.paused && (curEl.readyState < 3 || state.isWaitingOrStalled)) return;
    if (retryCount >= RESUME_WATCHDOG_MAX_RETRY) {
      console.warn("[audio-engine] 再開リトライ上限に到達。自動回復を断念しました(もう一度操作してください)");
      return;
    }
    console.warn(`[audio-engine] 再開後に進行なし(paused=${curEl.paused})。pause→play を自動再試行 ${retryCount + 1}/${RESUME_WATCHDOG_MAX_RETRY}`);
    recordSessionDiagEvent("resume_watchdog_retry", `${retryCount + 1}/${RESUME_WATCHDOG_MAX_RETRY}`);
    // audio session の再アクティブ化を改めて要求してから、
    // ユーザの「2 回目の操作」(pause → play) を再現する。
    setupAudioSession();
    // セッションアクティベータも resume を試みる(タイマ文脈のため await しない。
    // 拒否されても resumeSessionActivator 内部で warn 処理され再試行は続行する)
    resumeSessionActivator();
    state.internalResumeRetryPause = true;
    if (!curEl.paused) {
      try { curEl.pause(); } catch {}
    }
    // pause 直後の play を iOS が無視することがあるため、わずかに間を置く
    state.resumeWatchdogInnerTimer = setTimeout(() => {
      state.resumeWatchdogInnerTimer = null;
      state.internalResumeRetryPause = false;
      if (state.userPausedExplicitly || state.transitioning) return;
      if (baseSession && (baseSession.isStale || baseSession !== activePlaybackSession)) return;
      state.userPausedExplicitly = false;
      try {
        const elNow = getAudioElement();
        const p = elNow.play();
        if (p && typeof p.catch === "function") {
          p.catch((e) => console.warn("[audio-engine] 再開リトライの play 失敗", e));
        }
      } catch (e) {
        console.warn("[audio-engine] 再開リトライの play 例外", e);
      }
      armResumeWatchdog(retryCount + 1);
    }, 60);
    if (typeof state.resumeWatchdogInnerTimer?.unref === "function") {
      state.resumeWatchdogInnerTimer.unref();
    }
  }, delayMs);
  if (typeof state.resumeWatchdogTimer?.unref === "function") {
    state.resumeWatchdogTimer.unref();
  }
}

/* ============ セッションアクティベータ (iOS「進捗は進むが無音」の根治) ============ */

// 何も接続していない素の AudioContext。
// resume() すると iOS の AVAudioSession が再アクティブ化される性質だけを利用する。
let sessionActivatorCtx = null;

/**
 * iOS の audio session を再アクティブ化する。
 *
 * 背景 (iPhone 実機で確認された不具合):
 *   コールドスタート(初回起動/長期未使用後)の最初のリモート再開(ロック画面/
 *   イヤホン)は、素の audioEl.play() だと「ロック画面の進捗バーは進む(=iOS の
 *   外挿表示)のに実際の currentTime は凍結し無音」になる。pause 時に iOS が
 *   audio session を抑制し、バックグラウンドの JS play() ではセッションが
 *   再活性化されないため。audioSession.type="playback" の再宣言、load() での
 *   パイプライン再確立、pause→play の自動再試行のいずれでも復活しないことを
 *   実機で確認済み (フォアグラウンドの play() なら復活する)。
 *
 * 根拠 (ベースアプリ mp3player の実証):
 *   本アプリの元になった mp3player では本不具合が発生しない。決定的な差分は、
 *   再生再開のたびに decode 用 AudioContext を `await ctx.resume()` している
 *   点で、これが AVAudioSession を再活性化していた。AudioContext は audio
 *   要素に一切接続しなくても、resume() がセッションを起こす効果を持つ。
 *
 * デグレ防止の設計:
 *   - この AudioContext には何も接続しない (createMediaElementSource を呼ばない)。
 *     音声経路は従来どおり「audio 要素 → 端末出力」のままで、要素の出力・
 *     ロック画面挙動には干渉しない (ベースアプリで長期実績のある構成)。
 *   - 生成はユーザー操作起点 (setQueueAndPlay / togglePlay / リモート play)。
 *   - resume() は suspended / interrupted のときだけ呼ぶ。失敗しても再生処理は
 *     続行する (warn のみ)。
 */
async function resumeSessionActivator() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    if (!sessionActivatorCtx) {
      sessionActivatorCtx = new AC();
    }
    // iOS Safari は通話・Siri・セッション抑制などで "interrupted"(独自状態) になる
    const st = sessionActivatorCtx.state;
    if (st === "suspended" || st === "interrupted") {
      await sessionActivatorCtx.resume();
    }
  } catch (e) {
    console.warn("[audio-engine] session activator resume 失敗", e);
  }
}

export function ensureMediaSessionActions() {
  if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;

  // 正式な Media Session API アクションを個別に登録 (非対応アクションの例外で他を阻害しない)
  // 1. play
  try {
    navigator.mediaSession.setActionHandler("play", () => executePlay());
  } catch (e) {
    console.warn("[audio-engine] setActionHandler(play) 失敗", e);
  }

  // 2. pause
  try {
    navigator.mediaSession.setActionHandler("pause", () => executePause());
  } catch (e) {
    console.warn("[audio-engine] setActionHandler(pause) 失敗", e);
  }

  // 3. stop (pause と区別し、playbackState="none" へ遷移)
  try {
    navigator.mediaSession.setActionHandler("stop", () => {
      executePause();
      if (navigator.mediaSession) {
        try { navigator.mediaSession.playbackState = "none"; } catch {}
      }
    });
  } catch (e) {
    console.warn("[audio-engine] setActionHandler(stop) 失敗", e);
  }

  // 4. previoustrack
  try {
    navigator.mediaSession.setActionHandler("previoustrack", () => playPrev());
  } catch (e) {
    console.warn("[audio-engine] setActionHandler(previoustrack) 失敗", e);
  }

  // 5. nexttrack
  try {
    navigator.mediaSession.setActionHandler("nexttrack", () => playNext());
  } catch (e) {
    console.warn("[audio-engine] setActionHandler(nexttrack) 失敗", e);
  }

  // 6. seekto
  try {
    navigator.mediaSession.setActionHandler("seekto", (d) => {
      if (d && d.seekTime != null) seekTo(d.seekTime);
    });
  } catch (e) {
    console.warn("[audio-engine] setActionHandler(seekto) 失敗", e);
  }

  // 7. seekforward (iOS WebKit でポッドキャスト10秒スキップボタン化を抑止し曲送りボタンを維持するため明示的に null 登録)
  try {
    navigator.mediaSession.setActionHandler("seekforward", null);
  } catch (e) {
    console.warn("[audio-engine] setActionHandler(seekforward) 失敗", e);
  }

  // 8. seekbackward (iOS WebKit でポッドキャスト10秒スキップボタン化を抑止し曲戻しボタンを維持するため明示的に null 登録)
  try {
    navigator.mediaSession.setActionHandler("seekbackward", null);
  } catch (e) {
    console.warn("[audio-engine] setActionHandler(seekbackward) 失敗", e);
  }
}

function setupMediaSession() {
  ensureMediaSessionActions();
}

/**
 * 終了系イベントのクリーンアップ
 *
 * === iOS ロック画面挙動を絶対に壊さない設計に転換 ===
 *
 * 以前は pagehide(persisted=false) で MediaSession.metadata=null 等を行い、
 * 「PWA終了後にロック画面に曲情報が残る」事象を防いでいた。
 * しかし iOS Safari は以下の条件下で **lock screen で一時停止しただけでも**
 * pagehide(persisted=false) を発火することがあり、その都度メタデータが
 * 巻き込まれて消える（曲名・アートワーク消失、"一時停止"のみ表示）バグが
 * 再現することが分かった。
 *
 *   - キューリピート (repeat="all") で audio.src の切替が発生したあと
 *   - 単曲リピートも条件次第で発生
 *
 * persisted フラグも iOS では非決定的で「true のときも false のときも」あり
 * 信頼できる切り分けに使えない。
 *
 * よって統合前 mp3player と同じく、pagehide 系の明示クリーンアップは
 * 廃止する。iOS は PWA が真に終了したときには JS context 破棄に伴い
 * MediaSession を自動的に片付ける。
 */
const SESSION_STORAGE_KEY = "music_player_session";

/**
 * 現在の再生セッション（現在曲、キュー、再生位置、プレイリスト情報）を localStorage に保存する
 */
export function saveSessionState() {
  try {
    const curTrack = appState.get().currentTrack;
    if (!curTrack || !state.queue.length) return;
    const session = {
      trackId: curTrack.id,
      queueIds: state.queue.map((t) => t.id),
      origQueueIds: state.origQueue ? state.origQueue.map((t) => t.id) : null,
      shuffleMode: appState.get().shuffleMode,
      repeatMode: appState.get().repeatMode,
      queueIndex: state.queueIndex,
      currentTime: Math.floor(audioEl?.currentTime || appState.get().currentTime || 0),
      currentPlaylistId: appState.get().currentPlaylistId || null,
      currentPlaylistName: appState.get().currentPlaylistName || null,
      updatedAt: Date.now(),
    };
    localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
  } catch {}
}

/**
 * 再生セッション保存を削除する（stopPlayback 時）
 */
export function clearSessionState() {
  try {
    localStorage.removeItem(SESSION_STORAGE_KEY);
  } catch {}
}

/**
 * アプリ起動時に前回の再生セッション（キューと曲）を復元する
 * - 画面をタスクキル・再読み込みした際にも直前の曲とキューを即座に再表示
 */
export async function restoreSessionState() {
  try {
    const raw = localStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return false;
    const session = JSON.parse(raw);
    if (!session || !session.trackId || !Array.isArray(session.queueIds) || session.queueIds.length === 0) {
      return false;
    }
    // 既に再生中の曲がある場合は上書きしない
    if (appState.get().currentTrack) return false;

    const allTracks = await getAllTracks();
    const trackMap = new Map(allTracks.map((t) => [t.id, t]));
    const queueTracks = session.queueIds.map((id) => trackMap.get(id)).filter(Boolean);
    if (queueTracks.length === 0) return false;

    const curTrack = trackMap.get(session.trackId) || queueTracks[0];
    const idx = Math.max(0, queueTracks.findIndex((t) => t.id === curTrack.id));

    state.queue = queueTracks;
    state.queueIndex = idx;
    if (Array.isArray(session.origQueueIds)) {
      state.origQueue = session.origQueueIds.map((id) => trackMap.get(id)).filter(Boolean);
    } else {
      state.origQueue = null;
    }
    state.userPausedExplicitly = true; // 復元時は一時停止状態で待機

    appState.set({
      currentTrack: curTrack,
      queue: queueTracks.map((t) => t.id),
      queueIndex: idx,
      duration: curTrack.duration || 0,
      currentTime: session.currentTime || 0,
      isPlaying: false,
      shuffleMode: !!session.shuffleMode,
      repeatMode: session.repeatMode || "none",
      currentPlaylistId: session.currentPlaylistId || null,
      currentPlaylistName: session.currentPlaylistName || null,
    });

    updateMediaSessionMetadata(curTrack);
    updateMediaPositionState({ position: session.currentTime || 0, duration: curTrack.duration });
    return true;
  } catch (e) {
    console.warn("[audio-engine] restoreSessionState 失敗", e);
    return false;
  }
}

/**
 * 終了系イベントのクリーンアップ & 状態退避
 *
 * ★ モバイル (iOS/Android) ではタスク切り替えや画面ロック、アプリスイッチャー移行時に
 *   beforeunload が発火することがある。ここで audio.pause() や src 削除、MediaSession 解放を
 *   行うとバックグラウンド再生が強制終了してしまうため、破壊的クリーンアップは一切行わない。
 *   タブや PWA が真に終了した場合はブラウザが JS context と共に自動的に解放する。
 *   ここでは終了直前の最新再生状態の退避 (saveSessionState) のみに留める。
 */
function setupTerminationCleanup() {
  window.addEventListener("beforeunload", () => {
    saveSessionState();
    persistLiveDiagEvent("beforeunload");
  });
}

/**
 * visibilitychange ハンドラ（テスト・実機共通）
 * - hidden 時に visibility_hidden を記録
 * - visible 時に visibility_visible を記録
 * - アプリ外で play を押したのにバックグラウンド制約で失敗した場合 (pendingExternalResume) のみ、
 *   sessionId を検証した上で 1回だけ再開を試行する
 * - 通常 pause 時や pendingExternalResume がない場合は勝手に play() を呼ばない
 */
export async function handleVisibilityChange() {
  if (typeof document === "undefined") return;
  const isHidden = document.visibilityState === "hidden" || Boolean(document.hidden);

  if (isHidden) {
    recordSessionDiagEvent("visibility_hidden");
    return;
  }

  if (document.visibilityState !== "visible") return;
  recordSessionDiagEvent("visibility_visible");

  const session = activePlaybackSession;

  // 1. アプリ外で play を押したのに失敗していた場合のみ、sessionId を確認して 1回だけ再開を試行
  if (state.pendingExternalResume) {
    const expectedSessionId = state.pendingExternalResumeSessionId;
    if (
      session &&
      !session.isStale &&
      session.pendingExternalResume &&
      session.sessionId === expectedSessionId &&
      !session.externalResumeAttemptedOnVisible
    ) {
      session.externalResumeAttemptedOnVisible = true;
      clearPendingExternalResume();

      if (state.externalPlayInFlight) {
        return;
      }

      recordSessionDiagEvent("visibility_resume_started", `sessionId=${session.sessionId.slice(-4)}`);
      const resumed = await executePlay({ fromVisibilityResume: true });
      recordSessionDiagEvent("visibility_resume_completed", resumed ? "ok" : "failed");
      return;
    } else {
      // 別曲へ移動済み等で古い sessionId の pending resume は破棄して無視
      clearPendingExternalResume();
    }
  }

  // 2. ユーザーが pause しただけなら visible 復帰で自動再生しない
  if (state.userPausedExplicitly) {
    let attempts = 0;
    const check = () => {
      attempts++;
      if (state.userPausedExplicitly && !state.pendingExternalResume) {
        if (mainAudioEl && !mainAudioEl.paused) {
          try { mainAudioEl.pause(); } catch {}
        }
        if (streamAudioEl && !streamAudioEl.paused) {
          try { streamAudioEl.pause(); } catch {}
        }
        if (attempts < 5) setTimeout(check, 150);
      }
    };
    setTimeout(check, 50);
    return;
  }

  // 3. 再生中（!userPausedExplicitly）で復帰した場合は、端末プレイヤー操作を維持するため
  //    AudioSession と MediaSession アクションを再登録する
  if (!state.userPausedExplicitly && appState.get().currentTrack) {
    setupAudioSession();
    ensureMediaSessionActions();
  }
  //    すでに再生中 (!paused) かつ mainAudioEl 再生中なら、suspended / interrupted Context のみ復帰補助
  //    （※ paused の要素に対して勝手に play() は絶対に呼ばない）
  if (!state.userPausedExplicitly && activeAudioEl === mainAudioEl && mainAudioEl && !mainAudioEl.paused) {
    resumeEqContext().catch(() => {});
  }
}

/**
 * 復帰時に iOS が勝手に audio を再開してしまうのを防ぐガード & 保留された外部再開の1回実行
 */
function setupVisibilityGuard() {
  document.addEventListener("visibilitychange", () => {
    handleVisibilityChange().catch(() => {});
  });

  // pagehide / pageshow も保険
  window.addEventListener("pageshow", () => {
    if (state.userPausedExplicitly && !state.pendingExternalResume) {
      if (mainAudioEl && !mainAudioEl.paused) {
        try { mainAudioEl.pause(); } catch {}
      }
      if (streamAudioEl && !streamAudioEl.paused) {
        try { streamAudioEl.pause(); } catch {}
      }
    }
  });
}

/**
 * mediaSession.setPositionState を呼ぶ。
 *
 * @param {object} [opts]
 *   - playbackRate: 再生速度（有限かつ0より大きい正の値、0以下や非有限は 1 へフォールバック）
 *   - position: 現在位置（有限かつ 0 <= position <= duration）
 *   - duration: 曲長（有限かつ > 0）
 *
 * W3C Media Session API 条件の完全遵守:
 *   - duration が有限かつ > 0
 *   - position が有限かつ >= 0 かつ <= duration
 *   - playbackRate が有限かつ > 0
 * 条件を満たさない場合は setPositionState を呼ばず、安全にスキップする。
 *
 * ★ 重要: duration は audio.duration ではなく **track.duration（パース済み）**
 *   を渡すこと。iOS Safari は src 変更直後の loadedmetadata 発火後でも
 *   audio.duration が前トラックの値を引きずる微小遅延があり、setPositionState
 *   に前曲の duration を渡してしまうと、新曲再生中のロック画面進捗バーが
 *   MAX や中途半端な位置から開始されるバグの直接原因になる。
 */
export function updateMediaPositionState(opts = {}) {
  if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;
  if (typeof navigator.mediaSession.setPositionState !== "function") return;

  const curEl = getAudioElement();

  // duration: 明示指定 > curEl.duration > appState.duration の優先順位
  let dur = opts.duration;
  if (typeof dur !== "number" || !isFinite(dur) || dur <= 0) dur = curEl?.duration;
  if (typeof dur !== "number" || !isFinite(dur) || dur <= 0) dur = appState.get().duration;
  if (typeof dur !== "number" || !isFinite(dur) || dur <= 0) return;

  // position: 明示指定 > curEl.currentTime
  let position = (opts.position !== undefined) ? opts.position : curEl?.currentTime;
  if (typeof position !== "number" || !isFinite(position) || position < 0 || position > dur) {
    return;
  }

  // playbackRate: 明示指定 > curEl.playbackRate > 1 (有限かつ0より大きい正の値)
  let rate = (opts.playbackRate !== undefined) ? opts.playbackRate : curEl?.playbackRate;
  if (typeof rate !== "number" || !isFinite(rate) || rate <= 0) {
    rate = 1.0;
  }

  try {
    navigator.mediaSession.setPositionState({ duration: dur, playbackRate: rate, position });
  } catch (e) {
    // 範囲外やブラウザ例外は安全に無視
  }
}

/**
 * 曲自身にアートワークが無い場合、現在の再生キュー内の同一アルバム曲から
 * アートワーク URL をフォールバック解決する。
 */
export function resolveTrackArtworkFromQueue(track) {
  if (!track) return null;
  const direct = getArtworkUrl(track) || track.artworkUrl || null;
  if (direct) return direct;
  if (track.album && Array.isArray(state.queue)) {
    const albLower = track.album.trim().toLowerCase();
    for (const q of state.queue) {
      if (q && q.album && q.album.trim().toLowerCase() === albLower) {
        const fallbackUrl = getArtworkUrl(q) || q.artworkUrl || null;
        if (fallbackUrl) return fallbackUrl;
      }
    }
  }
  return null;
}

function updateMediaSessionMetadata(track) {
  if (!track || !("mediaSession" in navigator)) return;

  // ★ アートワーク URL は ID 単位でキャッシュした安定 URL を使う。
  //   曲自身にまだアートワークが無い場合でも、キュー内の同一アルバム曲にあれば即座に借用する。
  const artwork = [];
  const artUrl = resolveTrackArtworkFromQueue(track);
  if (artUrl) {
    const absArtUrl = toAbsoluteUrl(artUrl);
    const mime = (track.artworkBlob && track.artworkBlob.type)
      || (absArtUrl.startsWith("data:image/png") ? "image/png" : "image/jpeg");
    artwork.push({ src: absArtUrl, sizes: "512x512", type: mime });

    // iOS Safari の MediaRemote (mediaserverd) は blob: URL を直接参照できない場合があるため、
    // artworkBlob を持っている曲で artworkDataUrl がまだ無ければ非同期で Base64 Data URL を生成して再反映
    if (absArtUrl.startsWith("blob:") && track.artworkBlob && !track.artworkDataUrl) {
      import("../metadata/util.js").then(({ blobToDataUrl }) => {
        return blobToDataUrl(track.artworkBlob, 500);
      }).then((dataUrl) => {
        if (dataUrl && appState.get().currentTrack?.id === track.id) {
          track.artworkDataUrl = dataUrl;
          updateMediaSessionMetadata(track);
        }
      }).catch(() => {});
    }
  }
  // フォールバック：アプリアイコン（artwork 無しの曲でもロック画面が空にならないよう絶対URLで指定）
  if (artwork.length === 0) {
    artwork.push({ src: toAbsoluteUrl("icons/icon-512.png"), sizes: "512x512", type: "image/png" });
    artwork.push({ src: toAbsoluteUrl("icons/icon-192.png"), sizes: "192x192", type: "image/png" });
  }

  const isPlaceholderArtist = !track.artist
    || track.artist === "(不明)"
    || track.artist === "(不明アーティスト)"
    || track.artist === "(Google Drive)";
  const displayArtist = (!isPlaceholderArtist ? track.artist : (track.albumArtist || track.artist || "不明"));

  const isPlaceholderAlbum = !track.album
    || track.album === "Google Drive"
    || track.album === "(不明アルバム)"
    || track.album === "(不明)";
  const displayAlbum = (!isPlaceholderAlbum ? track.album : "");

  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.title || "不明",
      artist: displayArtist,
      album: displayAlbum,
      artwork,
    });
  } catch (e) {
    console.warn("MediaMetadata 失敗", e);
  }

  // ★ 同一トラックを既に再生中のメタデータ更新では現在位置を保持し、新曲切替時のみ 0 とする
  const curAudio = getAudioElement();
  const isSamePlaying = Boolean(
    activePlaybackSession &&
    activePlaybackSession.track?.id === track.id &&
    curAudio &&
    curAudio.currentTime > 0 &&
    !state.transitioning
  );
  updateMediaPositionState({ position: isSamePlaying ? curAudio.currentTime : 0, duration: track.duration });

  // 曲メタデータ更新時にも確実にスキップボタンを維持
  ensureMediaSessionActions();
}
