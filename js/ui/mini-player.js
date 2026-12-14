/**
 * ミニプレイヤー（再生画面以外でも常時表示）
 *
 * - 現在再生中の曲がある時のみ表示
 * - 再生/前後 操作を提供
 * - クリックで再生画面に遷移
 */

import { appState } from "../state.js";
import { togglePlay, playNext, playPrev, resolveTrackArtworkFromQueue, toAbsoluteUrl } from "../player/audio-engine.js";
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

  // クリックで再生画面へ（操作ボタン以外）
  root.addEventListener("click", (e) => {
    const t = e.target;
    if (t === playBtn || t === prevBtn || t === nextBtn) return;
    if (t.closest && t.closest("button")) return;
    go("player");
  });

  playBtn.addEventListener("click", (e) => { e.stopPropagation(); togglePlay(); });
  prevBtn.addEventListener("click", (e) => { e.stopPropagation(); playPrev(); });
  nextBtn.addEventListener("click", (e) => { e.stopPropagation(); playNext(); });

  let lastTitleSig = "";
  let lastSubSig = "";
  let lastPlayStateSig = "";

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
    const subText = [displayArtist, displayAlbum].filter(Boolean).join(" — ");

    const isLoading = !!(s.loadingTrackId && (!track || s.loadingTrackId === track.id));
    const subSig = `${isLoading ? 1 : 0}|${subText}`;
    if (subSig !== lastSubSig) {
      lastSubSig = subSig;
      if (isLoading) {
        artistEl.innerHTML = `<span class="track-spinner"></span> ${escapeHtml(subText)}`;
      } else {
        artistEl.textContent = subText;
      }
    }

    const playStateSig = `${isLoading ? 1 : 0}|${s.isPlaying ? 1 : 0}`;
    if (playStateSig !== lastPlayStateSig) {
      lastPlayStateSig = playStateSig;
      playBtn.classList.toggle("is-loading", isLoading);
      playBtn.classList.toggle("is-playing", !!s.isPlaying && !isLoading);
      playBtn.setAttribute("aria-label", isLoading ? "読み込み中" : s.isPlaying ? "一時停止" : "再生");
    }

    const dur = s.duration || track.duration || 0;
    const cur = s.currentTime || 0;
    if (progressFill) {
      progressFill.style.width = dur > 0 ? `${Math.min(100, (cur / dur) * 100)}%` : "0%";
    }

    // アートワーク（曲自身 ➔ キュー内の同一アルバム曲 ➔ デフォルトアイコンの順で解決）
    const rawArt = getArtworkUrl(track) || resolveTrackArtworkFromQueue(track);
    const artUrl = rawArt ? toAbsoluteUrl(rawArt) : toAbsoluteUrl(FALLBACK_ART_SRC);
    if (artEl) {
      if (artEl.src !== artUrl) {
        artEl.style.visibility = "visible";
        artEl.src = artUrl;
      }
    }
  };

  appState.subscribe(["currentTrack", "isPlaying", "currentTime", "duration", "loadingTrackId"], updateVisibility);
  window.addEventListener("music-player:track-updated", updateVisibility);
  window.addEventListener("music-player:library-synced", updateVisibility);
  // ルート変更および画面復帰時にも追従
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
