/**
 * test-ipad-playback-and-skip-guard.mjs
 *
 * iPad 実機報告の以下 2 件の修正を検証する単体テスト:
 * 1. iPad プレイヤー画面で再生・停止しても音が鳴らない（無音アンロック WAV 残留・エラー/破棄ストリーム復帰）
 * 2. 曲を再生中に勝手に次の曲へ飛ぶ（途中切断 ended ガード & onTimeUpdate 実測 duration 必須化）
 */

import { ok, strictEqual } from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let passed = 0;

function test(name, fn) {
  fn();
  passed++;
  console.log(`  ✓ ${name}`);
}

async function asyncTest(name, fn) {
  await fn();
  passed++;
  console.log(`  ✓ ${name}`);
}

class MockAudioElement {
  constructor(id) {
    this.id = id;
    this._src = "";
    this.paused = true;
    this.ended = false;
    this.loop = false;
    this.muted = false;
    this.volume = 1;
    this.playbackRate = 1;
    this.currentTime = 0;
    this.duration = NaN;
    this.readyState = 4;
    this.networkState = 1;
    this.error = null;
    this.playCalls = 0;
    this.pauseCalls = 0;
    this.loadCalls = 0;
    this.listeners = new Map();
    this.playImpl = async () => {
      this.paused = false;
    };
  }
  get src() { return this._src; }
  set src(v) { this._src = v || ""; }
  get currentSrc() { return this._src; }
  removeAttribute(name) {
    if (name === "src") this._src = "";
  }
  setAttribute() {}
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) {
    this.listeners.get(type)?.delete(fn);
  }
  dispatchEvent(ev) {
    const type = typeof ev === "string" ? ev : ev.type;
    const eventObj = typeof ev === "string" ? { type } : ev;
    Object.defineProperty(eventObj, "target", { value: this, configurable: true });
    Object.defineProperty(eventObj, "currentTarget", { value: this, configurable: true });
    for (const fn of [...(this.listeners.get(type) || [])]) {
      fn(eventObj);
    }
    return true;
  }
  play() {
    this.playCalls++;
    return Promise.resolve().then(() => this.playImpl());
  }
  pause() {
    this.pauseCalls++;
    this.paused = true;
  }
  load() {
    this.loadCalls++;
  }
}

const mockMainEl = new MockAudioElement("audio-el");
const mockStreamEl = new MockAudioElement("stream-audio-el");

globalThis.window = {
  location: { href: "https://example.com/#/player", origin: "https://example.com" },
  addEventListener: () => {},
  removeEventListener: () => {},
  matchMedia: () => ({ matches: false }),
};
globalThis.document = {
  hidden: false,
  visibilityState: "visible",
  getElementById: (id) => (id === "audio-el" ? mockMainEl : id === "stream-audio-el" ? mockStreamEl : null),
  createElement: () => ({ style: {}, appendChild() {}, remove() {} }),
  addEventListener: () => {},
  removeEventListener: () => {},
  body: { appendChild() {} },
};
Object.defineProperty(globalThis, "navigator", {
  value: {
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
    platform: "MacIntel",
    maxTouchPoints: 5,
    onLine: true,
    audioSession: { type: "auto" },
    mediaSession: {
      playbackState: "none",
      metadata: null,
      setActionHandler() {},
      setPositionState() {},
    },
  },
  configurable: true,
});
globalThis.MediaMetadata = class MediaMetadata {
  constructor(init) { Object.assign(this, init); }
};
if (!globalThis.URL.createObjectURL) {
  let u = 0;
  globalThis.URL.createObjectURL = () => `blob:https://example.com/mock-${++u}`;
  globalThis.URL.revokeObjectURL = () => {};
}

const { appState } = await import("../js/state.js");
const { putMemoryBlob } = await import("../js/store/library-db.js");
const { detectAudioMimeFromMagic } = await import("../js/gdrive/drive-service.js");
const { capRangeHeader } = await import("../api/drive-stream.js");
const {
  _setAudioElementsForTest,
  beginPlaybackSession,
  getCurrentPlaybackSession,
  togglePlay,
  executePlay,
  detectPrematureEnded,
  shouldAcceptAudioDuration,
  ensurePlayableAudioBlob,
  isCachedBlobSuspect,
  detachIdbBlobForPlayback,
  buildLivePlaybackSnapshot,
  getLastPlaybackDiagnostics,
  attemptCachedBlobRecovery,
  applyTrackVolume,
  setVolume,
  setQueueAndPlay,
  isAudioElementPlayingSilentPrimer,
  _prepareStandbyForTest,
  _teardownStandbyForTest,
} = await import("../js/player/audio-engine.js");

_setAudioElementsForTest(mockMainEl, mockStreamEl);

console.log("=== 1. iPad プレイヤー画面の再生・停止 無音バグ修正の検証 ===");

await asyncTest("1-1. 無音アンロック WAV が src に残留していても togglePlay() で実音源を loadAndPlay すること", async () => {
  const track = { id: "ipad-silent-1", title: "FLAC Song", duration: 240, format: "flac" };
  putMemoryBlob(track.id, new Blob(["fLaC-mock-data"], { type: "audio/flac" }));
  appState.set({ currentTrack: track, duration: 240, currentTime: 35, isPlaying: false, playbackStatus: "paused" });

  // 初回 pointerdown アンロック直後を模擬: SILENT_AUDIO_URI が src に入り、まだ再生中(!paused)
  mockMainEl.src = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=";
  mockMainEl.paused = false;
  mockMainEl.loop = true;
  mockMainEl.pauseCalls = 0;
  mockMainEl.playCalls = 0;
  ok(isAudioElementPlayingSilentPrimer(mockMainEl), "silent primer must be detected");

  await togglePlay();

  strictEqual(mockMainEl.pauseCalls, 0, "togglePlay must NOT pause when only silent primer is playing");
  ok(mockMainEl.src.startsWith("blob:"), `real track blob URL must be loaded, got: ${mockMainEl.src}`);
  strictEqual(mockMainEl.loop, false, "loop must be disabled for real playback");
  ok(mockMainEl.playCalls >= 1, "real track play() must be invoked");
});

await asyncTest("1-2. 無音アンロック WAV が再生完了(paused=true)で残留していても executePlay() が実音源をロードすること", async () => {
  const track = { id: "ipad-silent-2", title: "FLAC Song 2", duration: 200, format: "flac" };
  putMemoryBlob(track.id, new Blob(["fLaC-mock-data-2"], { type: "audio/flac" }));
  appState.set({ currentTrack: track, duration: 200, currentTime: 18, isPlaying: false, playbackStatus: "paused" });

  mockMainEl.src = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=";
  mockMainEl.paused = true;
  mockMainEl.ended = true;
  mockMainEl.currentTime = 0.1;
  mockMainEl.playCalls = 0;

  const okRes = await executePlay({ fromUserGesture: true });
  strictEqual(okRes, true, "executePlay must succeed by loading the real track");
  ok(mockMainEl.src.startsWith("blob:"), `real track blob URL must replace silent WAV, got: ${mockMainEl.src}`);
  strictEqual(mockMainEl.currentTime, 18, "saved playback position must be restored");
  mockMainEl.ended = false;
});

await asyncTest("1-3. セッションが error 状態や ended/muted の要素でもユーザー操作の再生で自動復旧すること", async () => {
  const track = { id: "ipad-recover-3", title: "Recover Track", duration: 180, format: "flac" };
  putMemoryBlob(track.id, new Blob(["fLaC-mock-data-3"], { type: "audio/flac" }));
  appState.set({ currentTrack: track, duration: 180, currentTime: 64, isPlaying: false, playbackStatus: "error" });

  const oldSession = beginPlaybackSession(track, 0, 0);
  oldSession.activeElement = mockMainEl;
  oldSession.playbackStatus = "error";
  mockMainEl.src = "blob:https://example.com/stale-dead";
  mockMainEl.currentTime = 0;
  mockMainEl.paused = true;
  mockMainEl.muted = true;
  mockMainEl.playCalls = 0;

  const res = await executePlay({ fromUserGesture: true });
  strictEqual(res, true, "executePlay must recover errored session on user gesture");
  ok(getCurrentPlaybackSession() !== oldSession, "recovery must start a fresh session");
  ok(mockMainEl.src.startsWith("blob:") && mockMainEl.src !== "blob:https://example.com/stale-dead", "fresh blob URL must be loaded");
  strictEqual(mockMainEl.currentTime, 64, "must resume from saved position");
  mockMainEl.muted = false;
});

await asyncTest("1-4. 再生要素の play() が破棄エラー等で失敗してもユーザー操作時は loadAndPlay で復帰すること", async () => {
  const track = { id: "ipad-recover-4", title: "Recover On Reject", duration: 210, format: "flac" };
  putMemoryBlob(track.id, new Blob(["fLaC-mock-data-4"], { type: "audio/flac" }));
  appState.set({ currentTrack: track, duration: 210, currentTime: 50, isPlaying: false, playbackStatus: "paused" });

  const session = beginPlaybackSession(track, 0, 0);
  session.activeElement = mockMainEl;
  session.sourceType = "cached_blob";
  mockMainEl.src = "blob:https://example.com/broken-src";
  mockMainEl.currentTime = 50;
  mockMainEl.paused = true;
  mockMainEl.readyState = 4;
  mockMainEl.networkState = 1;
  mockMainEl.ended = false;
  let calls = 0;
  mockMainEl.playImpl = async () => {
    calls++;
    if (calls === 1) {
      const e = new Error("The media resource was evicted");
      e.name = "NotSupportedError";
      throw e;
    }
    mockMainEl.paused = false;
  };

  const res = await executePlay({ fromUserGesture: true });
  strictEqual(res, true, "executePlay must recover via loadAndPlay on non-NotAllowedError rejection");
  ok(getCurrentPlaybackSession() !== session, "must create a fresh recovery session");
  mockMainEl.playImpl = async () => { mockMainEl.paused = false; };
});

console.log("=== 2. 再生中の勝手な次曲スキップ防止の検証 ===");

test("2-1. detectPrematureEnded: 曲の途中での ended を正確に検出し、正常終了や短尺曲は通過させること", () => {
  // Drive ストリーミング中: 240秒の曲の 65秒で切断
  const resMidStream = detectPrematureEnded(
    { currentTime: 65, duration: 240 },
    { id: "gd-1", duration: 240 },
    { sourceType: "drive_proxy_stream" }
  );
  strictEqual(resMidStream.premature, true, "65s / 240s on stream must be detected as premature");

  // ローカル FLAC: 210秒の曲の 80秒で異常 ended
  const resMidLocal = detectPrematureEnded(
    { currentTime: 80, duration: 210 },
    { id: "loc-1", duration: 210 },
    { sourceType: "cached_blob" }
  );
  strictEqual(resMidLocal.premature, true, "80s / 210s on local blob must be detected as premature");

  // 正常終了: 240秒の曲の 239.2秒
  const resNormal = detectPrematureEnded(
    { currentTime: 239.2, duration: 240 },
    { id: "gd-1", duration: 240 },
    { sourceType: "drive_proxy_stream" }
  );
  strictEqual(resNormal.premature, false, "239.2s / 240s is a genuine track end");

  // 短尺曲 (10秒)
  const resShort = detectPrematureEnded(
    { currentTime: 4, duration: 10 },
    { id: "short-1", duration: 10 },
    { sourceType: "cached_blob" }
  );
  strictEqual(resShort.premature, false, "Short tracks (<15s) must not trigger premature guard");

  // ローカルファイルで DB メタデータの duration だけが過大(240s)で実尺は 90s の場合
  const resRealShort = detectPrematureEnded(
    { currentTime: 89.5, duration: 90 },
    { id: "loc-2", duration: 240 },
    { sourceType: "cached_blob" }
  );
  strictEqual(resRealShort.premature, false, "Local blob uses real audioEl.duration (90s), not stale metadata");

  // 再生未進行 (cur=0) は誤検知しない
  const resZero = detectPrematureEnded(
    { currentTime: 0, duration: 200 },
    { id: "loc-3", duration: 200 },
    { sourceType: "cached_blob" }
  );
  strictEqual(resZero.premature, false, "cur=0 must not trigger premature guard");
});

await asyncTest("2-2. 再生中に途中位置で ended が発火しても次の曲へ飛ばず、同じ曲の同位置から復帰すること", async () => {
  const trackA = { id: "skip-guard-a", title: "Track A", duration: 240, format: "flac" };
  const trackB = { id: "skip-guard-b", title: "Track B", duration: 200, format: "flac" };
  putMemoryBlob(trackA.id, new Blob(["fLaC-A"], { type: "audio/flac" }));
  putMemoryBlob(trackB.id, new Blob(["fLaC-B"], { type: "audio/flac" }));

  await setQueueAndPlay([trackA, trackB], 0);
  await new Promise((r) => setTimeout(r, 15));

  // Track A の 72秒地点で再生中に異常 ended が発火した状況を再現
  const sess = beginPlaybackSession(trackA, 0, 0);
  sess.activeElement = mockMainEl;
  sess.sourceType = "cached_blob";
  mockMainEl.src = "blob:https://example.com/track-a";
  mockMainEl.duration = 240;
  mockMainEl.currentTime = 72.4;
  mockMainEl.paused = false;
  appState.set({ currentTrack: trackA, duration: 240, currentTime: 72.4, isPlaying: true });

  mockMainEl.dispatchEvent(new Event("ended"));
  await new Promise((r) => setTimeout(r, 20));

  strictEqual(appState.get().currentTrack?.id, trackA.id, "Must NOT skip to Track B on premature ended at 72.4s/240s");
  ok(Math.abs((appState.get().currentTime || 0) - 72.4) < 1, "Must preserve resume position (~72.4s)");
});

test("2-3. onTimeUpdate の終端フォールバックは実測 audioEl.duration (realAudioDur > 0 && isAcceptable) を必須とすること", () => {
  const aeCode = fs.readFileSync(path.join(__dirname, "../js/player/audio-engine.js"), "utf-8");
  const idx = aeCode.indexOf("const endThreshold = Math.min(0.40");
  ok(idx > 0, "endThreshold must exist in onTimeUpdate");
  const condBlock = aeCode.slice(Math.max(0, idx - 400), idx);
  ok(condBlock.includes("realAudioDur > 0"), "onTimeUpdate fallback must require realAudioDur > 0");
  ok(condBlock.includes("isAcceptable"), "onTimeUpdate fallback must require isAcceptable");
});

console.log("=== 3. cached_blob MEDIA_ERR_SRC_NOT_SUPPORTED (code=4) 予防・自己修復の検証 ===");

test("3-1. ensurePlayableAudioBlob: octet-stream や空 MIME を正しい audio/* へ補正し、空/HTML/JSON を拒否すること", () => {
  const octetMp3 = new Blob([new Uint8Array([0x49, 0x44, 0x33, 0x03])], { type: "application/octet-stream" });
  const fixedMp3 = ensurePlayableAudioBlob(octetMp3, { id: "gd-mp3", format: "mp3", mimeType: "audio/mpeg" });
  strictEqual(fixedMp3.type, "audio/mpeg", "octet-stream mp3 must be normalized to audio/mpeg");

  const emptyFlac = new Blob([new Uint8Array([0x66, 0x4c, 0x61, 0x43])], { type: "" });
  const fixedFlac = ensurePlayableAudioBlob(emptyFlac, { id: "gd-flac", format: "flac" });
  strictEqual(fixedFlac.type, "audio/flac", "empty MIME flac must be normalized to audio/flac");

  const emptyBlob = new Blob([], { type: "audio/mpeg" });
  strictEqual(ensurePlayableAudioBlob(emptyBlob, { id: "gd-empty", format: "mp3" }), null, "0-byte blob must be rejected");

  const htmlBlob = new Blob(["<!DOCTYPE html><html>error</html>"], { type: "text/html" });
  strictEqual(ensurePlayableAudioBlob(htmlBlob, { id: "gd-html", format: "mp3" }), null, "HTML error blob must be rejected");
});

test("3-2. detectAudioMimeFromMagic: 主要フォーマットのマジックバイトを正確に判定すること", () => {
  strictEqual(detectAudioMimeFromMagic(new Uint8Array([0x66, 0x4c, 0x61, 0x43])), "audio/flac");
  strictEqual(detectAudioMimeFromMagic(new Uint8Array([0x49, 0x44, 0x33, 0x03])), "audio/mpeg");
  strictEqual(detectAudioMimeFromMagic(new Uint8Array([0xff, 0xfb, 0x90, 0x64])), "audio/mpeg");
  strictEqual(detectAudioMimeFromMagic(new Uint8Array([0x4f, 0x67, 0x67, 0x53])), "audio/ogg");
  strictEqual(detectAudioMimeFromMagic(new Uint8Array([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70])), "audio/mp4");
  strictEqual(detectAudioMimeFromMagic(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45])), "audio/wav");
});

await asyncTest("3-3. cached_blob の MediaError code=4 (MEDIA_ERR_SRC_NOT_SUPPORTED) 発生時に Drive ストリーム再構築へ自己修復すること", async () => {
  const driveTrack = {
    id: "gd-1997testzyXx",
    driveFileId: "1997testzyXx",
    title: "Drive MP3 Track",
    duration: 210,
    format: "mp3",
    mimeType: "audio/mpeg",
  };
  appState.set({ currentTrack: driveTrack, duration: 210, currentTime: 0, isPlaying: false });
  const badSession = beginPlaybackSession(driveTrack, 0, 0);
  badSession.activeElement = mockMainEl;
  badSession.sourceType = "cached_blob";
  mockMainEl.src = "blob:https://music-player-gold-kappa.vercel.app/d3fc9c39-7425-4a69-85ad-6f67b6fb280e";
  mockMainEl.readyState = 0;
  mockMainEl.networkState = 3;
  mockMainEl.error = { code: 4 };

  const recovered = await attemptCachedBlobRecovery(badSession, driveTrack, badSession.playAttemptId, mockMainEl.error);
  strictEqual(recovered, true, "Drive cached_blob code=4 must trigger automatic recovery instead of fatal error");
  strictEqual(badSession.isStale, true, "broken cached_blob session must be marked stale");
  ok(getCurrentPlaybackSession() !== badSession, "a new recovery playback session must be started");
  mockMainEl.error = null;
});

console.log("=== 4. v1.17.3 途中無音・途中スキップ・iPhone/iPad操作不能 対策の検証 ===");

test("4-1. capRangeHeader: iOS/iPadOS AVPlayer の40秒音切れを防ぐためクライアント要求 Range を短縮せず通すこと", () => {
  strictEqual(capRangeHeader("bytes=0-"), "bytes=0-", "open-ended range must be preserved");
  strictEqual(capRangeHeader("bytes=0-50000000"), "bytes=0-50000000", "closed range from AVPlayer must never be truncated to 4MB");
  strictEqual(capRangeHeader("  bytes=0-1023  "), "bytes=0-1023", "whitespace must be trimmed");
});

test("4-2. shouldAcceptAudioDuration: 保存 duration 未取得時でもファイルサイズに不整合な極短尺を拒否すること", () => {
  strictEqual(shouldAcceptAudioDuration(0, 39, { fileSize: 10_000_000, isFlac: false }), false, "10MB MP3 reported as 39s must be rejected");
  strictEqual(shouldAcceptAudioDuration(0, 240, { fileSize: 10_000_000, isFlac: false }), true, "10MB MP3 reported as 240s must be accepted");
  strictEqual(shouldAcceptAudioDuration(0, 10, { fileSize: 40_000_000, isFlac: true }), false, "40MB FLAC reported as 10s must be rejected");
  strictEqual(shouldAcceptAudioDuration(0, 220, { fileSize: 40_000_000, isFlac: true }), true, "40MB FLAC reported as 220s must be accepted");
});

await asyncTest("4-3. applyTrackVolume 後の遅延 volumechange (macrotask) が state.userVolume を減衰破壊しないこと", async () => {
  setVolume(1.0);
  const normTrack = { id: "norm-1", normalized: true, normalizedType: "non-destructive", normalizedGainDb: -12 };
  applyTrackVolume(mockMainEl, normTrack);
  ok(mockMainEl.volume < 0.3, `normalized volume should be attenuated, got ${mockMainEl.volume}`);
  // microtask 完了後（Safari の macrotask volumechange を模擬）
  await Promise.resolve();
  await Promise.resolve();
  mockMainEl.dispatchEvent(new Event("volumechange"));
  // 次曲（通常曲）に適用したとき、userVolume が 1.0 のまま保たれていること
  const normalTrack = { id: "normal-2" };
  applyTrackVolume(mockMainEl, normalTrack);
  strictEqual(mockMainEl.volume, 1.0, "userVolume must NOT compound-decay after normalized track volumechange");
});

test("4-4. iPhone / iPad (isAppleDevice=true) では prepareStandby が要素切替スタンバイを作らないこと", () => {
  _teardownStandbyForTest();
  const rec = _prepareStandbyForTest({ id: "apple-sb-1", title: "Track", duration: 180 }, new Blob(["audio"], { type: "audio/mpeg" }));
  strictEqual(rec, null, "Apple devices must stay on single active audio element for AVAudioSession stability");
});

test("4-5. eq.js: onEqContextStateChange と audio-engine.js の statechange / onTimeUpdate 自動復旧配線が存在すること", () => {
  const eqCode = fs.readFileSync(path.join(__dirname, "../js/player/eq.js"), "utf-8");
  const aeCode = fs.readFileSync(path.join(__dirname, "../js/player/audio-engine.js"), "utf-8");
  ok(eqCode.includes("export function onEqContextStateChange("), "eq.js must export onEqContextStateChange");
  ok(eqCode.includes('addEventListener("statechange"'), "eq.js must listen for AudioContext statechange");
  ok(aeCode.includes("onEqContextStateChange("), "audio-engine.js must subscribe to onEqContextStateChange");
  ok(aeCode.includes("lastEqCtxCheckAt"), "audio-engine.js must check AudioContext state periodically in onTimeUpdate");
  ok(aeCode.includes("shouldOnlyUseCached"), "schedulePreload must not fetch uncached Drive tracks while proxy streaming is enabled");
});

test("4-6. app.js & view-player.js & views.css: SW リロード遅延・seekBar 安全弁・touch-action 対策が入っていること", () => {
  const appCode = fs.readFileSync(path.join(__dirname, "../js/app.js"), "utf-8");
  const vpCode = fs.readFileSync(path.join(__dirname, "../js/ui/view-player.js"), "utf-8");
  const cssCode = fs.readFileSync(path.join(__dirname, "../css/views.css"), "utf-8");
  ok(appCode.includes("triggerReloadOnce"), "app.js must defer SW controllerchange reload while playing");
  ok(vpCode.includes("armSeekSafetyReset"), "view-player.js must guard seekBar isSeeking against stuck touch events");
  ok(cssCode.includes("touch-action: manipulation"), "views.css must set touch-action: manipulation on player controls");
});

console.log("\n=== 5. ダウンロード済み・キャッシュ済み音源 (cached_blob) の途中切断検知・自己修復の検証 ===");

test("5-1. isCachedBlobSuspect: 空/HTML/JSON と fileSize 比 98% 未満の不完全 Drive キャッシュを検知すること", () => {
  strictEqual(isCachedBlobSuspect(null, { id: "gd-a", fileSize: 5_000_000 }), true, "null blob must be suspect");
  strictEqual(isCachedBlobSuspect(new Blob([], { type: "audio/mpeg" }), { id: "gd-a", fileSize: 5_000_000 }), true, "0-byte blob must be suspect");
  strictEqual(isCachedBlobSuspect(new Blob(["<html>err</html>"], { type: "text/html" }), { id: "gd-a", fileSize: 5_000_000 }), true, "HTML blob must be suspect");

  const truncated = { size: 2_000_000, type: "audio/mpeg" };
  strictEqual(isCachedBlobSuspect(truncated, { id: "gd-trunc", fileSize: 5_000_000 }), true, "40% truncated Drive blob must be suspect");

  const complete = { size: 4_950_000, type: "audio/mpeg" };
  strictEqual(isCachedBlobSuspect(complete, { id: "gd-ok", fileSize: 5_000_000 }), false, "99% Drive blob must be accepted");

  const localSmall = { size: 100_000, type: "audio/mpeg" };
  strictEqual(isCachedBlobSuspect(localSmall, { id: "local-1", fileSize: 5_000_000 }), false, "non-Drive local blob should not be rejected by fileSize check");
});

test("5-2. detectPrematureEnded: 途中切断した Drive cached_blob (elDur=90, track.duration=240) を誤って正常終了扱いしないこと", () => {
  const res = detectPrematureEnded(
    { currentTime: 90, duration: 90 },
    { id: "gd-trunc-1", duration: 240, fileSize: 8_000_000 },
    { sourceType: "cached_blob" }
  );
  strictEqual(res.premature, true, "truncated Drive cached_blob must trigger premature ended recovery");
  strictEqual(res.isTruncatedDriveCache, true, "must flag isTruncatedDriveCache=true");
  strictEqual(res.expectedDuration, 240, "must use track.duration when cached blob is truncated");
});

test("5-3. drive-service / library-db / audio-engine: Content-Length 検証・0バイト破棄・revoke 猶予 8s が入っていること", () => {
  const dsCode = fs.readFileSync(path.join(__dirname, "../js/gdrive/drive-service.js"), "utf-8");
  const dbCode = fs.readFileSync(path.join(__dirname, "../js/store/library-db.js"), "utf-8");
  const aeCode = fs.readFileSync(path.join(__dirname, "../js/player/audio-engine.js"), "utf-8");
  ok(dsCode.includes("expectedTotal > 0 && resBlob.size < expectedTotal"), "drive-service must reject truncated res.blob()");
  ok(dsCode.includes("total > 0 && loaded < total"), "drive-service must reject truncated streamed downloads");
  ok(dbCode.includes("row.blob.size <= 0"), "library-db getBlob must discard 0-byte cached blobs");
  ok(aeCode.includes("_skipTruncatedCacheRetry"), "audio-engine must guard truncated cache eviction retry");
  ok(aeCode.includes("8000"), "audio-engine must wait 8000ms before revoking old blob URLs");
});

await asyncTest("5-4. detachIdbBlobForPlayback: IDB Blob をインメモリデタッチし、マジックバイトで MIME を補正、HTML/JSON 破損データを拒否すること", async () => {
  const flacBytes = new Uint8Array([0x66, 0x4c, 0x61, 0x43, 0x00, 0x00, 0x00, 0x22]);
  const rawFlac = new Blob([flacBytes], { type: "application/octet-stream" });
  const detachedFlac = await detachIdbBlobForPlayback(rawFlac, { id: "gd-flac-1", format: "mp3" });
  ok(detachedFlac && detachedFlac.type === "audio/flac", "magic bytes fLaC must force audio/flac");
  strictEqual(detachedFlac._detachedInMemory, true, "detached blob must be flagged in-memory");

  const mp3Bytes = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00]);
  const rawMp3 = new Blob([mp3Bytes], { type: "" });
  const detachedMp3 = await detachIdbBlobForPlayback(rawMp3, { id: "gd-mp3-1" });
  ok(detachedMp3 && detachedMp3.type === "audio/mpeg", "magic bytes ID3 must force audio/mpeg");

  const htmlGarbage = new Blob(["<!DOCTYPE html><html>error</html>"], { type: "application/octet-stream" });
  strictEqual(await detachIdbBlobForPlayback(htmlGarbage, { id: "gd-bad-1" }), null, "HTML garbage disguised as octet-stream must be rejected");
});

test("5-5. buildLivePlaybackSnapshot / getLastPlaybackDiagnostics: エラー未発生でもライブ再生診断が含まれること", () => {
  _setAudioElementsForTest(mockMainEl, mockStreamEl);
  const track = { id: "gd-live-1", title: "東京病", duration: 300, fileSize: 32_000_000, format: "flac" };
  const s = beginPlaybackSession(track, 0, 0);
  s.sourceType = "cached_blob";
  s.isCached = true;
  s.cachedBlobSize = 32_000_000;
  mockMainEl.currentTime = 40.5;
  mockMainEl.duration = 300;
  mockMainEl.paused = false;

  const snap = buildLivePlaybackSnapshot();
  ok(snap, "live snapshot must be generated for active playback");
  strictEqual(snap.sourceType, "cached_blob");
  strictEqual(snap.cached, true);
  strictEqual(snap.cachedBlobSize, 32_000_000);
  strictEqual(snap.currentTime, 40.5);

  const diag = getLastPlaybackDiagnostics();
  ok(diag && diag.livePlayback, "getLastPlaybackDiagnostics must include livePlayback");
  strictEqual(diag.livePlayback.cachedBlobSize, 32_000_000);
});

console.log("\n=== 6. 他アプリ動画再生(Twitter等)割り込み後の端末プレイヤー再開の検証 ===");

await asyncTest("6-1. 他アプリ割り込みで要素が networkState=3 に破棄されていても端末プレイヤーの executePlay() で復帰すること", async () => {
  _setAudioElementsForTest(mockMainEl, mockStreamEl);
  const track = { id: "ext-evict-1", title: "Interrupted Track", duration: 220 };
  putMemoryBlob(track.id, new Blob(["ID3-mock-mp3-data"], { type: "audio/mpeg" }));
  appState.set({ currentTrack: track, duration: 220, currentTime: 52, isPlaying: false, playbackStatus: "paused" });

  const s = beginPlaybackSession(track, 0, 0);
  s.activeElement = mockMainEl;
  s.sourceType = "cached_blob";
  mockMainEl.src = "blob:https://example.com/evicted-after-twitter";
  mockMainEl.currentTime = 52;
  mockMainEl.paused = true;
  mockMainEl.networkState = 3; // NETWORK_NO_SOURCE (iOS background eviction)

  const okRes = await executePlay(); // fromUserGesture=false (MediaSession / 端末プレイヤー)
  strictEqual(okRes, true, "external MediaSession executePlay must recover evicted element");
  ok(getCurrentPlaybackSession() !== s, "loadAndPlay must start a fresh playback session");
  mockMainEl.networkState = 1;
});

await asyncTest("6-2. 端末プレイヤーの executePlay() で NotSupportedError が返った場合に loadAndPlay で自動復旧すること", async () => {
  _setAudioElementsForTest(mockMainEl, mockStreamEl);
  const track = { id: "ext-notsup-1", title: "Dead Pipeline Track", duration: 200 };
  putMemoryBlob(track.id, new Blob(["ID3-mock-mp3-data"], { type: "audio/mpeg" }));
  appState.set({ currentTrack: track, duration: 200, currentTime: 33, isPlaying: false, playbackStatus: "paused" });

  const s = beginPlaybackSession(track, 0, 0);
  s.activeElement = mockMainEl;
  s.sourceType = "cached_blob";
  mockMainEl.src = "blob:https://example.com/dead-after-twitter";
  mockMainEl.currentTime = 33;
  mockMainEl.paused = true;
  mockMainEl.networkState = 1;
  let firstCall = true;
  mockMainEl.playImpl = async () => {
    if (firstCall) {
      firstCall = false;
      const err = new Error("The media resource is not supported");
      err.name = "NotSupportedError";
      throw err;
    }
    mockMainEl.paused = false;
  };

  const okRes = await executePlay(); // fromUserGesture=false
  strictEqual(okRes, true, "external MediaSession executePlay must recover on NotSupportedError");
  ok(getCurrentPlaybackSession() !== s, "loadAndPlay must replace dead pipeline session");
  mockMainEl.playImpl = null;
});

test("6-3. audio-engine.js: 端末プレイヤー再開で resumeSessionActivator / armResumeWatchdog / audioSession statechange / onPause 再同期が配線されていること", () => {
  const aeCode = fs.readFileSync(path.join(__dirname, "../js/player/audio-engine.js"), "utf-8");
  const execPlayIdx = aeCode.indexOf("export async function executePlay");
  const togglePlayIdx = aeCode.indexOf("export async function togglePlay");
  const execPlayBlock = aeCode.slice(execPlayIdx, togglePlayIdx);
  ok(execPlayBlock.includes("resumeSessionActivator().catch(() => {});"), "executePlay must wake AVAudioSession via resumeSessionActivator");
  ok(execPlayBlock.includes("armResumeWatchdog();"), "executePlay must arm resume watchdog after play resolves");
  ok(aeCode.includes('audio_session_statechange'), "setupAudioSession must monitor navigator.audioSession statechange");
  ok(aeCode.includes('audio_paused_event'), "onPause must log system interruption vs user pause");
});

test("6-4. app.js & audio-engine.js: SW リロードの読み込み中/再接続待ち遅延と診断永続化・無音プライマー判定が機能すること", () => {
  const appCode = fs.readFileSync(path.join(__dirname, "../js/app.js"), "utf-8");
  ok(appCode.includes('s.playbackStatus === "loading"'), "app.js must defer SW reload while loading");
  ok(appCode.includes('s.playbackStatus === "drive_reconnect_required"'), "app.js must defer SW reload during drive reconnect wait");
  ok(appCode.includes("music-player.last-sw-reload-at"), "app.js must record last SW reload timestamp");

  const aeCode = fs.readFileSync(path.join(__dirname, "../js/player/audio-engine.js"), "utf-8");
  ok(aeCode.includes("LAST_PLAYBACK_DIAG_KEY"), "audio-engine must persist last playback diagnostics across reloads");
  ok(aeCode.includes("if (isAudioElementPlayingSilentPrimer(targetEl)) return;"), "onPause must ignore silent unlock WAV");

  _setAudioElementsForTest(mockMainEl, mockStreamEl);
  mockMainEl.src = "data:audio/wav;base64,UklGR";
  const snap = buildLivePlaybackSnapshot();
  strictEqual(snap.isSilentPrimer, true, "buildLivePlaybackSnapshot must flag silent primer audio");
  mockMainEl.src = "";
});

test("6-5. audio-engine.js: armResumeWatchdog 誤停止防止とバックグラウンド次曲同期プロキシ遷移が機能すること", () => {
  const aeCode = fs.readFileSync(path.join(__dirname, "../js/player/audio-engine.js"), "utf-8");
  ok(aeCode.includes("internalResumeRetryPause"), "armResumeWatchdog must guard its internal pause->play retry");
  ok(aeCode.includes("curEl.readyState < 3 || state.isWaitingOrStalled"), "armResumeWatchdog must not pause buffering audio");
  ok(aeCode.includes("isFreshProxyStart"), "armResumeWatchdog must allow extra initial decode grace for fresh drive_proxy_stream");
  ok(aeCode.includes('url.startsWith("/api/drive-stream")'), "playPreloadedSync must classify /api/drive-stream as drive_proxy_stream");
  ok(aeCode.includes("getDriveProxyStreamUrl(track)"), "advanceFromEnded must synchronously hand off to drive proxy stream when hidden");
  ok(aeCode.includes('persistLiveDiagEvent("beforeunload")'), "beforeunload must persist live diagnostic snapshot");
});

await asyncTest("6-6. iOS WebKit OOM クラッシュ防止: 大容量 FLAC の全量コピー回避・プリウォーム上限・メモリバイト上限・メタ解析重複防止", async () => {
  const aeCode = fs.readFileSync(path.join(__dirname, "../js/player/audio-engine.js"), "utf-8");
  const dbCode = fs.readFileSync(path.join(__dirname, "../js/store/library-db.js"), "utf-8");

  ok(aeCode.includes("MAX_DETACH_BLOB_BYTES_APPLE"), "audio-engine must cap full ArrayBuffer detach on Apple devices");
  ok(aeCode.includes("const maxEntries = isAppleDevice() ? 5 : MAX_PREWARM_ENTRIES;"), "prewarmCache must cap to 5 entries on Apple devices");
  ok(aeCode.includes("const max = isAppleDevice() ? Math.min(requested, 3) : requested;"), "prewarmTracks must cap to 3 tracks on Apple devices");
  ok(aeCode.includes("blob.slice(0, Math.min(blob.size, 64))"), "large blobs must only read 64-byte header slice");
  ok(dbCode.includes("MAX_APPLE_SINGLE_BLOB_BYTES"), "library-db must skip caching giant single FLAC blobs in RAM on Apple devices");
  ok(dbCode.includes("MAX_APPLE_TOTAL_BLOB_BYTES"), "library-db must enforce total memory cache byte cap on Apple devices");
  ok(dbCode.includes("_metaBgInFlight"), "library-db must deduplicate background metadata parsing per track");

  // 大容量 Blob が全量 arrayBuffer() を呼ばずに先頭 64 バイト slice のみで検証されること
  let fullCopyCalled = false;
  let sliceCalled = false;
  const fakeLargeFlac = {
    size: 120 * 1024 * 1024,
    type: "application/octet-stream",
    arrayBuffer: async () => { fullCopyCalled = true; throw new Error("must not call full arrayBuffer"); },
    slice: (start, end, type) => {
      sliceCalled = true;
      if (type) return { size: end - start, type, slice: fakeLargeFlac.slice };
      return {
        arrayBuffer: async () => new Uint8Array([0x66, 0x4c, 0x61, 0x43, 0, 0, 0, 0x22]).buffer,
      };
    },
  };
  const verified = await detachIdbBlobForPlayback(fakeLargeFlac, { id: "gd-large-flac", format: "flac" });
  strictEqual(fullCopyCalled, false, "oversized blob must never call full arrayBuffer()");
  strictEqual(sliceCalled, true, "oversized blob must verify header via slice()");
  strictEqual(verified.type, "audio/flac", "oversized blob must relabel MIME to audio/flac");
  strictEqual(verified._headerVerified, true, "oversized blob must be flagged _headerVerified");
});

await asyncTest("6-7. 二重連続再生防止・端末プレイヤー(stale/errored)復帰・高速プロキシ曲間遷移の検証", async () => {
  // 1. ストリーミング曲で実尺(elDur)の終端に到達しており、track.duration との差が軽微 (85%以上) なら premature と誤判定しないこと
  const resMinorMismatch = detectPrematureEnded(
    { currentTime: 220.0, duration: 220.2 },
    { id: "gd-mismatch-1", duration: 240 },
    { sourceType: "drive_proxy_stream" }
  );
  strictEqual(resMinorMismatch.premature, false, "Minor metadata duration mismatch at real stream EOF must not trigger replay");

  // 2. 端末プレイヤー (fromUserGesture=false) でも stale / errored セッションから loadAndPlay で復帰できること
  _setAudioElementsForTest(mockMainEl, mockStreamEl);
  const track = { id: "ext-stale-recover-1", title: "Stale Session Track", duration: 180 };
  putMemoryBlob(track.id, new Blob(["ID3-mock-mp3-data"], { type: "audio/mpeg" }));
  appState.set({ currentTrack: track, duration: 180, currentTime: 42, isPlaying: false, playbackStatus: "error" });
  const staleSess = beginPlaybackSession(track, 0, 0);
  staleSess.isStale = true;
  staleSess.playbackStatus = "error";
  mockMainEl.paused = true;
  mockMainEl.playImpl = async () => { mockMainEl.paused = false; };
  const okRecover = await executePlay(); // fromUserGesture=false (端末プレイヤー)
  strictEqual(okRecover, true, "external MediaSession executePlay must recover from stale/errored session");
  ok(getCurrentPlaybackSession() !== staleSess, "must replace stale session with fresh session");
  mockMainEl.playImpl = null;

  // 3. onEnded の同一要素リトライは ended 要素の終端巻き戻しを禁止していること
  const aeCode = fs.readFileSync(path.join(__dirname, "../js/player/audio-engine.js"), "utf-8");
  ok(aeCode.includes("canRetrySameElement"), "onEnded must guard against ended-element rewind double play");
  ok(aeCode.includes("preloaded_play_rejected_constraint"), "playPreloadedSync must keep MediaSession alive on constraint errors");
});

console.log(`\niPad Playback & Skip Guard テスト: ${passed} 件 PASSED ✓`);
process.exit(0);
