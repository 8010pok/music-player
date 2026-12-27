/**
 * 同名曲によるアルバム曲欠け防止テスト
 * - dedup-service: 別 Drive ファイルID / 別アルバム / 別ディスク・トラック番号 / バリエーション表記の保護
 * - sync-service: 端末間同期で別アルバムの同名曲・別Driveファイル・別バージョンが吸収/上書きされないこと
 * - sync-service: Tombstone削除直後の曲がファジー照合されないこと、受信一覧の既存ID横取り防止
 * - drive-service: 破損した既存 gd-* レコードが別ファイルの Drive インポートを乗っ取らないこと
 * - drive-service: Tombstone 済み Drive 曲を再インポート後、他端末の古い Tombstone を含む同期でも再削除されないこと
 */

import assert from "node:assert/strict";

// DOM / localStorage / IndexedDB モック
const mockStorage = new Map();
globalThis.localStorage = {
  getItem: (k) => (mockStorage.has(k) ? mockStorage.get(k) : null),
  setItem: (k, v) => mockStorage.set(k, String(v)),
  removeItem: (k) => mockStorage.delete(k),
  clear: () => mockStorage.clear(),
};
globalThis.window = globalThis;
globalThis.screen = { width: 1170, height: 2532, colorDepth: 24 };
globalThis.document = {
  hidden: false,
  visibilityState: "visible",
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener: () => {},
  removeEventListener: () => {},
  createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, appendChild() {} }),
};

const tracksStore = new Map();
const playlistsStore = new Map();
const blobsStore = new Map();

globalThis.indexedDB = {
  open: () => {
    const req = {
      result: {
        objectStoreNames: { contains: () => true },
        transaction: () => {
          const tx = {
            oncomplete: null,
            onerror: null,
            onabort: null,
            addEventListener: () => {},
            objectStore: (name) => ({
              get: (id) => {
                const store = name === "tracks" ? tracksStore : name === "playlists" ? playlistsStore : blobsStore;
                const r = { result: store.get(id), onsuccess: null, transaction: tx };
                queueMicrotask(() => {
                  if (r.onsuccess) r.onsuccess({ target: r });
                  if (tx.oncomplete) tx.oncomplete();
                });
                return r;
              },
              getAll: () => {
                const store = name === "tracks" ? tracksStore : name === "playlists" ? playlistsStore : blobsStore;
                const r = { result: Array.from(store.values()), onsuccess: null, transaction: tx };
                queueMicrotask(() => {
                  if (r.onsuccess) r.onsuccess({ target: r });
                  if (tx.oncomplete) tx.oncomplete();
                });
                return r;
              },
              put: (item, key) => {
                const store = name === "tracks" ? tracksStore : name === "playlists" ? playlistsStore : blobsStore;
                const k = key !== undefined ? key : item?.id;
                store.set(k, { ...item });
                const r = { result: k, onsuccess: null, transaction: tx };
                queueMicrotask(() => {
                  if (r.onsuccess) r.onsuccess({ target: r });
                  if (tx.oncomplete) tx.oncomplete();
                });
                return r;
              },
              delete: (id) => {
                const store = name === "tracks" ? tracksStore : name === "playlists" ? playlistsStore : blobsStore;
                store.delete(id);
                const r = { result: id, onsuccess: null, transaction: tx };
                queueMicrotask(() => {
                  if (r.onsuccess) r.onsuccess({ target: r });
                  if (tx.oncomplete) tx.oncomplete();
                });
                return r;
              },
            }),
          };
          return tx;
        },
        close: () => {},
      },
      onsuccess: null,
      onerror: null,
    };
    queueMicrotask(() => {
      if (req.onsuccess) req.onsuccess({ target: req });
    });
    return req;
  },
};

const { areTracksDuplicate, findDuplicateGroups } = await import("../js/store/dedup-service.js");
const { importLibraryData } = await import("../js/store/sync-service.js");
const { importDriveFilesToLibrary } = await import("../js/gdrive/drive-service.js");
const { recordTombstone, clearTombstones } = await import("../js/store/tombstone.js");
const { invalidateTracksCache } = await import("../js/store/library-db.js");

let passed = 0;
async function test(name, fn) {
  await fn();
  console.log(`  PASS: ${name}`);
  passed++;
}

console.log("=== Same-title album track protection tests ===");

// 1. Dedup service protections
await test("areTracksDuplicate protects same-name tracks across different albums (even with identical filename/size/hash)", () => {
  const studio = {
    id: "t-studio",
    title: "JAM",
    artist: "THE YELLOW MONKEY",
    album: "FOUR SEASONS",
    duration: 318,
    originalName: "JAM.flac",
    fileSize: 32000000,
    hash: "samehash123",
  };
  const best = {
    id: "t-best",
    title: "JAM",
    artist: "THE YELLOW MONKEY",
    album: "GOLDEN YEARS SINGLES 1996-2001",
    duration: 318,
    originalName: "JAM.flac",
    fileSize: 32000000,
    hash: "samehash123",
  };
  assert.equal(areTracksDuplicate(studio, best), false);
  assert.equal(findDuplicateGroups([studio, best]).length, 0);
});

await test("areTracksDuplicate protects distinct Google Drive files even when album is empty or identical", () => {
  const f1 = {
    id: "gd-fileA",
    driveFileId: "fileA",
    title: "JAM",
    artist: "THE YELLOW MONKEY",
    album: "FOUR SEASONS",
    duration: 318,
  };
  const f2 = {
    id: "gd-fileB",
    driveFileId: "fileB",
    title: "JAM",
    artist: "THE YELLOW MONKEY",
    album: "FOUR SEASONS",
    duration: 318,
  };
  assert.equal(areTracksDuplicate(f1, f2), false);
  assert.equal(findDuplicateGroups([f1, f2]).length, 0);
});

await test("areTracksDuplicate protects different discs, track numbers, and musical title variants within the same album", () => {
  const d1 = { id: "t-d1", title: "JAM", artist: "Artist", album: "Deluxe", discNo: "1", trackNo: "3", duration: 318 };
  const d2 = { id: "t-d2", title: "JAM", artist: "Artist", album: "Deluxe", discNo: "2", trackNo: "3", duration: 318 };
  assert.equal(areTracksDuplicate(d1, d2), false, "different discNo must not collide");

  const t1 = { id: "t-tr1", title: "Intro", artist: "Artist", album: "Album", discNo: "1", trackNo: "1", duration: 60 };
  const t2 = { id: "t-tr2", title: "Intro", artist: "Artist", album: "Album", discNo: "1", trackNo: "12", duration: 60 };
  assert.equal(areTracksDuplicate(t1, t2), false, "different trackNo must not collide");

  const orig = { id: "t-orig", title: "Lemon", artist: "Artist", album: "Lemon EP", duration: 250 };
  const inst = { id: "t-inst", title: "Lemon (Instrumental)", artist: "Artist", album: "Lemon EP", duration: 250 };
  const live = { id: "t-live", title: "Lemon (Live Ver.)", artist: "Artist", album: "Lemon EP", duration: 252 };
  assert.equal(areTracksDuplicate(orig, inst), false, "Instrumental variant must not collide");
  assert.equal(areTracksDuplicate(orig, live), false, "Live variant must not collide");
  assert.equal(areTracksDuplicate(inst, live), false, "Instrumental vs Live must not collide");

  // YouTube promo tag [Official Video] / (MV) still matches when album/driveId don't conflict
  const yt1 = { id: "t-yt1", title: "Lemon [Official Video]", artist: "Artist", duration: 250 };
  const yt2 = { id: "t-yt2", title: "Lemon", artist: "Artist", duration: 250 };
  assert.equal(areTracksDuplicate(yt1, yt2), true, "YouTube MV tag without album conflict still matches");
});

// 2. Cross-device sync keeps same-name tracks across albums & distinct Drive files
await test("importLibraryData keeps same-name tracks across multiple albums without collapsing or corrupting driveFileId", async () => {
  tracksStore.clear();
  playlistsStore.clear();
  clearTombstones();
  invalidateTracksCache();

  // ローカル（iPhone）には Studio Album の JAM がある
  tracksStore.set("gd-fileA", {
    id: "gd-fileA",
    driveFileId: "fileA",
    source: "gdrive",
    title: "JAM",
    artist: "THE YELLOW MONKEY",
    album: "FOUR SEASONS",
    duration: 318,
    trackNo: "1",
    updatedAt: 1000,
    addedAt: 1000,
  });

  // iPad から Studio Album + Best Album + Live Variant の3曲（全て同名ベース）が同期されてくる
  // しかも gd-fileB が gd-fileA より先に並んでいるケースも検証
  const res = await importLibraryData({
    app: "music-player",
    version: 4,
    tracks: [
      {
        id: "gd-fileB",
        driveFileId: "fileB",
        source: "gdrive",
        title: "JAM",
        artist: "THE YELLOW MONKEY",
        album: "GOLDEN YEARS SINGLES",
        duration: 318,
        trackNo: "9",
        updatedAt: 2000,
        addedAt: 2000,
      },
      {
        id: "gd-fileC",
        driveFileId: "fileC",
        source: "gdrive",
        title: "JAM (Live)",
        artist: "THE YELLOW MONKEY",
        album: "FOUR SEASONS",
        duration: 318,
        trackNo: "12",
        updatedAt: 2000,
        addedAt: 2000,
      },
      {
        id: "gd-fileA",
        driveFileId: "fileA",
        source: "gdrive",
        title: "JAM",
        artist: "THE YELLOW MONKEY",
        album: "FOUR SEASONS",
        duration: 318,
        trackNo: "1",
        updatedAt: 2000,
        addedAt: 1000,
      },
    ],
    playlists: [],
  });

  assert.equal(res.addedCount, 2, "gd-fileB and gd-fileC must both be added");
  assert.equal(res.updatedCount, 1, "gd-fileA must be updated");
  assert.equal(tracksStore.size, 3, "all 3 tracks must coexist");
  assert.equal(tracksStore.get("gd-fileA").driveFileId, "fileA");
  assert.equal(tracksStore.get("gd-fileA").album, "FOUR SEASONS");
  assert.equal(tracksStore.get("gd-fileB").driveFileId, "fileB");
  assert.equal(tracksStore.get("gd-fileB").album, "GOLDEN YEARS SINGLES");
  assert.equal(tracksStore.get("gd-fileC").driveFileId, "fileC");
  assert.equal(tracksStore.get("gd-fileC").title, "JAM (Live)");
});

// 3. Tombstoned track is NOT matched by fuzzy dedup during sync
await test("importLibraryData does not fuzzy-match a track deleted by Tombstone in the same sync pass", async () => {
  tracksStore.clear();
  playlistsStore.clear();
  clearTombstones();
  invalidateTracksCache();

  const now = Date.now();
  tracksStore.set("t-old", {
    id: "t-old",
    title: "Song X",
    artist: "Artist X",
    album: "Album X",
    duration: 200,
    addedAt: now - 5000,
    updatedAt: now - 5000,
  });

  const res = await importLibraryData({
    app: "music-player",
    version: 4,
    tombstones: [{ id: "t-old", type: "track", deletedAt: now - 2000, deviceId: "dev-other" }],
    tracks: [
      {
        id: "t-new",
        title: "Song X",
        artist: "Artist X",
        album: "Album X",
        duration: 200,
        addedAt: now - 1000,
        updatedAt: now - 1000,
      },
    ],
    playlists: [],
  });

  assert.equal(res.deletedCount, 1);
  assert.equal(res.addedCount, 1);
  assert.equal(tracksStore.has("t-old"), false, "tombstoned track must not be resurrected");
  assert.equal(tracksStore.has("t-new"), true, "new track must be added cleanly");
});

// 4. Drive import does not inherit metadata from a corrupted gd-* record with mismatched driveFileId
await test("importDriveFilesToLibrary isolates new Drive file from a previously corrupted gd-* track pointing to its driveFileId", async () => {
  tracksStore.clear();
  blobsStore.clear();
  clearTombstones();
  invalidateTracksCache();

  // 過去バグで gd-fileA の driveFileId が fileB に書き換わってしまっている状態を模擬
  tracksStore.set("gd-fileA", {
    id: "gd-fileA",
    driveFileId: "fileB",
    source: "gdrive",
    title: "JAM",
    artist: "THE YELLOW MONKEY",
    album: "FOUR SEASONS",
    userEdited: true,
  });

  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      headers: new Map(),
      blob: async () => new Blob([], { type: "audio/mpeg" }),
    });

    const res = await importDriveFilesToLibrary(
      [{ id: "fileB", name: "09 JAM.mp3", size: "5000000", mimeType: "audio/mpeg", folderName: "BEST ALBUM" }],
      { cacheBlobs: false, defaultAlbumName: "BEST ALBUM" }
    );

    assert.equal(res.added, 1);
    const importedB = tracksStore.get("gd-fileB");
    assert.ok(importedB, "gd-fileB must be created");
    assert.equal(importedB.album, "BEST ALBUM", "must NOT inherit corrupted gd-fileA's userEdited album");
    assert.equal(importedB.driveFileId, "fileB");
  } finally {
    globalThis.fetch = origFetch;
  }
});

// 5. Re-importing a tombstoned Drive track survives subsequent sync with stale remote Tombstone
await test("re-imported Drive track has updatedAt newer than Tombstone and survives remote sync", async () => {
  tracksStore.clear();
  blobsStore.clear();
  clearTombstones();
  invalidateTracksCache();

  const futureSkewedTombAt = Date.now() + 5000;
  recordTombstone("gd-fileRestored", "track", futureSkewedTombAt, "dev-ipad");

  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      headers: new Map(),
      blob: async () => new Blob([], { type: "audio/mpeg" }),
    });

    const imp = await importDriveFilesToLibrary(
      [{ id: "fileRestored", name: "05 JAM.mp3", size: "6000000", mimeType: "audio/mpeg", folderName: "FOUR SEASONS" }],
      { cacheBlobs: false, defaultAlbumName: "FOUR SEASONS" }
    );
    assert.equal(imp.added, 1);
    assert.equal(imp.restored, 1);

    const restoredTrack = tracksStore.get("gd-fileRestored");
    assert.ok(restoredTrack.updatedAt > futureSkewedTombAt, "updatedAt must exceed tombstone deletedAt");

    // 他端末から古い Tombstone が再度降ってきても消えないこと
    const syncRes = await importLibraryData({
      app: "music-player",
      version: 4,
      tombstones: [{ id: "gd-fileRestored", type: "track", deletedAt: futureSkewedTombAt, deviceId: "dev-ipad" }],
      tracks: [],
      playlists: [],
    });
    assert.equal(syncRes.deletedCount, 0);
    assert.equal(tracksStore.has("gd-fileRestored"), true, "re-imported Drive track must survive stale remote tombstone");
  } finally {
    globalThis.fetch = origFetch;
  }
});

console.log(`ALL ${passed}/${passed} same-title album protection tests PASSED!`);
