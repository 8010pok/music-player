/**
 * ListenBrainz 送信 (Now Playing / スクロブル)
 *
 * Last.fm への送信と並行して ListenBrainz にも同じ再生を送る（二重送信）。
 * 認証は OAuth 不要で、listenbrainz.org の設定画面で取得するユーザートークンを
 * Authorization: Token <token> ヘッダで送るだけ。
 *
 * 送信仕様 (https://listenbrainz.readthedocs.io):
 *   POST https://api.listenbrainz.org/1/submit-listens
 *   - Now Playing: listen_type "playing_now"（listened_at は付けない）
 *   - スクロブル:  listen_type "single"、listened_at は再生「開始」時刻（秒）
 *     ※ ListenBrainz の Spotify 取り込みは終了時刻で記録されるが、submit-listens
 *       API の作法は開始時刻。Last.fm の timestamp とも一致する。
 *
 * トークンは秘匿情報 (settings の secrets) に保存し、ユーザ名だけ公開設定に持つ。
 * トークン未設定時は黙ってスキップする（Last.fm の未認証時と同じ挙動）。
 */

import { getSecret, setSecret, setPublic } from "../store/settings.js";

const LB_API_BASE = "https://api.listenbrainz.org/1";

/**
 * 最終送信の診断記録 (専用 localStorage キー、同期対象外)
 * 送信の成否と落ちた理由を端末上で確認できるようにするための記録のみ。
 * トークン等の秘匿情報は記録しない。
 */
const LB_DIAG_KEY = "music-player.lb-diag";

function recordLbDiag(entry) {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(LB_DIAG_KEY, JSON.stringify({ at: new Date().toISOString(), ...entry }));
  } catch {}
}

/** 最終送信の診断記録を読む (無ければ null) */
export function getLastLbDiag() {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(LB_DIAG_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

/** 保存済み ListenBrainz ユーザートークン（未設定なら null） */
export async function getLbToken() {
  const secret = (await getSecret()) || {};
  return secret.listenbrainzToken || null;
}

/**
 * トークンを検証してユーザ名を返す
 * GET /1/validate-token → { valid: true, user_name: "..." }
 */
export async function validateLbToken(token) {
  const res = await fetch(`${LB_API_BASE}/validate-token`, {
    headers: { Authorization: `Token ${token}` },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`ListenBrainz トークン検証に失敗しました (HTTP ${res.status})`);
  const data = await res.json();
  if (!data || data.valid !== true || !data.user_name) {
    throw new Error("ListenBrainz トークンが無効です");
  }
  return data.user_name;
}

/**
 * 接続: トークンを検証してから保存する（検証失敗時は保存しない）
 * @returns {Promise<string>} ユーザ名
 */
export async function connectListenBrainz(token) {
  const trimmed = String(token || "").trim();
  if (!trimmed) throw new Error("トークンが入力されていません");
  const userName = await validateLbToken(trimmed);
  await setSecret({ listenbrainzToken: trimmed });
  setPublic({ listenbrainzUser: userName });
  return userName;
}

/** 接続解除: トークンとユーザ名を消す（Last.fm 側の秘匿情報には触らない） */
export async function disconnectListenBrainz() {
  await setSecret({ listenbrainzToken: "" });
  setPublic({ listenbrainzUser: "" });
}

function cleanStr(val) {
  if (val == null) return "";
  return String(val).replace(/[\u0000-\u001F\u007F-\u009F\uFEFF]/g, "").trim();
}

function normalizeTrackNumber(raw) {
  if (raw == null) return undefined;
  const n = parseInt(String(raw).split("/")[0], 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/**
 * トラックから ListenBrainz の track_metadata を組み立てる
 * アーティスト名か曲名が無い場合は null（送信しない）
 */
function buildTrackMetadata(track) {
  if (!track) return null;
  const artist = cleanStr(track.artist);
  const title = cleanStr(track.title);
  if (!artist || !title) return null;
  const meta = { artist_name: artist, track_name: title };
  const album = cleanStr(track.album);
  if (album) meta.release_name = album;
  const additional = {};
  const trackNo = normalizeTrackNumber(track.trackNo);
  if (trackNo) additional.track_number = trackNo;
  const durSec = Number(track.duration) || 0;
  if (durSec > 0) additional.duration_ms = Math.round(durSec * 1000);
  if (Object.keys(additional).length > 0) meta.additional_info = additional;
  return meta;
}

async function submitListen(listenType, track, listenedAtSec) {
  const kind = listenType;
  const hasArtist = !!(track && cleanStr(track.artist));
  const hasTitle = !!(track && cleanStr(track.title));
  const trackMetadata = buildTrackMetadata(track);
  if (!trackMetadata) {
    recordLbDiag({ kind, result: "no_metadata", hasArtist, hasTitle });
    return;
  }
  const token = await getLbToken();
  if (!token) {
    recordLbDiag({ kind, result: "no_token", hasArtist, hasTitle });
    return; // 未接続は黙ってスキップ
  }
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    recordLbDiag({ kind, result: "offline", hasArtist, hasTitle });
    return; // オフラインはスキップ
  }
  const listen = { track_metadata: trackMetadata };
  if (listenType !== "playing_now" && listenedAtSec) listen.listened_at = listenedAtSec;
  let res;
  try {
    res = await fetch(`${LB_API_BASE}/submit-listens`, {
      method: "POST",
      headers: {
        Authorization: `Token ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ listen_type: listenType, payload: [listen] }),
      signal: AbortSignal.timeout(10000),
    });
  } catch (e) {
    recordLbDiag({ kind, result: "network_error", hasArtist, hasTitle, error: String(e?.message || e).slice(0, 120) });
    throw e;
  }
  if (!res.ok) {
    recordLbDiag({ kind, result: `http_${res.status}`, hasArtist, hasTitle });
    throw new Error(`ListenBrainz submit-listens: HTTP ${res.status}`);
  }
  recordLbDiag({ kind, result: "ok", hasArtist, hasTitle });
}

/**
 * Now Playing を送信（一過性。失敗してもキューに積まない）
 * @param {object} track
 */
export async function sendLbNowPlaying(track) {
  if (!track) return;
  try {
    await submitListen("playing_now", track, null);
  } catch (e) {
    console.warn("ListenBrainz Now Playing 送信失敗", e);
  }
}

/**
 * スクロブルを送信（listened_at は再生開始時刻）
 * v1 では失敗時にキューへ積まない（警告ログのみ）
 * @param {object} track
 * @param {number} [startedAtMs] 再生開始時刻 (ms)。省略時は現在時刻
 */
export async function sendLbScrobble(track, startedAtMs) {
  if (!track) return;
  const listenedAtSec = Math.floor((Number(startedAtMs) || Date.now()) / 1000);
  try {
    await submitListen("single", track, listenedAtSec);
  } catch (e) {
    console.warn("ListenBrainz スクロブル送信失敗", e);
  }
}
