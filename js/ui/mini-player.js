/**
 * ミニプレイヤー（再生画面以外でも常時表示）
 *
 * - 現在再生中の曲がある時のみ表示
 * - 再生/前後 操作を提供
 * - クリックで再生画面に遷移
 */

import { appState } from "../state.js";
import { togglePlay, playNext, playPrev, resolveTrackArtworkFromQueue, toAbsoluteUrl, getSleepTimerState } from "../player/audio-engine.js";
import { go } from "../router.js";
import { getArtworkUrl } from "./artwork-cache.js";
import { escapeHtml } from "./components.js";

const FALLBACK_ART_SRC = "icons/icon-192.png";
let initialized = false;

export function initMiniPlayer() {
  if (initialized) return;
  initialized = true;

  const root = document.getElementById("mini-player");
  if (!root) return;
  const playBtn = document.getElementById("mini-play");
  const prevBtn = document.getElementById("mini-prev");
  const nextBtn = document.getElementById("mini-next");
  const titleEl = document.getElementById("mini-title");
  const artistEl = document.getElementById("mini-artist");
  const artEl = document.getElementById("mini-art");
  const progressFill = document.getElementById("mini-progress-fill");

  if (artEl) {
    artEl.addEventListener("error", () => {
      const fallback = toAbsoluteUrl(FALLBACK_ART_SRC);
      if (artEl.src !== fallback) {
        artEl.src = fallback;
        artEl.style.visibility = "visible";
      } else {
        artEl.removeAttribute("src");
        artEl.style.visibility = "hidden";
      }
    });
    artEl.addEventListener("load", () => {
      artEl.style.visibility = "visible";
    });
  }

  // キーボード操作でも再生画面へ遷移可能にする
  root.tabIndex = 0;
  root.addEventListener("keydown", (e) => {
    if (e.target !== root) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      go("player");
    }
  });

  // スワイプジェスチャー（左右: 次曲/前曲、上: プレイヤー展開）
  let swipeStartX = 0;
  let swipeStartY = 0;
  let swipeActive = false;
  let swipePointerId = null;
  let suppressClickAfterSwipe = false;

  const endSwipe = () => {
    swipeActive = false;
    swipePointerId = null;
    window.removeEventListener("pointerup", onWindowPointerUp);
    window.removeEventListener("pointercancel", onWindowPointerCancel);
  };

  const onWindowPointerUp = (e) => {
    if (!swipeActive) return;
    if (swipePointerId !== null && e.pointerId !== swipePointerId) return;
    endSwipe();
    const dx = e.clientX - swipeStartX;
    const dy = e.clientY - swipeStartY;
    if (Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(dy) * 1.3) {
      suppressClickAfterSwipe = true;
      setTimeout(() => { suppressClickAfterSwipe = false; }, 350);
      if (dx < 0) playNext();
      else playPrev();
    } else if (dy <= -36 && Math.abs(dy) > Math.abs(dx) * 1.3) {
      suppressClickAfterSwipe = true;
      setTimeout(() => { suppressClickAfterSwipe = false; }, 350);
      go("player");
    }
  };

  const onWindowPointerCancel = (e) => {
    if (swipePointerId !== null && e.pointerId !== swipePointerId) return;
    endSwipe();
  };

  root.addEventListener("pointerdown", (e) => {
    if (e.target.closest && e.target.closest("button")) return;
    swipeActive = true;
    swipePointerId = e.pointerId ?? null;
    swipeStartX = e.clientX;
    swipeStartY = e.clientY;
    window.addEventListener("pointerup", onWindowPointerUp, { passive: true });
    window.addEventListener("pointercancel", onWindowPointerCancel, { passive: true });
  }, { passive: true });

  // クリックで再生画面へ（操作ボタン以外）
  root.addEventListener("click", (e) => {
    if (suppressClickAfterSwipe) {
      suppressClickAfterSwipe = false;
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    const t = e.target;
    if (t === playBtn || t === prevBtn || t === nextBtn) return;
    if (t.closest && t.closest("button")) return;
    go("player");
  });

  // スリープタイマー残り時間バッジ（動的生成・DOM負荷最小）
  let sleepBadge = document.getElementById("mini-sleep-badge");
  if (!sleepBadge && artistEl && artistEl.parentNode) {
    sleepBadge = document.createElement("span");
    sleepBadge.id = "mini-sleep-badge";
    sleepBadge.className = "mini-sleep-badge";
    sleepBadge.hidden = true;
    artistEl.parentNode.appendChild(sleepBadge);
  }

  playBtn.addEventListener("click", (e) => { e.stopPropagation(); togglePlay(); });
  prevBtn.addEventListener("click", (e) => { e.stopPropagation(); playPrev(); });
  nextBtn.addEventListener("click", (e) => { e.stopPropagation(); playNext(); });

  let lastTitleSig = "";
  let lastMetaSig = "";
  let lastSubText = "";
  let lastSubSig = "";
  let lastPlayStateSig = "";
  let lastProgressRatio = "";
  let lastArtSig = "";
  let lastSleepCheckAt = 0;
  let lastSleepRef = null;

  const invalidateArtCache = () => {
    lastArtSig = "";
  };

  // 現在のルートと再生状態を追跡 (再生画面では同じ情報が大きく見えるのでミニプレイヤー非表示にする)
  const updateVisibility = () => {
    const s = appState.get();
    const track = s.currentTrack;
    const isPlayerRoute = (location.hash || "").startsWith("#/player");
    // 曲なし → 隠す / 再生画面表示中 → 隠す
    if (!track || isPlayerRoute) {
      root.hidden = true;
      return;
    }
    root.hidden = false;

    const titleSig = `${track.id || ""}|${track.title || ""}|${track.memo || ""}`;
    if (titleSig !== lastTitleSig) {
      lastTitleSig = titleSig;
      if (track.memo) {
        titleEl.innerHTML = `<span class="track-title-text">${escapeHtml(track.title || "(無題)")}</span><span class="track-memo-badge" title="${escapeHtml(track.memo)}">${escapeHtml(track.memo)}</span>`;
      } else {
        titleEl.innerHTML = `<span class="track-title-text">${escapeHtml(track.title || "(無題)")}</span>`;
      }
    }

    const metaSig = `${track.id || ""}|${track.artist || ""}|${track.albumArtist || ""}|${track.album || ""}`;
    if (metaSig !== lastMetaSig) {
      lastMetaSig = metaSig;
      const isPlaceholderArtist = !track.artist
        || track.artist === "(不明)"
        || track.artist === "(不明アーティスト)"
        || track.artist === "(Google Drive)";
      const displayArtist = (!isPlaceholderArtist ? track.artist : (track.albumArtist || track.artist || "(不明)"));
      const isPlaceholderAlbum = !track.album
        || track.album === "(不明アルバム)"
        || track.album === "(不明)"
        || track.album === "Google Drive";
      const displayAlbum = !isPlaceholderAlbum ? track.album : "";
      lastSubText = [displayArtist, displayAlbum].filter(Boolean).join(" — ");
    }

    const isLoading = !!(s.loadingTrackId && (!track || s.loadingTrackId === track.id));
    const subSig = `${isLoading ? 1 : 0}|${lastSubText}`;
    if (subSig !== lastSubSig) {
      lastSubSig = subSig;
      if (isLoading) {
        artistEl.innerHTML = `<span class="track-spinner"></span> ${escapeHtml(lastSubText)}`;
      } else {
        artistEl.textContent = lastSubText;
      }
    }

    const playStateSig = `${isLoading ? 1 : 0}|${s.isPlaying ? 1 : 0}`;
    if (playStateSig !== lastPlayStateSig) {
      lastPlayStateSig = playStateSig;
      playBtn.classList.toggle("is-loading", isLoading);
      playBtn.classList.toggle("is-playing", !!s.isPlaying && !isLoading);
      playBtn.setAttribute("aria-label", isLoading ? "一時停止（読み込み中止）" : s.isPlaying ? "一時停止" : "再生");
    }

    const dur = s.duration || track.duration || 0;
    const cur = s.currentTime || 0;
    if (progressFill) {
      const ratio = dur > 0 ? Math.max(0, Math.min(1, cur / dur)) : 0;
      const ratioStr = ratio.toFixed(4);
      if (ratioStr !== lastProgressRatio) {
        lastProgressRatio = ratioStr;
        progressFill.style.transform = `scaleX(${ratioStr})`;
      }
    }

    // スリープタイマー残り時間バッジ更新（1秒スロットル＋状態変化時のみ）
    const now = Date.now();
    if (sleepBadge && typeof getSleepTimerState === "function" && (s.sleepTimer !== lastSleepRef || now - lastSleepCheckAt >= 1000)) {
      lastSleepRef = s.sleepTimer;
      lastSleepCheckAt = now;
      try {
        const st = getSleepTimerState();
        if (st && st.active) {
          const nextText = st.mode === "end-of-track"
            ? "🌙 曲終了時"
            : `🌙 ${Math.max(1, Math.ceil((st.remainingSec || 0) / 60))}分`;
          if (sleepBadge.textContent !== nextText) sleepBadge.textContent = nextText;
          sleepBadge.hidden = false;
        } else {
          sleepBadge.hidden = true;
        }
      } catch {
        sleepBadge.hidden = true;
      }
    }

    // アートワーク（曲自身 ➔ キュー内の同一アルバム曲 ➔ デフォルトアイコンの順で解決）
    const artMarker = track.artworkDataUrl
      ? `d:${track.artworkDataUrl.length}:${track.artworkDataUrl.slice(-16)}`
      : `u:${track.artworkUrl || ""}:b:${track.artworkBlob ? (track.artworkBlob.size || 1) : 0}`;
    const artSig = `${track.id || ""}|${artMarker}`;
    if (artEl && artSig !== lastArtSig) {
      lastArtSig = artSig;
      const rawArt = getArtworkUrl(track) || resolveTrackArtworkFromQueue(track);
      const artUrl = rawArt ? toAbsoluteUrl(rawArt) : toAbsoluteUrl(FALLBACK_ART_SRC);
      if (artEl.src !== artUrl) {
        artEl.style.visibility = "visible";
        artEl.src = artUrl;
      }
    }
  };

  appState.subscribe(["currentTrack", "isPlaying", "currentTime", "duration", "loadingTrackId", "sleepTimer"], updateVisibility);
  window.addEventListener("music-player:track-updated", () => { invalidateArtCache(); updateVisibility(); });
  window.addEventListener("music-player:library-synced", () => { invalidateArtCache(); updateVisibility(); });
  // ルート変更 (replaceState 含む) および画面復帰時にも追従
  window.addEventListener("music-player:route-changed", updateVisibility);
  window.addEventListener("hashchange", updateVisibility);
  window.addEventListener("pageshow", updateVisibility);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      updateVisibility();
    }
  });
  // 初回起動時 (currentTrack が未セットでも player ルート判定が必要)
  updateVisibility();
}
