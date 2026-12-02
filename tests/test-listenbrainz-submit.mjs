/**
 * テスト: ListenBrainz 送信 (Now Playing / スクロブル) — v1.12.0
 *
 * 実関数をモック fetch + モック localStorage で検証する。
 * - connect: validate-token でユーザ名を取得し、トークンを暗号化保存する
 * - playing_now: listened_at を付けない
 * - single (scrobble): listened_at は再生開始時刻 (秒)
 * - 未接続 / メタデータ不足では送信しない
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let passed = 0;
let total = 0;
function ok(cond, msg) {
  total++;
  if (!cond) throw new Error("assertion failed: " + msg);
  passed++;
  console.log("  ✓", msg);
}

// ---- 静的チェック -------------------------------------------------------
{
  const appCode = fs.readFileSync(path.join(__dirname, "../js/app.js"), "utf8");
  ok(appCode.includes('from "./listenbrainz/listenbrainz.js"'), "app.js imports listenbrainz module");
  ok(appCode.includes("sendLbNowPlaying(track)"), "app.js wires sendLbNowPlaying");
  ok(appCode.includes("sendLbScrobble(track, startedAtMs)"), "app.js wires sendLbScrobble with startedAtMs");

  const settingsCode = fs.readFileSync(path.join(__dirname, "../js/store/settings.js"), "utf8");
  ok(settingsCode.includes('"listenbrainzToken"'), "SECRET_KEYS includes listenbrainzToken");
  ok(settingsCode.includes("listenbrainzUser"), "PUBLIC_DEFAULTS includes listenbrainzUser");

  const viewCode = fs.readFileSync(path.join(__dirname, "../js/ui/view-settings.js"), "utf8");
  ok(viewCode.includes("ListenBrainz 連携"), "settings view has ListenBrainz section");
  ok(viewCode.includes('id="lb-token-input"') && viewCode.includes('id="btn-lb-connect"'), "settings view has token input + connect button");
  ok(viewCode.includes('id="btn-lb-disconnect"'), "settings view has disconnect button");
  ok(viewCode.includes("getLastLbDiag"), "settings view shows the last-submit diagnostics");
}

// ---- 環境スタブ (モジュール import 前に設置) -----------------------------
if (typeof globalThis.screen === "undefined") {
  globalThis.screen = { width: 1920, height: 1080, colorDepth: 24 };
}
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};

const fetchCalls = [];
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  fetchCalls.push({ url: u, init });
  if (u.includes("/validate-token")) {
    const auth = init.headers?.Authorization || "";
    if (auth === "Token good-token") {
      return { ok: true, status: 200, json: async () => ({ valid: true, user_name: "MACABRE_Cl" }) };
    }
    return { ok: true, status: 200, json: async () => ({ valid: false }) };
  }
  if (u.includes("/submit-listens")) {
    return { ok: true, status: 200, json: async () => ({ status: "ok" }) };
  }
  throw new Error("unexpected fetch: " + u);
};

const lb = await import("../js/listenbrainz/listenbrainz.js");
const settings = await import("../js/store/settings.js");

const track = {
  id: "t1",
  title: "PANDORA",
  artist: "SiM",
  album: "Pandora",
  duration: 247,
  trackNo: "3/13",
};

// ---- 接続フロー ----------------------------------------------------------
{
  const user = await lb.connectListenBrainz("good-token");
  ok(user === "MACABRE_Cl", "connectListenBrainz returns validated user name");
  ok((await lb.getLbToken()) === "good-token", "token round-trips through encrypted secrets");
  ok(settings.getPublic().listenbrainzUser === "MACABRE_Cl", "listenbrainzUser saved to public settings");

  let threw = false;
  try {
    await lb.connectListenBrainz("bad-token");
  } catch {
    threw = true;
  }
  ok(threw, "invalid token is rejected");
  ok((await lb.getLbToken()) === "good-token", "failed connect does not overwrite stored token");
}

// ---- Now Playing ----------------------------------------------------------
{
  fetchCalls.length = 0;
  await lb.sendLbNowPlaying(track);
  const submits = fetchCalls.filter((c) => c.url.includes("/submit-listens"));
  ok(submits.length === 1, "now playing sends exactly one submit-listens");
  const body = JSON.parse(submits[0].init.body);
  ok(submits[0].init.headers.Authorization === "Token good-token", "Authorization: Token header is set");
  ok(body.listen_type === "playing_now", "listen_type is playing_now");
  ok(!("listened_at" in body.payload[0]), "playing_now has no listened_at");
  const md = body.payload[0].track_metadata;
  ok(md.artist_name === "SiM" && md.track_name === "PANDORA" && md.release_name === "Pandora", "track_metadata carries artist/track/release");
  ok(md.additional_info?.track_number === 3, "track_number normalized from '3/13' to 3");
  ok(md.additional_info?.duration_ms === 247000, "duration_ms derived from seconds");
}

// ---- スクロブル ------------------------------------------------------------
{
  fetchCalls.length = 0;
  const startedAtMs = 1764565200123;
  await lb.sendLbScrobble(track, startedAtMs);
  const submits = fetchCalls.filter((c) => c.url.includes("/submit-listens"));
  ok(submits.length === 1, "scrobble sends exactly one submit-listens");
  const body = JSON.parse(submits[0].init.body);
  ok(body.listen_type === "single", "scrobble listen_type is single");
  ok(body.payload[0].listened_at === Math.floor(startedAtMs / 1000), "listened_at is the playback START time (seconds)");
  const diagOk = lb.getLastLbDiag();
  ok(diagOk && diagOk.result === "ok" && diagOk.kind === "single", "diagnostics record the successful scrobble");
}

// ---- 送信しないケース -------------------------------------------------------
{
  fetchCalls.length = 0;
  await lb.sendLbNowPlaying({ id: "x", title: "No Artist", artist: "" });
  await lb.sendLbScrobble({ id: "y", title: "", artist: "SiM" }, Date.now());
  ok(fetchCalls.filter((c) => c.url.includes("/submit-listens")).length === 0, "tracks missing artist/title are not sent");
  const diagMeta = lb.getLastLbDiag();
  ok(diagMeta && diagMeta.result === "no_metadata" && diagMeta.hasTitle === false, "diagnostics record no_metadata with field presence");

  await lb.disconnectListenBrainz();
  ok(!(await lb.getLbToken()), "disconnect clears the token");
  ok(settings.getPublic().listenbrainzUser === "", "disconnect clears listenbrainzUser");
  fetchCalls.length = 0;
  await lb.sendLbNowPlaying(track);
  await lb.sendLbScrobble(track, Date.now());
  ok(fetchCalls.filter((c) => c.url.includes("/submit-listens")).length === 0, "nothing is sent after disconnect");
  const diagToken = lb.getLastLbDiag();
  ok(diagToken && diagToken.result === "no_token", "diagnostics record no_token after disconnect");
}

console.log(`\ntest-listenbrainz-submit: ${passed}/${total} passed`);
if (passed !== total) process.exit(1);
console.log("All ListenBrainz submit tests passed! ✓");
