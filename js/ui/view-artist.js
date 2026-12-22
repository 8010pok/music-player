/**
 * アーティスト詳細画面
 *
 * - ヘッダー: 戻るボタン、アーティスト名、丸型アバター、アルバム数・曲数
 * - アクション: 「すべて再生」「シャッフル再生」
 * - セクション1: 「アルバム」グリッド（タップで #/album?key=... へ遷移）
 * - セクション2: 「曲」一覧（タップでアーティスト内キューから再生）
 */

import { getAllTracksCached, getLibraryCacheVersion, updateTrack, getAllPlaylists, savePlaylist, addTracksToPlaylist } from "../store/library-db.js";
import { groupTracksIntoArtists, getCachedArtists, getArtistKey, normalizeArtistText } from "../metadata/artist-util.js";
import { sortAlbums, getAlbumKey } from "../metadata/album-util.js";
import { setQueueAndPlay, setShuffleMode, prewarmTrack, prewarmTracks, playNextTrack, addToQueueEnd } from "../player/audio-engine.js";
import { appState } from "../state.js";
import { getFastArtworkUrl as getArtworkUrl } from "./artwork-cache.js";
import { go, back, getBackLabel, updateCurrentState } from "../router.js";
import { toast, escapeHtml, escapeAttr, formatTime, openModal, closeActiveModalSync, promptForm } from "./components.js";
import { editTrackMetadata } from "./metadata-editor.js";
import { openArtworkFetcherModal } from "./artwork-fetcher-modal.js";

let artist = null;
let unsubState = null;
let trackFilterText = "";
let trackSortKey = "default";
let albumsCollapsed = false;

const RECENT_PL_KEY = "music_player_recent_playlists";
function getRecentPlaylistIds() {
  try {
    const arr = JSON.parse(localStorage.getItem(RECENT_PL_KEY) || "[]");
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}
function recordRecentPlaylistId(id) {
  if (!id) return;
  try {
    const next = [id, ...getRecentPlaylistIds().filter((x) => x !== id)].slice(0, 10);
    localStorage.setItem(RECENT_PL_KEY, JSON.stringify(next));
  } catch {}
}

function formatTotalDuration(tracks) {
  const totalSec = (tracks || []).reduce((acc, t) => acc + (Number(t.duration) || 0), 0);
  if (totalSec <= 0) return "";
  const s = Math.floor(totalSec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return h > 0 ? `${h}時間${m}分` : `${m}:${pad(r)}`;
}

function getFilteredSortedTracks() {
  if (!artist || !Array.isArray(artist.tracks)) return [];
  let list = artist.tracks.slice();
  if (trackFilterText) {
    const q = trackFilterText.toLowerCase();
    list = list.filter((t) =>
      (t.title || "").toLowerCase().includes(q) ||
      (t.album || "").toLowerCase().includes(q) ||
      (t.memo || "").toLowerCase().includes(q)
    );
  }
  if (trackSortKey === "title-asc") {
    list.sort((a, b) => (a.title || "").localeCompare(b.title || "", "ja"));
  } else if (trackSortKey === "playCount-desc") {
    list.sort((a, b) => (b.playCount || 0) - (a.playCount || 0));
  } else if (trackSortKey === "loved-desc") {
    list.sort((a, b) => (b.loved ? 1 : 0) - (a.loved ? 1 : 0));
  } else if (trackSortKey === "recent") {
    list.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
  }
  return list;
}

export async function mount(root) {
  if (unsubState) {
    unsubState();
    unsubState = null;
  }
  const params = parseQuery();
  const rawKey = params.key || "";
  const rawName = params.name || "";

  if (!rawKey && !rawName) {
    back("library", { tab: "artists" });
    return () => {};
  }

  const allTracks = await getAllTracksCached();
  const allArtists = getCachedArtists(allTracks, getLibraryCacheVersion());

  // 1. key のデコードと正規化（raw key・encoded key・art:接頭辞の有無を吸収）
  let decodedKeyCandidate = "";
  if (rawKey) {
    try {
      decodedKeyCandidate = decodeURIComponent(rawKey);
    } catch (_) {
      decodedKeyCandidate = rawKey;
    }
  }
  const normFromKey = decodedKeyCandidate ? normalizeArtistText(decodedKeyCandidate.replace(/^art:/i, "")) : "";
  const targetKeyFromKey = normFromKey ? getArtistKey(normFromKey) : "";

  // 2. name のデコードと正規化
  let decodedNameCandidate = "";
  if (rawName) {
    try {
      decodedNameCandidate = decodeURIComponent(rawName);
    } catch (_) {
      decodedNameCandidate = rawName;
    }
  }
  const normFromName = decodedNameCandidate ? normalizeArtistText(decodedNameCandidate) : "";
  const targetKeyFromName = normFromName ? getArtistKey(normFromName) : "";

  // 1. 完全キー一致 (rawKey, decodedKeyCandidate, targetKeyFromKey) - 最優先
  let matchedArtist = null;
  if (rawKey) {
    matchedArtist = allArtists.find(
      (a) => a.key === rawKey || a.key === decodedKeyCandidate || a.key === targetKeyFromKey
    );
  }

  // 2. name から導出された正規化キーでの一致 (旧URL / ブックマーク / アルバム詳細からの遷移)
  if (!matchedArtist && targetKeyFromName) {
    matchedArtist = allArtists.find((a) => a.key === targetKeyFromName);
  }

  // 3. 表示名の正規化一致 (a.name または各曲の track.artist / track.albumArtist)
  if (!matchedArtist && normFromName) {
    matchedArtist =
      allArtists.find((a) => normalizeArtistText(a.name) === normFromName) ||
      allArtists.find((a) =>
        a.tracks.some(
          (t) =>
            normalizeArtistText(t.artist) === normFromName ||
            normalizeArtistText(t.albumArtist) === normFromName
        )
      );
  }

  // 4. key から抽出したテキストでの名前一致 (万が一のキー形式差に対する安全なフォールバック)
  if (!matchedArtist && normFromKey) {
    matchedArtist =
      allArtists.find((a) => normalizeArtistText(a.name) === normFromKey) ||
      allArtists.find((a) =>
        a.tracks.some(
          (t) =>
            normalizeArtistText(t.artist) === normFromKey ||
            normalizeArtistText(t.albumArtist) === normFromKey
        )
      );
  }

  artist = matchedArtist;

  if (!artist) {
    try {
      console.warn("[Router] Artist route resolution failed:", {
        rawKey,
        normalizedKey: targetKeyFromKey || "",
        rawName,
        normalizedName: normFromName || "",
        artistCount: allArtists.length,
        routeSource: rawKey && rawName ? "both" : rawKey ? "key" : "name",
        keyMatchFound: false,
        nameMatchFound: false,
      });
    } catch (_) {}
    toast("アーティストが見つかりません", "err");
    back("library", { tab: "artists" });
    return () => {};
  }

  // 離脱ガード
  if (((location.hash.match(/^#\/([^?]+)/) || [])[1]) !== "artist") return;

  trackFilterText = "";
  trackSortKey = "default";
  albumsCollapsed = false;
  updateCurrentState({ artistName: artist.name }, { preserveScroll: true });

  root.innerHTML = render(artist);

  // ★ アーティスト画面表示時にキャッシュ済み楽曲を遅延プリウォーム（描画ブロック防止）
  if (artist && Array.isArray(artist.tracks)) {
    const ids = artist.tracks.map((t) => t.id);
    setTimeout(() => prewarmTracks(ids, 5), 140);
  }
  const refs = collectRefs(root);

  refs.backBtn.addEventListener("click", () => {
    back("library", { tab: "artists" });
  });

  refs.playAllBtn.addEventListener("click", () => playArtist(false));
  refs.playShuffleBtn.addEventListener("click", () => playArtist(true));
  if (refs.fetchArtBtn) {
    refs.fetchArtBtn.addEventListener("click", () => {
      openArtworkFetcherModal({
        tracks: artist.tracks,
        artistName: artist.name,
        albumTitle: "",
        targetType: "artist",
        onUpdated: async () => {
          await mount(root);
        },
      });
    });
  }

  // アルバムグリッド折りたたみトグル
  if (refs.albumToggleBtn && refs.albumGrid) {
    refs.albumToggleBtn.addEventListener("click", () => {
      albumsCollapsed = !albumsCollapsed;
      refs.albumGrid.hidden = albumsCollapsed;
      refs.albumToggleBtn.setAttribute("aria-expanded", String(!albumsCollapsed));
      refs.albumToggleBtn.textContent = albumsCollapsed ? "展開 ▾" : "畳む ▴";
    });
  }

  // ページ内曲検索・クリア・ソート
  const refreshTrackSection = () => {
    const filtered = getFilteredSortedTracks();
    refs.trackList.innerHTML = renderTrackRows(filtered);
    if (refs.trackCountLabel) {
      refs.trackCountLabel.textContent = trackFilterText
        ? `すべての曲 (${filtered.length} / ${artist.trackCount})`
        : `すべての曲 (${artist.trackCount})`;
    }
    updatePlayingHighlight(refs);
  };
  if (refs.trackSearch) {
    refs.trackSearch.addEventListener("input", () => {
      trackFilterText = refs.trackSearch.value.trim();
      if (refs.trackSearchClear) refs.trackSearchClear.hidden = !trackFilterText;
      refreshTrackSection();
    });
  }
  if (refs.trackSearchClear && refs.trackSearch) {
    refs.trackSearchClear.addEventListener("click", () => {
      refs.trackSearch.value = "";
      trackFilterText = "";
      refs.trackSearchClear.hidden = true;
      refreshTrackSection();
      refs.trackSearch.focus();
    });
  }
  if (refs.trackSort) {
    refs.trackSort.addEventListener("change", () => {
      trackSortKey = refs.trackSort.value || "default";
      refreshTrackSection();
    });
  }
  if (refs.jumpPlayingBtn) {
    refs.jumpPlayingBtn.addEventListener("click", () => {
      const curId = appState.get().currentTrack?.id;
      if (!curId) return;
      const row = refs.trackList?.querySelector(`.artist-track-item[data-id="${curId.replace(/"/g, '\\"')}"]`);
      if (row && typeof row.scrollIntoView === "function") {
        row.scrollIntoView({ behavior: "smooth", block: "center" });
        row.classList.add("is-jump-highlight");
        setTimeout(() => row.classList.remove("is-jump-highlight"), 1400);
      } else {
        toast("現在の表示に再生中の曲が含まれていません", "info");
      }
    });
  }

  // アルバムカードクリック & クイック再生 & キーボード操作委譲
  const openAlbumCard = (card) => {
    const key = card?.dataset?.key;
    if (key) go("album", { key });
  };
  refs.albumGrid.addEventListener("click", (e) => {
    const qp = e.target.closest(".album-quick-play-btn");
    if (qp) {
      e.stopPropagation();
      const key = qp.closest(".album-card")?.dataset?.key;
      const alb = (artist.albums || []).find((a) => a.key === key);
      const playable = (alb?.tracks || []).filter((t) => t.enabled !== false);
      if (playable.length) setQueueAndPlay(playable, 0);
      else toast("再生可能な曲がありません", "info");
      return;
    }
    openAlbumCard(e.target.closest(".album-card"));
  });
  refs.albumGrid.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      const card = e.target.closest(".album-card");
      if (card) {
        e.preventDefault();
        openAlbumCard(card);
      }
    }
  });

  // アルバム並び替え (リリース順・タイトル順)
  const albumSortSelect = root.querySelector("#artist-album-sort");
  if (albumSortSelect) {
    albumSortSelect.addEventListener("change", () => {
      const sorted = sortAlbums(artist.albums, albumSortSelect.value);
      refs.albumGrid.innerHTML = renderAlbumCards(sorted);
    });
  }

  // 曲一覧クリック委譲 & タップ直前プリウォーム
  refs.trackList.addEventListener("click", (e) => onTrackClick(e, root));
  refs.trackList.addEventListener("pointerdown", (e) => {
    const row = e.target.closest(".artist-track-item");
    if (row && row.dataset.id) {
      prewarmTrack(row.dataset.id, { onlyIfCached: true });
    }
  }, { passive: true });

  // 再生中ハイライト & ローディングスピナー追従
  unsubState = appState.subscribe(["currentTrack", "isPlaying", "loadingTrackId"], () => {
    updatePlayingHighlight(refs);
  });
  updatePlayingHighlight(refs);

  return () => {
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

function render(art) {
  const artUrl = art.artworkTrack ? getArtworkUrl(art.artworkTrack) : null;
  const avatarHtml = artUrl
    ? `<img class="artist-detail-avatar" src="${escapeAttr(artUrl)}" alt="${escapeAttr(art.name)}" />`
    : `<div class="artist-detail-avatar artist-avatar-placeholder">👤</div>`;

  const totalDur = formatTotalDuration(art.tracks);
  const metaStr = [
    `${art.albumCount} 枚のアルバム`,
    `${art.trackCount} 曲`,
    totalDur,
  ].filter(Boolean).join(" • ");
  const backLabel = getBackLabel("アーティスト一覧");

  return `
    <section class="artist-detail-view">
      <div class="artist-detail-nav">
        <button class="album-nav-back-btn" id="btn-artist-back" aria-label="${escapeAttr(backLabel)}へ戻る">← ${escapeHtml(backLabel)}</button>
      </div>

      <div class="artist-detail-header">
        <div class="artist-detail-avatar-wrap">
          ${avatarHtml}
        </div>
        <div class="artist-detail-info">
          <div class="artist-detail-type">アーティスト</div>
          <h2 class="artist-detail-title">${escapeHtml(art.name)}</h2>
          <div class="artist-detail-meta">${escapeHtml(metaStr)}</div>
        </div>
      </div>

      <div class="artist-detail-actions">
        <button class="btn primary" id="btn-artist-play-all">▶ すべて再生</button>
        <button class="btn" id="btn-artist-play-shuffle">🔀 シャッフル再生</button>
        <button class="btn" id="btn-artist-fetch-art" title="アーティスト画像・全曲のジャケット画像を変更">🖼 画像変更</button>
      </div>

      <!-- アルバム一覧セクション (リリース順 / タイトル順・折りたたみ対応) -->
      <div class="artist-section-header">
        <div class="artist-section-title" style="margin: 0;">アルバム (${art.albumCount})</div>
        <div class="artist-section-controls">
          <select id="artist-album-sort" aria-label="アルバムの並び順" class="compact-select">
            <option value="year-asc" selected>リリース順 (古い順)</option>
            <option value="year-desc">リリース順 (新しい順)</option>
            <option value="title-asc">アルバム名 (昇順)</option>
          </select>
          <button type="button" class="btn compact-btn" id="btn-artist-albums-toggle" aria-expanded="true" aria-controls="artist-album-grid">畳む ▴</button>
        </div>
      </div>
      <div class="album-grid" id="artist-album-grid" role="list">
        ${renderAlbumCards(sortAlbums(art.albums, "year-asc"))}
      </div>

      <!-- 全曲一覧セクション (検索・ソート・再生中へジャンプ対応) -->
      <div class="artist-section-header" style="margin-top: 24px;">
        <div class="artist-section-title" id="artist-track-count-label" style="margin: 0;">すべての曲 (${art.trackCount})</div>
        <button type="button" class="btn btn-jump-playing" id="btn-artist-jump-playing" hidden title="現在再生中の曲へスクロール">🎵 再生中の曲へ</button>
      </div>
      <div class="library-toolbar artist-track-toolbar">
        <div class="search-input-wrap">
          <input type="search" id="artist-track-search" aria-label="このアーティストの曲を検索" placeholder="曲名・アルバム名で絞り込み" autocomplete="off" />
          <button type="button" class="search-clear-btn" id="artist-track-search-clear" aria-label="検索をクリア" hidden>✕</button>
        </div>
        <select id="artist-track-sort" aria-label="曲の並び順" class="compact-select">
          <option value="default" selected>アルバム順</option>
          <option value="title-asc">タイトル (昇順)</option>
          <option value="playCount-desc">再生回数が多い順</option>
          <option value="loved-desc">♥ お気に入り優先</option>
          <option value="recent">最近追加した順</option>
        </select>
      </div>
      <ul class="artist-track-list" id="artist-track-list">
        ${renderTrackRows(art.tracks)}
      </ul>
    </section>
  `;
}

function renderAlbumCards(albums) {
  if (!albums || albums.length === 0) {
    return `<div class="empty-state">アルバムがありません</div>`;
  }
  return albums
    .map((alb) => {
      const artUrl = alb.artworkTrack ? getArtworkUrl(alb.artworkTrack) : null;
      const artImg = artUrl
        ? `<img class="album-card-art" src="${escapeAttr(artUrl)}" alt="${escapeAttr(alb.title)}" loading="lazy" decoding="async" />`
        : `<div class="album-card-art album-card-placeholder">💿</div>`;

      return `
        <article class="album-card" data-key="${escapeAttr(alb.key)}" role="listitem" tabindex="0">
          <div class="album-card-art-wrap">
            ${artImg}
            <button type="button" class="album-quick-play-btn" aria-label="「${escapeAttr(alb.title)}」を再生" title="このアルバムを再生">▶</button>
          </div>
          <div class="album-card-body">
            <h3 class="album-card-title">${escapeHtml(alb.title)}</h3>
            <div class="album-card-meta">${escapeHtml(alb.year ? alb.year + " • " : "")}${alb.trackCount} 曲</div>
          </div>
        </article>
      `;
    })
    .join("");
}

function renderTrackRows(tracks) {
  if (!tracks || tracks.length === 0) {
    return `<li class="empty-state">曲がありません</li>`;
  }
  return tracks
    .map((t, index) => {
      const dur = t.duration ? formatTime(t.duration) : "—";
      const lovedIcon = t.loved ? `<span class="track-loved-indicator" title="お気に入り">♥</span>` : "";
      const albTitle = t.album || "";
      const isGdrive = t.source === "gdrive" || (t.id && t.id.startsWith("gd-"));
      const gdriveMark = isGdrive
        ? `<span class="source-badge gdrive-badge" title="Google Drive 音源">☁</span>`
        : "";
      const numStr = String(index + 1);

      return `
        <li class="artist-track-item ${t.enabled === false ? "is-disabled" : ""}" data-id="${escapeAttr(t.id)}" data-track-num="${escapeAttr(numStr)}">
          <span class="artist-track-num-slot"><span class="track-index">${escapeHtml(numStr)}</span></span>
          <div class="track-main">
            <div class="track-title">${gdriveMark}<span class="track-title-text">${escapeHtml(t.title || "(無題)")}</span>${t.memo ? `<span class="track-memo-badge" title="${escapeAttr(t.memo)}">${escapeHtml(t.memo)}</span>` : ""}</div>
            <div class="track-meta">${escapeHtml(albTitle)}</div>
          </div>
          <div class="artist-track-actions">
            ${lovedIcon}
            <button class="icon-btn track-action-btn" data-action="play-next" title="次に再生" aria-label="次に再生">⏭</button>
            <button class="icon-btn track-action-btn" data-action="add-queue" title="キューの末尾に追加" aria-label="キューの末尾に追加">＋</button>
            <button class="track-btn-edit" data-action="edit" title="曲の情報を編集" aria-label="曲の情報を編集">✏</button>
            <button class="icon-btn track-more-btn" data-action="more" title="曲メニュー" aria-label="曲メニュー">
              <svg class="ic" viewBox="0 0 24 24"><circle cx="12" cy="5" r="1.75"/><circle cx="12" cy="12" r="1.75"/><circle cx="12" cy="19" r="1.75"/></svg>
            </button>
            <span class="track-duration">${dur}</span>
          </div>
        </li>
      `;
    })
    .join("");
}

function collectRefs(root) {
  return {
    backBtn: root.querySelector("#btn-artist-back"),
    playAllBtn: root.querySelector("#btn-artist-play-all"),
    playShuffleBtn: root.querySelector("#btn-artist-play-shuffle"),
    fetchArtBtn: root.querySelector("#btn-artist-fetch-art"),
    albumToggleBtn: root.querySelector("#btn-artist-albums-toggle"),
    albumGrid: root.querySelector("#artist-album-grid"),
    trackCountLabel: root.querySelector("#artist-track-count-label"),
    jumpPlayingBtn: root.querySelector("#btn-artist-jump-playing"),
    trackSearch: root.querySelector("#artist-track-search"),
    trackSearchClear: root.querySelector("#artist-track-search-clear"),
    trackSort: root.querySelector("#artist-track-sort"),
    trackList: root.querySelector("#artist-track-list"),
  };
}

async function playArtist(shuffle = false) {
  if (!artist || !artist.tracks.length) return;
  const playable = artist.tracks.filter((t) => t.enabled !== false);
  if (!playable.length) {
    toast("再生可能な曲がありません", "info");
    return;
  }
  if (shuffle) {
    setShuffleMode(true);
    const startIdx = Math.floor(Math.random() * playable.length);
    await setQueueAndPlay(playable, startIdx);
  } else {
    setShuffleMode(false);
    await setQueueAndPlay(playable, 0);
  }
}

async function onTrackClick(e, root) {
  const actBtn = e.target.closest("[data-action]");
  const row = e.target.closest(".artist-track-item");
  if (!row) return;
  const trackId = row.dataset.id;
  const track = artist.tracks.find((t) => t.id === trackId);
  if (!track) return;

  if (actBtn) {
    e.stopPropagation();
    const act = actBtn.dataset.action;
    if (act === "play-next") {
      playNextTrack(track);
      return;
    }
    if (act === "add-queue") {
      addToQueueEnd(track);
      return;
    }
    if (act === "more") {
      openArtistTrackMenu(track, root);
      return;
    }
    if (act === "edit") {
      editTrackMetadata(track, async (updatedTrack) => {
        if (updatedTrack && updatedTrack.artist && updatedTrack.artist.trim().toLowerCase() !== (artist?.name || "").trim().toLowerCase()) {
          const allTracks = await getAllTracksCached();
          const allArtists = getCachedArtists(allTracks, getLibraryCacheVersion());
          const oldStillExists = allArtists.some((a) => a.key === (artist?.key || ""));
          if (!oldStillExists) {
            const nextKey = getArtistKey(updatedTrack.artist.trim());
            const nextQs = new URLSearchParams({ key: nextKey, name: updatedTrack.artist.trim() }).toString();
            history.replaceState(null, "", `#/artist?${nextQs}`);
          }
        }
        await mount(root);
      }, { trackList: getFilteredSortedTracks() });
      return;
    }
  }

  if (track.enabled === false) {
    toast("この曲は再生無効に設定されています", "info");
    return;
  }

  const visibleList = getFilteredSortedTracks();
  const playable = visibleList.filter((t) => t.enabled !== false);
  const targetIdx = playable.findIndex((t) => t.id === track.id);
  if (targetIdx >= 0) {
    await setQueueAndPlay(playable, targetIdx);
  }
}

async function openArtistTrackMenu(track, root) {
  const albumKey = getAlbumKey(track);
  const actions = [
    {
      label: "⏭ 次に再生",
      onClick: () => playNextTrack(track),
    },
    {
      label: "＋ キューの末尾に追加",
      onClick: () => addToQueueEnd(track),
    },
    {
      label: "📑 プレイリストに追加",
      onClick: () => openArtistAddToPlaylistModal(track),
    },
    {
      label: track.loved ? "💔 お気に入りを解除" : "♥ お気に入りに追加",
      onClick: async () => {
        track.loved = !track.loved;
        await updateTrack(track.id, { loved: track.loved }).catch(() => {});
        toast(track.loved ? "お気に入りに追加しました" : "お気に入りを解除しました", "ok");
        const refs = collectRefs(root);
        refs.trackList.innerHTML = renderTrackRows(getFilteredSortedTracks());
        updatePlayingHighlight(refs);
      },
    },
  ];
  if (albumKey) {
    actions.push({
      label: `💿 アルバム「${track.album || "(不明)"}」を開く`,
      onClick: () => go("album", { key: albumKey }),
    });
  }
  actions.push({
    label: "✏ 曲の情報を編集",
    onClick: () => {
      editTrackMetadata(track, async () => { await mount(root); }, { trackList: getFilteredSortedTracks() });
    },
  });

  openModal({
    title: track.title || "(無題)",
    bodyHtml: `<div class="modal-sub" style="font-size:12px;color:var(--fg-muted);margin-bottom:8px;">${escapeHtml(track.album || artist?.name || "")}</div>`,
    actions,
  });
}

async function openArtistAddToPlaylistModal(track) {
  const playlists = await getAllPlaylists();
  const recentIds = getRecentPlaylistIds();
  playlists.sort((a, b) => {
    const ia = recentIds.indexOf(a.id);
    const ib = recentIds.indexOf(b.id);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return (a.order ?? a.createdAt ?? 0) - (b.order ?? b.createdAt ?? 0);
  });

  const actions = playlists.map((pl) => ({
    label: `${recentIds.includes(pl.id) ? "★ " : ""}${pl.name} (${(pl.trackIds || []).length}曲)`,
    onClick: async () => {
      await addTracksToPlaylist(pl.id, [track.id]);
      recordRecentPlaylistId(pl.id);
      toast(`「${pl.name}」に追加しました`, "ok");
    },
  }));
  actions.unshift({
    label: "＋ 新規プレイリストを作成して追加",
    primary: true,
    onClick: async () => {
      closeActiveModalSync();
      const res = await promptForm({
        title: "新規プレイリスト",
        fields: [{ name: "name", label: "プレイリスト名", placeholder: "例: お気に入り", required: true }],
        okLabel: "作成して追加",
      });
      const name = res?.name?.trim();
      if (!name) return;
      const pl = await savePlaylist({ name, trackIds: [track.id] });
      if (pl?.id) recordRecentPlaylistId(pl.id);
      toast(`「${name}」を作成し追加しました`, "ok");
    },
  });

  openModal({
    title: "プレイリストに追加",
    bodyHtml: `<div style="font-size:12px;color:var(--fg-muted);margin-bottom:8px;">${escapeHtml(track.title || "(無題)")}</div>`,
    actions,
  });
}

function updatePlayingHighlight(refs) {
  if (!refs || !refs.trackList) return;
  const s = appState.get();
  const curId = s.currentTrack?.id || null;
  const loadingId = s.loadingTrackId || null;
  const isPlaying = !!s.isPlaying;

  refs.trackList.querySelectorAll(".artist-track-item").forEach((el) => {
    const isCur = !!curId && el.dataset.id === curId;
    const isLoading = !!loadingId && el.dataset.id === loadingId;
    el.classList.toggle("is-playing", isCur);
    el.classList.toggle("is-loading", isLoading);
    const slot = el.querySelector(".artist-track-num-slot");
    if (slot) {
      if (isLoading) {
        slot.innerHTML = `<span class="track-spinner" aria-label="読み込み中"></span>`;
      } else if (isCur) {
        slot.innerHTML = `<div class="eq-anim ${isPlaying ? "" : "is-paused"}" aria-label="再生中"><span class="eq-bar b1"></span><span class="eq-bar b2"></span><span class="eq-bar b3"></span></div>`;
      } else {
        const origNum = el.dataset.trackNum || "";
        slot.innerHTML = `<span class="track-index">${escapeHtml(origNum)}</span>`;
      }
    }
  });
  if (refs.jumpPlayingBtn) {
    const hasPlaying = !!(curId && refs.trackList.querySelector(`.artist-track-item[data-id="${curId.replace(/"/g, '\\"')}"]`));
    refs.jumpPlayingBtn.hidden = !hasPlaying;
  }
}
