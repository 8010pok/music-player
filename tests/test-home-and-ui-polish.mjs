/**
 * test-home-and-ui-polish.mjs
 *
 * v1.17.36 ホーム画面拡充・UI整理・すりガラス配色刷新・描画/キャッシュ最適化の回帰テスト:
 *   1. artwork-cache.js: 同一アルバムジャケット Base64 の fingerprint 重複排除と参照カウント安全な解放
 *   2. view-home.js: Apple Music & ジュエルケース風ヒーロー、ステーション、クイック再開、3段スナップランキング、統計導線
 *   3. view-library.js / view-album.js / view-player.js: ごちゃつき解消（引き出し収納・デフォルト折りたたみ）と全DOM ID互換性
 *   4. theme.css / layout.css / views.css / mini-player.js / audio-engine.js: GPU最適化・紫グラデ排除・初期ストリーム帯域保護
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

const artCacheMod = await import("../js/ui/artwork-cache.js");

console.log("=== 1. アートワークキャッシュ重複デコード排除＆参照カウント解放テスト ===");

test("getFastArtworkUrl: 同一アルバムジャケットを持つ複数トラックで Base64 デコードと Blob URL を1つに共有し、参照カウント0まで revoke しない", () => {
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  const created = [];
  const revoked = [];
  URL.createObjectURL = (blob) => {
    const u = `blob:shared-art-${created.length + 1}-${blob.size}`;
    created.push(u);
    return u;
  };
  URL.revokeObjectURL = (u) => {
    revoked.push(u);
  };

  try {
    artCacheMod.releaseAllArtwork();
    created.length = 0;
    revoked.length = 0;

    const coverA = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==";
    const coverB = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";

    const t1 = { id: "album-t1", artworkDataUrl: coverA };
    const t2 = { id: "album-t2", artworkDataUrl: coverA };
    const t3 = { id: "album-t3", artworkDataUrl: coverA };

    const u1 = artCacheMod.getFastArtworkUrl(t1);
    const u2 = artCacheMod.getFastArtworkUrl(t2);
    const u3 = artCacheMod.getFastArtworkUrl(t3);

    ok(u1 && u1.startsWith("blob:shared-art-"), "blob URL が生成される");
    strictEqual(u1, u2, "同一ジャケットの2曲目は同じ blob URL を共有する");
    strictEqual(u1, u3, "同一ジャケットの3曲目も同じ blob URL を共有する");
    strictEqual(created.length, 1, "同一ジャケット3曲でも createObjectURL は1回のみ");

    // 1曲だけ解放しても他2曲が参照中なので revoke されないこと
    artCacheMod.releaseArtwork("album-t1");
    strictEqual(revoked.length, 0, "他トラックが参照中は共有 blob URL を revoke しない");
    strictEqual(artCacheMod.getFastArtworkUrl(t2), u1, "残りのトラックは引き続き有効な URL を取得できる");

    // t2 のジャケットを別画像に差し替えた場合、旧 URL の参照が t3 のみ残るのでまだ revoke されない
    const u2New = artCacheMod.getFastArtworkUrl({ id: "album-t2", artworkDataUrl: coverB });
    ok(u2New !== u1, "別ジャケット差し替え時は新しい blob URL になる");
    strictEqual(created.length, 2, "別ジャケット分のみ新規生成される");
    strictEqual(revoked.length, 0, "t3 が旧ジャケットを参照中なので旧 URL はまだ revoke されない");

    // 最後の参照 t3 を解放した時点で旧 URL が revoke されること
    artCacheMod.releaseArtwork("album-t3");
    strictEqual(revoked.length, 1, "参照カウントが0になった時点で旧 URL が revoke される");
    strictEqual(revoked[0], u1);

    // 全解放で残りの URL も1回だけ revoke されること
    artCacheMod.releaseAllArtwork();
    strictEqual(revoked.length, 2, "releaseAllArtwork で残りの URL も確実に解放される");
    strictEqual(revoked[1], u2New);
  } finally {
    artCacheMod.releaseAllArtwork();
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
  }
});

console.log("=== 2. ホーム画面拡充＆統計導線の構造検証 ===");

test("view-home.js: ジュエルケース風Top Picks・ステーション・クイック再開・3段ランキング・プレイリストモザイク・統計導線・自動更新を備える", () => {
  const homeSrc = readRepo("js/ui/view-home.js");
  ok(homeSrc.includes("home-hero-jewel"), "アクリルジュエルケース風ヒーローカードがある");
  ok(homeSrc.includes("home-hero-cd"), "CDエッジのホログラム演出がある");
  ok(homeSrc.includes("home-station-pill"), "ワンタップ・ステーション＆ミックスがある");
  ok(homeSrc.includes("home-quick-card"), "クイック再開グリッドがある");
  ok(homeSrc.includes("home-ranked-pager"), "Apple Music風3段横スナップランキングがある");
  ok(homeSrc.includes("home-jewel-album"), "最近追加したアルバム棚がある");
  ok(homeSrc.includes("home-artist-card"), "よく聴くアーティスト棚がある");
  ok(homeSrc.includes("home-pl-mosaic"), "プレイリスト2×2モザイク棚がある");
  ok(homeSrc.includes("home-overview-card"), "ライブラリサマリー＆統計カードがある");
  ok(homeSrc.includes('go("stats")'), "Last.fm 統計画面への導線がある");
  ok(homeSrc.includes("music-player:library-synced"), "同期完了イベントで自動再描画される");
  ok(homeSrc.includes("prewarmTracks"), "アイドル時にホーム候補曲のプリウォームを行う");
  ok(!homeSrc.includes("onerror="), "インライン onerror を使わず data-img-fallback を使用している");
});

test("app.js / router.js / view-stats.js / sw.js: stats ルート復元とホーム戻る導線・Precache 整合", () => {
  const appSrc = readRepo("js/app.js");
  const routerSrc = readRepo("js/router.js");
  const statsSrc = readRepo("js/ui/view-stats.js");
  const swSrc = readRepo("sw.js");

  ok(/case\s+"stats":\s+return\s+import\("\.\/ui\/view-stats\.js"\);/.test(appSrc), "app.js loadView に stats がある");
  ok(appSrc.includes('register("stats"'), "app.js に stats ルート登録がある");
  ok(/case\s+"home":\s*return\s+"ホーム";/.test(routerSrc), "router.js の戻るラベルがホームに対応する");
  ok(statsSrc.includes("btn-stats-back"), "view-stats.js にホームへ戻るボタンがある");
  ok(swSrc.includes('"./js/ui/view-home.js"') && swSrc.includes('"./js/ui/view-stats.js"'), "sw.js に home と stats の両方が precache 登録されている");
});

console.log("=== 3. 画面整理（ごちゃつき解消）とテーマ・GPU・再生安定性検証 ===");

test("view-library.js / view-album.js / view-player.js: 2軍操作の引き出し収納と既存DOM IDの完全維持", () => {
  const libSrc = readRepo("js/ui/view-library.js");
  const albSrc = readRepo("js/ui/view-album.js");
  const plySrc = readRepo("js/ui/view-player.js");

  ok(libSrc.includes('return v === null ? true : v === "1";'), "音源追加パネルがデフォルト折りたたみである");
  ok(libSrc.includes("btn-lib-add-toggle") && libSrc.includes("btn-sync-quick"), "ライブラリヘッダーに追加・同期ピルが集約されている");

  ok(albSrc.includes('class="album-tools-drawer"'), "アルバム詳細の管理ボタン群が引き出しに整理されている");
  for (const id of [
    "btn-album-play-all",
    "btn-album-play-shuffle",
    "btn-album-cache-all",
    "btn-album-edit",
    "btn-album-fetch-art",
    "btn-album-select-mode",
    "btn-album-add-drive",
    "btn-album-repair-placement",
    "btn-album-delete",
  ]) {
    ok(albSrc.includes(id), `view-album.js に ${id} が維持されている`);
  }

  ok(plySrc.includes('id="player-studio-drawer"'), "プレイヤー下部の詳細/スタジオ群が引き出しに整理されている");
  ok(plySrc.includes("_lastTrackVisualSig"), "プレイヤー timeupdate ホットパスの署名キャッシュがある");
  ok(plySrc.includes("if (refs.studioDrawer && !refs.studioDrawer.open) refs.studioDrawer.open = true;"), "Last.fm 拒否時は自動で引き出しを開いて修正ボタンを見せる");
});

test("theme.css / layout.css / views.css / mini-player.js / audio-engine.js: 紫グラデ排除・すりガラス・GPU scaleX・初期ストリーム帯域保護", () => {
  const themeCss = readRepo("css/theme.css");
  const layoutCss = readRepo("css/layout.css");
  const viewsCss = readRepo("css/views.css");
  const miniSrc = readRepo("js/ui/mini-player.js");
  const aeSrc = readRepo("js/player/audio-engine.js");

  // 紫系カラーコードが残っていないこと
  for (const purpleHex of ["#6d5efc", "#8b5cf6", "#7c3aed", "#a855f7"]) {
    ok(!themeCss.toLowerCase().includes(purpleHex), `theme.css に紫カラー ${purpleHex} が含まれないこと`);
  }
  ok(themeCss.includes("#fa2d48") && themeCss.includes("#eb5e40"), "Apple Music & コーラル系のアクセントトークンが定義されている");
  ok(themeCss.includes("--bg-glass-strong") && themeCss.includes("--glass-rim"), "すりガラス用デザイントークンが定義されている");

  ok(layoutCss.includes("transform: scaleX(0)"), "layout.css の mini-progress-fill が GPU scaleX ベースである");
  ok(layoutCss.includes(".status-pill:empty"), "空のステータスピルが非表示化されている");
  ok(layoutCss.includes('body[data-route="player"] .app-header'), "プレイヤー画面で重複ヘッダーが非表示化されている");

  ok(miniSrc.includes("progressFill.style.transform = `scaleX(${ratioStr})`"), "mini-player.js が GPU transform: scaleX で進捗更新している");
  ok(!miniSrc.includes("progressFill.style.width"), "mini-player.js にレイアウト再計算を起こす style.width 更新が残っていない");

  const ambientBlock = viewsCss.match(/\.player-ambient-bg\s*\{[\s\S]*?\}/);
  ok(ambientBlock && !ambientBlock[0].includes("filter: blur"), "player-ambient-bg が重いリアルタイム filter: blur を使っていない");
  ok(viewsCss.includes("content-visibility: auto"), "長大リスト・グリッドに content-visibility: auto が適用されている");

  ok(aeSrc.includes("isStreamingSameTrack"), "audio-engine.js でプロキシストリーミング開始直後の帯域譲歩が入っている");
  ok(aeSrc.includes("backgroundCacheDoneCallbacks.delete(trackId)"), "中断時も backgroundCacheDoneCallbacks がリークせず掃除される");
});

console.log(`\n全 ${passed} テスト合格 ✓`);
