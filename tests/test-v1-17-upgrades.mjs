/**
 * test-v1-17-upgrades.mjs
 *
 * v1.17.0 機能・パフォーマンス改善の総合検証:
 *   1. 写真（ジャケット画像）検索の高精度化（NFKC/かな正規化、オルゴール・カラオケノイズ減点、CAA front判定、重複整理）
 *   2. コピペ機能（画像コピー/貼付、タグコピー/貼付、トラックリストテキスト自動解析、ファイル名整形）
 *   3. メタデータ編集 UX 刷新（聴きながら編集バー、各曲試聴、ディスク番号編集＆一括ツール、前後曲切替、オートコンプリート）
 *   4. ページ遷移高速化（メモリキャッシュ getAllTracksCached、バージョン連動メモ化、getFastArtworkUrl、非ブロッキング遷移）
 */

import { strictEqual, deepStrictEqual, ok } from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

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

async function asyncTest(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    console.error(`  ✗ ${name}`);
    throw e;
  }
}

// テスト用セッションストレージモック
const sessionMap = new Map();
globalThis.sessionStorage = {
  getItem: (k) => (sessionMap.has(k) ? sessionMap.get(k) : null),
  setItem: (k, v) => sessionMap.set(k, String(v)),
  removeItem: (k) => sessionMap.delete(k),
  clear: () => sessionMap.clear(),
};

const mbMod = await import("../js/metadata/musicbrainz.js");
const clipMod = await import("../js/ui/clipboard-helper.js");
const artCacheMod = await import("../js/ui/artwork-cache.js");
const albumUtilMod = await import("../js/metadata/album-util.js");
const artistUtilMod = await import("../js/metadata/artist-util.js");

console.log("=== 1. 写真検索（ジャケット画像）高精度化テスト ===");

test("normalizeForMatch: NFKC・カタカナ→ひらがな・アポストロフィ揺れを吸収", () => {
  strictEqual(mbMod.normalizeForMatch("Ｂ’ｚ"), mbMod.normalizeForMatch("B'z"));
  strictEqual(mbMod.normalizeForMatch("アイドル"), mbMod.normalizeForMatch("あいどる"));
  strictEqual(mbMod.normalizeForMatch("YOASOBI　THE BOOK"), "yoasobi the book");
});

test("stripEditionNoise: Disc表記・初回限定盤・Remastered・Official Video等を除去", () => {
  strictEqual(mbMod.stripEditionNoise("THE BOOK (Disc 1)"), "THE BOOK");
  strictEqual(mbMod.stripEditionNoise("LOOSE [Remastered 2024]"), "LOOSE");
  strictEqual(mbMod.stripEditionNoise("アイドル (Official Music Video)"), "アイドル");
  strictEqual(mbMod.stripEditionNoise("STRAY SHEEP (初回限定盤)"), "STRAY SHEEP");
});

test("isNoiseCandidate: カラオケ・オルゴール・トリビュート等を検出し、明示検索時は除外しない", () => {
  ok(mbMod.isNoiseCandidate({ title: "アイドル (オルゴール Ver.)", artist: "Orgel Sound" }, "yoasobi アイドル"));
  ok(mbMod.isNoiseCandidate({ title: "Idol (Karaoke Version)", artist: "Karaoke Band" }, "yoasobi idol"));
  ok(mbMod.isNoiseCandidate({ title: "A Tribute to YOASOBI", artist: "Piano Cover" }, "yoasobi"));
  strictEqual(mbMod.isNoiseCandidate({ title: "アイドル", artist: "YOASOBI", album: "THE BOOK 3" }, "yoasobi アイドル"), false);
  // ユーザー自身が「オルゴール」を検索したときはノイズ扱いしない
  strictEqual(mbMod.isNoiseCandidate({ title: "アイドル (オルゴール)", artist: "Orgel" }, "アイドル オルゴール"), false);
});

test("scoreAndSortResults: オリジナル公式アルバムを最上位に、オルゴール/別アーティストを下位にスコアリング", () => {
  const candidates = [
    {
      title: "THE BOOK (オルゴールコレクション)",
      album: "THE BOOK (オルゴールコレクション)",
      artist: "オルゴールサウンド",
      source: "iTunes",
      region: "JP",
      kind: "album",
      artworkUrl: "https://example.com/orgel.jpg",
    },
    {
      title: "THE BOOK",
      album: "THE BOOK",
      artist: "YOASOBI",
      source: "iTunes",
      region: "JP",
      kind: "album",
      artworkUrl: "https://example.com/official.jpg",
    },
    {
      title: "The Book of Random",
      album: "The Book of Random",
      artist: "Other Band",
      source: "MusicBrainz",
      hasVerifiedCover: false,
      kind: "album",
      artworkUrl: "https://example.com/other.jpg",
    },
  ];
  const tokens = mbMod.extractSearchTokens("YOASOBI THE BOOK");
  const sorted = mbMod.scoreAndSortResults(candidates, tokens, {
    artist: "YOASOBI",
    album: "THE BOOK",
    rawQuery: "YOASOBI THE BOOK",
    preferAlbum: true,
  });
  strictEqual(sorted[0].artist, "YOASOBI", "公式オリジナルが1位");
  strictEqual(sorted[0].matchQuality, "exact", "公式完全一致は exact 品質");
  ok(sorted[0].matchScore > sorted[1].matchScore, "公式が他候補を大きく上回る");
});

await asyncTest("searchArtworkCandidates: MusicBrainz の front=false を除外し、高画質URL生成と重複除去を行う", async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("itunes.apple.com/search")) {
      return {
        ok: true,
        json: async () => ({
          results: [
            {
              collectionId: 1001,
              trackId: 2001,
              collectionName: "STRAY SHEEP",
              trackName: "感電",
              artistName: "米津玄師",
              releaseDate: "2020-08-05T00:00:00Z",
              artworkUrl100: "https://is1-ssl.mzstatic.com/image/thumb/abc/100x100bb.jpg",
            },
            {
              collectionId: 1002,
              trackId: 2002,
              collectionName: "STRAY SHEEP (オルゴール)",
              trackName: "感電 (オルゴール)",
              artistName: "オルゴール工房",
              releaseDate: "2020-09-01T00:00:00Z",
              artworkUrl100: "https://is1-ssl.mzstatic.com/image/thumb/orgel/100x100bb.jpg",
            },
          ],
        }),
      };
    }
    if (u.includes("musicbrainz.org/ws/2/release")) {
      return {
        ok: true,
        json: async () => ({
          releases: [
            {
              id: "mb-no-front-id",
              title: "STRAY SHEEP",
              "artist-credit": [{ name: "米津玄師" }],
              "cover-art-archive": { front: false },
            },
            {
              id: "mb-verified-front-id",
              title: "STRAY SHEEP",
              "artist-credit": [{ name: "米津玄師" }],
              date: "2020-08-05",
              "cover-art-archive": { front: true },
            },
          ],
        }),
      };
    }
    return { ok: true, json: async () => ({ recordings: [] }) };
  };

  try {
    const res = await mbMod.searchArtworkCandidates("米津玄師 STRAY SHEEP", {
      artist: "米津玄師",
      album: "STRAY SHEEP",
      mode: "all",
    });
    ok(res.length >= 2, "有効候補が返る");
    strictEqual(res[0].artist, "米津玄師", "公式盤が最上位");
    ok(res[0].hiResArtworkUrl.includes("1000x1000bb"), "高解像度1000x1000 URLが生成される");
    ok(!res.some((r) => r.id === "mb-no-front-id"), "front:false の MusicBrainz 候補は除外される");
    ok(res.some((r) => r.id === "mb-verified-front-id"), "front:true の MusicBrainz 候補は保持される");
  } finally {
    globalThis.fetch = origFetch;
  }
});

console.log("=== 2. コピペ＆テキスト解析テスト ===");

await asyncTest("copyArtworkToClipboard / readImageFromClipboard: アプリ内画像クリップボードのコピーと貼付", async () => {
  const sampleDataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==";
  const copyRes = await clipMod.copyArtworkToClipboard(sampleDataUrl);
  strictEqual(copyRes.ok, true);
  strictEqual(copyRes.inAppCopied, true);
  strictEqual(clipMod.hasInAppCopiedArtwork(), true);

  const pasted = await clipMod.readImageFromClipboard();
  ok(pasted && pasted.blob instanceof Blob, "コピーした画像を Blob として貼り付け取得できる");
  strictEqual(pasted.source, "in-app");
});

test("copyTrackTags / getCopiedTrackTags: タグ一式のコピーと復元（discNo含む）", () => {
  clipMod.copyTrackTags({
    title: "アイドル",
    artist: "YOASOBI",
    album: "THE BOOK 3",
    albumArtist: "YOASOBI",
    trackNo: "1",
    discNo: "2",
    year: "2023",
    genre: "J-Pop",
    memo: "初回盤",
  });
  ok(clipMod.hasCopiedTrackTags());
  const got = clipMod.getCopiedTrackTags();
  strictEqual(got.artist, "YOASOBI");
  strictEqual(got.album, "THE BOOK 3");
  strictEqual(got.discNo, "2");
  strictEqual(got.year, "2023");
});

test("parseTracklistText: Disc見出し・番号・再生時間・カッコ・タブ区切りを正確に解析", () => {
  const sample = `
Disc 1
1. 「勇者」 (3:14)
02 - 祝福 3:12
Disc 2
1. アイドル [3:33]
2-02. 群青 4:08
  `;
  const parsed = clipMod.parseTracklistText(sample);
  strictEqual(parsed.length, 4);
  deepStrictEqual(parsed[0], { discNo: "1", trackNo: "1", title: "勇者", artist: "" });
  deepStrictEqual(parsed[1], { discNo: "1", trackNo: "2", title: "祝福", artist: "" });
  deepStrictEqual(parsed[2], { discNo: "2", trackNo: "1", title: "アイドル", artist: "" });
  deepStrictEqual(parsed[3], { discNo: "2", trackNo: "2", title: "群青", artist: "" });

  const tsv = "No.\tTitle\tArtist\tTime\n1\tLemon\t米津玄師\t4:16\n2\tFlamingo\t米津玄師\t3:16";
  const parsedTsv = clipMod.parseTracklistText(tsv);
  strictEqual(parsedTsv.length, 2);
  deepStrictEqual(parsedTsv[0], { discNo: "", trackNo: "1", title: "Lemon", artist: "米津玄師" });
});

test("cleanTrackTitleAndNumber: ファイル名から Disc・トラック番号・アーティスト・曲名を自動分離", () => {
  deepStrictEqual(
    clipMod.cleanTrackTitleAndNumber("01. YOASOBI - アイドル (Official Music Video).flac"),
    { discNo: "", trackNo: "1", title: "アイドル", artist: "YOASOBI" }
  );
  deepStrictEqual(
    clipMod.cleanTrackTitleAndNumber("2-05 群青.mp3"),
    { discNo: "2", trackNo: "5", title: "群青", artist: "" }
  );
});

console.log("=== 3. 高速ページ遷移・キャッシュ・描画最適化テスト ===");

test("getFastArtworkUrl: Base64 Data URL を軽量な blob: URL に変換キャッシュし releaseArtwork で解放", () => {
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  const created = [];
  const revoked = [];
  URL.createObjectURL = (blob) => {
    const u = `blob:fast-test-${created.length + 1}-${blob.size}`;
    created.push(u);
    return u;
  };
  URL.revokeObjectURL = (u) => {
    revoked.push(u);
  };

  try {
    const sampleDataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==";
    const t = { id: "fast-art-1", artworkDataUrl: sampleDataUrl };
    const u1 = artCacheMod.getFastArtworkUrl(t);
    const u2 = artCacheMod.getFastArtworkUrl(t);
    ok(u1.startsWith("blob:fast-test-"), "Base64 が短い blob URL に変換される");
    strictEqual(u1, u2, "2回目はキャッシュヒットして再変換しない");
    strictEqual(created.length, 1);

    // getArtworkUrl は既存の挙動（Data URL直接返却）を維持
    strictEqual(artCacheMod.getArtworkUrl(t), sampleDataUrl);

    artCacheMod.releaseArtwork("fast-art-1");
    ok(revoked.includes(u1), "releaseArtwork で変換済み blob URL も確実に revoke される");
  } finally {
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
  }
});

test("getCachedAlbums / getCachedArtists: 同一バージョンでO(1)メモ化返却し、バージョン更新で再計算", () => {
  const tracks = [
    { id: "t1", title: "曲A", artist: "歌手A", album: "アルバム1", trackNo: "1", discNo: "1" },
    { id: "t2", title: "曲B", artist: "歌手A", album: "アルバム1", trackNo: "2", discNo: "1" },
  ];
  const a1 = albumUtilMod.getCachedAlbums(tracks, 10);
  const a2 = albumUtilMod.getCachedAlbums(tracks, 10);
  strictEqual(a1, a2, "同じバージョンなら同一キャッシュ参照をO(1)返却");

  const a3 = albumUtilMod.getCachedAlbums(tracks, 11);
  ok(a3 !== a1, "バージョン更新時は再計算される");

  const ar1 = artistUtilMod.getCachedArtists(tracks, 10);
  const ar2 = artistUtilMod.getCachedArtists(tracks, 10);
  strictEqual(ar1, ar2, "アーティストグループも同一バージョンでメモ化返却");
});

console.log("=== 4. メタデータ編集＆ナビ高速化 実装構造検証 ===");

test("metadata-editor.js: 聴きながら編集バー・各曲試聴・ディスク番号・コピペ・前後曲切替を備える", () => {
  const src = fs.readFileSync(path.join(ROOT, "js/ui/metadata-editor.js"), "utf8");
  ok(src.includes("createInlineListenBar"), "内蔵試聴バーが存在する");
  ok(src.includes("meta-row-play-btn"), "一括編集の各行に試聴ボタンが存在する");
  ok(src.includes("meta-track-disc-input"), "一括編集にディスク番号(Disc)入力欄が存在する");
  ok(src.includes('data-tool="toggle-disc"'), "Disc一括設定ツールが存在する");
  ok(src.includes('data-tool="toggle-paste-list"'), "曲名リスト一括貼付ツールが存在する");
  ok(src.includes("btn-meta-save-next"), "保存して次の曲へシームレス移動ボタンが存在する");
  ok(src.includes("btn-meta-copy-tags"), "タグコピー機能が存在する");
  ok(src.includes("btn-meta-paste-common"), "共通タグ貼付機能が存在する");
  ok(src.includes("meta-listen-seek"), "シークバーでサビへ飛ばせる");
});

test("router.js / css: startViewTransition フリーズ除去と content-visibility 最適化", () => {
  const routerSrc = fs.readFileSync(path.join(ROOT, "js/router.js"), "utf8");
  ok(!routerSrc.includes("document.startViewTransition("), "ページ遷移を重くする startViewTransition が除去されている");

  const cssSrc = fs.readFileSync(path.join(ROOT, "css/views.css"), "utf8");
  ok(cssSrc.includes("content-visibility: auto;"), "大量リスト向けの content-visibility 最適化が入っている");
});

console.log(`\n全 ${passed} テスト合格! ✓`);
process.exit(0);
