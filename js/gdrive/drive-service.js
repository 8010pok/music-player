/**
 * Google Drive 連携サービス
 *
 * - Google Drive API v3 を使用した音源ファイルの検索・ダウンロード
 * - GIS (Google Identity Services) トークンフローおよび直接アクセストークン入力のサポート
 * - 音源のローカル IndexedDB への事前キャッシュ、または再生時オンデマンド取得
 * - ローカル音源と同一のデータ構造（id: "gd-${fileId}", source: "gdrive"）でライブラリに統合
 */

import { getPublic, setPublic, getSecret, setSecret } from "../store/settings.js";
import { putTrack, getTrack, getAllTracks, getAllTracksCached, getBlob, hasCachedBlob, updateTrack, deleteCachedBlob, isSyncRunning } from "../store/library-db.js";
import { extractMetadata, readDurationViaAudio } from "../metadata/index.js";
import { formatFromName, mimeFromName } from "../metadata/util.js";
import { openModal, toast, escapeHtml, escapeAttr } from "../ui/components.js";
import { processAudioNormalization } from "../audio/normalize-service.js";
import { isPlaceholderArtist, parseArtistAndTitle } from "../lastfm/scrobble-cleaner.js";
import { removeTombstone, isTombstoned, getTombstoneDeletedAt } from "../store/tombstone.js";
import { getAlbumKey, getAlbumArtist } from "../metadata/album-util.js";

const MAX_DIAGNOSES = 50;
const _importAlbumDiagnoses = [];

// 取り込み中にアプリが落ちた（iOS のメモリ kill 等）場合に、どの段階で落ちたかを
// 次回起動時に確認するための記録。各段階の開始前に同期的に localStorage へ書く。
// 正常完了したら消すので、記録が残っている = 前回途中で落ちた、という意味になる。
const IMPORT_DIAG_KEY = "music-player.import-diag";

export function writeImportDiag(stage, extra = {}) {
  try {
    localStorage.setItem(IMPORT_DIAG_KEY, JSON.stringify({
      at: new Date().toISOString(),
      stage,
      ...extra,
    }));
  } catch {}
}

export function readImportDiag() {
  try {
    const raw = localStorage.getItem(IMPORT_DIAG_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function clearImportDiag() {
  try { localStorage.removeItem(IMPORT_DIAG_KEY); } catch {}
}

/**
 * 直近のアルバム分類診断情報（最大50件）を取得
 * @returns {Array<object>}
 */
export function getRecentImportAlbumDiagnoses() {
  return [..._importAlbumDiagnoses];
}

/**
 * アルバム分類診断情報をクリア（テスト・検証用）
 */
export function clearImportAlbumDiagnoses() {
  _importAlbumDiagnoses.length = 0;
}

let _cachedToken = null;
let _gisTokenClient = null;

/**
 * トラック ID が Google Drive 音源か判定
 * @param {string} id
 * @returns {boolean}
 */
export function isDriveTrackId(id) {
  return typeof id === "string" && id.startsWith("gd-");
}

/**
 * トラックまたはトラックIDが Google Drive 音源か判定（source, driveFileId, gd- プレフィックスを全考慮）
 * @param {object|string} track
 * @returns {boolean}
 */
export function isDriveTrack(track) {
  if (!track) return false;
  if (typeof track === "object") {
    if (track.source === "gdrive") return true;
    if (Boolean(track.driveFileId)) return true;
    if (typeof track.id === "string" && track.id.startsWith("gd-")) return true;
    return false;
  }
  return typeof track === "string" && track.startsWith("gd-");
}

/**
 * トラックまたはトラックIDから Google Drive fileId を抽出
 * 優先順位:
 * 1. track.driveFileId
 * 2. Drive専用の保存済みfile ID (gdriveFileId, fileId)
 * 3. track.id が gd- で始まる場合のみ gd- を除去
 * 4. ファイル名やTrack IDを推測しない (推測不能時は null)
 * @param {object|string} track
 * @returns {string|null}
 */
export function resolveDriveFileId(track) {
  if (!track) return null;
  let raw = null;
  if (typeof track === "object") {
    if (typeof track.driveFileId === "string" && track.driveFileId.trim()) {
      raw = track.driveFileId.trim();
    } else if (typeof track.gdriveFileId === "string" && track.gdriveFileId.trim()) {
      raw = track.gdriveFileId.trim();
    } else if (typeof track.fileId === "string" && track.fileId.trim() && !track.fileId.includes("/")) {
      raw = track.fileId.trim();
    } else if (typeof track.id === "string" && track.id.startsWith("gd-")) {
      raw = track.id.slice(3).trim();
    }
  } else if (typeof track === "string") {
    const s = track.trim();
    if (s.startsWith("gd-")) {
      raw = s.slice(3).trim();
    }
  }
  if (!raw) return null;
  raw = raw.replace(/^["']|["']$/g, "").trim();
  while (raw.startsWith("gd-")) {
    raw = raw.slice(3).trim();
  }
  if (raw === "undefined" || raw === "null" || raw === "") {
    return null;
  }
  return raw;
}

export function getDriveFileId(track) {
  return resolveDriveFileId(track);
}

/**
 * トラック ID から Google Drive fileId を抽出
 * @param {string} id
 * @returns {string}
 */
export function driveFileIdFromTrackId(id) {
  return isDriveTrackId(id) ? id.slice(3) : id;
}

/**
 * Google Drive fileId からトラック ID を生成
 * @param {string} fileId
 * @returns {string}
 */
export function trackIdFromDriveFileId(fileId) {
  return `gd-${fileId}`;
}

/**
 * 保存されたアクセストークンを取得
 * @returns {Promise<string|null>}
 */
let _refreshingPromise = null;

function getLocalStorageToken() {
  // ★ セキュリティ: 平文トークンの localStorage 読込を廃止（既存の残骸があれば削除）
  if (typeof localStorage !== "undefined") {
    try { localStorage.removeItem("gdrive_access_token"); } catch {}
  }
  return null;
}

function setLocalStorageToken(_token, expiry) {
  // ★ セキュリティ: アクセストークンは暗号化ストレージ (music-player.secret) のみに保存し、
  //    localStorage への平文書き出しは行わない。旧バージョンの残骸キーは常に除去する。
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.removeItem("gdrive_access_token");
    if (expiry) {
      localStorage.setItem("gdrive_token_expiry", String(expiry));
    } else {
      localStorage.removeItem("gdrive_token_expiry");
    }
  } catch {}
}

const OAUTH_STATE_KEY = "music-player:gdrive-oauth-state";
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;

export function createDriveOAuthState() {
  let nonce = "";
  try {
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    nonce = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    nonce = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}_${Math.random().toString(36).slice(2)}`;
  }
  try {
    if (typeof sessionStorage !== "undefined") {
      sessionStorage.setItem(OAUTH_STATE_KEY, JSON.stringify({ nonce, at: Date.now() }));
    }
  } catch {}
  return nonce;
}

export function verifyAndConsumeDriveOAuthState(returnedState) {
  if (!returnedState || typeof returnedState !== "string") return false;
  if (typeof sessionStorage === "undefined") return false;
  try {
    const raw = sessionStorage.getItem(OAUTH_STATE_KEY);
    sessionStorage.removeItem(OAUTH_STATE_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed.nonce !== "string" || typeof parsed.at !== "number") return false;
    if (Date.now() - parsed.at > OAUTH_STATE_TTL_MS) return false;
    return parsed.nonce === returnedState;
  } catch {
    return false;
  }
}

function escapeDriveQueryLiteral(str) {
  return String(str || "").replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function assertValidDriveFolderId(id) {
  const s = String(id || "").trim();
  if (s === "root" || /^[a-zA-Z0-9_-]{5,120}$/.test(s)) return s;
  throw new Error("不正な Google Drive フォルダ ID です");
}

// サーバー側永続 OAuth (/api/drive-oauth) の状態キャッシュ
let _serverOAuthStatus = null; // { configured: boolean, hasRefreshToken: boolean, checkedAt: number }
let _autoRefreshTimer = null;
let _lastServerRefreshAttemptAt = 0;

/**
 * サーバー側永続 OAuth (/api/drive-oauth) が有効か確認
 * @param {{ force?: boolean }} [opts]
 * @returns {Promise<{ configured: boolean, hasRefreshToken: boolean }>}
 */
export async function getDriveOAuthServerStatus({ force = false } = {}) {
  const now = Date.now();
  if (!force && _serverOAuthStatus && now - _serverOAuthStatus.checkedAt < 60000) {
    return _serverOAuthStatus;
  }
  if (typeof window === "undefined" || typeof fetch !== "function") {
    return { configured: false, hasRefreshToken: false };
  }
  try {
    const res = await fetch("/api/drive-oauth?action=status", {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
    });
    if (!res.ok) {
      _serverOAuthStatus = { configured: false, hasRefreshToken: false, missing: [], httpStatus: res.status, checkedAt: now };
      return _serverOAuthStatus;
    }
    const data = await res.json().catch(() => ({}));
    _serverOAuthStatus = {
      configured: Boolean(data.configured),
      hasRefreshToken: Boolean(data.hasRefreshToken),
      missing: Array.isArray(data.missing) ? data.missing : [],
      httpStatus: res.status,
      checkedAt: now,
    };
    return _serverOAuthStatus;
  } catch {
    _serverOAuthStatus = { configured: false, hasRefreshToken: false, missing: [], httpStatus: 0, checkedAt: now };
    return _serverOAuthStatus;
  }
}

/**
 * 永続 OAuth 認証フローを開始（Google 同意画面へリダイレクト）
 * @param {string} [returnHash]
 */
export function startDrivePersistentOAuth(returnHash) {
  if (typeof window === "undefined") return;
  const hash = returnHash || window.location.hash || "#/library";
  window.location.href = `/api/drive-oauth?action=start&returnHash=${encodeURIComponent(hash)}`;
}

/**
 * Vercel /api/drive-oauth の HttpOnly Refresh Token Cookie でアクセストークンを裏で自動更新する
 * @returns {Promise<string|null>}
 */
export async function refreshDriveTokenViaServer() {
  if (typeof window === "undefined" || typeof fetch !== "function") return null;
  const now = Date.now();
  // 短時間の連続失敗ループを防止（最低 15 秒間隔）
  if (now - _lastServerRefreshAttemptAt < 15000 && _serverOAuthStatus && !_serverOAuthStatus.hasRefreshToken) {
    return null;
  }
  _lastServerRefreshAttemptAt = now;
  try {
    const res = await fetch("/api/drive-oauth", {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "refresh" }),
    });
    if (!res.ok) {
      if (res.status === 503 || res.status === 404) {
        _serverOAuthStatus = { configured: false, hasRefreshToken: false, checkedAt: Date.now() };
      } else if (res.status === 401) {
        _serverOAuthStatus = { configured: true, hasRefreshToken: false, checkedAt: Date.now() };
      }
      return null;
    }
    const data = await res.json().catch(() => ({}));
    if (data && data.ok && data.access_token) {
      _serverOAuthStatus = { configured: true, hasRefreshToken: true, checkedAt: Date.now() };
      await setDriveToken(data.access_token, {
        expiresIn: Number(data.expires_in) || 3600,
        email: data.email || undefined,
        displayName: data.displayName || undefined,
      });
      return data.access_token;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * サーバー側永続 Refresh Cookie を削除
 */
export async function clearDrivePersistentOAuthSession() {
  _serverOAuthStatus = _serverOAuthStatus
    ? { ..._serverOAuthStatus, hasRefreshToken: false, checkedAt: Date.now() }
    : null;
  if (typeof window === "undefined" || typeof fetch !== "function") return;
  try {
    await fetch("/api/drive-oauth", {
      method: "DELETE",
      credentials: "same-origin",
    });
  } catch {}
}

/**
 * アプリ起動中にバックグラウンドで自動更新するモニター（5分ごとに期限チェック）
 * ※ 再生エンジン・スクロブルには一切影響しない
 */
export function startDriveAutoRefreshMonitor() {
  if (typeof window === "undefined" || _autoRefreshTimer) return;
  const check = async () => {
    try {
      const pub = getPublic() || {};
      const exp = Number(pub.gdriveTokenExpiry) || 0;
      const remainingMs = exp - Date.now();
      // 期限切れ or 残り 10 分未満ならサーバー側 Refresh Token で裏更新
      if (!exp || remainingMs < 10 * 60 * 1000) {
        const status = await getDriveOAuthServerStatus();
        if (status.configured && status.hasRefreshToken) {
          await refreshDriveTokenViaServer();
        }
      }
    } catch {}
  };
  _autoRefreshTimer = setInterval(check, 5 * 60 * 1000);
  // 起動直後にも1回だけ非同期チェック
  setTimeout(check, 1200);
}

/**
 * 保存されたアクセストークンを取得（有効期限切れ時は自動サイレントリフレッシュ）
 * @param {{ forceRefresh?: boolean, allowSilentRefresh?: boolean }} [opts]
 * @returns {Promise<string|null>}
 */
export async function getDriveToken({ forceRefresh = false, allowSilentRefresh = true } = {}) {
  const pub = getPublic() || {};
  const now = Date.now();
  // 有効期限の3分前（180秒前）から早めにリフレッシュを試みることで再生中の401切れを防ぐ
  const EXPIRY_MARGIN_MS = 180000;

  if (!forceRefresh) {
    // 1. メモリキャッシュが有効
    if (_cachedToken) {
      if (!pub.gdriveTokenExpiry || now < pub.gdriveTokenExpiry - EXPIRY_MARGIN_MS) {
        return _cachedToken;
      }
    }

    // 2. localStorage からの即時参照
    const ls = getLocalStorageToken();
    if (ls && ls.token && (!ls.expiry || now < ls.expiry - EXPIRY_MARGIN_MS)) {
      _cachedToken = ls.token;
      return ls.token;
    }

    // 3. settings (IndexedDB) から参照
    const secret = await getSecret();
    const token = secret && secret.gdriveAccessToken ? secret.gdriveAccessToken : null;
    if (token && (!pub.gdriveTokenExpiry || now < pub.gdriveTokenExpiry - EXPIRY_MARGIN_MS)) {
      _cachedToken = token;
      setLocalStorageToken(token, pub.gdriveTokenExpiry || 0);
      return token;
    }
  } else {
    _cachedToken = null;
    setLocalStorageToken(null, 0);
  }

  if (!allowSilentRefresh) {
    recordTokenResolution(!allowSilentRefresh ? "refresh_not_allowed" : "no_identity", pub);
    return null;
  }

  // 3.5. 最優先: Vercel /api/drive-oauth (HttpOnly Refresh Token Cookie) によるポップアップ不要の自動更新
  //      ※ 既知の「未設定/トークン無し」状態でない限り試行する
  if (
    typeof window !== "undefined" &&
    (!_serverOAuthStatus || (_serverOAuthStatus.configured && _serverOAuthStatus.hasRefreshToken))
  ) {
    if (_refreshingPromise) return _refreshingPromise;
    _refreshingPromise = (async () => {
      try {
        const serverToken = await refreshDriveTokenViaServer();
        if (serverToken) {
          _cachedToken = serverToken;
          recordTokenResolution("server_refresh_success", pub);
          return serverToken;
        }
      } finally {
        _refreshingPromise = null;
      }
      return null;
    })();
    const gotServerToken = await _refreshingPromise;
    if (gotServerToken) return gotServerToken;
  }

  // ★ 明示的に接続されたアカウント識別子（メールまたは表示名）が存在しない場合は、
  //    prompt: "" のサイレント更新でブラウザのデフォルト別アカウントへ自動接続されるのを防ぐため実行しない。
  const hasConnectedAccountIdentity = Boolean(
    (pub.gdriveUserEmail && String(pub.gdriveUserEmail).trim()) ||
    (pub.gdriveUserDisplayName && String(pub.gdriveUserDisplayName).trim())
  );
  if (!hasConnectedAccountIdentity) {
    recordTokenResolution("no_identity", pub);
    return null;
  }

  // 4. フォールバック: GIS サイレントリフレッシュ
  if (_refreshingPromise) return _refreshingPromise;

  const clientId = pub.gdriveClientId;
  if (clientId && typeof window !== "undefined") {
    _refreshingPromise = (async () => {
      try {
        const refreshedToken = await silentRefreshGisToken(clientId);
        if (refreshedToken) {
          _cachedToken = refreshedToken;
          recordTokenResolution("silent_refresh_success", pub);
          return refreshedToken;
        }
      } catch (e) {
        console.warn("[drive-service] サイレントリフレッシュ失敗:", e);
        _lastSilentRefreshFailure = { at: Date.now(), error: e?.message || String(e) };
        recordTokenResolution("silent_refresh_failed", pub);
      } finally {
        _refreshingPromise = null;
      }
      // 期限切れトークンは返さず null を返す（401 ループを防止し、必要なら再連携モーダルへ誘導）
      recordTokenResolution("silent_refresh_null", pub);
      return null;
    })();
    return _refreshingPromise;
  }

  recordTokenResolution("no_client_id", pub);
  return null;
}

/**
 * アクセストークンを保存（IndexedDB + localStorage 永続化）
 * @param {string} token
 * @param {{ expiresIn?: number, email?: string, displayName?: string }} [opts]
 */
export async function setDriveToken(token, { expiresIn = 3600, email, displayName } = {}) {
  const pub = getPublic() || {};
  const prevToken = _cachedToken;
  _cachedToken = token || null;
  const now = Date.now();
  const expiry = token && expiresIn ? now + expiresIn * 1000 : 0;
  const acquiredAt = token ? now : 0;
  _tokenAcquiredAt = acquiredAt;
  setLocalStorageToken(token, expiry);
  await setSecret({ gdriveAccessToken: token || "" });
  const patch = {
    gdriveTokenExpiry: expiry,
    gdriveTokenAcquiredAt: acquiredAt,
  };
  // ★ email / displayName が明示的に指定された場合のみ更新する（サイレントリフレッシュ時に既存の値を空文字で消さない）
  if (typeof email === "string" && email.trim().length > 0) {
    patch.gdriveUserEmail = email.trim();
  }
  if (typeof displayName === "string" && displayName.trim().length > 0) {
    patch.gdriveUserDisplayName = displayName.trim();
  }
  const nextPub = setPublic(patch);
  if (token && nextPub.driveProxyStreamEnabled) {
    ensureDriveStreamSession(token, { force: token !== prevToken }).catch(() => {});
  }
}

/**
 * トークンのみをクリア（Client ID やユーザーメールアドレスは保持し、再連携時に前回アカウントを表示可能にする）
 */
export async function clearExpiredDriveToken() {
  clearDriveStreamSession().catch(() => {});
  _cachedToken = null;
  setLocalStorageToken(null, 0);
  await setSecret({ gdriveAccessToken: "" });
  setPublic({
    gdriveTokenExpiry: 0,
  });
}

/**
 * Google Drive 連携を明示的に切断（設定画面の「Drive連携を解除」ボタン用）
 * ※ 既存ライブラリのローカルデータや旧アカウント由来の登録曲データは削除しない
 */
export async function disconnectDrive() {
  clearDriveStreamSession().catch(() => {});
  clearDrivePersistentOAuthSession().catch(() => {});
  _cachedToken = null;
  setLocalStorageToken(null, 0);
  await setSecret({ gdriveAccessToken: "" });
  setPublic({
    gdriveTokenExpiry: 0,
    gdriveUserEmail: "",
    gdriveUserDisplayName: "",
  });
}

/**
 * 現在の Google Drive アカウント接続状態と識別情報を取得する
 * @returns {Promise<{ connected: boolean, status: "connected"|"expired"|"disconnected", email: string, displayName: string, accountLabel: string, tokenExpiry: number }>}
 */
export async function getDriveAccountInfo() {
  const pub = getPublic() || {};
  const token = await getDriveToken({ allowSilentRefresh: false });
  const email = (pub.gdriveUserEmail || "").trim();
  const displayName = (pub.gdriveUserDisplayName || "").trim();
  const accountLabel = email || displayName || "";
  const connected = !!token;
  let status = "disconnected";
  if (connected) {
    status = "connected";
  } else if (accountLabel || pub.gdriveTokenExpiry > 0) {
    status = "expired";
  }
  return {
    connected,
    status,
    email,
    displayName,
    accountLabel,
    tokenExpiry: Number(pub.gdriveTokenExpiry) || 0,
  };
}

// 画面復帰時（バックグラウンドから戻った時）にトークン有効期限が残り10分未満なら事前リフレッシュを試行
if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    try {
      const pub = getPublic();
      if (!pub || !pub.gdriveTokenExpiry) return;
      if (!pub.gdriveClientId && !_serverOAuthStatus?.hasRefreshToken) return;
      if (!pub.gdriveUserEmail && !pub.gdriveUserDisplayName) return;
      const remainingMs = pub.gdriveTokenExpiry - Date.now();
      if (remainingMs < 10 * 60 * 1000) {
        getDriveToken({ forceRefresh: remainingMs <= 60000 }).catch(() => {});
      }
    } catch (_) {}
  });
}

// GIS スクリプト事前プリロード（Client ID が設定されている場合、初回認証のポップアップ遅延をゼロ化）
if (typeof window !== "undefined") {
  try {
    const pub = getPublic();
    if (pub && pub.gdriveClientId) {
      ensureGisScript().catch(() => {});
    }
  } catch (_) {}
}

/**
 * Google Drive が接続中（有効なトークンがある）か判定
 * @param {{ allowSilentRefresh?: boolean }} [opts]
 * @returns {Promise<boolean>}
 */
export async function isDriveConnected({ allowSilentRefresh = false } = {}) {
  const token = await getDriveToken({ allowSilentRefresh });
  return !!token;
}

/**
 * Google Drive API のエラーレスポンスから詳細なエラーメッセージを抽出
 * @param {Response} res
 * @param {string} [defaultMsg]
 * @returns {Promise<string>}
 */
export async function parseGoogleApiError(res, defaultMsg = "Google API エラー") {
  try {
    const data = await res.json();
    const gError = data?.error;
    if (gError) {
      const msg = gError.message || "";
      const reason = gError.errors?.[0]?.reason || gError.details?.[0]?.reason || "";

      // 403: Google Drive API がプロジェクトで有効化されていない場合
      if (
        res.status === 403 &&
        (msg.includes("has not been used in project") ||
          msg.includes("disabled") ||
          reason === "SERVICE_DISABLED" ||
          reason === "accessNotConfigured")
      ) {
        return (
          `Google Drive API が有効化されていません (403 SERVICE_DISABLED)。\n` +
          `Google Cloud Console で「Google Drive API」を有効にする必要があります。\n` +
          `(${msg})`
        );
      }

      // 403: 権限不足またはテストユーザー制限
      if (res.status === 403) {
        return (
          `Google Drive API アクセス拒否 (403 Forbidden):\n` +
          `${msg || "権限がありません。"}\n` +
          `Google Cloud Console の「OAuth 同意画面」でテストユーザーに自分のアカウントが登録されているか、Google Drive API が有効化されているか確認してください。`
        );
      }

      return `${defaultMsg} (${res.status}): ${msg || res.statusText}`;
    }
  } catch (_) {
    // レスポンスが JSON ではない場合
  }
  return `${defaultMsg}: ${res.status} ${res.statusText || ""}`.trim();
}

let _lastIdentityProbe = null;

const IDENTITY_PROBE_STORAGE_KEY = "music-player.identity-probe";

/**
 * testConnection の識別子取得の過程を記録する（診断専用）
 * 記録するのは各取得の成否・HTTPステータス・値の有無だけで、
 * メールアドレスや表示名の値そのものは含まない（引き継ぎ資料 §16 準拠）。
 * iOS PWA ではプロセス終了でメモリ上の記録が消えるため、localStorage にも
 * 保存して再起動後の診断でも参照できるようにする。公開設定（同期対象）とは
 * 別の専用キーに保存し、端末の外へは出さない。
 */
function saveIdentityProbe(probe) {
  _lastIdentityProbe = { at: Date.now(), ...probe };
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(IDENTITY_PROBE_STORAGE_KEY, JSON.stringify(_lastIdentityProbe));
    }
  } catch {
    // 永続化に失敗してもメモリ上の記録は残る
  }
}

function loadIdentityProbe() {
  if (_lastIdentityProbe) return _lastIdentityProbe;
  try {
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem(IDENTITY_PROBE_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && typeof parsed.at === "number") {
          _lastIdentityProbe = parsed;
        }
      }
    }
  } catch {
    // 読み出しに失敗した場合は未記録として扱う
  }
  return _lastIdentityProbe;
}

/**
 * testConnection の直近の識別子取得の過程（診断用）を取得
 * @returns {object | null}
 */
export function getLastIdentityProbe() {
  const probe = loadIdentityProbe();
  return probe ? { ...probe } : null;
}

/**
 * トークンの有効性とユーザー情報をテスト
 * @param {string} token
 * @returns {Promise<{ ok: boolean, user?: object, quota?: object, error?: string }>}
 */
export async function testConnection(token) {
  if (!token) return { ok: false, error: "トークンが指定されていません" };
  const probe = {
    aboutOk: false, aboutStatus: null, aboutNetworkError: false,
    aboutHasEmail: false, aboutHasName: false,
    userinfoAttempted: false, userinfoStatus: null, userinfoNetworkError: false,
    userinfoHasEmail: false, userinfoHasName: false,
  };
  try {
    const res = await fetch("https://www.googleapis.com/drive/v3/about?fields=user(displayName,emailAddress,photoLink),storageQuota", {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      probe.aboutStatus = res.status;
      saveIdentityProbe(probe);
      if (res.status === 401) {
        return { ok: false, error: "アクセストークンが無効または期限切れです (401)" };
      }
      const errorMsg = await parseGoogleApiError(res, "Google Drive 接続テスト失敗");
      return { ok: false, error: errorMsg };
    }
    const data = await res.json();
    let user = data.user || null;
    // 一部アカウントでは about.get の user に表示名・メールが含まれず、接続アカウントの
    // 識別子を保存できない（サイレント更新の同一アカウント検証が成立しなくなる）。
    // 両方とも欠けている場合のみ OpenID Connect の userinfo から補完する。
    // 補完に失敗しても従来通り、接続テスト自体は成功として返す。
    const aboutEmail = user && typeof user.emailAddress === "string" ? user.emailAddress.trim() : "";
    const aboutName = user && typeof user.displayName === "string" ? user.displayName.trim() : "";
    probe.aboutOk = true;
    probe.aboutStatus = res.status;
    probe.aboutHasEmail = Boolean(aboutEmail);
    probe.aboutHasName = Boolean(aboutName);
    if (!aboutEmail && !aboutName) {
      try {
        probe.userinfoAttempted = true;
        const uiRes = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
          headers: { Authorization: `Bearer ${token}` },
        });
        probe.userinfoStatus = uiRes.status;
        if (uiRes.ok) {
          const ui = await uiRes.json();
          const uiEmail = ui && typeof ui.email === "string" ? ui.email.trim() : "";
          const uiName = ui && typeof ui.name === "string" ? ui.name.trim() : "";
          probe.userinfoHasEmail = Boolean(uiEmail);
          probe.userinfoHasName = Boolean(uiName);
          if (uiEmail || uiName) {
            user = {
              ...(user || {}),
              emailAddress: aboutEmail || uiEmail,
              displayName: aboutName || uiName,
            };
          }
        }
      } catch {
        // userinfo 補完の失敗では接続テスト自体を失敗にしない（従来挙動を維持）
        probe.userinfoNetworkError = true;
      }
    }
    saveIdentityProbe(probe);
    return {
      ok: true,
      user,
      quota: data.storageQuota,
    };
  } catch (err) {
    probe.aboutNetworkError = true;
    saveIdentityProbe(probe);
    return { ok: false, error: `通信エラー: ${err.message}` };
  }
}

/**
 * GIS スクリプトを確実にロードする
 * @returns {Promise<void>}
 */
let _gisLoadPromise = null;

export function ensureGisScript() {
  if (typeof window === "undefined") return Promise.reject(new Error("ブラウザ環境ではありません"));
  if (window.google && window.google.accounts && window.google.accounts.oauth2) {
    return Promise.resolve();
  }
  if (_gisLoadPromise) return _gisLoadPromise;
  _gisLoadPromise = new Promise((res, rej) => {
    const existing = document.querySelector('script[src="https://accounts.google.com/gsi/client"]');
    if (existing) {
      // 前回読み込みに失敗して残留したタグがある場合は除去して作り直す
      if (existing.dataset.gisFailed === "1") {
        try { existing.remove(); } catch {}
      } else {
        existing.addEventListener("load", () => res(), { once: true });
        existing.addEventListener("error", () => {
          existing.dataset.gisFailed = "1";
          try { existing.remove(); } catch {}
          _gisLoadPromise = null;
          rej(new Error("GIS スクリプトの読み込みに失敗しました"));
        }, { once: true });
        return;
      }
    }
    const s = document.createElement("script");
    s.src = "https://accounts.google.com/gsi/client";
    s.async = true;
    s.defer = true;
    s.onload = () => res();
    s.onerror = () => {
      s.dataset.gisFailed = "1";
      try { s.remove(); } catch {}
      _gisLoadPromise = null;
      rej(new Error("GIS スクリプトの読み込みに失敗しました"));
    };
    document.head.appendChild(s);
  });
  return _gisLoadPromise;
}

/**
 * GIS サイレントトークンリフレッシュ（ユーザー操作ダイアログなしで更新）
 * ※ すでに明示接続されたアカウントが存在し、かつ取得トークンのアカウントが一致する場合のみ採用する
 * @param {string} clientId
 * @returns {Promise<string>}
 */
export function silentRefreshGisToken(clientId) {
  return new Promise((resolve, reject) => {
    if (!clientId) {
      reject(new Error("Google OAuth Client ID が指定されていません"));
      return;
    }

    const pub = getPublic() || {};
    const expectedEmail = (pub.gdriveUserEmail || "").trim();
    const expectedName = (pub.gdriveUserDisplayName || "").trim();
    if (!expectedEmail && !expectedName) {
      reject(new Error("接続済みGoogleアカウントが未確定のためサイレント更新を行いません。アカウントを選択してログインしてください。"));
      return;
    }

    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error("サイレント更新タイムアウト (3.0s)"));
    }, 3000);

    const safeResolve = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };

    const safeReject = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };

    ensureGisScript()
      .then(() => {
        try {
          const emailHint = expectedEmail.includes("@") ? expectedEmail : undefined;
          const client = window.google.accounts.oauth2.initTokenClient({
            client_id: clientId,
            scope: "https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.file openid email profile",
            ...(emailHint ? { hint: emailHint } : {}),
            callback: async (resp) => {
              if (resp.error) {
                safeReject(new Error(`サイレント更新エラー: ${resp.error_description || resp.error}`));
                return;
              }
              if (resp.access_token) {
                try {
                  const expiresIn = resp.expires_in ? parseInt(resp.expires_in, 10) : 3600;
                  const test = await testConnection(resp.access_token);
                  if (!test.ok || !test.user) {
                    safeReject(new Error("サイレント更新トークンのアカウント検証に失敗したため採用を中止しました。アカウントを選択して再ログインしてください。"));
                    return;
                  }
                  const actualEmail = (test.user.emailAddress || "").trim();
                  const actualName = (test.user.displayName || "").trim();
                  let isSameAccount = false;
                  if (expectedEmail && expectedEmail.includes("@")) {
                    isSameAccount = Boolean(actualEmail && actualEmail.toLowerCase() === expectedEmail.toLowerCase());
                  } else {
                    isSameAccount = Boolean(
                      (expectedEmail && (actualEmail === expectedEmail || actualName === expectedEmail)) ||
                      (expectedName && (actualName === expectedName || actualEmail === expectedName))
                    );
                  }
                  if (!isSameAccount) {
                    safeReject(new Error(`サイレント更新で別のGoogleアカウント (${actualEmail || actualName || "不明"}) が返されたため採用しませんでした。アカウントを選び直してください。`));
                    return;
                  }
                  await setDriveToken(resp.access_token, {
                    expiresIn,
                    email: actualEmail || expectedEmail,
                    displayName: actualName || expectedName,
                  });
                  safeResolve(resp.access_token);
                } catch (verifyErr) {
                  safeReject(verifyErr);
                }
              } else {
                safeReject(new Error("アクセストークンが取得できませんでした"));
              }
            },
            error_callback: (err) => {
              safeReject(new Error(err && err.message ? err.message : "サイレント更新失敗"));
            },
          });
          client.requestAccessToken(emailHint ? { prompt: "", hint: emailHint } : { prompt: "" });
        } catch (e) {
          safeReject(e);
        }
      })
      .catch(safeReject);
  });
}

/**
 * Google Identity Services (GIS) スクリプトを読み込み、明示的アカウント選択UI（prompt: "select_account"）でトークンを取得
 * ※ 保存済み login_hint や既存セッションで別アカウントへ自動確定しないよう hint は渡さない
 * @param {string} clientId
 * @returns {Promise<string>}
 */
export function requestGisToken(clientId) {
  return new Promise((resolve, reject) => {
    const resolvedClientId = (clientId || getPublic()?.gdriveClientId || "").trim();
    if (!resolvedClientId) {
      reject(new Error("Google OAuth Client ID を入力してください"));
      return;
    }

    ensureGisScript()
      .then(() => {
        try {
          const client = window.google.accounts.oauth2.initTokenClient({
            client_id: resolvedClientId,
            scope: "https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.file openid email profile",
            prompt: "select_account",
            callback: async (resp) => {
              if (resp.error) {
                reject(new Error(`Google 認証エラー: ${resp.error_description || resp.error}`));
                return;
              }
              if (resp.access_token) {
                try {
                  const expiresIn = resp.expires_in ? parseInt(resp.expires_in, 10) : 3600;
                  // ユーザー情報取得を試行し、選択されたアカウントのメールアドレス/表示名を確実に記録
                  const test = await testConnection(resp.access_token);
                  const actualEmail = (test.ok && test.user && test.user.emailAddress) ? test.user.emailAddress.trim() : "";
                  const actualName = (test.ok && test.user && test.user.displayName) ? test.user.displayName.trim() : "";
                  const primaryIdentity = actualEmail || actualName || "";
                  // 旧アカウントの情報が残らないよう明示更新
                  setPublic({
                    gdriveClientId: resolvedClientId,
                    gdriveUserEmail: primaryIdentity,
                    gdriveUserDisplayName: actualName,
                  });
                  await setDriveToken(resp.access_token, {
                    expiresIn,
                    email: primaryIdentity,
                    displayName: actualName,
                  });
                  resolve(resp.access_token);
                } catch (cbErr) {
                  reject(cbErr);
                }
              } else {
                reject(new Error("アクセストークンが取得できませんでした"));
              }
            },
            error_callback: (err) => {
              const errType = err && err.type ? String(err.type) : "";
              if (errType === "popup_closed") {
                reject(new Error("認証ウィンドウが閉じられました（キャンセル）"));
              } else if (errType === "popup_failed_to_open") {
                reject(new Error("認証ポップアップを開けませんでした。ブラウザのポップアップブロック設定を確認してください"));
              } else {
                reject(new Error((err && (err.message || err.type)) ? String(err.message || err.type) : "認証ウィンドウが閉じられたか失敗しました"));
              }
            },
          });
          client.requestAccessToken({ prompt: "select_account" });
        } catch (e) {
          reject(e);
        }
      })
      .catch(reject);
  });
}

/**
 * Google アカウントを明示的に選び直す（旧アカウントの登録曲データは削除せず、トークン・アカウント情報・Proxy Cookie を更新）
 * @param {string} [clientId]
 * @returns {Promise<string>}
 */
export async function switchDriveAccount(clientId) {
  const targetClientId = (clientId || getPublic()?.gdriveClientId || "").trim();
  if (!targetClientId) {
    throw new Error("Google OAuth Client ID が未設定です。「接続 / 追加」から Client ID を設定してください。");
  }
  return requestGisToken(targetClientId);
}

/**
 * Drive 一覧取得の試行計画を組み立てる（純粋関数・テスト対象）。
 *
 * ★ pageToken は発行時のクエリ条件（q / orderBy）に紐づく。条件を変えて
 *   同じ pageToken を使うと Drive API は必ず 400 Invalid Value を返すため、
 *   続き取得（pageToken あり）では条件を一切変えず1回だけ試行する。
 *   400 の場合は呼び出し側が一覧を最初から取り直す（PAGE_TOKEN_INVALID）。
 * ★ 初回取得（pageToken なし）では 400 のたびに条件を段階的に緩める:
 *   orderBy あり → orderBy なし →（検索のみ）trashed 条件なし →
 *   （検索のみ）fullText contains（ソート不可のため orderBy なし固定）。
 *
 * @param {{ folderId?: string, query?: string, pageToken?: string|null,
 *           orderByMode?: "auto"|"on"|"off" }} [opts]
 * @returns {Array<{ q: string, withOrderBy: boolean }>}
 */
export function buildDriveListAttempts({ folderId = "root", query = "", pageToken = null, orderByMode = "auto" } = {}) {
  const trimmed = String(query || "").trim();
  const clean = trimmed ? escapeDriveQueryLiteral(trimmed) : "";
  // Google Drive API v3 は多数の name contains OR 条件を併用すると 400 Invalid Value を返すため、
  // 検索時はシンプルなクエリで取得し、フォルダ・対応音源の厳密判定はクライアント側で行う。
  const baseQ = trimmed
    ? `trashed = false and name contains '${clean}'`
    : `trashed = false and '${assertValidDriveFolderId(folderId)}' in parents`;

  if (pageToken) {
    // 続き取得: 発行時と同一条件で1回のみ（auto は従来通り orderBy あり）
    return [{ q: baseQ, withOrderBy: orderByMode !== "off" }];
  }
  if (orderByMode === "off") {
    const attempts = [{ q: baseQ, withOrderBy: false }];
    if (trimmed) {
      attempts.push({ q: `name contains '${clean}'`, withOrderBy: false });
      attempts.push({ q: `trashed = false and fullText contains '${clean}'`, withOrderBy: false });
    }
    return attempts;
  }
  const attempts = [
    { q: baseQ, withOrderBy: true },
    { q: baseQ, withOrderBy: false },
  ];
  if (trimmed) {
    attempts.push({ q: `name contains '${clean}'`, withOrderBy: false });
    attempts.push({ q: `trashed = false and fullText contains '${clean}'`, withOrderBy: false });
  }
  return attempts;
}

/**
 * Google Drive 上のアイテム（フォルダおよび音源ファイル）を検索・一覧取得
 * @param {{ folderId?: string, query?: string, pageToken?: string, pageSize?: number,
 *           orderByMode?: "auto"|"on"|"off" }} [opts]
 * @returns {Promise<{ files: Array<object>, nextPageToken: string|null, usedOrderBy: boolean }>}
 */
export async function listDriveItems({ folderId = "root", query = "", pageToken = null, pageSize = 100, orderByMode = "auto" } = {}) {
  let token = await getDriveToken();
  if (!token) throw new Error("Google Drive に接続されていません");

  const attempts = buildDriveListAttempts({ folderId, query, pageToken, orderByMode });
  const buildListUrl = ({ q, withOrderBy }) => {
    let u = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&pageSize=${pageSize}&fields=nextPageToken,files(id,name,mimeType,size,modifiedTime)`;
    if (withOrderBy) u += `&orderBy=folder,name`;
    if (pageToken) u += `&pageToken=${encodeURIComponent(pageToken)}`;
    return u;
  };

  let res = null;
  let usedOrderBy = attempts[0].withOrderBy;
  let refreshedOnce = false;
  for (let i = 0; i < attempts.length; i++) {
    const url = buildListUrl(attempts[i]);
    usedOrderBy = attempts[i].withOrderBy;
    res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (res.status === 401 && !refreshedOnce) {
      // 1回だけサイレントリフレッシュを試行（即座に disconnectDrive でメール等を消さない）
      refreshedOnce = true;
      const refreshed = await getDriveToken({ forceRefresh: true }).catch(() => null);
      if (refreshed) {
        token = refreshed;
        res = await fetch(url, {
          headers: { Authorization: `Bearer ${token}` },
        });
      }
    }

    // 400 の場合のみ次の緩和条件で再試行（pageToken ありは計画が1件のみ）
    if (res.status !== 400 || i === attempts.length - 1) break;
  }

  if (!res.ok) {
    if (res.status === 401) {
      await clearExpiredDriveToken();
      throw new Error("認証の有効期限が切れました。再度接続してください。");
    }
    if (res.status === 400 && pageToken) {
      // pageToken が無効（期限切れ/条件不一致）。条件を変えた再試行は必ず失敗するため、
      // 呼び出し側に一覧の取り直しを促す専用エラーにする。
      const err = new Error("続きの取得に失敗しました。一覧を最初から読み直します。");
      err.code = "PAGE_TOKEN_INVALID";
      throw err;
    }
    const errMsg = await parseGoogleApiError(res, "Google Drive API エラー");
    throw new Error(errMsg);
  }

  const data = await res.json();
  // フォルダまたは確認済み音声ファイルのみに厳密フィルタリングして返す。
  const rawFiles = Array.isArray(data.files) ? data.files : [];
  const filteredFiles = rawFiles.filter(
    (f) => f && (f.mimeType === "application/vnd.google-apps.folder" || isSupportedDriveAudioFile(f))
  );
  if (!usedOrderBy) {
    filteredFiles.sort((a, b) => {
      const aFolder = a.mimeType === "application/vnd.google-apps.folder" ? 0 : 1;
      const bFolder = b.mimeType === "application/vnd.google-apps.folder" ? 0 : 1;
      if (aFolder !== bFolder) return aFolder - bFolder;
      return String(a.name || "").localeCompare(String(b.name || ""), "ja", { numeric: true });
    });
  }
  return {
    files: filteredFiles,
    nextPageToken: data.nextPageToken || null,
    usedOrderBy,
  };
}

/**
 * サポート確認済み音声拡張子（iPhone PWA / ブラウザ対応形式）
 * ※ 未確認形式 (.alac, .aiff, .wma 等) は再生保証がないため検索およびインポート対象から除外
 */
export const CONFIRMED_AUDIO_EXTENSIONS = [
  "mp3", "flac", "m4a", "wav", "aac", "ogg", "opus", "webm"
];

/**
 * ファイル名から小文字拡張子を取得
 * @param {string} filename
 * @returns {string}
 */
export function getFileExtension(filename) {
  if (!filename || typeof filename !== "string") return "";
  const match = filename.toLowerCase().match(/\.([a-z0-9]+)$/);
  return match ? match[1] : "";
}

/**
 * Google Drive アイテムがサポート対象音源ファイルか判定
 * @param {object} file
 * @returns {boolean}
 */
export function isSupportedDriveAudioFile(file) {
  if (!file || typeof file !== "object") return false;
  if (file.mimeType === "application/vnd.google-apps.folder") return false;
  const mime = typeof file.mimeType === "string" ? file.mimeType.toLowerCase().trim() : "";
  // 画像・JSON・テキスト・PDF・アーカイブ等の明らかな非音声 MIME は拡張子に関わらず即除外
  if (
    mime.startsWith("image/") ||
    mime.startsWith("text/") ||
    mime === "application/json" ||
    mime === "application/pdf" ||
    mime === "application/zip" ||
    mime === "application/x-zip-compressed" ||
    mime.startsWith("application/vnd.google-apps.")
  ) {
    return false;
  }
  const ext = getFileExtension(file.name);
  const hasSupportedExt = CONFIRMED_AUDIO_EXTENSIONS.includes(ext);

  // 1. .mp4 / .m4b は Drive が動画判定 (video/mp4) でも音源として扱う
  // （中身が音声の m4a が .mp4 名・動画判定になっているケースが多いため。
  //   メタ解析・再生側は m4a として対応済み。本人決定 2026-12-29）
  if (ext === "mp4" || ext === "m4b") {
    return true;
  }

  // 2. application/octet-stream: 音声拡張子を持つ場合のみ許可
  if (mime === "application/octet-stream") {
    return hasSupportedExt;
  }

  // 3. 拡張子が確認済み音声形式（大文字小文字問わず）
  if (hasSupportedExt) {
    return true;
  }

  // 4. MIME タイプが audio/ で始まる場合
  if (mime && mime.startsWith("audio/")) {
    // 明示的に非対応/未確認拡張子が付与されている場合は除外
    if (ext && !hasSupportedExt) {
      return false;
    }
    return true;
  }

  return false;
}

/**
 * 機密情報（トークン、Authorization ヘッダ、URL 引数等）を除去した安全なエラー情報を生成
 * @param {any} err
 * @param {object} context
 * @returns {object}
 */
export function sanitizeDriveSafeError(err, { folderName = "", folderId = "", stage = "request", pageToken = null } = {}) {
  const rawMsg = err && err.message ? String(err.message) : "Unknown error";
  let safeMsg = rawMsg
    .replace(/ya29\.[^\s"'&]+/g, "[REDACTED_TOKEN]")
    .replace(/Bearer\s+[^\s"'&]+/gi, "Bearer [REDACTED]")
    .replace(/access_token=[^\s"'&]+/gi, "access_token=[REDACTED]");

  const status = (err && typeof err.status === "number") ? err.status : (err && err.code ? Number(err.code) : null);
  let errorCode = err && err.errorCode ? err.errorCode : (status ? `HTTP_${status}` : "NETWORK_ERROR");
  if (err && err.name === "AbortError") errorCode = "ABORTED";

  const folderIdSuffix = folderId ? (folderId.length > 8 ? `...${folderId.slice(-6)}` : folderId) : "";

  return {
    stage,
    folderName: folderName || "マイドライブ",
    folderIdSuffix,
    status,
    errorCode,
    message: safeMsg,
    ...(pageToken ? { pageTokenSuffix: `...${String(pageToken).slice(-6)}` } : {}),
  };
}

/**
 * フォルダ（およびその全サブフォルダ）内の全音源ファイルを再帰的に取得
 * - 部分成功に対応: 一部フォルダやページの取得に失敗しても取得済み曲を保持して返却
 * - 循環参照防止 (visitedFolderIds)、重複音源防止 (discoveredFileIds)、最大深度ガード
 * - HTTP 再試行規則: 401 (トークン再取得1回), 403 (レート制限のみ指数バックオフ再試行・権限不足はリトライなし), 429 (Retry-After尊重), 5xx / ネットワーク例外 (最大2回再試行), AbortError (即中断)
 * - 機密情報 (トークン、秘密URL) をエラーに一切含めない安全設計
 * @param {string} rootFolderId
 * @param {{ onProgress?: (msg: string) => void, signal?: AbortSignal|null, maxDepth?: number, maxFolders?: number, sleepFn?: (ms: number) => Promise<void> }} [opts]
 * @returns {Promise<{ files: Array<object>, foldersVisited: number, pagesFetched: number, failedFolders: Array<object>, failedPages: Array<object>, warnings: Array<string>, aborted: boolean, authRequired: boolean, partial: boolean }>}
 */
export async function fetchFolderAudioFilesRecursive(
  rootFolderId,
  {
    onProgress,
    signal = null,
    maxDepth = 20,
    maxFolders = 500,
    sleepFn = null,
  } = {}
) {
  const sleep = typeof sleepFn === "function" ? sleepFn : (ms) => new Promise((r) => setTimeout(r, ms));
  let token = await getDriveToken();

  const audioFiles = [];
  const folderQueue = [{ id: rootFolderId, name: "", depth: 0 }];
  const visitedFolderIds = new Set([rootFolderId]);
  const discoveredFileIds = new Set();
  const failedFolders = [];
  const failedPages = [];
  const warnings = [];
  let authRequired = !token;
  let aborted = false;
  let totalPagesFetched = 0;

  if (!token) {
    const safeErr = sanitizeDriveSafeError(new Error("Google Drive に接続されていません"), {
      folderName: "マイドライブ",
      folderId: rootFolderId,
      stage: "init",
    });
    failedFolders.push(safeErr);
    return {
      files: audioFiles,
      foldersVisited: visitedFolderIds.size,
      pagesFetched: 0,
      failedFolders,
      failedPages,
      warnings,
      aborted: false,
      authRequired: true,
      partial: true,
    };
  }

  while (folderQueue.length > 0) {
    if (signal?.aborted) {
      aborted = true;
      break;
    }
    const curFolder = folderQueue.shift();
    const curFolderId = curFolder.id;
    const curFolderName = curFolder.name || "";
    const curDepth = curFolder.depth || 0;

    if (typeof onProgress === "function") {
      onProgress(`フォルダを探索中 (検出: ${audioFiles.length} 曲)…`);
    }

    let pageToken = null;
    let folderFailed = false;
    // pageToken は発行時のクエリ条件に紐づくため、フォルダ内では orderBy 条件を固定する。
    // 続きページで 400 になったら条件を変えて再試行せず、orderBy なしで
    // フォルダのページングを最初からやり直す（重複は dedupe 済み・1フォルダ1回まで）。
    let recOrderBy = true;
    let folderRestarted = false;
    let restartPending = false;

    do {
      restartPending = false;
      if (signal?.aborted) {
        aborted = true;
        break;
      }

      const safeCurFolderId = assertValidDriveFolderId(curFolderId);
      const q = `trashed = false and '${safeCurFolderId}' in parents`;
      const buildRecUrl = (withOrderBy) => {
        let u = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&pageSize=200&fields=nextPageToken,files(id,name,mimeType,size,modifiedTime,shortcutDetails)`;
        if (withOrderBy) u += `&orderBy=folder,name`;
        if (pageToken) u += `&pageToken=${encodeURIComponent(pageToken)}`;
        return u;
      };
      let url = buildRecUrl(recOrderBy);

      let res = null;
      let attempt = 0;
      const maxRetries = 3;
      let lastAttemptError = null;
      let restartFolder = false;

      while (attempt < maxRetries) {
        if (signal?.aborted) {
          aborted = true;
          break;
        }
        attempt++;
        try {
          res = await fetch(url, {
            headers: { Authorization: `Bearer ${token}` },
            signal: signal || undefined,
          });

          // 1. 401 Unauthorized: トークン再取得は最大1回のみ試行
          if (res.status === 401) {
            const refreshed = await getDriveToken({ forceRefresh: true }).catch(() => null);
            if (refreshed) {
              token = refreshed;
              res = await fetch(url, {
                headers: { Authorization: `Bearer ${token}` },
                signal: signal || undefined,
              });
            } else {
              authRequired = true;
              break;
            }
          }

          if (res.status === 400) {
            if (pageToken && !folderRestarted) {
              // 続きページの 400: 条件を変えた再試行は pageToken 不一致で必ず失敗する。
              // orderBy なしでフォルダのページングを最初からやり直す。
              folderRestarted = true;
              recOrderBy = false;
              pageToken = null;
              restartFolder = true;
              restartPending = true;
              break;
            }
            if (recOrderBy) {
              recOrderBy = false;
              url = buildRecUrl(false);
              res = await fetch(url, {
                headers: { Authorization: `Bearer ${token}` },
                signal: signal || undefined,
              });
            }
          }

          if (res.ok) {
            lastAttemptError = null;
            break;
          }

          // 2. 403 Forbidden
          if (res.status === 403) {
            let isRateLimit = false;
            try {
              const errBody = await res.clone().json();
              const reason = errBody?.error?.errors?.[0]?.reason || errBody?.error?.details?.[0]?.reason || "";
              const msg = errBody?.error?.message || "";
              if (reason === "rateLimitExceeded" || reason === "userRateLimitExceeded" || msg.includes("Rate Limit Exceeded")) {
                isRateLimit = true;
              }
            } catch (_) {}

            if (isRateLimit && attempt < maxRetries) {
              const waitMs = Math.min(5000, 800 * Math.pow(2, attempt) + Math.floor(Math.random() * 200));
              await sleep(waitMs);
              continue;
            }
            lastAttemptError = new Error(`403 Forbidden: 権限がないかAPIが無効です`);
            lastAttemptError.status = 403;
            break;
          }

          // 3. 429 Too Many Requests
          if (res.status === 429) {
            if (attempt < maxRetries) {
              const retryAfter = res.headers?.get?.("Retry-After");
              let waitMs = 0;
              if (retryAfter) {
                const parsedSec = parseInt(retryAfter, 10);
                if (!isNaN(parsedSec) && parsedSec > 0) {
                  waitMs = Math.min(10000, parsedSec * 1000);
                }
              }
              if (waitMs <= 0) {
                waitMs = Math.min(5000, 800 * Math.pow(2, attempt) + Math.floor(Math.random() * 300));
              }
              await sleep(waitMs);
              continue;
            }
            lastAttemptError = new Error(`429 Too Many Requests`);
            lastAttemptError.status = 429;
            break;
          }

          // 4. 5xx Server Error
          if (res.status >= 500) {
            if (attempt < maxRetries) {
              const waitMs = Math.min(5000, 800 * Math.pow(2, attempt) + Math.floor(Math.random() * 200));
              await sleep(waitMs);
              continue;
            }
            lastAttemptError = new Error(`HTTP ${res.status} サーバー一時エラー`);
            lastAttemptError.status = res.status;
            break;
          }

          // その他 HTTP エラー
          lastAttemptError = new Error(`HTTP ${res.status} エラー`);
          lastAttemptError.status = res.status;
          break;
        } catch (fetchErr) {
          lastAttemptError = fetchErr;
          if (fetchErr.name === "AbortError" || signal?.aborted) {
            aborted = true;
            break;
          }
          if (attempt >= maxRetries) break;
          const waitMs = Math.min(5000, 800 * Math.pow(2, attempt) + Math.floor(Math.random() * 200));
          await sleep(waitMs);
        }
      }

      if (aborted) break;
      if (restartFolder) continue; // orderBy なしでフォルダのページングを再開

      if (!res || !res.ok) {
        const safeErr = sanitizeDriveSafeError(lastAttemptError || new Error(`ページ取得失敗`), {
          folderName: curFolderName,
          folderId: curFolderId,
          stage: "page_fetch",
          pageToken,
        });
        failedPages.push(safeErr);
        if (!failedFolders.some((f) => f.folderIdSuffix === safeErr.folderIdSuffix)) {
          failedFolders.push(safeErr);
        }
        warnings.push(`フォルダ「${curFolderName || "マイドライブ"}」のページ取得をスキップしました (${safeErr.errorCode})`);
        folderFailed = true;
        break;
      }

      let data = null;
      try {
        data = await res.json();
      } catch (jsonErr) {
        const safeErr = sanitizeDriveSafeError(jsonErr, {
          folderName: curFolderName,
          folderId: curFolderId,
          stage: "json_parse",
          pageToken,
        });
        failedPages.push(safeErr);
        warnings.push(`フォルダ「${curFolderName || "マイドライブ"}」のレスポンス解析に失敗しました`);
        folderFailed = true;
        break;
      }

      totalPagesFetched++;
      const items = data?.files || [];

      for (const item of items) {
        if (!item || !item.id) continue;

        // フォルダ
        if (item.mimeType === "application/vnd.google-apps.folder") {
          if (curDepth + 1 > maxDepth) {
            warnings.push(`最大深度 (${maxDepth}) に達したためサブフォルダ「${item.name || ""}」をスキップしました`);
            continue;
          }
          if (visitedFolderIds.size >= maxFolders) {
            warnings.push(`最大探索フォルダ数 (${maxFolders}) に達したためサブフォルダ「${item.name || ""}」をスキップしました`);
            continue;
          }
          if (visitedFolderIds.has(item.id)) {
            warnings.push(`循環フォルダ参照を検出したためスキップしました (フォルダ名: ${item.name || ""})`);
            continue;
          }
          visitedFolderIds.add(item.id);
          const rawSubName = item.name || "";
          const isDiscSubfolder = /^(?:disc|cd|disk)\s*0*\d+$/i.test(rawSubName.trim());
          const effectiveSubName = (isDiscSubfolder && curFolderName) ? curFolderName : rawSubName;
          folderQueue.push({ id: item.id, name: effectiveSubName, depth: curDepth + 1 });
          continue;
        }

        // ショートカット
        if (item.mimeType === "application/vnd.google-apps.shortcut") {
          const targetMime = item.shortcutDetails?.targetMimeType;
          const targetId = item.shortcutDetails?.targetId;
          if (targetId && targetMime === "application/vnd.google-apps.folder") {
            if (curDepth + 1 <= maxDepth && visitedFolderIds.size < maxFolders) {
              if (!visitedFolderIds.has(targetId)) {
                visitedFolderIds.add(targetId);
                const rawShortcutName = item.name || "";
                const isDiscSubfolder = /^(?:disc|cd|disk)\s*0*\d+$/i.test(rawShortcutName.trim());
                const effectiveSubName = (isDiscSubfolder && curFolderName) ? curFolderName : rawShortcutName;
                folderQueue.push({ id: targetId, name: effectiveSubName, depth: curDepth + 1 });
              }
            }
          } else if (targetId && isSupportedDriveAudioFile({ name: item.name, mimeType: targetMime })) {
            if (!discoveredFileIds.has(targetId)) {
              discoveredFileIds.add(targetId);
              audioFiles.push({
                ...item,
                id: targetId,
                mimeType: targetMime || item.mimeType,
                folderName: curFolderName,
              });
            }
          }
          continue;
        }

        // 音源ファイル
        if (isSupportedDriveAudioFile(item)) {
          if (!discoveredFileIds.has(item.id)) {
            discoveredFileIds.add(item.id);
            item.folderName = curFolderName;
            audioFiles.push(item);
          }
        }
      }

      pageToken = data.nextPageToken;
    } while ((pageToken || restartPending) && !folderFailed && !aborted && !authRequired);

    if (authRequired) {
      warnings.push("認証の有効期限が切れ、再認証が必要です");
      break;
    }
  }

  const partial = failedFolders.length > 0 || failedPages.length > 0 || aborted || authRequired;
  return {
    files: audioFiles,
    foldersVisited: visitedFolderIds.size,
    pagesFetched: totalPagesFetched,
    failedFolders,
    failedPages,
    warnings,
    aborted,
    authRequired,
    partial,
  };
}

/**
 * Google Drive 上の音源ファイルを検索・一覧取得
 * @param {{ query?: string, pageToken?: string, pageSize?: number }} [opts]
 * @returns {Promise<{ files: Array<object>, nextPageToken: string|null }>}
 */
export async function listDriveAudioFiles({ query = "", pageToken = null, pageSize = 100, orderByMode = "auto" } = {}) {
  const res = await listDriveItems({ query, pageToken, pageSize, orderByMode });
  return {
    files: res.files.filter((f) => isSupportedDriveAudioFile(f)),
    nextPageToken: res.nextPageToken,
    usedOrderBy: res.usedOrderBy,
  };
}

/**
 * Google Drive から音源ファイルの Blob をダウンロード (リトライ機能付き)
 * @param {string} fileId
 * @param {{ onProgress?: (loaded: number, total: number) => void, maxRetries?: number, signal?: AbortSignal|null }} [opts]
 * @returns {Promise<Blob>}
 */
export async function fetchDriveAudioBlob(fileId, { onProgress, maxRetries = 3, signal = null } = {}) {
  let lastError = null;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    if (signal?.aborted) {
      throw new DOMException("The user aborted a request.", "AbortError");
    }
    try {
      const token = await getDriveToken();
      if (!token) throw new Error("Google Drive に接続されていません。設定画面で接続してください。");

      // ★ セキュリティ: OAuth トークンを URL クエリに露出させず、常に Authorization: Bearer ヘッダで送信する
      const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`;
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${token}` },
        signal: signal || undefined,
      });

      if (!res.ok) {
        if (res.status === 401) {
          _cachedToken = null;
          setLocalStorageToken(null, 0);
          if (attempt < maxRetries) {
            try {
              const newToken = await getDriveToken({ forceRefresh: true });
              if (newToken) {
                _cachedToken = newToken;
                continue;
              }
            } catch (refErr) {
              console.warn("[drive-service] fetch 401後のトークンリフレッシュ失敗:", refErr);
            }
          }
          throw new Error("Google Drive の認証期限が切れました (401)。再接続してください。");
        }
        if (res.status === 403) {
          const errMsg = await parseGoogleApiError(res, "Google Drive 権限エラー (403)");
          throw new Error(errMsg);
        }
        if (res.status >= 500 || res.status === 429) {
          const errMsg = await parseGoogleApiError(res, `Google Drive 一時エラー (${res.status})`);
          if (attempt < maxRetries) {
            await new Promise((r) => setTimeout(r, attempt * 1000));
            continue;
          }
          throw new Error(errMsg);
        }
        const errMsg = await parseGoogleApiError(res, "Google Drive ダウンロード失敗");
        throw new Error(errMsg);
      }

      // プログレス監視付きのダウンロード
      const hasContentEncoding = Boolean(res.headers.get("Content-Encoding"));
      const contentLengthHeader = res.headers.get("Content-Length");
      const expectedTotal = (!hasContentEncoding && contentLengthHeader) ? parseInt(contentLengthHeader, 10) : 0;

      if (typeof onProgress === "function" && res.body) {
        const total = expectedTotal > 0 ? expectedTotal : 0;
        const reader = res.body.getReader();
        const chunks = [];
        let loaded = 0;
        let lastProgressCall = 0;

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          loaded += value.length;
          const now = (typeof performance !== "undefined" && performance.now) ? performance.now() : Date.now();
          if (now - lastProgressCall > 100 || (total > 0 && loaded >= total)) {
            lastProgressCall = now;
            try { onProgress(loaded, total); } catch (_) {}
          }
        }
        if (total > 0 && loaded < total) {
          throw new Error(`Google Drive ダウンロードが途中で切断されました (${loaded}/${total} bytes)`);
        }
        try { onProgress(loaded, total || loaded); } catch (_) {}

        let contentType = res.headers.get("Content-Type") || "";
        const rawBlob = new Blob(chunks, { type: contentType });
        return await normalizeFetchedDriveAudioBlob(rawBlob, contentType);
      }

      const contentType = res.headers.get("Content-Type") || "";
      const resBlob = await res.blob();
      if (expectedTotal > 0 && resBlob.size < expectedTotal) {
        throw new Error(`Google Drive ダウンロードが途中で切断されました (${resBlob.size}/${expectedTotal} bytes)`);
      }
      return await normalizeFetchedDriveAudioBlob(resBlob, contentType);
    } catch (err) {
      lastError = err;
      if (err.name === "AbortError" || signal?.aborted) {
        throw err;
      }
      if (err.message && (err.message.includes("401") || err.message.includes("403") || err.message.includes("接続されていません"))) {
        throw err;
      }
      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, attempt * 800));
      }
    }
  }

  throw lastError || new Error("Google Drive 音源のダウンロードに失敗しました");
}

/**
 * FLAC マジックナンバー (先頭4バイト 'fLaC' = 0x66, 0x4C, 0x61, 0x43) を判定
 * @param {Uint8Array|ArrayBuffer|number[]} bytes
 * @returns {boolean}
 */
export function isFlacMagic(bytes) {
  if (!bytes) return false;
  const arr = bytes instanceof Uint8Array ? bytes : (bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes);
  if (arr.length < 4) return false;
  return arr[0] === 0x66 && arr[1] === 0x4c && arr[2] === 0x61 && arr[3] === 0x43;
}

/**
 * Blob の先頭バイトを読み込み FLAC か判定
 * @param {Blob} blob
 * @returns {Promise<boolean>}
 */
export async function checkBlobFlac(blob) {
  if (!blob || blob.size < 4) return false;
  try {
    const slice = blob.slice(0, 4);
    const buf = await slice.arrayBuffer();
    return isFlacMagic(new Uint8Array(buf));
  } catch {
    return false;
  }
}

/**
 * 先頭バイト列のマジックナンバーから音声 MIME タイプを推定する。
 * Google Drive API が application/octet-stream 等を返した際に iOS Safari が
 * MEDIA_ERR_SRC_NOT_SUPPORTED (code=4) で再生拒否するのを防ぐ。
 * @param {Uint8Array|ArrayBuffer} bytes
 * @returns {string|null}
 */
export function detectAudioMimeFromMagic(bytes) {
  if (!bytes) return null;
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (arr.length < 4) return null;
  // FLAC: "fLaC"
  if (arr[0] === 0x66 && arr[1] === 0x4c && arr[2] === 0x61 && arr[3] === 0x43) return "audio/flac";
  // MP3: "ID3" or MPEG frame sync (0xFF 0xE0+)
  if (
    (arr[0] === 0x49 && arr[1] === 0x44 && arr[2] === 0x33) ||
    (arr[0] === 0xff && (arr[1] & 0xe0) === 0xe0)
  ) {
    return "audio/mpeg";
  }
  // WAV: "RIFF....WAVE"
  if (
    arr.length >= 12 &&
    arr[0] === 0x52 && arr[1] === 0x49 && arr[2] === 0x46 && arr[3] === 0x46 &&
    arr[8] === 0x57 && arr[9] === 0x41 && arr[10] === 0x56 && arr[11] === 0x45
  ) {
    return "audio/wav";
  }
  // OGG: "OggS"
  if (arr[0] === 0x4f && arr[1] === 0x67 && arr[2] === 0x67 && arr[3] === 0x53) return "audio/ogg";
  // MP4 / M4A: bytes 4..7 === "ftyp"
  if (arr.length >= 8 && arr[4] === 0x66 && arr[5] === 0x74 && arr[6] === 0x79 && arr[7] === 0x70) {
    return "audio/mp4";
  }
  return null;
}

/**
 * 取得した Google Drive Blob を検証し、空データ・HTML/JSON エラーページを拒否しつつ
 * iOS Safari が再生可能な正しい audio/* MIME タイプへ正規化する。
 * @param {Blob} blob
 * @param {string} [headerContentType=""]
 * @returns {Promise<Blob>}
 */
async function normalizeFetchedDriveAudioBlob(blob, headerContentType = "") {
  if (!blob || blob.size === 0) {
    throw new Error("Google Drive から空の音源データが返されました");
  }
  const rawCt = String(blob.type || headerContentType || "").split(";")[0].trim().toLowerCase();
  if (rawCt.includes("text/html") || rawCt.includes("application/json")) {
    throw new Error("Google Drive から音声ではないデータ（エラーページ等）が返されました");
  }
  let headBytes = null;
  try {
    const ab = await blob.slice(0, 64).arrayBuffer();
    headBytes = new Uint8Array(ab);
  } catch {}
  if (headBytes && headBytes.length >= 4) {
    // HTML や JSON エラー応答が octet-stream で紛れ込んだ場合を弾く
    let headStr = "";
    for (let i = 0; i < Math.min(headBytes.length, 32); i++) {
      headStr += String.fromCharCode(headBytes[i]);
    }
    const trimmed = headStr.trimStart().toLowerCase();
    if (trimmed.startsWith("<!doctype") || trimmed.startsWith("<html") || trimmed.startsWith('{"error"')) {
      throw new Error("Google Drive から音声ではないデータ（エラーページ等）が返されました");
    }
  }

  const magicMime = headBytes ? detectAudioMimeFromMagic(headBytes) : null;
  if (magicMime && blob.type !== magicMime) {
    return new Blob([blob], { type: magicMime });
  }
  if (!rawCt || rawCt === "application/octet-stream" || rawCt === "binary/octet-stream") {
    return new Blob([blob], { type: magicMime || "audio/mpeg" });
  }
  return blob;
}

/**
 * 外出時・モバイル回線向けに、ファイル全体のダウンロードを待たずに
 * <audio> の HTTP Range プログレッシブストリーミングで即時再生するための URL を生成する
 * @param {string|object} fileId
 * @param {string} [tokenOverride]
 * @returns {Promise<string|null>}
 */
export async function getDriveStreamUrl(fileId, tokenOverride = null) {
  if (!fileId) return null;
  const cleanId = resolveDriveFileId(fileId) || driveFileIdFromTrackId(fileId);
  if (!cleanId || cleanId === "undefined" || cleanId === "null") return null;
  const token = tokenOverride || (await getDriveToken());
  if (!token) return null;
  return `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(cleanId)}?alt=media&access_token=${encodeURIComponent(token)}`;
}

let _driveSessionToken = null;
let _driveSessionExpiry = 0;
let _driveSessionCreatedAt = 0;
let _driveSessionPromise = null;
let _lastSilentRefreshFailure = null;
let _tokenAcquiredAt = 0;

const MAX_SESSION_DIAGNOSES = 50;
const _driveSessionDiagnoses = [];
let _lastDriveSessionDiagnostic = null;

/**
 * 直近のプロキシセッション確立試行の診断情報を取得
 * @returns {object|null}
 */
export function getLastDriveSessionDiagnostic() {
  return _lastDriveSessionDiagnostic ? { ..._lastDriveSessionDiagnostic } : null;
}

/**
 * プロキシセッション確立試行の履歴（最大50件）を取得
 * @returns {Array<object>}
 */
export function getDriveSessionDiagnoses() {
  return [..._driveSessionDiagnoses];
}

/**
 * プロキシセッション確立試行の履歴をクリア（テスト・検証用）
 */
export function clearDriveSessionDiagnoses() {
  _driveSessionDiagnoses.length = 0;
  _lastDriveSessionDiagnostic = null;
}

/**
 * ストリーミングセッションの状態を取得
 * @returns {"ready"|"expired"|"no_token"|"uninitialized"|"connecting"}
 */
export function getDriveStreamSessionStatus() {
  if (_driveSessionPromise) return "connecting";
  if (!_cachedToken && !getLocalStorageToken()?.token) return "no_token";
  if (!_driveSessionToken || !_driveSessionExpiry) return "uninitialized";
  if (Date.now() >= _driveSessionExpiry - 30000) return "expired";
  return "ready";
}

/**
 * 直近のサイレント更新失敗情報を取得
 * @returns {{ at: number, error: string } | null}
 */
export function getLastSilentRefreshFailure() {
  return _lastSilentRefreshFailure ? { ..._lastSilentRefreshFailure } : null;
}

let _lastTokenResolution = null;

/**
 * getDriveToken の直近の解決結果を記録する（診断専用）
 * 記録するのは結果種別と、判定材料（アカウント識別子 / Client ID）の有無だけ。
 * メールアドレスや Client ID の値そのもの等の秘密情報は含まない（引き継ぎ資料 §16 準拠）。
 * outcome: "refresh_not_allowed" | "no_identity" | "no_client_id" |
 *          "silent_refresh_success" | "silent_refresh_failed" | "silent_refresh_null"
 */
function recordTokenResolution(outcome, pub) {
  const p = pub || {};
  _lastTokenResolution = {
    at: Date.now(),
    outcome,
    hasIdentity: Boolean(
      (p.gdriveUserEmail && String(p.gdriveUserEmail).trim()) ||
      (p.gdriveUserDisplayName && String(p.gdriveUserDisplayName).trim())
    ),
    hasClientId: Boolean(p.gdriveClientId && String(p.gdriveClientId).trim()),
  };
}

/**
 * getDriveToken の直近の解決結果（診断用）を取得
 * @returns {{ at: number, outcome: string, hasIdentity: boolean, hasClientId: boolean } | null}
 */
export function getLastTokenResolution() {
  return _lastTokenResolution ? { ..._lastTokenResolution } : null;
}

/**
 * ストリーミング中継セッションの診断情報を取得
 * @returns {{ createdAt: string|null, expiresAt: string|null, remainingMs: number, isReady: boolean }}
 */
export function getDriveSessionDiagnostics() {
  const now = Date.now();
  return {
    createdAt: _driveSessionCreatedAt ? new Date(_driveSessionCreatedAt).toISOString() : null,
    expiresAt: _driveSessionExpiry ? new Date(_driveSessionExpiry).toISOString() : null,
    remainingMs: Math.max(0, _driveSessionExpiry - now),
    isReady: Boolean(_driveSessionToken && now < _driveSessionExpiry - 30000),
  };
}

/**
 * Google Drive OAuth トークンの診断情報を取得
 * @returns {{ acquiredAt: string|null, expiresAt: string|null, remainingMs: number, expiryMarginMs: number }}
 */
export function getDriveTokenDiagnostics() {
  const pub = getPublic() || {};
  const now = Date.now();
  const expiry = pub.gdriveTokenExpiry || 0;
  const acquiredAt = _tokenAcquiredAt || pub.gdriveTokenAcquiredAt || (expiry ? Math.max(0, expiry - 3600 * 1000) : 0);
  const idProbe = loadIdentityProbe();
  return {
    acquiredAt: acquiredAt ? new Date(acquiredAt).toISOString() : null,
    expiresAt: expiry ? new Date(expiry).toISOString() : null,
    remainingMs: Math.max(0, expiry - now),
    expiryMarginMs: 180000,
    lastResolutionOutcome: _lastTokenResolution ? _lastTokenResolution.outcome : null,
    lastResolutionHasIdentity: _lastTokenResolution ? _lastTokenResolution.hasIdentity : null,
    lastResolutionHasClientId: _lastTokenResolution ? _lastTokenResolution.hasClientId : null,
    identityProbeAt: idProbe && idProbe.at ? new Date(idProbe.at).toISOString() : null,
    identityAboutOk: idProbe ? idProbe.aboutOk : null,
    identityAboutStatus: idProbe ? idProbe.aboutStatus : null,
    identityAboutNetworkError: idProbe ? idProbe.aboutNetworkError : null,
    identityAboutHasEmail: idProbe ? idProbe.aboutHasEmail : null,
    identityAboutHasName: idProbe ? idProbe.aboutHasName : null,
    identityUserinfoAttempted: idProbe ? idProbe.userinfoAttempted : null,
    identityUserinfoStatus: idProbe ? idProbe.userinfoStatus : null,
    identityUserinfoNetworkError: idProbe ? idProbe.userinfoNetworkError : null,
    identityUserinfoHasEmail: idProbe ? idProbe.userinfoHasEmail : null,
    identityUserinfoHasName: idProbe ? idProbe.userinfoHasName : null,
  };
}

/**
 * ストリーミングセッションが即座に利用可能か確認
 * @param {string} [token] - 特定のトークンとの一致も検証する場合に指定
 * @returns {boolean}
 */
export function isDriveStreamSessionReady(token = null) {
  if (token && _driveSessionToken && _driveSessionToken !== token) {
    return false;
  }
  return getDriveStreamSessionStatus() === "ready";
}

/**
 * Vercel Edge 中継用のセキュアストリーミングセッションを初期化
 * - クライアントから POST /api/drive-session へトークンを送り、HttpOnly Cookie を設定
 * - audio.src の URL にトークンを含めない安全な設計
 * - セッション確立済みの場合は 0ms で完了し、曲タップごとの遅延を根絶
 * - in-flight Promise の共有により同一トークンへの多重 POST を完全排除
 * @param {string} [tokenOverride]
 * @param {{ force?: boolean, timeoutMs?: number }} [opts]
 * @returns {Promise<boolean>}
 */
export async function ensureDriveStreamSession(tokenOverride = null, { force = false, timeoutMs = 3500 } = {}) {
  if (typeof fetch === "undefined") return false;
  const token = tokenOverride || (await getDriveToken());
  if (!token) {
    _driveSessionToken = null;
    _driveSessionExpiry = 0;
    _driveSessionCreatedAt = 0;
    return false;
  }

  const now = Date.now();
  // すでに同じトークンでセッション確立済みかつ有効期限内なら、POST せず即座に true を返す
  if (!force && _driveSessionToken === token && now < _driveSessionExpiry - 60000) {
    return true;
  }

  // 多重呼び出し時は既存の進行中 Promise を共有
  if (_driveSessionPromise && !force) {
    return _driveSessionPromise;
  }

  const configuredTimeoutMs = typeof timeoutMs === "number" && timeoutMs > 0 ? timeoutMs : 3500;
  const sessionReadyBefore = isDriveStreamSessionReady(token);
  const myPromise = (async () => {
    const startedAt = Date.now();
    let completedAt = startedAt;
    let timedOut = false;
    let fetchErrorName = null;
    let fetchErrorCategory = null;
    let responseOk = null;
    let responseCode = null;
    let responseBodyCode = null;

    try {
      const pub = getPublic() || {};
      const remainingSec = pub.gdriveTokenExpiry
        ? Math.max(60, Math.floor((pub.gdriveTokenExpiry - Date.now()) / 1000))
        : 3600;

      const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
      let timer = null;
      if (controller && configuredTimeoutMs > 0) {
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, configuredTimeoutMs);
      }

      let res;
      try {
        res = await fetch("/api/drive-session", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify({ token, expiresIn: remainingSec }),
          signal: controller ? controller.signal : undefined,
        });
      } finally {
        if (timer) clearTimeout(timer);
      }

      completedAt = Date.now();
      responseOk = Boolean(res.ok);
      responseCode = res.status;

      if (responseOk && _driveSessionPromise === myPromise) {
        _driveSessionToken = token;
        _driveSessionCreatedAt = Date.now();
        _driveSessionExpiry = Date.now() + remainingSec * 1000;
      } else if (!responseOk) {
        if (responseCode >= 400 && responseCode < 500) {
          fetchErrorCategory = "http_client_error";
        } else if (responseCode >= 500) {
          fetchErrorCategory = "http_server_error";
        } else {
          fetchErrorCategory = "invalid_response";
        }

        // 安全な固定エラーコードの抽出（トークン・URL・メッセージ全文は一切除外）
        try {
          const data = await res.json();
          const rawCode = data?.error || data?.code;
          if (typeof rawCode === "string") {
            const sanitized = rawCode.replace(/ya29\.[^\s"']+/g, "").replace(/https?:\/\/[^\s"']+/g, "").trim();
            if (/cross-origin/i.test(sanitized)) {
              responseBodyCode = "cross_origin_rejected";
            } else if (/invalid token/i.test(sanitized)) {
              responseBodyCode = "invalid_token";
            } else if (/forbidden/i.test(sanitized)) {
              responseBodyCode = "forbidden";
            }
          }
        } catch (_) {}
      }

      return responseOk;
    } catch (err) {
      completedAt = Date.now();
      const isAbort = timedOut || err?.name === "AbortError";
      const isOffline = typeof navigator !== "undefined" && navigator.onLine === false;
      fetchErrorName = isAbort ? "AbortError" : (err?.name || (err instanceof Error ? err.constructor.name : "Error"));

      if (isAbort) {
        timedOut = true;
        fetchErrorCategory = "timeout_aborted";
      } else if (isOffline) {
        fetchErrorCategory = "network_offline";
      } else if (err instanceof TypeError || err?.name === "TypeError") {
        fetchErrorCategory = "fetch_failed";
      } else {
        fetchErrorCategory = "unknown";
      }

      console.warn("[drive-service] drive-session 接続失敗:", err);
      return false;
    } finally {
      if (_driveSessionPromise === myPromise) {
        _driveSessionPromise = null;
      }
      const sessionReadyAfter = isDriveStreamSessionReady(token);
      const sessionTokenMatched = Boolean(_driveSessionToken && _driveSessionToken === token);
      const sessionExpiryRemainingMs = Math.max(0, _driveSessionExpiry - Date.now());
      const durationMs = Math.max(0, completedAt - startedAt);

      const record = {
        proxyRequestStartedAt: startedAt,
        proxyRequestCompletedAt: completedAt,
        proxyDurationMs: durationMs,
        proxyTimedOut: timedOut,
        proxyFetchErrorName: fetchErrorName,
        proxyFetchErrorCategory: fetchErrorCategory,
        proxyResponseOk: responseOk,
        proxyResponseCode: responseCode,
        proxyResponseBodyCode: responseBodyCode,
        sessionReadyBefore,
        sessionReadyAfter,
        sessionTokenMatched,
        sessionExpiryRemainingMs,
        configuredTimeoutMs,
      };

      _lastDriveSessionDiagnostic = record;
      _driveSessionDiagnoses.unshift(record);
      if (_driveSessionDiagnoses.length > MAX_SESSION_DIAGNOSES) {
        _driveSessionDiagnoses.length = MAX_SESSION_DIAGNOSES;
      }
    }
  })();
  _driveSessionPromise = myPromise;

  return myPromise;
}

/**
 * ストリーミングセッション Cookie を破棄
 */
export async function clearDriveStreamSession() {
  _driveSessionToken = null;
  _driveSessionExpiry = 0;
  _driveSessionCreatedAt = 0;
  _driveSessionPromise = null;
  if (typeof fetch === "undefined") return;
  try {
    await fetch("/api/drive-session", { method: "DELETE", credentials: "same-origin" });
  } catch (_) {}
}

/**
 * 同一オリジン Range 中継用ストリーミング URL を生成
 * ★ URL にアクセストークンを一切含めない（認証は HttpOnly Cookie 経由）
 * @param {string|object} fileIdOrTrack
 * @param {string} [extHint]
 * @returns {string|null}
 */
export function getDriveProxyStreamUrl(fileIdOrTrack, extHint = "flac") {
  if (!fileIdOrTrack) return null;
  const cleanId = resolveDriveFileId(fileIdOrTrack) || driveFileIdFromTrackId(fileIdOrTrack);
  if (!cleanId || cleanId === "undefined" || cleanId === "null") return null;
  const ext = (typeof fileIdOrTrack === "object" ? (fileIdOrTrack.format || fileIdOrTrack.extension) : null) || extHint || "flac";
  return `/api/drive-stream?fileId=${encodeURIComponent(cleanId)}&ext=${encodeURIComponent(ext)}`;
}

let _activeReconnectModalPromise = null;

/**
 * 未連携またはトークン有効期限切れの状態で Google Drive の曲を再生しようとした際、
 * 勝手に曲をスキップせず「その場で再連携」してそのまま再生を開始するためのモーダルを表示する。
 * @param {{ track?: object, reason?: string }} [opts]
 * @returns {Promise<string|null>} 再連携成功時は新しいアクセストークン、キャンセル時は null
 */
export async function promptDriveReconnectModal({
  track = null,
  reason = "",
  forceModal = false,
  title = null,
  bodyText = null,
} = {}) {
  if (!title && !bodyText && !forceModal) {
    clearDriveStreamSession().catch(() => {});
  }
  if (typeof document === "undefined") return Promise.resolve(null);
  if (_activeReconnectModalPromise) return _activeReconnectModalPromise;

  const pub = getPublic() || {};
  const savedClientId = pub.gdriveClientId || "";

  _activeReconnectModalPromise = new Promise((resolve) => {
    let settled = false;
    const closeCurrentModal = () => {
      try {
        const closeBtn = document.querySelector("#modal-root .modal-close");
        if (closeBtn) closeBtn.click();
      } catch {}
    };
    const finish = (tokenVal) => {
      if (settled) return;
      settled = true;
      _activeReconnectModalPromise = null;
      resolve(tokenVal || null);
    };

    const savedEmail = pub.gdriveUserEmail || pub.gdriveUserDisplayName || "";
    const trackTitle = (track && track.title) ? track.title : "Google Drive の曲";
    const modalTitle = title || "☁ Google Drive の再連携";
    const modalBodyIntro = bodyText || "Google Drive の認証有効期限が切れているか未連携のため、Google アカウントを選択してログインするとそのまま再生を開始します。";
    const redirectUri = (typeof window !== "undefined" && window.location) ? (window.location.origin + window.location.pathname) : "";
    const oauthState = savedClientId ? createDriveOAuthState() : "";
    const oauthDirectUrl = savedClientId ? `https://accounts.google.com/o/oauth2/v2/auth?client_id=${encodeURIComponent(savedClientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=token&scope=${encodeURIComponent("https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.file openid email profile")}&state=${encodeURIComponent(oauthState)}&prompt=select_account` : "";

    const container = document.createElement("div");
    container.className = "gdrive-reconnect-modal";
    container.style.cssText = "display:flex; flex-direction:column; gap:14px;";
    container.innerHTML = `
      <div style="padding:12px 14px; border-radius:10px; background:rgba(59,130,246,0.12); border:1px solid rgba(59,130,246,0.3); font-size:0.92rem; line-height:1.5;">
        <div style="font-weight:700; margin-bottom:4px;">🎵 「${escapeHtml(trackTitle)}」</div>
        <div class="muted" style="font-size:0.84rem;">
          ${escapeHtml(modalBodyIntro)}
          ${savedEmail ? `<br><span style="color:var(--accent, #60a5fa);">前回の連携アカウント: ${escapeHtml(savedEmail)}</span>` : ""}
        </div>
      </div>

      <button type="button" class="btn primary" id="gd-reconnect-now-btn" style="padding:14px 18px; font-size:1.05rem; font-weight:700; display:flex; align-items:center; justify-content:center; gap:8px; width:100%;">
        🔑 Driveへ再接続
      </button>

      ${oauthDirectUrl ? `
        <div style="margin-top:-4px; text-align:center;">
          <a href="${escapeAttr(oauthDirectUrl)}" class="btn" id="gd-reconnect-direct-link" style="display:flex; align-items:center; justify-content:center; gap:6px; font-size:0.86rem; text-decoration:none; padding:8px 12px; background:transparent; border:1px solid var(--border);">
            🌐 ポップアップが開かない場合はこちら（リダイレクトでアカウント選択）
          </a>
        </div>
      ` : ""}

      <details style="font-size:0.84rem; color:var(--fg-muted, #9ca3af);" ${!savedClientId ? "open" : ""}>
        <summary style="cursor:pointer; user-select:none; padding:4px 0;">詳細設定（Client ID / アクセストークン直接入力）</summary>
        <div style="display:flex; flex-direction:column; gap:10px; margin-top:10px; padding:10px; border-radius:8px; background:rgba(255,255,255,0.04);">
          <label style="display:flex; flex-direction:column; gap:4px;">
            <span>Google OAuth Client ID</span>
            <input type="text" id="gd-reconnect-client-id" class="input" placeholder="xxxx.apps.googleusercontent.com" value="${escapeAttr(savedClientId)}" style="width:100%;" />
          </label>
          <label style="display:flex; flex-direction:column; gap:4px;">
            <span>またはアクセストークンを直接貼り付け (任意)</span>
            <div style="display:flex; gap:6px;">
              <input type="password" id="gd-reconnect-manual-token" class="input" placeholder="ya29.a0..." style="flex:1;" />
              <button type="button" class="btn" id="gd-reconnect-manual-btn">適用して再生</button>
            </div>
          </label>
        </div>
      </details>

      <div id="gd-reconnect-status" style="font-size:0.84rem; min-height:1.2em; color:#f87171;"></div>
    `;

    openModal({
      title: modalTitle,
      body: container,
      actions: [
        {
          label: "診断情報をコピー",
          onClick: () => {
            if (typeof window !== "undefined" && typeof window.__getLastPlaybackDiagnostics === "function") {
              const diag = window.__getLastPlaybackDiagnostics();
              import("../player/audio-engine.js").then((mod) => {
                if (typeof mod.showDiagnosticsModal === "function") {
                  mod.showDiagnosticsModal(diag);
                }
              }).catch(() => {});
            }
          },
        },
        {
          label: "キャンセル",
          onClick: () => {
            finish(null);
          },
        },
      ],
    }).then(() => {
      finish(null);
    });

    const nowBtn = container.querySelector("#gd-reconnect-now-btn");
    const directLink = container.querySelector("#gd-reconnect-direct-link");
    const clientIdInput = container.querySelector("#gd-reconnect-client-id");
    const manualInput = container.querySelector("#gd-reconnect-manual-token");
    const manualBtn = container.querySelector("#gd-reconnect-manual-btn");
    const statusEl = container.querySelector("#gd-reconnect-status");

    if (directLink) {
      directLink.addEventListener("click", () => {
        if (typeof sessionStorage !== "undefined") {
          try {
            sessionStorage.setItem("music-player:pending-track", JSON.stringify({
              trackId: track?.id || null,
            }));
          } catch {}
        }
      });
    }

    if (nowBtn) {
      nowBtn.addEventListener("click", async () => {
        const cid = (clientIdInput && clientIdInput.value.trim()) || getPublic().gdriveClientId || "";
        if (!cid) {
          if (statusEl) statusEl.textContent = "Google OAuth Client ID を入力するか、アクセストークンを貼り付けてください。";
          if (clientIdInput) clientIdInput.focus();
          return;
        }
        setPublic({ gdriveClientId: cid });
        nowBtn.disabled = true;
        nowBtn.textContent = "⏳ アカウント選択画面を開いています…";
        try {
          const tok = await requestGisToken(cid);
          const latestPub = getPublic() || {};
          const accLabel = latestPub.gdriveUserEmail || latestPub.gdriveUserDisplayName || "OK";
          toast(`☁ Google Drive に接続しました (${accLabel})`, "ok");
          finish(tok);
          closeCurrentModal();
        } catch (err) {
          if (statusEl) statusEl.textContent = err?.message || "認証に失敗しました。";
          nowBtn.disabled = false;
          nowBtn.textContent = "🔑 Google アカウントでログイン（アカウントを選択）";
        }
      });
    }

    if (manualBtn) {
      manualBtn.addEventListener("click", async () => {
        const rawTok = manualInput ? manualInput.value.trim() : "";
        if (!rawTok) {
          if (statusEl) statusEl.textContent = "アクセストークンを入力してください。";
          return;
        }
        manualBtn.disabled = true;
        if (statusEl) statusEl.textContent = "";
        try {
          const check = await testConnection(rawTok);
          if (!check.ok) {
            if (statusEl) statusEl.textContent = check.error || "無効なトークンです";
            return;
          }
          const actualEmail = (check.user && check.user.emailAddress) ? check.user.emailAddress.trim() : "";
          const actualName = (check.user && check.user.displayName) ? check.user.displayName.trim() : "";
          const email = actualEmail || actualName || "";
          setPublic({ gdriveUserEmail: email, gdriveUserDisplayName: actualName });
          await setDriveToken(rawTok, { expiresIn: 3600, email, displayName: actualName });
          toast(`☁ Google Drive に再連携しました (${email || "OK"})`, "ok");
          finish(rawTok);
          closeCurrentModal();
        } finally {
          manualBtn.disabled = false;
        }
      });
    }
  });

  return _activeReconnectModalPromise;
}

/**
 * Google Drive から音源ファイルの先頭ヘッダ部分（maxBytes）のみを取得
 * FLAC や MP3 のメタデータ解析をフルダウンロードせず高速に行う（通信量・ストレージ節約）
 * @param {string} fileId
 * @param {number} [maxBytes=1572864] 1.5MB（高解像度カバーアートの欠損防止）
 * @param {number} [fullFileSize=0] ファイル全体のバイトサイズ（CBR MP3等の再生時間計算で0:39固定化を防ぐため）
 * @returns {Promise<Blob|null>}
 */
/**
 * ストリーム受信途中のチャンク群から FLAC メタデータブロック終端オフセットを検査する。
 * - 先頭4バイトが "fLaC" であれば、各メタデータブロックの 4B ヘッダ (isLast + type + 24bit length) を辿る
 * - isLast ビットが立った最終メタデータブロックの末尾まで受信済みなら、そのバイト長を返す
 * - まだ不足している / FLAC 以外 / 不正な場合は null を返す
 * @param {Uint8Array[]} chunks
 * @param {number} totalLoaded
 * @returns {number|null}
 */
export function detectFlacMetadataEndOffset(chunks, totalLoaded) {
  if (!Array.isArray(chunks) || totalLoaded < 8) return null;
  const readByteAt = (offset) => {
    let pos = 0;
    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i];
      if (offset < pos + c.length) return c[offset - pos];
      pos += c.length;
    }
    return -1;
  };
  // "fLaC" マジックチェック
  if (
    readByteAt(0) !== 0x66 ||
    readByteAt(1) !== 0x4c ||
    readByteAt(2) !== 0x61 ||
    readByteAt(3) !== 0x43
  ) {
    return null;
  }
  let p = 4;
  // 最大 64 ブロックまで安全に走査
  for (let blk = 0; blk < 64; blk++) {
    if (p + 4 > totalLoaded) return null;
    const b0 = readByteAt(p);
    const b1 = readByteAt(p + 1);
    const b2 = readByteAt(p + 2);
    const b3 = readByteAt(p + 3);
    if (b0 < 0 || b1 < 0 || b2 < 0 || b3 < 0) return null;
    const isLast = (b0 & 0x80) !== 0;
    const type = b0 & 0x7f;
    if (type === 127) return null; // 無効タイプ
    const len = (b1 << 16) | (b2 << 8) | b3;
    const end = p + 4 + len;
    if (isLast) {
      return totalLoaded >= end ? end : null;
    }
    p = end;
    if (p >= totalLoaded) return null;
  }
  return null;
}

export async function fetchDriveAudioHeader(fileId, maxBytes = 1572864, fullFileSize = 0) {
  let token = await getDriveToken();
  if (!token) return null;

  const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`;
  try {
    let res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Range: `bytes=0-${maxBytes - 1}`,
      },
    });

    if (res.status === 401) {
      const refreshed = await getDriveToken({ forceRefresh: true }).catch(() => null);
      if (refreshed) {
        token = refreshed;
        res = await fetch(url, {
          headers: {
            Authorization: `Bearer ${token}`,
            Range: `bytes=0-${maxBytes - 1}`,
          },
        });
      }
    }

    if (!res.ok && res.status !== 206) return null;

    writeImportDiag("header_response", {
      status: res.status,
      contentLength: res.headers.get("Content-Length") || "",
      contentType: res.headers.get("Content-Type") || "",
      hasBody: !!res.body,
    });

    // Content-Range: bytes 0-1572863/12345678 からファイル全体サイズを抽出
    let detectedTotalSize = Number(fullFileSize) || 0;
    try {
      const cr = res.headers && typeof res.headers.get === "function" ? res.headers.get("Content-Range") : null;
      if (cr) {
        const m = cr.match(/\/(\d+)\s*$/);
        if (m && m[1]) {
          const parsedTotal = parseInt(m[1], 10);
          if (parsedTotal > 0) detectedTotalSize = parsedTotal;
        }
      }
    } catch (_) {}

    let outBlob = null;
    if (res.body) {
      const reader = res.body.getReader();
      const chunks = [];
      let loaded = 0;
      let flacEarlyStopAt = null;
      while (loaded < maxBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        loaded += value.length;
        // FLAC は先頭メタデータブロック終端 (isLast) に到達した時点でタグ・ジャケット・duration が
        // 100% 揃うため、残り 1MB 以上の音声フレームを無駄にダウンロードせず即打ち切りする
        flacEarlyStopAt = detectFlacMetadataEndOffset(chunks, loaded);
        if (flacEarlyStopAt !== null) break;
      }
      try { await reader.cancel(); } catch {}
      writeImportDiag("header_read_done", { loaded, flacEarlyStopAt });
      const contentType = res.headers.get("Content-Type") || "audio/flac";
      outBlob = new Blob(chunks, { type: contentType });
    } else {
      // ストリーム読み取りが使えない環境で全体を読み込むと、巨大ファイルで
      // メモリ kill されうる。Content-Length が上限を大きく超える場合は取得を諦める。
      const cl = parseInt(res.headers.get("Content-Length") || "0", 10) || 0;
      if (cl > maxBytes * 2) {
        writeImportDiag("header_skip_no_stream", { contentLength: cl });
        return null;
      }
      outBlob = await res.blob();
    }

    if (outBlob) {
      // ★ 部分ヘッダであることをマークし、全体ファイルサイズを付与（parse-mp3 等で 1.5MB=0:39 と誤算出されるのを完全防止）
      outBlob._isPartialHeader = true;
      if (detectedTotalSize > 0) {
        outBlob._fullFileSize = detectedTotalSize;
      }
    }
    return outBlob;
  } catch (err) {
    console.warn("[drive-service] ヘッダ取得スキップ:", fileId, err);
    return null;
  }
}

/**
 * Google Drive のアルバム名として無効（プレースホルダーまたは boolean 変換ゴミ）か判定
 * @param {unknown} val
 * @returns {boolean}
 */
export function isInvalidDriveAlbum(val) {
  if (!val || typeof val !== "string") return true;
  const s = val.trim();
  if (!s) return true;
  const lower = s.toLowerCase();
  return (
    lower === "true" ||
    lower === "false" ||
    lower === "null" ||
    lower === "undefined" ||
    lower === "google drive" ||
    lower === "gdrive" ||
    lower === "root" ||
    lower === "music-player" ||
    s === "マイドライブ" ||
    s === "不明なアルバム" ||
    s === "不明アルバム"
  );
}

/**
 * 音源ファイル名および配置フォルダ名からメタデータを推測
 * 例:
 *  "01. YOASOBI - 夜に駆ける.flac" -> trackNo: "1", artist: "YOASOBI", title: "夜に駆ける"
 *  "YOASOBI - 夜に駆ける.mp3"     -> artist: "YOASOBI", title: "夜に駆ける"
 *  "10 - 曲名.mp3"                -> trackNo: "10", artist: "", title: "曲名"（※数字がartistになるバグを完全防止）
 *  "01 夜に駆ける.flac"           -> trackNo: "1", title: "夜に駆ける"
 * @param {string} filename
 * @param {string} [folderName=""]
 * @returns {{ title: string, artist: string, album: string, trackNo: string }}
 */
export function inferMetadataFromFileName(filename, folderName = "") {
  const base = stripExt(filename).trim();
  let trackNo = "";
  let artist = "";
  let title = base;
  const album = folderName && !isInvalidDriveAlbum(folderName) ? folderName.trim() : "";

  // 1. 先頭のトラック番号（例: "01. ", "01 - ", "10-", "01 ", "01_"）を抽出・分離
  let work = base;
  const trackMatch = work.match(/^\s*(\d{1,3})([\s._-]+|\s+)(.*)$/);
  if (trackMatch) {
    trackNo = String(parseInt(trackMatch[1], 10));
    work = (trackMatch[3] || "").trim();
  }

  // 2. parseArtistAndTitle によるインテリジェント分離
  const parsed = parseArtistAndTitle(work);
  if (parsed && parsed.artist && !isPlaceholderArtist(parsed.artist)) {
    artist = parsed.artist;
    title = parsed.title;
  } else if (work) {
    // 3. 残りの work から "Artist - Title" を抽出
    const dashMatch = work.match(/^([^-–—]+)\s*[-–—]\s*(.+)$/);
    if (dashMatch) {
      const part1 = dashMatch[1].trim();
      const part2 = dashMatch[2].trim();
      // part1 が数字のみ（例: "01" や "10" など）の場合はアーティスト名にしない
      if (/^\d+$/.test(part1)) {
        if (!trackNo) trackNo = String(parseInt(part1, 10));
        // part2 がさらに "Artist - Title" に分かれるか？
        const subDash = part2.match(/^([^-–—]+)\s*[-–—]\s*(.+)$/);
        if (subDash && !/^\d+$/.test(subDash[1].trim()) && !isPlaceholderArtist(subDash[1].trim())) {
          artist = subDash[1].trim();
          title = subDash[2].trim();
        } else {
          title = part2;
        }
      } else if (!isPlaceholderArtist(part1)) {
        artist = part1;
        title = part2;
      }
    } else {
      title = work;
    }
  }

  // 4. 最終安全ガード: artist が数字のみ、またはプレースホルダーの場合はアーティストにしない
  if (/^\d+$/.test(artist) || isPlaceholderArtist(artist)) {
    if (/^\d+$/.test(artist) && !trackNo) trackNo = String(parseInt(artist, 10));
    artist = "";
  }

  // 5. フォルダ名フォールバック: album が実在アーティスト名（プレースホルダー以外）の場合のみ考慮
  if (!artist && album && !isPlaceholderArtist(album)) {
    artist = album;
  }

  return {
    title: title || base || "(無題)",
    artist: artist || "",
    album: album || "",
    trackNo,
  };
}

/**
 * Drive ファイルからライブラリ保存用トラックオブジェクトを安全に生成
 * - 同一 Drive file ID の既存トラックが存在する場合は、ユーザーデータ（再生回数、お気に入り、評価、追加日時、手動編集メタデータ、キー変更、歌詞、メモ、カスタム画像）を完全に保持
 * - 別の Drive file ID の曲は、タイトルやアーティストが似ていても絶対に既存IDを奪わない
 * @param {object} params
 * @returns {object}
 */
export function buildDriveTrackRecord({
  file,
  existing = null,
  extractedMeta = null,
  inferred = null,
  folder = "",
  normResult = null,
  blob = null,
  isCached = false,
  importTarget = null,
  minUpdatedAt = 0,
}) {
  const trackId = trackIdFromDriveFileId(file.id);
  const isNumeric = (s) => typeof s === "string" && /^\d+$/.test(s.trim());

  // 1. タイトルの決定
  const validMetaTitle = extractedMeta && extractedMeta.title && extractedMeta.title !== "(無題)" && extractedMeta.title !== stripExt(file.name) ? extractedMeta.title : null;
  const validExistingTitle = existing && typeof existing.title === "string" && existing.title !== "(無題)" && existing.title !== "true" ? existing.title : null;
  const title =
    (existing && existing.userEdited && validExistingTitle ? validExistingTitle : null) ||
    validMetaTitle ||
    validExistingTitle ||
    (inferred && inferred.title) ||
    (extractedMeta && extractedMeta.title) ||
    stripExt(file.name) ||
    "(無題)";

  // 2. アーティストの決定
  const validExistingArtist = existing && typeof existing.artist === "string" && !isPlaceholderArtist(existing.artist) && !isNumeric(existing.artist) ? existing.artist : null;
  const validMetaArtist = extractedMeta && typeof extractedMeta.artist === "string" && !isPlaceholderArtist(extractedMeta.artist) && !isNumeric(extractedMeta.artist) ? extractedMeta.artist : null;
  const validInferredArtist = inferred && inferred.artist && !isPlaceholderArtist(inferred.artist) && !isNumeric(inferred.artist) ? inferred.artist : null;
  const fallbackParsed = parseArtistAndTitle(file.name);
  const validParsedArtist = fallbackParsed && fallbackParsed.artist && !isPlaceholderArtist(fallbackParsed.artist) && !isNumeric(fallbackParsed.artist) ? fallbackParsed.artist : null;

  const artist =
    (existing && existing.userEdited && validExistingArtist ? validExistingArtist : null) ||
    validMetaArtist ||
    validExistingArtist ||
    validInferredArtist ||
    validParsedArtist ||
    "(不明アーティスト)";

  // 3. アルバム & アルバムアーティストの決定（明示的 importTarget / 優先順位監査）
  const validTargetAlbum = importTarget && typeof importTarget.album === "string" && importTarget.album.trim() ? importTarget.album.trim() : null;
  const validTargetAlbumArtist = importTarget && importTarget.albumArtist != null ? String(importTarget.albumArtist).trim() : null;
  const targetOnlyIfMissing = Boolean(importTarget && importTarget.onlyIfMissingAlbum);

  const validExistingAlbum = existing && typeof existing.album === "string" && !isInvalidDriveAlbum(existing.album) ? existing.album : null;
  const validMetaAlbum = extractedMeta && typeof extractedMeta.album === "string" && !isInvalidDriveAlbum(extractedMeta.album) ? extractedMeta.album : null;
  const validFolderAlbum = folder && !isInvalidDriveAlbum(folder) ? folder : null;
  const validInferredAlbum = inferred && inferred.album && !isInvalidDriveAlbum(inferred.album) ? inferred.album : null;

  let album = "";
  let albumArtist = "";
  let albumDecisionSource = "fallback";
  let importTargetMismatch = null;

  if (existing && existing.userEdited) {
    // 既存曲かつ手動編集済み: ユーザー編集値を最優先保護（importTarget による無条件上書きを防止）
    album = validExistingAlbum || "Google Drive";
    albumArtist = existing.albumArtist != null ? existing.albumArtist : "";
    albumDecisionSource = "user_edited";
    if (validTargetAlbum && (validTargetAlbum !== album || (validTargetAlbumArtist != null && validTargetAlbumArtist !== albumArtist))) {
      importTargetMismatch = {
        targetAlbum: validTargetAlbum,
        targetAlbumArtist: validTargetAlbumArtist,
        preservedAlbum: album,
        preservedAlbumArtist: albumArtist,
      };
    }
  } else if (validTargetAlbum && !targetOnlyIfMissing) {
    // 明示的強制 importTarget (新規曲、または既存曲で userEdited: false)
    album = validTargetAlbum;
    albumArtist = (validTargetAlbumArtist != null && validTargetAlbumArtist !== "")
      ? validTargetAlbumArtist
      : ((existing && existing.albumArtist) || "");
    albumDecisionSource = "import_target";
  } else if (validMetaAlbum) {
    // 埋め込みタグ（元のアルバム情報を最優先保護）
    album = validMetaAlbum;
    const rawMetaAA = extractedMeta && typeof extractedMeta.albumArtist === "string" ? extractedMeta.albumArtist.trim() : "";
    const validMetaAlbumArtist = rawMetaAA && !isPlaceholderArtist(rawMetaAA) && !isNumeric(rawMetaAA) ? rawMetaAA : "";
    const albumChangedFromExisting = Boolean(validExistingAlbum && validExistingAlbum !== validMetaAlbum);
    albumArtist = validMetaAlbumArtist
      || (albumChangedFromExisting ? (validMetaArtist || "") : ((existing && existing.albumArtist) || ""));
    albumDecisionSource = "embedded_tag";
  } else if (existing && validExistingAlbum) {
    // 既存レコード（同一 file ID の過去の保存値）
    album = validExistingAlbum;
    albumArtist = (existing && existing.albumArtist) || "";
    albumDecisionSource = "existing_record";
  } else if (validFolderAlbum) {
    // 親フォルダ名
    album = validFolderAlbum;
    albumArtist = (existing && existing.albumArtist) || "";
    albumDecisionSource = "parent_folder";
  } else if (validInferredAlbum) {
    // ファイル名推測
    album = validInferredAlbum;
    albumArtist = (existing && existing.albumArtist) || "";
    albumDecisionSource = "filename_inference";
  } else if (validTargetAlbum && targetOnlyIfMissing) {
    // 安全モード: 埋め込みタグ・既存アルバム・フォルダ名のいずれも無い未分類曲のみ追加先アルバムへ配置
    album = validTargetAlbum;
    albumArtist = validTargetAlbumArtist != null ? validTargetAlbumArtist : "";
    albumDecisionSource = "import_target_fallback";
  } else {
    // フォールバック
    album = "Google Drive";
    albumArtist = (existing && existing.albumArtist) || "";
    albumDecisionSource = "fallback";
  }

  // 4. その他メタデータ（ユーザー編集時は既存優先）
  const year = (existing && existing.userEdited && existing.year != null ? existing.year : null) ||
    (extractedMeta && extractedMeta.year) ||
    (existing && existing.year) ||
    "";
  const genre = (existing && existing.userEdited && existing.genre != null ? existing.genre : null) ||
    (extractedMeta && extractedMeta.genre) ||
    (existing && existing.genre) ||
    "";
  const trackNo = (existing && existing.userEdited && existing.trackNo != null ? existing.trackNo : null) ||
    (extractedMeta && extractedMeta.trackNo) ||
    (existing && existing.trackNo) ||
    (inferred && inferred.trackNo) ||
    "";
  const discNo = (existing && existing.userEdited && existing.discNo != null ? existing.discNo : null) ||
    (extractedMeta && extractedMeta.discNo) ||
    (existing && existing.discNo) ||
    "";
  const duration = (normResult && normResult.duration) ||
    (extractedMeta && extractedMeta.duration) ||
    (existing && existing.duration) ||
    0;

  // 5. フォーマット・MIME
  const format = normResult ? "mp3" : ((extractedMeta && extractedMeta.format) || formatFromName(file.name) || "unknown");
  const mime = normResult ? "audio/mp3" : ((extractedMeta && extractedMeta.mime) || file.mimeType || mimeFromName(file.name));

  // 6. アートワーク（手動変更済み、または明示削除済みの場合はそれを厳格に保護）
  const hasUserArtwork = Boolean(
    existing &&
    (existing.artworkUpdatedAt ||
      existing._noEmbeddedArt ||
      (existing.userEdited && (existing.artworkDataUrl || existing.artworkBlob)))
  );
  const artworkBlob = hasUserArtwork
    ? (existing.artworkBlob || null)
    : ((extractedMeta && extractedMeta.artworkBlob) || (existing && existing.artworkBlob) || null);
  const artworkDataUrl = hasUserArtwork
    ? (existing.artworkDataUrl || "")
    : ((extractedMeta && extractedMeta.artworkDataUrl) || (existing && existing.artworkDataUrl) || "");
  const _noEmbeddedArt = hasUserArtwork
    ? Boolean(existing._noEmbeddedArt)
    : false;
  const artworkUpdatedAt = hasUserArtwork
    ? existing.artworkUpdatedAt
    : undefined;

  // 7. トラックレコードの組み立て
  // 実体変更の検知 (サイズまたは更新日時の相違)
  const remoteSize = parseInt(file.size, 10) || 0;
  const existingSize = existing ? (existing.fileSize || 0) : 0;
  const sizeChanged = Boolean(remoteSize && existingSize && remoteSize !== existingSize);
  const remoteMod = file.modifiedTime || "";
  const existingMod = existing ? (existing.driveModifiedTime || "") : "";
  const modChanged = Boolean(remoteMod && existingMod && remoteMod !== existingMod);
  const fileContentChanged = sizeChanged || modChanged;

  // 以前のキャッシュを安全に引き継げるのは「実体変更がない場合」のみ
  const retainExistingCache = Boolean(existing && existing.cached && !fileContentChanged);
  const cached = Boolean(isCached || retainExistingCache);

  const nowTs = Date.now();
  const addedAt = existing ? (existing.addedAt || nowTs) : nowTs;
  const updatedAt = Math.max(
    minUpdatedAt || nowTs,
    (existing && existing.updatedAt) || 0,
    addedAt
  );

  const track = {
    id: trackId,
    title,
    artist,
    album,
    albumArtist,
    year,
    genre,
    trackNo,
    discNo,
    duration,
    mime,
    format,
    addedAt,
    updatedAt,
    playCount: existing ? (existing.playCount || 0) : 0,
    lastPlayedAt: existing ? (existing.lastPlayedAt || 0) : 0,
    enabled: existing ? (existing.enabled !== false) : true,
    loved: existing ? Boolean(existing.loved) : false,
    fileSize: (blob && blob.size) || parseInt(file.size, 10) || (existing && existing.fileSize) || 0,
    originalName: file.name,
    artworkBlob,
    artworkDataUrl,
    _noEmbeddedArt,
    source: "gdrive",
    driveFileId: file.id,
    cached,
  };

  if (artworkUpdatedAt) track.artworkUpdatedAt = artworkUpdatedAt;
  if (existing && existing.rating != null) track.rating = existing.rating;
  if (existing && existing.memo != null) track.memo = existing.memo;
  if (existing && existing.keyShift != null) track.keyShift = existing.keyShift;
  if (existing && typeof existing.order === "number") track.order = existing.order;
  if (existing && existing.lyrics) {
    track.lyrics = existing.lyrics;
  } else if (extractedMeta && extractedMeta.lyrics) {
    track.lyrics = extractedMeta.lyrics;
  }
  if (existing && existing.userEdited) {
    track.userEdited = true;
  }
  if (file.modifiedTime) {
    track.driveModifiedTime = file.modifiedTime;
  } else if (existing && existing.driveModifiedTime) {
    track.driveModifiedTime = existing.driveModifiedTime;
  }

  if (normResult) {
    track.normalized = true;
    track.normalizedGainDb = normResult.gainDb;
    track.normalizedAt = Date.now();
    track.originalRmsDb = normResult.sourceLoudness?.rmsDb;
    track.originalPeakDb = normResult.sourceLoudness?.peakDb;
    track.normalizedRmsDb = normResult.finalRmsDb;
    track.normalizedPeakDb = normResult.finalPeakDb;
  } else if (existing && existing.normalized) {
    track.normalized = existing.normalized;
    track.normalizedGainDb = existing.normalizedGainDb;
    track.normalizedAt = existing.normalizedAt;
    track.originalRmsDb = existing.originalRmsDb;
    track.originalPeakDb = existing.originalPeakDb;
    track.normalizedRmsDb = existing.normalizedRmsDb;
    track.normalizedPeakDb = existing.normalizedPeakDb;
  }

  // 8. アルバム分類診断情報の構築（機密情報を除外）
  const driveFileIdSuffix = file && file.id ? String(file.id).slice(-6) : "";
  const diagnosis = {
    fileName: file?.name || "",
    driveFileIdSuffix,
    embeddedAlbum: extractedMeta?.album || null,
    embeddedAlbumArtist: extractedMeta?.albumArtist || null,
    existingAlbum: existing?.album || null,
    existingAlbumArtist: existing?.albumArtist || null,
    existingUserEdited: Boolean(existing?.userEdited),
    inferredAlbum: inferred?.album || null,
    parentFolderName: folder || null,
    selectedTargetAlbum: validTargetAlbum,
    selectedTargetAlbumArtist: validTargetAlbumArtist,
    albumDecisionSource,
    normalizedAlbumKey: getAlbumKey(track),
    finalAlbumGroupKey: getAlbumKey(track),
    finalAlbum: track.album,
    finalAlbumArtist: getAlbumArtist(track),
  };
  if (importTargetMismatch) {
    diagnosis.importTargetMismatch = importTargetMismatch;
  }
  track._importDiagnosis = diagnosis;

  return track;
}

/**
 * 選択した Drive ファイル群を IndexedDB ライブラリにインポート
 * - サポート確認済み形式のみインポートし、未対応形式は除外して failures に記録
 * - 同一 Drive file ID の既存曲がある場合はユーザー設定（再生回数、お気に入り、評価、歌詞、キー変更、カスタム画像等）を完全保持
 * - 削除済みアイテム (Tombstone) をユーザーが明示的に再インポートした場合は Tombstone を安全に解除
 * - 詳細な構造化戻り値 { selected, discovered, attempted, added, updated, skippedSameFile, restored, failed, unsupported, tombstoned, partialFolders, failures } を返却
 * @param {Array<object>} driveFiles
 * @param {{ cacheBlobs?: boolean, normalizeAudio?: boolean, defaultAlbumName?: string, onProgress?: (current: number, total: number, file: object) => void }} [opts]
 * @returns {Promise<{ selected: number, discovered: number, attempted: number, added: number, updated: number, skippedSameFile: number, restored: number, failed: number, unsupported: number, tombstoned: number, partialFolders: number, failures: Array<object> }>}
 */
// 取り込みの直列化: 2フォルダ同時に開始されても並行実行せず、順番に処理する。
// フォルダ探索も同じキューに入れる（探索と取り込みが重なると落ちる事象が
// 実機で確認されたため。2026-12-29 stage=folder_explore）。
let _importChain = Promise.resolve();
let _importBusyCount = 0;

export function queueDriveImportOperation(fn) {
  _importBusyCount++;
  const run = _importChain.then(async () => {
    try {
      // 端末間同期が先に始まっていたら、終わるまで取り込みを開始しない
      const waitStart = Date.now();
      while (isSyncRunning() && Date.now() - waitStart < 90000) {
        writeImportDiag("waiting_sync");
        await new Promise((r) => setTimeout(r, 400));
      }
      return await fn();
    } finally {
      _importBusyCount--;
    }
  });
  _importChain = run.catch(() => {});
  return run;
}

export function isDriveImportBusy() {
  return _importBusyCount > 0;
}

export function importDriveFilesToLibrary(driveFiles, options = {}) {
  return queueDriveImportOperation(() => importDriveFilesToLibraryInner(driveFiles, options));
}

async function importDriveFilesToLibraryInner(driveFiles, { cacheBlobs = false, normalizeAudio = false, defaultAlbumName = "", importTarget = null, onProgress } = {}) {
  writeImportDiag("import_start", {
    total: Array.isArray(driveFiles) ? driveFiles.length : 0,
    cacheBlobs: !!cacheBlobs,
    normalizeAudio: !!normalizeAudio,
  });
  let added = 0;
  let updated = 0;
  let restored = 0;
  let failed = 0;
  let unsupported = 0;
  let tombstoned = 0;
  const skippedSameFile = 0;
  let attempted = 0;
  const failures = [];
  const selected = Array.isArray(driveFiles) ? driveFiles.length : 0;
  const discovered = selected;
  let partialFolders = 0;

  const allExistingTracks = await getAllTracksCached().catch(() => []);
  const existingByIdMap = new Map();
  const existingByDriveIdMap = new Map();
  for (const t of allExistingTracks) {
    if (t && t.id) existingByIdMap.set(t.id, t);
    if (t && t.driveFileId) {
      // 別ファイルIDの gd-* レコード（過去バグ等で driveFileId が食い違ったもの）を別曲へ紐付けない
      const isOtherGdTrack = typeof t.id === "string" && t.id.startsWith("gd-") && t.id !== trackIdFromDriveFileId(t.driveFileId);
      if (!isOtherGdTrack) {
        existingByDriveIdMap.set(t.driveFileId, t);
      }
    }
  }

  const shouldFetchBlob = cacheBlobs || normalizeAudio;

  if (!shouldFetchBlob && driveFiles.length > 0) {
    // 高速パス（通常 Drive 取り込み）:
    // - FLAC 等は detectFlacMetadataEndOffset によりメタデータ終端で即打ち切り
    // - 最大 3 並列バッチでヘッダ取得＋メタデータ解析し、bulkPutTracks で単一 IDB トランザクション保存
    // - 変更なし＆完全メタデータ済みの既存曲は不要なヘッダ再ダウンロードをスキップ
    const HEADER_BATCH_SIZE = 3;
    let processedCount = 0;

    for (let batchStart = 0; batchStart < driveFiles.length; batchStart += HEADER_BATCH_SIZE) {
      const batchFiles = driveFiles.slice(batchStart, batchStart + HEADER_BATCH_SIZE);
      const batchPrepared = await Promise.all(batchFiles.map(async (file, offset) => {
        const idx = batchStart + offset;
        writeImportDiag("file_start", {
          index: idx + 1,
          total: driveFiles.length,
          name: file?.name || "",
          mimeType: file?.mimeType || "",
          size: file?.size || "",
        });

        if (!isSupportedDriveAudioFile(file)) {
          return { kind: "unsupported", file };
        }

        try {
          const trackId = trackIdFromDriveFileId(file.id);
          const existing = existingByIdMap.get(trackId) || existingByDriveIdMap.get(file.id) || (await getTrack(trackId).catch(() => null));
          const isExisting = Boolean(existing);

          const remoteSize = parseInt(file.size, 10) || 0;
          const existingSize = existing ? (existing.fileSize || 0) : 0;
          const sizeChanged = Boolean(remoteSize && existingSize && remoteSize !== existingSize);
          const remoteMod = file.modifiedTime || "";
          const existingMod = existing ? (existing.driveModifiedTime || "") : "";
          const modChanged = Boolean(remoteMod && existingMod && remoteMod !== existingMod);
          const fileContentChanged = sizeChanged || modChanged;

          const tombDeletedAt = getTombstoneDeletedAt(trackId, "track");
          const wasTombstoned = tombDeletedAt > 0 || isTombstoned(trackId, 0, "track");
          const minUpdatedAt = wasTombstoned ? Math.max(Date.now(), tombDeletedAt + 1000) : Date.now();

          const folder = file.folderName || defaultAlbumName || "";
          const inferred = inferMetadataFromFileName(file.name, folder);

          // 変更なしの既存曲で既に十分なメタデータ（duration / album / artwork 判定済み）がある場合は
          // ネットワークからのヘッダ再ダウンロードをスキップして高速化
          const hasCompleteExistingMeta = Boolean(
            existing &&
            !fileContentChanged &&
            existing.duration > 0 &&
            !isSuspectPartialHeaderDuration(existing) &&
            existing.album &&
            !isInvalidDriveAlbum(existing.album) &&
            (existing.artworkDataUrl || existing.artworkBlob || existing._noEmbeddedArt)
          );

          let extractedMeta = null;
          if (!hasCompleteExistingMeta) {
            try {
              writeImportDiag("header_fetch", { name: file.name });
              const headerBlob = await fetchDriveAudioHeader(file.id, 1572864, remoteSize);
              if (headerBlob && headerBlob.size > 0) {
                writeImportDiag("metadata", { name: file.name, blobSize: headerBlob.size });
                extractedMeta = await extractMetadata(headerBlob, file.name);
                writeImportDiag("metadata_done", {
                  name: file.name,
                  hasArtwork: !!(extractedMeta && extractedMeta.artworkBlob),
                  artworkSize: (extractedMeta && extractedMeta.artworkBlob && extractedMeta.artworkBlob.size) || 0,
                });
              }
            } catch (e) {
              console.warn("[drive-service] 先頭ヘッダメタデータ抽出失敗、推測へフォールバック:", file.name, e);
            }
          }

          const track = buildDriveTrackRecord({
            file,
            existing,
            extractedMeta,
            inferred,
            folder,
            normResult: null,
            blob: null,
            isCached: false,
            importTarget,
            minUpdatedAt,
          });

          if (fileContentChanged && existing && existing.cached) {
            await deleteCachedBlob(track.id).catch((delErr) => {
              console.warn("[drive-service] 古いBlobキャッシュ削除失敗:", delErr);
            });
          }

          return {
            kind: "ready",
            file,
            track,
            trackId,
            isExisting,
            wasTombstoned,
          };
        } catch (e) {
          return { kind: "error", file, error: e };
        }
      }));

      // 準備できたレコードを一括 IDB 保存（トランザクション回数を 1/3 に圧縮）
      const readyItems = [];
      for (const item of batchPrepared) {
        processedCount++;
        if (typeof onProgress === "function") {
          onProgress(processedCount, driveFiles.length, item.file);
        }
        if (item.kind === "unsupported") {
          unsupported++;
          failures.push({
            name: item.file?.name || "unknown",
            stage: "format_check",
            errorCode: "UNSUPPORTED_FORMAT",
            message: `非対応または未確認の音声形式です (${item.file?.mimeType || getFileExtension(item.file?.name)})`,
          });
          continue;
        }
        attempted++;
        if (item.kind === "error") {
          console.warn("[drive-service] インポート失敗:", item.file?.name, item.error);
          failed++;
          const safeErr = sanitizeDriveSafeError(item.error, {
            folderName: item.file?.folderName || defaultAlbumName || "",
            folderId: item.file?.id || "",
            stage: "import",
          });
          failures.push({
            name: item.file?.name || "unknown",
            stage: safeErr.stage,
            errorCode: safeErr.errorCode,
            message: safeErr.message,
          });
          continue;
        }
        if (item.wasTombstoned) {
          tombstoned++;
        }
        readyItems.push(item);
      }

      if (readyItems.length > 0) {
        writeImportDiag("put_track", {
          name: readyItems[readyItems.length - 1].file?.name || "",
          batchCount: readyItems.length,
          cached: false,
        });
        let batchSaved = false;
        try {
          await bulkPutTracks(readyItems.map((it) => ({ track: it.track, blob: null })));
          batchSaved = true;
        } catch (batchErr) {
          console.warn("[drive-service] bulkPutTracks 失敗、個別保存へフォールバック:", batchErr);
        }

        for (const it of readyItems) {
          if (!batchSaved) {
            try {
              await putTrack(it.track, null);
            } catch (singleErr) {
              console.warn("[drive-service] 個別 putTrack 失敗:", it.file?.name, singleErr);
              failed++;
              const safeErr = sanitizeDriveSafeError(singleErr, {
                folderName: it.file?.folderName || defaultAlbumName || "",
                folderId: it.file?.id || "",
                stage: "import",
              });
              failures.push({
                name: it.file?.name || "unknown",
                stage: safeErr.stage,
                errorCode: safeErr.errorCode,
                message: safeErr.message,
              });
              continue;
            }
          }

          if (it.wasTombstoned) {
            const didRemove = removeTombstone(it.trackId, "track");
            if (didRemove) {
              restored++;
            } else {
              console.warn(`[drive-service] ⚠️ 曲 ${it.trackId} の Tombstone 解除に失敗しました`);
              failures.push({
                name: it.file?.name || "unknown",
                stage: "tombstone_restore",
                errorCode: "TOMBSTONE_REMOVE_FAILED",
                message: "トラック保存後のTombstone解除に失敗しました。次回同期で再削除される恐れがあります",
              });
            }
          }

          if (it.track._importDiagnosis) {
            _importAlbumDiagnoses.push(it.track._importDiagnosis);
            if (_importAlbumDiagnoses.length > MAX_DIAGNOSES) {
              _importAlbumDiagnoses.shift();
            }
          }

          existingByIdMap.set(it.track.id, it.track);
          existingByDriveIdMap.set(it.file.id, it.track);
          if (it.isExisting) {
            updated++;
          } else {
            added++;
          }
        }
      }

      // バッチ間にイベントループへ譲る
      await new Promise((r) => setTimeout(r, 0));
    }

    writeImportDiag("import_done", { added, updated, failed });
    return {
      selected,
      discovered,
      attempted,
      added,
      updated,
      skippedSameFile,
      restored,
      failed,
      unsupported,
      tombstoned,
      partialFolders,
      failures,
      diagnoses: [..._importAlbumDiagnoses],
      importTarget: importTarget || null,
    };
  }

  for (let i = 0; i < driveFiles.length; i++) {
    const file = driveFiles[i];
    writeImportDiag("file_start", {
      index: i + 1,
      total: driveFiles.length,
      name: file?.name || "",
      mimeType: file?.mimeType || "",
      size: file?.size || "",
    });
    if (typeof onProgress === "function") {
      onProgress(i + 1, driveFiles.length, file);
    }

    // 1. サポート音声形式チェック (形式外は attempted に含めず unsupported として除外)
    if (!isSupportedDriveAudioFile(file)) {
      unsupported++;
      failures.push({
        name: file?.name || "unknown",
        stage: "format_check",
        errorCode: "UNSUPPORTED_FORMAT",
        message: `非対応または未確認の音声形式です (${file?.mimeType || getFileExtension(file?.name)})`,
      });
      continue;
    }

    // 実際に保存処理へ進む件数をカウント (attempted)
    attempted++;

    try {
      const trackId = trackIdFromDriveFileId(file.id);
      // 同一 Drive file ID の既存レコードのみを引き継ぐ（別ファイルIDの曲は絶対に引き継がない！）
      let existing = existingByIdMap.get(trackId) || existingByDriveIdMap.get(file.id) || (await getTrack(trackId).catch(() => null));
      const isExisting = Boolean(existing);

      // 実体変更の検知
      const remoteSize = parseInt(file.size, 10) || 0;
      const existingSize = existing ? (existing.fileSize || 0) : 0;
      const sizeChanged = Boolean(remoteSize && existingSize && remoteSize !== existingSize);
      const remoteMod = file.modifiedTime || "";
      const existingMod = existing ? (existing.driveModifiedTime || "") : "";
      const modChanged = Boolean(remoteMod && existingMod && remoteMod !== existingMod);
      const fileContentChanged = sizeChanged || modChanged;

      // Tombstone の事前検知（※この時点では解除しない！putTrack 成功後にのみ解除する）
      const tombDeletedAt = getTombstoneDeletedAt(trackId, "track");
      const wasTombstoned = tombDeletedAt > 0 || isTombstoned(trackId, 0, "track");
      if (wasTombstoned) {
        tombstoned++;
      }
      // 再インポート曲が他端末の古い Tombstone で再削除されないよう、削除時刻より新しい updatedAt を保証
      const minUpdatedAt = wasTombstoned ? Math.max(Date.now(), tombDeletedAt + 1000) : Date.now();

      const folder = file.folderName || defaultAlbumName || "";
      const inferred = inferMetadataFromFileName(file.name, folder);

      if (shouldFetchBlob) {
        writeImportDiag("blob_fetch", { name: file.name });
        // Blob をダウンロードして完全メタデータを抽出
        let blob = await fetchDriveAudioBlob(file.id);
        let normResult = null;
        if (normalizeAudio) {
          if (typeof onProgress === "function") {
            onProgress(i + 1, driveFiles.length, { ...file, name: `${file.name} (🔊 音量ノーマライズ中…)` });
          }
          try {
            const pub = getPublic();
            const ref = pub.normalizeReferenceTrack;
            const targetRmsDb = (ref && typeof ref.rmsDb === "number")
              ? ref.rmsDb
              : (typeof pub.normalizeTargetRms === "number" ? pub.normalizeTargetRms : -14.0);
            normResult = await processAudioNormalization(blob, {
              track: { ...file, title: inferred.title, artist: inferred.artist, album: folder },
              targetRmsDb,
            });
            if (normResult && (normResult.normalizedBlob || normResult.blob)) {
              blob = normResult.normalizedBlob || normResult.blob;
            }
          } catch (normErr) {
            console.warn("[drive-service] 音量ノーマライズ失敗、元音源を使用します:", normErr);
          }
        }

        writeImportDiag("metadata", { name: file.name, blobSize: blob?.size || 0 });
        const meta = await extractMetadata(blob, file.name);
        let duration = meta.duration;
        if ((!duration || duration <= 0) && typeof document !== "undefined") {
          duration = await readDurationViaAudio(blob);
        }
        if (duration > 0 && (!meta.duration || meta.duration <= 0)) {
          meta.duration = duration;
        }

        const track = buildDriveTrackRecord({
          file,
          existing,
          extractedMeta: meta,
          inferred,
          folder,
          normResult,
          blob,
          isCached: true,
          importTarget,
          minUpdatedAt,
        });

        // 3. putTrack 実行
        writeImportDiag("put_track", { name: file.name, cached: true });
        await putTrack(track, blob);

        // 4. putTrack 成功確認後にのみ同一 track ID の Tombstone を安全に解除
        if (wasTombstoned) {
          const didRemove = removeTombstone(trackId, "track");
          if (didRemove) {
            restored++;
          } else {
            console.warn(`[drive-service] ⚠️ 曲 ${trackId} の Tombstone 解除に失敗しました`);
            failures.push({
              name: file?.name || "unknown",
              stage: "tombstone_restore",
              errorCode: "TOMBSTONE_REMOVE_FAILED",
              message: "トラック保存後のTombstone解除に失敗しました。次回同期で再削除される恐れがあります",
            });
          }
        }

        if (track._importDiagnosis) {
          _importAlbumDiagnoses.push(track._importDiagnosis);
          if (_importAlbumDiagnoses.length > MAX_DIAGNOSES) {
            _importAlbumDiagnoses.shift();
          }
        }

        existingByIdMap.set(track.id, track);
        existingByDriveIdMap.set(file.id, track);
        if (isExisting) {
          updated++;
        } else {
          added++;
        }
      }
    } catch (e) {
      console.warn("[drive-service] インポート失敗:", file?.name, e);
      failed++;
      const safeErr = sanitizeDriveSafeError(e, {
        folderName: file?.folderName || defaultAlbumName || "",
        folderId: file?.id || "",
        stage: "import",
      });
      failures.push({
        name: file?.name || "unknown",
        stage: safeErr.stage,
        errorCode: safeErr.errorCode,
        message: safeErr.message,
      });
    }

    // イベントループに譲る
    await new Promise((r) => setTimeout(r, 0));
  }

  writeImportDiag("import_done", { added, updated, failed });
  return {
    selected,
    discovered,
    attempted,
    added,
    updated,
    skippedSameFile,
    restored,
    failed,
    unsupported,
    tombstoned,
    partialFolders,
    failures,
    diagnoses: [..._importAlbumDiagnoses],
    importTarget: importTarget || null,
  };
}

/**
 * Google Drive ファイルの親フォルダ名からアルバム名候補を取得する（Disc 1 / CD 2 サブフォルダは1階層上を参照）。
 * folderCache により同一フォルダの重複 API 呼び出しを抑制する。
 * @param {string} fileId
 * @param {Map<string, { name: string, parents: string[] }|null>} folderCache
 * @param {string} token
 * @returns {Promise<{ album: string, fileName: string }>}
 */
async function fetchDriveFileParentAlbum(fileId, folderCache, token) {
  if (!fileId || !token) return { album: "", fileName: "" };
  const fetchMeta = async (id) => {
    const safeId = assertValidDriveFolderId(id);
    const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(safeId)}?fields=id,name,parents`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) return null;
    return await res.json().catch(() => null);
  };
  try {
    const fileInfo = await fetchMeta(fileId);
    if (!fileInfo) return { album: "", fileName: "" };
    const fileName = fileInfo.name || "";
    const parentId = Array.isArray(fileInfo.parents) && fileInfo.parents.length > 0 ? fileInfo.parents[0] : "";
    if (!parentId) return { album: "", fileName };

    let parentInfo = folderCache.get(parentId);
    if (parentInfo === undefined) {
      parentInfo = await fetchMeta(parentId);
      folderCache.set(parentId, parentInfo || null);
    }
    if (!parentInfo || !parentInfo.name) return { album: "", fileName };

    let candidateName = String(parentInfo.name).trim();
    if (/^(?:disc|cd|disk)\s*0*\d+$/i.test(candidateName)) {
      const grandParentId = Array.isArray(parentInfo.parents) && parentInfo.parents.length > 0 ? parentInfo.parents[0] : "";
      if (grandParentId) {
        let gpInfo = folderCache.get(grandParentId);
        if (gpInfo === undefined) {
          gpInfo = await fetchMeta(grandParentId);
          folderCache.set(grandParentId, gpInfo || null);
        }
        if (gpInfo && gpInfo.name && !isInvalidDriveAlbum(gpInfo.name)) {
          candidateName = String(gpInfo.name).trim();
        }
      }
    }

    const album = !isInvalidDriveAlbum(candidateName) ? candidateName : "";
    return { album, fileName };
  } catch {
    return { album: "", fileName: "" };
  }
}

/**
 * 混ざってしまったアルバム分類を、音源本体の埋め込みタグ（FLAC/MP3/M4A 等）および
 * Google Drive の元の親フォルダ構造から安全に元のアルバムへ戻す非破壊修復ツール。
 *
 * - 曲を一切削除しない（プレイリスト・再生回数・お気に入り・メモ・歌詞・キー設定・アートワークを全保護）
 * - 過去バグで id (`gd-XXX`) と `driveFileId` が食い違ったレコードも自動修復
 * - 修復した曲は `updatedAt = Date.now()` で更新されるため、次回同期で他端末にも正しいアルバムが反映される
 *
 * @param {Array<object>} tracks
 * @param {{ onProgress?: (current: number, total: number, track: object) => void }} [opts]
 * @returns {Promise<{ scanned: number, repaired: number, driveIdRepaired: number, unchanged: number, failed: number, movedDetails: Array<{ id: string, title: string, fromAlbum: string, toAlbum: string }> }>}
 */
export async function repairTracksAlbumPlacement(tracks, { onProgress = null } = {}) {
  const list = Array.isArray(tracks) ? tracks.filter((t) => t && t.id) : [];
  const total = list.length;
  let scanned = 0;
  let repaired = 0;
  let driveIdRepaired = 0;
  let unchanged = 0;
  let failed = 0;
  const movedDetails = [];

  const folderCache = new Map();
  let driveToken = null;
  const hasAnyDrive = list.some((t) => isDriveTrack(t));
  if (hasAnyDrive) {
    try {
      driveToken = await getDriveToken();
    } catch {}
  }

  const isNumeric = (s) => typeof s === "string" && /^\d+$/.test(s.trim());
  const cleanStr = (v) => (typeof v === "string" ? v.trim() : "");

  for (let i = 0; i < list.length; i++) {
    const track = list[i];
    scanned++;
    if (typeof onProgress === "function") {
      try { onProgress(i + 1, total, track); } catch {}
    }

    try {
      const patch = {};
      const isGd = isDriveTrack(track);
      let effectiveFileId = resolveDriveFileId(track) || driveFileIdFromTrackId(track.id);

      // 1. gd-<fileId> なのに driveFileId が別IDに破損していた場合は本来の ID へ戻す
      if (typeof track.id === "string" && track.id.startsWith("gd-")) {
        const idDerived = track.id.slice(3).trim();
        if (idDerived && track.driveFileId && track.driveFileId !== idDerived) {
          patch.driveFileId = idDerived;
          effectiveFileId = idDerived;
          driveIdRepaired++;
        } else if (idDerived && !track.driveFileId) {
          patch.driveFileId = idDerived;
          effectiveFileId = idDerived;
        }
      }

      // 2. 音源本体の埋め込みタグを再取得（ローカルキャッシュ済みの時のみ getBlob、未キャッシュ Drive 曲は先頭 1.5MB ヘッダのみ取得）
      let extractedMeta = null;
      let blob = null;
      try {
        const isLocallyCached = isGd ? await hasCachedBlob(track.id).catch(() => false) : true;
        if (isLocallyCached) {
          blob = await getBlob(track.id);
        }
      } catch {}
      const fileHintName = track.originalName || `${track.title || "audio"}.${track.format || "mp3"}`;
      if (blob && blob.size > 0) {
        try {
          extractedMeta = await extractMetadata(blob, fileHintName);
        } catch {}
      } else if (isGd && effectiveFileId) {
        try {
          const headerBlob = await fetchDriveAudioHeader(effectiveFileId, 1572864, Number(track.fileSize) || 0);
          if (headerBlob && headerBlob.size > 0) {
            extractedMeta = await extractMetadata(headerBlob, fileHintName);
          }
        } catch {}
      }

      const validMetaAlbum = extractedMeta && !isInvalidDriveAlbum(extractedMeta.album)
        ? cleanStr(extractedMeta.album)
        : "";
      const validMetaAlbumArtist = extractedMeta && cleanStr(extractedMeta.albumArtist) && !isPlaceholderArtist(extractedMeta.albumArtist) && !isNumeric(extractedMeta.albumArtist)
        ? cleanStr(extractedMeta.albumArtist)
        : "";
      const validMetaArtist = extractedMeta && cleanStr(extractedMeta.artist) && !isPlaceholderArtist(extractedMeta.artist) && !isNumeric(extractedMeta.artist)
        ? cleanStr(extractedMeta.artist)
        : "";

      // 3. 埋め込みタグにアルバムが無い Drive 曲は、Google Drive 上の元の親フォルダ名を取得して補完
      let driveParentAlbum = "";
      let driveFileName = "";
      if (!validMetaAlbum && isGd && effectiveFileId && driveToken) {
        const parentRes = await fetchDriveFileParentAlbum(effectiveFileId, folderCache, driveToken);
        driveParentAlbum = parentRes.album;
        driveFileName = parentRes.fileName;
      }

      const targetAlbum = validMetaAlbum || driveParentAlbum;
      const curAlbum = cleanStr(track.album);
      const curAlbumArtist = cleanStr(track.albumArtist);
      const curArtist = cleanStr(track.artist);
      const isUserEdited = Boolean(track.userEdited);
      const curAlbumIsEmptyOrInvalid = !curAlbum || isInvalidDriveAlbum(curAlbum);
      const curAlbumArtistIsEmpty = !curAlbumArtist || isPlaceholderArtist(curAlbumArtist) || isNumeric(curAlbumArtist);
      const curArtistIsEmpty = !curArtist || isPlaceholderArtist(curArtist) || isNumeric(curArtist);

      // ★ 手動編集済み (userEdited: true) の曲は、空・不正プレースホルダーの補完以外では絶対に上書きしない
      if (targetAlbum && targetAlbum !== curAlbum && (!isUserEdited || curAlbumIsEmptyOrInvalid)) {
        patch.album = targetAlbum;
        // 元のアルバムへ戻す際、誤って上書きされていた albumArtist も正しいアーティストへ戻す
        if (validMetaAlbumArtist) {
          patch.albumArtist = validMetaAlbumArtist;
        } else if (validMetaArtist) {
          patch.albumArtist = validMetaArtist;
        } else if (curArtist && !isPlaceholderArtist(curArtist) && !isNumeric(curArtist)) {
          patch.albumArtist = curArtist;
        } else if (!curAlbumArtist || isPlaceholderArtist(curAlbumArtist) || isNumeric(curAlbumArtist)) {
          patch.albumArtist = (!isPlaceholderArtist(curArtist) && !isNumeric(curArtist)) ? curArtist : "";
        }
      } else if (validMetaAlbumArtist && validMetaAlbumArtist !== curAlbumArtist && (!isUserEdited || curAlbumArtistIsEmpty)) {
        patch.albumArtist = validMetaAlbumArtist;
      }

      if (validMetaArtist && curArtistIsEmpty) {
        patch.artist = validMetaArtist;
      }
      if (extractedMeta?.trackNo && String(extractedMeta.trackNo) !== String(track.trackNo || "") && (!isUserEdited || !cleanStr(track.trackNo))) {
        patch.trackNo = String(extractedMeta.trackNo);
      }
      if (extractedMeta?.discNo && String(extractedMeta.discNo) !== String(track.discNo || "") && (!isUserEdited || !cleanStr(track.discNo))) {
        patch.discNo = String(extractedMeta.discNo);
      }
      if (extractedMeta?.year && !track.year) {
        patch.year = String(extractedMeta.year);
      }
      if (driveFileName && !track.originalName) {
        patch.originalName = driveFileName;
      }

      if (Object.keys(patch).length > 0) {
        patch.updatedAt = Date.now();
        await updateTrack(track.id, patch);
        repaired++;
        if (patch.album && patch.album !== curAlbum) {
          movedDetails.push({
            id: track.id,
            title: track.title || track.originalName || track.id,
            fromAlbum: curAlbum || "(不明なアルバム)",
            toAlbum: patch.album,
          });
        }
      } else {
        unchanged++;
      }
    } catch (err) {
      console.warn("[drive-service] アルバム分類修復失敗:", track.id, err);
      failed++;
    }

    await new Promise((r) => setTimeout(r, 0));
  }

  return {
    scanned,
    repaired,
    driveIdRepaired,
    unchanged,
    failed,
    movedDetails,
  };
}

function stripExt(name) {
  return String(name || "").replace(/\.[^./\\]+$/, "");
}

/**
 * Google Drive インポートモーダルを表示
 * @param {{ onImported?: (res?: object) => void, importTarget?: object|null }} [opts]
 */
export async function openDriveImportModal({ onImported, importTarget = null } = {}) {
  // 前回取り込み途中でアプリが落ちていたら、落ちた段階を表示する（原因特定用）
  const prevDiag = readImportDiag();
  if (prevDiag && prevDiag.stage && prevDiag.stage !== "import_done") {
    clearImportDiag();
    setTimeout(() => {
      toast(
        `⚠️ 前回取り込み中に落ちた記録: stage=${prevDiag.stage}` +
        (prevDiag.name ? ` / ${prevDiag.name}` : "") +
        (prevDiag.folderName ? ` / フォルダ: ${prevDiag.folderName}` : "") +
        (prevDiag.index ? ` / ${prevDiag.index}/${prevDiag.total}曲目` : ""),
        "warn"
      );
    }, 600);
  }
  const isConnected = await isDriveConnected();
  const pub = getPublic();

  const container = document.createElement("div");
  container.className = "drive-import-container";

  if (!isConnected) {
    const serverStatus = await getDriveOAuthServerStatus({ force: true });
    // 未接続画面
    container.innerHTML = `
      <div style="font-size: 13px; color: var(--fg-muted); line-height: 1.6; margin-bottom: 14px;">
        Google Drive 内の音源（MP3, M4A, FLAC 等）をライブラリに追加して再生できます。
      </div>

      ${serverStatus.configured ? `
      <div style="background: var(--accent-soft); padding: 12px; border-radius: 10px; margin-bottom: 14px; border: 1px solid var(--accent);">
        <h4 style="margin: 0 0 6px 0; font-size: 14px; color: var(--accent);">おすすめ: 自動更新ログイン (毎回ログイン不要)</h4>
        <div style="font-size: 11px; color: var(--fg); margin-bottom: 10px; line-height: 1.5;">
          1回ログインするだけで、更新トークンを暗号化 Cookie に安全に保存し、期限切れ前に裏で自動更新し続けます。
        </div>
        <button class="btn primary" id="btn-drive-persistent-login" style="width: 100%; font-weight: 700;">
          🔒 Google で永続ログイン (自動更新 ON)
        </button>
      </div>
      ` : `
      <div style="background: var(--bg-elev); padding: 10px 12px; border-radius: 8px; margin-bottom: 14px; border: 1px dashed var(--border-strong); font-size: 11px; color: var(--fg-muted); line-height: 1.55;">
        <div style="font-weight: 700; color: var(--fg); margin-bottom: 4px;">ℹ️ 自動更新ログイン (永続接続) はまだ無効です</div>
        ${serverStatus.missing && serverStatus.missing.length > 0
          ? `未設定の Vercel 環境変数: <code>${escapeHtml(serverStatus.missing.join(", "))}</code><br/>設定後に Vercel を <strong>Redeploy</strong> すると表示されます。`
          : serverStatus.httpStatus === 404
            ? `<code>/api/drive-oauth</code> がまだデプロイされていません（Vercel のデプロイ完了待ちか、最新版の反映が必要です）。`
            : `Vercel の環境変数（<code>GOOGLE_CLIENT_ID</code> / <code>GOOGLE_CLIENT_SECRET</code> / <code>DRIVE_TOKEN_ENC_KEY</code>）を設定して <strong>Redeploy</strong> してください。`}
      </div>
      `}

      <div style="background: var(--bg-elev); padding: 12px; border-radius: 8px; margin-bottom: 16px; border: 1px solid var(--border);">
        <h4 style="margin: 0 0 8px 0; font-size: 14px;">${serverStatus.configured ? "代替 1" : "方法 1"}: Google アカウントでログイン (OAuth)</h4>
        <div class="modal-row" style="margin-bottom: 8px;">
          <label for="drive-client-id" style="font-size: 12px;">Google Cloud Client ID</label>
          <input type="text" id="drive-client-id" value="${escapeAttr(pub.gdriveClientId || "")}" placeholder="例: 123456789-xxx.apps.googleusercontent.com" style="font-size: 12px;" />
        </div>
        <div style="font-size: 11px; color: var(--fg-muted); margin-bottom: 10px; line-height: 1.4;">
          💡 <strong>403エラーが出る場合:</strong> Google Cloud Console で「Google Drive API」が未有効です。<a href="https://console.cloud.google.com/apis/library/drive.googleapis.com" target="_blank" rel="noopener noreferrer" style="color:var(--accent); text-decoration:underline;">こちら</a> を開いて「有効にする」を1回クリックしてください。
        </div>
        <button class="btn primary" id="btn-drive-gis-login" style="width: 100%;">
          🔑 Google アカウントでログイン
        </button>
      </div>

      <div style="background: var(--bg-elev); padding: 12px; border-radius: 8px; margin-bottom: 12px; border: 1px solid var(--border);">
        <h4 style="margin: 0 0 8px 0; font-size: 14px;">方法 2: Access Token を直接入力 (Client ID 設定不要)</h4>
        <div style="font-size: 11px; color: var(--fg-muted); margin-bottom: 8px; line-height: 1.4;">
          Google Cloud の設定を省略したい場合、<a href="https://developers.google.com/oauthplayground" target="_blank" rel="noopener noreferrer" style="color:var(--accent); text-decoration:underline;">OAuth 2.0 Playground</a> で <code>drive.readonly</code> の一時トークンを発行して貼り付けるだけで即座に接続できます。
        </div>
        <div class="modal-row" style="margin-bottom: 8px;">
          <input type="password" id="drive-direct-token" placeholder="ya29.a0AfH6SM..." style="font-size: 12px;" />
        </div>
        <button class="btn" id="btn-drive-direct-connect" style="width: 100%;">
          ⚡ トークンで接続
        </button>
      </div>
    `;

    openModal({
      title: "☁ Google Drive 連携",
      body: container,
      actions: [{ label: "閉じる", onClick: () => {} }],
    });

    // おすすめ: 永続ログイン (Vercel /api/drive-oauth)
    const persistentBtn = container.querySelector("#btn-drive-persistent-login");
    if (persistentBtn) {
      persistentBtn.addEventListener("click", () => {
        persistentBtn.disabled = true;
        persistentBtn.textContent = "Google 認証画面へ移動中…";
        startDrivePersistentOAuth(window.location.hash || "#/library");
      });
    }

    // 方法1 ハンドラ
    const gisBtn = container.querySelector("#btn-drive-gis-login");
    gisBtn.addEventListener("click", async () => {
      const clientId = container.querySelector("#drive-client-id").value.trim();
      if (!clientId) {
        toast("Google Client ID を入力してください", "err");
        return;
      }
      gisBtn.disabled = true;
      gisBtn.textContent = "接続中…";
      try {
        await requestGisToken(clientId);
        toast("Google Drive に接続しました", "ok");
        // モーダルを再表示（接続済み画面へ遷移）
        const closeBtn = document.querySelector(".modal-close");
        if (closeBtn) closeBtn.click();
        openDriveImportModal({ onImported, importTarget });
      } catch (err) {
        toast(err.message, "err");
        gisBtn.disabled = false;
        gisBtn.textContent = "🔑 Google アカウントでログイン";
      }
    });

    // 方法2 ハンドラ
    const directBtn = container.querySelector("#btn-drive-direct-connect");
    directBtn.addEventListener("click", async () => {
      const token = container.querySelector("#drive-direct-token").value.trim();
      if (!token) {
        toast("アクセストークンを入力してください", "err");
        return;
      }
      directBtn.disabled = true;
      directBtn.textContent = "テスト中…";
      try {
        const test = await testConnection(token);
        if (!test.ok) {
          toast(test.error || "トークンの検証に失敗しました", "err");
          directBtn.disabled = false;
          directBtn.textContent = "⚡ トークンで接続";
          return;
        }
        const actualEmail = (test.user && test.user.emailAddress) ? test.user.emailAddress.trim() : "";
        const actualName = (test.user && test.user.displayName) ? test.user.displayName.trim() : "";
        const email = actualEmail || actualName || "";
        setPublic({ gdriveUserEmail: email, gdriveUserDisplayName: actualName });
        await setDriveToken(token, { expiresIn: 3600, email, displayName: actualName });
        toast(`Google Drive に接続しました (${email || "OK"})`, "ok");
        const closeBtn = document.querySelector(".modal-close");
        if (closeBtn) closeBtn.click();
        openDriveImportModal({ onImported, importTarget });
      } catch (err) {
        toast(err.message, "err");
        directBtn.disabled = false;
        directBtn.textContent = "⚡ トークンで接続";
      }
    });

    return;
  }

  // 接続済み画面：フォルダ階層ナビゲーション & 一括追加
  const LAST_DRIVE_CRUMBS_KEY = "music_player_drive_last_crumbs";
  let breadcrumbs = [{ id: "root", name: "マイドライブ" }];
  try {
    const saved = JSON.parse(sessionStorage.getItem(LAST_DRIVE_CRUMBS_KEY) || "null");
    if (Array.isArray(saved) && saved.length > 0 && saved[0]?.id === "root") {
      breadcrumbs = saved.filter((b) => b && typeof b.id === "string" && typeof b.name === "string");
    }
  } catch {}
  let currentFolderId = breadcrumbs[breadcrumbs.length - 1]?.id || "root";
  let currentFolderName = breadcrumbs[breadcrumbs.length - 1]?.name || "マイドライブ";
  const saveLastBreadcrumbs = () => {
    try { sessionStorage.setItem(LAST_DRIVE_CRUMBS_KEY, JSON.stringify(breadcrumbs)); } catch {}
  };
  let currentSearch = "";
  let displayedItems = [];
  let selectedFileIds = new Set();
  let currentNextPageToken = null;
  // 一覧の orderBy 条件（pageToken は発行時条件に紐づくため続き取得で固定する）
  let currentOrderByMode = "auto";
  // 一覧取得の多重実行防止（連打で同じ pageToken を二重使用しない）
  let driveListLoading = false;
  // 現在表示中の一覧の種類（続き取得は必ずこれに合わせる。
  // 検索状態の残りでフォルダ一覧の pageToken を検索クエリに使うと 400 になるため）
  let currentListing = { type: "folder", folderId: currentFolderId };
  // フォルダへ移動したら検索状態を解除する
  const clearSearchState = () => {
    currentSearch = "";
    const input = container.querySelector("#drive-search-input");
    if (input) input.value = "";
  };
  let onlyUnadded = false;
  let driveSortMode = "name-asc";
  let existingTrackIds = new Set();
  try {
    const existing = await getAllTracksCached();
    existingTrackIds = new Set(existing.map((t) => t.id));
  } catch {}

  const accountLabel = pub.gdriveUserEmail || pub.gdriveUserDisplayName || "";
  const emailDisplay = accountLabel ? ` (${escapeHtml(accountLabel)})` : "";

  const targetBannerHtml = (importTarget && importTarget.album)
    ? `<div class="drive-target-banner" style="flex-direction:column; align-items:flex-start; gap:6px;">
        <div style="display:flex; flex-wrap:wrap; align-items:center; gap:4px;">
          <span class="drive-target-label">💿 参照元アルバム:</span>
          <span class="drive-target-name">${escapeHtml(importTarget.album)}</span>
          ${importTarget.albumArtist ? `<span class="drive-target-artist">(${escapeHtml(importTarget.albumArtist)})</span>` : ""}
        </div>
        <label style="display:flex; align-items:center; gap:6px; font-size:11px; color:var(--fg-muted); cursor:pointer;">
          <input type="checkbox" id="chk-drive-force-target" />
          <span>タグ・フォルダ名を無視して全曲をこのアルバムへ強制統一する（通常はOFF推奨）</span>
        </label>
      </div>`
    : "";

  const resolveEffectiveImportTarget = (files = []) => {
    if (!importTarget || !importTarget.album) return null;
    const distinctFolders = new Set(
      (files || [])
        .map((f) => String(f?.folderName || "").trim())
        .filter((name) => name && !isInvalidDriveAlbum(name))
    );
    // 複数サブフォルダ（複数アルバム）を含む一括取り込み時は、混入防止のため強制ターゲットを常に無効化
    if (distinctFolders.size > 1) return null;
    const forceTarget = !!container.querySelector("#chk-drive-force-target")?.checked;
    return forceTarget ? importTarget : { ...importTarget, onlyIfMissingAlbum: true };
  };

  const connServerStatus = await getDriveOAuthServerStatus({ force: true });
  const autoRefreshBannerHtml = connServerStatus.configured && !connServerStatus.hasRefreshToken
    ? `<div class="drive-target-banner" style="justify-content:space-between;">
        <span style="font-size:12px;">💡 1時間ごとの再ログインをなくせます</span>
        <button type="button" class="btn primary drive-chip-btn" id="btn-drive-upgrade-persistent">🔒 自動更新ログインに切替</button>
      </div>`
    : (connServerStatus.configured && connServerStatus.hasRefreshToken
      ? `<div style="font-size:11px; color:var(--success); font-weight:600; padding:0 4px;">🔒 自動更新 ON（裏で自動延長中）</div>`
      : "");

  container.innerHTML = `
    <div class="drive-import-shell">
      <!-- コンパクト接続ヘッダー -->
      <div class="drive-top-bar">
        <div id="drive-modal-account-status" class="drive-account-pill">
          <span class="drive-status-dot">●</span>
          <span class="drive-status-text">接続中</span>
          <span id="drive-modal-account-label" class="drive-account-email">${emailDisplay}</span>
        </div>
        <div class="drive-top-actions">
          <button type="button" class="btn drive-chip-btn" id="btn-drive-opts-toggle" aria-expanded="false" aria-controls="drive-opts-panel" title="ノーマライズ・キャッシュ設定">⚙ オプション</button>
          <button type="button" class="btn drive-chip-btn" id="btn-drive-switch-account" title="アカウントを選び直す">🔄 切替</button>
          <button type="button" class="btn danger drive-chip-btn" id="btn-drive-disconnect" title="Google Drive 連携を解除">解除</button>
        </div>
      </div>

      ${autoRefreshBannerHtml}

      <!-- 折りたたみ式オプション -->
      <div id="drive-opts-panel" class="drive-opts-panel" hidden>
        <label class="drive-opt-check">
          <input type="checkbox" id="chk-drive-normalize" />
          <span title="インポート時に音量を基準曲（または標準音量）に合わせて自動調整します">🔊 音量ノーマライズ</span>
        </label>
        <label class="drive-opt-check">
          <input type="checkbox" id="chk-drive-cache-now" />
          <span title="チェックを外すと本体ストレージを消費せず、再生時に直接ストリーミングします">💾 即時キャッシュ (OFFで容量0)</span>
        </label>
      </div>

      ${targetBannerHtml}

      <!-- 検索バー (クリアボタン付き) -->
      <div class="drive-search-row">
        <div class="search-input-wrap">
          <input type="search" id="drive-search-input" placeholder="Google Drive 内を検索 (曲名・フォルダ名)…" autocomplete="off" />
          <button type="button" class="search-clear-btn" id="btn-drive-search-clear" aria-label="検索をクリア" hidden>✕</button>
        </div>
        <button type="button" class="btn primary drive-search-btn" id="btn-drive-search">検索</button>
      </div>

      <!-- ナビゲーション (戻る + パンくず) -->
      <div class="drive-nav-row">
        <button type="button" class="btn drive-back-btn" id="btn-drive-back" title="上の階層へ戻る" disabled>◀ 戻る</button>
        <div id="drive-breadcrumbs" class="drive-breadcrumbs"></div>
      </div>

      <!-- フィルタ・並び替え・選択アクションバー -->
      <div class="drive-toolbar-row">
        <div class="drive-toolbar-group">
          <button type="button" class="btn primary drive-action-pill" id="btn-drive-import-folder" title="現在のフォルダ内（サブフォルダ含む）の全音源を一括追加">📂 フォルダ全追加</button>
          <button type="button" class="btn drive-action-pill" id="btn-drive-only-new" aria-pressed="false" title="まだライブラリに追加していない曲だけを表示">✨ 未追加のみ</button>
          <button type="button" class="btn drive-action-pill" id="btn-drive-select-new" title="表示中の未追加曲をすべて選択">未追加を選択</button>
        </div>
        <div class="drive-toolbar-group">
          <button type="button" class="btn drive-action-pill" id="btn-drive-select-all">全選択</button>
          <button type="button" class="btn drive-action-pill" id="btn-drive-unselect-all">解除</button>
          <select id="drive-sort-select" class="compact-select" aria-label="並び順">
            <option value="name-asc" selected>名前順 (A→Z)</option>
            <option value="name-desc">名前順 (Z→A)</option>
            <option value="size-desc">サイズ大きい順</option>
          </select>
        </div>
      </div>

      <!-- 件数サマリーバー -->
      <div id="drive-summary-bar" class="drive-summary-bar"></div>

      <!-- アイテム一覧領域 -->
      <div id="drive-file-list" class="drive-file-list">
        <div class="drive-list-empty">読み込み中…</div>
      </div>

      <!-- 進捗表示 (プログレスバー付き) -->
      <div id="drive-import-progress" class="drive-import-progress" style="display: none;">
        <div id="drive-progress-text" class="drive-progress-text"></div>
        <div class="drive-progress-track"><div id="drive-progress-fill" class="drive-progress-fill"></div></div>
      </div>
    </div>
  `;

  openModal({
    title: "☁ Google Drive から追加",
    body: container,
    actions: [
      { label: "閉じる", onClick: () => true },
      {
        label: "選択した曲を追加 (0件)",
        primary: true,
        onClick: async () => {
          const selectedFiles = displayedItems.filter(
            (it) => isSupportedDriveAudioFile(it) && selectedFileIds.has(it.id)
          );

          if (selectedFiles.length === 0) {
            toast("インポートする曲を選択するか、【このフォルダの曲を全追加】を押してください", "err");
            return false;
          }

          const normalizeNow = !!container.querySelector("#chk-drive-normalize")?.checked;
          const cacheNow = normalizeNow || !!container.querySelector("#chk-drive-cache-now")?.checked;
          const progressEl = container.querySelector("#drive-import-progress");
          const setProgressUI = (text, pct = null) => {
            if (!progressEl) return;
            progressEl.style.display = "block";
            const txtEl = progressEl.querySelector("#drive-progress-text");
            const fillEl = progressEl.querySelector("#drive-progress-fill");
            if (txtEl) txtEl.textContent = text;
            else progressEl.textContent = text;
            if (fillEl && typeof pct === "number") {
              fillEl.style.width = `${Math.max(0, Math.min(100, pct))}%`;
            }
          };
          setProgressUI(`追加中 0 / ${selectedFiles.length}…`, 0);

          const importBtn = document.querySelector(".modal-actions .btn.primary");
          if (importBtn) {
            importBtn.disabled = true;
            importBtn.textContent = "インポート中…";
          }

          try {
            const effectiveTarget = resolveEffectiveImportTarget(selectedFiles);
            const importRes = await importDriveFilesToLibrary(selectedFiles, {
              cacheBlobs: cacheNow,
              normalizeAudio: normalizeNow,
              defaultAlbumName: currentFolderName,
              importTarget: effectiveTarget,
              onProgress: (cur, tot, file) => {
                const pct = tot > 0 ? Math.round((cur / tot) * 100) : 0;
                setProgressUI(`追加中 ${cur} / ${tot}: ${file.name}…`, pct);
              },
            });

            writeImportDiag("post_import", { via: "selected" });
            const { added, updated, failed, unsupported, attempted } = importRes;
            const totalSuccess = (added || 0) + (updated || 0);
            const totalFailed = (failed || 0) + (unsupported || 0);

            if (totalFailed === 0) {
              if (importTarget && importTarget.album) {
                if (updated > 0 && added > 0) {
                  toast(`✅ ${added}曲を追加、${updated}曲を更新しました\n追加先：${importTarget.album}`, "ok");
                } else if (updated > 0 && added === 0) {
                  toast(`✅ ${updated}曲を更新しました\n追加先：${importTarget.album}`, "ok");
                } else {
                  toast(`✅ ${added}曲を追加しました\n追加先：${importTarget.album}`, "ok");
                }
              } else {
                if (updated > 0 && added > 0) {
                  toast(`✅ ${added} 曲を追加、${updated} 曲を更新しました`, "ok");
                } else if (updated > 0 && added === 0) {
                  toast(`✅ ${updated} 曲を更新しました`, "ok");
                } else {
                  toast(`✅ ${added} 曲を追加しました`, "ok");
                }
              }
            } else if (totalSuccess > 0) {
              const targetNote = importTarget && importTarget.album ? ` (追加先: ${importTarget.album})` : "";
              toast(`⚠️ ${attempted} 曲中 ${totalSuccess} 曲を追加しました${targetNote}。${totalFailed} 曲は追加できませんでした`, "warn");
            } else {
              toast("❌ 曲を追加できませんでした", "err");
            }

            try {
              const latest = await getAllTracksCached();
              existingTrackIds = new Set(latest.map((t) => t.id));
            } catch {
              if (totalFailed === 0) {
                for (const f of selectedFiles) {
                  existingTrackIds.add(trackIdFromDriveFileId(f.id));
                }
              }
            }
            selectedFileIds.clear();
            renderItems(displayedItems, false);
            updateCount();
            if (typeof onImported === "function") {
              await queueDriveImportOperation(async () => {
                writeImportDiag("post_import_refresh", { via: "selected" });
                await onImported(importRes);
              });
            }
            setProgressUI(
              totalFailed > 0
                ? `⚠️ ${totalSuccess} 件を追加/更新、${totalFailed} 件失敗しました。続けて別のフォルダや曲もインポートできます`
                : `✅ ${totalSuccess} 件を追加/更新しました！続けて別のフォルダや曲もインポートできます`,
              100
            );
          } catch (err) {
            toast(`インポート中にエラーが発生しました: ${err.message}`, "err");
            progressEl.style.display = "none";
          } finally {
            clearImportDiag();
            if (importBtn) {
              importBtn.disabled = false;
              importBtn.textContent = "選択した曲を追加 (0件)";
            }
          }
          // モーダルを閉じずに連続インポートを許可
          return false;
        },
      },
    ],
  });

  // モーダルボックスを広め表示にする（見やすさ向上）
  const parentModalBox = container.closest && container.closest(".modal, .modal-box, .modal-card");
  if (parentModalBox) parentModalBox.classList.add("modal-wide-drive");

  const fileListEl = container.querySelector("#drive-file-list");
  const summaryBarEl = container.querySelector("#drive-summary-bar");
  const optsToggleBtn = container.querySelector("#btn-drive-opts-toggle");
  const optsPanel = container.querySelector("#drive-opts-panel");
  const chkNormalize = container.querySelector("#chk-drive-normalize");
  const chkCache = container.querySelector("#chk-drive-cache-now");
  const syncOptsBadge = () => {
    if (!optsToggleBtn) return;
    const activeCount = (chkNormalize?.checked ? 1 : 0) + (chkCache?.checked ? 1 : 0);
    optsToggleBtn.textContent = activeCount > 0 ? `⚙ オプション (${activeCount})` : "⚙ オプション";
    optsToggleBtn.classList.toggle("is-active", activeCount > 0);
  };
  if (optsToggleBtn && optsPanel) {
    optsToggleBtn.addEventListener("click", () => {
      const nextHidden = !optsPanel.hidden;
      optsPanel.hidden = nextHidden;
      optsToggleBtn.setAttribute("aria-expanded", String(!nextHidden));
    });
  }
  if (chkNormalize && chkCache) {
    chkNormalize.addEventListener("change", () => {
      if (chkNormalize.checked) {
        chkCache.checked = true;
      }
      syncOptsBadge();
    });
    chkCache.addEventListener("change", syncOptsBadge);
  }

  // カウント更新
  const updateCount = () => {
    const audioFiles = displayedItems.filter((it) => it.mimeType !== "application/vnd.google-apps.folder");
    let checkedCount = 0;
    for (const f of audioFiles) {
      if (selectedFileIds.has(f.id)) checkedCount++;
    }
    const btn = document.querySelector(".modal-actions .btn.primary");
    if (btn) btn.textContent = `選択した曲を追加 (${checkedCount}件)`;
  };

  // 戻るボタンの更新 & ハンドラ
  const backBtn = container.querySelector("#btn-drive-back");
  const updateBackButton = () => {
    if (!backBtn) return;
    if (currentSearch) {
      backBtn.disabled = false;
      backBtn.textContent = "◀ 戻る";
      backBtn.title = "検索を解除して元のフォルダへ戻る";
    } else {
      backBtn.disabled = breadcrumbs.length <= 1;
      backBtn.textContent = "◀ 戻る";
      backBtn.title = breadcrumbs.length > 1 ? "上の階層へ戻る" : "最上位階層（マイドライブ）です";
    }
  };

  if (backBtn) {
    backBtn.addEventListener("click", () => {
      if (currentSearch) {
        currentSearch = "";
        const searchInput = container.querySelector("#drive-search-input");
        if (searchInput) searchInput.value = "";
        loadFolder(currentFolderId, false);
        return;
      }
      if (breadcrumbs.length > 1) {
        breadcrumbs.pop();
        const parent = breadcrumbs[breadcrumbs.length - 1];
        currentFolderId = parent.id;
        currentFolderName = parent.name;
        saveLastBreadcrumbs();
        loadFolder(currentFolderId, false);
      }
    });
  }

  // パンくずリスト描画
  const renderBreadcrumbs = () => {
    updateBackButton();
    const crumbsEl = container.querySelector("#drive-breadcrumbs");
    if (!crumbsEl) return;
    if (currentSearch) {
      crumbsEl.innerHTML = `
        <span style="color:var(--accent); font-weight:600;">🔍 検索結果: "${escapeHtml(currentSearch)}"</span>
        <button class="btn" id="btn-clear-search" style="padding:2px 8px; font-size:11px; margin-left:auto;">✕ 解除</button>
      `;
      crumbsEl.querySelector("#btn-clear-search")?.addEventListener("click", () => {
        currentSearch = "";
        const searchInput = container.querySelector("#drive-search-input");
        if (searchInput) searchInput.value = "";
        loadFolder(currentFolderId, false);
      });
      return;
    }

    crumbsEl.innerHTML = breadcrumbs.map((b, idx) => {
      const isLast = idx === breadcrumbs.length - 1;
      if (isLast) {
        return `<span style="font-weight:600; color:var(--fg);">${escapeHtml(b.name)}</span>`;
      }
      return `
        <a href="#" class="drive-crumb-link" data-idx="${idx}" style="color:var(--accent); text-decoration:none;">${escapeHtml(b.name)}</a>
        <span style="color:var(--fg-muted); margin:0 2px;">/</span>
      `;
    }).join("");

    crumbsEl.querySelectorAll(".drive-crumb-link").forEach((link) => {
      link.addEventListener("click", (e) => {
        e.preventDefault();
        const idx = parseInt(link.dataset.idx, 10);
        const target = breadcrumbs[idx];
        breadcrumbs = breadcrumbs.slice(0, idx + 1);
        currentFolderId = target.id;
        currentFolderName = target.name;
        saveLastBreadcrumbs();
        clearSearchState();
        loadFolder(currentFolderId, false);
      });
    });
  };

  // フォルダ内の曲を一括追加ハンドラ
  const handleImportFolder = async (folderId, folderName) => {
    const progressEl = container.querySelector("#drive-import-progress");
    const setFolderProgress = (text, pct = null) => {
      if (!progressEl) return;
      progressEl.style.display = "block";
      const txtEl = progressEl.querySelector("#drive-progress-text");
      const fillEl = progressEl.querySelector("#drive-progress-fill");
      if (txtEl) txtEl.textContent = text;
      else progressEl.textContent = text;
      if (fillEl && typeof pct === "number") {
        fillEl.style.width = `${Math.max(0, Math.min(100, pct))}%`;
      }
    };
    if (isDriveImportBusy()) {
      setFolderProgress(`フォルダ「${folderName}」は順番待ち中…`, 5);
    } else {
      writeImportDiag("folder_import_click", { folderName });
      setFolderProgress(`フォルダ「${folderName}」を探索中…`, 5);
    }

    const folderBtn = container.querySelector("#btn-drive-import-folder");
    if (folderBtn) folderBtn.disabled = true;

    try {
      // 探索も取り込みと同じ直列キューで実行し、他フォルダの取り込みと重ねない
      const folderRes = await queueDriveImportOperation(async () => {
        writeImportDiag("folder_explore", { folderName });
        setFolderProgress(`フォルダ「${folderName}」を探索中…`, 5);
        return fetchFolderAudioFilesRecursive(folderId, {
          onProgress: (msg) => { setFolderProgress(msg, 15); },
        });
      });

      // 1. 中断時の処理（エラーとみなさずキャンセルとして扱う）
      if (folderRes.aborted) {
        toast("フォルダ探索をキャンセルしました", "info");
        progressEl.style.display = "none";
        if (folderBtn) folderBtn.disabled = false;
        return;
      }

      // 2. 認証切れ時の専用メッセージ
      if (folderRes.authRequired) {
        toast("Google Driveとの接続が切れています。再接続後、取得できなかったフォルダをもう一度開いてください。", "warn");
      }

      // 3. 部分成功時の詳細通知（失敗フォルダ数・失敗ページ数）
      if (folderRes.partial && !folderRes.authRequired) {
        const failFolderCount = folderRes.failedFolders?.length || 0;
        const failPageCount = folderRes.failedPages?.length || 0;
        const failDetail = failFolderCount > 0 ? ` (失敗: フォルダ ${failFolderCount}件)` : (failPageCount > 0 ? ` (失敗: ページ ${failPageCount}件)` : "");
        toast(`⚠️ フォルダの一部を取得できませんでした${failDetail}。取得できた曲のみ追加します`, "warn");
      }

      const audioFiles = folderRes.files || [];
      if (audioFiles.length === 0) {
        if (!folderRes.authRequired) {
          toast(`フォルダ「${folderName}」内に音源ファイルは見つかりませんでした`, "info");
        }
        progressEl.style.display = "none";
        if (folderBtn) folderBtn.disabled = false;
        return;
      }

      const normalizeNow = !!container.querySelector("#chk-drive-normalize")?.checked;
      const cacheNow = normalizeNow || !!container.querySelector("#chk-drive-cache-now")?.checked;
      setFolderProgress(`追加中 0 / ${audioFiles.length}…`, 20);

      const effectiveTarget = resolveEffectiveImportTarget(audioFiles);
      const importRes = await importDriveFilesToLibrary(audioFiles, {
        cacheBlobs: cacheNow,
        normalizeAudio: normalizeNow,
        defaultAlbumName: folderName,
        importTarget: effectiveTarget,
        onProgress: (cur, tot, file) => {
          const pct = tot > 0 ? Math.round(20 + (cur / tot) * 80) : 50;
          setFolderProgress(`追加中 ${cur} / ${tot}: ${file.name}…`, pct);
        },
      });

      writeImportDiag("post_import", { via: "folder", folderName });
      const { added, updated, failed, unsupported, attempted } = importRes;
      const totalSuccess = (added || 0) + (updated || 0);
      const totalFailed = (failed || 0) + (unsupported || 0);

      if (totalFailed === 0) {
        if (importTarget && importTarget.album) {
          if (updated > 0 && added > 0) {
            toast(`✅ ${added}曲を追加、${updated}曲を更新しました\n追加先：${importTarget.album}`, "ok");
          } else if (updated > 0 && added === 0) {
            toast(`✅ ${updated}曲を更新しました\n追加先：${importTarget.album}`, "ok");
          } else {
            toast(`✅ ${added}曲を追加しました\n追加先：${importTarget.album}`, "ok");
          }
        } else {
          if (updated > 0 && added > 0) {
            toast(`✅ ${added} 曲を追加、${updated} 曲を更新しました`, "ok");
          } else if (updated > 0 && added === 0) {
            toast(`✅ ${updated} 曲を更新しました`, "ok");
          } else {
            toast(`✅ 「${folderName}」から ${added} 曲を追加しました`, "ok");
          }
        }
      } else if (totalSuccess > 0) {
        const targetNote = importTarget && importTarget.album ? ` (追加先: ${importTarget.album})` : "";
        toast(`⚠️ ${attempted} 曲中 ${totalSuccess} 曲を追加しました${targetNote}。${totalFailed} 曲は追加できませんでした`, "warn");
      } else {
        toast("❌ 曲を追加できませんでした", "err");
      }

      try {
        const latest = await getAllTracksCached();
        existingTrackIds = new Set(latest.map((t) => t.id));
      } catch {
        if (totalFailed === 0) {
          for (const f of audioFiles) {
            existingTrackIds.add(trackIdFromDriveFileId(f.id));
          }
        }
      }
      renderItems(displayedItems, false);
      if (typeof onImported === "function") {
        await queueDriveImportOperation(async () => {
          writeImportDiag("post_import_refresh", { via: "folder", folderName });
          await onImported(importRes);
        });
      }
    } catch (err) {
      toast(`フォルダ追加エラー: ${err.message}`, "err");
    } finally {
      clearImportDiag();
      progressEl.style.display = "none";
      if (folderBtn) folderBtn.disabled = false;
    }
  };

  // アイテム一覧描画
  const renderItems = (items, isAppend = false) => {
    if (!isAppend) {
      displayedItems = items;
    } else {
      displayedItems = displayedItems.concat(items);
    }

    const allAudioFiles = displayedItems.filter((it) => isSupportedDriveAudioFile(it));
    const folders = displayedItems.filter((it) => it.mimeType === "application/vnd.google-apps.folder");
    const unaddedCount = allAudioFiles.filter((af) => !existingTrackIds.has(trackIdFromDriveFileId(af.id))).length;

    // 並び替え
    const sortFn = (a, b) => {
      if (driveSortMode === "name-desc") return (b.name || "").localeCompare(a.name || "", "ja");
      if (driveSortMode === "size-desc") return (parseInt(b.size, 10) || 0) - (parseInt(a.size, 10) || 0);
      return (a.name || "").localeCompare(b.name || "", "ja");
    };
    const sortedFolders = folders.slice().sort((a, b) => (a.name || "").localeCompare(b.name || "", "ja"));
    const visibleAudioFiles = (onlyUnadded
      ? allAudioFiles.filter((af) => !existingTrackIds.has(trackIdFromDriveFileId(af.id)))
      : allAudioFiles
    ).slice().sort(sortFn);

    // サマリーバー更新
    if (summaryBarEl) {
      const parts = [];
      if (folders.length > 0) parts.push(`📁 ${folders.length} フォルダ`);
      parts.push(`🎵 ${allAudioFiles.length} 曲`);
      if (allAudioFiles.length > 0) {
        parts.push(unaddedCount > 0 ? `未追加 ${unaddedCount} 曲` : "すべて追加済み");
      }
      summaryBarEl.textContent = parts.join(" ・ ");
    }

    let html = "";

    // 上の階層へ戻るボタン (ルート以外かつ検索中ではない場合)
    if (currentFolderId !== "root" && !currentSearch && !isAppend) {
      html += `
        <div class="drive-go-up">
          <span>⬆</span><span>上のフォルダへ戻る</span>
        </div>
      `;
    }

    if (sortedFolders.length === 0 && visibleAudioFiles.length === 0) {
      html += `<div class="drive-list-empty">${onlyUnadded && allAudioFiles.length > 0 ? "このフォルダの曲はすべて追加済みです ✨" : "このフォルダには音源やフォルダがありません"}</div>`;
    } else {
      // フォルダ一覧セクション
      if (sortedFolders.length > 0) {
        html += `<div class="drive-section-divider">フォルダ (${sortedFolders.length})</div>`;
        for (const f of sortedFolders) {
          html += `
            <div class="drive-folder-row" data-folder-id="${escapeAttr(f.id)}" data-folder-name="${escapeAttr(f.name)}">
              <div class="drive-folder-click">
                <span class="drive-folder-icon" aria-hidden="true">📁</span>
                <div class="drive-row-text">
                  <div class="drive-row-title">${escapeHtml(f.name)}</div>
                  <div class="drive-row-sub">タップして開く</div>
                </div>
              </div>
              <button type="button" class="btn btn-add-folder-quick" data-folder-id="${escapeAttr(f.id)}" data-folder-name="${escapeAttr(f.name)}" title="このフォルダ内の曲を一括追加">
                ⚡ 一括追加
              </button>
            </div>
          `;
        }
      }

      // 音源ファイル一覧セクション
      if (visibleAudioFiles.length > 0) {
        html += `<div class="drive-section-divider">音源ファイル (${visibleAudioFiles.length}${onlyUnadded ? " / 未追加のみ" : ""})</div>`;
        for (let i = 0; i < visibleAudioFiles.length; i++) {
          const af = visibleAudioFiles[i];
          const trackId = trackIdFromDriveFileId(af.id);
          const isAlreadyAdded = existingTrackIds.has(trackId);
          const sizeStr = af.size ? `${(parseInt(af.size, 10) / 1024 / 1024).toFixed(1)} MB` : "";
          const extMatch = af.name.match(/\.([a-zA-Z0-9]+)$/);
          const extStr = extMatch ? extMatch[1].toUpperCase() : "AUDIO";
          const isLossless = extStr === "FLAC" || extStr === "WAV" || extStr === "ALAC";
          const isChecked = selectedFileIds.has(af.id);

          html += `
            <label class="drive-file-row ${isAlreadyAdded ? "is-added" : ""} ${isChecked ? "is-selected" : ""}">
              <input type="checkbox" class="drive-file-chk" data-file-id="${escapeAttr(af.id)}" ${isChecked ? "checked" : ""} />
              <div class="drive-row-text">
                <div class="drive-row-title">${escapeHtml(af.name)}</div>
                <div class="drive-row-meta">
                  <span class="drive-ext-badge ${isLossless ? "is-lossless" : ""}">${extStr}</span>
                  ${sizeStr ? `<span class="drive-size-text">${sizeStr}</span>` : ""}
                  ${isAlreadyAdded ? `<span class="drive-added-badge">✓ 追加済</span>` : `<span class="drive-new-badge">NEW</span>`}
                </div>
              </div>
            </label>
          `;
        }
      }
    }

    // さらに読み込むボタン
    if (currentNextPageToken) {
      html += `
        <div class="drive-load-more-wrap">
          <button type="button" class="btn" id="btn-drive-load-more" style="width:100%; font-size:12px; padding:9px;">
            さらに読み込む (次の100件) ▼
          </button>
        </div>
      `;
    }

    fileListEl.innerHTML = html;
    bindListEvents();
    renderBreadcrumbs();
    updateCount();
  };

  // 一覧内イベント結線: 行ごとにリスナーを張らず fileListEl への委譲で1回だけ結線する。
  // （続き読み込みで数千行になっても描画のたびの再結線コストが増えない）
  let listEventsBound = false;
  const bindListEvents = () => {
    if (listEventsBound) return;
    listEventsBound = true;

    fileListEl.addEventListener("click", (e) => {
      // フォルダ横「⚡ 一括追加」
      const quickBtn = e.target.closest(".btn-add-folder-quick");
      if (quickBtn) {
        e.stopPropagation();
        handleImportFolder(quickBtn.dataset.folderId, quickBtn.dataset.folderName);
        return;
      }
      // さらに読み込む（表示中の一覧の種類に必ず合わせる）
      if (e.target.closest("#btn-drive-load-more")) {
        if (currentListing.type === "search") {
          searchDrive(currentListing.q, true);
        } else {
          loadFolder(currentListing.folderId, true);
        }
        return;
      }
      // 上の階層へ
      if (e.target.closest(".drive-go-up")) {
        if (breadcrumbs.length > 1) {
          breadcrumbs.pop();
          const parent = breadcrumbs[breadcrumbs.length - 1];
          currentFolderId = parent.id;
          currentFolderName = parent.name;
          saveLastBreadcrumbs();
          clearSearchState();
          loadFolder(currentFolderId, false);
        }
        return;
      }
      // フォルダクリック (展開)
      const folderClick = e.target.closest(".drive-folder-click");
      if (folderClick) {
        const row = folderClick.closest(".drive-folder-row");
        if (!row) return;
        const folderId = row.dataset.folderId;
        const folderName = row.dataset.folderName;
        breadcrumbs.push({ id: folderId, name: folderName });
        currentFolderId = folderId;
        currentFolderName = folderName;
        saveLastBreadcrumbs();
        clearSearchState();
        loadFolder(folderId, false);
      }
    });

    // 曲チェックボックス
    fileListEl.addEventListener("change", (e) => {
      const chk = e.target.closest(".drive-file-chk");
      if (!chk) return;
      const fileId = chk.dataset.fileId;
      const row = chk.closest(".drive-file-row");
      if (chk.checked) {
        selectedFileIds.add(fileId);
      } else {
        selectedFileIds.delete(fileId);
      }
      if (row) row.classList.toggle("is-selected", chk.checked);
      updateCount();
    });
  };

  // フォルダ読み込み
  // 続き取得の失敗時は表示済み一覧を消さず、末尾にエラーと再試行を出す
  const renderAppendError = (err, onRetry) => {
    fileListEl.querySelector(".drive-append-error")?.remove();
    const div = document.createElement("div");
    div.className = "drive-append-error";
    div.style.cssText = "padding: 14px; text-align: left; background: var(--bg-elev); border: 1px solid var(--border); border-radius: 8px; font-size: 12px; line-height: 1.6; margin-top: 10px;";
    div.innerHTML = `
      <div style="color: var(--danger, #ff453a); font-weight: bold; margin-bottom: 8px; font-size: 13px;">⚠️ 続きの取得に失敗しました</div>
      <div style="white-space: pre-wrap; color: var(--fg); margin-bottom: 12px;">${escapeHtml(err.message)}</div>
      <button type="button" class="btn primary drive-append-retry" style="width: 100%; font-size: 12px; padding: 8px;">🔄 もう一度読み込む (再試行)</button>
    `;
    div.querySelector(".drive-append-retry")?.addEventListener("click", onRetry);
    fileListEl.appendChild(div);
  };

  const loadFolder = async (folderId, isAppend = false, { forceOrderByOff = false } = {}) => {
    if (driveListLoading) return;
    driveListLoading = true;
    if (!isDriveImportBusy()) writeImportDiag("drive_navigate", { append: !!isAppend });
    if (!isAppend) {
      fileListEl.innerHTML = `<div style="padding: 30px; text-align: center; color: var(--fg-muted); font-size: 12px;">読み込み中…</div>`;
      if (summaryBarEl) summaryBarEl.textContent = "";
      selectedFileIds.clear();
      currentNextPageToken = null;
      currentOrderByMode = forceOrderByOff ? "off" : "auto";
      currentListing = { type: "folder", folderId };
    }
    try {
      const res = await listDriveItems({
        folderId,
        query: "",
        pageToken: isAppend ? currentNextPageToken : null,
        orderByMode: currentOrderByMode,
      });
      currentNextPageToken = res.nextPageToken;
      currentOrderByMode = res.usedOrderBy ? "on" : "off";

      // 新規読み込み時、未追加の音源を自動チェック
      if (!isAppend) {
        for (const item of res.files) {
          if (item.mimeType !== "application/vnd.google-apps.folder") {
            const trackId = trackIdFromDriveFileId(item.id);
            if (!existingTrackIds.has(trackId)) {
              selectedFileIds.add(item.id);
            }
          }
        }
      }

      renderItems(res.files, isAppend);
    } catch (err) {
      if (isAppend && err.code === "PAGE_TOKEN_INVALID") {
        // pageToken 無効: orderBy なしで一覧を最初から取り直す
        driveListLoading = false;
        const _d = readImportDiag(); if (_d && (_d.stage === "drive_navigate" || _d.stage === "drive_search")) clearImportDiag();
        toast("一覧を最初から読み直します", "info");
        await loadFolder(folderId, false, { forceOrderByOff: true });
        return;
      }
      if (isAppend) {
        renderAppendError(err, () => loadFolder(folderId, true));
      } else {
        renderError(err, () => loadFolder(folderId, false));
      }
    } finally {
      driveListLoading = false;
      const _d = readImportDiag(); if (_d && (_d.stage === "drive_navigate" || _d.stage === "drive_search")) clearImportDiag();
    }
  };

  // 全体検索
  const searchDrive = async (q, isAppend = false, { forceOrderByOff = false } = {}) => {
    if (driveListLoading) return;
    driveListLoading = true;
    if (!isDriveImportBusy()) writeImportDiag("drive_search", { append: !!isAppend });
    if (!isAppend) {
      fileListEl.innerHTML = `<div style="padding: 30px; text-align: center; color: var(--fg-muted); font-size: 12px;">検索中…</div>`;
      if (summaryBarEl) summaryBarEl.textContent = "";
      selectedFileIds.clear();
      currentNextPageToken = null;
      currentOrderByMode = forceOrderByOff ? "off" : "auto";
      currentListing = { type: "search", q };
    }
    try {
      const res = await listDriveItems({
        query: q,
        pageToken: isAppend ? currentNextPageToken : null,
        orderByMode: currentOrderByMode,
      });
      currentNextPageToken = res.nextPageToken;
      currentOrderByMode = res.usedOrderBy ? "on" : "off";

      if (!isAppend) {
        for (const item of res.files) {
          if (item.mimeType !== "application/vnd.google-apps.folder") {
            const trackId = trackIdFromDriveFileId(item.id);
            if (!existingTrackIds.has(trackId)) {
              selectedFileIds.add(item.id);
            }
          }
        }
      }

      renderItems(res.files, isAppend);
    } catch (err) {
      if (isAppend && err.code === "PAGE_TOKEN_INVALID") {
        driveListLoading = false;
        const _d = readImportDiag(); if (_d && (_d.stage === "drive_navigate" || _d.stage === "drive_search")) clearImportDiag();
        toast("一覧を最初から読み直します", "info");
        await searchDrive(q, false, { forceOrderByOff: true });
        return;
      }
      if (isAppend) {
        renderAppendError(err, () => searchDrive(q, true));
      } else {
        renderError(err, () => searchDrive(q, false));
      }
    } finally {
      driveListLoading = false;
      const _d = readImportDiag(); if (_d && (_d.stage === "drive_navigate" || _d.stage === "drive_search")) clearImportDiag();
    }
  };

  // エラー描画
  const renderError = (err, onRetry) => {
    const is403 = String(err.message).includes("403");
    fileListEl.innerHTML = `
      <div style="padding: 16px; text-align: left; background: var(--bg-elev); border: 1px solid var(--border); border-radius: 8px; font-size: 12px; line-height: 1.6;">
        <div style="color: var(--danger, #ff453a); font-weight: bold; margin-bottom: 8px; font-size: 13px;">
          ⚠️ 一覧の取得に失敗しました
        </div>
        <div style="white-space: pre-wrap; color: var(--fg); margin-bottom: 12px;">${escapeHtml(err.message)}</div>
        ${
          is403
            ? `<div style="background: rgba(10, 132, 255, 0.08); border: 1px solid rgba(10, 132, 255, 0.3); border-radius: 6px; padding: 10px; margin-bottom: 12px; font-size: 11px; line-height: 1.6;">
            <strong style="color: var(--accent);">🛠 解決手順 (Google Cloud Console):</strong><br/>
            1. <a href="https://console.cloud.google.com/apis/library/drive.googleapis.com" target="_blank" rel="noopener noreferrer" style="color: var(--accent); text-decoration: underline; font-weight: bold;">Google Drive API 有効化ページ</a> をブラウザで開く<br/>
            2. Client ID を作成したプロジェクトが選択されていることを確認<br/>
            3. <strong>【有効にする】</strong> ボタンをクリック<br/>
            4. 反映に数十秒かかる場合があるため、少し待ってから下の【再試行】ボタンを押してください。
          </div>`
            : ""
        }
        <button class="btn primary" id="btn-drive-retry" style="width: 100%; font-size: 12px; padding: 8px;">🔄 もう一度読み込む (再試行)</button>
      </div>
    `;
    fileListEl.querySelector("#btn-drive-retry")?.addEventListener("click", onRetry);
  };

  // 初期読み込み（前回開いていたフォルダを復元、失敗時はマイドライブへ）
  loadFolder(currentFolderId, false);

  // 検索ハンドラ & クリアボタン
  const searchInput = container.querySelector("#drive-search-input");
  const searchClearBtn = container.querySelector("#btn-drive-search-clear");
  const syncSearchClear = () => {
    if (searchClearBtn) searchClearBtn.hidden = !(searchInput && searchInput.value);
  };
  const doSearch = () => {
    const q = searchInput.value.trim();
    syncSearchClear();
    if (q) {
      currentSearch = q;
      searchDrive(q, false);
    } else {
      currentSearch = "";
      loadFolder(currentFolderId, false);
    }
  };
  container.querySelector("#btn-drive-search").addEventListener("click", doSearch);
  searchInput.addEventListener("input", syncSearchClear);
  searchInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") doSearch();
  });
  if (searchClearBtn) {
    searchClearBtn.addEventListener("click", () => {
      searchInput.value = "";
      syncSearchClear();
      currentSearch = "";
      loadFolder(currentFolderId, false);
      searchInput.focus();
    });
  }

  // 「未追加のみ」フィルタ切替
  const onlyNewBtn = container.querySelector("#btn-drive-only-new");
  if (onlyNewBtn) {
    onlyNewBtn.addEventListener("click", () => {
      onlyUnadded = !onlyUnadded;
      onlyNewBtn.setAttribute("aria-pressed", String(onlyUnadded));
      onlyNewBtn.classList.toggle("is-active", onlyUnadded);
      renderItems(displayedItems, false);
    });
  }

  // 「未追加のみ全選択」
  container.querySelector("#btn-drive-select-new")?.addEventListener("click", () => {
    selectedFileIds.clear();
    displayedItems.forEach((it) => {
      if (it.mimeType !== "application/vnd.google-apps.folder") {
        if (!existingTrackIds.has(trackIdFromDriveFileId(it.id))) {
          selectedFileIds.add(it.id);
        }
      }
    });
    renderItems(displayedItems, false);
  });

  // 並び替え
  container.querySelector("#drive-sort-select")?.addEventListener("change", (e) => {
    driveSortMode = e.target.value || "name-asc";
    renderItems(displayedItems, false);
  });

  // 現在フォルダ一括追加ボタン
  container.querySelector("#btn-drive-import-folder").addEventListener("click", () => {
    handleImportFolder(currentFolderId, currentFolderName);
  });

  // 全選択・全解除
  container.querySelector("#btn-drive-select-all").addEventListener("click", () => {
    displayedItems.forEach((it) => {
      if (it.mimeType !== "application/vnd.google-apps.folder") {
        selectedFileIds.add(it.id);
      }
    });
    renderItems(displayedItems, false);
  });
  container.querySelector("#btn-drive-unselect-all").addEventListener("click", () => {
    selectedFileIds.clear();
    renderItems(displayedItems, false);
  });

  // 接続済み画面からの「自動更新ログインに切替」
  container.querySelector("#btn-drive-upgrade-persistent")?.addEventListener("click", (e) => {
    e.target.disabled = true;
    e.target.textContent = "移動中…";
    startDrivePersistentOAuth(window.location.hash || "#/library");
  });

  // 接続中だがアカウント識別情報が未保存の場合、バックグラウンドで取得して補完
  if (!accountLabel) {
    getDriveToken({ allowSilentRefresh: false })
      .then((tok) => (tok ? testConnection(tok) : null))
      .then((res) => {
        if (res && res.ok && res.user) {
          const email = (res.user.emailAddress || "").trim();
          const name = (res.user.displayName || "").trim();
          const label = email || name || "";
          if (label) {
            setPublic({ gdriveUserEmail: label, gdriveUserDisplayName: name });
            const lblEl = container.querySelector("#drive-modal-account-label");
            if (lblEl) lblEl.textContent = ` (${label})`;
          }
        }
      })
      .catch(() => {});
  }

  // アカウントを選び直す
  container.querySelector("#btn-drive-switch-account")?.addEventListener("click", async () => {
    const switchBtn = container.querySelector("#btn-drive-switch-account");
    const cid = (getPublic()?.gdriveClientId || "").trim();
    if (!cid) {
      await disconnectDrive();
      const closeBtn = document.querySelector(".modal-close");
      if (closeBtn) closeBtn.click();
      openDriveImportModal({ onImported });
      return;
    }
    if (switchBtn) {
      switchBtn.disabled = true;
      switchBtn.textContent = "選択中…";
    }
    try {
      await switchDriveAccount(cid);
      const nextPub = getPublic() || {};
      const nextAcc = nextPub.gdriveUserEmail || nextPub.gdriveUserDisplayName || "OK";
      toast(`Google アカウントを切り替えました (${nextAcc})`, "ok");
      const closeBtn = document.querySelector(".modal-close");
      if (closeBtn) closeBtn.click();
      openDriveImportModal({ onImported });
    } catch (err) {
      toast(err?.message || "アカウントの切り替えに失敗しました", "err");
      if (switchBtn) {
        switchBtn.disabled = false;
        switchBtn.textContent = "🔄 アカウントを選び直す";
      }
    }
  });

  // 切断
  container.querySelector("#btn-drive-disconnect").addEventListener("click", async () => {
    await disconnectDrive();
    toast("Google Drive との接続を解除しました", "ok");
    const closeBtn = document.querySelector(".modal-close");
    if (closeBtn) closeBtn.click();
  });
}

/**
 * Google Drive 上で指定フォルダを検索、存在しなければ自動作成
 * @param {string} [folderName="MUSIC-PLAYER"]
 * @param {string} [parentFolderId=null]
 * @returns {Promise<string>} フォルダID
 */
export async function getOrCreateDriveFolder(folderName = "MUSIC-PLAYER", parentFolderId = null) {
  const token = await getDriveToken();
  if (!token) throw new Error("Google Drive に接続されていません");

  // 1. 既存フォルダを検索
  try {
    const safeParent = parentFolderId ? assertValidDriveFolderId(parentFolderId) : null;
    const query = `name = '${escapeDriveQueryLiteral(folderName)}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false` +
      (safeParent ? ` and '${safeParent}' in parents` : "");
    const searchUrl = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(query)}&fields=files(id,name)`;
    const searchRes = await fetch(searchUrl, {
      headers: { Authorization: `Bearer ${token}` },
    });

    if (searchRes.ok) {
      const searchData = await searchRes.json();
      if (searchData.files && searchData.files.length > 0) {
        return searchData.files[0].id;
      }
    }
  } catch (searchErr) {
    console.warn("[gdrive] フォルダ検索フォールバック:", searchErr);
  }

  // 2. 存在しなければ作成
  const meta = {
    name: folderName,
    mimeType: "application/vnd.google-apps.folder",
  };
  if (parentFolderId) {
    meta.parents = [parentFolderId];
  }

  try {
    const createRes = await fetch("https://www.googleapis.com/drive/v3/files", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json; charset=UTF-8",
      },
      body: JSON.stringify(meta),
    });

    if (createRes.ok) {
      const created = await createRes.json();
      return created.id;
    }
  } catch (createErr) {
    console.warn("[gdrive] フォルダ作成フォールバック:", createErr);
  }

  return null;
}

/**
 * Google Drive へ音声ファイル (Blob) をアップロード
 * - 多段階アップロードアーキテクチャ:
 *   1. Multipart Upload (Google Drive 公式標準・ブラウザCORS完全対応・1リクエストでメタデータとファイルを同時作成)
 *   2. Simple Media Upload (POST uploadType=media -> PATCH metadata)
 * @param {object|Blob} arg1 引数オブジェクトまたはBlob
 * @param {string} [arg2] ファイル名 (Blob指定時)
 * @param {string} [arg3] MIMEタイプ (Blob指定時)
 * @returns {Promise<{ id: string, name: string, mimeType: string, size?: number }>}
 */
export async function uploadFileToDrive(arg1, arg2 = null, arg3 = null) {
  let name, blob, mimeType, folderName, folderId, onProgress;
  if (arg1 instanceof Blob || (arg1 && arg1.size !== undefined && typeof arg1.slice === "function")) {
    blob = arg1;
    name = (typeof arg2 === "string" ? arg2 : null) || "audio.mp3";
    mimeType = (typeof arg3 === "string" ? arg3 : null) || "audio/mpeg";
    folderName = "MUSIC-PLAYER";
    folderId = null;
    onProgress = null;
  } else if (arg1 && typeof arg1 === "object") {
    ({
      name = "audio.mp3",
      blob,
      mimeType = "audio/mpeg",
      folderName = "MUSIC-PLAYER",
      folderId = null,
      onProgress = null,
    } = arg1);
  } else {
    throw new Error("アップロードするデータが指定されていません");
  }

  const token = await getDriveToken();
  if (!token) {
    throw new Error("Google Drive に接続されていません。設定画面または連携ボタンから接続してください。");
  }

  if (onProgress) onProgress(10);

  // 保存先フォルダの解決
  let targetFolderId = folderId;
  if (!targetFolderId && folderName) {
    try {
      targetFolderId = await getOrCreateDriveFolder(folderName);
    } catch (e) {
      console.warn("[gdrive] フォルダ作成フォールバック:", e);
    }
  }

  if (onProgress) onProgress(20);

  const metadata = {
    name: name || "audio.mp3",
    mimeType: mimeType || "audio/mpeg",
  };
  if (targetFolderId) {
    metadata.parents = [targetFolderId];
  }

  // 方法 1: 2段階アップロード (POST JSON メタデータ作成 -> PATCH uploadType=media でバイナリ書き込み)
  // Google Drive 公式推奨 & 最も CORS 互換性が高く、Safari/Chrome での "Load failed" を完全に防ぐ
  try {
    if (onProgress) onProgress(30);

    const createRes = await fetch("https://www.googleapis.com/drive/v3/files?fields=id,name,mimeType", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json; charset=UTF-8",
      },
      body: JSON.stringify(metadata),
    });

    if (createRes.status === 401) {
      throw new Error("Google Drive 認証の有効期限が切れています。再接続してください。");
    }

    if (createRes.ok) {
      const createdFile = await createRes.json();
      const fileId = createdFile.id;

      if (onProgress) onProgress(50);

      // バイナリ本体を PATCH でアップロード
      const uploadRes = await fetch(`https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(fileId)}?uploadType=media`, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": mimeType || "audio/mpeg",
        },
        body: blob,
      });

      if (uploadRes.status === 401) {
        throw new Error("Google Drive 認証の有効期限が切れています。再接続してください。");
      }

      if (uploadRes.ok) {
        if (onProgress) onProgress(100);
        return {
          id: fileId,
          name: createdFile.name || name,
          mimeType: createdFile.mimeType || mimeType,
          size: blob.size,
        };
      } else {
        // メディアアップロード失敗時は空エントリを削除してクリーンアップ
        try {
          await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`, {
            method: "DELETE",
            headers: { Authorization: `Bearer ${token}` },
          });
        } catch (_) {}
      }
    }
  } catch (twoStepErr) {
    if (twoStepErr.message && twoStepErr.message.includes("有効期限")) throw twoStepErr;
    console.warn("[gdrive] 2段階アップロード失敗、代替メディアアップロードへ移行:", twoStepErr);
  }

  // 方法 2: Simple Media Upload (POST uploadType=media) + PATCH メタデータ
  if (onProgress) onProgress(60);
  const mediaRes = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=media", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": mimeType || "audio/mpeg",
    },
    body: blob,
  });

  if (!mediaRes.ok) {
    if (mediaRes.status === 401) {
      throw new Error("Google Drive 認証の有効期限が切れています。設定画面から再接続してください。");
    }
    const errMsg = await parseGoogleApiError(mediaRes, "Google Drive アップロード失敗");
    throw new Error(errMsg);
  }

  const fileData = await mediaRes.json();
  const fileId = fileData.id;

  // メタデータ（ファイル名・親フォルダ）の更新
  if (fileId && (name || targetFolderId)) {
    try {
      const patchUrl = targetFolderId
        ? `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?addParents=${encodeURIComponent(targetFolderId)}&fields=id,name,mimeType`
        : `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,name,mimeType`;

      await fetch(patchUrl, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json; charset=UTF-8",
        },
        body: JSON.stringify({ name }),
      });
    } catch (patchErr) {
      console.warn("[gdrive] メタデータ更新警告:", patchErr);
    }
  }

  if (onProgress) onProgress(100);
  return {
    id: fileId,
    name: name,
    mimeType: mimeType || "audio/mpeg",
    size: blob.size,
  };
}

/**
 * Google Drive 内の特定名前のファイルを検索
 * @param {string} fileName
 * @param {string} [folderId]
 * @returns {Promise<{ id: string, name: string, modifiedTime?: string, size?: number }|null>}
 */
export async function findDriveFileByName(fileName, folderId = null) {
  let token = await getDriveToken();
  if (!token) throw new Error("Google Drive に接続されていません");

  let q = `trashed = false and name = '${escapeDriveQueryLiteral(fileName)}'`;
  if (folderId) {
    const safeFolderId = assertValidDriveFolderId(folderId);
    q += ` and '${safeFolderId}' in parents`;
  }

  const url = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&pageSize=1&fields=files(id,name,mimeType,size,modifiedTime)&orderBy=modifiedTime desc`;
  let res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
  });

  if (res.status === 401) {
    _cachedToken = null;
    setLocalStorageToken(null, 0);
    const refreshed = await getDriveToken({ forceRefresh: true }).catch(() => null);
    if (refreshed) {
      token = refreshed;
      res = await fetch(url, {
        headers: { Authorization: `Bearer ${token}` },
      });
    }
  }

  if (!res.ok) {
    const errMsg = await parseGoogleApiError(res, `Google Drive ファイル検索に失敗しました (${res.status})`);
    throw new Error(errMsg);
  }
  const data = await res.json();
  return data.files && data.files.length > 0 ? data.files[0] : null;
}

/**
 * Google Drive 上のテキストファイル (JSON 等) の中身を取得
 * @param {string} fileId
 * @returns {Promise<string>}
 */
export async function fetchDriveTextFile(fileId) {
  const token = await getDriveToken();
  if (!token) throw new Error("Google Drive に接続されていません");

  const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
  });

  if (!res.ok) {
    const errMsg = await parseGoogleApiError(res, "同期ファイルの取得に失敗しました");
    throw new Error(errMsg);
  }

  return await res.text();
}

/**
 * Google Drive 上の同期ファイル (JSON) を保存または上書き更新
 * @param {string} fileName
 * @param {string} textContent
 * @param {string} [folderName="MUSIC-PLAYER"]
 * @returns {Promise<{ id: string, name: string, modifiedTime: string }>}
 */
export async function saveOrUpdateDriveSyncFile(fileName, textContent, folderName = "MUSIC-PLAYER") {
  let token = await getDriveToken();
  if (!token) throw new Error("Google Drive に接続されていません。設定画面から再接続してください。");

  let targetFolderId = null;
  try {
    targetFolderId = await getOrCreateDriveFolder(folderName);
  } catch (fe) {
    console.warn("[gdrive] フォルダ取得警告（ルートを検索・保存対象とします）:", fe);
  }

  let existing = null;
  try {
    existing = await findDriveFileByName(fileName, targetFolderId);
    if (!existing && targetFolderId) {
      existing = await findDriveFileByName(fileName, null);
    }
  } catch (findErr) {
    console.warn("[gdrive] 既存ファイル検索失敗:", findErr);
    throw findErr;
  }

  const blob = new Blob([textContent], { type: "application/json; charset=utf-8" });

  if (existing && existing.id) {
    // 既存ファイルを PATCH で上書き更新（fields 指定で正確な modifiedTime を取得）
    const uploadUrl = `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(existing.id)}?uploadType=media&fields=id,name,modifiedTime`;
    let res = await fetch(uploadUrl, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: blob,
    });

    if (res.status === 401) {
      _cachedToken = null;
      setLocalStorageToken(null, 0);
      const refreshed = await getDriveToken({ forceRefresh: true }).catch(() => null);
      if (refreshed) {
        token = refreshed;
        res = await fetch(uploadUrl, {
          method: "PATCH",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json; charset=utf-8",
          },
          body: blob,
        });
      }
    }

    if (res.ok) {
      const updated = await res.json();
      return {
        id: existing.id,
        name: fileName,
        modifiedTime: updated.modifiedTime || new Date().toISOString(),
      };
    }

    // 403 / 404（他端末作成ファイルの権限不足や削除済み）のみ新規作成へフォールバック。
    // 一時的な 401 / 429 / 5xx では重複ファイルを作らず例外にする。
    if (res.status !== 403 && res.status !== 404) {
      const errMsg = await parseGoogleApiError(res, `同期ファイルの更新に失敗しました (${res.status})`);
      throw new Error(errMsg);
    }
    console.warn(`[gdrive] 既存同期ファイル PATCH 失敗 (HTTP ${res.status})。他端末作成ファイルまたは削除済みのため新規作成へ自己修復フォールバックします。`);
  }

  // 既存ファイルがない場合、または 403/404 時は新規作成
  const uploaded = await uploadFileToDrive({
    name: fileName,
    blob,
    mimeType: "application/json",
    folderId: targetFolderId,
    folderName,
  });

  return {
    id: uploaded.id,
    name: fileName,
    modifiedTime: uploaded.modifiedTime || new Date().toISOString(),
  };
}

