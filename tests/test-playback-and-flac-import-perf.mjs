/**
 * test-playback-and-flac-import-perf.mjs
 *
 * v1.17.37 再生途切れ解消・再生開始高速化・FLAC取り込み高速化の回帰テスト:
 *   1. detectFlacMetadataEndOffset: FLAC メタデータブロック終端 (isLast) を複数チャンク跨ぎでも正確に検知して早期打ち切り
 *   2. isStreamBufferHealthyForBgCache: プロキシストリーミング再生中の先行バッファ余裕判定（帯域競合によるプツプツ音切れ防止）
 *   3. audio-engine.js / library-db.js / app.js / drive-service.js / view-home.js の高速化＆安定化構造検証
 */

import { strictEqual, ok } from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.join(__dirname, "..");
const readRepo = (rel) => fs.readFileSync(path.join(rootDir, rel), "utf8");

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    console.error(`  ✗ ${name}`);
    throw e;
  }
}

const { detectFlacMetadataEndOffset } = await import("../js/gdrive/drive-service.js");
const { isStreamBufferHealthyForBgCache } = await import("../js/player/audio-engine.js");
const { hasCachedBlobSync } = await import("../js/store/library-db.js");

function makeFlacHeaderBytes(blocks) {
  // blocks: [{ type, isLast, bodyLen }]
  let total = 4;
  for (const b of blocks) total += 4 + b.bodyLen;
  const buf = new Uint8Array(total);
  buf[0] = 0x66; buf[1] = 0x4c; buf[2] = 0x61; buf[3] = 0x43; // "fLaC"
  let p = 4;
  for (const b of blocks) {
    buf[p] = (b.isLast ? 0x80 : 0x00) | (b.type & 0x7f);
    buf[p + 1] = (b.bodyLen >> 16) & 0xff;
    buf[p + 2] = (b.bodyLen >> 8) & 0xff;
    buf[p + 3] = b.bodyLen & 0xff;
    p += 4 + b.bodyLen;
  }
  return buf;
}

console.log("=== 1. FLAC メタデータ終端検知 (detectFlacMetadataEndOffset) ===");

test("detectFlacMetadataEndOffset: STREAMINFO + VORBIS_COMMENT + PICTURE(isLast) の終端バイトを正確に返し、チャンク分割にも対応", () => {
  const flacMeta = makeFlacHeaderBytes([
    { type: 0, isLast: false, bodyLen: 34 },     // STREAMINFO
    { type: 4, isLast: false, bodyLen: 120 },    // VORBIS_COMMENT
    { type: 6, isLast: true, bodyLen: 4096 },    // PICTURE (isLast)
  ]);
  // 後ろにダミーの音声フレーム 10000 バイトを付加
  const full = new Uint8Array(flacMeta.length + 10000);
  full.set(flacMeta, 0);

  // 単一チャンクで完全一致
  strictEqual(detectFlacMetadataEndOffset([full], full.length), flacMeta.length);

  // 複数チャンクに不均等分割しても正確に終端を返す
  const c1 = full.slice(0, 10);
  const c2 = full.slice(10, 500);
  const c3 = full.slice(500, flacMeta.length + 100);
  strictEqual(detectFlacMetadataEndOffset([c1, c2, c3], c1.length + c2.length + c3.length), flacMeta.length);

  // 最終ブロックの途中で未到達なら null を返す
  const partial = full.slice(0, flacMeta.length - 1);
  strictEqual(detectFlacMetadataEndOffset([partial], partial.length), null);
});

test("detectFlacMetadataEndOffset: MP3 や非FLACデータには null を返す", () => {
  const mp3 = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x20]);
  strictEqual(detectFlacMetadataEndOffset([mp3], mp3.length), null);
  strictEqual(detectFlacMetadataEndOffset([], 0), null);
});

console.log("=== 2. ストリーミング帯域保護 (isStreamBufferHealthyForBgCache) ===");

test("isStreamBufferHealthyForBgCache: 先行バッファが25秒未満なら false、25秒以上または曲末尾到達なら true", () => {
  const makeBuffered = (ranges) => ({
    length: ranges.length,
    start: (i) => ranges[i][0],
    end: (i) => ranges[i][1],
  });
  const proxySession = { sourceType: "drive_proxy_stream" };

  // 先行バッファ 8 秒のみ -> 音途切れ防止のため false
  strictEqual(
    isStreamBufferHealthyForBgCache(
      { paused: false, ended: false, readyState: 4, currentTime: 10, duration: 240, buffered: makeBuffered([[0, 18]]) },
      proxySession
    ),
    false
  );

  // 先行バッファ 30 秒 -> 安全に裏キャッシュ開始可能 (true)
  strictEqual(
    isStreamBufferHealthyForBgCache(
      { paused: false, ended: false, readyState: 4, currentTime: 10, duration: 240, buffered: makeBuffered([[0, 40]]) },
      proxySession
    ),
    true
  );

  // 曲末尾付近までバッファ済み -> 残り25秒未満でも true
  strictEqual(
    isStreamBufferHealthyForBgCache(
      { paused: false, ended: false, readyState: 4, currentTime: 225, duration: 240, buffered: makeBuffered([[0, 238]]) },
      proxySession
    ),
    true
  );

  // キャッシュ済み Blob 再生中 -> 常に true
  strictEqual(
    isStreamBufferHealthyForBgCache(
      { paused: false, ended: false, readyState: 4, currentTime: 0, duration: 240, buffered: makeBuffered([]) },
      { sourceType: "cached_blob" }
    ),
    true
  );
});

console.log("=== 3. 再生高速化・ストール保護・FLAC取り込みパイプライン構造検証 ===");

test("audio-engine.js / library-db.js / app.js / drive-service.js / view-home.js の改善構造", () => {
  strictEqual(typeof hasCachedBlobSync, "function", "hasCachedBlobSync がエクスポートされている");

  const aeSrc = readRepo("js/player/audio-engine.js");
  ok(aeSrc.includes("bg_cache_aborted_on_stall"), "ストール/waiting 時に裏 Drive ダウンロードを即中断する");
  ok(aeSrc.includes("isStreamBufferHealthyForBgCache()"), "startBackgroundDriveCache が先行バッファ余裕を確認してから開始する");
  ok(aeSrc.includes("if (pub.driveProxyStreamEnabled && (isDrive || isDriveTrack(track)) && (prewarmed.isStream || !prewarmed.objectUrl))"), "キャッシュ済み prewarmed.objectUrl を Beta 中継ON時にも捨てずに活用する");
  ok(aeSrc.includes("// streamAudioEl へ切り替える際は mainAudioEl 用プライマーの完了を待たない（不要な開始遅延を除去）\n      primePromise = null;"), "streamAudioEl 切替時に不要な primePromise 待機をスキップする");
  ok(aeSrc.includes("hasCachedBlobSync(cur.id) === false"), "setQueueAndPlay が 0ms 同期キャッシュ不在判定を利用する");

  const appSrc = readRepo("js/app.js");
  ok(appSrc.includes("warmCachedBlobKeySet"), "起動時にキャッシュ済み Blob キー一覧を先読みする");
  ok(appSrc.includes("ensureDriveStreamSession(token, { timeoutMs: 3500 })"), "起動時に Drive 中継セッションを事前確立する");

  const homeSrc = readRepo("js/ui/view-home.js");
  ok(homeSrc.includes("prewarmTracks(model.quickTracks.slice(0, 4).map((t) => t.id))"), "view-home.js がトラックID配列を prewarmTracks に渡している");

  const dsSrc = readRepo("js/gdrive/drive-service.js");
  ok(dsSrc.includes("flacEarlyStopAt = detectFlacMetadataEndOffset(chunks, loaded)"), "fetchDriveAudioHeader が FLAC メタデータ終端で即打ち切りする");
  ok(dsSrc.includes("const HEADER_BATCH_SIZE = 3;"), "通常 Drive 取り込みが 3 並列バッチで実行される");
  ok(dsSrc.includes("await bulkPutTracks("), "通常 Drive 取り込みが単一トランザクション bulkPutTracks で保存する");
  ok(dsSrc.includes("hasCompleteExistingMeta"), "未変更・完全メタデータ済み既存曲の不要なヘッダ再取得をスキップする");

  // v1.17.38 深層監査の追加修正検証
  const syncSrc = readRepo("js/store/sync-service.js");
  ok(syncSrc.includes("isPlaybackTelemetryOnlyMutation"), "再生回数/最終再生日時のみの更新で毎曲クラウド同期が走らない");
  ok(syncSrc.includes('pbStatus === "loading"'), "楽曲読み込み中は自動同期アップロードを延期する");

  const metaSrc = readRepo("js/metadata/index.js");
  ok(metaSrc.includes("_artworkDataUrlLru") && metaSrc.includes("computeArtworkBlobFingerprint"), "同一アルバムジャケットの重複 Canvas リサイズを LRU で排除する");

  ok(aeSrc.includes("16.5s proxy reconnect watchdog timeout"), "8.5秒再接続後に10秒タイマーで1.5秒即死させず8秒猶予へ延長する");
  ok(aeSrc.includes("clearPlayingWatchdog();\n    clearStallRecoveryTimer();"), "playing 復帰時に stallRecoveryReconnectArmed を含むタイマー状態を完全にリセットする");
});

const { isPlaybackTelemetryOnlyMutation } = await import("../js/store/sync-service.js");

test("isPlaybackTelemetryOnlyMutation: playCount/lastPlayedAt/duration のみは true、ユーザー編集や削除は false", () => {
  strictEqual(isPlaybackTelemetryOnlyMutation("track:update", { id: "t1", patch: { playCount: 3, lastPlayedAt: 12345 } }), true);
  strictEqual(isPlaybackTelemetryOnlyMutation("track:update", { id: "t1", patch: { duration: 240.5 } }), true);
  strictEqual(isPlaybackTelemetryOnlyMutation("track:update", { id: "t1", patch: { title: "新タイトル", playCount: 3 } }), false);
  strictEqual(isPlaybackTelemetryOnlyMutation("track:update", { id: "t1", patch: { loved: true } }), false);
  strictEqual(isPlaybackTelemetryOnlyMutation("track:put", { id: "t1" }), false);
  strictEqual(isPlaybackTelemetryOnlyMutation("track:delete", { id: "t1" }), false);
});

test("v1.17.39: iOS巨大FLAC OOM防止・Drive中継東京エッジ/リダイレクトキャッシュ・診断モーダル保護", () => {
  const dbSrc = readRepo("js/store/library-db.js");
  ok(dbSrc.includes("blob._inMemoryFetch = true"), "fetchDriveAudioBlob 産 RAM Blob に _inMemoryFetch が付与される");
  ok(dbSrc.includes("isRamAllocatedBlob"), "putMemoryBlob が _inMemoryFetch を RAM 上限判定に含める");
  ok(dbSrc.includes("getBlob(id, { signal, skipMemoryCache: true })"), "バックグラウンドキャッシュは RAM に二重常駐させない");

  const apiSrc = readRepo("api/drive-stream.js");
  ok(apiSrc.includes('regions: ["hnd1"]'), "drive-stream.js が東京エッジ (hnd1) 優先で設定されている");
  ok(apiSrc.includes("_redirectUrlCache") && apiSrc.includes("setCachedRedirectTarget"), "2回目以降 Range 用の短期リダイレクト先キャッシュがある");

  const aeSrc = readRepo("js/player/audio-engine.js");
  ok(aeSrc.includes("const MAX_PREMATURE_END_RETRIES = 3;"), "途中切断自動復帰上限が3回に強化されている");
  ok(aeSrc.includes("diagnostics_serialize_failed"), "showDiagnosticsModal に安全なシリアライズ保護がある");
});

console.log(`\n全 ${passed} テスト合格 ✓`);
