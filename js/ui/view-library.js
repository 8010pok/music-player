/**
 * ライブラリビュー（保持曲の管理）
 *
 * - ファイル選択 / フォルダ選択 で曲追加（モバイル前提のためドロップ対応なし）
 * - 検索 (タイトル/アーティスト/アルバム)
 * - ソート (手動 / タイトル(昇順|降順) / アーティスト(昇順|降順) / 再生回数 / ♥お気に入り(Love))
 * - 行: 行 / アート / 曲名タップで再生（再生ボタン無し）
 * - Loved 表示・スピーカートグル・削除
 * - 削除 or 無効化された曲が現在再生中なら自動停止
 */

import { extractMetadata, readDurationViaAudio } from "../metadata/index.js";
import { mimeFromName, formatFromName } from "../metadata/util.js";
import { putTrack, getTrack, getAllTracks, getAllTracksCached, getLibraryCacheVersion, updateTrack, setTracksOrder, deleteTrack, bulkDeleteTracks, getStorageEstimate, getBlob, removeTrackFromAllPlaylists, getAllPlaylists, savePlaylist, addTracksToPlaylist } from "../store/library-db.js";
import { setQueueAndPlay, stopPlayback, prewarmTrack, prewarmTracks, playNextTrack, addToQueueEnd } from "../player/audio-engine.js";
import { toast, confirm, openModal, dismissActiveModal, closeActiveModalSync, promptForm, escapeHtml, escapeAttr } from "./components.js";
import { appState } from "../state.js";
import { go, getLastView, saveLastView, getCurrentState, updateCurrentState } from "../router.js";
import { getFastArtworkUrl as getArtworkUrl, releaseArtwork, markArtworkBroken } from "./artwork-cache.js";
import { editTrackMetadata, editSelectedTracksMetadata } from "./metadata-editor.js";
import { openPlayerSoundModal } from "./view-player.js";
import { openDriveImportModal, isDriveConnected } from "../gdrive/drive-service.js";
import { openYouTubeDownloadModal } from "./youtube-modal.js";
import { openBilibiliDownloadModal } from "./bilibili-modal.js";
import { openVideoExtractModal } from "./video-extract-modal.js";
import { openArtworkFetcherModal } from "./artwork-fetcher-modal.js";
import { exportLibraryToDrive, importLibraryFromDrive, getDriveSyncFileInfo, syncLibraryWithDrive, recordLibraryModified } from "../store/sync-service.js";
import { groupTracksIntoAlbums, getCachedAlbums, sortAlbums } from "../metadata/album-util.js";
import { groupTracksIntoArtists, getCachedArtists, sortArtists, getIndexChar, JAPANESE_INDEX_CHARS } from "../metadata/artist-util.js";
import { findDuplicateInList, cleanDuplicateTracks, findDuplicateGroups } from "../store/dedup-service.js";
import { VirtualList } from "./virtual-scroll.js";

// ファイル拡張子の許可リスト
const ALLOW_EXT = /\.(mp3|m4a|m4b|aac|mp4|flac|ogg|oga|opus|wav|webm)$/i;

let unsubState = null;
let tracksCache = [];
let virtualList = null;
// 直近の renderList で生成した「画面に見えているそのままの順序の」配列。
// 再生キューはこれを使う（ソート/フィルタを尊重する）
let visibleTracks = [];
let filterText = "";
// デフォルトは手動並び替え（曲を追加した順 = addedAt にフォールバック）
let sortKey = "manual-asc";
let showDisabled = true;
let quickFilter = "all";

// 任意の曲選択・一括編集モード状態
let isSelectMode = false;
let selectedTrackIds = new Set();

// ライブラリタブ状態: "artists" | "albums" | "tracks" (デフォルト: アーティスト)
let activeTab = "home";
let albumFilterText = "";
let albumSortKey = "title-asc";
let artistFilterText = "";
let artistSortKey = "name-asc";
// タブごとのスクロール位置を独立記憶
let tabScrollPositions = { home: 0, artists: 0, albums: 0, tracks: 0 };

const LIB_ADD_COLLAPSED_KEY = "music_player_lib_add_collapsed";
const SEARCH_HISTORY_KEY = "music_player_search_history";

function isLibAddCollapsed() {
  try { return localStorage.getItem(LIB_ADD_COLLAPSED_KEY) === "1"; } catch { return false; }
}
function setLibAddCollapsed(val) {
  try { localStorage.setItem(LIB_ADD_COLLAPSED_KEY, val ? "1" : "0"); } catch {}
}

function getSearchHistory() {
  try {
    const raw = localStorage.getItem(SEARCH_HISTORY_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter((s) => typeof s === "string" && s.trim()).slice(0, 5) : [];
  } catch {
    return [];
  }
}

function recordSearchHistory(term) {
  const q = String(term || "").trim();
  if (q.length < 2) return;
  try {
    const prev = getSearchHistory().filter((s) => s.toLowerCase() !== q.toLowerCase());
    const next = [q, ...prev].slice(0, 5);
    localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(next));
  } catch {}
}

function removeSearchHistoryItem(term) {
  try {
    const next = getSearchHistory().filter((s) => s !== term);
    localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(next));
  } catch {}
}

function readWindowScrollY() {
  if (typeof window === "undefined") return 0;
  return window.scrollY || (typeof document !== "undefined" ? (document.documentElement?.scrollTop || 0) : 0);
}

// ドラッグ並び替え用の一時状態
let dragState = null;
// 現在マウント中のライブラリ画面の refs。取込/再スキャンの後追い完了処理やトグル書込の
//   遅延失敗ハンドラが「いま表示されている画面か」を判定するのに使う(画面遷移後や別マウント
//   への誤った描画・文脈外トーストを防ぐ)。mount でセットし cleanup で null に戻す。
let activeRefs = null;
// 曲 id ごとの再生有効/無効トグル書き込みチェーン。同一曲の連続トグルを直列化し、
//   library-db の一過性リトライ(遅延あり)で「古い書き込みが新しい書き込みより後に commit
//   する順序逆転」が起きるのを防ぐ(後発トグルは前の書き込み完了後に commit される)。
const enabledWriteChains = new Map();
// ストレージ使用量の表示文字列。libStats を renderList と refreshStorage が
// 別フォーマットで奪い合わないよう、ここに保持して常に統一表示する。
let storageInfo = "";
// 取込(onFiles)と再スキャン(rescanMeta)の相互排他フラグ。両者は進捗を
// rescanProgress 要素で共有し tracksCache を書き換えるため、同時実行を禁止する。
let bulkBusy = false;

function persistLibraryState(options = {}) {
  updateCurrentState({
    activeTab,
    filterText,
    albumFilterText,
    artistFilterText,
    sortKey,
    albumSortKey,
    artistSortKey,
    showDisabled,
    quickFilter,
    tabScrollPositions: { ...tabScrollPositions },
  }, { preserveScroll: !!options.preserveScroll });
}

export async function mount(root) {
  // --- ドラッグ並び替えの残置状態をリセット ---
  // モジュールスコープの dragState は SPA 内では他画面遷移を跨いで生存する。
  // 万一 dragend 系イベントが取りこぼされた状態で別画面に遷移すると、
  // 次回ライブラリを開いたとき該当行が画面外 (fixed positioning) のまま
  // 残ってドラッグハンドルが「見えない」現象が起きる可能性がある。
  // mount 開始時に必ずクリアする。
  resetDragState();

  // URL クエリまたはスタック状態または保存状態からタブ復元 (デフォルト: artists)
  const tabMatch = location.hash.match(/\btab=([a-z]+)/);
  const savedState = getCurrentState();
  if (tabMatch && ["home", "tracks", "albums", "artists"].includes(tabMatch[1])) {
    activeTab = tabMatch[1];
  } else if (savedState && ["home", "tracks", "albums", "artists"].includes(savedState.activeTab)) {
    activeTab = savedState.activeTab;
  } else {
    const last = getLastView();
    if (last && ["home", "tracks", "albums", "artists"].includes(last.tab)) {
      activeTab = last.tab;
    } else {
      activeTab = "home";
    }
  }

  // 検索・ソート状態をスタック状態から復元（無ければデフォルト初期値）
  albumFilterText = typeof savedState?.albumFilterText === "string" ? savedState.albumFilterText : "";
  albumSortKey = typeof savedState?.albumSortKey === "string" ? savedState.albumSortKey : "title-asc";
  artistFilterText = typeof savedState?.artistFilterText === "string" ? savedState.artistFilterText : "";
  artistSortKey = typeof savedState?.artistSortKey === "string" ? savedState.artistSortKey : "name-asc";
  filterText = typeof savedState?.filterText === "string" ? savedState.filterText : "";
  sortKey = typeof savedState?.sortKey === "string" ? savedState.sortKey : "manual-asc";
  showDisabled = typeof savedState?.showDisabled === "boolean" ? savedState.showDisabled : true;
  quickFilter = typeof savedState?.quickFilter === "string" ? savedState.quickFilter : "all";
  if (savedState?.tabScrollPositions && typeof savedState.tabScrollPositions === "object") {
    tabScrollPositions = {
      artists: Number(savedState.tabScrollPositions.artists) || 0,
      albums: Number(savedState.tabScrollPositions.albums) || 0,
      tracks: Number(savedState.tabScrollPositions.tracks) || 0,
    };
  }
  isSelectMode = false;
  selectedTrackIds = new Set();
  storageInfo = "";
  // ★ mount 時はスクロール位置復元前なので、保存済み scrollTop を上書きしない (preserveScroll: true)
  persistLibraryState({ preserveScroll: true });

  root.innerHTML = render();
  const refs = collectRefs(root);
  // この画面を「現在表示中」として記録する(後追い完了処理/遅延失敗ハンドラの判定用)。
  activeRefs = refs;

  // コントロールの初期値を復元値に同期
  if (refs.search && filterText) refs.search.value = filterText;
  if (refs.albumSearch && albumFilterText) refs.albumSearch.value = albumFilterText;
  if (refs.artistSearch && artistFilterText) refs.artistSearch.value = artistFilterText;
  if (refs.sort) refs.sort.value = sortKey;
  if (refs.albumSort) refs.albumSort.value = albumSortKey;
  if (refs.artistSort) refs.artistSort.value = artistSortKey;
  if (refs.showDisabledChk) refs.showDisabledChk.checked = showDisabled;
  if (refs.quickFilterBar) {
    refs.quickFilterBar.querySelectorAll(".quick-filter-chip").forEach((c) => {
      c.classList.toggle("is-active", c.dataset.filter === quickFilter);
    });
  }

  // 仮想スクロールの初期化（60件以上で発動、DOM要素削減 & スムーズ追従）
  if (refs.list) {
    virtualList = new VirtualList({
      container: refs.list,
      itemHeight: 58,
      buffer: 8,
      minItemsForVirtual: 60,
      renderItem: (track) => rowHtml(track, appState.get().currentTrack),
      scrollParent: window,
    });
  }

  // 初期描画。IDB エラー等で読込に失敗しても未処理例外にせず、空一覧+通知に留める
  // (他経路 onFiles/delete/rescanMeta と同じエラーハンドリング方針に揃える)。
  try {
    await reloadTracks(refs);
    // ストレージ使用量取得は遅いため描画・遷移完了をブロックせず裏で反映する
    refreshStorage(refs).catch(() => {});
  } catch (e) {
    console.warn("ライブラリ初期読込に失敗", e);
    toast("ライブラリの読込に失敗しました。画面を開き直してください", "err");
  }

  // 「音楽を追加」パネルの折りたたみ切替
  if (refs.addToggleBtn && refs.addBody) {
    refs.addToggleBtn.addEventListener("click", () => {
      const nextCollapsed = !refs.addBody.hidden;
      refs.addBody.hidden = nextCollapsed;
      setLibAddCollapsed(nextCollapsed);
      refs.addToggleBtn.setAttribute("aria-expanded", String(!nextCollapsed));
      const arrow = refs.addToggleBtn.querySelector(".lib-add-chevron");
      if (arrow) arrow.textContent = nextCollapsed ? "▾" : "▴";
    });
  }

  // 検索欄のクリアボタン & 検索履歴チップ初期化ヘルパー
  const bindSearchEnhancements = (inputEl, clearBtn, historyBox, onValueChange) => {
    if (!inputEl) return;
    const syncClear = () => {
      if (clearBtn) clearBtn.hidden = !inputEl.value;
    };
    const renderHistoryChips = () => {
      if (!historyBox) return;
      const items = getSearchHistory();
      if (!items.length || inputEl.value.trim()) {
        historyBox.hidden = true;
        historyBox.innerHTML = "";
        return;
      }
      historyBox.hidden = false;
      historyBox.innerHTML =
        `<span class="search-history-label">履歴:</span>` +
        items.map((q) =>
          `<span class="search-history-chip" data-q="${escapeAttr(q)}"><button type="button" class="search-history-use">${escapeHtml(q)}</button><button type="button" class="search-history-del" aria-label="履歴を削除" title="削除">✕</button></span>`
        ).join("");
    };
    syncClear();
    inputEl.addEventListener("input", () => {
      syncClear();
      renderHistoryChips();
    });
    inputEl.addEventListener("focus", () => renderHistoryChips());
    inputEl.addEventListener("blur", () => {
      if (inputEl.value.trim().length >= 2) recordSearchHistory(inputEl.value.trim());
      setTimeout(() => { if (historyBox) historyBox.hidden = true; }, 180);
    });
    inputEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing) {
        if (inputEl.value.trim().length >= 2) recordSearchHistory(inputEl.value.trim());
        if (historyBox) historyBox.hidden = true;
      } else if (e.key === "Escape" && inputEl.value) {
        inputEl.value = "";
        syncClear();
        onValueChange("");
        renderHistoryChips();
      }
    });
    if (clearBtn) {
      clearBtn.addEventListener("click", () => {
        inputEl.value = "";
        syncClear();
        onValueChange("");
        inputEl.focus();
        renderHistoryChips();
      });
    }
    if (historyBox) {
      historyBox.addEventListener("mousedown", (e) => e.preventDefault());
      historyBox.addEventListener("click", (e) => {
        const chip = e.target.closest(".search-history-chip");
        if (!chip) return;
        const q = chip.dataset.q || "";
        if (e.target.closest(".search-history-del")) {
          removeSearchHistoryItem(q);
          renderHistoryChips();
          return;
        }
        inputEl.value = q;
        syncClear();
        onValueChange(q);
        historyBox.hidden = true;
      });
    }
  };

  bindSearchEnhancements(refs.artistSearch, refs.artistSearchClear, refs.artistSearchHistory, (val) => {
    artistFilterText = val.trim().toLowerCase();
    persistLibraryState();
    renderArtists(refs);
  });
  bindSearchEnhancements(refs.albumSearch, refs.albumSearchClear, refs.albumSearchHistory, (val) => {
    albumFilterText = val.trim().toLowerCase();
    persistLibraryState();
    renderAlbums(refs);
  });
  bindSearchEnhancements(refs.search, refs.searchClear, refs.trackSearchHistory, (val) => {
    filterText = val.trim().toLowerCase();
    persistLibraryState();
    renderList(refs);
  });

  // 「再生中の曲へジャンプ」ボタン
  if (refs.jumpPlayingBtn) {
    refs.jumpPlayingBtn.addEventListener("click", () => {
      const cur = appState.get().currentTrack;
      if (!cur) return;
      const idx = visibleTracks.findIndex((t) => t.id === cur.id);
      if (idx < 0) {
        toast("現在のフィルタ条件に再生中の曲が含まれていません", "info");
        return;
      }
      if (virtualList && virtualList.container === refs.list && !virtualList.isBypassed) {
        const listTop = refs.list.getBoundingClientRect().top + readWindowScrollY();
        const targetY = Math.max(0, listTop + idx * 58 - 140);
        try { window.scrollTo({ top: targetY, behavior: "smooth" }); } catch { window.scrollTo(0, targetY); }
      } else {
        const row = refs.list?.querySelector(`.track-row[data-id="${cssEscape(cur.id)}"]`);
        if (row && typeof row.scrollIntoView === "function") {
          row.scrollIntoView({ behavior: "smooth", block: "center" });
          row.classList.add("is-jump-highlight");
          setTimeout(() => row.classList.remove("is-jump-highlight"), 1400);
        }
      }
    });
  }

  // タブ切替（タブごとにスクロール位置を独立記憶・復元）
  refs.tabBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const tab = btn.dataset.tab;
      if (!tab || tab === activeTab) return;
      // 離脱元タブのスクロール位置を保存
      tabScrollPositions[activeTab] = readWindowScrollY();
      activeTab = tab;
      refs.tabBtns.forEach((b) => {
        const isAct = b.dataset.tab === activeTab;
        b.classList.toggle("is-active", isAct);
        b.setAttribute("aria-selected", isAct ? "true" : "false");
      });
      if (refs.panelHome) refs.panelHome.hidden = activeTab !== "home";
      if (refs.panelTracks) refs.panelTracks.hidden = activeTab !== "tracks";
      if (refs.panelAlbums) refs.panelAlbums.hidden = activeTab !== "albums";
      if (refs.panelArtists) refs.panelArtists.hidden = activeTab !== "artists";

      const newHash = `#/library?tab=${activeTab}`;
      if (location.hash !== newHash) {
        history.replaceState(null, "", newHash);
      }

      if (activeTab === "home" && dirtyTabs.home) {
        renderHome(refs);
        dirtyTabs.home = false;
      } else if (activeTab === "artists" && dirtyTabs.artists) {
        renderArtists(refs);
        dirtyTabs.artists = false;
      } else if (activeTab === "albums" && dirtyTabs.albums) {
        renderAlbums(refs);
        dirtyTabs.albums = false;
      } else if (activeTab === "tracks" && dirtyTabs.tracks) {
        renderList(refs);
        dirtyTabs.tracks = false;
      }

      const nextY = Math.max(0, Number(tabScrollPositions[activeTab]) || 0);
      if (typeof window !== "undefined" && typeof window.scrollTo === "function") {
        if (typeof requestAnimationFrame === "function") {
          requestAnimationFrame(() => { try { window.scrollTo(0, nextY); } catch {} });
        } else {
          try { window.scrollTo(0, nextY); } catch {}
        }
      }
      persistLibraryState({ preserveScroll: true });
      saveLastView({
        hash: newHash,
        name: "library",
        query: `tab=${activeTab}`,
        tab: activeTab,
        scrollTop: nextY,
      });
    });
  });

  // ホームタブのカードクリック（曲カード=そのセクションをキューに再生、アルバム=詳細へ）
  if (refs.homeSections) {
    refs.homeSections.addEventListener("click", (e) => {
      const quickPlay = e.target.closest(".album-quick-play-btn");
      if (quickPlay) {
        e.stopPropagation();
        const key = quickPlay.closest(".album-card")?.dataset?.key;
        const alb = key && cachedAlbumsGroup ? cachedAlbumsGroup.find((a) => a.key === key) : null;
        const playable = (alb?.tracks || []).filter((t) => t.enabled !== false);
        if (playable.length > 0) setQueueAndPlay(playable, 0);
        else toast("再生可能な曲がありません", "info");
        return;
      }
      const playAll = e.target.closest("[data-home-play-all]");
      if (playAll) {
        const queue = homeSectionQueues[playAll.dataset.homePlayAll] || [];
        if (queue.length > 0) setQueueAndPlay(queue, 0);
        return;
      }
      const trackCard = e.target.closest(".home-track-card, .home-quick-card, .home-list-row");
      if (trackCard) {
        const queue = homeSectionQueues[trackCard.dataset.homeSection] || [];
        const idx = queue.findIndex((t) => t.id === trackCard.dataset.trackId);
        if (idx >= 0) setQueueAndPlay(queue, idx);
        return;
      }
      const albumCard = e.target.closest(".album-card");
      if (albumCard && albumCard.dataset.key) {
        tabScrollPositions.home = readWindowScrollY();
        persistLibraryState();
        go("album", { key: albumCard.dataset.key });
      }
    });
  }

  // アルバム検索 & ソート & カードクリック（クイック再生ボタン対応）
  if (refs.albumSearch) {
    refs.albumSearch.addEventListener("input", () => {
      albumFilterText = refs.albumSearch.value.trim().toLowerCase();
      persistLibraryState();
      renderAlbums(refs);
    });
  }
  if (refs.albumSort) {
    refs.albumSort.addEventListener("change", () => {
      albumSortKey = refs.albumSort.value;
      persistLibraryState();
      renderAlbums(refs);
    });
  }
  if (refs.albumGrid) {
    const openAlbumCard = (card) => {
      if (card && card.dataset.key) {
        tabScrollPositions.albums = readWindowScrollY();
        persistLibraryState();
        go("album", { key: card.dataset.key });
      }
    };
    refs.albumGrid.addEventListener("click", (e) => {
      const quickPlay = e.target.closest(".album-quick-play-btn");
      if (quickPlay) {
        e.stopPropagation();
        const card = quickPlay.closest(".album-card");
        const key = card?.dataset?.key;
        if (key && cachedAlbumsGroup) {
          const alb = cachedAlbumsGroup.find((a) => a.key === key);
          const playable = (alb?.tracks || []).filter((t) => t.enabled !== false);
          if (playable.length > 0) {
            setQueueAndPlay(playable, 0);
          } else {
            toast("再生可能な曲がありません", "info");
          }
        }
        return;
      }
      openAlbumCard(e.target.closest(".album-card"));
    });
    refs.albumGrid.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        const card = e.target.closest(".album-card");
        if (card) { e.preventDefault(); openAlbumCard(card); }
      }
    });
  }

  // アーティスト検索 & ソート & 行クリック（クイック再生ボタン対応）
  if (refs.artistSearch) {
    refs.artistSearch.addEventListener("input", () => {
      artistFilterText = refs.artistSearch.value.trim().toLowerCase();
      persistLibraryState();
      renderArtists(refs);
    });
  }
  if (refs.artistSort) {
    refs.artistSort.addEventListener("change", () => {
      artistSortKey = refs.artistSort.value;
      persistLibraryState();
      renderArtists(refs);
    });
  }
  if (refs.artistList) {
    const openArtistRow = (row) => {
      if (row && (row.dataset.key || row.dataset.name)) {
        tabScrollPositions.artists = readWindowScrollY();
        persistLibraryState();
        go("artist", {
          key: row.dataset.key || "",
          name: row.dataset.name || "",
        });
      }
    };
    refs.artistList.addEventListener("click", (e) => {
      const quickPlay = e.target.closest(".artist-quick-play-btn");
      if (quickPlay) {
        e.stopPropagation();
        const row = quickPlay.closest(".artist-row");
        const key = row?.dataset?.key;
        if (key && cachedArtistsGroup) {
          const art = cachedArtistsGroup.find((a) => a.key === key);
          const playable = (art?.tracks || []).filter((t) => t.enabled !== false);
          if (playable.length > 0) {
            setQueueAndPlay(playable, 0);
          } else {
            toast("再生可能な曲がありません", "info");
          }
        }
        return;
      }
      openArtistRow(e.target.closest(".artist-row"));
    });
    refs.artistList.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        const row = e.target.closest(".artist-row");
        if (row) { e.preventDefault(); openArtistRow(row); }
      }
    });
  }

  // 入力結線
  // onFiles は冒頭で FileList を同期コピー(Array.from)してから await するため、呼び出し直後に
  //   value をクリアしても取込に影響しない。クリアしないと同一ファイルの再選択で change が
  //   再発火せず「取込(または削除)→同じファイルを再追加」の導線が塞がる。
  refs.fileInput.addEventListener("change", (e) => { onFiles(refs, e.target.files); e.target.value = ""; });
  refs.folderInput.addEventListener("change", (e) => {
    if (!e.target.files || e.target.files.length === 0) {
      if (appState.get().isIOS) {
        toast("iOS ではフォルダ選択に対応していません。「ファイルを選択」または「Google Drive」をご利用ください", "err");
      }
    }
    onFiles(refs, e.target.files);
    e.target.value = "";
  });
  if (refs.videoInput) {
    refs.videoInput.addEventListener("change", (e) => {
      const file = e.target.files?.[0];
      e.target.value = "";
      if (file) {
        openVideoExtractModal(file, {
          onSaved: async () => {
            await reloadTracks(refs);
            await refreshStorage(refs);
            renderList(refs);
          },
        });
      }
    });
  }

  if (refs.addCombinedBtn) {
    refs.addCombinedBtn.addEventListener("click", () => {
      const isIOS = appState.get().isIOS;
      const actions = [
        {
          label: "🎵 音楽ファイルを選択",
          primary: true,
          onClick: () => { refs.fileInput.click(); },
        },
        {
          label: "🎥 動画から音声を抽出 (カメラロール / MP4)",
          onClick: () => { refs.videoInput.click(); },
        },
      ];

      if (!isIOS) {
        actions.push({
          label: "📂 フォルダを選択",
          onClick: () => { refs.folderInput.click(); },
        });
      }

      actions.push({
        label: "キャンセル",
        onClick: () => {},
      });

      openModal({
        title: "📁 端末から音楽を追加",
        body: `<div style="font-size: 13px; line-height: 1.6; color: var(--fg); margin-bottom: 8px;">追加する音源の形式を選んでください:</div>`,
        actions,
      });
    });
  }

  if (refs.addBtn) refs.addBtn.addEventListener("click", () => refs.fileInput.click());
  if (refs.addFolderBtn) {
    refs.addFolderBtn.addEventListener("click", () => {
      if (appState.get().isIOS) {
        openModal({
          title: "📂 フォルダ追加について",
          body: `
            <div style="font-size: 13px; line-height: 1.6; color: var(--fg);">
              <div style="margin-bottom: 12px;">
                iOS / iPadOS のブラウザ仕様により、端末の「フォルダ選択（webkitdirectory）」は曲が取得できず 0 件になります。
              </div>
              <div style="background: var(--bg-elev); padding: 12px; border-radius: 8px; border: 1px solid var(--border); margin-bottom: 12px;">
                <strong style="color: var(--accent);">フォルダ内の曲を追加する方法:</strong>
                <div style="margin-top: 8px; line-height: 1.6;">
                  1. <strong>☁ Google Drive から追加（推奨）:</strong><br/>
                  Google Drive 内のフォルダをタップして、フォルダ丸ごと一括追加できます（本体容量消費ゼロ！）。<br/><br/>
                  2. <strong>📁 ファイルを選択:</strong><br/>
                  「ファイル」アプリで「…」➔「選択」から、フォルダ内の曲を全選択して追加できます。
                </div>
              </div>
            </div>
          `,
          actions: [
            { label: "キャンセル", onClick: () => {} },
            {
              label: "📁 ファイルを複数選択",
              onClick: () => refs.fileInput.click(),
            },
            {
              label: "☁ Google Drive からフォルダ追加",
              primary: true,
              onClick: () => {
                if (refs.addGdriveBtn) refs.addGdriveBtn.click();
              },
            },
          ],
        });
        return;
      }
      refs.folderInput.click();
    });
  }
  if (refs.addGdriveBtn) {
    refs.addGdriveBtn.addEventListener("click", () => {
      openDriveImportModal({
        onImported: async () => {
          await reloadTracks(activeRefs || refs);
          await refreshStorage(activeRefs || refs);
        },
      });
    });
  }
  if (refs.addYouTubeBtn) {
    refs.addYouTubeBtn.addEventListener("click", () => {
      openYouTubeDownloadModal({
        onSaved: async () => {
          await reloadTracks(activeRefs || refs);
          await refreshStorage(activeRefs || refs);
        },
      });
    });
  }
  if (refs.addBilibiliBtn) {
    refs.addBilibiliBtn.addEventListener("click", () => {
      openBilibiliDownloadModal({
        onSaved: async () => {
          await reloadTracks(activeRefs || refs);
          await refreshStorage(activeRefs || refs);
        },
      });
    });
  }
  if (refs.syncQuickBtn) {
    refs.syncQuickBtn.addEventListener("click", () => openSyncModal(refs));
  }
  if (refs.rescanBtn) refs.rescanBtn.addEventListener("click", () => rescanMeta(refs));

  // 検索
  refs.search.addEventListener("input", () => {
    filterText = refs.search.value.trim().toLowerCase();
    persistLibraryState();
    renderList(refs);
  });
  refs.sort.addEventListener("change", () => {
    sortKey = refs.sort.value;
    persistLibraryState();
    renderList(refs);
  });
  refs.showDisabledChk.addEventListener("change", () => {
    showDisabled = refs.showDisabledChk.checked;
    persistLibraryState();
    renderList(refs);
  });

  // 複数選択モード・一括操作バー結線
  if (refs.selectModeBtn) {
    refs.selectModeBtn.addEventListener("click", () => {
      toggleSelectMode(refs);
    });
  }
  if (refs.selectDoneBtn) {
    refs.selectDoneBtn.addEventListener("click", () => {
      toggleSelectMode(refs, false);
    });
  }
  if (refs.selectAllBtn) {
    refs.selectAllBtn.addEventListener("click", () => {
      visibleTracks.forEach((t) => selectedTrackIds.add(t.id));
      updateBulkBarUI(refs);
      renderList(refs);
    });
  }
  if (refs.selectClearBtn) {
    refs.selectClearBtn.addEventListener("click", () => {
      selectedTrackIds.clear();
      updateBulkBarUI(refs);
      renderList(refs);
    });
  }
  if (refs.bulkEditBtn) {
    refs.bulkEditBtn.addEventListener("click", () => {
      const selected = tracksCache.filter((t) => selectedTrackIds.has(t.id));
      if (selected.length === 0) {
        toast("曲を選択してください", "info");
        return;
      }
      editSelectedTracksMetadata(selected, async () => {
        await reloadTracks(refs);
        await refreshStorage(refs);
        updateBulkBarUI(refs);
      });
    });
  }
  if (refs.bulkPlaylistBtn) {
    refs.bulkPlaylistBtn.addEventListener("click", () => {
      const selected = tracksCache.filter((t) => selectedTrackIds.has(t.id));
      if (selected.length === 0) {
        toast("曲を選択してください", "info");
        return;
      }
      openAddSelectedTracksToPlaylistModal(selected, refs);
    });
  }
  if (refs.bulkDeleteBtn) {
    refs.bulkDeleteBtn.addEventListener("click", () => {
      bulkDeleteSelectedTracks(refs);
    });
  }

  // クイックフィルタ（Spotify風チップバー）
  if (refs.quickFilterBar) {
    refs.quickFilterBar.addEventListener("click", (e) => {
      const chip = e.target.closest(".quick-filter-chip");
      if (!chip) return;
      const f = chip.dataset.filter || "all";
      if (f === quickFilter) return;
      quickFilter = f;
      persistLibraryState();
      refs.quickFilterBar.querySelectorAll(".quick-filter-chip").forEach((c) => {
        c.classList.toggle("is-active", c.dataset.filter === quickFilter);
      });
      renderList(refs);
    });
  }

  // 長押し（Long Press）による複数選択モード移行 ＆ クリック委譲
  let longPressTimer = null;
  let longPressStartPos = null;
  let suppressClickForLongPress = false;

  const cancelLongPress = () => {
    if (longPressTimer) {
      clearTimeout(longPressTimer);
      longPressTimer = null;
    }
    longPressStartPos = null;
  };

  refs.list.addEventListener("pointerdown", (e) => {
    const row = e.target.closest(".track-row");
    if (row && row.dataset.id) {
      prewarmTrack(row.dataset.id, { onlyIfCached: true });
    }
    if (e.target.closest("button, [data-act], .drag-handle")) return;
    if (!row || !row.dataset.id) return;
    if (isSelectMode) return;

    longPressStartPos = { x: e.clientX, y: e.clientY };
    longPressTimer = setTimeout(() => {
      longPressTimer = null;
      suppressClickForLongPress = true;
      toggleSelectMode(refs, true);
      toggleTrackSelectionInList(row.dataset.id, row, refs);
      if (typeof navigator !== "undefined" && navigator.vibrate) {
        try { navigator.vibrate(40); } catch (_) {}
      }
    }, 450);
  });

  refs.list.addEventListener("pointermove", (e) => {
    if (!longPressTimer || !longPressStartPos) return;
    const dx = Math.abs(e.clientX - longPressStartPos.x);
    const dy = Math.abs(e.clientY - longPressStartPos.y);
    if (dx > 10 || dy > 10) {
      cancelLongPress();
    }
  });

  refs.list.addEventListener("pointerup", cancelLongPress);
  refs.list.addEventListener("pointercancel", cancelLongPress);
  refs.list.addEventListener("contextmenu", (e) => {
    if (isSelectMode || longPressTimer) {
      e.preventDefault();
    }
  });

  // 一覧クリック委譲
  refs.list.addEventListener("click", (e) => {
    if (suppressClickForLongPress) {
      suppressClickForLongPress = false;
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    onListClick(e, refs);
  });

  // 並び替え（手動ソート時のみ動作）
  const cleanupReorder = installReorder(refs);

  // ★ 再生中ハイライト & ローディングスピナー追従:
  //   renderList(refs) を毎回呼ぶと innerHTML 全体が再生成され、
  //   タップ途中（pointerdown → pointerup の間）に DOM 行が破棄されて
  //   click イベントが消失する原因になっていた。
  //   既存 DOM 行のクラスとインジケータのみを差分更新する軽量関数を使う。
  unsubState = appState.subscribe(["currentTrack", "isPlaying", "loadingTrackId"], () => {
    updatePlayingHighlight(refs);
  });

  // バックグラウンドでのメタデータ・アートワーク補完や同期完了時にキャッシュと表示を更新
  const onTrackUpdated = (e) => {
    const updated = e?.detail?.track;
    if (!updated || !updated.id) return;
    const idx = tracksCache.findIndex((t) => t.id === updated.id);
    if (idx >= 0) {
      tracksCache[idx] = { ...tracksCache[idx], ...updated };
      cachedAlbumsGroup = null;
      cachedArtistsGroup = null;
      dirtyTabs.albums = true;
      dirtyTabs.artists = true;
      updateTrackRowInPlace(refs, tracksCache[idx]);
    }
  };
  const onLibrarySynced = () => {
    if (activeRefs) reloadTracks(activeRefs);
  };
  window.addEventListener("music-player:track-updated", onTrackUpdated);
  window.addEventListener("music-player:library-synced", onLibrarySynced);

  // 「現在再生中のプレイリスト」バナー
  const unsubPlaylist = appState.subscribe(
    ["currentPlaylistId", "currentPlaylistName"],
    (s) => updateNowPlayingBanner(refs, s)
  );

  return () => {
    if (unsubState) unsubState();
    unsubState = null;
    if (unsubPlaylist) unsubPlaylist();
    window.removeEventListener("music-player:track-updated", onTrackUpdated);
    window.removeEventListener("music-player:library-synced", onLibrarySynced);
    if (cleanupReorder) cleanupReorder();
    if (virtualList) {
      virtualList.destroy();
      virtualList = null;
    }
    // この画面はもう表示されていない。後追い処理/遅延失敗ハンドラが誤って描画・通知しないよう
    //   activeRefs を解除する(同 refs で再マウントされた場合は mount が再セットする)。
    activeRefs = null;
  };
}

/**
 * 曲一覧の再生中ハイライト・スピナーのみを DOM 再構築なしで軽量更新する
 */
function updatePlayingHighlight(refs) {
  if (!refs || !refs.list) return;
  const s = appState.get();
  const curId = s.currentTrack?.id || null;
  const loadingId = s.loadingTrackId || null;
  const rows = refs.list.querySelectorAll(".track-row[data-id]");
  rows.forEach((row) => {
    const id = row.dataset.id;
    const isPlaying = !!curId && id === curId;
    const isLoading = !!loadingId && id === loadingId;
    row.classList.toggle("is-playing", isPlaying);
    row.classList.toggle("is-loading", isLoading);
    const wrap = row.querySelector(".track-art-wrap");
    if (wrap) {
      const existingEq = wrap.querySelector(".track-eq-indicator");
      if (isLoading) {
        const html = `<div class="track-eq-indicator" aria-label="読み込み中"><span class="track-spinner"></span></div>`;
        if (existingEq) existingEq.outerHTML = html;
        else wrap.insertAdjacentHTML("beforeend", html);
      } else if (isPlaying) {
        const html = `<div class="track-eq-indicator" aria-label="再生中"><span class="track-eq-bar"></span><span class="track-eq-bar"></span><span class="track-eq-bar"></span></div>`;
        if (existingEq) existingEq.outerHTML = html;
        else wrap.insertAdjacentHTML("beforeend", html);
      } else if (existingEq) {
        existingEq.remove();
      }
    }
  });
}

/**
 * 単一トラックのメタデータ/アートワーク更新を既存 DOM 行へ即時反映する
 */
function updateTrackRowInPlace(refs, t) {
  if (!refs || !refs.list || !t?.id) return;
  const row = refs.list.querySelector(`.track-row[data-id="${cssEscape(t.id)}"]`);
  if (!row) return;
  const subEl = row.querySelector(".track-sub");
  if (subEl) {
    const sub = [t.artist || "(不明)", t.album || ""].filter(Boolean).join(" — ");
    subEl.textContent = sub;
  }
  const wrap = row.querySelector(".track-art-wrap");
  const artUrl = getArtworkUrl(t);
  if (wrap && artUrl) {
    const curImg = wrap.querySelector("img.track-art");
    if (curImg) {
      if (curImg.getAttribute("src") !== artUrl) curImg.src = artUrl;
    } else {
      const placeholder = wrap.querySelector(".track-art");
      if (placeholder) {
        const img = document.createElement("img");
        img.className = "track-art";
        img.src = artUrl;
        img.alt = "";
        img.loading = "lazy";
        img.decoding = "async";
        placeholder.replaceWith(img);
      }
    }
  }
}

/**
 * ライブラリ画面の上部に「プレイリスト「X」を再生中」バナーを表示
 */
function updateNowPlayingBanner(refs, s) {
  const banner = refs.npBanner;
  if (!banner) return;
  if (s.currentPlaylistId && s.currentPlaylistName) {
    banner.hidden = false;
    banner.innerHTML = `🔊 プレイリスト <a class="np-link" href="#/playlist?id=${escapeAttr(s.currentPlaylistId)}">「${escapeHtml(s.currentPlaylistName)}」</a> を再生中`;
  } else {
    banner.hidden = true;
    banner.innerHTML = "";
  }
}

function render() {
  const addCollapsed = isLibAddCollapsed();
  return `
    <section class="library-view">
      <!-- 「現在再生中のプレイリスト」バナー -->
      <div class="now-playing-from" id="np-banner" hidden></div>

      <!-- 上部ヘッダー & 設定を同期 (別枠) -->
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px;">
        <h2 style="margin: 0; font-size: 20px; font-weight: 700;">ライブラリ</h2>
        <!-- 設定を同期 (別枠) -->
        <button class="btn" id="btn-sync-quick" style="font-weight: 600; font-size: 12px; padding: 5px 12px; border-color: var(--accent); color: var(--accent); background: rgba(var(--accent-rgb, 79, 140, 255), 0.08);" title="iPad ↔ iPhone 端末間同期 (Google Drive で変更内容を反映)">
          🔄 端末間同期
        </button>
      </div>

      <!-- 音源追加領域（折りたたみ対応・3つの項目にすっきり集約） -->
      <div class="library-add" style="margin-bottom: 12px; padding: 8px 12px;">
        <div class="library-add-header" style="display: flex; justify-content: space-between; align-items: center;">
          <button type="button" class="lib-add-toggle-btn" id="btn-lib-add-toggle" aria-expanded="${!addCollapsed}" aria-controls="lib-add-body">
            <span>＋ 音楽を追加</span>
            <span class="lib-add-chevron" aria-hidden="true">${addCollapsed ? "▾" : "▴"}</span>
          </button>
          <button class="btn" id="btn-rescan-meta" style="font-size: 11px; padding: 2px 8px;" title="保存済み全曲のファイルを再パースしてメタデータを更新">
            📋 メタ再スキャン
          </button>
        </div>
        <div id="lib-add-body" class="library-add-body" ${addCollapsed ? "hidden" : ""}>
          <div class="library-add-buttons" style="margin-top: 8px;">
            <button class="btn btn-add-source btn-add-gdrive primary" id="btn-add-gdrive" title="Google Drive から曲やフォルダを一括追加">☁ Google Drive</button>
            <button class="btn btn-add-source btn-add-youtube" id="btn-add-youtube" title="YouTubeのリンクから音源をダウンロードしてGoogle Drive/端末に保存">▶ YouTubeから保存</button>
            <button class="btn btn-add-source btn-add-bilibili" id="btn-add-bilibili" title="Bilibiliのリンクから無変換M4A音源をダウンロードしてGoogle Drive/端末に保存">📺 Bilibili M4A</button>
            <button class="btn btn-add-source btn-add-combined" id="btn-add-combined" title="端末内の音源ファイル・フォルダを追加">📁 端末から追加</button>
          </div>
          <span id="rescan-progress" class="rescan-progress"></span>
        </div>
        <input type="file" id="file-input" multiple
               accept=".mp3,.m4a,.m4b,.aac,.mp4,.flac,.ogg,.oga,.opus,.wav,.webm,audio/*"
               style="display:none" />
        <input type="file" id="folder-input" multiple webkitdirectory directory
               style="display:none" />
        <input type="file" id="video-input" accept="video/*,.mp4,.mov,.webm,.m4v,.avi,.mkv"
               style="display:none" />
      </div>

      <!-- Apple Music スタイル ライブラリタブ (スティッキー固定対応) -->
      <div class="library-tabs-bar is-sticky-tabs" role="tablist" aria-label="ライブラリ表示切替">
        <button class="library-tab-btn ${activeTab === "home" ? "is-active" : ""}" data-tab="home" role="tab" aria-selected="${activeTab === "home" ? "true" : "false"}" aria-controls="panel-home">ホーム</button>
        <button class="library-tab-btn ${activeTab === "artists" ? "is-active" : ""}" data-tab="artists" role="tab" aria-selected="${activeTab === "artists" ? "true" : "false"}" aria-controls="panel-artists">アーティスト</button>
        <button class="library-tab-btn ${activeTab === "albums" ? "is-active" : ""}" data-tab="albums" role="tab" aria-selected="${activeTab === "albums" ? "true" : "false"}" aria-controls="panel-albums">アルバム</button>
        <button class="library-tab-btn ${activeTab === "tracks" ? "is-active" : ""}" data-tab="tracks" role="tab" aria-selected="${activeTab === "tracks" ? "true" : "false"}" aria-controls="panel-tracks">曲</button>
      </div>

      <!-- タブ 0: ホーム -->
      <div class="library-tab-panel" id="panel-home" role="tabpanel" ${activeTab !== "home" ? "hidden" : ""}>
        <div id="home-sections"></div>
      </div>

      <!-- タブ 1: アーティスト (メイン画面) -->
      <div class="library-tab-panel" id="panel-artists" role="tabpanel" ${activeTab !== "artists" ? "hidden" : ""}>
        <div class="library-toolbar">
          <div class="search-input-wrap">
            <input type="search" id="artist-search" aria-label="アーティスト名を検索" placeholder="アーティスト名を検索" autocomplete="off" value="${escapeAttr(artistFilterText)}" />
            <button type="button" class="search-clear-btn" id="artist-search-clear" aria-label="検索をクリア" title="クリア" ${artistFilterText ? "" : "hidden"}>✕</button>
          </div>
          <select id="artist-sort" aria-label="アーティストの並び順">
            <option value="name-asc">名前 (昇順)</option>
            <option value="name-desc">名前 (降順)</option>
            <option value="tracks-desc">曲数が多い順</option>
            <option value="albums-desc">アルバム数が多い順</option>
          </select>
        </div>
        <div class="search-history-bar" id="artist-search-history" hidden></div>
        <div class="library-stats" id="artist-stats"></div>
        <div class="artist-list-container" id="artist-list-container">
          <ul class="artist-list" id="artist-list" role="list"></ul>
        </div>
      </div>

      <!-- タブ 2: アルバム -->
      <div class="library-tab-panel" id="panel-albums" role="tabpanel" ${activeTab !== "albums" ? "hidden" : ""}>
        <div class="library-toolbar">
          <div class="search-input-wrap">
            <input type="search" id="album-search" aria-label="アルバム・アーティスト・年を検索" placeholder="アルバム・アーティスト・年を検索" autocomplete="off" value="${escapeAttr(albumFilterText)}" />
            <button type="button" class="search-clear-btn" id="album-search-clear" aria-label="検索をクリア" title="クリア" ${albumFilterText ? "" : "hidden"}>✕</button>
          </div>
          <select id="album-sort" aria-label="アルバムの並び順">
            <option value="title-asc">アルバム名 (昇順)</option>
            <option value="title-desc">アルバム名 (降順)</option>
            <option value="artist-asc">アーティスト名 (昇順)</option>
            <option value="year-desc">リリース年 (新しい順)</option>
            <option value="year-asc">リリース年 (古い順)</option>
            <option value="recent">最近追加した順</option>
          </select>
        </div>
        <div class="search-history-bar" id="album-search-history" hidden></div>
        <div class="library-stats" id="album-stats"></div>
        <div class="album-grid" id="album-grid" role="list"></div>
      </div>

      <!-- タブ 3: 曲 -->
      <div class="library-tab-panel" id="panel-tracks" role="tabpanel" ${activeTab !== "tracks" ? "hidden" : ""}>
        <div class="library-toolbar">
          <div class="search-input-wrap">
            <input type="search" id="lib-search" aria-label="曲を検索" placeholder="検索: 曲タイトルなどを入力" value="${escapeAttr(filterText)}" />
            <button type="button" class="search-clear-btn" id="lib-search-clear" aria-label="検索をクリア" title="クリア" ${filterText ? "" : "hidden"}>✕</button>
          </div>
          <select id="lib-sort" aria-label="曲の並び順">
            <option value="manual-asc">手動並び替え</option>
            <option value="year-desc">リリース年 (新しい順)</option>
            <option value="year-asc">リリース年 (古い順)</option>
            <option value="title-asc">タイトル(昇順)</option>
            <option value="title-desc">タイトル(降順)</option>
            <option value="artist-asc">アーティスト(昇順)</option>
            <option value="artist-desc">アーティスト(降順)</option>
            <option value="playCount-desc">再生回数が多い順</option>
            <option value="loved-desc">♥ お気に入り (Love)</option>
          </select>
          <label class="settings-row" style="border:none;padding:0;display:flex;gap:6px;align-items:center;">
            <input type="checkbox" id="show-disabled" checked />
            <span>🔇 一時的な再生無効も表示</span>
          </label>
          <button type="button" class="btn" id="btn-lib-select-mode" style="font-size: 12px; padding: 5px 10px; font-weight: 600;" title="複数の曲を選んでアルバム名・アーティスト名等を一括編集">
            ☑️ 曲を選択
          </button>
        </div>
        <div class="search-history-bar" id="track-search-history" hidden></div>

        <!-- Spotify 風 クイックフィルタ・ピル（チップバー） -->
        <div class="quick-filter-bar" id="track-quick-filter-bar" role="toolbar" aria-label="クイックフィルタ">
          <button type="button" class="quick-filter-chip is-active" data-filter="all">すべて</button>
          <button type="button" class="quick-filter-chip" data-filter="loved">♥ お気に入り</button>
          <button type="button" class="quick-filter-chip" data-filter="gdrive">☁ Google Drive</button>
          <button type="button" class="quick-filter-chip" data-filter="cached">💾 保存済</button>
          <button type="button" class="quick-filter-chip" data-filter="video">🎬 動画抽出</button>
          <button type="button" class="quick-filter-chip" data-filter="unplayed">⚡ 未再生</button>
          <button type="button" class="quick-filter-chip" data-filter="memo">📝 メモ付</button>
        </div>

        <!-- 複数曲選択・一括操作バー -->
        <div class="bulk-edit-bar" id="lib-bulk-bar" hidden>
          <div class="bulk-edit-bar-left">
            <span class="bulk-edit-count" id="lib-bulk-count">0 曲選択中</span>
            <button type="button" class="btn bulk-mini-btn" id="btn-lib-select-all">表示中を全選択</button>
            <button type="button" class="btn bulk-mini-btn" id="btn-lib-select-clear">解除</button>
          </div>
          <div class="bulk-edit-bar-actions">
            <button type="button" class="btn primary bulk-action-btn" id="btn-lib-bulk-edit" disabled>✏️ 一括編集 (アルバム変更等)</button>
            <button type="button" class="btn bulk-action-btn" id="btn-lib-bulk-playlist" disabled>📑 プレイリストへ追加</button>
            <button type="button" class="btn danger bulk-action-btn" id="btn-lib-bulk-delete" disabled>🗑️ 一括削除</button>
            <button type="button" class="btn bulk-action-btn" id="btn-lib-select-done">✕ 完了</button>
          </div>
        </div>

        <div class="library-stats-row">
          <div class="library-stats" id="lib-stats"></div>
          <button type="button" class="btn btn-jump-playing" id="btn-lib-jump-playing" hidden title="現在再生中の曲へスクロール">🎵 再生中の曲へ</button>
        </div>

        <ul class="track-list" id="track-list"></ul>
      </div>
    </section>
  `;
}

function collectRefs(root) {
  return {
    npBanner: root.querySelector("#np-banner"),
    tabBtns: Array.from(root.querySelectorAll(".library-tab-btn")),
    panelHome: root.querySelector("#panel-home"),
    homeSections: root.querySelector("#home-sections"),
    panelTracks: root.querySelector("#panel-tracks"),
    panelAlbums: root.querySelector("#panel-albums"),
    panelArtists: root.querySelector("#panel-artists"),
    // 音源追加
    addToggleBtn: root.querySelector("#btn-lib-add-toggle"),
    addBody: root.querySelector("#lib-add-body"),
    fileInput: root.querySelector("#file-input"),
    folderInput: root.querySelector("#folder-input"),
    videoInput: root.querySelector("#video-input"),
    addCombinedBtn: root.querySelector("#btn-add-combined"),
    addBtn: root.querySelector("#btn-add"),
    addFolderBtn: root.querySelector("#btn-add-folder"),
    addGdriveBtn: root.querySelector("#btn-add-gdrive"),
    addYouTubeBtn: root.querySelector("#btn-add-youtube"),
    addBilibiliBtn: root.querySelector("#btn-add-bilibili"),
    syncQuickBtn: root.querySelector("#btn-sync-quick"),
    rescanBtn: root.querySelector("#btn-rescan-meta"),
    rescanProgress: root.querySelector("#rescan-progress"),
    search: root.querySelector("#lib-search"),
    searchClear: root.querySelector("#lib-search-clear"),
    trackSearchHistory: root.querySelector("#track-search-history"),
    sort: root.querySelector("#lib-sort"),
    showDisabledChk: root.querySelector("#show-disabled"),
    selectModeBtn: root.querySelector("#btn-lib-select-mode"),
    bulkBar: root.querySelector("#lib-bulk-bar"),
    bulkCount: root.querySelector("#lib-bulk-count"),
    selectAllBtn: root.querySelector("#btn-lib-select-all"),
    selectClearBtn: root.querySelector("#btn-lib-select-clear"),
    bulkEditBtn: root.querySelector("#btn-lib-bulk-edit"),
    bulkPlaylistBtn: root.querySelector("#btn-lib-bulk-playlist"),
    bulkDeleteBtn: root.querySelector("#btn-lib-bulk-delete"),
    selectDoneBtn: root.querySelector("#btn-lib-select-done"),
    quickFilterBar: root.querySelector("#track-quick-filter-bar"),
    libStats: root.querySelector("#lib-stats"),
    jumpPlayingBtn: root.querySelector("#btn-lib-jump-playing"),
    list: root.querySelector("#track-list"),
    // アルバムタブ
    albumSearch: root.querySelector("#album-search"),
    albumSearchClear: root.querySelector("#album-search-clear"),
    albumSearchHistory: root.querySelector("#album-search-history"),
    albumSort: root.querySelector("#album-sort"),
    albumStats: root.querySelector("#album-stats"),
    albumGrid: root.querySelector("#album-grid"),
    // アーティストタブ
    artistSearch: root.querySelector("#artist-search"),
    artistSearchClear: root.querySelector("#artist-search-clear"),
    artistSearchHistory: root.querySelector("#artist-search-history"),
    artistSort: root.querySelector("#artist-sort"),
    artistStats: root.querySelector("#artist-stats"),
    artistListContainer: root.querySelector("#artist-list-container"),
    artistList: root.querySelector("#artist-list"),
  };
}

// タブごとの再描画必要フラグ（Lazy Rendering 用）
const dirtyTabs = { home: true, tracks: true, albums: true, artists: true };
let cachedAlbumsGroup = null;
let cachedArtistsGroup = null;

async function reloadTracks(refs) {
  tracksCache = await getAllTracksCached();
  dirtyTabs.home = true;
  dirtyTabs.tracks = true;
  dirtyTabs.albums = true;
  dirtyTabs.artists = true;
  cachedAlbumsGroup = null;
  cachedArtistsGroup = null;
  renderActiveTab(refs);
}

function renderActiveTab(refs) {
  if (!refs) return;
  if (activeTab === "home") {
    renderHome(refs);
    dirtyTabs.home = false;
  } else if (activeTab === "artists") {
    renderArtists(refs);
    dirtyTabs.artists = false;
  } else if (activeTab === "albums") {
    renderAlbums(refs);
    dirtyTabs.albums = false;
  } else if (activeTab === "tracks") {
    renderList(refs);
    dirtyTabs.tracks = false;
  }
}

function renderList(refs) {
  if (!refs || !refs.list) return;
  // ★ 手動並び替えのドラッグ中は DOM (浮かせた行・プレースホルダ) を直接
  //   操作しているため、全再描画すると進行中のドラッグが壊れる。
  //   currentTrack 購読は曲切替のたびに renderList を呼ぶので、ドラッグ中に
  //   曲が変わるとここで弾かないと並び替えが中断される。
  //   (ドラッグ完了時の onDragEnd は dragState=null 後に renderList を呼ぶので
  //    そちらは通る)
  if (dragState) return;
  const cur = appState.get().currentTrack;
  let list = tracksCache.slice();
  if (filterText) {
    list = list.filter((t) =>
      (t.title || "").toLowerCase().includes(filterText) ||
      (t.artist || "").toLowerCase().includes(filterText) ||
      (t.album || "").toLowerCase().includes(filterText) ||
      (t.memo || "").toLowerCase().includes(filterText)
    );
  }
  if (!showDisabled) list = list.filter((t) => t.enabled !== false);
  if (quickFilter !== "all") {
    if (quickFilter === "loved") {
      list = list.filter((t) => !!t.loved);
    } else if (quickFilter === "gdrive") {
      list = list.filter((t) => t.source === "gdrive" || (t.id && t.id.startsWith("gd-")));
    } else if (quickFilter === "cached") {
      list = list.filter((t) => !!t.cached || (t.source !== "gdrive" && !(t.id && t.id.startsWith("gd-"))));
    } else if (quickFilter === "video") {
      list = list.filter((t) => t.source === "video" || (t.id && t.id.startsWith("video-")));
    } else if (quickFilter === "unplayed") {
      list = list.filter((t) => !t.playCount || t.playCount === 0);
    } else if (quickFilter === "memo") {
      list = list.filter((t) => !!(t.memo && String(t.memo).trim()));
    }
  }
  list.sort(getComparator(sortKey));

  // 表示順をキャッシュ（再生時はこの順でキューを作る）
  visibleTracks = list;

  // 手動並び替えモード（ドラッグ可能状態）のときは仮想スクロールをバイパスして全件レンダリング
  const filterActive = !!filterText || !showDisabled || quickFilter !== "all";
  const isManualSort = sortKey === "manual-asc" && !filterActive;

  if (list.length === 0) {
    if (virtualList && virtualList.container === refs.list) {
      virtualList.setItems([], { bypass: true });
    }
    refs.list.innerHTML = `<li class="empty-state">${tracksCache.length === 0 ? "ライブラリに曲がありません。上のボタンから音源を追加してください。" : "該当する曲が見つかりません。"}</li>`;
  } else if (virtualList && virtualList.container === refs.list) {
    virtualList.setItems(list, { bypass: isManualSort || !!dragState });
  } else {
    refs.list.innerHTML = list.map((t) => rowHtml(t, cur)).join("");
  }

  refs.libStats.textContent = `${list.length} / ${tracksCache.length} 曲${storageInfo}`;
  if (refs.jumpPlayingBtn) {
    const hasPlaying = !!(cur && list.some((t) => t.id === cur.id));
    refs.jumpPlayingBtn.hidden = !hasPlaying;
  }

  // 先頭数曲を遅延プリウォーム（描画ブロックを防止）
  if (Array.isArray(list) && list.length > 0) {
    const ids = list.slice(0, 5).map((t) => t.id);
    setTimeout(() => prewarmTracks(ids), 160);
  }
}

// ホームタブ: 再生履歴・追加日時からセクションを組み立てる（Aurallis Core の HOME 参考）
let homeSectionQueues = {};

function homeBadgeHtml(t) {
  const hires = (t.sampleRate && t.sampleRate > 48000) || (t.bitDepth && t.bitDepth > 16);
  if (hires) return `<span class="home-badge home-badge-hires">Hi-Res</span>`;
  const fmt = String(t.format || "").toUpperCase();
  if (fmt === "FLAC" || fmt === "WAV") return `<span class="home-badge">${fmt}</span>`;
  return "";
}

function renderHome(refs) {
  if (!refs || !refs.homeSections) return;
  const playable = tracksCache.filter((t) => t.enabled !== false);
  if (playable.length === 0) {
    refs.homeSections.innerHTML = `<div class="empty-state">ライブラリに曲がありません。上のボタンから音源を追加してください。</div>`;
    homeSectionQueues = {};
    return;
  }
  if (!cachedAlbumsGroup) {
    cachedAlbumsGroup = getCachedAlbums(tracksCache, getLibraryCacheVersion());
  }

  const byLastPlayed = playable.filter((t) => t.lastPlayedAt > 0)
    .sort((a, b) => b.lastPlayedAt - a.lastPlayedAt);
  const recentPlayed = byLastPlayed.slice(0, 12);
  const frequent = playable.filter((t) => t.playCount > 0)
    .sort((a, b) => (b.playCount - a.playCount) || (b.lastPlayedAt - a.lastPlayedAt)).slice(0, 9);
  const loved = playable.filter((t) => t.loved)
    .sort((a, b) => b.lastPlayedAt - a.lastPlayedAt).slice(0, 12);
  const rediscover = byLastPlayed.slice(-12).reverse();
  const recentAlbums = cachedAlbumsGroup.slice()
    .sort((a, b) => Math.max(0, ...b.tracks.map((t) => t.addedAt || 0)) - Math.max(0, ...a.tracks.map((t) => t.addedAt || 0)))
    .slice(0, 12);

  homeSectionQueues = { recentPlayed, frequent, loved, rediscover };

  const artImg = (t, cls) => {
    const artUrl = getArtworkUrl(t);
    return artUrl
      ? `<img class="${cls}" src="${escapeAttr(artUrl)}" alt="" loading="lazy" decoding="async" data-img-fallback="placeholder" data-fallback-class="${cls} home-art-placeholder" data-fallback-text="💿" />`
      : `<div class="${cls} home-art-placeholder">💿</div>`;
  };
  const head = (title, section, playLabel) => `
    <div class="home-section-head">
      <h3 class="home-section-title">${title}</h3>
      ${section ? `<button type="button" class="home-play-all" data-home-play-all="${section}">▶ ${playLabel || "すべて再生"}</button>` : ""}
    </div>`;

  // クイック再開: 2列グリッドの横長カード
  const quickSection = recentPlayed.length === 0 ? "" : `
    <section class="home-section">
      ${head("クイック再開")}
      <div class="home-quick-grid">${recentPlayed.slice(0, 6).map((t) => `
        <button type="button" class="home-quick-card" data-home-section="recentPlayed" data-track-id="${escapeAttr(t.id)}" aria-label="${escapeAttr(t.title)} - ${escapeAttr(t.artist)}">
          ${artImg(t, "home-quick-art")}
          <span class="home-quick-text">
            <span class="home-quick-title">${escapeHtml(t.title || "無題")}</span>
            <span class="home-quick-artist">${escapeHtml(t.artist || "")}</span>
          </span>
        </button>`).join("")}</div>
    </section>`;

  // よく聴く曲: カード内のリスト行（再生回数・バッジ付き）
  const frequentSection = frequent.length === 0 ? "" : `
    <section class="home-section">
      ${head("よく聴く曲", "frequent")}
      <div class="home-list-card">${frequent.map((t) => `
        <button type="button" class="home-list-row" data-home-section="frequent" data-track-id="${escapeAttr(t.id)}" aria-label="${escapeAttr(t.title)} - ${escapeAttr(t.artist)}">
          ${artImg(t, "home-list-art")}
          <span class="home-list-text">
            <span class="home-list-title">${escapeHtml(t.title || "無題")}</span>
            <span class="home-list-artist">${escapeHtml(t.artist || "")}</span>
          </span>
          <span class="home-list-meta">${homeBadgeHtml(t)}<span class="home-play-count">${t.playCount}回</span></span>
        </button>`).join("")}</div>
    </section>`;

  // 大きめ正方形カードの横スクロール棚
  const shelfSection = (title, list, section, playLabel) => list.length === 0 ? "" : `
    <section class="home-section">
      ${head(title, section, playLabel)}
      <div class="home-scroll-row">${list.map((t) => `
        <button type="button" class="home-track-card" data-home-section="${section}" data-track-id="${escapeAttr(t.id)}" aria-label="${escapeAttr(t.title)} - ${escapeAttr(t.artist)}">
          <span class="home-track-art-wrap">${artImg(t, "home-track-art")}${homeBadgeHtml(t)}</span>
          <span class="home-track-title">${escapeHtml(t.title || "無題")}</span>
          <span class="home-track-artist">${escapeHtml(t.artist || "")}</span>
        </button>`).join("")}</div>
    </section>`;

  const albumSection = recentAlbums.length === 0 ? "" : `
    <section class="home-section">
      ${head("最近追加したアルバム")}
      <div class="home-scroll-row home-album-row">${recentAlbums.map((a) => {
        const artUrl = a.artworkTrack ? getArtworkUrl(a.artworkTrack) : null;
        const img = artUrl
          ? `<img class="album-card-art" src="${escapeAttr(artUrl)}" alt="${escapeAttr(a.title)}" loading="lazy" decoding="async" data-img-fallback="placeholder" data-fallback-class="album-card-art album-card-placeholder" data-fallback-text="💿" />`
          : `<div class="album-card-art album-card-placeholder">💿</div>`;
        return `
        <div class="album-card" data-key="${escapeAttr(a.key)}" role="button" tabindex="0" aria-label="${escapeAttr(a.title)} - ${escapeAttr(a.albumArtist)}">
          <div class="album-card-art-wrap">
            ${img}
            <button type="button" class="album-quick-play-btn" aria-label="「${escapeAttr(a.title)}」を再生" title="このアルバムを再生">▶</button>
          </div>
          <div class="album-card-info">
            <div class="album-card-title" title="${escapeAttr(a.title)}">${escapeHtml(a.title)}</div>
            <div class="album-card-artist" title="${escapeAttr(a.albumArtist)}">${escapeHtml(a.albumArtist)}</div>
            <div class="album-card-meta">${a.trackCount}曲</div>
          </div>
        </div>`;
      }).join("")}</div>
    </section>`;

  refs.homeSections.innerHTML =
    quickSection +
    frequentSection +
    shelfSection("お気に入り", loved, "loved", "ミックスを再生") +
    albumSection +
    (rediscover.length > 0 && byLastPlayed.length > 12
      ? shelfSection("久しぶりにどう？", rediscover, "rediscover") : "");
}

function renderAlbums(refs) {
  if (!refs || !refs.albumGrid) return;
  if (!cachedAlbumsGroup) {
    cachedAlbumsGroup = getCachedAlbums(tracksCache, getLibraryCacheVersion());
  }
  const allAlbums = cachedAlbumsGroup;
  let list = allAlbums.slice();
  if (albumFilterText) {
    list = list.filter((a) => {
      const t = (a.title || "").toLowerCase();
      const art = (a.albumArtist || "").toLowerCase();
      const yr = (a.year || "").toLowerCase();
      return t.includes(albumFilterText) || art.includes(albumFilterText) || yr.includes(albumFilterText);
    });
  }
  list = sortAlbums(list, albumSortKey);

  if (list.length === 0) {
    refs.albumGrid.innerHTML = `
      <div class="empty-state" style="grid-column: 1 / -1;">
        ${allAlbums.length === 0 ? "ライブラリにアルバムがありません。" : "該当するアルバムが見つかりません。"}
      </div>
    `;
    if (refs.albumStats) refs.albumStats.textContent = `0 / ${allAlbums.length} アルバム`;
    return;
  }

  if (refs.albumStats) refs.albumStats.textContent = `${list.length} / ${allAlbums.length} アルバム`;
  refs.albumGrid.innerHTML = list.map((a) => {
    const artUrl = a.artworkTrack ? getArtworkUrl(a.artworkTrack) : null;
    const artImg = artUrl
      ? `<img class="album-card-art" src="${escapeAttr(artUrl)}" alt="${escapeAttr(a.title)}" loading="lazy" decoding="async" data-img-fallback="placeholder" data-fallback-class="album-card-art album-card-placeholder" data-fallback-text="💿" />`
      : `<div class="album-card-art album-card-placeholder">💿</div>`;

    const metaParts = [];
    if (a.year) metaParts.push(a.year);
    metaParts.push(`${a.trackCount}曲`);
    const metaStr = metaParts.join(" • ");

    return `
      <div class="album-card" data-key="${escapeAttr(a.key)}" role="button" tabindex="0" aria-label="${escapeAttr(a.title)} - ${escapeAttr(a.albumArtist)}">
        <div class="album-card-art-wrap">
          ${artImg}
          <button type="button" class="album-quick-play-btn" aria-label="「${escapeAttr(a.title)}」を再生" title="このアルバムを再生">▶</button>
        </div>
        <div class="album-card-info">
          <div class="album-card-title" title="${escapeAttr(a.title)}">${escapeHtml(a.title)}</div>
          <div class="album-card-artist" title="${escapeAttr(a.albumArtist)}">${escapeHtml(a.albumArtist)}</div>
          <div class="album-card-meta">${escapeHtml(metaStr)}</div>
        </div>
      </div>
    `;
  }).join("");
}

function renderArtists(refs) {
  if (!refs || !refs.artistList) return;
  if (!cachedArtistsGroup) {
    cachedArtistsGroup = getCachedArtists(tracksCache, getLibraryCacheVersion());
  }
  const allArtists = cachedArtistsGroup;
  let list = allArtists.slice();
  if (artistFilterText) {
    list = list.filter((a) => (a.name || "").toLowerCase().includes(artistFilterText));
  }
  list = sortArtists(list, artistSortKey);

  if (list.length === 0) {
    refs.artistList.innerHTML = `
      <li class="empty-state">
        ${allArtists.length === 0 ? "ライブラリにアーティストがいません。" : "該当するアーティストが見つかりません。"}
      </li>
    `;
    if (refs.artistStats) refs.artistStats.textContent = `0 / ${allArtists.length} アーティスト`;
    return;
  }

  if (refs.artistStats) refs.artistStats.textContent = `${list.length} / ${allArtists.length} アーティスト`;

  // 五十音・アルファベットインデックスバーの表示判定
  // アーティスト名昇順（name-asc）かつ 検索フィルタなし、かつある程度件数がある場合
  const showIndex = artistSortKey === "name-asc" && list.length >= 6 && !artistFilterText;
  const presentChars = new Set();

  let lastIndexChar = null;
  const htmlParts = [];

  for (const a of list) {
    const idxChar = getIndexChar(a.name);
    presentChars.add(idxChar);

    // インデックスセクションヘッダー挿入 (name-asc ソート時)
    if (showIndex && idxChar !== lastIndexChar) {
      lastIndexChar = idxChar;
      htmlParts.push(`
        <li class="artist-index-header" id="idx-sec-${encodeURIComponent(idxChar)}" data-index-char="${escapeAttr(idxChar)}">
          ${escapeHtml(idxChar)}
        </li>
      `);
    }

    const artUrl = a.artworkTrack ? getArtworkUrl(a.artworkTrack) : null;
    const avatar = artUrl
      ? `<img class="artist-row-avatar" src="${escapeAttr(artUrl)}" alt="${escapeAttr(a.name)}" loading="lazy" decoding="async" data-img-fallback="placeholder" data-fallback-class="artist-row-avatar artist-avatar-placeholder" data-fallback-text="👤" />`
      : `<div class="artist-row-avatar artist-avatar-placeholder">👤</div>`;

    htmlParts.push(`
      <li class="artist-row" data-key="${escapeAttr(a.key)}" data-name="${escapeAttr(a.name)}" data-index-char="${escapeAttr(idxChar)}" role="button" tabindex="0">
        <div class="artist-row-avatar-wrap">${avatar}</div>
        <div class="artist-row-info">
          <div class="artist-row-name">${escapeHtml(a.name)}</div>
          <div class="artist-row-meta">${a.albumCount}枚のアルバム • ${a.trackCount}曲</div>
        </div>
        <button type="button" class="artist-quick-play-btn" aria-label="${escapeAttr(a.name)} を再生" title="このアーティストを再生">▶</button>
        <span class="artist-row-arrow" aria-hidden="true">›</span>
      </li>
    `);
  }

  refs.artistList.innerHTML = htmlParts.join("");
}

function rowHtml(t, cur) {
  const playing = cur && cur.id === t.id;
  const enabled = t.enabled !== false;
  const loved = !!t.loved;
  const isSelected = isSelectMode && selectedTrackIds.has(t.id);
  const sub = [t.artist || "(不明)", t.album || ""].filter(Boolean).join(" — ");
  // アートワーク URL（無ければ <img> 自体を出さず空の枠を残す）
  const artUrl = getArtworkUrl(t);
  const artImg = artUrl
    ? `<img class="track-art" src="${escapeAttr(artUrl)}" alt="" loading="lazy" decoding="async" data-img-fallback="placeholder" data-fallback-class="track-art" data-fallback-text="" />`
    : `<div class="track-art"></div>`;
  // 手動並び替えモード時のみドラッグハンドル表示（アートワークの左隣に配置）。
  // ★ ただし検索/「無効非表示」フィルタや選択モードが効いていると一覧は部分集合等になるため、
  //   フィルタ中・選択モード中はハンドルを出さず(=is-manual も付けず)並び替えを無効化する。
  const filterActive = !!filterText || !showDisabled || quickFilter !== "all";
  const isManual = sortKey === "manual-asc" && !filterActive && !isSelectMode;
  const selectChk = isSelectMode
    ? `<span class="track-select-chk ${isSelected ? "is-checked" : ""}" data-act="select-chk" role="checkbox" aria-checked="${isSelected ? "true" : "false"}" title="選択">${isSelected ? "✓" : ""}</span>`
    : ``;
  const handle = isManual
    ? `<span class="drag-handle" data-act="handle" role="button" tabindex="0" aria-label="並び替えハンドル（ドラッグで上下移動）" title="ドラッグで並び替え">☰</span>`
    : ``;
  // Love されている曲はハートを表示（旧 ▶ 再生ボタンの代わり）
  // 行/アートワーク/曲名タップで再生されるので、明示的な再生ボタンは不要
  const lovedMark = loved
    ? `<span class="track-loved" title="Loved" aria-label="Loved">♥</span>`
    : `<span class="track-loved-spacer" aria-hidden="true"></span>`;
  const isGdrive = t.source === "gdrive" || (t.id && t.id.startsWith("gd-"));
  const gdriveMark = isGdrive
    ? `<span class="source-badge gdrive-badge" title="Google Drive 音源">☁</span>`
    : ``;
  // 一時無効/有効はスピーカーアイコン
  const toggleIcon = enabled ? "🔊" : "🔇";
  const toggleTitle = enabled ? "一時的に再生無効にする" : "再生を再び有効にする";

  const loading = appState.get().loadingTrackId === t.id;
  const eqIndicator = loading
    ? `<div class="track-eq-indicator" aria-label="読み込み中"><span class="track-spinner"></span></div>`
    : playing
    ? `<div class="track-eq-indicator" aria-label="再生中"><span class="track-eq-bar"></span><span class="track-eq-bar"></span><span class="track-eq-bar"></span></div>`
    : ``;
  const artContainer = `<div class="track-art-wrap">${artImg}${eqIndicator}</div>`;

  return `
    <li class="track-row ${playing ? "is-playing" : ""} ${loading ? "is-loading" : ""} ${enabled ? "" : "is-disabled"} ${isManual ? "is-manual" : ""} ${isSelectMode ? "is-select-mode" : ""} ${isSelected ? "is-selected" : ""}" data-id="${escapeAttr(t.id)}">
      ${selectChk}
      ${handle}
      ${artContainer}
      <div class="track-info">
        <div class="track-title">${gdriveMark}<span class="track-title-text">${escapeHtml(t.title || "(無題)")}</span>${t.memo ? `<span class="track-memo-badge" title="${escapeAttr(t.memo)}">${escapeHtml(t.memo)}</span>` : ""}</div>
        <div class="track-sub">${escapeHtml(sub)}</div>
      </div>
      <div class="track-actions">
        ${lovedMark}
        <button class="icon-btn track-action-btn" data-act="play-next" title="次に再生" aria-label="次に再生">⏭</button>
        <button class="icon-btn track-action-btn" data-act="add-queue" title="キューの末尾に追加" aria-label="キューの末尾に追加">＋</button>
        <button class="icon-btn" data-act="edit" title="曲の情報を編集" aria-label="曲の情報を編集">✏</button>
        <button class="icon-btn" data-act="toggle" title="${toggleTitle}" aria-label="${toggleTitle}">${toggleIcon}</button>
        <button class="icon-btn" data-act="delete" title="削除" aria-label="削除">🗑</button>
        <button class="icon-btn track-more-btn" data-act="more" title="曲メニュー" aria-label="曲メニュー">
          <svg class="ic" viewBox="0 0 24 24"><circle cx="12" cy="5" r="1.75"/><circle cx="12" cy="12" r="1.75"/><circle cx="12" cy="19" r="1.75"/></svg>
        </button>
      </div>
    </li>
  `;
}

// escapeHtml は属性値エスケープにも使用（components.js 側で null-safe）
// escapeAttr は components.js から import 済み

/** CSS セレクタで安全に使える形にエスケープ (CSS.escape のフォールバック) */
function cssEscape(s) {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(s);
  return String(s).replace(/([!"#$%&'()*+,./:;<=>?@\[\]^`{|}~])/g, "\\$1");
}

const LIB_JA_COLLATOR = typeof Intl !== "undefined" && typeof Intl.Collator === "function"
  ? new Intl.Collator("ja")
  : { compare: (a, b) => String(a).localeCompare(String(b), "ja") };

function getComparator(key) {
  switch (key) {
    case "manual-asc":   return (a, b) => orderOf(a) - orderOf(b);
    case "year-desc":
      // リリース年 (新しい順): 降順。年が同じならトラック番号・タイトル昇順
      return (a, b) => {
        const ya = parseInt(a.year, 10) || 0;
        const yb = parseInt(b.year, 10) || 0;
        if (yb !== ya) return yb - ya;
        return LIB_JA_COLLATOR.compare(a.title || "", b.title || "");
      };
    case "year-asc":
      // リリース年 (古い順): 昇順。未設定(0)は末尾へ
      return (a, b) => {
        const ya = parseInt(a.year, 10) || 99999;
        const yb = parseInt(b.year, 10) || 99999;
        if (ya !== yb) return ya - yb;
        return LIB_JA_COLLATOR.compare(a.title || "", b.title || "");
      };
    case "title-asc":    return (a, b) => LIB_JA_COLLATOR.compare(a.title || "", b.title || "");
    case "title-desc":   return (a, b) => LIB_JA_COLLATOR.compare(b.title || "", a.title || "");
    case "artist-asc":   return (a, b) => LIB_JA_COLLATOR.compare(a.artist || "", b.artist || "");
    case "artist-desc":  return (a, b) => LIB_JA_COLLATOR.compare(b.artist || "", a.artist || "");
    case "playCount-desc": return (a, b) => (b.playCount || 0) - (a.playCount || 0);
    case "loved-desc":
      // Love されている曲を上に。Love 同士はタイトル昇順をタイブレーカに使う
      return (a, b) => {
        const la = !!a.loved, lb = !!b.loved;
        if (la !== lb) return Number(lb) - Number(la);
        return LIB_JA_COLLATOR.compare(a.title || "", b.title || "");
      };
    default:             return (a, b) => orderOf(a) - orderOf(b);
  }
}

/**
 * 手動並び替え用: order が無い旧データには addedAt をフォールバック
 */
function orderOf(t) {
  if (typeof t.order === "number") return t.order;
  return t.addedAt || 0;
}

/**
 * 複数選択モード切替・UI更新
 */
function toggleSelectMode(refs, forceState) {
  isSelectMode = typeof forceState === "boolean" ? forceState : !isSelectMode;
  if (!isSelectMode) {
    selectedTrackIds.clear();
  }
  updateBulkBarUI(refs);
  renderList(refs);
}

function updateBulkBarUI(refs) {
  if (!refs) return;
  if (refs.selectModeBtn) {
    refs.selectModeBtn.classList.toggle("is-active", isSelectMode);
    refs.selectModeBtn.textContent = isSelectMode ? "✕ 選択を終了" : "☑️ 曲を選択";
  }
  if (refs.bulkBar) {
    refs.bulkBar.hidden = !isSelectMode;
  }
  // tracksCache に存在しない ID を掃除
  const validIds = new Set(tracksCache.map((t) => t.id));
  for (const id of Array.from(selectedTrackIds)) {
    if (!validIds.has(id)) selectedTrackIds.delete(id);
  }
  const count = selectedTrackIds.size;
  if (refs.bulkCount) {
    refs.bulkCount.textContent = `${count} 曲選択中`;
  }
  if (refs.bulkEditBtn) {
    refs.bulkEditBtn.disabled = count === 0;
  }
  if (refs.bulkPlaylistBtn) {
    refs.bulkPlaylistBtn.disabled = count === 0;
  }
  if (refs.bulkDeleteBtn) {
    refs.bulkDeleteBtn.disabled = count === 0;
  }
}

function toggleTrackSelectionInList(id, row, refs) {
  if (!id) return;
  if (selectedTrackIds.has(id)) {
    selectedTrackIds.delete(id);
  } else {
    selectedTrackIds.add(id);
  }
  const checked = selectedTrackIds.has(id);
  if (row) {
    row.classList.toggle("is-selected", checked);
    const chk = row.querySelector(".track-select-chk");
    if (chk) {
      chk.classList.toggle("is-checked", checked);
      chk.setAttribute("aria-checked", checked ? "true" : "false");
      chk.textContent = checked ? "✓" : "";
    }
  }
  updateBulkBarUI(refs);
}

/**
 * クリック委譲
 */
async function onListClick(e, refs) {
  // PC での Shift / Ctrl / Command クリックで即座に複数選択モード＆トグル
  if (e.shiftKey || e.ctrlKey || e.metaKey) {
    const row = e.target.closest(".track-row");
    if (row && row.dataset.id && !e.target.closest("button[data-act]")) {
      e.preventDefault();
      if (!isSelectMode) {
        toggleSelectMode(refs, true);
      }
      toggleTrackSelectionInList(row.dataset.id, row, refs);
      return;
    }
  }

  // 選択モード中はチェックボックスまたは行全体のクリックで選択トグル（アクションボタン以外）
  const btn = e.target.closest("button[data-act]");
  if (!btn) {
    if (isSelectMode) {
      const row = e.target.closest(".track-row");
      if (row && row.dataset.id) {
        toggleTrackSelectionInList(row.dataset.id, row, refs);
      }
      return;
    }
    // 行クリックで再生（ハンドル領域は除外）
    if (e.target.closest('[data-act="handle"]')) return;
    const row = e.target.closest(".track-row");
    if (row) {
      const id = row.dataset.id;
      const t = tracksCache.find((x) => x.id === id);
      if (t) await playEnabledFrom(t);
    }
    return;
  }
  const row = btn.closest(".track-row");
  const id = row && row.dataset.id;
  if (!id) return;
  const act = btn.dataset.act;
  const t = tracksCache.find((x) => x.id === id);
  if (!t) return;

  if (act === "more") {
    openLibraryTrackActionsModal(t, refs);
    return;
  }
  if (act === "play-next") {
    playNextTrack(t);
    toast("次に再生に追加しました", "info");
    return;
  }
  if (act === "add-queue") {
    addToQueueEnd(t);
    toast("再生キューに追加しました", "info");
    return;
  }

  if (act === "edit") {
    await editTrackMetadata(t, () => {
      cachedAlbumsGroup = null;
      cachedArtistsGroup = null;
      dirtyTabs.albums = true;
      dirtyTabs.artists = true;
      renderList(refs);
    }, { trackList: visibleTracks });
    return;
  }

  if (act === "toggle") {
    toggleTrackEnabled(t, refs, btn);
    return;
  }

  if (act === "delete") {
    await deleteTrackWithConfirm(t, refs);
    return;
  }
}

/**
 * 曲の再生有効/無効トグル処理（直列化キュー＋楽観更新）
 */
function toggleTrackEnabled(t, refs, btn = null) {
  const id = t.id;
  const prev = (t.enabled !== false);
  const next = !prev;
  const row = btn ? btn.closest(".track-row") : refs.list?.querySelector(`.track-row[data-id="${cssEscape(id)}"]`);
  // 1) 楽観更新: DOM とキャッシュを先に書き換える
  t.enabled = next;
  if (row) {
    row.classList.toggle("is-disabled", !next);
    if (btn && btn.dataset.act === "toggle") {
      btn.textContent = next ? "🔊" : "🔇";
      btn.title = next ? "一時的に再生無効にする" : "再生を再び有効にする";
    }
  }
  // 2) 再生中の曲を無効化したら即時停止
  if (!next && appState.get().currentTrack?.id === id) {
    stopPlayback();
    toast("再生中の曲を無効化したため停止しました", "info");
  }
  // 3) 「無効も表示」が OFF のときだけ、行を消すために再描画
  if (!next && !showDisabled) {
    renderList(refs);
  }
  // 4) DB 書き込み（直列化チェーン）
  const runWrite = () => updateTrack(id, { enabled: next });
  const prevChain = enabledWriteChains.get(id) || Promise.resolve();
  const myChain = prevChain.then(runWrite, runWrite);
  enabledWriteChains.set(id, myChain);
  myChain.then(
    () => { if (enabledWriteChains.get(id) === myChain) enabledWriteChains.delete(id); },
    (err) => {
      if (activeRefs !== refs) {
        if (enabledWriteChains.get(id) === myChain) enabledWriteChains.delete(id);
        return;
      }
      if (enabledWriteChains.get(id) !== myChain) return;
      enabledWriteChains.delete(id);
      console.warn("enabled 更新失敗", err);
      // ロールバック
      t.enabled = prev;
      const curRow = refs.list?.querySelector(`.track-row[data-id="${cssEscape(id)}"]`);
      if (curRow) {
        curRow.classList.toggle("is-disabled", !prev);
        const tgl = curRow.querySelector('button[data-act="toggle"]');
        if (tgl) {
          tgl.textContent = prev ? "🔊" : "🔇";
          tgl.title = prev ? "一時的に再生無効にする" : "再生を再び有効にする";
        }
      } else {
        renderList(refs);
      }
      toast("再生有効/無効の切替に失敗しました", "err");
    }
  );
}

/**
 * 曲削除（確認ダイアログ付き、削除前のスクロール・画面位置維持）
 */
async function deleteTrackWithConfirm(t, refs) {
  const id = t.id;
  const yes = await confirm(`「${t.title || "(無題)"}」を削除しますか？`, { danger: true, okLabel: "削除" });
  if (!yes) return;
  if (appState.get().currentTrack?.id === id) {
    stopPlayback();
  }
  const savedScrollY = typeof window !== "undefined" ? window.scrollY : 0;
  let delRes;
  try {
    delRes = await deleteTrack(id);
  } catch (e) {
    console.warn("曲削除に失敗", e);
    toast("削除に失敗しました。もう一度お試しください", "err");
    return;
  }
  enabledWriteChains.delete(id);
  await removeTrackFromAllPlaylists(id).catch((err) => console.warn("プレイリストからの除去失敗", err));
  releaseArtwork(id);
  recordLibraryModified();
  tracksCache = tracksCache.filter((x) => x.id !== id);
  cachedAlbumsGroup = null;
  cachedArtistsGroup = null;
  dirtyTabs.albums = true;
  dirtyTabs.artists = true;
  renderList(refs);
  if (typeof window !== "undefined") {
    window.scrollTo({ top: savedScrollY, behavior: "instant" });
  }
  try { await refreshStorage(refs); } catch (e) { console.warn("削除後のストレージ表示更新に失敗", e); }
  if (delRes && delRes.tombstoneSaved === false) {
    toast("曲は削除されましたが、端末間同期用の削除履歴を保存できませんでした。別端末から曲が復活する可能性があります。", "warn");
  } else {
    toast("削除しました", "ok");
  }
}

/**
 * 複数選択した曲を一括削除（単一トランザクション、スクロール・状態維持）
 */
async function bulkDeleteSelectedTracks(refs) {
  const selectedIds = Array.from(selectedTrackIds);
  if (selectedIds.length === 0) return;

  const yes = await confirm(
    `選択した ${selectedIds.length} 曲を一括削除しますか？\n（ライブラリおよびローカル音源データが完全に削除されます。Google Drive上の元ファイルは削除されません）`,
    { danger: true, okLabel: "一括削除" }
  );
  if (!yes) return;

  const current = appState.get().currentTrack;
  if (current && selectedIds.includes(current.id)) {
    stopPlayback();
  }

  const savedScrollY = typeof window !== "undefined" ? window.scrollY : 0;
  let bulkRes;
  try {
    bulkRes = await bulkDeleteTracks(selectedIds);
  } catch (err) {
    console.warn("一括削除エラー:", err);
    toast("一部またはすべての曲の削除に失敗しました", "err");
    return;
  }

  // 関連データ（プレイリスト所属・アートワークキャッシュ等）の後処理
  for (const id of selectedIds) {
    enabledWriteChains.delete(id);
    removeTrackFromAllPlaylists(id).catch(() => {});
    releaseArtwork(id);
  }

  recordLibraryModified();
  const selectedSet = new Set(selectedIds);
  tracksCache = tracksCache.filter((t) => !selectedSet.has(t.id));
  cachedAlbumsGroup = null;
  cachedArtistsGroup = null;
  dirtyTabs.albums = true;
  dirtyTabs.artists = true;

  // 現在の再生キューからも削除対象を除去（queue は ID 文字列配列）
  try {
    const { queue } = appState.get();
    const getQueueId = (item) => (typeof item === "string" ? item : item?.id);
    if (Array.isArray(queue) && queue.some((item) => selectedSet.has(getQueueId(item)))) {
      appState.set({ queue: queue.filter((item) => !selectedSet.has(getQueueId(item))) });
    }
  } catch (_) {}

  toggleSelectMode(refs, false);
  renderList(refs);

  if (typeof window !== "undefined") {
    window.scrollTo({ top: savedScrollY, behavior: "instant" });
  }

  try { await refreshStorage(refs); } catch (e) { console.warn("削除後のストレージ表示更新に失敗", e); }
  if (bulkRes && bulkRes.tombstoneSaved === false) {
    toast("曲は削除されましたが、端末間同期用の削除履歴を保存できませんでした。別端末から曲が復活する可能性があります。", "warn");
  } else {
    toast(`${selectedIds.length} 曲を一括削除しました`, "ok");
  }
}

/**
 * ライブラリ曲の 3点リーダーメニュー（横グリッド配置）
 */
function openLibraryTrackActionsModal(track, refs) {
  if (!track) return;
  const isLoved = !!track.loved;
  const isEnabled = track.enabled !== false;
  const artUrl = getArtworkUrl(track) || "./icons/icon-192.png";
  const artistText = track.artist || track.albumArtist || "(不明アーティスト)";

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
      <button type="button" class="track-menu-btn" data-act="fetch-art">
        <span class="track-menu-btn-icon">🖼️</span>
        <span class="track-menu-btn-label">画像のみ変更</span>
      </button>
      <button type="button" class="track-menu-btn" data-act="love">
        <span class="track-menu-btn-icon">${isLoved ? "💔" : "❤️"}</span>
        <span class="track-menu-btn-label">${isLoved ? "お気に入り解除" : "お気に入り"}</span>
      </button>
      <button type="button" class="track-menu-btn" data-act="toggle">
        <span class="track-menu-btn-icon">${isEnabled ? "🔇" : "🔊"}</span>
        <span class="track-menu-btn-label">${isEnabled ? "再生無効化" : "再生有効化"}</span>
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
      return;
    }
    if (act === "key-change") {
      closeMenu();
      openPlayerSoundModal(track);
      return;
    }
    if (act === "fetch-art") {
      closeMenu();
      openArtworkFetcherModal({
        tracks: [track],
        onUpdated: () => {
          reloadTracks(refs);
        },
      });
      return;
    }
    if (act === "add-queue") {
      closeMenu();
      addToQueueEnd(track);
      toast("再生キューの末尾に追加しました", "info");
      return;
    }
    if (act === "playlist") {
      // モーダル切り替え（openModal で旧リスナ解放・DOM安全更新）
      openAddToPlaylistModal(track);
      return;
    }
    if (act === "edit") {
      // モーダル切り替え（編集モーダルを即座に安全オープン）
      editTrackMetadata(track, () => {
        cachedAlbumsGroup = null;
        cachedArtistsGroup = null;
        dirtyTabs.albums = true;
        dirtyTabs.artists = true;
        renderList(refs);
      }, { trackList: visibleTracks });
      return;
    }
    if (act === "multi-select") {
      closeMenu();
      selectedTrackIds.add(track.id);
      toggleSelectMode(refs, true);
      toast("一括編集する曲を選択して「✏️ 一括編集」を押してください", "info");
      return;
    }
    if (act === "love") {
      closeMenu();
      const nextLoved = !track.loved;
      track.loved = nextLoved;
      updateTrack(track.id, { loved: nextLoved }).catch((err) => {
        console.warn("loved update failed", err);
      });
      renderList(refs);
      toast(nextLoved ? "お気に入りに追加しました" : "お気に入りを解除しました", "info");
      return;
    }
    if (act === "toggle") {
      closeMenu();
      toggleTrackEnabled(track, refs);
      const isNowEnabled = track.enabled !== false;
      toast(isNowEnabled ? "曲を有効にしました" : "曲を一時的に無効にしました", "info");
      return;
    }
    if (act === "delete") {
      closeMenu();
      deleteTrackWithConfirm(track, refs);
      return;
    }
  });
}

/**
 * プレイリスト選択・追加モーダル（ライブラリ用）
 */
async function openAddToPlaylistModal(track) {
  const playlists = await getAllPlaylists();
  const wrap = document.createElement("div");
  wrap.className = "playlist-picker-modal";

  let listHtml = `
    <div class="playlist-picker-list">
      <button type="button" class="playlist-picker-item create-new" id="btn-create-playlist-for-lib-track">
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

  const createBtn = wrap.querySelector("#btn-create-playlist-for-lib-track");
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
          updatedAt: Date.now(),
        };
        await savePlaylist(newPl);
        toast(`「${newPl.name}」を作成し曲を追加しました`, "ok");
      }
    });
  }

  const items = wrap.querySelectorAll(".playlist-picker-item[data-pl-id]");
  items.forEach((item) => {
    item.addEventListener("click", async () => {
      const plId = item.dataset.plId;
      closeActiveModalSync();
      try {
        await addTracksToPlaylist(plId, [track.id]);
        toast("プレイリストに追加しました", "ok");
      } catch (err) {
        console.warn("プレイリスト追加失敗", err);
        toast("プレイリスト追加に失敗しました", "err");
      }
    });
  });
}

/**
 * 選択した複数曲をプレイリストに一括追加するモーダル
 */
async function openAddSelectedTracksToPlaylistModal(tracks, refs) {
  if (!Array.isArray(tracks) || tracks.length === 0) return;
  const trackIds = tracks.map((t) => t.id);
  const playlists = await getAllPlaylists();
  const wrap = document.createElement("div");
  wrap.className = "playlist-picker-modal";

  let listHtml = `
    <div class="playlist-picker-list">
      <button type="button" class="playlist-picker-item create-new" id="btn-create-playlist-for-bulk">
        <span class="pl-picker-icon">➕</span>
        <div class="pl-picker-text">
          <div class="pl-picker-title">新規プレイリストを作成して ${tracks.length} 曲を追加</div>
        </div>
      </button>
  `;

  if (playlists.length === 0) {
    listHtml += `<div class="empty-hint" style="padding: 16px 10px; font-size: 13px; color: var(--fg-muted); text-align: center;">作成済みのプレイリストはありません</div>`;
  } else {
    for (const pl of playlists) {
      const count = Array.isArray(pl.trackIds) ? pl.trackIds.length : 0;
      listHtml += `
        <button type="button" class="playlist-picker-item" data-pl-id="${escapeAttr(pl.id)}">
          <span class="pl-picker-icon">📑</span>
          <div class="pl-picker-text">
            <div class="pl-picker-title">${escapeHtml(pl.name || "(無題)")}</div>
            <div class="pl-picker-sub">${count}曲</div>
          </div>
        </button>
      `;
    }
  }
  listHtml += `</div>`;
  wrap.innerHTML = listHtml;

  openModal({
    title: `選択した ${tracks.length} 曲をプレイリストに追加`,
    body: wrap,
    actions: [
      { label: "キャンセル" },
    ],
  });

  const createBtn = wrap.querySelector("#btn-create-playlist-for-bulk");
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
          trackIds: trackIds,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
        await savePlaylist(newPl);
        toast(`「${newPl.name}」を作成し ${tracks.length} 曲を追加しました`, "ok");
      }
    });
  }

  const items = wrap.querySelectorAll(".playlist-picker-item[data-pl-id]");
  items.forEach((item) => {
    item.addEventListener("click", async () => {
      const plId = item.dataset.plId;
      closeActiveModalSync();
      try {
        await addTracksToPlaylist(plId, trackIds);
        toast(`プレイリストに ${tracks.length} 曲を追加しました`, "ok");
      } catch (err) {
        console.warn("プレイリスト一括追加失敗", err);
        toast("プレイリスト追加に失敗しました", "err");
      }
    });
  });
}

/* ============ 手動並び替え（Pointer Events 統一）============ */

/**
 * 並び替えハンドラを track-list に取り付ける
 *
 * Pointer Events は iOS Safari 13+ / Android Chrome / デスクトップで統一して
 * 扱えるので、これ一本でマウス・タッチの両方をカバーする。
 *
 * - pointerdown でハンドル要素ならドラッグ開始
 * - setPointerCapture で以降のイベントを必ず同じ要素で受ける（指が動いて
 *   他の要素に乗ってもイベントが取れる）
 * - touch-action: none をハンドル CSS に当てて、スクロール等のジェスチャ
 *   を抑止する（passive リスナでも preventDefault しなくて済む）
 */
function installReorder(refs) {
  const list = refs.list;
  if (!list) return () => {};

  // unmount で document リスナを外せるようにハンドラを束ねる
  const onListDown = (e) => onDragStart(e, refs);
  const onDocMove = (e) => onDragMove(e);
  const onDocEnd = () => onDragEnd(refs);
  list.addEventListener("pointerdown", onListDown);
  document.addEventListener("pointermove", onDocMove);
  document.addEventListener("pointerup", onDocEnd);
  document.addEventListener("pointercancel", onDocEnd);
  return () => {
    list.removeEventListener("pointerdown", onListDown);
    document.removeEventListener("pointermove", onDocMove);
    document.removeEventListener("pointerup", onDocEnd);
    document.removeEventListener("pointercancel", onDocEnd);
    // unmount 時にドラッグ中だった場合、行スタイルとプレースホルダを必ず復元する。
    // (画面遷移で pointerup が取りこぼされ、次回マウント時にハンドル等が
    //  見えなくなる症状の予防)
    resetDragState();
  };
}

/**
 * dragState を null に戻し、関連する DOM 残骸も掃除する
 */
function resetDragState() {
  if (!dragState) return;
  const { row, placeholder, handle, pointerId } = dragState;
  try { handle && handle.releasePointerCapture && handle.releasePointerCapture(pointerId); } catch {}
  if (row) {
    row.classList.remove("is-dragging");
    row.style.position = "";
    row.style.left = "";
    row.style.top = "";
    row.style.width = "";
    row.style.zIndex = "";
    row.style.pointerEvents = "";
  }
  if (placeholder && placeholder.parentNode) {
    // 行があるならプレースホルダの位置に戻してからプレースホルダ除去
    if (row && row.parentNode !== placeholder.parentNode) {
      placeholder.parentNode.insertBefore(row, placeholder);
    }
    placeholder.remove();
  }
  dragState = null;
}

function onDragStart(e, refs) {
  // 既にドラッグ進行中なら無視する。マルチタッチで2本目の指が別ハンドルを掴むと
  //   dragState が上書きされ、1本目の浮いた行とプレースホルダが DOM に取り残される。
  //   onDocEnd は pointerId 非依存で発火し dragState=null に戻すため、ここで弾いても
  //   デッドロックしない（リスト画面の onDragStart と同等の安全網）。
  if (dragState) return;
  // 手動ソート時のみ、かつフィルタ非適用時のみ並び替えを許可する。
  // (フィルタ中は rowHtml がハンドルを出さないが、念のためここでも弾く)
  if (sortKey !== "manual-asc" || filterText || !showDisabled) return;
  // 主ボタンのみ（マウス右クリック等を除外）
  if (e.button !== undefined && e.button !== 0) return;
  const handle = e.target.closest('[data-act="handle"]');
  if (!handle) return;
  const row = handle.closest(".track-row");
  if (!row) return;
  e.preventDefault();

  // setPointerCapture でこのポインタを handle が捕まえ続ける
  try { handle.setPointerCapture(e.pointerId); } catch {}

  const rect = row.getBoundingClientRect();
  dragState = {
    id: row.dataset.id,
    row,
    offsetY: e.clientY - rect.top,
    placeholder: null,
    initialIndex: Array.from(refs.list.children).indexOf(row),
    handle,
    pointerId: e.pointerId,
  };

  // プレースホルダ（行の隙間）を作る
  const ph = document.createElement("li");
  ph.className = "track-row drag-placeholder";
  ph.style.height = rect.height + "px";
  ph.style.border = "2px dashed var(--accent)";
  ph.style.background = "transparent";
  ph.style.borderRadius = "8px";
  row.parentNode.insertBefore(ph, row);
  dragState.placeholder = ph;

  // 行を「浮かせる」
  row.classList.add("is-dragging");
  row.style.position = "fixed";
  row.style.left = rect.left + "px";
  row.style.width = rect.width + "px";
  row.style.zIndex = "1000";
  row.style.pointerEvents = "none";
  moveRowTo(row, e.clientY, dragState.offsetY);
}

function onDragMove(e) {
  if (!dragState) return;
  // 関係ない pointer は無視
  if (dragState.pointerId !== undefined && e.pointerId !== dragState.pointerId) return;
  e.preventDefault();
  moveRowTo(dragState.row, e.clientY, dragState.offsetY);

  // プレースホルダの位置決定
  const list = dragState.placeholder.parentNode;
  const siblings = Array.from(list.children).filter(
    (c) => c !== dragState.row && c !== dragState.placeholder && c.classList.contains("track-row")
  );
  let inserted = false;
  for (const sib of siblings) {
    const r = sib.getBoundingClientRect();
    if (e.clientY < r.top + r.height / 2) {
      list.insertBefore(dragState.placeholder, sib);
      inserted = true;
      break;
    }
  }
  if (!inserted) list.appendChild(dragState.placeholder);
}

function moveRowTo(row, clientY, offsetY) {
  row.style.top = (clientY - offsetY) + "px";
}

async function onDragEnd(refs) {
  if (!dragState) return;
  const { row, placeholder, id, initialIndex, handle, pointerId } = dragState;
  try { handle && handle.releasePointerCapture && handle.releasePointerCapture(pointerId); } catch {}

  // 行のスタイルをリセット
  row.classList.remove("is-dragging");
  row.style.position = "";
  row.style.left = "";
  row.style.top = "";
  row.style.width = "";
  row.style.zIndex = "";
  row.style.pointerEvents = "";
  // 行をプレースホルダの位置に戻し、プレースホルダを除去
  placeholder.parentNode.insertBefore(row, placeholder);
  placeholder.remove();

  // 新しい並びを取得し、order を割り当てて DB に保存
  const list = row.parentNode;
  const ids = Array.from(list.children)
    // placeholder も class "track-row" を持つが data-id を持たない。通常フローでは
    //   上で placeholder を除去済みだが、マルチタッチ残骸が紛れても order 再付与から
    //   除外する（undefined が ids に混じるのを防ぐ防御。リスト画面と同等）。
    .filter((c) => c.classList.contains("track-row") && c.dataset.id)
    .map((c) => c.dataset.id);

  dragState = null;

  const newIndex = ids.indexOf(id);
  if (newIndex === initialIndex) return;

  // 全行に対し新しい order を 1000 刻みで再付与し、変更分を【単一トランザクション】で一括保存する。
  //   件数ぶんの個別 tx だと iOS の一過性 abort で「どれか1件が失敗」しやすかったため、失敗機会を
  //   N→1 に減らし原子的(全件成功か全件未反映)にする。
  try {
    const entries = [];
    for (let i = 0; i < ids.length; i++) {
      const tid = ids[i];
      const newOrder = (i + 1) * 1000;
      const cached = tracksCache.find((t) => t.id === tid);
      if (cached && cached.order !== newOrder) entries.push([tid, newOrder]);
    }
    if (entries.length) {
      await setTracksOrder(entries);
      recordLibraryModified();
    }
    // DB 反映(原子的)成功後に tracksCache の order もまとめて更新する。
    for (const [tid, newOrder] of entries) {
      const cached = tracksCache.find((t) => t.id === tid);
      if (cached) cached.order = newOrder;
    }
    toast("並び順を保存しました", "ok");
  } catch (e) {
    console.warn("並び順保存失敗", e);
    toast("並び順の保存に失敗しました", "err");
    // 単一 tx なので原子的に未反映だが、念のため DB から読み直して tracksCache を整合させ、
    // 以降の描画/再生キューが正しい順序になるようにする。
    try { tracksCache = await getAllTracks(); } catch {}
  }
  renderList(refs);
}

/**
 * 「画面に見えている並び」の有効曲をキューにして、選択曲から再生開始
 * - ソート/検索/フィルタを尊重する
 * - 一時的に再生無効になっている曲はそもそも再生対象外（toast で通知）
 */
async function playEnabledFrom(track) {
  if (track.enabled === false) {
    toast("この曲は再生無効に設定されています", "info");
    return;
  }
  // ライブラリからの再生はプレイリスト由来ではないのでコンテキストをクリア
  appState.set({ currentPlaylistId: null, currentPlaylistName: null });
  const enabled = visibleTracks.filter((t) => t.enabled !== false);
  const idx = enabled.findIndex((t) => t.id === track.id);
  if (idx < 0) {
    // フィルタ等で表示から外れている等の理由で見つからない場合は単曲再生
    await setQueueAndPlay([track], 0);
  } else {
    await setQueueAndPlay(enabled, idx);
  }
}

/* ============ 追加処理 ============ */

// bulk 操作(取込/再スキャン)中、追加・再スキャンボタンをまとめて無効化/復帰する。
// 実際の二重実行防止は bulkBusy が担保するが、rescanBtn だけ無効化して追加ボタンが
// 押せてしまう不整合を避けるための視覚フィードバック(.btn:disabled の CSS が効く)。
function setBulkButtonsDisabled(refs, disabled) {
  if (refs.addCombinedBtn) refs.addCombinedBtn.disabled = disabled;
  if (refs.addBtn) refs.addBtn.disabled = disabled;
  if (refs.addFolderBtn) refs.addFolderBtn.disabled = disabled;
  if (refs.addGdriveBtn) refs.addGdriveBtn.disabled = disabled;
  if (refs.addYouTubeBtn) refs.addYouTubeBtn.disabled = disabled;
  if (refs.addBilibiliBtn) refs.addBilibiliBtn.disabled = disabled;
  if (refs.syncQuickBtn) refs.syncQuickBtn.disabled = disabled;
  if (refs.rescanBtn) refs.rescanBtn.disabled = disabled;
}

async function onFiles(refs, fileList) {
  if (!fileList || !fileList.length) return;
  if (bulkBusy) { toast("他の処理が進行中です。完了をお待ちください", "info"); return; }
  const audio = Array.from(fileList).filter((f) => ALLOW_EXT.test(f.name));
  // ★ 0 バイトファイルは除外する。空ファイルは name|size|lastModified+末尾4KB が
  //   同一になりやすく、hashFile が衝突 → putTrack(upsert) で無言上書き(データ消失)
  //   を起こすため。再生もできないので取込前に弾く。
  const files = audio.filter((f) => f.size > 0);
  const skippedEmpty = audio.length - files.length;
  if (files.length === 0) {
    toast(audio.length === 0 ? "対応する音源ファイルがありません" : "0 バイトのファイルのみのため追加しませんでした", "err");
    return;
  }

  // ★ 動画ファイル（MP4 / MOV / WebM 等）のみが選択された場合:
  //   未変換のまま生動画として保存して "video__hogehoge" というゴミ音源が増殖するのを防ぎ、
  //   高品質 MP3 音声抽出・カット編集画面へ自動誘導する。
  const isVideoFile = (f) => /\.(mp4|mov|webm|m4v|avi|mkv)$/i.test(f.name) || (f.type && f.type.startsWith("video/"));
  const videoFiles = files.filter(isVideoFile);
  const pureAudioFiles = files.filter((f) => !isVideoFile(f));

  if (videoFiles.length > 0 && pureAudioFiles.length === 0) {
    openVideoExtractModal(videoFiles[0], {
      onSaved: async () => {
        await reloadTracks(refs);
        await refreshStorage(refs);
        renderList(refs);
      },
    });
    return;
  }
  bulkBusy = true;
  setBulkButtonsDisabled(refs, true);
  toast(`${files.length} 件を追加中…`);
  // rescanMeta と同様、開始時点で「0 / N」を表示してから進めると進捗の起点が分かる。
  if (refs.rescanProgress) refs.rescanProgress.textContent = `追加中 0 / ${files.length}`;
  let added = 0, failed = 0;
  try {
    for (let i = 0; i < files.length; i++) {
      // ★ 大量取込でも進捗が分かるよう、ファイルごとに進捗を表示する
      //   (開始トーストは数秒で消えるため、無反応に見えるのを防ぐ)。
      if (refs.rescanProgress) refs.rescanProgress.textContent = `追加中 ${i + 1} / ${files.length}`;
      try {
        await ingestFile(files[i]);
        added++;
      } catch (e) {
        failed++;
        console.warn("ingest 失敗", files[i].name, e);
      }
      // ★ 大量取込でメインスレッドを占有しないようファイルごとに event loop へ譲る
      //   (rescanMeta と同じ。タップ応答・ロック画面更新の遅延を防ぐ)。
      await new Promise((r) => setTimeout(r, 0));
    }
  } finally {
    // 例外/中断でも進捗表示・ボタン・busy フラグを必ず戻す
    bulkBusy = false;
    setBulkButtonsDisabled(refs, false);
    if (refs.rescanProgress) refs.rescanProgress.textContent = "";
  }
  const extra = skippedEmpty > 0 ? `（0 バイト ${skippedEmpty} 件をスキップ）` : "";
  // 取込後の一覧再読込はベストエフォート。成功/失敗を 1 つの toast にまとめ、
  // 「追加成功」と「再読込失敗」が別々に出てユーザを混乱させないようにする。
  // (追加自体は IDB に書けているが、失敗すると一覧/再生キューが古いまま=要再表示)
  // 後追いの一覧再読込は「いま表示中の画面(activeRefs)」へ反映する。取込中に別画面へ遷移して
  //   から戻った場合、捕捉した refs は旧マウントの detached DOM なので現在の画面に描画する。
  try {
    await reloadTracks(activeRefs || refs);
    await refreshStorage(activeRefs || refs);
    // 全件失敗(added===0)は容量不足等の要対処エラー。中立の info ではなく err で通知する
    //   (files.length>0 が保証済みのため added===0 のときは failed>0)。
    toast(
      added > 0 ? `${added} 件追加しました${extra}` : "追加に失敗しました（容量不足などの可能性があります）",
      added > 0 ? "ok" : "err"
    );
  } catch (e) {
    console.warn("取込後の一覧再読込に失敗", e);
    toast(
      added > 0
        ? `${added} 件追加しましたが一覧の更新に失敗しました。画面を開き直してください`
        : "追加に失敗しました（容量不足などの可能性があります）",
      "err"
    );
  }
}

/**
 * 単一ファイルをライブラリに登録
 */
async function ingestFile(file) {
  const meta = await extractMetadata(file);
  // duration が 0 なら <audio> で取り直す
  let duration = meta.duration;
  if (!duration || duration <= 0) {
    duration = await readDurationViaAudio(file);
  }
  const id = await hashFile(file);
  // ★ 既存レコードの再取込(同一 id)では、ユーザ管理項目を維持してデータ消失を防ぐ。
  //   さらに、ファイルハッシュが異なっていてもライブラリ内に同一曲（曲名・アーティスト・時間一致）が
  //   既に存在する場合は、重複レコードを作成せず既存曲の ID を引き継いで更新する。
  let existing = await getTrack(id);
  if (!existing && Array.isArray(tracksCache)) {
    const candidate = {
      title: meta.title,
      artist: meta.artist,
      album: meta.album || "",
      discNo: meta.discNo || "",
      trackNo: meta.trackNo || "",
      duration: duration || 0,
      originalName: file.name,
      fileSize: file.size,
    };
    const duplicate = findDuplicateInList(candidate, tracksCache);
    if (duplicate) {
      existing = duplicate;
    }
  }

  const trackId = existing ? existing.id : id;
  const hasUserArt = Boolean(
    existing &&
    (existing.artworkUpdatedAt ||
      existing._noEmbeddedArt ||
      (existing.userEdited && (existing.artworkDataUrl || existing.artworkBlob)))
  );
  const track = {
    ...(existing || {}),
    id: trackId,
    title: existing && existing.userEdited ? existing.title : (meta.title || (existing && existing.title) || file.name),
    artist: existing && existing.userEdited ? existing.artist : (meta.artist || (existing && existing.artist) || ""),
    album: existing && existing.userEdited ? existing.album : (meta.album || (existing && existing.album) || ""),
    albumArtist: existing && existing.userEdited ? existing.albumArtist : (meta.albumArtist || (existing && existing.albumArtist) || ""),
    year: existing && existing.userEdited ? (existing.year || "") : (meta.year || (existing && existing.year) || ""),
    genre: existing && existing.userEdited ? (existing.genre || "") : (meta.genre || (existing && existing.genre) || ""),
    trackNo: existing && existing.userEdited ? (existing.trackNo || "") : (meta.trackNo || (existing && existing.trackNo) || ""),
    // composer/discNo/bpm はパーサ拡張で追加された項目
    composer: existing && existing.userEdited ? (existing.composer || "") : (meta.composer || (existing && existing.composer) || ""),
    discNo: existing && existing.userEdited ? (existing.discNo || "") : (meta.discNo || (existing && existing.discNo) || ""),
    bpm: existing && existing.userEdited ? (existing.bpm || "") : (meta.bpm || (existing && existing.bpm) || ""),
    audioProps: meta.audioProps || (existing && existing.audioProps) || null,
    duration: duration || (existing && existing.duration) || 0,
    mime: meta.mime || mimeFromName(file.name),
    format: meta.format || formatFromName(file.name) || "unknown",
    addedAt: existing ? (existing.addedAt || Date.now()) : Date.now(),
    playCount: existing ? (existing.playCount || 0) : 0,
    lastPlayedAt: existing ? (existing.lastPlayedAt || 0) : 0,
    enabled: existing ? (existing.enabled !== false) : true,
    loved: existing ? !!existing.loved : false,
    fileSize: file.size,
    originalName: file.name,
    artworkBlob: hasUserArt ? (existing.artworkBlob || null) : (meta.artworkBlob || (existing && existing.artworkBlob) || null),
    artworkDataUrl: hasUserArt ? (existing.artworkDataUrl || "") : (meta.artworkDataUrl || (existing && existing.artworkDataUrl) || ""),
    memo: (existing && existing.memo) || "",
    userEdited: existing ? !!existing.userEdited : false,
  };
  if (existing && existing.driveFileId) track.driveFileId = existing.driveFileId;
  // 手動並び順(order)は既存があれば維持する
  if (existing && typeof existing.order === "number") track.order = existing.order;
  await putTrack(track, file);
  // 同一 id / 既存 id の場合、旧 blob の URL キャッシュを破棄して次の描画で再生成
  releaseArtwork(trackId);
  return track;
}

/**
 * ファイル名 + サイズ + 更新日時 + 末尾4KBハッシュで一意ID（簡易、SHA-1ベース）
 */
async function hashFile(file) {
  const seed = `${file.name}|${file.size}|${file.lastModified || 0}`;
  // 末尾チャンクも含めて軽くハッシュ（同名同サイズ別ファイルの誤一致を抑える）
  const tail = file.size > 4096 ? file.slice(file.size - 4096) : file;
  const tailBuf = await tail.arrayBuffer();
  const seedBuf = new TextEncoder().encode(seed).buffer;
  const cat = new Uint8Array(seedBuf.byteLength + tailBuf.byteLength);
  cat.set(new Uint8Array(seedBuf), 0);
  cat.set(new Uint8Array(tailBuf), seedBuf.byteLength);
  const digest = await crypto.subtle.digest("SHA-1", cat);
  const hex = Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
  return `t-${hex.slice(0, 16)}`;
}

/* ============ ストレージ表示 ============ */

async function refreshStorage(refs) {
  const est = await getStorageEstimate();
  if (!est) return;
  if (activeRefs !== refs) return;
  const used = formatBytes(est.usage || 0);
  const quota = formatBytes(est.quota || 0);
  // ストレージ情報は storageInfo に保持し、libStats は常に
  // 「表示曲数 / 全曲数 + ストレージ」の統一フォーマットにする。
  storageInfo = ` / ストレージ ${used} / ${quota}`;
  // トラックタブ表示中のみ renderList を実行（アーティスト/アルバムタブ表示中に
  // 非表示トラックリストを全件同期描画してページ遷移が重くなるのを防ぐ）
  if (activeTab === "tracks") {
    renderList(refs);
  } else {
    dirtyTabs.tracks = true;
  }
}

/* ============ メタデータ再スキャン ============ */

/**
 * 保存済み全曲の Blob を再パースしてメタデータを更新する
 *   - title/artist/album/albumArtist/year/genre/trackNo に加えて
 *     新メタ (composer/discNo/bpm) を保存
 *   - enabled / loved / playCount / lastPlayedAt / addedAt / order は維持
 *   - artworkBlob は新規取得分があれば更新
 */
async function rescanMeta(refs) {
  // bulkBusy は confirm より先に確認する(取込中に確認ダイアログだけ出て弾く無駄を防ぐ)。
  if (bulkBusy) { toast("他の処理が進行中です。完了をお待ちください", "info"); return; }
  const yes = await confirm(
    "全曲のメタデータを再スキャンします。\n所要時間は曲数に比例します。続けますか？",
    { okLabel: "実行", danger: false }
  );
  if (!yes) return;
  // confirm の待機中に別の bulk 操作が始まっていないか再確認する。
  if (bulkBusy) { toast("他の処理が進行中です。完了をお待ちください", "info"); return; }
  bulkBusy = true;
  setBulkButtonsDisabled(refs, true);
  const all = tracksCache.slice();
  const total = all.length;
  let done = 0, updated = 0, failed = 0;
  // 進捗は onFiles の「追加中 N/M」と揃え、共有要素でどちらの処理中か分かるようにする。
  if (refs.rescanProgress) refs.rescanProgress.textContent = `再スキャン中 0 / ${total}`;
  try {
    for (const t of all) {
      try {
        const blob = await getBlob(t.id);
        if (!blob) { failed++; continue; }
        const file = new File([blob], t.originalName || (t.title || "audio") + "." + (t.format || ""), { type: t.mime || blob.type || "" });
        const meta = await extractMetadata(file);
        // メタ項目を上書き (ユーザ編集済み項目・ユーザ管理項目は維持)
        const patch = {
          title: t.userEdited ? t.title : (meta.title || t.title),
          artist: t.userEdited ? t.artist : (meta.artist || t.artist),
          album: t.userEdited ? t.album : (meta.album || t.album),
          albumArtist: t.userEdited ? t.albumArtist : (meta.albumArtist || t.albumArtist),
          year: t.userEdited ? t.year : (meta.year || t.year),
          genre: t.userEdited ? t.genre : (meta.genre || t.genre),
          trackNo: t.userEdited ? t.trackNo : (meta.trackNo || t.trackNo),
          composer: t.userEdited ? t.composer : (meta.composer || t.composer),
          discNo: t.userEdited ? t.discNo : (meta.discNo || t.discNo),
          bpm: t.userEdited ? t.bpm : (meta.bpm || t.bpm),
          audioProps: meta.audioProps || t.audioProps || null,
          duration: meta.duration || t.duration,
          mime: meta.mime || t.mime,
          format: meta.format || t.format,
        };
        const hasUserArt = Boolean(t.artworkUpdatedAt || t._noEmbeddedArt || (t.userEdited && (t.artworkDataUrl || t.artworkBlob)));
        if (meta.artworkBlob && !hasUserArt) patch.artworkBlob = meta.artworkBlob;
        await updateTrack(t.id, patch);
        Object.assign(t, patch);
        // ★ アートワークが更新された場合、artwork-cache の古い URL を破棄する。
        //   getArtworkUrl は track.id をキーに旧 blob の URL をキャッシュしている
        //   ため、解放しないと再スキャン後も古いアートワークが表示され続ける
        //   (次の描画で新しい artworkBlob から URL が再生成される)。
        if (meta.artworkBlob) releaseArtwork(t.id);
        updated++;
      } catch (e) {
        console.warn("rescan 失敗", t.id, e);
        failed++;
      } finally {
        done++;
        if (refs.rescanProgress) refs.rescanProgress.textContent = `再スキャン中 ${done} / ${total}`;
        // UI が固まらないように譲る
        await new Promise((r) => setTimeout(r, 0));
      }
    }
    // 後追いの再読込は「いま表示中の画面(activeRefs)」へ反映する(取込/再スキャン中に別画面へ
    //   遷移してから戻った場合、捕捉した refs は旧マウントの detached DOM のため)。
    await reloadTracks(activeRefs || refs);
    await refreshStorage(activeRefs || refs); // 他経路(onFiles/delete/mount)と同様にストレージ表示も更新

    // ★ 再生中の曲が再スキャンで更新された場合、再生画面・ミニプレイヤーの
    //   表示 (タイトル・アーティスト・アートワーク) を新しいメタに更新する。
    //   appState.currentTrack を最新キャッシュの値で差し替えると、currentTrack
    //   購読側 (player/mini) が再描画し、新しい artwork URL を取り直す
    //   (releaseArtwork で旧 URL を revoke した影響もここで吸収される)。
    //   id は不変なので audio-engine の再生キューやデコードには影響しない。
    const curId = appState.get().currentTrack?.id;
    if (curId) {
      const fresh = tracksCache.find((x) => x.id === curId);
      if (fresh) {
        // ★ getArtworkUrl は id だけでキャッシュし blob 変更を検知しない。rescan 中の
        //   再描画で旧 blob から URL が再キャッシュされている可能性があるため、ここで
        //   明示的に解放してから currentTrack を差し替える。解放しないと appState.set
        //   しても画像が更新されない(キャッシュヒットで旧 URL が返り続ける)。
        releaseArtwork(curId);
        appState.set({ currentTrack: { ...fresh } });
      }
    }

    toast(`再スキャン完了: 成功 ${updated} / 失敗 ${failed}`, failed > 0 ? "info" : "ok");
  } catch (e) {
    // 主にループ後の reloadTracks/refreshStorage(getAllTracks 失敗等)を捕捉する。
    // 未処理例外にせず通知する(ループ本体は各曲の try/catch で個別に処理済み)。
    console.warn("再スキャン後処理に失敗", e);
    // ループ内で tracksCache のオブジェクトは Object.assign 済み(新メタを保持)。
    // reloadTracks が失敗して DOM 未更新でも、ここで再描画すれば新メタを反映できる。
    try { renderList(activeRefs || refs); } catch {}
    toast("一覧の再読込に失敗しました。画面を開き直してください", "err");
  } finally {
    // 例外/中断(reloadTracks の getAllTracks 失敗等)でもボタン・進捗表示・busy を
    // 必ず戻す。これをしないとボタンが disabled のまま固着し再実行できなくなる。
    setBulkButtonsDisabled(refs, false);
    if (refs.rescanProgress) refs.rescanProgress.textContent = "";
    bulkBusy = false;
  }
}

function formatBytes(n) {
  if (!n) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v < 10 && i > 0 ? 1 : 0)} ${units[i]}`;
}



/* ============ 端末間同期モーダル ============ */

async function openSyncModal(refs) {
  const driveOk = await isDriveConnected();

  const wrap = document.createElement("div");
  wrap.className = "sync-quick-modal";
  wrap.style.cssText = "display: flex; flex-direction: column; gap: 14px;";

  if (driveOk) {
    wrap.innerHTML = `
      <div style="font-size: 13px; line-height: 1.5; color: var(--fg);">
        iPad と iPhone の間で、曲名・メモ・お気に入り・プレイリスト・並び順などの<strong>変更差分を Google Drive を介して同期</strong>します。
      </div>
      <div id="quick-sync-status" style="font-size: 12px; color: var(--fg-muted); background: var(--bg-elev); padding: 8px 12px; border-radius: 6px; border: 1px solid var(--border);">
        クラウド同期データを確認中…
      </div>
      <div style="display: flex; flex-direction: column; gap: 10px;">
        <!-- メイン: ワンタップ自動同期 -->
        <button class="btn primary" id="btn-quick-sync-auto" style="padding: 12px; font-weight: bold; font-size: 14px; text-align: center; background: var(--accent); color: #fff; border-radius: 8px; box-shadow: 0 4px 12px rgba(var(--accent-rgb, 79, 140, 255), 0.35);">
          ⚡ ワンタップ自動同期 (iPad ↔ iPhone を完全一致)
        </button>
        <div style="font-size: 11px; color: var(--fg-muted); text-align: center; margin-top: -4px;">
          クラウドの最新変更を受信・マージし、この端末の変更も自動保存します
        </div>

        <details style="font-size: 12px; color: var(--fg-muted); margin-top: 4px; border: 1px solid var(--border); border-radius: 6px; padding: 6px 10px; background: var(--bg-elev);">
          <summary style="cursor: pointer; font-weight: 600; color: var(--fg);">詳細オプション（個別実行）</summary>
          <div style="display: flex; flex-direction: column; gap: 8px; margin-top: 8px;">
            <button class="btn" id="btn-quick-import" style="padding: 9px; font-size: 12px; text-align: center;">
              📥 Google Drive から受信 (ダウンロード＆マージ)
            </button>
            <button class="btn" id="btn-quick-export" style="padding: 9px; font-size: 12px; text-align: center;">
              📤 Google Drive へ送信 (この端末の状態を保存)
            </button>
          </div>
        </details>
      </div>
      <div style="font-size: 11px; color: var(--fg-muted); line-height: 1.5; border-top: 1px solid var(--border); padding-top: 10px;">
        💡 <strong>iPad ↔ iPhone 同期のポイント:</strong><br/>
        iPad で編集した後、iPhone で <strong>「⚡ ワンタップ自動同期」</strong> を押すだけで変更内容が瞬時に反映されます。<br/>
        ※ 端末内の音源ファイルやアートワーク画像は保護され、変更された曲名・メモ・お気に入り等のメタデータが確実に反映されます。<br/>
        ※ 削除履歴（Tombstone）は365日間保持されます。366日以上一度も同期していない端末を接続した場合は削除曲が復活する可能性があります。
      </div>
    `;

    const statusEl = wrap.querySelector("#quick-sync-status");
    getDriveSyncFileInfo().then((info) => {
      if (!statusEl) return;
      if (info.exists && info.modifiedTime) {
        const dt = new Date(info.modifiedTime).toLocaleString("ja-JP");
        statusEl.innerHTML = `☁️ クラウド上の同期データ: <strong>${escapeHtml(dt)}</strong> (${info.tracksCount || 0} 曲)`;
      } else {
        statusEl.textContent = "☁️ クラウド上に同期データがまだありません。「ワンタップ自動同期」を実行して初期保存してください。";
      }
    }).catch(() => {});

    const autoSyncBtn = wrap.querySelector("#btn-quick-sync-auto");
    const importBtn = wrap.querySelector("#btn-quick-import");
    const exportBtn = wrap.querySelector("#btn-quick-export");
    let isBusy = false;

    // ワンタップ自動同期
    autoSyncBtn.addEventListener("click", async () => {
      if (isBusy) return;
      isBusy = true;
      autoSyncBtn.disabled = true;
      autoSyncBtn.textContent = "同期中…";
      toast("Google Drive と端末間自動同期を実行中…", "info");
      try {
        const res = await syncLibraryWithDrive({ force: true });
        toast(res.message, "ok");
        await reloadTracks(activeRefs || refs);
        await refreshStorage(activeRefs || refs);
        const info = await getDriveSyncFileInfo().catch(() => ({}));
        if (statusEl && info.modifiedTime) {
          const dt = new Date(info.modifiedTime).toLocaleString("ja-JP");
          statusEl.innerHTML = `☁️ クラウド上の同期データ: <strong>${escapeHtml(dt)}</strong> (${info.tracksCount || 0} 曲)`;
        }
        setTimeout(() => {
          closeActiveModalSync();
        }, 1200);
      } catch (err) {
        toast(`同期エラー: ${err.message}`, "err");
        autoSyncBtn.disabled = false;
        autoSyncBtn.textContent = "⚡ ワンタップ自動同期 (iPad ↔ iPhone を完全一致)";
        isBusy = false;
      }
    });

    importBtn.addEventListener("click", async () => {
      if (isBusy) return;
      isBusy = true;
      importBtn.disabled = true;
      importBtn.textContent = "同期中…";
      toast("Google Drive から最新データを取得・反映中…", "info");
      try {
        const res = await importLibraryFromDrive();
        const diffMsg = `${res.updatedCount} 曲の変更（曲名・メモ等）を反映、${res.addedCount} 曲を追加、${res.playlistsCount} 件のプレイリストを同期しました`;
        toast(diffMsg, "ok");
        await reloadTracks(activeRefs || refs);
        await refreshStorage(activeRefs || refs);
        dismissActiveModal();
      } catch (err) {
        toast(`同期エラー: ${err.message}`, "err");
        importBtn.disabled = false;
        importBtn.textContent = "📥 Google Drive から受信 (ダウンロード＆マージ)";
        isBusy = false;
      }
    });

    exportBtn.addEventListener("click", async () => {
      if (isBusy) return;
      isBusy = true;
      exportBtn.disabled = true;
      exportBtn.textContent = "保存中…";
      toast("Google Drive にライブラリ情報を保存中…", "info");
      try {
        const res = await exportLibraryToDrive();
        recordLibraryModified();
        toast(`Google Drive に同期データを保存しました (${res.tracksCount} 曲)`, "ok");
        if (statusEl) {
          const dt = new Date(res.modifiedTime).toLocaleString("ja-JP");
          statusEl.innerHTML = `☁️ クラウド上の同期データ: <strong>${escapeHtml(dt)}</strong> (${res.tracksCount} 曲)`;
        }
      } catch (err) {
        toast(`保存エラー: ${err.message}`, "err");
      } finally {
        exportBtn.disabled = false;
        exportBtn.textContent = "📤 Google Drive へ送信 (この端末の状態を保存)";
        isBusy = false;
      }
    });
  } else {
    wrap.innerHTML = `
      <div style="font-size: 13px; line-height: 1.5; color: var(--fg);">
        Google Drive と連携すると、AirDrop やファイル保存の手間なく、iPad と iPhone の間でワンタップで変更内容（曲名・メモ・お気に入り等）を同期できます。
      </div>
      <div style="font-size: 12px; color: var(--fg-muted); background: var(--bg-elev); padding: 10px; border-radius: 6px; border: 1px solid var(--border); line-height: 1.5;">
        現在 Google Drive が未接続です。設定画面から Google Drive にログインするか、設定画面のファイル書き出し・読み込みをご利用ください。
      </div>
    `;
  }

  await openModal({
    title: "🔄 端末間ライブラリ同期",
    body: wrap,
    actions: [
      {
        label: "🧹 重複曲を整理",
        onClick: async () => {
          const tracks = await getAllTracks();
          const groups = findDuplicateGroups(tracks);
          if (groups.length === 0) {
            toast("重複楽曲は見つかりませんでした（ライブラリは整理されています）", "ok");
            return false;
          }
          const totalDups = groups.reduce((acc, g) => acc + g.duplicates.length, 0);
          const yes = await confirm(
            `${totalDups} 曲の重複楽曲が見つかりました。削除して統合しますか？\n（メモ・お気に入り・再生回数などは保護されます）`,
            { danger: true, okLabel: "重複を削除" }
          );
          if (!yes) return false;
          try {
            const res = await cleanDuplicateTracks();
            toast(`${res.removedCount} 曲の重複を削除・統合しました`, "ok");
            await reloadTracks(activeRefs || refs);
            await refreshStorage(activeRefs || refs);
          } catch (e) {
            toast(`重複削除エラー: ${e.message}`, "err");
          }
          return false;
        },
      },
      {
        label: "設定画面を開く",
        onClick: () => {
          go("settings");
          return true;
        },
      },
      {
        label: "閉じる",
        primary: !driveOk,
        onClick: () => true,
      },
    ],
  });
}

