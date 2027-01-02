/**
 * 再生ビュー（Now Playing）
 *
 * 表示:
 *   - アートワーク / 曲情報
 *   - シークバー + 経過/残り
 *   - 再生・前後・シャッフル・リピート・Love
 *   - スクロブル進捗バー
 *   - スペクトラム + RMS/Peak メーター
 */

import { appState } from "../state.js";
import { getAudioElement, togglePlay, playNext, playPrev, seekTo, setShuffleMode, setRepeatMode, setPlaybackRate, setKeyShift, getKeyShift, getQueue, jumpToQueueIndex, removeFromQueue, setSleepTimer, getSleepTimerState, resolveTrackArtworkFromQueue, toAbsoluteUrl, prewarmTrack } from "../player/audio-engine.js";
import { getPublic, setPublic } from "../store/settings.js";
import { extractMetadata } from "../metadata/index.js";
import { initVisualizer, startVisualizer, stopVisualizer, decodePcmForVisualization } from "../player/visualizer.js";
import { setLoved, retryScrobbleForTrack } from "../lastfm/scrobble.js";
import { formatTime, toast, escapeHtml, escapeAttr, openModal, dismissActiveModal, closeActiveModalSync } from "./components.js";
import { getBlob, updateTrack, hasCachedBlob } from "../store/library-db.js";
import { getArtworkUrl, markArtworkBroken } from "./artwork-cache.js";
import { editTrackMetadata } from "./metadata-editor.js";
import { openNormalizeModal } from "./normalize-modal.js";
import { fetchOnlineLyrics, fetchLyricsCandidates, getExternalLyricsUrls, setLyricsCache } from "../metadata/lrclib.js";
import { parseLrc } from "../metadata/lyrics.js";
import { go, back } from "../router.js";
import { getAlbumKey, getAlbumArtist } from "../metadata/album-util.js";

/**
 * 独自コントロール用の inline SVG アイコン群。
 * - すべて fill:currentColor で描画し、is-active 等の状態色(アクセント)を継承する。
 * - 絵文字依存をやめることで色変化(ON/OFF)が確実に視認でき、サイズも CSS で統一できる。
 * - play/pause と repeat/repeat-one は両方を内包し、CSS クラス(is-playing / is-one)で出し分ける。
 */
const ICONS = {
  shuffle: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M10.59 9.17 5.41 4 4 5.41l5.17 5.17 1.42-1.41zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.46 20 9.5V4h-5.5zm.33 9.41-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04-3.13-3.13z"/></svg>',
  prev: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6h2v12H6zm3.5 6 8.5 6V6z"/></svg>',
  next: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 18l8.5-6L6 6v12zM16 6h2v12h-2z"/></svg>',
  play: '<svg class="ic ic-play" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>',
  pause: '<svg class="ic ic-pause" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg>',
  repeat: '<svg class="ic ic-repeat" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7h10v3l4-4-4-4v3H5v6h2zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2z"/></svg>',
  repeatOne: '<svg class="ic ic-repeat-one" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7h10v3l4-4-4-4v3H5v6h2zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2zm-3-2v-6h-1l-2 1v1h1.5v4z"/></svg>',
  heart: '<svg class="ic ic-heart" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54z"/></svg>',
  back15: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5V1L7 6l5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6H4c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8z"/><text x="12" y="15.6" font-size="7.5" font-weight="700" text-anchor="middle">15</text></svg>',
  fwd15: '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5V1l5 5-5 5V7c-3.31 0-6 2.69-6 6s2.69 6 6 6 6-2.69 6-6h2c0 4.42-3.58 8-8 8s-8-3.58-8-8 3.58-8 8-8z"/><text x="12" y="15.6" font-size="7.5" font-weight="700" text-anchor="middle">15</text></svg>',
  lyrics: '<svg class="ic ic-lyrics" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3c-4.97 0-9 3.58-9 8 0 1.84.72 3.53 1.95 4.86L4 20l4.47-1.12C9.57 19.14 10.76 19.3 12 19.3c4.97 0 9-3.58 9-8s-4.03-8.3-9-8.3zm0 14.3c-1.04 0-2.03-.23-2.92-.64l-.21-.1-2.22.55.57-2.12-.14-.2C6.31 13.73 5.7 12.44 5.7 11c0-3.31 3.14-6 7.3-6s7.3 2.69 7.3 6-3.14 6.3-7.3 6.3z"/></svg>',
  timer: '<svg class="ic ic-timer" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3a9 9 0 1 0 9 9c0-.46-.04-.92-.1-1.36a5.389 5.389 0 0 1-4.4 2.26 5.403 5.403 0 0 1-3.14-9.8c-.44-.06-.9-.1-1.36-.1z"/></svg>',
  queue: '<svg class="ic ic-queue" viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6H3v2h12V6zm0 4H3v2h12v-2zM3 16h8v-2H3v2zM17 6v8.18c-.31-.11-.65-.18-1-.18-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3V8h3V6h-5z"/></svg>',
  dismiss: '<svg class="ic ic-dismiss" viewBox="0 0 24 24" aria-hidden="true"><path d="M7.41 8.59 12 13.17l4.59-4.58L18 10l-6 6-6-6 1.41-1.41z"/></svg>',
};

// シークバーのドラッグ中フラグ。range はタッチ操作中に activeElement にならない
// ことがあり、その間 onTimeUpdate 由来の値更新で seekBar 値が巻き戻る(UI ちらつき)。
// updateUI は mount 外の関数のため module スコープに置く。pointerdown〜pointerup/change で制御。
let isSeeking = false;
const TIME_DISPLAY_MODE_KEY = "music_player_time_display_mode";
function isTotalDurationMode() {
  try { return localStorage.getItem(TIME_DISPLAY_MODE_KEY) === "total"; } catch { return false; }
}
function toggleDurationDisplayMode() {
  const next = isTotalDurationMode() ? "remaining" : "total";
  try { localStorage.setItem(TIME_DISPLAY_MODE_KEY, next); } catch {}
  return next === "total";
}

/**
 * 下スワイプによるシート閉じる操作の設定定数
 */
export const SWIPE_DISMISS_CONFIG = {
  MIN_DRAG_DISTANCE: 8,         // 方向判定の最小移動距離 (px)
  DIRECTION_RATIO: 1.5,          // 縦横比 (|dy| >= |dx| * 1.5)
  DISMISS_DISTANCE: 100,         // 距離閾値 (px)
  DISMISS_HEIGHT_RATIO: 0.20,    // 画面高さ閾値 (20%)
  FLICK_DISTANCE: 40,            // フリックに必要な最小移動距離 (px)
  FLICK_VELOCITY: 0.7,           // フリック速度閾値 (px/ms)
  RESISTANCE_HEIGHT_RATIO: 0.70, // 抵抗感をかけ始める画面高さ割合 (70%)
  RESISTANCE_FACTOR: 0.35,       // 抵抗区間の移動倍率
  TRANSITION_MS_DISMISS: 240,    // 閉じるアニメーション時間 (ms)
  TRANSITION_MS_CANCEL: 220,     // キャンセルアニメーション時間 (ms)
  FALLBACK_BUFFER_MS: 60,        // transitionend未発火時の安全フォールバックバッファ (ms)
};

/**
 * 下スワイプによるシート閉じるジェスチャーの初期化
 * @param {HTMLElement} playerView
 * @param {HTMLElement} dragHandleWrap
 * @param {{ artWrap?: HTMLElement, artEl?: HTMLElement, lyricsOverlay?: HTMLElement, isLyricsVisible?: () => boolean }} [options]
 * @returns {() => void} cleanup
 */
export function setupSwipeDismiss(playerView, dragHandleWrap, options = {}) {
  if (!playerView || !dragHandleWrap) return () => {};

  let activePointerId = null;
  let startX = 0;
  let startY = 0;
  let startTime = 0;
  let currentDy = 0;
  let isVerticalDrag = false;
  let isDragging = false;
  let isClosing = false;
  let isCleanedUp = false;
  let dismissed = false;
  let suppressNextClick = false;
  let suppressClickTimer = null;
  let rafId = 0;
  let dismissFallbackTimer = null;
  let cancelCleanupTimer = null;

  const releaseCapture = (id) => {
    if (typeof id === "number" && typeof dragHandleWrap.releasePointerCapture === "function") {
      try {
        if (typeof dragHandleWrap.hasPointerCapture === "function") {
          if (dragHandleWrap.hasPointerCapture(id)) {
            dragHandleWrap.releasePointerCapture(id);
          }
        } else {
          dragHandleWrap.releasePointerCapture(id);
        }
      } catch {}
    }
  };

  const removeWindowListeners = () => {
    if (typeof window !== "undefined") {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerCancel);
    }
  };

  const cancelDrag = (animate = true) => {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    const pid = activePointerId;
    activePointerId = null;
    removeWindowListeners();
    if (pid !== null) {
      releaseCapture(pid);
    }
    // 明確なドラッグ操作確定後のキャンセルなら後続の誤click(歌詞表示)を1回抑制
    if (isVerticalDrag) {
      suppressNextClick = true;
      if (suppressClickTimer) clearTimeout(suppressClickTimer);
      suppressClickTimer = setTimeout(() => { suppressNextClick = false; }, 400);
    }
    isDragging = false;
    isVerticalDrag = false;
    playerView.classList.remove("is-dragging");

    if (!animate) {
      playerView.classList.remove("is-cancelling");
      playerView.style.transform = "";
      return;
    }

    const reduceMotion = typeof window !== "undefined" && window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduceMotion) {
      playerView.classList.remove("is-cancelling");
      playerView.style.transform = "";
      return;
    }

    playerView.classList.add("is-cancelling");
    playerView.style.transform = "translate3d(0, 0, 0)";

    const finishCancel = () => {
      if (cancelCleanupTimer) {
        clearTimeout(cancelCleanupTimer);
        cancelCleanupTimer = null;
      }
      playerView.removeEventListener("transitionend", onCancelEnd);
      playerView.classList.remove("is-cancelling");
      playerView.style.transform = "";
    };

    const onCancelEnd = (ev) => {
      if (ev && ev.target !== playerView) return;
      if (ev && ev.propertyName && ev.propertyName !== "transform") return;
      finishCancel();
    };

    playerView.addEventListener("transitionend", onCancelEnd);
    cancelCleanupTimer = setTimeout(finishCancel, SWIPE_DISMISS_CONFIG.TRANSITION_MS_CANCEL + SWIPE_DISMISS_CONFIG.FALLBACK_BUFFER_MS);
  };

  const dismissSheet = () => {
    isClosing = true;
    isDragging = false;
    isVerticalDrag = false;
    suppressNextClick = true;
    if (suppressClickTimer) clearTimeout(suppressClickTimer);
    suppressClickTimer = setTimeout(() => { suppressNextClick = false; }, 400);

    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    const pid = activePointerId;
    activePointerId = null;
    removeWindowListeners();
    if (pid !== null) {
      releaseCapture(pid);
    }

    playerView.classList.remove("is-dragging");
    playerView.classList.remove("is-cancelling");
    playerView.classList.add("is-dismissing");
    playerView.style.transform = "translate3d(0, 100%, 0)";

    const executeDismiss = () => {
      if (dismissed || isCleanedUp) return;
      dismissed = true;
      if (dismissFallbackTimer) {
        clearTimeout(dismissFallbackTimer);
        dismissFallbackTimer = null;
      }
      playerView.removeEventListener("transitionend", onDismissEnd);
      back("library");
    };

    const onDismissEnd = (ev) => {
      if (ev && ev.target !== playerView) return;
      if (ev && ev.propertyName && ev.propertyName !== "transform") return;
      executeDismiss();
    };

    const reduceMotion = typeof window !== "undefined" && window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduceMotion) {
      executeDismiss();
    } else {
      playerView.addEventListener("transitionend", onDismissEnd);
      dismissFallbackTimer = setTimeout(executeDismiss, SWIPE_DISMISS_CONFIG.TRANSITION_MS_DISMISS + SWIPE_DISMISS_CONFIG.FALLBACK_BUFFER_MS);
    }
  };

  const onPointerDown = (e) => {
    if (isClosing || isCleanedUp) return;
    if (activePointerId !== null) {
      // iOS コントロールセンター/通知センター等で pointerup/pointercancel が取りこぼされた場合の固着防止
      const now = (typeof performance !== "undefined" && typeof performance.now === "function") ? performance.now() : Date.now();
      if (!isDragging && now - startTime > 1500) {
        cancelDrag(false);
      } else {
        return;
      }
    }

    // ボタン・入力・インタラクティブ要素からの開始を絶対防止
    if (e.target && typeof e.target.closest === "function") {
      const interactive = e.target.closest("button, input, select, textarea, a, #seek-bar, .player-lyrics-overlay, .queue-list, [role='dialog']");
      if (interactive && interactive !== dragHandleWrap) return;
    }

    // 主ボタンまたはタッチ/ペン入力か確認
    const isTouchOrPen = e.pointerType === "touch" || e.pointerType === "pen";
    const isPrimaryButton = e.button === 0;
    if (!isTouchOrPen && !isPrimaryButton) return;

    // 1. ドラッグハンドルからの開始か判定
    const isFromHandle = dragHandleWrap && dragHandleWrap.contains(e.target);

    // 2. ジャケット画像上半分からの開始か判定
    let isFromArtTopHalf = false;
    const artTarget = options.artEl || (options.artWrap ? options.artWrap.querySelector(".player-art") : null);
    const artWrapTarget = options.artWrap;
    const isLyricsOpen = typeof options.isLyricsVisible === "function" ? options.isLyricsVisible() : false;
    const isLyricsShowing = isLyricsOpen || (options.lyricsOverlay && !options.lyricsOverlay.hidden);
    const isModalOpen = typeof document !== "undefined" && !!document.querySelector("#modal-root:not([hidden])");

    if (!isFromHandle && artTarget && !isLyricsShowing && !isModalOpen && !isSeeking) {
      const isInsideArt = (artWrapTarget && artWrapTarget.contains(e.target)) || (artTarget && artTarget.contains(e.target)) || (e.target === artTarget);
      if (isInsideArt && typeof artTarget.getBoundingClientRect === "function") {
        const rect = artTarget.getBoundingClientRect();
        if (rect.height > 0 && e.clientY <= rect.top + rect.height * 0.5) {
          isFromArtTopHalf = true;
        }
      }
    }

    // ハンドルでもジャケット上半分でもない場合は無視
    if (!isFromHandle && !isFromArtTopHalf) return;

    activePointerId = e.pointerId;
    startX = e.clientX;
    startY = e.clientY;
    startTime = (typeof performance !== "undefined" && typeof performance.now === "function") ? performance.now() : Date.now();
    currentDy = 0;
    isVerticalDrag = false;
    isDragging = false;

    if (isFromHandle && typeof dragHandleWrap.setPointerCapture === "function") {
      try {
        dragHandleWrap.setPointerCapture(e.pointerId);
      } catch {}
    }

    if (typeof window !== "undefined") {
      window.addEventListener("pointermove", onPointerMove, { passive: false });
      window.addEventListener("pointerup", onPointerUp);
      window.addEventListener("pointercancel", onPointerCancel);
    }
  };

  const onPointerMove = (e) => {
    if (isClosing || isCleanedUp) return;
    if (e.pointerId !== activePointerId) return;

    const dx = e.clientX - startX;
    const dy = e.clientY - startY;

    if (!isVerticalDrag) {
      const absDist = Math.hypot(dx, dy);
      if (absDist < SWIPE_DISMISS_CONFIG.MIN_DRAG_DISTANCE) {
        return; // 8px 未満は方向未確定
      }

      // 上方向 (dy <= 0) または横優先 (|dy| < |dx| * 1.5) ならキャンセル
      if (dy <= 0 || Math.abs(dy) < Math.abs(dx) * SWIPE_DISMISS_CONFIG.DIRECTION_RATIO) {
        cancelDrag(false);
        return;
      }

      // 縦方向かつ下方向へロック
      isVerticalDrag = true;
      isDragging = true;
      suppressNextClick = true;
      if (suppressClickTimer) clearTimeout(suppressClickTimer);
      suppressClickTimer = setTimeout(() => { suppressNextClick = false; }, 400);
      playerView.classList.add("is-dragging");
    }

    // 縦ドラッグ確定後のみ preventDefault
    if (e.cancelable && typeof e.preventDefault === "function") {
      e.preventDefault();
    }

    // 抵抗感の計算
    const windowHeight = (typeof window !== "undefined" && window.innerHeight) ? window.innerHeight : 800;
    const resistanceStart = windowHeight * SWIPE_DISMISS_CONFIG.RESISTANCE_HEIGHT_RATIO;
    let targetDy = dy;
    if (dy > resistanceStart) {
      targetDy = resistanceStart + (dy - resistanceStart) * SWIPE_DISMISS_CONFIG.RESISTANCE_FACTOR;
    }
    currentDy = Math.max(0, targetDy);

    if (!rafId) {
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        if (isDragging && !isClosing && !isCleanedUp) {
          playerView.style.transform = `translate3d(0, ${currentDy}px, 0)`;
        }
      });
    }
  };

  const onPointerUp = (e) => {
    if (isClosing || isCleanedUp) return;
    if (e.pointerId !== activePointerId) return;

    if (!isDragging || !isVerticalDrag) {
      cancelDrag(false);
      return;
    }

    const now = (typeof performance !== "undefined" && typeof performance.now === "function") ? performance.now() : Date.now();
    const dt = Math.max(1, now - startTime);
    const velocity = currentDy / dt; // px/ms
    const windowHeight = (typeof window !== "undefined" && window.innerHeight) ? window.innerHeight : 800;
    const heightThreshold = Math.max(
      SWIPE_DISMISS_CONFIG.DISMISS_DISTANCE,
      windowHeight * SWIPE_DISMISS_CONFIG.DISMISS_HEIGHT_RATIO
    );

    const shouldDismiss =
      (currentDy >= SWIPE_DISMISS_CONFIG.FLICK_DISTANCE && velocity >= SWIPE_DISMISS_CONFIG.FLICK_VELOCITY) ||
      (currentDy >= heightThreshold);

    if (shouldDismiss) {
      dismissSheet();
    } else {
      cancelDrag(true);
    }
  };

  const onPointerCancel = (e) => {
    if (isClosing || isCleanedUp) return;
    if (e.pointerId === activePointerId) {
      cancelDrag(true);
    }
  };

  const onLostPointerCapture = (e) => {
    if (isClosing || isCleanedUp) return;
    if (e.pointerId === activePointerId && isDragging) {
      cancelDrag(true);
    }
  };

  const onWindowResizeOrOrientation = () => {
    if (isClosing || isCleanedUp) return;
    if (isDragging) {
      cancelDrag(true);
    }
  };

  const onKeyDown = (e) => {
    if (isClosing || isCleanedUp) return;
    if (e.repeat) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      dismissSheet();
    }
  };

  const onClickCapture = (e) => {
    if (suppressNextClick) {
      suppressNextClick = false;
      if (suppressClickTimer) {
        clearTimeout(suppressClickTimer);
        suppressClickTimer = null;
      }
      if (typeof e.stopPropagation === "function") e.stopPropagation();
      if (typeof e.preventDefault === "function") e.preventDefault();
    }
  };

  dragHandleWrap.addEventListener("pointerdown", onPointerDown);
  dragHandleWrap.addEventListener("pointercancel", onPointerCancel);
  dragHandleWrap.addEventListener("lostpointercapture", onLostPointerCapture);
  dragHandleWrap.addEventListener("keydown", onKeyDown);

  const artWrapTarget = options.artWrap;
  if (artWrapTarget) {
    artWrapTarget.addEventListener("pointerdown", onPointerDown);
    artWrapTarget.addEventListener("click", onClickCapture, true);
  }

  if (typeof window !== "undefined") {
    window.addEventListener("resize", onWindowResizeOrOrientation, { passive: true });
    window.addEventListener("orientationchange", onWindowResizeOrOrientation, { passive: true });
  }

  return () => {
    isCleanedUp = true;
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (dismissFallbackTimer) {
      clearTimeout(dismissFallbackTimer);
      dismissFallbackTimer = null;
    }
    if (cancelCleanupTimer) {
      clearTimeout(cancelCleanupTimer);
      cancelCleanupTimer = null;
    }
    if (suppressClickTimer) {
      clearTimeout(suppressClickTimer);
      suppressClickTimer = null;
    }
    removeWindowListeners();
    if (activePointerId !== null) {
      releaseCapture(activePointerId);
      activePointerId = null;
    }
    dragHandleWrap.removeEventListener("pointerdown", onPointerDown);
    dragHandleWrap.removeEventListener("pointercancel", onPointerCancel);
    dragHandleWrap.removeEventListener("lostpointercapture", onLostPointerCapture);
    dragHandleWrap.removeEventListener("keydown", onKeyDown);

    if (artWrapTarget) {
      artWrapTarget.removeEventListener("pointerdown", onPointerDown);
      artWrapTarget.removeEventListener("click", onClickCapture, true);
    }

    if (typeof window !== "undefined") {
      window.removeEventListener("resize", onWindowResizeOrOrientation);
      window.removeEventListener("orientationchange", onWindowResizeOrOrientation);
    }

    playerView.classList.remove("is-dragging", "is-dismissing", "is-cancelling");
    playerView.style.transform = "";
  };
}

export async function mount(root) {
  root.innerHTML = render();
  const refs = collectRefs(root);

  // 下スワイプによるシート閉じる操作 (Apple Music風: ドラッグハンドル + ジャケット上半分)
  const cleanupSwipeDismiss = setupSwipeDismiss(refs.playerView, refs.dragHandleWrap, {
    artWrap: refs.artWrap,
    artEl: refs.art,
    lyricsOverlay: refs.lyricsOverlay,
    isLyricsVisible: () => lyricsVisible,
  });

  // 上部閉じるボタン (下スワイプ / 戻る 相当で前画面へ)
  if (refs.dismissBtn) {
    refs.dismissBtn.addEventListener("click", () => {
      back("library");
    });
  }

  // 再マウント時にドラッグ中フラグをリセット(module スコープ変数)。
  isSeeking = false;

  // ビジュアライザ初期化
  initVisualizer({
    canvas: refs.canvas,
    rmsBar: refs.rmsBar,
    peakBar: refs.peakBar,
    audioEl: getAudioElement(),
  });
  startVisualizer();

  // 状態購読
  // scrobbleResult を含めることで、送信成功/キュー登録/失敗のメッセージを
  // 即座に反映できる。
  let queueOpen = false;
  let lastQueueSig = "";
  let updateSleepTimerBadge = () => {};
  let renderQueueList = () => {};

  currentAmbientUrl = null;
  const unsub = appState.subscribe(
    ["currentTrack", "currentKeyShift", "isPlaying", "loadingTrackId", "playbackStatus", "duration", "currentTime", "scrobbleProgress", "scrobbleResult", "scrobbleReason", "scrobbleRejectedTrack", "shuffleMode", "repeatMode", "authState", "sleepTimer", "queue", "queueIndex"],
    (s) => {
      updateUI(refs, s);
      updateSleepTimerBadge(s.sleepTimer);
      if (queueOpen) {
        const sig = `${s.currentTrack?.id || ""}:${s.queueIndex}:${(s.queue || []).join(",")}`;
        if (sig !== lastQueueSig) {
          lastQueueSig = sig;
          renderQueueList(refs);
        }
      }
    }
  );

  // ===== 歌詞(同期/非同期)表示 (P3 & オンライン歌詞取得) =====
  // 状態は mount スコープのクロージャで保持する。
  let currentLyrics = null;   // { synced:[{timeMs,text}]|null, unsynced:string|null } | null
  let lyricsVisible = false;  // オーバーレイ表示中か(ユーザの切替。曲を跨いで維持)
  let syncedLines = [];       // [{ timeMs, el }] 同期歌詞の行要素
  let lastActiveIdx = -1;
  let lyricsRaf = 0;
  let isFetchingLyrics = false;
  let lyricsFetchTrackId = null;

  // 歌詞行を描画。innerHTML を使わず textContent ベースで XSS を防ぐ。
  function renderLyricsLines(lyrics) {
    refs.lyricsLines.innerHTML = "";
    syncedLines = [];
    if (lyrics?.synced?.length) {
      for (const ln of lyrics.synced) {
        const div = document.createElement("div");
        div.className = "lyrics-line is-synced";
        div.textContent = ln.text || " "; // 空行も高さを確保
        // 行タップで頭出し(同期歌詞のみ)。seekTo のみ使用で iOS 再生経路に副作用なし。
        div.addEventListener("click", () => seekTo((ln.timeMs || 0) / 1000));
        refs.lyricsLines.appendChild(div);
        syncedLines.push({ timeMs: ln.timeMs, el: div });
      }
    } else if (lyrics?.unsynced) {
      for (const raw of lyrics.unsynced.split(/\r?\n/)) {
        const div = document.createElement("div");
        div.className = "lyrics-line";
        div.textContent = raw || " ";
        refs.lyricsLines.appendChild(div);
      }
    }

    // 歌詞末尾に控えめな操作アクションバーを追加（誤マッチ時の別候補選択・手動編集用）
    if (lyrics?.synced?.length || lyrics?.unsynced) {
      const footer = document.createElement("div");
      footer.style.cssText = "display: flex; gap: 8px; justify-content: center; padding: 24px 10px 48px; opacity: 0.75;";
      footer.innerHTML = `
        <button type="button" class="btn" id="btn-lyrics-footer-search" style="font-size: 11px; padding: 4px 10px; border-radius: 6px;">
          🔄 別の候補を探す
        </button>
        <button type="button" class="btn" id="btn-lyrics-footer-paste" style="font-size: 11px; padding: 4px 10px; border-radius: 6px;">
          ✏️ 歌詞を編集
        </button>
      `;
      footer.querySelector("#btn-lyrics-footer-search")?.addEventListener("click", (e) => {
        e.stopPropagation();
        const cur = appState.get().currentTrack;
        if (cur) openCustomLyricsSearch(cur);
      });
      footer.querySelector("#btn-lyrics-footer-paste")?.addEventListener("click", (e) => {
        e.stopPropagation();
        const cur = appState.get().currentTrack;
        if (cur) openPasteLyricsModal(cur);
      });
      refs.lyricsLines.appendChild(footer);
    }
  }

  // 同期ハイライトの rAF ループ。
  //   - getAudioElement().currentTime を read-only 参照するだけで、audio 要素・
  //     MediaSession・AudioContext には一切触れない(iOS ロック画面/BG再生に無影響)。
  //   - オーバーレイ表示中かつ document が visible のときだけ回す
  //     (ロック中/バックグラウンドでは確実に停止)。
  function lyricsTick() {
    lyricsRaf = 0;
    if (!lyricsVisible || !syncedLines.length || document.hidden) return;
    const audioEl = getAudioElement();
    const curMs = (audioEl?.currentTime || 0) * 1000;
    // curMs 以下で最大の timeMs を持つ行を二分探索
    let lo = 0, hi = syncedLines.length - 1, idx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (syncedLines[mid].timeMs <= curMs) { idx = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    // 行が変わったときだけ DOM 更新(低速端末のジャンク回避)
    if (idx !== lastActiveIdx) {
      if (lastActiveIdx >= 0 && syncedLines[lastActiveIdx]) {
        syncedLines[lastActiveIdx].el.classList.remove("is-active");
      }
      if (idx >= 0 && syncedLines[idx]) {
        const el = syncedLines[idx].el;
        el.classList.add("is-active");
        // オーバーレイ内に限定してセンタースクロール(ページ全体はスクロールさせない)
        const ov = refs.lyricsOverlay;
        const target = el.offsetTop - ov.clientHeight / 2 + el.offsetHeight / 2;
        // 動き低減設定(prefers-reduced-motion)を尊重。動きに敏感なユーザには即時スクロール。
        const reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        ov.scrollTo({ top: Math.max(0, target), behavior: reduce ? "auto" : "smooth" });
      }
      lastActiveIdx = idx;
    }
    scheduleLyricsTick();
  }
  function scheduleLyricsTick() { if (!lyricsRaf) lyricsRaf = requestAnimationFrame(lyricsTick); }
  function stopLyricsTick() { if (lyricsRaf) { cancelAnimationFrame(lyricsRaf); lyricsRaf = 0; } }

  // LRCLIB からのオンライン歌詞取得
  async function ensureLyricsForCurrentTrack() {
    const cur = appState.get().currentTrack;
    if (!cur || currentLyrics || isFetchingLyrics) return currentLyrics;
    isFetchingLyrics = true;
    lyricsFetchTrackId = cur.id;

    if (lyricsVisible && !currentLyrics) {
      refs.lyricsLines.innerHTML = '<div class="lyrics-line lyrics-loading">歌詞を取得中...</div>';
    }

    try {
      const fetched = await fetchOnlineLyrics({
        title: cur.title,
        artist: cur.artist,
        album: cur.album,
        duration: cur.duration,
        originalName: cur.originalName,
      });

      if (!alive || appState.get().currentTrack?.id !== cur.id) return null;

      if (fetched) {
        applyLyrics(fetched);
        cur.lyrics = fetched;
        updateTrack(cur.id, { lyrics: fetched }).catch(() => {});
        return fetched;
      } else if (lyricsVisible && !currentLyrics) {
        renderEmptyLyrics("歌詞が見つかりませんでした");
      }
    } catch (e) {
      if (lyricsVisible && !currentLyrics) {
        renderEmptyLyrics("歌詞の取得に失敗しました");
      }
    } finally {
      isFetchingLyrics = false;
    }
    return null;
  }

  function openCustomLyricsSearch(track) {
    const cur = track || appState.get().currentTrack;
    if (!cur) return;

    const body = document.createElement("div");
    body.style.cssText = "display: flex; flex-direction: column; gap: 10px; max-height: 72vh; overflow-y: auto;";
    body.innerHTML = `
      <div style="font-size: 11px; color: var(--fg-muted); line-height: 1.4;">
        曲名やアーティスト名を修正して再検索、または候補一覧から該当する歌詞を選択できます。
      </div>
      <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 8px;">
        <div>
          <label style="font-size: 11px; font-weight: 600; display: block; margin-bottom: 2px;">曲名</label>
          <input type="text" id="custom-lyrics-title" value="${escapeHtml(cur.title || "")}" style="width: 100%; box-sizing: border-box; padding: 6px 8px; font-size: 12px; border-radius: 6px; border: 1px solid var(--border); background: var(--bg); color: var(--fg);" />
        </div>
        <div>
          <label style="font-size: 11px; font-weight: 600; display: block; margin-bottom: 2px;">アーティスト名</label>
          <input type="text" id="custom-lyrics-artist" value="${escapeHtml(cur.artist || "")}" style="width: 100%; box-sizing: border-box; padding: 6px 8px; font-size: 12px; border-radius: 6px; border: 1px solid var(--border); background: var(--bg); color: var(--fg);" />
        </div>
      </div>

      <div style="display: flex; gap: 8px;">
        <button type="button" class="btn primary" id="btn-do-lyrics-search" style="font-size: 12px; padding: 7px 14px; flex: 1;">
          🔍 歌詞を再検索
        </button>
      </div>

      <!-- 候補一覧エリア -->
      <div id="custom-lyrics-results" style="margin-top: 4px; display: none;">
        <div style="font-size: 11px; font-weight: 700; color: var(--fg-muted); margin-bottom: 6px;" id="results-count-label">検索結果の候補:</div>
        <div id="candidates-list" style="display: flex; flex-direction: column; gap: 6px; max-height: 220px; overflow-y: auto; padding-right: 4px;"></div>
      </div>

      <!-- 外部サービスリンク -->
      <div style="border-top: 1px solid var(--border); padding-top: 10px; margin-top: 4px;">
        <div style="font-size: 11px; font-weight: 600; color: var(--fg-muted); margin-bottom: 6px;">
          外部サイトで探す (ワンタップで検索結果を開く):
        </div>
        <div style="display: flex; gap: 6px; flex-wrap: wrap;" id="custom-ext-links">
          <!-- 動的生成 -->
        </div>
        <div style="font-size: 10px; color: var(--fg-muted); margin-top: 6px;">
          コピーした歌詞は「歌詞を貼り付け」から登録すると永久保存されます。
        </div>
      </div>
    `;

    openModal({
      title: "歌詞の検索と候補選択",
      body,
      actions: [
        { label: "閉じる", onClick: () => {} },
      ],
    });

    const titleInput = body.querySelector("#custom-lyrics-title");
    const artistInput = body.querySelector("#custom-lyrics-artist");
    const searchBtn = body.querySelector("#btn-do-lyrics-search");
    const resultsWrap = body.querySelector("#custom-lyrics-results");
    const countLabel = body.querySelector("#results-count-label");
    const listEl = body.querySelector("#candidates-list");
    const extLinksWrap = body.querySelector("#custom-ext-links");

    const updateExtLinks = () => {
      if (!extLinksWrap) return;
      const t = titleInput.value.trim() || cur.title;
      const a = artistInput.value.trim() || cur.artist;
      const urls = getExternalLyricsUrls(t, a);
      extLinksWrap.innerHTML = `
        <a href="${escapeAttr(urls.petitLyrics)}" target="_blank" rel="noopener noreferrer" class="btn" style="font-size: 11px; padding: 5px 8px; text-decoration: none;">🌸 プチリリ</a>
        <a href="${escapeAttr(urls.utaNet)}" target="_blank" rel="noopener noreferrer" class="btn" style="font-size: 11px; padding: 5px 8px; text-decoration: none;">🎵 歌ネット</a>
        <a href="${escapeAttr(urls.utaTen)}" target="_blank" rel="noopener noreferrer" class="btn" style="font-size: 11px; padding: 5px 8px; text-decoration: none;">🎤 UtaTen</a>
        <a href="${escapeAttr(urls.google)}" target="_blank" rel="noopener noreferrer" class="btn" style="font-size: 11px; padding: 5px 8px; text-decoration: none;">🔍 Google</a>
      `;
    };
    updateExtLinks();
    titleInput.addEventListener("input", updateExtLinks);
    artistInput.addEventListener("input", updateExtLinks);

    const doSearch = async () => {
      const t = titleInput.value.trim();
      const a = artistInput.value.trim();
      if (!t) {
        toast("曲名を入力してください", "err");
        return;
      }

      searchBtn.disabled = true;
      searchBtn.textContent = "検索中…";
      resultsWrap.style.display = "block";
      listEl.innerHTML = '<div style="font-size: 12px; color: var(--fg-muted); padding: 12px; text-align: center;">候補を検索しています…</div>';

      try {
        const candidates = await fetchLyricsCandidates({ title: t, artist: a });
        searchBtn.disabled = false;
        searchBtn.textContent = "🔍 歌詞を再検索";

        if (!candidates || candidates.length === 0) {
          listEl.innerHTML = `
            <div style="font-size: 12px; color: var(--fg-muted); padding: 14px 10px; text-align: center; line-height: 1.5;">
              LRCLIB で候補が見つかりませんでした。<br/>
              下の「🌸 プチリリ」や「🎵 歌ネット」からコピーして貼り付けることができます。
            </div>
          `;
          return;
        }

        countLabel.textContent = `見つかった候補 (${candidates.length} 件) - タップして反映:`;
        listEl.innerHTML = "";

        for (const c of candidates) {
          const item = document.createElement("div");
          item.className = "btn";
          item.style.cssText = "display: flex; justify-content: space-between; align-items: center; padding: 8px 10px; border-radius: 8px; text-align: left; background: var(--bg-elev); cursor: pointer; border: 1px solid var(--border);";
          item.innerHTML = `
            <div style="min-width: 0; flex: 1; padding-right: 8px;">
              <div style="font-size: 12px; font-weight: 700; color: var(--fg); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">
                ${escapeHtml(c.title)}
              </div>
              <div style="font-size: 11px; color: var(--fg-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">
                ${escapeHtml(c.artist)} ${c.album ? `・ ${escapeHtml(c.album)}` : ""}
              </div>
            </div>
            <div style="display: flex; gap: 6px; align-items: center; flex-shrink: 0;">
              <span style="font-size: 10px; padding: 2px 6px; border-radius: 4px; background: ${c.hasSynced ? "rgba(0,113,227,0.15)" : "var(--bg-elev-2)"}; color: ${c.hasSynced ? "var(--accent)" : "var(--fg-muted)"};">
                ${c.hasSynced ? "⏱ 同期歌詞" : "📄 テキスト"}
              </span>
              <span style="font-size: 11px; font-weight: 700; color: var(--accent);">適用 →</span>
            </div>
          `;

          item.addEventListener("click", async () => {
            const synced = c.syncedLyrics ? parseLrc(c.syncedLyrics) : null;
            const newLyr = {
              synced: synced && synced.length > 0 ? synced : null,
              unsynced: c.plainLyrics || null,
            };
            if (appState.get().currentTrack?.id === cur.id) {
              applyLyrics(newLyr);
              cur.lyrics = newLyr;
            }
            await updateTrack(cur.id, { lyrics: newLyr }).catch(() => {});
            setLyricsCache(cur.title, cur.artist, newLyr);
            toast(`「${c.title} - ${c.artist}」の歌詞を反映しました`, "ok");
            closeActiveModalSync();
          });

          listEl.appendChild(item);
        }
      } catch (err) {
        searchBtn.disabled = false;
        searchBtn.textContent = "🔍 歌詞を再検索";
        listEl.innerHTML = `<div style="font-size: 12px; color: var(--danger); padding: 10px; text-align: center;">検索に失敗しました: ${escapeHtml(err.message)}</div>`;
      }
    };

    searchBtn.addEventListener("click", doSearch);
    setTimeout(doSearch, 150);
  }

  function openPasteLyricsModal(track) {
    const cur = track || appState.get().currentTrack;
    if (!cur) return;

    let initialText = "";
    if (currentLyrics) {
      if (currentLyrics.unsynced) {
        initialText = currentLyrics.unsynced;
      } else if (currentLyrics.synced?.length) {
        initialText = currentLyrics.synced.map((l) => {
          const m = Math.floor(l.timeMs / 60000);
          const s = ((l.timeMs % 60000) / 1000).toFixed(2).padStart(5, "0");
          return `[${String(m).padStart(2, "0")}:${s}]${l.text}`;
        }).join("\n");
      }
    }

    const body = document.createElement("div");
    body.style.cssText = "display: flex; flex-direction: column; gap: 8px;";
    body.innerHTML = `
      <p style="font-size: 11px; color: var(--fg-muted); margin: 0 0 4px 0;">
        プチリリや歌ネット、Web サイト等からコピーした歌詞テキスト（またはタイムタグ付き LRC）を貼り付けてください。
      </p>
      <textarea id="paste-lyrics-textarea" rows="12" placeholder="歌詞をここに貼り付け…\n\n[00:12.34]タイムタグ付きならカラオケ同期表示されます\nタグ無しのプレーン歌詞もそのまま表示できます" style="width: 100%; box-sizing: border-box; padding: 8px; font-size: 11px; line-height: 1.5; font-family: inherit; border-radius: 6px; border: 1px solid var(--border); background: var(--bg); color: var(--fg); resize: vertical;">${escapeHtml(initialText)}</textarea>
    `;

    openModal({
      title: "歌詞の手動登録・編集",
      body,
      actions: [
        { label: "キャンセル", onClick: () => {} },
        {
          label: "保存して反映",
          primary: true,
          onClick: async () => {
            const text = body.querySelector("#paste-lyrics-textarea")?.value.trim();
            if (!text) {
              toast("歌詞を入力してください", "err");
              return false;
            }
            const synced = parseLrc(text);
            const plain = (synced && synced.length > 0)
              ? text.replace(/\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]/g, "").replace(/\n{3,}/g, "\n\n").trim()
              : text;
            const newLyrics = {
              synced: synced && synced.length > 0 ? synced : null,
              unsynced: plain || null,
            };
            if (appState.get().currentTrack?.id === cur.id) {
              applyLyrics(newLyrics);
              cur.lyrics = newLyrics;
            }
            await updateTrack(cur.id, { lyrics: newLyrics }).catch(() => {});
            setLyricsCache(cur.title, cur.artist, newLyrics);
            toast("歌詞を登録・更新しました", "ok");
            return true;
          },
        },
      ],
    });
  }

  function renderEmptyLyrics(msg = "歌詞が見つかりませんでした") {
    const cur = appState.get().currentTrack;
    const urls = cur ? getExternalLyricsUrls(cur.title, cur.artist) : null;

    refs.lyricsLines.innerHTML = `
      <div class="lyrics-line lyrics-empty" style="padding: 24px 16px; text-align: center; max-width: 340px; margin: 0 auto;">
        <div style="font-size: 13px; color: var(--fg-muted); margin-bottom: 12px;">${escapeHtml(msg)}</div>
        <div style="display: flex; gap: 8px; justify-content: center; flex-wrap: wrap; margin-bottom: 16px;">
          <button type="button" class="btn" id="btn-lyrics-custom-search" style="font-size: 11px; padding: 6px 12px; border-radius: 6px;">
            🔍 候補を探す / 再検索
          </button>
          <button type="button" class="btn primary" id="btn-lyrics-paste" style="font-size: 11px; padding: 6px 12px; border-radius: 6px;">
            📋 歌詞を貼り付け
          </button>
        </div>

        ${urls ? `
          <div style="border-top: 1px solid var(--border); padding-top: 12px; margin-top: 8px;">
            <div style="font-size: 11px; color: var(--fg-muted); margin-bottom: 8px;">外部の歌詞サービスで探す (ワンタップで開く):</div>
            <div style="display: flex; gap: 6px; justify-content: center; flex-wrap: wrap;">
              <a href="${escapeAttr(urls.petitLyrics)}" target="_blank" rel="noopener noreferrer" class="btn" style="font-size: 11px; padding: 4px 8px; text-decoration: none; display: inline-flex; align-items: center; gap: 4px;">
                🌸 プチリリ
              </a>
              <a href="${escapeAttr(urls.utaNet)}" target="_blank" rel="noopener noreferrer" class="btn" style="font-size: 11px; padding: 4px 8px; text-decoration: none; display: inline-flex; align-items: center; gap: 4px;">
                🎵 歌ネット
              </a>
              <a href="${escapeAttr(urls.utaTen)}" target="_blank" rel="noopener noreferrer" class="btn" style="font-size: 11px; padding: 4px 8px; text-decoration: none; display: inline-flex; align-items: center; gap: 4px;">
                🎤 UtaTen
              </a>
              <a href="${escapeAttr(urls.google)}" target="_blank" rel="noopener noreferrer" class="btn" style="font-size: 11px; padding: 4px 8px; text-decoration: none; display: inline-flex; align-items: center; gap: 4px;">
                🔍 Google
              </a>
            </div>
            <div style="font-size: 10px; color: var(--fg-muted); margin-top: 6px; line-height: 1.4;">
              コピーした歌詞は「📋 歌詞を貼り付け」から登録すると次回以降自動表示されます
            </div>
          </div>
        ` : ''}
      </div>
    `;

    const searchBtn = refs.lyricsLines.querySelector("#btn-lyrics-custom-search");
    searchBtn?.addEventListener("click", () => {
      const c = appState.get().currentTrack;
      if (c) openCustomLyricsSearch(c);
    });

    const pasteBtn = refs.lyricsLines.querySelector("#btn-lyrics-paste");
    pasteBtn?.addEventListener("click", () => {
      const c = appState.get().currentTrack;
      if (c) openPasteLyricsModal(c);
    });
  }

  // オーバーレイの表示/非表示(歌詞⇄ジャケット)
  async function showLyrics(show) {
    lyricsVisible = show;
    refs.lyricsOverlay.hidden = !show;
    refs.lyricsOverlay.setAttribute("aria-hidden", show ? "false" : "true");
    refs.lyricsToggle.classList.toggle("is-active", show);
    refs.lyricsToggle.textContent = show ? "ジャケット" : "歌詞";
    refs.lyricsToggle.setAttribute("aria-label", show ? "ジャケットを表示" : "歌詞を表示");
    if (refs.lyricsBottomBtn) {
      refs.lyricsBottomBtn.classList.toggle("is-active", show);
    }

    if (show) {
      refs.lyricsToggle.hidden = false;
      lastActiveIdx = -1;
      if (currentLyrics) {
        scheduleLyricsTick();
      } else {
        await ensureLyricsForCurrentTrack();
        if (currentLyrics) scheduleLyricsTick();
      }
    } else {
      stopLyricsTick();
      // 非表示にする際、現在ハイライト中の行から is-active を除去しておく
      if (lastActiveIdx >= 0 && syncedLines[lastActiveIdx]) {
        syncedLines[lastActiveIdx].el.classList.remove("is-active");
      }
      lastActiveIdx = -1;
    }
  }

  // 曲のロード結果に応じて歌詞を適用。
  //   synced あり → カラオケ表示 / unsynced のみ → 静的表示 / 無し → オンライン取得またはクリア
  function applyLyrics(lyrics) {
    stopLyricsTick();
    lastActiveIdx = -1;
    const has = !!(lyrics && (lyrics.synced?.length || (lyrics.unsynced && lyrics.unsynced.trim())));
    currentLyrics = has ? lyrics : null;
    if (!currentLyrics) {
      if (!lyricsVisible) {
        refs.lyricsToggle.hidden = true;
        refs.lyricsOverlay.hidden = true;
        refs.lyricsOverlay.setAttribute("aria-hidden", "true");
        refs.lyricsLines.innerHTML = "";
        syncedLines = [];
      } else {
        renderEmptyLyrics("歌詞が見つかりませんでした");
        syncedLines = [];
      }
      return;
    }
    refs.lyricsToggle.hidden = false;
    renderLyricsLines(currentLyrics);
    showLyrics(lyricsVisible); // ユーザの表示設定を曲を跨いで維持
  }

  // 画面左下の歌詞ボタンで開閉
  if (refs.lyricsBottomBtn) {
    refs.lyricsBottomBtn.addEventListener("click", () => showLyrics(!lyricsVisible));
  }
  // アート上の歌詞/ジャケット切替ボタンで開閉
  refs.lyricsToggle.addEventListener("click", () => showLyrics(!lyricsVisible));
  if (refs.lyricsDismissBtn) {
    refs.lyricsDismissBtn.addEventListener("click", () => showLyrics(false));
  }
  // ジャケットタップで歌詞を表示
  refs.art.addEventListener("click", () => { if (!lyricsVisible) showLyrics(true); });
  // アートワーク読み込み失敗時はアプリアイコンに安全にフォールバック
  refs.art.addEventListener("error", () => {
    const cur = appState.get().currentTrack;
    if (cur && cur.id) markArtworkBroken(cur.id);
    const fallback = toAbsoluteUrl("icons/icon-512.png");
    if (refs.art.src !== fallback) {
      refs.art.src = fallback;
      refs.art.style.visibility = "visible";
    } else {
      refs.art.removeAttribute("src");
      refs.art.style.visibility = "hidden";
    }
  });
  refs.art.addEventListener("load", () => {
    refs.art.style.visibility = "visible";
  });

  // バックグラウンド/ロック中は rAF を停止し、復帰時に表示中なら再開する。
  const onLyricsVisibility = () => {
    if (document.hidden) stopLyricsTick();
    else if (lyricsVisible) scheduleLyricsTick();
  };
  document.addEventListener("visibilitychange", onLyricsVisibility);

  // 現在曲の Blob を1回だけ取得し、ビジュアライザ用 PCM デコードと歌詞抽出に共用する
  // (getBlob の二重取得を避ける)。
  let alive = true;
  let lastBlobId = null;
  const decodeUnsub = appState.subscribe(["currentTrack"], async (s) => {
    const tid = s.currentTrack?.id || null;
    if (tid === lastBlobId) return;
    lastBlobId = tid;
    applyLyrics(null); // 前曲の歌詞をクリア(誤表示防止)
    if (!tid) return;

    // ★ 未キャッシュの Google Drive 曲の場合は、再生用ストリーミング帯域の奪取を防ぐため
    //    全量 50MB のダウンロード(getBlob)を走らせない。
    const isDrive = typeof tid === "string" && tid.startsWith("gd-");
    let hasBlob = false;
    if (isDrive) {
      hasBlob = await hasCachedBlob(tid).catch(() => false);
    } else {
      hasBlob = true;
    }

    if (!hasBlob) {
      // 未キャッシュ Drive 曲: 歌詞はオンライン検索のみを試行し、PCM デコードはキャッシュ完了まで保留
      ensureLyricsForCurrentTrack();
      return;
    }

    let blob = null;
    try { blob = await getBlob(tid); } catch {}
    // await 中の曲変更・ビュー離脱は破棄
    if (!alive || appState.get().currentTrack?.id !== tid) return;
    if (!blob) {
      ensureLyricsForCurrentTrack();
      return;
    }
    // ビジュアライザ用 PCM デコード(OfflineAudioContext 使用で iOS でもオーディオ
    // セッション非干渉)。失敗は無視。
    decodePcmForVisualization(blob).catch(() => {});
    // 歌詞抽出(同じ blob を再利用)。extractMetadata は AudioContext を使わない。
    try {
      const name = s.currentTrack.originalName || ((s.currentTrack.title || "audio") + "." + (s.currentTrack.format || ""));
      const meta = await extractMetadata(new File([blob], name, { type: s.currentTrack.mime || blob.type || "" }));
      if (!alive || appState.get().currentTrack?.id !== tid) return;
      if (meta?.lyrics) {
        applyLyrics(meta.lyrics);
      } else {
        // 埋め込みタグが無い場合はオンラインから自動検索
        ensureLyricsForCurrentTrack();
      }
    } catch {
      ensureLyricsForCurrentTrack();
    }
  });

  // イベント結線
  refs.playerMoreBtn?.addEventListener("click", () => {
    openPlayerSoundModal();
  });
  refs.keyBadge?.addEventListener("click", () => {
    openPlayerSoundModal();
  });
  refs.playBtn.addEventListener("click", () => togglePlay());
  refs.prevBtn.addEventListener("click", () => playPrev());
  refs.nextBtn.addEventListener("click", () => playNext());
  refs.shuffleBtn.addEventListener("click", () => setShuffleMode(!appState.get().shuffleMode));
  refs.repeatBtn.addEventListener("click", () => {
    const cur = appState.get().repeatMode;
    const next = cur === "none" ? "all" : cur === "all" ? "one" : "none";
    setRepeatMode(next);
  });
  const updateSeekFillAndPreview = (showTip) => {
    const val = Number(refs.seekBar.value) || 0;
    const pct = Math.max(0, Math.min(100, val / 10));
    refs.seekBar.style.setProperty("--seek-pct", `${pct}%`);
    const dur = appState.get().duration || 0;
    if (showTip && dur > 0) {
      const previewSec = (val * dur) / 1000;
      refs.tCur.textContent = formatTime(previewSec);
      if (refs.seekPreviewTip) {
        refs.seekPreviewTip.textContent = formatTime(previewSec);
        refs.seekPreviewTip.style.left = `${pct}%`;
        refs.seekPreviewTip.hidden = false;
      }
    } else if (refs.seekPreviewTip) {
      refs.seekPreviewTip.hidden = true;
    }
  };
  // ドラッグ中 (input) はプレビュー表示のみ更新し、指を離した瞬間 (change) に1回だけ seekTo を実行する
  // （Google Drive ストリーミングや iOS Safari で毎フレーム seekTo が連打され音切れ・再バッファリングする問題を防止）
  let seekSafetyTimer = null;
  const armSeekSafetyReset = () => {
    if (seekSafetyTimer) clearTimeout(seekSafetyTimer);
    // iOS Safari で pointerup / change が取りこぼされても isSeeking が永久固着しない安全弁
    seekSafetyTimer = setTimeout(() => {
      isSeeking = false;
      if (refs.seekPreviewTip) refs.seekPreviewTip.hidden = true;
    }, 6000);
  };
  const endSeekDrag = () => {
    if (seekSafetyTimer) {
      clearTimeout(seekSafetyTimer);
      seekSafetyTimer = null;
    }
    isSeeking = false;
    if (refs.seekPreviewTip) refs.seekPreviewTip.hidden = true;
  };
  refs.seekBar.addEventListener("input", () => {
    isSeeking = true;
    armSeekSafetyReset();
    updateSeekFillAndPreview(true);
  });
  refs.seekBar.addEventListener("change", () => {
    endSeekDrag();
    updateSeekFillAndPreview(false);
    const dur = appState.get().duration || 0;
    if (dur <= 0) return;
    seekTo((+refs.seekBar.value) * dur / 1000);
  });
  refs.seekBar.addEventListener("pointerdown", () => { isSeeking = true; armSeekSafetyReset(); });
  refs.seekBar.addEventListener("pointerup", endSeekDrag);
  refs.seekBar.addEventListener("pointercancel", endSeekDrag);
  refs.seekBar.addEventListener("touchend", endSeekDrag, { passive: true });
  refs.seekBar.addEventListener("touchcancel", endSeekDrag, { passive: true });
  // 右側の時間表示タップで「残り時間 (-1:23)」⇔「合計時間 (3:45)」を切替
  if (refs.tDur) {
    refs.tDur.classList.add("is-clickable-time");
    refs.tDur.setAttribute("role", "button");
    refs.tDur.setAttribute("tabindex", "0");
    refs.tDur.setAttribute("title", "タップで残り時間 / 合計時間を切替");
    const onToggleTimeMode = () => {
      toggleDurationDisplayMode();
      updateUI(refs, appState.get());
    };
    refs.tDur.addEventListener("click", onToggleTimeMode);
    refs.tDur.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onToggleTimeMode(); }
    });
  }
  // 再生速度バッジ (1.00x 以外の時のみ表示・タップで 1.00x リセット)
  const syncSpeedBadge = (rate) => {
    if (!refs.speedBadge) return;
    const r = Number(rate) || 1;
    if (Math.abs(r - 1) >= 0.01) {
      refs.speedBadge.textContent = `${r.toFixed(2).replace(/\.?0+$/, "")}x`;
      refs.speedBadge.style.display = "inline-block";
    } else {
      refs.speedBadge.style.display = "none";
    }
  };
  if (refs.speedBadge) {
    refs.speedBadge.addEventListener("click", () => {
      if (refs.rateSlider) refs.rateSlider.value = "100";
      if (refs.rateValue) refs.rateValue.textContent = "1.00x";
      setPlaybackRate(1, getPublic().preservesPitch !== false);
      setPublic({ playbackRate: 1 });
      appState.set({ playbackRate: 1 });
      syncSpeedBadge(1);
      toast("再生速度を 1.00x に戻しました", "info");
    });
  }
  syncSpeedBadge(getPublic().playbackRate ?? 1);
  // ±15 秒スキップ(早送り/巻き戻し相当)。seekTo のみ使用し audio 経路に副作用なし。
  refs.back15Btn.addEventListener("click", () => {
    const cur = appState.get().currentTime || 0;
    seekTo(Math.max(0, cur - 15));
  });
  refs.fwd15Btn.addEventListener("click", () => {
    const s = appState.get();
    const dur = s.duration || 0;
    const target = (s.currentTime || 0) + 15;
    seekTo(dur > 0 ? Math.min(dur, target) : target);
  });
  // 再生速度 / ピッチ維持 (audio要素プロパティのみ、iPhoneロック画面に影響しない)
  const pubInit = getPublic();
  const initialRate = Number(pubInit.playbackRate ?? 1);
  const initialPitchPreserve = pubInit.preservesPitch !== false;
  if (refs.rateSlider) {
    refs.rateSlider.value = String(Math.round(initialRate * 100));
    refs.rateValue.textContent = initialRate.toFixed(2) + "x";
    refs.rateSlider.addEventListener("input", () => {
      const rate = (parseFloat(refs.rateSlider.value) || 100) / 100;
      refs.rateValue.textContent = rate.toFixed(2) + "x";
      setPlaybackRate(rate, getPublic().preservesPitch !== false);
      setPublic({ playbackRate: rate });
      appState.set({ playbackRate: rate });
      syncSpeedBadge(rate);
    });
  }
  if (refs.rateQuickBtns) {
    for (const btn of refs.rateQuickBtns) {
      btn.addEventListener("click", () => {
        const rate = (parseFloat(btn.dataset.rate) || 100) / 100;
        if (refs.rateSlider) refs.rateSlider.value = String(Math.round(rate * 100));
        refs.rateValue.textContent = rate.toFixed(2) + "x";
        setPlaybackRate(rate, getPublic().preservesPitch !== false);
        setPublic({ playbackRate: rate });
        appState.set({ playbackRate: rate });
        syncSpeedBadge(rate);
      });
    }
  }
  if (refs.pitchChk) {
    refs.pitchChk.checked = initialPitchPreserve;
    refs.pitchChk.addEventListener("change", () => {
      const v = refs.pitchChk.checked;
      setPlaybackRate(getPublic().playbackRate ?? 1, v);
      setPublic({ preservesPitch: v });
      appState.set({ preservesPitch: v });
    });
  }

  // 「曲の情報」 トグル: 開く時に Blob を動的にパースして表示 (永続化なし)
  let infoOpen = false;
  let infoLastTrackId = null;
  // ★ 曲変更時の自動再表示 subscribe の unsubscribe を保持する。
  //   これを捕捉せずに放置すると、再生画面に出入りするたびに購読が累積し、
  //   破棄済みの古い refs (detached DOM) を掴んだコールバックが曲変更のたびに
  //   走り続けるリーク (メモリ + DOM + 無駄処理) になる。
  let infoUnsub = null;
  if (refs.infoToggle && refs.infoBody) {
    refs.infoToggle.addEventListener("click", async () => {
      infoOpen = !infoOpen;
      if (!infoOpen) {
        refs.infoBody.hidden = true;
        refs.infoToggle.textContent = "ℹ 曲の情報 ▼";
        return;
      }
      refs.infoBody.hidden = false;
      refs.infoToggle.textContent = "ℹ 曲の情報 ▲";
      await loadTrackInfo(refs, () => alive);
    });
    // 曲が変わった時、開いていれば自動的に再表示
    infoUnsub = appState.subscribe(["currentTrack"], async (s) => {
      const id = s.currentTrack?.id || null;
      if (id !== infoLastTrackId) {
        infoLastTrackId = id;
        if (infoOpen) await loadTrackInfo(refs, () => alive);
      }
    });
  }

  // Flacbox風スペックカード & Apple Musicバッジのタップで詳細アコーディオンを開閉
  if (refs.flacboxSpecCard) {
    refs.flacboxSpecCard.addEventListener("click", () => {
      if (refs.infoToggle) {
        refs.infoToggle.click();
        refs.infoToggle.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
    });
  }
  if (refs.appleAudioBadge) {
    refs.appleAudioBadge.addEventListener("click", () => {
      if (refs.infoToggle) {
        refs.infoToggle.click();
        refs.infoToggle.scrollIntoView({ behavior: "smooth", block: "nearest" });
      }
    });
  }

  // Love 操作の多重実行防止フラグ。setLoved(API)/updateTrack(IDB) 完了まで
  // 連打を無視する(同じ古い t.loved から二重に同方向トグルするのを防ぐ)。
  let loveInFlight = false;
  refs.loveBtn.addEventListener("click", async () => {
    const t = appState.get().currentTrack;
    if (!t) return;
    if (loveInFlight) return; // 進行中は無視(連打ガード)
    loveInFlight = true;
    const loved = !t.loved;
    const tTitle = t.title || "この曲"; // toast 用に操作対象を明示(曲変更で表示と食い違っても誤認しない)
    try {
      // Last.fm フル認証済みの場合は API にも反映する。
      // ただしオフライン時は API 呼び出しをスキップしてローカルのみ更新する。
      // （以前は API 失敗で catch に落ち、ローカル updateTrack まで到達しなかった）
      if (appState.get().authState === "authenticated") {
        if (!navigator.onLine) {
          // オフライン: ローカルのみ更新し、Last.fm には反映されない旨を通知
          await updateTrack(t.id, { loved });
          // await 中に曲が変わっていたら currentTrack を上書きしない。
          // 旧 t で巻き戻すと表示/ロック画面/onTimeUpdate が旧曲を掴む(SVC レース)。
          if (appState.get().currentTrack?.id === t.id) {
            appState.set({ currentTrack: { ...appState.get().currentTrack, loved } });
          }
          toast("「" + tTitle + "」を" + (loved ? "Love しました" : "Love 解除しました") + "（オフライン中のため Last.fm には未反映）", "info");
          return;
        }
        await setLoved(t, loved);
      }
      await updateTrack(t.id, { loved });
      // await(setLoved/updateTrack)中に曲が変わっていたら currentTrack を上書きしない。
      // 旧 t で巻き戻すと表示/ロック画面/onTimeUpdate が旧曲を掴む(SVC レース)。
      if (appState.get().currentTrack?.id === t.id) {
        appState.set({ currentTrack: { ...appState.get().currentTrack, loved } });
      }
      // toast はガード外で発火するため、操作対象を曲名で明示する。曲を切り替えた直後でも
      // 「どの曲を Love したか」が一目で分かり、表示中の曲との取り違えを防ぐ。
      // フル認証していない(key-only/anonymous)場合は Last.fm へ送信されずローカルのみ
      // 更新されるため、その旨を明示して「Last.fm に反映された」と誤認させない。
      const authed = appState.get().authState === "authenticated";
      toast(
        "「" + tTitle + "」を" + (loved ? "Love しました" : "Love 解除しました") +
          (authed ? "" : "（ローカルのみ・Last.fm 連携には認証が必要）"),
        authed ? "ok" : "info"
      );
    } catch (e) {
      toast(String(e.message || e), "err");
    } finally {
      loveInFlight = false;
    }
  });

  if (refs.scrobbleFixBtn) {
    refs.scrobbleFixBtn.addEventListener("click", () => {
      const targetTrack = appState.get().scrobbleRejectedTrack || appState.get().currentTrack;
      if (targetTrack) {
        editTrackMetadata(targetTrack, async (updated) => {
          if (updated) {
            await retryScrobbleForTrack(updated);
          }
        });
      }
    });
  }

  // ===== アーティスト名・アルバム名タップで詳細画面へダイレクト遷移 =====
  if (refs.artist) {
    refs.artist.addEventListener("click", () => {
      const t = appState.get().currentTrack;
      if (!t) return;
      const name = (t.albumArtist || t.artist || getAlbumArtist(t) || "").trim();
      if (!name || name === "(不明)") return;
      go("artist", { name });
    });
  }
  if (refs.album) {
    refs.album.addEventListener("click", () => {
      const t = appState.get().currentTrack;
      if (!t || !t.album) return;
      const key = getAlbumKey(t);
      if (key) {
        go("album", { key });
      }
    });
  }

  // ===== 再生待ちキュー (Up Next) =====
  function setQueueDrawerVisible(visible) {
    queueOpen = visible;
    if (refs.queueDrawer) {
      refs.queueDrawer.hidden = !visible;
      refs.queueDrawer.style.display = visible ? "flex" : "none";
      refs.queueDrawer.setAttribute("aria-hidden", String(!visible));
      if (visible) {
        renderQueueList(refs);
        setTimeout(() => {
          const curEl = refs.queueList?.querySelector(".player-queue-item.is-current");
          if (curEl) curEl.scrollIntoView({ block: "center", behavior: "smooth" });
        }, 50);
      }
    }
    if (refs.queueToggleBtn) {
      refs.queueToggleBtn.classList.toggle("is-active", visible);
    }
  }

  // 初期状態は確実に非表示（折りたたみ）にしておく
  setQueueDrawerVisible(false);

  renderQueueList = function(r) {
    if (!r.queueList) return;
    const queue = getQueue();
    const curIdx = appState.get().queueIndex;
    if (r.queueCount) {
      const remSec = queue
        .slice(Math.max(0, curIdx))
        .reduce((sum, t) => sum + (Number(t.duration) || 0), 0);
      const remLabel = remSec > 0 ? ` ・ 残り ${formatTime(remSec)}` : "";
      r.queueCount.textContent = `${queue.length} 曲${remLabel}`;
    }
    if (queue.length === 0) {
      r.queueList.innerHTML = `<li class="empty-state" style="padding: 24px; text-align: center; color: var(--fg-muted);">キューに曲がありません</li>`;
      return;
    }

    r.queueList.innerHTML = queue.map((t, idx) => {
      const isCur = idx === curIdx;
      const durStr = formatTime(t.duration || 0);
      const eq = isCur
        ? `<div class="queue-eq-anim"><span class="eq-bar b1"></span><span class="eq-bar b2"></span><span class="eq-bar b3"></span></div>`
        : `<span class="queue-idx">${idx + 1}</span>`;
      return `
        <li class="player-queue-item ${isCur ? "is-current" : ""}" data-idx="${idx}" data-id="${escapeAttr(t.id)}">
          <div class="player-queue-idx-slot">${eq}</div>
          <div class="player-queue-item-info">
            <div class="player-queue-item-title"><span class="track-title-text">${escapeHtml(t.title || "(無題)")}</span>${t.memo ? `<span class="track-memo-badge" title="${escapeAttr(t.memo)}">${escapeHtml(t.memo)}</span>` : ""}</div>
            <div class="player-queue-item-artist">${escapeHtml(t.artist || "(不明)")}</div>
          </div>
          <span class="player-queue-item-dur">${durStr}</span>
          <button class="player-queue-item-remove" data-act="remove" data-idx="${idx}" title="キューから削除" aria-label="キューから削除">✕</button>
        </li>
      `;
    }).join("");

    // 開いている時は現在再生中の曲へ自動スクロール
    if (queueOpen) {
      const curItem = r.queueList.querySelector(".player-queue-item.is-current");
      if (curItem && typeof curItem.scrollIntoView === "function") {
        if (typeof requestAnimationFrame === "function") {
          requestAnimationFrame(() => curItem.scrollIntoView({ block: "center", behavior: "auto" }));
        } else {
          curItem.scrollIntoView({ block: "center" });
        }
      }
    }
  };

  // 歌詞文字サイズ切替 (小/中/大) & 歌詞コピー
  const LYRICS_SIZE_KEY = "music_player_lyrics_size";
  const LYRICS_SIZES = [
    { key: "sm", label: "Aa 小" },
    { key: "md", label: "Aa 中" },
    { key: "lg", label: "Aa 大" },
  ];
  let lyricsSizeIdx = 1;
  try {
    const savedSz = localStorage.getItem(LYRICS_SIZE_KEY);
    const found = LYRICS_SIZES.findIndex((s) => s.key === savedSz);
    if (found >= 0) lyricsSizeIdx = found;
  } catch {}
  const applyLyricsSize = () => {
    const cur = LYRICS_SIZES[lyricsSizeIdx] || LYRICS_SIZES[1];
    if (refs.lyricsLines) {
      refs.lyricsLines.dataset.size = cur.key;
    }
    const szBtn = root.querySelector("#btn-lyrics-size");
    if (szBtn) szBtn.textContent = cur.label;
  };
  applyLyricsSize();
  const lyricsSizeBtn = root.querySelector("#btn-lyrics-size");
  if (lyricsSizeBtn) {
    lyricsSizeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      lyricsSizeIdx = (lyricsSizeIdx + 1) % LYRICS_SIZES.length;
      try { localStorage.setItem(LYRICS_SIZE_KEY, LYRICS_SIZES[lyricsSizeIdx].key); } catch {}
      applyLyricsSize();
    });
  }
  const lyricsCopyBtn = root.querySelector("#btn-lyrics-copy");
  if (lyricsCopyBtn) {
    lyricsCopyBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const lines = refs.lyricsLines ? Array.from(refs.lyricsLines.querySelectorAll(".lyrics-line")).map((el) => el.textContent.trim()).filter(Boolean) : [];
      const text = lines.length ? lines.join("\n") : (refs.lyricsLines?.textContent || "").trim();
      if (!text) {
        toast("コピーできる歌詞がありません", "info");
        return;
      }
      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
          await navigator.clipboard.writeText(text);
          toast("歌詞をコピーしました", "ok");
        } else {
          toast("クリップボードコピーに非対応の環境です", "err");
        }
      } catch {
        toast("歌詞のコピーに失敗しました", "err");
      }
    });
  }

  if (refs.queueToggleBtn) {
    refs.queueToggleBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      setQueueDrawerVisible(!queueOpen);
    });
  }
  if (refs.queueCloseBtn) {
    refs.queueCloseBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      setQueueDrawerVisible(false);
    });
  }
  if (refs.queueCollapseBtn) {
    refs.queueCollapseBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      setQueueDrawerVisible(false);
    });
  }
  if (refs.queueHeader) {
    refs.queueHeader.addEventListener("click", (e) => {
      if (e.target.closest("button")) return;
      e.stopPropagation();
      setQueueDrawerVisible(false);
    });
  }
  // キューが開いている時、外側タップで自動折りたたみ
  const onRootClick = (e) => {
    if (!queueOpen) return;
    if (e.target.closest("#player-queue-drawer") || e.target.closest("#btn-queue-toggle")) return;
    setQueueDrawerVisible(false);
  };
  root.addEventListener("click", onRootClick);
  if (refs.queueList) {
    refs.queueList.addEventListener("pointerdown", (e) => {
      const item = e.target.closest(".player-queue-item");
      if (item && item.dataset.id) {
        prewarmTrack(item.dataset.id);
      }
    }, { passive: true });
    refs.queueList.addEventListener("click", async (e) => {
      const removeBtn = e.target.closest('button[data-act="remove"]');
      if (removeBtn) {
        e.stopPropagation();
        const idx = parseInt(removeBtn.dataset.idx, 10);
        if (!isNaN(idx)) {
          await removeFromQueue(idx);
          renderQueueList(refs);
        }
        return;
      }
      const item = e.target.closest(".player-queue-item");
      if (item) {
        const idx = parseInt(item.dataset.idx, 10);
        if (!isNaN(idx)) {
          await jumpToQueueIndex(idx);
          renderQueueList(refs);
        }
      }
    });
  }

  // ===== スリープタイマー =====
  updateSleepTimerBadge = function(timer) {
    if (!refs.sleepTimerBadge || !refs.sleepTimerLabel) return;
    const t = timer || getSleepTimerState();
    if (!t || !t.active || t.mode === "off") {
      refs.sleepTimerBadge.hidden = true;
      refs.sleepTimerLabel.textContent = "タイマー";
      refs.sleepTimerBtn?.classList.remove("is-active");
    } else if (t.mode === "end-of-track") {
      refs.sleepTimerBadge.hidden = false;
      refs.sleepTimerBadge.textContent = "曲終了時";
      refs.sleepTimerLabel.textContent = "曲終了で停止";
      refs.sleepTimerBtn?.classList.add("is-active");
    } else {
      refs.sleepTimerBadge.hidden = false;
      const m = Math.floor(t.remainingSec / 60);
      const s = t.remainingSec % 60;
      refs.sleepTimerBadge.textContent = `${m}:${s < 10 ? "0" : ""}${s}`;
      refs.sleepTimerLabel.textContent = `${m}分後`;
      refs.sleepTimerBtn?.classList.add("is-active");
    }
  };

  function openSleepTimerModal() {
    const curTimer = getSleepTimerState();
    const curMode = curTimer.mode || "off";
    const body = document.createElement("div");
    body.className = "sleep-timer-modal-body";
    body.innerHTML = `
      <div style="font-size: 13px; color: var(--fg-muted); margin-bottom: 14px;">指定した時間または現在の曲の終了に合わせて、再生を自動停止します。</div>
      <div class="sleep-timer-options" style="display: flex; flex-direction: column; gap: 8px;">
        <button class="btn ${curMode === "off" ? "primary" : ""}" data-mode="off" style="text-align: left; justify-content: flex-start; padding: 10px 14px; font-size: 13px;">
          ✕ オフ（タイマー解除）
        </button>
        <button class="btn ${curMode === "15" ? "primary" : ""}" data-mode="15" style="text-align: left; justify-content: flex-start; padding: 10px 14px; font-size: 13px;">
          ⏱ 15 分後
        </button>
        <button class="btn ${curMode === "30" ? "primary" : ""}" data-mode="30" style="text-align: left; justify-content: flex-start; padding: 10px 14px; font-size: 13px;">
          ⏱ 30 分後
        </button>
        <button class="btn ${curMode === "60" ? "primary" : ""}" data-mode="60" style="text-align: left; justify-content: flex-start; padding: 10px 14px; font-size: 13px;">
          ⏱ 60 分後
        </button>
        <button class="btn ${curMode === "end-of-track" ? "primary" : ""}" data-mode="end-of-track" style="text-align: left; justify-content: flex-start; padding: 10px 14px; font-size: 13px;">
          🎵 この曲の終わりで停止
        </button>
      </div>
    `;

    const modal = openModal({
      title: "🌙 スリープタイマー",
      body,
      actions: [
        { label: "閉じる", onClick: () => {} }
      ],
    });

    body.querySelectorAll("button[data-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const mode = btn.dataset.mode;
        setSleepTimer(mode);
        updateSleepTimerBadge();
        modal.close();
      });
    });
  }

  if (refs.sleepTimerBtn) {
    refs.sleepTimerBtn.addEventListener("click", openSleepTimerModal);
  }
  updateSleepTimerBadge();

  // クリーンアップ
  return () => {
    alive = false; // in-flight な decodeUnsub コールバックの await 復帰後処理を無効化
    if (typeof cleanupSwipeDismiss === "function") {
      cleanupSwipeDismiss();
    }
    unsub();
    decodeUnsub();
    if (infoUnsub) infoUnsub();
    stopVisualizer();
    // 歌詞の rAF と visibilitychange 購読を確実に解除(detached DOM を掴み続けない)
    stopLyricsTick();
    document.removeEventListener("visibilitychange", onLyricsVisibility);
    root.removeEventListener("click", onRootClick);
  };
}

function render() {
  return `
    <section class="player-view">
      <div class="player-ambient-bg" id="player-ambient-bg" aria-hidden="true"></div>
      <div class="player-drag-handle-wrap" id="player-drag-handle-wrap" role="button" tabindex="0" aria-label="再生中画面を閉じる" title="下へスワイプして閉じる">
        <div class="player-drag-handle" aria-hidden="true"></div>
      </div>
      <div class="player-top-bar">
        <button class="player-dismiss-btn" id="btn-player-dismiss" aria-label="閉じる" title="閉じる">
          ${ICONS.dismiss}
        </button>
        <button class="player-more-btn" id="btn-player-more" aria-label="曲メニュー・サウンド設定" title="曲メニュー・サウンド設定">
          •••
        </button>
      </div>
      <div class="player-art-wrap" id="player-art-wrap">
        <img class="player-art" id="player-art" alt="" />
        <!-- 歌詞オーバーレイ(初期 hidden。表示制御・同期ハイライトは P3 で配線) -->
        <div class="player-lyrics-overlay" id="player-lyrics-overlay" hidden aria-hidden="true">
          <div class="lyrics-overlay-toolbar">
            <button class="btn-lyrics-dismiss" id="btn-lyrics-dismiss" aria-label="ジャケットに戻る" title="ジャケットに戻る">✕ ジャケットに戻る</button>
            <div class="lyrics-overlay-tools">
              <button type="button" class="btn-lyrics-tool" id="btn-lyrics-size" aria-label="歌詞の文字サイズ切替" title="文字サイズ切替">Aa 中</button>
              <button type="button" class="btn-lyrics-tool" id="btn-lyrics-copy" aria-label="歌詞をコピー" title="歌詞をコピー">📋 コピー</button>
            </div>
          </div>
          <div class="lyrics-lines" id="lyrics-lines"></div>
        </div>
        <!-- 歌詞⇄ジャケット切替ボタン(歌詞がある曲でのみ P3 で表示) -->
        <button class="lyrics-toggle" id="btn-lyrics-toggle" hidden aria-label="歌詞を表示">歌詞</button>
      </div>
      <div class="player-meta">
        <div style="display: flex; align-items: center; justify-content: center; gap: 8px; flex-wrap: wrap;">
          <h2 class="player-title" id="player-title">—</h2>
          <span class="player-key-badge" id="player-key-badge" role="button" tabindex="0" aria-label="キー変更を調整" style="display: none; font-size: 11px; font-weight: 700; padding: 2px 7px; border-radius: 6px; background: var(--accent-soft); color: var(--accent); border: 1px solid var(--accent); vertical-align: middle; cursor: pointer;"></span>
          <span class="player-speed-badge" id="player-speed-badge" role="button" tabindex="0" title="タップで再生速度を 1.00x に戻す" aria-label="再生速度を通常に戻す" style="display: none;"></span>
        </div>
        <p class="player-artist" id="player-artist">—</p>
        <p class="player-album" id="player-album"></p>
        <div class="apple-audio-badge-wrap" id="apple-badge-wrap" hidden>
          <span class="apple-audio-badge" id="apple-audio-badge" title="タップでオーディオ詳細を表示">LOSSLESS</span>
        </div>
      </div>

      <div class="player-seek">
        <div class="seek-bar-wrap">
          <div class="seek-preview-tip" id="seek-preview-tip" hidden>0:00</div>
          <input class="seek-bar" id="seek-bar" type="range" min="0" max="1000" value="0" aria-label="再生位置" />
        </div>
        <div class="seek-time"><span id="t-cur">0:00</span><span id="t-dur">0:00</span></div>
      </div>

      <!-- メインコントロール: 1行バー(シャッフル・前・再生(中央FAB)・次・リピート) -->
      <div class="player-controls">
        <button class="icon-btn" id="btn-shuffle" aria-label="シャッフル" title="シャッフル">${ICONS.shuffle}</button>
        <button class="icon-btn" id="btn-prev" aria-label="前の曲" title="前の曲">${ICONS.prev}</button>
        <button class="icon-btn big" id="btn-play" aria-label="再生">${ICONS.play}${ICONS.pause}</button>
        <button class="icon-btn" id="btn-next" aria-label="次の曲" title="次の曲">${ICONS.next}</button>
        <button class="icon-btn" id="btn-repeat" aria-label="リピート" title="リピート">${ICONS.repeat}${ICONS.repeatOne}</button>
      </div>

      <!-- 補助コントロール: 15秒戻る・Love・15秒進む -->
      <div class="player-secondary">
        <button class="icon-btn" id="btn-back15" aria-label="15秒戻る" title="15秒戻る">${ICONS.back15}</button>
        <button class="icon-btn" id="btn-love" aria-label="Love" title="Love">${ICONS.heart}</button>
        <button class="icon-btn" id="btn-fwd15" aria-label="15秒進む" title="15秒進む">${ICONS.fwd15}</button>
      </div>

      <!-- 画面下部アクションバー: 左下に「歌詞」、右下に「タイマー」「キュー」 -->
      <div class="player-footer-bar">
        <button class="btn-lyrics-pill" id="btn-lyrics-bottom" aria-label="歌詞を表示" title="歌詞を表示">
          ${ICONS.lyrics}
          <span>歌詞</span>
        </button>
        <div class="player-footer-actions-right">
          <button class="btn-footer-action" id="btn-sleep-timer" aria-label="スリープタイマー" title="スリープタイマー">
            ${ICONS.timer}
            <span id="sleep-timer-label">タイマー</span>
            <span class="sleep-timer-badge" id="sleep-timer-badge" hidden></span>
          </button>
          <button class="btn-footer-action" id="btn-queue-toggle" aria-label="再生待ちキュー" title="再生待ちキュー">
            ${ICONS.queue}
            <span>キュー</span>
          </button>
        </div>
      </div>

      <!-- スタジオ・詳細パネル（普段はすっきり1行に収納し、再生中画面の視認性と余白を最大化） -->
      <details class="player-studio-drawer" id="player-studio-drawer">
        <summary class="player-studio-summary">
          <span>🎛 スタジオ・速度・スクロブル詳細</span>
        </summary>
        <div class="player-studio-body">
          <!-- 再生モード表示（5 パターンを文言で明示） -->
          <div class="playback-mode" id="playback-mode" aria-live="polite">再生モード: なし</div>

          <!-- Flacbox風 オーディオスペック表示 -->
          <div class="flacbox-spec-card" id="flacbox-spec-card" hidden title="タップでオーディオ詳細を表示">
            <div class="flacbox-badge" id="flacbox-badge">FLAC</div>
            <div class="flacbox-info">
              <div class="flacbox-quality" id="flacbox-quality">—</div>
              <div class="flacbox-bitrate" id="flacbox-bitrate">—</div>
            </div>
            <span class="flacbox-arrow" aria-hidden="true">›</span>
          </div>

          <div class="scrobble-progress">
            <div class="scrobble-progress-bar">
              <div class="scrobble-progress-fill" id="scrobble-fill"></div>
            </div>
            <div style="display: flex; align-items: center; justify-content: space-between; gap: 6px;">
              <div class="scrobble-progress-label" id="scrobble-label" style="flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">スクロブル待機</div>
              <button type="button" class="btn" id="btn-scrobble-fix" style="display: none; font-size: 10px; padding: 2px 7px; height: 22px; line-height: 1; white-space: nowrap; border-radius: 4px; background: rgba(255, 69, 58, 0.15); color: var(--danger); border: 1px solid var(--danger); cursor: pointer;" title="曲情報を編集して再スクロブル">✏️ 修正して再送信</button>
            </div>
          </div>

          <div class="visualizer-wrap">
            <div class="visualizer-meters" aria-hidden="true">
              <div class="meter"><div class="meter-fill" id="rms-bar"></div></div>
              <div class="meter"><div class="meter-fill" id="peak-bar"></div></div>
            </div>
            <canvas id="visualizer-canvas"></canvas>
          </div>

          <!-- 再生速度・ピッチ維持 -->
          <div class="playback-rate-wrap" id="rate-wrap">
            <div class="rate-row">
              <div class="rate-label">再生速度</div>
              <input class="rate-slider" id="rate-slider" type="range" min="50" max="200" step="5" value="100" aria-label="再生速度" />
              <div class="rate-value" id="rate-value">1.00x</div>
            </div>
            <div class="rate-quick">
              <button class="btn-mini" data-rate="50">0.5x</button>
              <button class="btn-mini" data-rate="75">0.75x</button>
              <button class="btn-mini" data-rate="100">1x</button>
              <button class="btn-mini" data-rate="125">1.25x</button>
              <button class="btn-mini" data-rate="150">1.5x</button>
              <button class="btn-mini" data-rate="200">2x</button>
              <label class="pitch-preserve">
                <input type="checkbox" id="pitch-chk" />
                <span>ピッチ維持</span>
              </label>
            </div>
          </div>

          <!-- 曲の情報 (トグル開閉) -->
          <div class="track-info-wrap" id="track-info-wrap">
            <button class="btn-info-toggle" id="btn-info-toggle" aria-expanded="false" aria-controls="track-info-body">ℹ 曲の情報 ▼</button>
            <div class="track-info-body" id="track-info-body" hidden></div>
          </div>
        </div>
      </details>

      <!-- 再生待ちキュー (Up Next) ドロワー -->
      <div class="player-queue-drawer" id="player-queue-drawer" hidden aria-hidden="true">
        <div class="player-queue-drawer-header" id="player-queue-header">
          <div class="queue-drawer-drag-pill" title="タップして折りたたむ"></div>
          <div class="player-queue-drawer-title">
            <span>再生待ちキュー</span>
            <span class="player-queue-count" id="player-queue-count">0 曲</span>
          </div>
          <button type="button" class="btn-queue-collapse" id="btn-player-queue-collapse" title="折りたたむ">▼ 折りたたむ</button>
          <button type="button" class="btn-mini" id="btn-player-queue-close" aria-label="閉じる">✕</button>
        </div>
        <div class="player-queue-list-wrap">
          <ul class="player-queue-list" id="player-queue-list"></ul>
        </div>
      </div>
    </section>
  `;
}

function collectRefs(root) {
  return {
    playerView: root.querySelector(".player-view"),
    dragHandleWrap: root.querySelector("#player-drag-handle-wrap"),
    ambientBg: root.querySelector("#player-ambient-bg"),
    dismissBtn: root.querySelector("#btn-player-dismiss"),
    playerMoreBtn: root.querySelector("#btn-player-more"),
    keyBadge: root.querySelector("#player-key-badge"),
    speedBadge: root.querySelector("#player-speed-badge"),
    art: root.querySelector("#player-art"),
    title: root.querySelector("#player-title"),
    artist: root.querySelector("#player-artist"),
    album: root.querySelector("#player-album"),
    seekBar: root.querySelector("#seek-bar"),
    seekPreviewTip: root.querySelector("#seek-preview-tip"),
    tCur: root.querySelector("#t-cur"),
    tDur: root.querySelector("#t-dur"),
    playBtn: root.querySelector("#btn-play"),
    prevBtn: root.querySelector("#btn-prev"),
    nextBtn: root.querySelector("#btn-next"),
    shuffleBtn: root.querySelector("#btn-shuffle"),
    repeatBtn: root.querySelector("#btn-repeat"),
    loveBtn: root.querySelector("#btn-love"),
    back15Btn: root.querySelector("#btn-back15"),
    fwd15Btn: root.querySelector("#btn-fwd15"),
    artWrap: root.querySelector("#player-art-wrap"),
    lyricsOverlay: root.querySelector("#player-lyrics-overlay"),
    lyricsLines: root.querySelector("#lyrics-lines"),
    lyricsToggle: root.querySelector("#btn-lyrics-toggle"),
    lyricsDismissBtn: root.querySelector("#btn-lyrics-dismiss"),
    lyricsBottomBtn: root.querySelector("#btn-lyrics-bottom"),
    sleepTimerBtn: root.querySelector("#btn-sleep-timer"),
    sleepTimerBadge: root.querySelector("#sleep-timer-badge"),
    sleepTimerLabel: root.querySelector("#sleep-timer-label"),
    queueToggleBtn: root.querySelector("#btn-queue-toggle"),
    queueDrawer: root.querySelector("#player-queue-drawer"),
    queueHeader: root.querySelector("#player-queue-header"),
    queueCollapseBtn: root.querySelector("#btn-player-queue-collapse"),
    queueCloseBtn: root.querySelector("#btn-player-queue-close"),
    queueCount: root.querySelector("#player-queue-count"),
    queueList: root.querySelector("#player-queue-list"),
    scrobbleFill: root.querySelector("#scrobble-fill"),
    scrobbleLabel: root.querySelector("#scrobble-label"),
    scrobbleFixBtn: root.querySelector("#btn-scrobble-fix"),
    modeLabel: root.querySelector("#playback-mode"),
    canvas: root.querySelector("#visualizer-canvas"),
    rmsBar: root.querySelector("#rms-bar"),
    peakBar: root.querySelector("#peak-bar"),
    rateSlider: root.querySelector("#rate-slider"),
    rateValue: root.querySelector("#rate-value"),
    rateQuickBtns: Array.from(root.querySelectorAll(".rate-quick .btn-mini")),
    pitchChk: root.querySelector("#pitch-chk"),
    infoToggle: root.querySelector("#btn-info-toggle"),
    infoBody: root.querySelector("#track-info-body"),
    appleBadgeWrap: root.querySelector("#apple-badge-wrap"),
    appleAudioBadge: root.querySelector("#apple-audio-badge"),
    flacboxSpecCard: root.querySelector("#flacbox-spec-card"),
    flacboxBadge: root.querySelector("#flacbox-badge"),
    flacboxQuality: root.querySelector("#flacbox-quality"),
    flacboxBitrate: root.querySelector("#flacbox-bitrate"),
    studioDrawer: root.querySelector("#player-studio-drawer"),
  };
}

let currentAmbientUrl = null;
const ambientCache = new Map();

/**
 * アートワーク画像から主要色を高速サンプリングし、動的アンビエント背景に適用する。
 * オフスクリーン Canvas (16x16px) を使用し、非同期かつ try-catch で安全にフォールバック。
 */
function updateAmbientColor(refs, artUrl) {
  if (!refs.ambientBg) return;
  if (!artUrl) {
    currentAmbientUrl = null;
    refs.ambientBg.style.removeProperty("--ambient-color-1");
    refs.ambientBg.style.removeProperty("--ambient-color-2");
    return;
  }
  if (currentAmbientUrl === artUrl) return;
  currentAmbientUrl = artUrl;

  if (ambientCache.has(artUrl)) {
    const { c1, c2 } = ambientCache.get(artUrl);
    refs.ambientBg.style.setProperty("--ambient-color-1", c1);
    refs.ambientBg.style.setProperty("--ambient-color-2", c2);
    return;
  }

  const img = new Image();
  img.crossOrigin = "anonymous";
  img.onload = () => {
    try {
      const cvs = document.createElement("canvas");
      cvs.width = 16;
      cvs.height = 16;
      const ctx = cvs.getContext("2d", { willReadFrequently: true });
      if (!ctx) return;
      ctx.drawImage(img, 0, 0, 16, 16);
      const data = ctx.getImageData(0, 0, 16, 16).data;
      let r = 0, g = 0, b = 0, count = 0;
      for (let i = 0; i < data.length; i += 4) {
        const pr = data[i], pg = data[i + 1], pb = data[i + 2];
        const lum = 0.299 * pr + 0.587 * pg + 0.114 * pb;
        if (lum > 20 && lum < 235) {
          r += pr; g += pg; b += pb; count++;
        }
      }
      if (count === 0) {
        for (let i = 0; i < data.length; i += 4) {
          r += data[i]; g += data[i + 1]; b += data[i + 2]; count++;
        }
      }
      r = Math.round(r / (count || 1));
      g = Math.round(g / (count || 1));
      b = Math.round(b / (count || 1));

      const c1 = `rgba(${r}, ${g}, ${b}, 0.50)`;
      const c2r = Math.min(255, Math.max(0, Math.round(r * 0.7 + b * 0.3)));
      const c2g = Math.min(255, Math.max(0, Math.round(g * 0.6 + r * 0.4)));
      const c2b = Math.min(255, Math.max(0, Math.round(b * 0.8 + 50)));
      const c2 = `rgba(${c2r}, ${c2g}, ${c2b}, 0.30)`;

      ambientCache.set(artUrl, { c1, c2 });
      if (currentAmbientUrl === artUrl && refs.ambientBg) {
        refs.ambientBg.style.setProperty("--ambient-color-1", c1);
        refs.ambientBg.style.setProperty("--ambient-color-2", c2);
      }
    } catch (e) {
      // CORS制約等のエラー時はデフォルトスタイルを安全に維持
    }
  };
  img.onerror = () => {};
  img.src = artUrl;
}

const audioPropsCache = new Map();

function fmtKHz(hz) {
  if (!hz) return "";
  return (hz / 1000).toFixed(hz % 1000 === 0 ? 0 : 1) + " kHz";
}

function fmtBitrate(kbps) {
  if (!kbps) return "";
  return (typeof kbps === "number" ? kbps.toLocaleString() : kbps) + " kbps";
}

function fmtChannels(n) {
  if (n === 1) return "モノラル (1ch)";
  if (n === 2) return "ステレオ (2ch)";
  return n ? `${n}ch` : "ステレオ";
}

async function updateAudioQualityDisplay(refs, t) {
  if (!refs.flacboxSpecCard || !refs.appleBadgeWrap) return;
  if (!t) {
    refs.flacboxSpecCard.hidden = true;
    refs.appleBadgeWrap.hidden = true;
    return;
  }

  const format = (t.format || "").toUpperCase() || "AUDIO";

  const renderBadge = (props) => {
    const codec = (props && props.codec) || format;
    const isLossless = format === "FLAC" || format === "ALAC" || format === "WAV" || codec === "FLAC" || codec === "ALAC";
    const isHiRes = isLossless && props && ((props.sampleRate && props.sampleRate > 48000) || (props.bitDepth && props.bitDepth > 16));

    // Apple Music スタイル オーディオバッジ (FLAC • Lossless • 16-bit / 44.1 kHz 等)
    const badgeParts = [format];
    if (isHiRes) {
      badgeParts.push("Hi-Res Lossless");
    } else if (isLossless) {
      badgeParts.push("Lossless");
    }
    if (props && props.bitDepth && props.sampleRate) {
      badgeParts.push(`${props.bitDepth}-bit / ${fmtKHz(props.sampleRate)}`);
    } else if (props && props.sampleRate) {
      if (!isLossless && props.bitrate) {
        badgeParts.push(fmtBitrate(props.bitrate));
      }
      badgeParts.push(fmtKHz(props.sampleRate));
    } else if (!isLossless && props && props.bitrate) {
      badgeParts.push(fmtBitrate(props.bitrate));
    }
    const appleText = badgeParts.join(" • ");
    if (refs.appleAudioBadge) refs.appleAudioBadge.textContent = appleText;
    if (refs.appleBadgeWrap) refs.appleBadgeWrap.hidden = false;

    // Flacbox スペックカード
    if (refs.flacboxBadge) refs.flacboxBadge.textContent = format;

    let qualityStr = "";
    if (props && (props.bitDepth || props.sampleRate)) {
      qualityStr = `${props.bitDepth ? props.bitDepth + "-bit / " : ""}${fmtKHz(props.sampleRate)}`;
    } else if (isLossless) {
      qualityStr = "Lossless Audio";
    } else {
      qualityStr = format;
    }
    if (refs.flacboxQuality) refs.flacboxQuality.textContent = qualityStr;

    let bitrateStr = "";
    const br = (props && props.bitrate) || (t.fileSize && t.duration > 0 ? Math.round((t.fileSize * 8) / t.duration / 1000) : null);
    const ch = props ? fmtChannels(props.channels) : "ステレオ";
    if (br) {
      bitrateStr = `${typeof br === "number" ? br.toLocaleString() : br} kbps • ${ch}`;
    } else {
      bitrateStr = `${ch}`;
    }
    if (refs.flacboxBitrate) refs.flacboxBitrate.textContent = bitrateStr;
    if (refs.flacboxSpecCard) refs.flacboxSpecCard.hidden = false;
  };

  // 即時反映（キャッシュまたは既存プロパティ）
  let ap = t.audioProps || audioPropsCache.get(t.id) || null;
  renderBadge(ap);

  // 未取得、またはビットレートが欠落している場合は Blob から再取得・算出して更新
  // ★ 未キャッシュの Google Drive 曲では全量ダウンロード (getBlob) を走らせて
  //    再生ストリーミング帯域を奪わないよう、キャッシュ済み曲のみに限定する
  const isDriveTrack = typeof t.id === "string" && t.id.startsWith("gd-");
  const canInspectBlob = !isDriveTrack || await hasCachedBlob(t.id).catch(() => false);
  if (canInspectBlob && (!ap || !ap.bitrate)) {
    try {
      const blob = await getBlob(t.id);
      if (blob && blob.size > 0) {
        const fileLike = new File([blob], t.originalName || (t.title || "audio") + "." + (t.format || ""), { type: t.mime || blob.type || "" });
        const meta = await extractMetadata(fileLike);
        let updatedProps = meta && meta.audioProps;
        if (!updatedProps && t.duration > 0) {
          updatedProps = {
            codec: (t.format || "AUDIO").toUpperCase(),
            sampleRate: null,
            bitrate: Math.round((blob.size * 8) / t.duration / 1000),
            channels: null,
            bitDepth: null,
            vbr: null,
          };
        } else if (updatedProps && !updatedProps.bitrate && t.duration > 0) {
          updatedProps = {
            ...updatedProps,
            bitrate: Math.round((blob.size * 8) / t.duration / 1000),
          };
        }

        if (updatedProps) {
          audioPropsCache.set(t.id, updatedProps);
          // トラック本体にも保存して次回以降 IDB から即座に読めるようにする
          updateTrack(t.id, { audioProps: updatedProps, fileSize: blob.size }).catch(() => {});
          if (appState.get().currentTrack?.id === t.id) {
            renderBadge(updatedProps);
          }
        }
      }
    } catch {}
  }
}

function updateUI(refs, s) {
  const t = s.currentTrack;
  if (!t) {
    refs._lastTrackVisualSig = "";
    refs._lastCurText = "";
    refs._lastDurText = "";
    refs._lastSeekVal = -1;
    refs.title.textContent = "再生中の曲はありません";
    refs.artist.textContent = "ライブラリから曲を選んでください";
    refs.artist.classList.remove("is-clickable");
    refs.artist.removeAttribute("title");
    refs.album.textContent = "";
    refs.album.classList.remove("is-clickable");
    refs.album.removeAttribute("title");
    refs.art.removeAttribute("src");
    refs.art.style.visibility = "hidden";
    refs.playBtn.classList.remove("is-playing");
    refs.playBtn.setAttribute("aria-label", "再生");
    refs.seekBar.value = 0;
    refs.seekBar.style.setProperty("--seek-pct", "0%");
    refs.tCur.textContent = "0:00";
    refs.tDur.textContent = "0:00";
    refs.scrobbleFill.style.width = "0%";
    refs.scrobbleLabel.textContent = "—";
    refs.loveBtn.classList.remove("is-active");
    if (refs.appleBadgeWrap) refs.appleBadgeWrap.hidden = true;
    if (refs.flacboxSpecCard) refs.flacboxSpecCard.hidden = true;
    if (refs.keyBadge) refs.keyBadge.style.display = "none";
    refs._lastQualityTrackId = null;
    updateAmbientColor(refs, null);
    // 曲が無くてもシャッフル/リピートの設定状態をアイコンに反映する
    // (下の再生モードラベルと整合させる。曲未選択で再生画面を開いた際の食い違い防止)
    refs.shuffleBtn.classList.toggle("is-active", !!s.shuffleMode);
    refs.repeatBtn.classList.toggle("is-active", s.repeatMode !== "none");
    refs.repeatBtn.classList.toggle("is-one", s.repeatMode === "one");
    // 曲が無くてもモード状態は反映しておく（ユーザの設定状態を見せる）
    if (refs.modeLabel) {
      const isModeActive = !!s.shuffleMode || s.repeatMode !== "none";
      refs.modeLabel.textContent = "再生モード: " + describePlaybackMode(s);
      refs.modeLabel.classList.toggle("is-active", isModeActive);
    }
    return;
  }

  const titleSig = `${t.id || ""}|${t.title || ""}|${t.memo || ""}`;
  if (refs.title.dataset.lastTitleSig !== titleSig) {
    refs.title.dataset.lastTitleSig = titleSig;
    if (t.memo) {
      refs.title.innerHTML = `<span class="track-title-text">${escapeHtml(t.title || "(無題)")}</span><span class="track-memo-badge" title="${escapeAttr(t.memo)}">${escapeHtml(t.memo)}</span>`;
    } else {
      refs.title.innerHTML = `<span class="track-title-text">${escapeHtml(t.title || "(無題)")}</span>`;
    }
  }

  // ★ 新曲の Track データのみから値を決定（前曲の state をフォールバック値にしない）
  const shift = (typeof t.keyShift === "number" && !isNaN(t.keyShift)) ? t.keyShift : 0;
  const artMarker = t.artworkDataUrl
    ? `d:${t.artworkDataUrl.length}:${t.artworkDataUrl.slice(-16)}`
    : `u:${t.artworkUrl || ""}:b:${t.artworkBlob ? (t.artworkBlob.size || 1) : 0}`;
  const visualSig = `${t.id || ""}|${t.artist || ""}|${t.albumArtist || ""}|${t.album || ""}|${shift}|${artMarker}|${(s.queue || []).length}`;

  if (refs._lastTrackVisualSig !== visualSig) {
    refs._lastTrackVisualSig = visualSig;
    if (refs.keyBadge) {
      if (shift !== 0) {
        refs.keyBadge.textContent = shift > 0 ? `♯${shift}` : `♭${Math.abs(shift)}`;
        refs.keyBadge.style.display = "inline-flex";
        refs.keyBadge.title = `キー変更中: ${shift > 0 ? "+" : ""}${shift} 半音（タップで調整）`;
      } else {
        refs.keyBadge.style.display = "none";
      }
    }
    const isPlaceholderArtist = !t.artist
      || t.artist === "(不明)"
      || t.artist === "(不明アーティスト)"
      || t.artist === "(Google Drive)";
    const displayArtist = (!isPlaceholderArtist ? t.artist : (t.albumArtist || t.artist || "(不明)"));
    const hasArtist = !!(displayArtist && displayArtist !== "(不明)" && displayArtist !== "(不明アーティスト)" && displayArtist !== "(Google Drive)");
    refs.artist.textContent = displayArtist;
    refs.artist.classList.toggle("is-clickable", hasArtist);
    if (hasArtist) {
      refs.artist.setAttribute("title", "タップでアーティスト詳細へ");
    } else {
      refs.artist.removeAttribute("title");
    }

    const displayAlbum = (t.album && t.album !== "(不明アルバム)") ? t.album : "";
    const hasAlbum = !!displayAlbum;
    refs.album.textContent = displayAlbum;
    refs.album.classList.toggle("is-clickable", hasAlbum);
    if (hasAlbum) {
      refs.album.setAttribute("title", "タップでアルバム詳細へ");
    } else {
      refs.album.removeAttribute("title");
    }

    // アートワーク URL は ID キャッシュ経由で取得（曲自身 ➔ キュー内の同一アルバム曲 ➔ デフォルトアイコン）
    const resolvedArt = getArtworkUrl(t) || resolveTrackArtworkFromQueue(t);
    const artUrl = resolvedArt ? toAbsoluteUrl(resolvedArt) : toAbsoluteUrl("icons/icon-512.png");
    if (artUrl) {
      if (refs.art.src !== artUrl) {
        refs.art.style.visibility = "visible";
        refs.art.src = artUrl;
      }
    } else {
      refs.art.removeAttribute("src");
      refs.art.style.visibility = "hidden";
    }

    // アートワーク色による動的アンビエントオーロラ背景の更新
    updateAmbientColor(refs, artUrl);
  }

  if (refs._lastQualityTrackId !== t.id) {
    refs._lastQualityTrackId = t.id;
    updateAudioQualityDisplay(refs, t);
  }

  // loading / playing 状態の厳密な整合
  const isLoading = !!(s.loadingTrackId && (!t || s.loadingTrackId === t.id));
  refs.playBtn.classList.toggle("is-loading", isLoading);
  // is-playing クラスで再生/一時停止アイコン(SVG)を CSS 側で出し分ける
  refs.playBtn.classList.toggle("is-playing", !!s.isPlaying && !isLoading);
  // aria-label も状態に追従させる (アイコンだけだとスクリーンリーダーに伝わらない)
  refs.playBtn.setAttribute("aria-label", isLoading ? "一時停止（読み込み中止）" : s.isPlaying ? "一時停止" : "再生");

  // 再生中/停止中でアートワークの拡大/縮小スプリング演出
  if (refs.artWrap) {
    refs.artWrap.classList.toggle("is-paused", !s.isPlaying || isLoading);
  }

  const dur = s.duration || 0;
  const cur = s.currentTime || 0;
  if (!isSeeking) {
    const curText = formatTime(cur);
    if (refs._lastCurText !== curText) {
      refs._lastCurText = curText;
      refs.tCur.textContent = curText;
    }
  }
  const remaining = Math.max(0, dur - cur);
  const durText = dur > 0
    ? (isTotalDurationMode() ? formatTime(dur) : `-${formatTime(remaining)}`)
    : "0:00";
  if (refs._lastDurText !== durText) {
    refs._lastDurText = durText;
    refs.tDur.textContent = durText;
  }
  if (!isSeeking && document.activeElement !== refs.seekBar) {
    // duration 未確定(0)の曲では前曲のスライダ位置が視覚的に残らないよう 0 にリセットする
    //   (duration 確定後は通常どおり経過比率を反映)。
    const val = dur > 0 ? Math.floor((cur / dur) * 1000) : 0;
    if (refs._lastSeekVal !== val) {
      refs._lastSeekVal = val;
      refs.seekBar.value = val;
      refs.seekBar.style.setProperty("--seek-pct", `${Math.max(0, Math.min(100, val / 10))}%`);
    }
  }

  refs.scrobbleFill.style.width = `${Math.round((s.scrobbleProgress || 0) * 100)}%`;
  if (s.scrobbleProgress >= 1) {
    // 進捗 1 達成。実際の送信結果（scrobbleResult）に応じて表示を切り替える。
    //   "sent"    : Last.fm へ送信成功 (accepted)
    //   "ignored" : リクエストは成功したが Last.fm が拒否 (古い timestamp 等)
    //   "queued"  : オフライン等で送信失敗 → キューに登録（オンライン復帰で自動送信）
    //   "failed"  : 送信もキュー保存も失敗（IDB エラー等）
    //   "skipped" : 未認証 or 設定で無効化
    //   "sending" / "none": 結果未確定（送信中）
    if (refs.scrobbleFixBtn) refs.scrobbleFixBtn.style.display = "none";
    switch (s.scrobbleResult) {
      case "queued":
        refs.scrobbleLabel.textContent = "スクロブルをキューに登録（オンライン復帰で送信）";
        break;
      case "failed":
        refs.scrobbleLabel.textContent = "スクロブル送信失敗";
        break;
      case "skipped":
        refs.scrobbleLabel.textContent = "スクロブル無効（設定または未認証）";
        break;
      case "sent":
        refs.scrobbleLabel.textContent = "スクロブル送信済";
        break;
      case "ignored":
        refs.scrobbleLabel.textContent = s.scrobbleReason
          ? `Last.fm 拒否: ${s.scrobbleReason}`
          : "Last.fm に拒否されました (アーティスト名確認)";
        if (refs.scrobbleFixBtn) refs.scrobbleFixBtn.style.display = "inline-flex";
        if (refs.studioDrawer && !refs.studioDrawer.open) refs.studioDrawer.open = true;
        break;
      case "auth_error":
        refs.scrobbleLabel.textContent = s.scrobbleReason
          ? `Last.fm 認証エラー (${s.scrobbleReason})`
          : "Last.fm 認証エラー（設定画面で再認証してください）";
        break;
      default:
        // "sending" もしくは未確定: 送信処理は走ったが結果がまだ届いていない
        refs.scrobbleLabel.textContent = "スクロブル送信中…";
        break;
    }
  } else {
    if (refs.scrobbleFixBtn) refs.scrobbleFixBtn.style.display = "none";
    if (s.authState === "authenticated") {
      refs.scrobbleLabel.textContent = `スクロブル進捗 ${Math.round((s.scrobbleProgress || 0) * 100)}%`;
    } else {
      refs.scrobbleLabel.textContent = "Last.fm 未認証（スクロブル無効）";
    }
  }

  refs.shuffleBtn.classList.toggle("is-active", !!s.shuffleMode);
  refs.repeatBtn.classList.toggle("is-active", s.repeatMode !== "none");
  // is-one クラスで repeat / repeat-one アイコン(SVG)を CSS 側で出し分ける
  refs.repeatBtn.classList.toggle("is-one", s.repeatMode === "one");
  // Love は is-active でハート塗り(塗り/輪郭)を CSS 側で切り替える
  refs.loveBtn.classList.toggle("is-active", !!t.loved);
  refs.loveBtn.setAttribute("aria-label", t.loved ? "Love 解除" : "Love");

  // 再生モード表示の更新（5 パターン）
  if (refs.modeLabel) {
    const isModeActive = !!s.shuffleMode || s.repeatMode !== "none";
    refs.modeLabel.textContent = "再生モード: " + describePlaybackMode(s);
    refs.modeLabel.classList.toggle("is-active", isModeActive);
  }
}

/**
 * 現在の shuffleMode / repeatMode の組から、ユーザ表示用の日本語文言を返す。
 *
 *   shuffle=false, repeat=none → "なし"
 *   shuffle=true,  repeat=none → "シャッフル"
 *   shuffle=false, repeat=all  → "キューリピート"
 *   shuffle=false, repeat=one  → "単曲リピート"
 *   shuffle=true,  repeat=all  → "シャッフル＋キューリピート"
 *
 * （shuffle=true + repeat=one は audio-engine 側で排他化済みなので発生しない）
 */
function describePlaybackMode(s) {
  const sh = !!s.shuffleMode;
  const r = s.repeatMode;
  if (sh && r === "all") return "シャッフル＋キューリピート";
  if (sh) return "シャッフル";
  if (r === "all") return "キューリピート";
  if (r === "one") return "単曲リピート";
  return "なし";
}

/* ============ 「曲の情報」 動的パース & 描画 ============ */

/**
 * 現在再生中の曲の Blob を取り出してパースし、 ファイル情報・音声プロパティ・メタを表示。
 *   - 永続化はしない (track にも DB にも書き戻さない)
 *   - 取得できない項目は「—」表示
 *   - await 中に曲が変わったら描画を中断 (stale な情報を表示しない)
 */
async function loadTrackInfo(refs, isAlive = () => true) {
  if (!refs.infoBody) return;
  const t = appState.get().currentTrack;
  if (!t) {
    refs.infoBody.innerHTML = `<div class="empty-state" style="padding:8px;">再生中の曲がありません</div>`;
    return;
  }
  refs.infoBody.innerHTML = `<div class="skeleton skeleton-line" style="width:80%;height:14px;margin:6px 0;"></div>`;
  try {
    const blob = await getBlob(t.id);
    // await 中にビューが unmount されていたら detached DOM への書き込みを避ける
    // (decodeUnsub と同じ alive ガード。GC 遅延・無駄描画の防止)。
    if (!isAlive()) return;
    // getBlob の await 中に曲が変わっていたら、この描画は破棄 (新しい曲の
    // loadTrackInfo が別途走る)。stale な情報を一瞬表示するのを防ぐ。
    if (appState.get().currentTrack?.id !== t.id) return;
    if (!blob) {
      refs.infoBody.innerHTML = `<div class="empty-state" style="padding:8px;">ファイルが見つかりませんでした</div>`;
      return;
    }
    // 一時 File 風オブジェクトを作って extractMetadata へ
    const fileLike = new File([blob], t.originalName || (t.title || "audio") + "." + (t.format || ""), { type: t.mime || blob.type || "" });
    const meta = await extractMetadata(fileLike);
    // unmount 後は detached DOM へ書かない / 曲変更時も破棄
    if (!isAlive()) return;
    // extractMetadata の await 中の曲変更も同様にチェック
    if (appState.get().currentTrack?.id !== t.id) return;
    if (!refs.infoBody) return;
    refs.infoBody.innerHTML = renderTrackInfo(t, meta);
    const normBtn = refs.infoBody.querySelector("#btn-player-normalize");
    if (normBtn) {
      normBtn.addEventListener("click", () => {
        openNormalizeModal(t, () => {
          if (isAlive()) loadTrackInfo(refs, isAlive);
        });
      });
    }
    const editBtn = refs.infoBody.querySelector("#btn-player-edit-meta");
    if (editBtn) {
      editBtn.addEventListener("click", () => {
        editTrackMetadata(t, () => {
          if (isAlive()) loadTrackInfo(refs, isAlive);
        });
      });
    }
  } catch (e) {
    if (!isAlive()) return;
    // await 中に曲が変わっていたら、この(旧曲の)エラー描画で新曲の情報を上書きしない
    //   (成功パス 680/691 と対称)。
    if (appState.get().currentTrack?.id !== t.id) return;
    if (!refs.infoBody) return;
    refs.infoBody.innerHTML = `<div class="empty-state" style="padding:8px;">情報の取得に失敗: ${escapeHtml(e.message || String(e))}</div>`;
  }
}

function renderTrackInfo(track, meta) {
  const dash = "—";
  const fmt = (v) => (v === null || v === undefined || v === "") ? dash : String(v);
  const fmtKHz = (hz) => hz ? (hz / 1000).toFixed(hz % 1000 === 0 ? 0 : 1) + " kHz" : dash;
  const fmtBitrate = (kbps) => kbps ? kbps + " kbps" : dash;
  const fmtChannels = (n) => n === 1 ? "モノラル (1ch)" : n === 2 ? "ステレオ (2ch)" : n ? `${n} ch` : dash;
  const fmtBitDepth = (bd) => bd ? bd + " bit" : dash;
  const fmtBytes = (n) => {
    if (!n) return dash;
    const units = ["B", "KB", "MB", "GB"];
    let v = n, i = 0;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return `${v.toFixed(v < 10 && i > 0 ? 1 : 0)} ${units[i]}`;
  };
  const ap = meta.audioProps || {};
  const fmtVbr = ap.vbr === true ? "VBR" : ap.vbr === false ? "CBR" : dash;

  const rowsFile = [
    ["ファイル名", fmt(track.originalName)],
    ["形式", fmt((meta.format || track.format || "").toUpperCase())],
    ["MIMEタイプ", fmt(meta.mime || track.mime)],
    ["ファイルサイズ", fmtBytes(track.fileSize)],
  ];
  const rowsAudio = [
    ["コーデック", fmt(ap.codec)],
    ["サンプリングレート", fmtKHz(ap.sampleRate)],
    ["ビットレート", fmtBitrate(ap.bitrate)],
    ["チャンネル", fmtChannels(ap.channels)],
    ["ビット深度", fmtBitDepth(ap.bitDepth)],
    ["VBR / CBR", fmtVbr],
    ["再生時間", meta.duration ? formatDuration(meta.duration) : dash],
  ];
  const rowsMeta = [
    ["タイトル", fmt(track.title || meta.title)],
    ["アーティスト", fmt(track.artist || meta.artist)],
    ["アルバム", fmt(track.album || meta.album)],
    ["アルバムアーティスト", fmt(track.albumArtist || meta.albumArtist)],
    ["作曲者", fmt(track.composer || meta.composer)],
    ["年", fmt(track.year || meta.year)],
    ["ジャンル", fmt(track.genre || meta.genre)],
    ["トラック番号", fmt(track.trackNo || meta.trackNo)],
    ["ディスク番号", fmt(track.discNo || meta.discNo)],
    ["BPM", fmt(track.bpm || meta.bpm)],
  ];

  const renderSection = (title, rows) => `
    <div class="info-section">
      <h4>${escapeHtml(title)}</h4>
      <table class="info-table">
        ${rows.map(([k, v]) => `<tr><th>${escapeHtml(k)}</th><td>${escapeHtml(v)}</td></tr>`).join("")}
      </table>
    </div>
  `;
  const editBtnHtml = `
    <div style="margin-top: 12px; display: flex; flex-direction: column; gap: 8px;">
      <button class="btn" id="btn-player-normalize" style="width: 100%; min-height: 38px; display: inline-flex; align-items: center; justify-content: center; gap: 6px;">🔊 音量ノーマライズ…</button>
      <button class="btn primary" id="btn-player-edit-meta" style="width: 100%; min-height: 38px;">✏ メタデータを編集</button>
    </div>
  `;
  return renderSection("ファイル情報", rowsFile)
       + renderSection("音声プロパティ", rowsAudio)
       + renderSection("メタデータ", rowsMeta)
       + editBtnHtml;
}

// escapeHtml は components.escapeHtml と完全に同じ実装だったので統一
// (escapeAttr も同様。export は components.js に集約済み)

function formatDuration(sec) {
  if (!sec || !isFinite(sec)) return "—";
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2,"0")}:${String(ss).padStart(2,"0")}`;
  return `${m}:${String(ss).padStart(2,"0")}`;
}

function formatKeyShort(shift) {
  if (!shift) return "±0";
  return shift > 0 ? `♯${shift}` : `♭${Math.abs(shift)}`;
}

function formatKeyLong(shift) {
  if (!shift) return "原曲キー (±0)";
  return shift > 0 ? `♯${shift} (${shift}半音上げ)` : `♭${Math.abs(shift)} (${Math.abs(shift)}半音下げ)`;
}

/**
 * 再生画面・三点リーダーから開く「曲メニュー・サウンド設定（キーチェンジ）」モーダル
 * @param {object} [targetTrack]
 */
export function openPlayerSoundModal(targetTrack) {
  const currentTrack = targetTrack || appState.get().currentTrack;
  if (!currentTrack) {
    toast("曲が選択されていません", "info");
    return;
  }

  // ★ 新曲の Track データのみから値を決定（前曲の state をフォールバック値にしない）
  let currentShift = (typeof currentTrack.keyShift === "number" && !isNaN(currentTrack.keyShift)) ? currentTrack.keyShift : 0;
  const artUrl = getArtworkUrl(currentTrack) || "./icons/icon-192.png";

  const body = document.createElement("div");
  body.className = "player-sound-modal-body";
  body.innerHTML = `
    <div style="display: flex; align-items: center; gap: 12px; margin-bottom: 16px; padding-bottom: 12px; border-bottom: 1px solid var(--border);">
      <div style="width: 44px; height: 44px; border-radius: 6px; overflow: hidden; background: rgba(255,255,255,0.06); flex-shrink: 0;">
        <img src="${escapeAttr(artUrl)}" alt="" style="width: 100%; height: 100%; object-fit: cover;" data-img-fallback="icon" />
      </div>
      <div style="flex: 1; min-width: 0;">
        <div style="font-weight: 600; font-size: 13px; color: var(--fg); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">
          ${escapeHtml(currentTrack.title || "(無題)")}
        </div>
        <div style="font-size: 11px; color: var(--fg-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">
          ${escapeHtml(currentTrack.artist || "(不明アーティスト)")}
        </div>
      </div>
    </div>

    <!-- キーチェンジ セクション -->
    <div style="background: rgba(255,255,255,0.03); border: 1px solid var(--border); border-radius: 10px; padding: 14px; margin-bottom: 14px;">
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px;">
        <span style="font-weight: 600; font-size: 12px; color: var(--accent); display: flex; align-items: center; gap: 6px;">
          <span>🎵 キーチェンジ (音程変更)</span>
        </span>
        <span id="sound-modal-key-pill" style="font-size: 11px; padding: 2px 8px; border-radius: 10px; font-weight: 600;"></span>
      </div>

      <div style="display: flex; align-items: center; justify-content: center; gap: 14px; margin: 14px 0;">
        <button type="button" class="btn" id="btn-sound-modal-key-down" aria-label="キーを半音下げる" style="width: 52px; height: 44px; font-size: 20px; font-weight: bold; border-radius: 8px;">♭</button>
        <div style="min-width: 100px; text-align: center;">
          <div id="sound-modal-key-short" style="font-size: 24px; font-weight: 700;"></div>
          <div id="sound-modal-key-sub" style="font-size: 10px; color: var(--fg-muted); margin-top: 2px;"></div>
        </div>
        <button type="button" class="btn" id="btn-sound-modal-key-up" aria-label="キーを半音上げる" style="width: 52px; height: 44px; font-size: 20px; font-weight: bold; border-radius: 8px;">♯</button>
      </div>

      <div style="display: flex; justify-content: space-between; align-items: center; margin-top: 10px; gap: 8px; flex-wrap: wrap;">
        <button type="button" class="btn" id="btn-sound-modal-key-reset" style="font-size: 11px; padding: 5px 12px; border-radius: 6px;">
          ↺ 原曲キーに戻す (±0)
        </button>
        <div style="font-size: 10px; color: var(--fg-muted);">
          ✓ この曲のキーとして自動固定保存
        </div>
      </div>
    </div>

    <!-- クイック操作ボタン -->
    <div style="display: flex; flex-direction: column; gap: 8px;">
      <button type="button" class="btn" id="btn-sound-modal-edit-meta" style="justify-content: flex-start; padding: 9px 12px; font-size: 12px; width: 100%; border-radius: 8px;">
        ✏️ 曲のメタデータ編集…
      </button>
      <button type="button" class="btn" id="btn-sound-modal-normalize" style="justify-content: flex-start; padding: 9px 12px; font-size: 12px; width: 100%; border-radius: 8px;">
        🔊 音量ノーマライズ調整…
      </button>
    </div>
  `;

  const keyPillEl = body.querySelector("#sound-modal-key-pill");
  const keyShortEl = body.querySelector("#sound-modal-key-short");
  const keySubEl = body.querySelector("#sound-modal-key-sub");
  const keyResetBtn = body.querySelector("#btn-sound-modal-key-reset");

  const renderContent = () => {
    if (keyPillEl) {
      keyPillEl.textContent = formatKeyLong(currentShift);
      keyPillEl.style.background = currentShift !== 0 ? "var(--accent-soft)" : "rgba(255,255,255,0.06)";
      keyPillEl.style.color = currentShift !== 0 ? "var(--accent)" : "var(--fg-muted)";
    }
    if (keyShortEl) {
      keyShortEl.textContent = formatKeyShort(currentShift);
      keyShortEl.style.color = currentShift !== 0 ? "var(--accent)" : "var(--fg)";
    }
    if (keySubEl) {
      keySubEl.textContent = currentShift === 0 ? "原曲キー (バイパス)" : (currentShift > 0 ? `+${currentShift} 半音` : `${currentShift} 半音`);
    }
    if (keyResetBtn) {
      keyResetBtn.disabled = currentShift === 0;
    }
  };

  const applyModalKeyShift = (nextShift) => {
    currentShift = nextShift;
    currentTrack.keyShift = currentShift;
    const cur = appState.get().currentTrack;
    if (cur && cur.id === currentTrack.id) {
      setKeyShift(currentShift);
      appState.set({ currentTrack: { ...cur, keyShift: currentShift } });
    }
    updateTrack(currentTrack.id, { keyShift: currentShift }).catch(() => {});
    renderContent();
  };

  body.querySelector("#btn-sound-modal-key-down")?.addEventListener("click", () => {
    if (currentShift > -12) {
      applyModalKeyShift(currentShift - 1);
    }
  });

  body.querySelector("#btn-sound-modal-key-up")?.addEventListener("click", () => {
    if (currentShift < 12) {
      applyModalKeyShift(currentShift + 1);
    }
  });

  keyResetBtn?.addEventListener("click", () => {
    applyModalKeyShift(0);
    toast("原曲キーに戻しました", "ok");
  });

  body.querySelector("#btn-sound-modal-edit-meta")?.addEventListener("click", () => {
    closeActiveModalSync();
    editTrackMetadata(currentTrack, (updated) => {
      if (updated) {
        toast("メタデータを更新しました", "ok");
      }
    }, { trackList: getQueue() });
  });

  body.querySelector("#btn-sound-modal-normalize")?.addEventListener("click", () => {
    closeActiveModalSync();
    openNormalizeModal(currentTrack);
  });

  renderContent();

  openModal({
    title: "曲メニュー・サウンド設定",
    body,
    actions: [
      { label: "閉じる", onClick: () => {} },
    ],
  });
}
