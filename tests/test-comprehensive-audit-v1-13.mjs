/**
 * test-comprehensive-audit-v1-13.mjs
 *
 * v1.13.0 総合コード・セキュリティ・UI/デザイン監査の是正検証テスト
 */

import { strictEqual, ok } from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

// Node 用モックストレージ
function createStorageMock() {
  const store = new Map();
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
    clear: () => { store.clear(); },
    key: (i) => Array.from(store.keys())[i] ?? null,
    get length() { return store.size; },
  };
}
globalThis.localStorage = createStorageMock();
globalThis.sessionStorage = createStorageMock();

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  ✓ ${name}`);
}
async function testAsync(name, fn) {
  await fn();
  passed++;
  console.log(`  ✓ ${name}`);
}

console.log("=== 1. セキュリティ・API 是正検証 ===");

const { default: ytHandler, isAllowedAudioStreamUrl, isValidYouTubeId } = await import("../api/youtube.js");
const { default: driveStreamHandler } = await import("../api/drive-stream.js");
const {
  createDriveOAuthState,
  verifyAndConsumeDriveOAuthState,
  sanitizeDriveSafeError,
} = await import("../js/gdrive/drive-service.js");
const { isValidArtworkDataUrl, sanitizeCustomInvidiousUrl } = await import("../js/store/sync-service.js");

test("api/youtube.js: 許可済み音声ホストのみ許可し SSRF / HTTP / プライベート IP を拒否する", () => {
  strictEqual(isAllowedAudioStreamUrl("https://rr1---sn-abc.googlevideo.com/videoplayback?id=1"), true);
  strictEqual(isAllowedAudioStreamUrl("https://cdn400.savetube.vip/dl/audio.mp3"), true);
  strictEqual(isAllowedAudioStreamUrl("https://yt.chocolatemoo53.com/latest_version"), true);
  strictEqual(isAllowedAudioStreamUrl("https://evil.example/xss.html"), false);
  strictEqual(isAllowedAudioStreamUrl("http://cdn400.savetube.vip/dl/audio.mp3"), false);
  strictEqual(isAllowedAudioStreamUrl("https://127.0.0.1/secret"), false);
  strictEqual(isAllowedAudioStreamUrl("https://user:pass@cdn400.savetube.vip/dl"), false);
  strictEqual(isValidYouTubeId("dQw4w9WgXcQ"), true);
  strictEqual(isValidYouTubeId("../etc/passwd"), false);
});

await testAsync("api/youtube.js: 上流が text/html や image/svg+xml を返した場合は 502 で遮断し同一オリジン XSS を防ぐ", async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("<script>alert(1)</script>", {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
  try {
    const req = new Request("https://app.example/api/youtube?action=stream&url=" + encodeURIComponent("https://cdn400.savetube.vip/test.mp3"), {
      headers: { Host: "app.example", Origin: "https://app.example" },
    });
    const res = await ytHandler(req);
    strictEqual(res.status, 502);
    strictEqual(res.headers.get("x-content-type-options"), "nosniff");
  } finally {
    globalThis.fetch = origFetch;
  }
});

await testAsync("api/drive-stream.js: 不正な Range ヘッダを 400 で拒否する", async () => {
  const req = new Request("https://app.example/api/drive-stream?fileId=1SafeFileId_12345", {
    headers: {
      Cookie: "drive_stream_token=ya29.valid_token_1234567890",
      Range: "items=0-10; evil=1",
    },
  });
  const res = await driveStreamHandler(req);
  strictEqual(res.status, 400);
});

test("drive-service.js: OAuth state ナンス生成と1回限りの検証・消費が機能する", () => {
  const state = createDriveOAuthState();
  ok(state && state.length >= 16);
  strictEqual(verifyAndConsumeDriveOAuthState("wrong-state"), false);
  const state2 = createDriveOAuthState();
  strictEqual(verifyAndConsumeDriveOAuthState(state2), true);
  strictEqual(verifyAndConsumeDriveOAuthState(state2), false, "消費済み state は再利用不可");
});

test("drive-service.js: sanitizeDriveSafeError がドット・パーセントを含む ya29 トークン全体を伏せる", () => {
  const out = sanitizeDriveSafeError(new Error("fail ya29.a0AfH6.SMB%20secret_tail end"));
  strictEqual(out.message.includes("secret_tail"), false);
  ok(out.message.includes("[REDACTED_TOKEN]"));
});

test("sync-service.js: SVG Data URL を拒否しラスター画像のみ許可、Invidious URL も https オリジンのみ許可", () => {
  strictEqual(isValidArtworkDataUrl("data:image/svg+xml;base64,PHN2Zz4="), false);
  strictEqual(isValidArtworkDataUrl("data:image/jpeg;base64,/9j/4AAQ"), true);
  strictEqual(isValidArtworkDataUrl("data:image/png;base64,iVBORw0KGgo="), true);
  strictEqual(sanitizeCustomInvidiousUrl("https://inv.example/path?q=1"), "https://inv.example");
  strictEqual(sanitizeCustomInvidiousUrl("http://inv.example"), "");
  strictEqual(sanitizeCustomInvidiousUrl("javascript:alert(1)"), "");
});

test("vercel.json & index.html & sw.js: セキュリティヘッダ・SRI・CSP 前提・SW 整理が満たされている", () => {
  const vercel = fs.readFileSync(path.join(rootDir, "vercel.json"), "utf8");
  ok(vercel.includes("Content-Security-Policy"));
  ok(vercel.includes("Strict-Transport-Security"));
  ok(vercel.includes("X-Frame-Options"));
  ok(vercel.includes("X-Content-Type-Options"));

  const html = fs.readFileSync(path.join(rootDir, "index.html"), "utf8");
  strictEqual(html.includes("user-scalable=no"), false, "user-scalable=no を削除済みであること");
  ok(html.includes('integrity="sha384-'), "Chart.js に SRI integrity が設定されていること");

  const sw = fs.readFileSync(path.join(rootDir, "sw.js"), "utf8");
  strictEqual(sw.includes("handleDriveStream"), false, "未使用の /gdrive-stream/ ハンドラを削除済み");
  ok(sw.includes("CLEAR_API_CACHE"), "CLEAR_API_CACHE メッセージに対応していること");
});

console.log("=== 2. 再生エンジン・メタデータ・ストレージ 是正検証 ===");

const { isArtistMatch } = await import("../js/metadata/lrclib.js");
const { recordTombstonesBatch, isTombstoned, clearTombstones } = await import("../js/store/tombstone.js");

test("lrclib.js: isArtistMatch が f/e/a/t/w/i/h を含むアーティスト名を正しく照合する", () => {
  strictEqual(isArtistMatch("Eve", "Eve"), true, "Eve が空文字にならず一致すること");
  strictEqual(isArtistMatch("Fate", "Fate"), true, "Fate が一致すること");
  strictEqual(isArtistMatch("Faith", "Faith"), true, "Faith が一致すること");
  strictEqual(isArtistMatch("Adele", "Dali"), false, "Adele と Dali が誤一致しないこと");
  strictEqual(isArtistMatch("Aimer feat. Tielle", "Aimer"), true, "feat. 付きコラボ表記が一致すること");
});

test("tombstone.js: recordTombstonesBatch とキャッシュ付き isTombstoned が正しく動作する", () => {
  clearTombstones();
  const now = Date.now();
  const res = recordTombstonesBatch(["t1", "t2", "t3"], "track", now);
  strictEqual(res.ok, true);
  strictEqual(isTombstoned("t1", now - 1000, "track"), true);
  strictEqual(isTombstoned("t2", now + 1000, "track"), false);
  strictEqual(isTombstoned("t1", now - 1000, "playlist"), false);
});

test("app.js & audio-engine.js: 致命的 import 漏れ・終端フォールバック自爆・Drive onPlaying 判定が是正されている", () => {
  const appCode = fs.readFileSync(path.join(rootDir, "js/app.js"), "utf8");
  ok(appCode.includes("import { getPublic, setPublic }"), "app.js が setPublic を import していること");
  ok(appCode.includes("await isDriveConnected()"), "isDriveConnected() が await されていること");

  const aeCode = fs.readFileSync(path.join(rootDir, "js/player/audio-engine.js"), "utf8");
  ok(aeCode.includes("driveFileIdFromTrackId,"), "audio-engine.js が driveFileIdFromTrackId を import していること");
  ok(aeCode.includes('activePlaybackSession?.sourceType === "drive_proxy_stream"'), "onPlaying は drive_proxy_stream のみ厳格ゲートすること");
  ok(aeCode.includes("onPlaying(e);"), "attachElementListeners がイベント引数 e を渡すこと");
  strictEqual(aeCode.includes("if (!blob && isDriveTrack &&"), false, "isDriveTrack 関数参照の誤判定が修正されていること");
});

test("pitch-shifter-processor.js: モノラル入力でもステレオ両チャンネルに出力される", () => {
  const code = fs.readFileSync(path.join(rootDir, "js/player/pitch-shifter-processor.js"), "utf8");
  ok(code.includes("const outR = output.length > 1 ? output[1] : null;"));
  ok(code.includes("if (input.length === 1 && output.length > 1)"));
});

console.log("=== 3. UI・デザイン・CSS・アクセシビリティ 是正検証 ===");

test("CSS: 未定義変数ゼロ・システム連動ライトテーマ対応・二重 safe-area 解消・Toast 操作可能", () => {
  const themeCss = fs.readFileSync(path.join(rootDir, "css/theme.css"), "utf8");
  const layoutCss = fs.readFileSync(path.join(rootDir, "css/layout.css"), "utf8");
  const viewsCss = fs.readFileSync(path.join(rootDir, "css/views.css"), "utf8");

  ok(themeCss.includes(':root[data-resolved-theme="light"]'));
  ok(themeCss.includes(":focus-visible"));
  ok(themeCss.includes("prefers-reduced-motion: reduce"));
  ok(themeCss.includes("--bg-overlay:"));
  ok(themeCss.includes("--bg-drawer:"));
  ok(themeCss.includes("--accent-rgb:"));
  strictEqual(themeCss.includes("padding-top: env(safe-area-inset-top);"), false, "html, body の二重 safe-area top を解消");

  ok(layoutCss.includes("pointer-events: auto;"), ".toast がクリック可能であること");
  ok(layoutCss.includes("flex-wrap: wrap;"), ".modal-actions が折り返し対応であること");
  ok(layoutCss.includes("translateX(-50%) scale(0.985)"), "タブレット以上のミニプレイヤー :active で横ズレしないこと");

  strictEqual(/var\(--(border-color|bg-surface|err|bg-elev-1|text-muted)\b/.test(viewsCss), false, "views.css に未定義 CSS 変数が残っていないこと");
  strictEqual(viewsCss.includes("animation: eq-anim"), false, "未定義アニメーション eq-anim が残っていないこと");
  strictEqual(viewsCss.includes("aspect-ratio: 0 / 0"), false, "無効な aspect-ratio: 0 / 0 が残っていないこと");
  ok(viewsCss.includes("background: var(--bg-overlay);"), "歌詞オーバーレイがテーマ連動背景であること");
  ok(viewsCss.includes("background: var(--bg-drawer);"), "キュー引き出しがテーマ連動背景であること");
});

test("JS UI: インライン onerror ゼロ・openModal の ARIA ダイアログ準拠", () => {
  const uiDir = path.join(rootDir, "js/ui");
  for (const f of fs.readdirSync(uiDir)) {
    if (!f.endsWith(".js")) continue;
    const code = fs.readFileSync(path.join(uiDir, f), "utf8");
    strictEqual(code.includes("onerror="), false, `${f} にインライン onerror が残っていないこと`);
    strictEqual(/var\(--(border-color|bg-surface|err|bg-elev-1|text-muted)\b/.test(code), false, `${f} に未定義 CSS 変数が残っていないこと`);
  }
  const compCode = fs.readFileSync(path.join(uiDir, "components.js"), "utf8");
  ok(compCode.includes('modal.setAttribute("role", "dialog")'));
  ok(compCode.includes('modal.setAttribute("aria-modal", "true")'));
  ok(compCode.includes("onClose"));
});

console.log(`\n総合監査是正テスト (v1.13.0): ${passed} 件 PASSED ✓`);
