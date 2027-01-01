/**
 * ホーム画面
 *
 * 再生履歴と追加日時から、クイック再開 / 最近よく聴く曲 /
 * あなたへのおすすめ / 最近追加したアルバム を出す。
 * 構成は Aurallis Core for Android の HOME を参考にした。
 */

import { getAllTracksCached, getLibraryCacheVersion } from "../store/library-db.js";
import { setQueueAndPlay } from "../player/audio-engine.js";
import { toast, escapeHtml, escapeAttr } from "./components.js";
import { go } from "../router.js";
import { getFastArtworkUrl as getArtworkUrl } from "./artwork-cache.js";
import { getCachedAlbums } from "../metadata/album-util.js";

let queues = {};
let albums = [];

function badgeHtml(t) {
  const hires = (t.sampleRate && t.sampleRate > 48000) || (t.bitDepth && t.bitDepth > 16);
  if (hires) return `<span class="home-badge">Hi-Res</span>`;
  const fmt = String(t.format || "").toUpperCase();
  if (fmt === "FLAC" || fmt === "WAV") return `<span class="home-badge">${fmt}</span>`;
  return "";
}

function artHtml(t, cls) {
  const url = getArtworkUrl(t);
  return url
    ? `<img class="${cls}" src="${escapeAttr(url)}" alt="" loading="lazy" decoding="async" data-img-fallback="placeholder" data-fallback-class="${cls} home-art-placeholder" data-fallback-text="♪" />`
    : `<div class="${cls} home-art-placeholder">♪</div>`;
}

function sectionHead(title, section, playLabel) {
  return `
    <div class="home-section-head">
      <h2 class="home-section-title">${title}</h2>
      ${section ? `<button type="button" class="home-play-all" data-play-all="${section}">▶ ${playLabel || "すべて再生"}</button>` : ""}
    </div>`;
}

function render(tracks) {
  const playable = tracks.filter((t) => t.enabled !== false);
  if (playable.length === 0) {
    return `
      <div class="home-page">
        <h1 class="home-page-title">ホーム</h1>
        <div class="empty-state">まだ曲がありません。ライブラリから追加してください。</div>
      </div>`;
  }

  const byLastPlayed = playable.filter((t) => t.lastPlayedAt > 0)
    .sort((a, b) => b.lastPlayedAt - a.lastPlayedAt);
  const recent = byLastPlayed.slice(0, 6);
  const frequent = playable.filter((t) => t.playCount > 0)
    .sort((a, b) => (b.playCount - a.playCount) || (b.lastPlayedAt - a.lastPlayedAt))
    .slice(0, 9);
  // おすすめ: お気に入りと、しばらく聴いていない曲を混ぜる
  const loved = playable.filter((t) => t.loved)
    .sort((a, b) => b.lastPlayedAt - a.lastPlayedAt);
  const rediscover = byLastPlayed.slice(-12).reverse();
  const seen = new Set();
  const recommend = [];
  for (const t of [...loved, ...rediscover]) {
    if (seen.has(t.id)) continue;
    seen.add(t.id);
    recommend.push(t);
    if (recommend.length >= 12) break;
  }
  albums = getCachedAlbums(tracks, getLibraryCacheVersion()).slice()
    .sort((a, b) => Math.max(0, ...b.tracks.map((t) => t.addedAt || 0))
      - Math.max(0, ...a.tracks.map((t) => t.addedAt || 0)))
    .slice(0, 12);

  queues = { recent: byLastPlayed.slice(0, 12), frequent, recommend };

  const quick = recent.length === 0 ? "" : `
    <section class="home-section">
      ${sectionHead("クイック再開")}
      <div class="home-quick-grid">${recent.map((t) => `
        <button type="button" class="home-quick-card" data-section="recent" data-track-id="${escapeAttr(t.id)}">
          ${artHtml(t, "home-quick-art")}
          <span class="home-quick-text">
            <span class="home-quick-title">${escapeHtml(t.title || "無題")}</span>
            <span class="home-quick-artist">${escapeHtml(t.artist || "")}</span>
          </span>
        </button>`).join("")}</div>
    </section>`;

  const frequentSection = frequent.length === 0 ? "" : `
    <section class="home-section">
      ${sectionHead("最近よく聴く曲", "frequent")}
      <div class="home-list-card">${frequent.map((t) => `
        <button type="button" class="home-list-row" data-section="frequent" data-track-id="${escapeAttr(t.id)}">
          ${artHtml(t, "home-list-art")}
          <span class="home-list-text">
            <span class="home-list-title">${escapeHtml(t.title || "無題")}</span>
            <span class="home-list-artist">${escapeHtml(t.artist || "")}</span>
          </span>
          <span class="home-list-meta">${badgeHtml(t)}<span class="home-play-count">${t.playCount}回</span></span>
        </button>`).join("")}</div>
    </section>`;

  const recommendSection = recommend.length === 0 ? "" : `
    <section class="home-section">
      ${sectionHead("あなたへのおすすめ", "recommend", "ミックスを再生")}
      <div class="home-scroll-row">${recommend.map((t) => `
        <button type="button" class="home-track-card" data-section="recommend" data-track-id="${escapeAttr(t.id)}">
          <span class="home-track-art-wrap">${artHtml(t, "home-track-art")}${badgeHtml(t)}</span>
          <span class="home-track-title">${escapeHtml(t.title || "無題")}</span>
          <span class="home-track-artist">${escapeHtml(t.artist || "")}</span>
        </button>`).join("")}</div>
    </section>`;

  const albumSection = albums.length === 0 ? "" : `
    <section class="home-section">
      ${sectionHead("最近追加したアルバム")}
      <div class="home-scroll-row home-album-row">${albums.map((a) => `
        <div class="album-card" data-key="${escapeAttr(a.key)}" role="button" tabindex="0">
          <div class="album-card-art-wrap">
            ${a.artworkTrack ? artHtml(a.artworkTrack, "album-card-art") : `<div class="album-card-art album-card-placeholder">♪</div>`}
            <button type="button" class="album-quick-play-btn" aria-label="このアルバムを再生">▶</button>
          </div>
          <div class="album-card-info">
            <div class="album-card-title">${escapeHtml(a.title)}</div>
            <div class="album-card-artist">${escapeHtml(a.albumArtist)}</div>
            <div class="album-card-meta">${a.trackCount}曲</div>
          </div>
        </div>`).join("")}</div>
    </section>`;

  return `
    <div class="home-page">
      <h1 class="home-page-title">ホーム</h1>
      ${quick}${frequentSection}${recommendSection}${albumSection}
    </div>`;
}

export async function mount(root) {
  const tracks = await getAllTracksCached();
  root.innerHTML = render(tracks);

  const onClick = (e) => {
    const playAll = e.target.closest("[data-play-all]");
    if (playAll) {
      const queue = queues[playAll.dataset.playAll] || [];
      if (queue.length > 0) setQueueAndPlay(queue, 0);
      return;
    }
    const quickPlay = e.target.closest(".album-quick-play-btn");
    if (quickPlay) {
      e.stopPropagation();
      const key = quickPlay.closest(".album-card")?.dataset?.key;
      const alb = albums.find((a) => a.key === key);
      const playable = (alb?.tracks || []).filter((t) => t.enabled !== false);
      if (playable.length > 0) setQueueAndPlay(playable, 0);
      else toast("再生可能な曲がありません", "info");
      return;
    }
    const card = e.target.closest("[data-section][data-track-id]");
    if (card) {
      const queue = queues[card.dataset.section] || [];
      const idx = queue.findIndex((t) => t.id === card.dataset.trackId);
      if (idx >= 0) setQueueAndPlay(queue, idx);
      return;
    }
    const albumCard = e.target.closest(".album-card");
    if (albumCard && albumCard.dataset.key) {
      go("album", { key: albumCard.dataset.key });
    }
  };
  root.addEventListener("click", onClick);
  return () => root.removeEventListener("click", onClick);
}
