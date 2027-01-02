/**
 * アルバム詳細画面
 *
 * - ヘッダー: 戻るボタン、大ジャケット、アルバム名、アルバムアーティスト、年、曲数、合計時間
 * - アクション: 「すべて再生」「シャッフル再生」
 * - 曲一覧: ディスク/トラック番号順、複数ディスク時のDisc見出し、曲タップ再生
 */

import { getAllTracks, getAllTracksCached, getLibraryCacheVersion, deleteTrack, removeTrackFromAllPlaylists, updateTrack, getAllPlaylists, savePlaylist, addTracksToPlaylist } from "../store/library-db.js";
import { groupTracksIntoAlbums, getCachedAlbums, parseTrackIndex, getAlbumKey } from "../metadata/album-util.js";
import { setQueueAndPlay, setShuffleMode, stopPlayback, prewarmTrack, prewarmTracks, playNextTrack, addToQueueEnd } from "../player/audio-engine.js";
import { appState } from "../state.js";
import { getFastArtworkUrl as getArtworkUrl, releaseArtwork } from "./artwork-cache.js";
import { go, back, getBackLabel, updateCurrentState } from "../router.js";
import { escapeHtml, escapeAttr, toast, confirm, openModal, dismissActiveModal, closeActiveModalSync, promptForm } from "./components.js";
import { editTrackMetadata, editAlbumMetadata, editSelectedTracksMetadata } from "./metadata-editor.js";
import { openPlayerSoundModal } from "./view-player.js";
import { openArtworkFetcherModal } from "./artwork-fetcher-modal.js";
import { openDriveImportModal, repairTracksAlbumPlacement } from "../gdrive/drive-service.js";

let album = null;
let unsubState = null;
let isSelectMode = false;
let selectedTrackIds = new Set();

export async function mount(root, options = {}) {
  if (unsubState) {
    unsubState();
    unsubState = null;
  }
  const params = parseQuery();
  const key = params.key;

  if (!key) {
    back("library", { tab: "albums" });
    return () => {};
  }

  if (!options.keepSelection) {
    isSelectMode = false;
    selectedTrackIds = new Set();
  }

  const allTracks = await getAllTracksCached();
  const allAlbums = getCachedAlbums(allTracks, getLibraryCacheVersion());
  album = allAlbums.find((a) => a.key === key);

  if (!album) {
    toast("アルバムが見つかりません", "err");
    back("library", { tab: "albums" });
    return () => {};
  }

  // 離脱ガード（await 中に別画面へ遷移していた場合は描画しない）
  if (((location.hash.match(/^#\/([^?]+)/) || [])[1]) !== "album") return () => {};

  updateCurrentState({ albumTitle: album.title }, { preserveScroll: true });

  // 同じアーティストの他アルバムを抽出
  const normArtist = (album.albumArtist || "").trim().toLowerCase();
  const relatedAlbums = normArtist && normArtist !== "(不明アーティスト)" && normArtist !== "(不明)"
    ? allAlbums.filter((a) => a.key !== album.key && (a.albumArtist || "").trim().toLowerCase() === normArtist)
    : [];

  root.innerHTML = render(album, relatedAlbums);
  const refs = collectRefs(root);
  updateAlbumBulkBarUI(refs);

  // 同アーティスト他アルバムクリック遷移
  const relatedGrid = root.querySelector("#album-related-grid");
  if (relatedGrid) {
    relatedGrid.addEventListener("click", (e) => {
      const card = e.target.closest(".album-card");
      if (card?.dataset?.key) go("album", { key: card.dataset.key });
    });
  }

  // ★ アルバム画面を開いた時点で楽曲をアイドル遅延プリウォーム（描画をブロックしない）
  if (album && Array.isArray(album.tracks)) {
    setTimeout(() => {
      if (album && Array.isArray(album.tracks)) {
        prewarmTracks(album.tracks.map((t) => t.id), 5);
      }
    }, 140);
  }

  let alive = true;
  refs.backBtn.addEventListener("click", () => {
    back("library", { tab: "albums" });
  });
  refs.playAllBtn.addEventListener("click", () => playAlbum(false));
  refs.playShuffleBtn.addEventListener("click", () => playAlbum(true));
  const openAlbumEditor = () => {
    editAlbumMetadata(album, async (updatedAlb) => {
      if (!alive) return;
      if (!updatedAlb) {
        back("library", { tab: "albums" });
        return;
      }
      // アルバム名やアルバムアーティストが変更された場合、router 経由で replace 遷移して履歴スタックを同期
      if (updatedAlb.tracks && updatedAlb.tracks.length > 0) {
        const newKey = getAlbumKey(updatedAlb.tracks[0]);
        const curKey = parseQuery().key;
        if (newKey && newKey !== curKey) {
          go("album", { key: newKey }, { replace: true });
          return;
        }
      }
      await mount(root);
    });
  };
  if (refs.addDriveBtn) {
    refs.addDriveBtn.addEventListener("click", () => {
      if (!album) return;
      const currentKey = album.key;
      const importTarget = {
        targetType: "album",
        album: album.title,
        albumArtist: album.albumArtist,
        albumKey: album.key,
      };

      openDriveImportModal({
        importTarget,
        onImported: async () => {
          // 1. IndexedDB から最新トラックを再取得
          const latestTracks = await getAllTracks().catch(() => []);
          // 2. appState.tracks を更新（検索インデックス等も連動）
          if (appState && typeof appState.setTracks === "function") {
            appState.setTracks(latestTracks);
          }
          // 3. album grouping を再計算
          const latestAlbums = groupTracksIntoAlbums(latestTracks);
          const updatedAlb = latestAlbums.find((a) => a.key === currentKey);

          // 4. scrollTop を退避
          const scrollEl = document.querySelector(".content-pane") || document.scrollingElement || window;
          const prevScrollTop = scrollEl.scrollTop !== undefined ? scrollEl.scrollTop : window.scrollY;

          // 5. 現在のアルバム画面を再描画（アーティスト一覧やライブラリ先頭へ戻さない）
          if (updatedAlb) {
            album = updatedAlb;
          }
          await mount(root, { keepSelection: false });

          // 6. scrollTop を復元
          if (scrollEl.scrollTop !== undefined) {
            scrollEl.scrollTop = prevScrollTop;
          } else {
            window.scrollTo(0, prevScrollTop);
          }
        },
      });
    });
  }
  if (refs.repairAlbumBtn) {
    refs.repairAlbumBtn.addEventListener("click", async () => {
      if (!album || !Array.isArray(album.tracks) || album.tracks.length === 0) return;
      const yes = await confirm(
        `このアルバム「${album.title}」内の ${album.tracks.length} 曲について、音源本体のタグと Google Drive の元フォルダ構造を読み直し、混ざってしまった曲を元のアルバムへ戻します。\n（※曲の削除は一切行いません。再生回数・お気に入り・メモ・プレイリストは保持されます）`,
        { okLabel: "元のアルバムへ戻す", danger: false }
      );
      if (!yes) return;
      refs.repairAlbumBtn.disabled = true;
      const labelEl = refs.repairAlbumBtn.querySelector("span");
      const origLabel = labelEl ? labelEl.textContent : "元のアルバムへ戻す";
      try {
        const res = await repairTracksAlbumPlacement(album.tracks, {
          onProgress: (cur, tot) => {
            if (labelEl) labelEl.textContent = `修復中 ${cur}/${tot}`;
          },
        });
        const movedCount = res.movedDetails.length;
        if (movedCount > 0) {
          toast(`✅ ${movedCount} 曲を元のアルバムへ戻しました（他 ${res.repaired - movedCount} 曲のメタ情報も修復）`, "ok", 5000);
        } else if (res.repaired > 0) {
          toast(`✅ ${res.repaired} 曲のアルバム・ID情報を修復しました`, "ok", 4500);
        } else {
          toast("元のアルバムと異なる曲は見つかりませんでした", "info", 4000);
        }
        if (!alive) return;
        const latestTracks = await getAllTracks();
        if (appState && typeof appState.setTracks === "function") {
          appState.setTracks(latestTracks);
        }
        const latestAlbums = groupTracksIntoAlbums(latestTracks);
        const curKey = parseQuery().key;
        if (latestAlbums.some((a) => a.key === curKey)) {
          await mount(root, { keepSelection: false });
        } else {
          back("library", { tab: "albums" });
        }
      } catch (e) {
        toast(`アルバム修復エラー: ${e?.message || e}`, "err", 5000);
      } finally {
        if (refs.repairAlbumBtn) refs.repairAlbumBtn.disabled = false;
        if (labelEl) labelEl.textContent = origLabel;
      }
    });
  }
  if (refs.editAlbumBtn) {
    refs.editAlbumBtn.addEventListener("click", openAlbumEditor);
  }
  if (refs.selectModeBtn) {
    refs.selectModeBtn.addEventListener("click", () => {
      toggleAlbumSelectMode(refs, root);
    });
  }
  if (refs.selectDoneBtn) {
    refs.selectDoneBtn.addEventListener("click", () => {
      toggleAlbumSelectMode(refs, root, false);
    });
  }
  if (refs.selectAllBtn) {
    refs.selectAllBtn.addEventListener("click", () => {
      if (album && Array.isArray(album.tracks)) {
        album.tracks.forEach((t) => selectedTrackIds.add(t.id));
      }
      updateAlbumBulkBarUI(refs);
      if (refs.list && album) refs.list.innerHTML = renderTrackRows(album);
      updatePlayingHighlight(refs);
    });
  }
  if (refs.selectClearBtn) {
    refs.selectClearBtn.addEventListener("click", () => {
      selectedTrackIds.clear();
      updateAlbumBulkBarUI(refs);
      if (refs.list && album) refs.list.innerHTML = renderTrackRows(album);
      updatePlayingHighlight(refs);
    });
  }
  if (refs.bulkEditBtn) {
    refs.bulkEditBtn.addEventListener("click", () => {
      if (!album || !Array.isArray(album.tracks)) return;
      const selected = album.tracks.filter((t) => selectedTrackIds.has(t.id));
      if (selected.length === 0) {
        toast("編集する曲を選択してください", "info");
        return;
      }
      editSelectedTracksMetadata(selected, async (updatedTracks) => {
        const latestTracks = await getAllTracks();
        const latestAlbums = groupTracksIntoAlbums(latestTracks);
        const curKey = parseQuery().key;
        const stillExists = latestAlbums.find((a) => a.key === curKey);
        if (!stillExists) {
          // アルバム内の全曲が別アルバム名へ変更された場合、その新しいアルバムページへ自動遷移
          if (Array.isArray(updatedTracks) && updatedTracks.length > 0) {
            const newKey = getAlbumKey(updatedTracks[0]);
            if (newKey && latestAlbums.some((a) => a.key === newKey)) {
              history.replaceState(null, "", `#/album?key=${encodeURIComponent(newKey)}`);
              await mount(root);
              return;
            }
          }
          back("library", { tab: "albums" });
        } else {
          await mount(root);
        }
      });
    });
  }
  if (refs.deleteAlbumBtn) {
    refs.deleteAlbumBtn.addEventListener("click", async () => {
      const yes = await confirm(`アルバム「${album.title || "(無題)"}」と属する全 ${album.tracks.length} 曲をすべて削除しますか？\n（曲データは完全に削除されます）`, { danger: true, okLabel: "アルバムを削除" });
      if (yes) {
        for (const t of album.tracks) {
          if (appState.get().currentTrack?.id === t.id) {
            stopPlayback();
          }
          await deleteTrack(t.id).catch(() => {});
          await removeTrackFromAllPlaylists(t.id).catch(() => {});
          releaseArtwork(t.id);
        }
        toast(`アルバムと全 ${album.tracks.length} 曲を削除しました`, "ok");
        back("library", { tab: "albums" });
      }
    });
  }
  if (refs.artWrapBtn) {
    refs.artWrapBtn.addEventListener("click", openAlbumEditor);
  }
  if (refs.fetchArtBtn) {
    refs.fetchArtBtn.addEventListener("click", () => {
      if (!album || !Array.isArray(album.tracks) || album.tracks.length === 0) return;
      openArtworkFetcherModal({
        tracks: album.tracks,
        albumName: album.title,
        artistName: album.albumArtist,
        onUpdated: () => mount(root),
      });
    });
  }
  if (refs.cacheAllBtn) {
    refs.cacheAllBtn.addEventListener("click", async () => {
      refs.cacheAllBtn.disabled = true;
      const uncached = album.tracks.filter((t) => (t.source === "gdrive" || (t.id && t.id.startsWith("gd-"))) && !t.cached);
      if (uncached.length === 0) {
        toast("すべての曲がすでに保存されています", "info");
        return;
      }
      toast(`${uncached.length} 曲のオフライン保存を開始します…`, "info");
      let done = 0;
      const total = uncached.length;
      const { getBlob } = await import("../store/library-db.js");
      let index = 0;
      let success = 0;
      const CONCURRENCY = 2;
      async function worker() {
        while (index < uncached.length) {
          const curIdx = index++;
          const t = uncached[curIdx];
          try {
            await getBlob(t.id);
            t.cached = true;
            success++;
          } catch (e) {
            console.warn("一括保存失敗", t.id, e);
          }
          done++;
          if (refs.cacheBtnText) {
            refs.cacheBtnText.textContent = `保存中 (${done}/${total})`;
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, uncached.length) }, () => worker()));
      toast(`${success} / ${total} 曲のオフライン保存が完了しました`, "ok");
      if (alive) mount(root);
    });
  }
  refs.list.addEventListener("click", (e) => onListClick(e, root));
  refs.list.addEventListener("pointerdown", (e) => {
    const row = e.target.closest(".track-row");
    if (row && row.dataset.id) {
      prewarmTrack(row.dataset.id, { onlyIfCached: true });
    }
  }, { passive: true });

  // 再生中トラック・ローディング中トラックのハイライト追従
  unsubState = appState.subscribe(["currentTrack", "isPlaying", "loadingTrackId"], () => {
    updatePlayingHighlight(refs);
  });
  updatePlayingHighlight(refs);

  return () => {
    alive = false;
    if (unsubState) unsubState();
    unsubState = null;
  };
}

function parseQuery() {
  const hash = location.hash || "";
  const qIndex = hash.indexOf("?");
  if (qIndex < 0) return {};
  const qs = hash.slice(qIndex + 1);
  const params = {};
  for (const [k, v] of new URLSearchParams(qs).entries()) {
    params[k] = v;
  }
  return params;
}

/**
 * アルバム内の1曲を編集した後の安全な再描画・遷移ヘルパー
 * （1曲だけのアルバムでアルバム名を変更した場合も、新しいアルバムページへ自動遷移してエラーを防ぐ）
 */
async function reloadAlbumAfterTrackEdit(root, updatedTrack) {
  const latestTracks = await getAllTracks();
  const latestAlbums = groupTracksIntoAlbums(latestTracks);
  const curKey = parseQuery().key;
  const stillExists = latestAlbums.find((a) => a.key === curKey);
  if (!stillExists) {
    if (updatedTrack) {
      const newKey = getAlbumKey(updatedTrack);
      if (newKey && latestAlbums.some((a) => a.key === newKey)) {
        go("album", { key: newKey }, { replace: true });
        return;
      }
    }
    back("library", { tab: "albums" });
  } else {
    await mount(root);
  }
}

function render(alb, relatedAlbums = []) {
  const artUrl = alb.artworkTrack ? getArtworkUrl(alb.artworkTrack) : null;
  const artImg = artUrl
    ? `<img class="album-detail-art" src="${escapeAttr(artUrl)}" alt="${escapeAttr(alb.title)}" />`
    : `<div class="album-detail-art album-card-placeholder">💿</div>`;

  const totalSec = alb.tracks.reduce((sum, t) => sum + (t.duration || 0), 0);
  const totalStr = formatTotal(totalSec);

  const metaParts = [];
  if (alb.year) metaParts.push(`${alb.year}年`);
  metaParts.push(`${alb.trackCount}曲`);
  metaParts.push(totalStr);
  const metaStr = metaParts.join(" • ");
  const backLabel = getBackLabel("アルバム一覧");

  const relatedHtml = relatedAlbums.length > 0 ? `
    <div class="album-related-section">
      <div class="artist-section-title">${escapeHtml(alb.albumArtist)} の他のアルバム (${relatedAlbums.length})</div>
      <div class="album-grid album-related-grid" id="album-related-grid" role="list">
        ${relatedAlbums.slice(0, 8).map((ra) => {
          const rArt = ra.artworkTrack ? getArtworkUrl(ra.artworkTrack) : null;
          const rImg = rArt
            ? `<img class="album-card-art" src="${escapeAttr(rArt)}" alt="${escapeAttr(ra.title)}" loading="lazy" decoding="async" />`
            : `<div class="album-card-art album-card-placeholder">💿</div>`;
          return `
            <article class="album-card" data-key="${escapeAttr(ra.key)}" role="listitem" tabindex="0">
              <div class="album-card-art-wrap">${rImg}</div>
              <div class="album-card-body">
                <h3 class="album-card-title">${escapeHtml(ra.title)}</h3>
                <div class="album-card-meta">${escapeHtml(ra.year ? ra.year + " • " : "")}${ra.trackCount} 曲</div>
              </div>
            </article>
          `;
        }).join("")}
      </div>
    </div>
  ` : "";

  return `
    <section class="album-detail-view">
      <div class="album-detail-nav">
        <button class="album-nav-back-btn" id="btn-album-back" title="${escapeAttr(backLabel)}へ戻る">
          <svg class="ic" viewBox="0 0 24 24"><path d="M15.41 7.41 14 6l-6 6 6 6 1.41-1.41L10.83 12z"/></svg>
          <span>${escapeHtml(backLabel)}</span>
        </button>
      </div>

      <div class="album-detail-hero">
        <div class="album-detail-art-wrap" id="btn-album-art-wrap" title="クリックしてアルバム画像・情報を変更">
          ${artImg}
          <div class="album-detail-art-badge">📷 画像・情報変更</div>
        </div>
        <div class="album-detail-info">
          <h2 class="album-detail-title">${escapeHtml(alb.title)}</h2>
          <div class="album-detail-artist">
            <a href="#/artist?name=${encodeURIComponent(alb.albumArtist)}" class="artist-link" title="アーティストの詳細へ">${escapeHtml(alb.albumArtist)}</a>
          </div>
          <div class="album-detail-meta">${escapeHtml(metaStr)}</div>
        </div>
      </div>

      <div class="album-detail-actions">
        <button class="album-action-btn primary" id="btn-album-play-all">
          <svg class="ic" viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>
          <span>再生</span>
        </button>
        <button class="album-action-btn secondary" id="btn-album-play-shuffle">
          <svg class="ic" viewBox="0 0 24 24"><path d="M10.59 9.17 5.41 4 4 5.41l5.17 5.17 1.42-1.41zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.46 20 9.5V4h-5.5zm.33 9.41-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04-3.13-3.13z"/></svg>
          <span>シャッフル</span>
        </button>
      </div>

      <details class="album-tools-drawer" ${isSelectMode ? "open" : ""}>
        <summary class="album-tools-summary">
          <span>⋯ アルバムを編集・管理</span>
        </summary>
        <div class="album-tools-grid">
          ${alb.tracks.some((t) => (t.source === "gdrive" || (t.id && t.id.startsWith("gd-"))) && !t.cached)
            ? `<button class="album-action-btn secondary is-compact" id="btn-album-cache-all" title="未キャッシュの曲を一括オフライン保存">
                <svg class="ic" viewBox="0 0 24 24"><path d="M19.35 10.04C18.67 6.59 15.64 4 12 4 9.11 4 6.6 5.64 5.35 8.04 2.34 8.36 0 10.91 0 14c0 3.31 2.69 6 6 6h13c2.76 0 5-2.24 5-5 0-2.64-2.05-4.78-4.65-4.96zM17 13l-5 5-5-5h3V9h4v4h3z"/></svg>
                <span id="album-cache-btn-text">一括保存 (${alb.tracks.filter((t) => (t.source === "gdrive" || (t.id && t.id.startsWith("gd-"))) && !t.cached).length})</span>
              </button>`
            : ""
          }
          <button class="album-action-btn secondary is-compact" id="btn-album-edit" title="アルバム全体の情報・収録曲を一括編集">
            <svg class="ic" viewBox="0 0 24 24"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04c.39-.39.39-1.02 0-1.41l-2.34-2.34a.9959.9959 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>
            <span>一括編集</span>
          </button>
          <button class="album-action-btn secondary is-compact" id="btn-album-fetch-art" title="アルバムのジャケット画像のみを高画質検索・差し替え">
            <span>🖼️ 画像変更</span>
          </button>
          <button class="album-action-btn secondary is-compact ${isSelectMode ? "is-active" : ""}" id="btn-album-select-mode" title="アルバム内の任意の曲を選択して一括編集（別アルバムへ分割など）">
            <span>${isSelectMode ? "✕ 選択終了" : "☑️ 曲を選択"}</span>
          </button>
          <button class="album-action-btn secondary is-compact" id="btn-album-add-drive" title="Google Drive から曲を追加（元のアルバムタグ・フォルダ名を保護）">
            <svg class="ic" viewBox="0 0 24 24"><path d="M19.35 10.04C18.67 6.59 15.64 4 12 4 9.11 4 6.6 5.64 5.35 8.04 2.34 8.36 0 10.91 0 14c0 3.31 2.69 6 6 6h13c2.76 0 5-2.24 5-5 0-2.64-2.05-4.78-4.65-4.96zM14 13v4h-4v-4H7l5-5 5 5h-3z"/></svg>
            <span>Driveから追加</span>
          </button>
          <button class="album-action-btn secondary is-compact" id="btn-album-repair-placement" title="音源の埋め込みタグ・Driveの元フォルダから混ざった曲を元のアルバムへ戻す（曲は削除されません）">
            <span>🔧 元のアルバムへ戻す</span>
          </button>
          <button class="album-action-btn secondary is-compact danger" id="btn-album-delete" title="アルバムを削除" style="color: var(--danger);">
            <svg class="ic" viewBox="0 0 24 24"><path d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/></svg>
            <span>削除</span>
          </button>
        </div>
      </details>

      <!-- アルバム内複数曲選択・一括操作バー -->
      <div class="bulk-edit-bar" id="album-bulk-bar" ${isSelectMode ? "" : "hidden"}>
        <div class="bulk-edit-bar-left">
          <span class="bulk-edit-count" id="album-bulk-count">${selectedTrackIds.size} 曲選択中</span>
          <button type="button" class="btn bulk-mini-btn" id="btn-album-select-all">全選択</button>
          <button type="button" class="btn bulk-mini-btn" id="btn-album-select-clear">解除</button>
        </div>
        <div class="bulk-edit-bar-actions">
          <button type="button" class="btn primary bulk-action-btn" id="btn-album-bulk-edit" ${selectedTrackIds.size === 0 ? "disabled" : ""}>✏️ 選択曲を一括編集 (別アルバムへ移動等)</button>
          <button type="button" class="btn bulk-action-btn" id="btn-album-select-done">✕ 完了</button>
        </div>
      </div>

      <ul class="album-track-list" id="album-track-list">
        ${renderTrackRows(alb)}
      </ul>
      ${relatedHtml}
    </section>
  `;
}

function renderTrackRows(alb) {
  let html = "";
  let currentDisc = -1;
  const isMultiDisc = alb.discCount > 1;

  for (const t of alb.tracks) {
    const discNum = parseTrackIndex(t.discNo != null ? t.discNo : t?.discNumber, 1);
    if (isMultiDisc && discNum !== currentDisc) {
      currentDisc = discNum;
      html += `
        <li class="album-disc-header">
          <span class="disc-label">Disc ${discNum}</span>
        </li>
      `;
    }

    const enabled = t.enabled !== false;
    const loved = !!t.loved;
    const isSelected = isSelectMode && selectedTrackIds.has(t.id);
    const lovedMark = loved
      ? `<span class="track-loved" title="Loved" aria-label="Loved">♥</span>`
      : `<span class="track-loved-spacer" aria-hidden="true"></span>`;

    const trackIndex = parseTrackIndex(t.trackNo != null ? t.trackNo : t?.trackNumber, 0);
    const trackNumDisplay = trackIndex > 0 ? String(trackIndex) : "-";
    const durStr = formatTime(t.duration || 0);

    // アーティスト表示: アルバムアーティストと異なる場合は副題に明記
    const artistDisplay = t.artist && t.artist !== alb.albumArtist ? t.artist : "";

    const isGdrive = t.source === "gdrive" || (t.id && t.id.startsWith("gd-"));
    const gdriveMark = isGdrive
      ? `<span class="source-badge gdrive-badge" title="Google Drive 音源">☁</span>`
      : ``;

    const selectChk = isSelectMode
      ? `<span class="track-select-chk ${isSelected ? "is-checked" : ""}" data-act="select-chk" role="checkbox" aria-checked="${isSelected ? "true" : "false"}" title="選択">${isSelected ? "✓" : ""}</span>`
      : `<span class="album-track-num-slot"><span class="album-track-num">${escapeHtml(trackNumDisplay)}</span></span>`;

    html += `
      <li class="track-row album-track-row ${enabled ? "" : "is-disabled"} ${isSelectMode ? "is-select-mode" : ""} ${isSelected ? "is-selected" : ""}" data-id="${escapeAttr(t.id)}" data-track-num="${escapeAttr(trackNumDisplay)}">
        ${selectChk}
        <div class="track-info">
          <div class="track-title">${gdriveMark}<span class="track-title-text">${escapeHtml(t.title || "(無題)")}</span>${t.memo ? `<span class="track-memo-badge" title="${escapeAttr(t.memo)}">${escapeHtml(t.memo)}</span>` : ""}</div>
          ${artistDisplay ? `<div class="track-sub">${escapeHtml(artistDisplay)}</div>` : ""}
        </div>
        <div class="album-track-right">
          ${lovedMark}
          <span class="album-track-dur">${durStr}</span>
          <button class="icon-btn album-track-more-btn" data-act="more" title="メニュー" aria-label="曲メニュー">
            <svg class="ic" viewBox="0 0 24 24"><circle cx="12" cy="5" r="1.75"/><circle cx="12" cy="12" r="1.75"/><circle cx="12" cy="19" r="1.75"/></svg>
          </button>
        </div>
      </li>
    `;
  }

  return html;
}

function collectRefs(root) {
  return {
    backBtn: root.querySelector("#btn-album-back"),
    artWrapBtn: root.querySelector("#btn-album-art-wrap"),
    playAllBtn: root.querySelector("#btn-album-play-all"),
    playShuffleBtn: root.querySelector("#btn-album-play-shuffle"),
    cacheAllBtn: root.querySelector("#btn-album-cache-all"),
    cacheBtnText: root.querySelector("#album-cache-btn-text"),
    addDriveBtn: root.querySelector("#btn-album-add-drive"),
    repairAlbumBtn: root.querySelector("#btn-album-repair-placement"),
    editAlbumBtn: root.querySelector("#btn-album-edit"),
    fetchArtBtn: root.querySelector("#btn-album-fetch-art"),
    selectModeBtn: root.querySelector("#btn-album-select-mode"),
    bulkBar: root.querySelector("#album-bulk-bar"),
    bulkCount: root.querySelector("#album-bulk-count"),
    selectAllBtn: root.querySelector("#btn-album-select-all"),
    selectClearBtn: root.querySelector("#btn-album-select-clear"),
    bulkEditBtn: root.querySelector("#btn-album-bulk-edit"),
    selectDoneBtn: root.querySelector("#btn-album-select-done"),
    deleteAlbumBtn: root.querySelector("#btn-album-delete"),
    list: root.querySelector("#album-track-list"),
  };
}

function toggleAlbumSelectMode(refs, root, forceState) {
  isSelectMode = typeof forceState === "boolean" ? forceState : !isSelectMode;
  if (!isSelectMode) {
    selectedTrackIds.clear();
  }
  updateAlbumBulkBarUI(refs);
  if (refs.list && album) {
    refs.list.innerHTML = renderTrackRows(album);
  }
  updatePlayingHighlight(refs);
}

function updateAlbumBulkBarUI(refs) {
  if (!refs) return;
  if (refs.selectModeBtn) {
    refs.selectModeBtn.classList.toggle("is-active", isSelectMode);
    refs.selectModeBtn.innerHTML = `<span>${isSelectMode ? "✕ 選択終了" : "☑️ 曲を選択"}</span>`;
  }
  if (refs.bulkBar) {
    refs.bulkBar.hidden = !isSelectMode;
  }
  const count = selectedTrackIds.size;
  if (refs.bulkCount) {
    refs.bulkCount.textContent = `${count} 曲選択中`;
  }
  if (refs.bulkEditBtn) {
    refs.bulkEditBtn.disabled = count === 0;
  }
}

async function onListClick(e, root) {
  if (!album || !Array.isArray(album.tracks)) return;
  const btn = e.target.closest("button[data-act]");
  if (!btn && isSelectMode) {
    const row = e.target.closest(".track-row");
    const id = row?.dataset.id;
    if (id) {
      if (selectedTrackIds.has(id)) {
        selectedTrackIds.delete(id);
      } else {
        selectedTrackIds.add(id);
      }
      const checked = selectedTrackIds.has(id);
      row.classList.toggle("is-selected", checked);
      const chk = row.querySelector(".track-select-chk");
      if (chk) {
        chk.classList.toggle("is-checked", checked);
        chk.setAttribute("aria-checked", checked ? "true" : "false");
        chk.textContent = checked ? "✓" : "";
      }
      updateAlbumBulkBarUI(collectRefs(root));
    }
    return;
  }
  if (btn && btn.dataset.act === "more") {
    e.stopPropagation();
    const row = btn.closest(".track-row");
    const id = row?.dataset.id;
    const t = album.tracks.find((x) => x.id === id);
    if (t) {
      openTrackActionsModal(t, root);
    }
    return;
  }
  if (btn && btn.dataset.act === "play-next") {
    const row = btn.closest(".track-row");
    const t = album.tracks.find((x) => x.id === row?.dataset.id);
    if (t) playNextTrack(t);
    return;
  }
  if (btn && btn.dataset.act === "add-queue") {
    const row = btn.closest(".track-row");
    const t = album.tracks.find((x) => x.id === row?.dataset.id);
    if (t) addToQueueEnd(t);
    return;
  }
  if (btn && btn.dataset.act === "edit") {
    const row = btn.closest(".track-row");
    const id = row?.dataset.id;
    const t = album.tracks.find((x) => x.id === id);
    if (t) {
      await editTrackMetadata(t, async (updatedTrack) => {
        await reloadAlbumAfterTrackEdit(root, updatedTrack);
      });
    }
    return;
  }

  const row = e.target.closest(".track-row");
  if (!row || !album) return;
  const id = row.dataset.id;
  const t = album.tracks.find((x) => x.id === id);
  if (!t) return;

  if (t.enabled === false) {
    toast("この曲は再生無効に設定されています", "info");
    return;
  }

  const playable = album.tracks.filter((x) => x.enabled !== false);
  const idx = playable.findIndex((x) => x.id === id);
  if (idx < 0) return;

  // プレイリストコンテキストをクリア
  appState.set({ currentPlaylistId: null, currentPlaylistName: null });

  // アルバム曲タップ時はアルバム曲順で連続再生されるようシャッフルを解除
  setShuffleMode(false);

  await setQueueAndPlay(playable, idx);
}

async function playAlbum(shuffle) {
  if (!album || !album.tracks.length) return;
  const playable = album.tracks.filter((t) => t.enabled !== false);
  if (playable.length === 0) {
    toast("再生可能な曲がありません", "info");
    return;
  }

  // プレイリストコンテキストをクリア
  appState.set({ currentPlaylistId: null, currentPlaylistName: null });

  // 既存エンジンに合わせたシャッフル方式
  setShuffleMode(shuffle);
  const startIdx = shuffle ? Math.floor(Math.random() * playable.length) : 0;
  await setQueueAndPlay(playable, startIdx);
}

function updatePlayingHighlight(refs) {
  if (!refs || !refs.list) return;
  const s = appState.get();
  const curId = s.currentTrack?.id || null;
  const loadingId = s.loadingTrackId || null;
  const isPlaying = !!s.isPlaying;
  const rows = refs.list.querySelectorAll(".album-track-row[data-id]");
  rows.forEach((row) => {
    const isCur = !!curId && row.dataset.id === curId;
    const isLoading = !!loadingId && row.dataset.id === loadingId;
    row.classList.toggle("is-playing", isCur);
    row.classList.toggle("is-loading", isLoading);
    const slot = row.querySelector(".album-track-num-slot");
    if (slot) {
      if (isLoading) {
        slot.innerHTML = `<span class="track-spinner" aria-label="読み込み中"></span>`;
      } else if (isCur) {
        slot.innerHTML = `<div class="eq-anim ${isPlaying ? "" : "is-paused"}" aria-label="再生中"><span class="eq-bar b1"></span><span class="eq-bar b2"></span><span class="eq-bar b3"></span></div>`;
      } else {
        const origNum = row.dataset.trackNum || "-";
        slot.innerHTML = `<span class="album-track-num">${escapeHtml(origNum)}</span>`;
      }
    }
  });
}

function formatTotal(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(r)}` : `${m}:${pad(r)}`;
}

function formatTime(sec) {
  if (!isFinite(sec) || sec <= 0) return "0:00";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${s < 10 ? "0" : ""}${s}`;
}

/**
 * トラックのアクションメニュー（3点リーダー押下時）
 */
function openTrackActionsModal(track, root) {
  if (!track) return;
  const isLoved = !!track.loved;
  const artUrl = getArtworkUrl(track) || (album && album.artworkTrack ? getArtworkUrl(album.artworkTrack) : null) || "./icons/icon-192.png";
  const artistText = track.artist || (album ? album.albumArtist : "") || "(不明アーティスト)";

  const wrap = document.createElement("div");
  wrap.className = "track-menu-sheet";
  wrap.innerHTML = `
    <div class="track-menu-header">
      <img class="track-menu-header-art" src="${escapeAttr(artUrl)}" alt="" data-img-fallback="icon" />
      <div class="track-menu-header-info">
        <div class="track-menu-header-title">${escapeHtml(track.title || "(無題)")}</div>
        <div class="track-menu-header-sub">${escapeHtml(artistText)}</div>
      </div>
    </div>
    <div class="track-menu-grid">
      <button type="button" class="track-menu-btn" data-act="play-next">
        <span class="track-menu-btn-icon">⏭</span>
        <span class="track-menu-btn-label">次に再生</span>
      </button>
      <button type="button" class="track-menu-btn" data-act="add-queue">
        <span class="track-menu-btn-icon">➕</span>
        <span class="track-menu-btn-label">キュー末尾</span>
      </button>
      <button type="button" class="track-menu-btn" data-act="playlist">
        <span class="track-menu-btn-icon">📑</span>
        <span class="track-menu-btn-label">プレイリスト</span>
      </button>
      <button type="button" class="track-menu-btn" data-act="edit">
        <span class="track-menu-btn-icon">✏️</span>
        <span class="track-menu-btn-label">情報編集</span>
      </button>
      <button type="button" class="track-menu-btn" data-act="multi-select">
        <span class="track-menu-btn-icon">☑️</span>
        <span class="track-menu-btn-label">複数選択編集</span>
      </button>
      <button type="button" class="track-menu-btn" data-act="key-change">
        <span class="track-menu-btn-icon">🎵</span>
        <span class="track-menu-btn-label">${track.keyShift && track.keyShift !== 0 ? `キー (${track.keyShift > 0 ? "+" : ""}${track.keyShift})` : "キー変更"}</span>
      </button>
      <button type="button" class="track-menu-btn" data-act="love">
        <span class="track-menu-btn-icon">${isLoved ? "💔" : "❤️"}</span>
        <span class="track-menu-btn-label">${isLoved ? "お気に入り解除" : "お気に入り"}</span>
      </button>
      <button type="button" class="track-menu-btn danger" data-act="delete">
        <span class="track-menu-btn-icon">🗑️</span>
        <span class="track-menu-btn-label">削除</span>
      </button>
    </div>
  `;

  openModal({
    title: "曲メニュー",
    body: wrap,
    actions: [
      { label: "閉じる", onClick: () => {} },
    ],
  });

  const closeMenu = () => {
    closeActiveModalSync();
    const modalRoot = document.getElementById("modal-root");
    if (modalRoot) {
      modalRoot.hidden = true;
      modalRoot.innerHTML = "";
    }
  };

  wrap.addEventListener("click", async (e) => {
    const btn = e.target.closest("button[data-act]");
    if (!btn) return;
    const act = btn.dataset.act;

    if (act === "play-next") {
      closeMenu();
      playNextTrack(track);
      toast("次に再生に追加しました", "info");
    } else if (act === "key-change") {
      closeMenu();
      openPlayerSoundModal(track);
    } else if (act === "add-queue") {
      closeMenu();
      addToQueueEnd(track);
      toast("再生キューに追加しました", "info");
    } else if (act === "playlist") {
      // モーダルを切り替え（openModal で旧リスナ解放・DOM安全更新）
      openAddToPlaylistModal(track);
    } else if (act === "edit") {
      // モーダルを切り替え（編集モーダルを即座に安全オープン）
      editTrackMetadata(track, async (updatedTrack) => {
        await reloadAlbumAfterTrackEdit(root, updatedTrack);
      }, { trackList: album?.tracks || [] });
    } else if (act === "multi-select") {
      closeMenu();
      selectedTrackIds.add(track.id);
      toggleAlbumSelectMode(collectRefs(root), root, true);
      toast("一括編集する曲を選択して「✏️ 選択曲を一括編集」を押してください", "info");
    } else if (act === "love") {
      closeMenu();
      const nextLoved = !isLoved;
      await updateTrack(track.id, { loved: nextLoved });
      track.loved = nextLoved;
      toast(nextLoved ? "お気に入りに追加しました" : "お気に入りを解除しました", "ok");
      const savedY = typeof window !== "undefined" ? window.scrollY : 0;
      await mount(root);
      if (typeof window !== "undefined") {
        window.scrollTo({ top: savedY, behavior: "instant" });
      }
    } else if (act === "delete") {
      closeMenu();
      const yes = await confirm(`「${track.title || "(無題)"}」を削除しますか？\n（曲データは完全に削除されます）`, { danger: true, okLabel: "削除" });
      if (yes) {
        if (appState.get().currentTrack?.id === track.id) {
          stopPlayback();
        }
        let delRes;
        try {
          delRes = await deleteTrack(track.id);
        } catch (err) {
          console.warn("曲削除に失敗", err);
          toast("削除に失敗しました", "err");
          return;
        }
        await removeTrackFromAllPlaylists(track.id).catch(() => {});
        releaseArtwork(track.id);
        album.tracks = album.tracks.filter((x) => x.id !== track.id);
        if (delRes && delRes.tombstoneSaved === false) {
          toast("曲は削除されましたが、端末間同期用の削除履歴を保存できませんでした。別端末から曲が復活する可能性があります。", "warn");
        } else if (album.tracks.length === 0) {
          toast("アルバムの全曲が削除されました", "ok");
          back("library", { tab: "albums" });
        } else {
          toast("削除しました", "ok");
          const savedY = typeof window !== "undefined" ? window.scrollY : 0;
          await mount(root);
          if (typeof window !== "undefined") {
            window.scrollTo({ top: savedY, behavior: "instant" });
          }
        }
      }
    }
  });
}

/**
 * プレイリスト選択・追加モーダル
 */
async function openAddToPlaylistModal(track) {
  const playlists = await getAllPlaylists();
  const wrap = document.createElement("div");
  wrap.className = "playlist-picker-modal";

  let listHtml = `
    <div class="playlist-picker-list">
      <button type="button" class="playlist-picker-item create-new" id="btn-create-playlist-for-track">
        <span class="pl-picker-icon">➕</span>
        <div class="pl-picker-text">
          <div class="pl-picker-title">新規プレイリストを作成して追加</div>
        </div>
      </button>
  `;

  if (playlists.length === 0) {
    listHtml += `<div class="empty-hint" style="padding: 16px 10px; font-size: 13px; color: var(--fg-muted); text-align: center;">作成済みのプレイリストはありません</div>`;
  } else {
    for (const pl of playlists) {
      const count = Array.isArray(pl.trackIds) ? pl.trackIds.length : 0;
      const alreadyIn = Array.isArray(pl.trackIds) && pl.trackIds.includes(track.id);
      listHtml += `
        <button type="button" class="playlist-picker-item ${alreadyIn ? "is-added" : ""}" data-pl-id="${escapeAttr(pl.id)}">
          <span class="pl-picker-icon">📑</span>
          <div class="pl-picker-text">
            <div class="pl-picker-title">${escapeHtml(pl.name || "(無題)")}</div>
            <div class="pl-picker-sub">${count}曲 ${alreadyIn ? "（追加済み）" : ""}</div>
          </div>
          ${alreadyIn ? '<span class="pl-picker-check">✓</span>' : ""}
        </button>
      `;
    }
  }
  listHtml += `</div>`;
  wrap.innerHTML = listHtml;

  openModal({
    title: `「${track.title || "曲"}」をプレイリストに追加`,
    body: wrap,
    actions: [
      { label: "キャンセル" },
    ],
  });

  const createBtn = wrap.querySelector("#btn-create-playlist-for-track");
  if (createBtn) {
    createBtn.addEventListener("click", async () => {
      const res = await promptForm("新規プレイリスト", [
        { name: "name", label: "プレイリスト名", value: "", placeholder: "例: マイベスト" },
      ], { okLabel: "作成して追加" });
      if (res && res.name && res.name.trim()) {
        const newId = "pl-" + Date.now() + "-" + Math.random().toString(36).slice(2, 6);
        const newPl = {
          id: newId,
          name: res.name.trim(),
          trackIds: [track.id],
          createdAt: Date.now(),
        };
        await savePlaylist(newPl);
        toast(`プレイリスト「${newPl.name}」を作成し、曲を追加しました`, "ok");
      }
    });
  }

  wrap.querySelectorAll(".playlist-picker-item[data-pl-id]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const plId = btn.dataset.plId;
      const targetPl = playlists.find((p) => p.id === plId);
      if (!targetPl) return;
      closeActiveModalSync();
      await addTracksToPlaylist(plId, [track.id]);
      toast(`「${targetPl.name}」に追加しました`, "ok");
    });
  });
}

