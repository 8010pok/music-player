/**
 * ホーム画面 (Apple Music & Frosted Jewel-Case Edition)
 *
 * - トップピック: 半透明アクリル・ジュエルケース＆ホログラフィックCD演出付きヒーローカルーセル
 * - ステーション & ミックス: シャッフル / お気に入り / 再発見 / ロスレス のワンタップ再生
 * - クイック再開: 再生中イコライザー連動の 2×3 ガラスグリッド
 * - 最近よく聴く曲: Apple Music 風 3段横スナップ・シェルフ
 * - 最近追加したアルバム / よく聴くアーティスト / プレイリスト / ディスカバリー
 * - ライブラリ概要 & Last.fm リスニング統計への導線
 */

import { getAllTracksCached, getLibraryCacheVersion, getAllPlaylists } from "../store/library-db.js";
import { setQueueAndPlay, setShuffleMode, togglePlay, prewarmTracks } from "../player/audio-engine.js";
import { openDriveImportModal } from "../gdrive/drive-service.js";
import { appState } from "../state.js";
import { toast, escapeHtml, escapeAttr } from "./components.js";
import { go } from "../router.js";
import { getFastArtworkUrl as getArtworkUrl } from "./artwork-cache.js";
import { getCachedAlbums } from "../metadata/album-util.js";
import { getCachedArtists } from "../metadata/artist-util.js";

const HERO_THEMES = ["coral", "azure", "amber", "mint", "rose"];

const SVG_PLAY = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>';
const SVG_SHUFFLE = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M10.59 9.17 5.41 4 4 5.41l5.17 5.17 1.42-1.41zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.46 20 9.5V4h-5.5zm.33 9.41-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04-3.13-3.13z"/></svg>';
const SVG_SEARCH = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M15.5 14h-.79l-.28-.27A6.471 6.471 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/></svg>';
const SVG_STATS = '<svg class="ic" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 9.2h3V19H5zM10.6 5h2.8v14h-2.8zm5.6 8H19v6h-2.8z"/></svg>';

function greetingText() {
  const h = new Date().getHours();
  if (h >= 5 && h < 11) return "おはようございます";
  if (h >= 11 && h < 17) return "こんにちは";
  if (h >= 17 && h < 23) return "こんばんは";
  return "深夜のリスニング";
}

function isLosslessTrack(t) {
  if (!t) return false;
  const fmt = String(t.format || "").toUpperCase();
  if (fmt === "FLAC" || fmt === "WAV" || fmt === "ALAC") return true;
  const codec = String(t.audioProps?.codec || "").toUpperCase();
  return codec === "FLAC" || codec === "ALAC" || codec === "WAV";
}

function badgeHtml(t) {
  const sr = t.sampleRate || t.audioProps?.sampleRate || 0;
  const bd = t.bitDepth || t.audioProps?.bitDepth || 0;
  if (sr > 48000 || bd > 16) return `<span class="home-badge is-hires">Hi-Res</span>`;
  const fmt = String(t.format || "").toUpperCase();
  if (fmt === "FLAC" || fmt === "WAV" || fmt === "ALAC") {
    return `<span class="home-badge">${escapeHtml(fmt)}</span>`;
  }
  return "";
}

function displayArtistOf(t) {
  const a = String(t?.artist || "").trim();
  if (a && a !== "(不明)" && a !== "(不明アーティスト)" && a !== "(Google Drive)") return a;
  const aa = String(t?.albumArtist || "").trim();
  if (aa && aa !== "(不明)" && aa !== "(不明アーティスト)" && aa !== "(Google Drive)") return aa;
  return a || "";
}

function shuffleCopy(arr, limit = arr.length) {
  const out = arr.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = out[i];
    out[i] = out[j];
    out[j] = tmp;
  }
  return out.slice(0, limit);
}

function artHtml(t, cls, fallbackChar = "♪") {
  const url = t ? getArtworkUrl(t) : null;
  return url
    ? `<img class="${cls}" src="${escapeAttr(url)}" alt="" loading="lazy" decoding="async" data-img-fallback="placeholder" data-fallback-class="${cls} home-art-placeholder" data-fallback-text="${escapeAttr(fallbackChar)}" />`
    : `<div class="${cls} home-art-placeholder">${escapeHtml(fallbackChar)}</div>`;
}

function eqOverlayHtml() {
  return `<span class="home-now-eq" aria-hidden="true"><i class="home-eq-b"></i><i class="home-eq-b"></i><i class="home-eq-b"></i></span>`;
}

function sectionHead(title, { subtitle = "", section = "", playLabel = "", navAction = "", navLabel = "" } = {}) {
  return `
    <div class="home-section-head">
      <div class="home-section-titles">
        <h2 class="home-section-title">${escapeHtml(title)}</h2>
        ${subtitle ? `<p class="home-section-sub">${escapeHtml(subtitle)}</p>` : ""}
      </div>
      <div class="home-section-actions">
        ${section ? `<button type="button" class="home-play-all" data-play-all="${escapeAttr(section)}">${SVG_PLAY}<span>${escapeHtml(playLabel || "すべて再生")}</span></button>` : ""}
        ${navAction ? `<button type="button" class="home-more-link" data-home-nav="${escapeAttr(navAction)}">${escapeHtml(navLabel || "すべて表示")} ›</button>` : ""}
      </div>
    </div>`;
}

function buildPlaylistMosaicHtml(pl, tracksById) {
  const ids = Array.isArray(pl.trackIds) ? pl.trackIds : [];
  const urls = [];
  const seen = new Set();
  for (const id of ids) {
    const t = tracksById.get(id);
    if (!t) continue;
    const u = getArtworkUrl(t);
    if (u && !seen.has(u)) {
      seen.add(u);
      urls.push(u);
      if (urls.length >= 4) break;
    }
  }
  if (urls.length >= 4) {
    return `<div class="home-pl-art home-pl-mosaic">${urls.map((u) => `<img src="${escapeAttr(u)}" alt="" loading="lazy" decoding="async" data-img-fallback="icon" />`).join("")}</div>`;
  }
  if (urls.length >= 1) {
    return `<div class="home-pl-art"><img src="${escapeAttr(urls[0])}" alt="" loading="lazy" decoding="async" data-img-fallback="icon" /></div>`;
  }
  return `<div class="home-pl-art home-art-placeholder">♪</div>`;
}

function formatListeningHours(totalSec) {
  if (!totalSec || totalSec < 60) return "0分";
  const hrs = totalSec / 3600;
  if (hrs >= 10) return `${Math.round(hrs)}時間`;
  if (hrs >= 1) return `${hrs.toFixed(1)}時間`;
  return `${Math.max(1, Math.round(totalSec / 60))}分`;
}

function buildHomeModel(tracks, playlists) {
  const playable = tracks.filter((t) => t.enabled !== false);
  const tracksById = new Map(tracks.map((t) => [t.id, t]));
  const cacheVer = getLibraryCacheVersion();

  const allAlbums = getCachedAlbums(tracks, cacheVer).slice();
  const allArtists = getCachedArtists(tracks, cacheVer).slice();

  const byLastPlayed = playable
    .filter((t) => (t.lastPlayedAt || 0) > 0)
    .sort((a, b) => (b.lastPlayedAt || 0) - (a.lastPlayedAt || 0));

  const byAdded = playable
    .slice()
    .sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));

  // クイック再開: 最近再生した曲を優先し、足りない場合は新着曲で最大6件まで補完
  const quickSeen = new Set();
  const quickTracks = [];
  for (const t of [...byLastPlayed, ...byAdded]) {
    if (quickSeen.has(t.id)) continue;
    quickSeen.add(t.id);
    quickTracks.push(t);
    if (quickTracks.length >= 6) break;
  }

  // 最近よく聴く曲: 再生回数順 (最大12件 -> 3段×4列スナップ)
  const frequentPlayed = playable
    .filter((t) => (t.playCount || 0) > 0)
    .sort((a, b) => ((b.playCount || 0) - (a.playCount || 0)) || ((b.lastPlayedAt || 0) - (a.lastPlayedAt || 0)));
  const frequent = frequentPlayed.slice(0, 12);

  // お気に入り
  const loved = playable
    .filter((t) => !!t.loved)
    .sort((a, b) => ((b.lastPlayedAt || 0) - (a.lastPlayedAt || 0)) || ((b.addedAt || 0) - (a.addedAt || 0)));

  // 未再生・久しぶりの曲（ディスカバリー）
  const unplayed = playable
    .filter((t) => !(t.playCount > 0))
    .sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
  const longUnheard = byLastPlayed.slice(6).reverse();
  const discSeen = new Set();
  const discovery = [];
  for (const t of [...unplayed.slice(0, 16), ...longUnheard]) {
    if (discSeen.has(t.id)) continue;
    discSeen.add(t.id);
    discovery.push(t);
    if (discovery.length >= 12) break;
  }

  // おすすめミックス: お気に入り + よく聴く曲 + 再発見をバランスよくブレンド
  const recSeen = new Set();
  const recommend = [];
  for (const t of [...loved.slice(0, 6), ...longUnheard.slice(0, 6), ...unplayed.slice(0, 6), ...frequentPlayed.slice(0, 6)]) {
    if (recSeen.has(t.id)) continue;
    recSeen.add(t.id);
    recommend.push(t);
    if (recommend.length >= 14) break;
  }

  // ロスレス / Hi-Res
  const lossless = playable.filter(isLosslessTrack);

  // 最近追加したアルバム
  const recentAlbums = allAlbums
    .slice()
    .sort((a, b) => {
      const aMax = a.tracks.reduce((m, t) => Math.max(m, t.addedAt || 0), 0);
      const bMax = b.tracks.reduce((m, t) => Math.max(m, t.addedAt || 0), 0);
      return bMax - aMax;
    })
    .slice(0, 14);

  // よく聴くアルバム（トップピック用）
  const topAlbums = allAlbums
    .map((alb) => ({
      alb,
      plays: alb.tracks.reduce((s, t) => s + (t.playCount || 0), 0),
    }))
    .sort((a, b) => b.plays - a.plays || b.alb.trackCount - a.alb.trackCount);

  // よく聴くアーティスト (再生数合計 + 曲数でランク付け)
  const topArtists = allArtists
    .filter((ar) => ar.name && ar.name !== "(不明アーティスト)" && ar.name !== "(不明)")
    .map((ar) => ({
      artist: ar,
      plays: ar.tracks.reduce((s, t) => s + (t.playCount || 0), 0),
    }))
    .sort((a, b) => b.plays - a.plays || b.artist.trackCount - a.artist.trackCount)
    .slice(0, 12)
    .map((x) => x.artist);

  // トップピック（Hero Jewel-Case Cards）を最大5枚構成
  const curTrack = appState.get().currentTrack;
  const heroCards = [];
  const usedHeroTrackIds = new Set();
  const usedHeroAlbumKeys = new Set();

  // 1) 現在再生中 or 直近再生
  const resumeTarget = (curTrack && playable.find((t) => t.id === curTrack.id)) || byLastPlayed[0] || byAdded[0];
  if (resumeTarget) {
    usedHeroTrackIds.add(resumeTarget.id);
    heroCards.push({
      id: "hero-resume",
      eyebrow: curTrack?.id === resumeTarget.id ? "再生中のピックアップ" : (byLastPlayed.length > 0 ? "続きから再生" : "新着トラック"),
      title: resumeTarget.title || "無題",
      subtitle: displayArtistOf(resumeTarget) || resumeTarget.album || "ライブラリ",
      meta: resumeTarget.album && resumeTarget.album !== "(不明アルバム)" ? resumeTarget.album : `${playable.length}曲のライブラリ`,
      artTrack: resumeTarget,
      actionType: "section-track",
      section: "recent",
      trackId: resumeTarget.id,
      ctaLabel: curTrack?.id === resumeTarget.id ? "再生 / 一時停止" : "再生",
      theme: HERO_THEMES[0],
    });
  }

  // 2) ヘビーローテーション・アルバム or 新着アルバム
  const featuredAlbEntry = topAlbums.find((x) => x.plays > 0 && x.alb.artworkTrack) || (recentAlbums[0] ? { alb: recentAlbums[0], plays: 0 } : null);
  if (featuredAlbEntry && featuredAlbEntry.alb) {
    const alb = featuredAlbEntry.alb;
    usedHeroAlbumKeys.add(alb.key);
    heroCards.push({
      id: "hero-album-top",
      eyebrow: featuredAlbEntry.plays > 0 ? "ヘビーローテーション" : "注目のアルバム",
      title: alb.title,
      subtitle: alb.albumArtist || "",
      meta: `${alb.trackCount}曲${alb.year ? ` • ${alb.year}年` : ""}`,
      artTrack: alb.artworkTrack || alb.tracks[0],
      actionType: "album",
      albumKey: alb.key,
      ctaLabel: "アルバムを再生",
      theme: HERO_THEMES[1],
    });
  }

  // 3) 新着アルバム（2枚目と重複しない最新アルバム）
  const newestAlb = recentAlbums.find((a) => !usedHeroAlbumKeys.has(a.key));
  if (newestAlb) {
    usedHeroAlbumKeys.add(newestAlb.key);
    heroCards.push({
      id: "hero-album-new",
      eyebrow: "最近追加したアルバム",
      title: newestAlb.title,
      subtitle: newestAlb.albumArtist || "",
      meta: `${newestAlb.trackCount}曲収録`,
      artTrack: newestAlb.artworkTrack || newestAlb.tracks[0],
      actionType: "album",
      albumKey: newestAlb.key,
      ctaLabel: "再生",
      theme: HERO_THEMES[2],
    });
  }

  // 4) お気に入りミックス or ディスカバリーミックス
  if (loved.length >= 2) {
    heroCards.push({
      id: "hero-loved",
      eyebrow: "パーソナルミックス",
      title: "お気に入りミックス",
      subtitle: `♥ Love 登録した ${loved.length} 曲`,
      meta: displayArtistOf(loved[0]) ? `${displayArtistOf(loved[0])} ほか` : "厳選コレクション",
      artTrack: loved.find((t) => getArtworkUrl(t)) || loved[0],
      actionType: "play-all",
      section: "loved",
      ctaLabel: "ミックスを再生",
      theme: HERO_THEMES[3],
    });
  } else if (discovery.length >= 3) {
    const artT = discovery.find((t) => !usedHeroTrackIds.has(t.id) && getArtworkUrl(t)) || discovery[0];
    heroCards.push({
      id: "hero-discovery",
      eyebrow: "ディスカバリー",
      title: "再発見ミックス",
      subtitle: unplayed.length > 0 ? `未再生 ${unplayed.length} 曲を含むピックアップ` : "久しぶりに聴く名曲セレクト",
      meta: displayArtistOf(artT) ? `${displayArtistOf(artT)} ほか` : "ライブラリ発掘",
      artTrack: artT,
      actionType: "play-all",
      section: "discovery",
      ctaLabel: "ミックスを再生",
      theme: HERO_THEMES[3],
    });
  }

  // 5) ロスレス / Hi-Res セレクション
  if (lossless.length >= 3) {
    const hiArt = lossless.find((t) => getArtworkUrl(t)) || lossless[0];
    heroCards.push({
      id: "hero-lossless",
      eyebrow: "ロスレス・オーディオ",
      title: "Lossless セレクション",
      subtitle: `FLAC / WAV 高音質コレクション`,
      meta: `${lossless.length}曲の原音再生`,
      artTrack: hiArt,
      actionType: "play-all",
      section: "lossless",
      ctaLabel: "高音質で再生",
      theme: HERO_THEMES[4],
    });
  }

  // プレイリスト（曲が入っているものを優先表示）
  const activePlaylists = (Array.isArray(playlists) ? playlists : [])
    .slice()
    .sort((a, b) => ((a.order ?? a.createdAt ?? 0) - (b.order ?? b.createdAt ?? 0)))
    .slice(0, 12);

  // 集計サマリー
  const totalPlays = tracks.reduce((s, t) => s + (Number(t.playCount) || 0), 0);
  const totalDurationSec = playable.reduce((s, t) => s + (Number(t.duration) || 0), 0);

  const queues = {
    all: playable,
    recent: quickTracks.concat(byLastPlayed.filter((t) => !quickSeen.has(t.id))).slice(0, 25),
    frequent: frequent.length > 0 ? frequent : quickTracks,
    recommend: recommend.length > 0 ? recommend : playable.slice(0, 20),
    loved: loved.length > 0 ? loved : (frequent.length > 0 ? frequent : playable.slice(0, 20)),
    discovery: discovery.length > 0 ? discovery : shuffleCopy(playable, 25),
    lossless: lossless.length > 0 ? lossless : playable.slice(0, 20),
  };

  return {
    playable,
    tracksById,
    allAlbums,
    allArtists,
    heroCards,
    quickTracks,
    frequent,
    recommend,
    loved,
    discovery,
    unplayedCount: unplayed.length,
    lossless,
    recentAlbums,
    topArtists,
    activePlaylists,
    totalPlays,
    totalDurationSec,
    queues,
  };
}

function renderHeroCard(card) {
  const artUrl = card.artTrack ? getArtworkUrl(card.artTrack) : null;
  const dataAttrs =
    card.actionType === "album"
      ? `data-hero-album="${escapeAttr(card.albumKey)}"`
      : card.actionType === "section-track"
        ? `data-section="${escapeAttr(card.section)}" data-track-id="${escapeAttr(card.trackId)}"`
        : `data-play-all="${escapeAttr(card.section)}"`;

  return `
    <article class="home-hero-card is-theme-${escapeAttr(card.theme)}" ${dataAttrs} role="button" tabindex="0">
      ${artUrl ? `<div class="home-hero-bg-art" style="background-image:url('${escapeAttr(artUrl)}')" aria-hidden="true"></div>` : ""}
      <div class="home-hero-jewel" aria-hidden="true">
        <div class="home-hero-jewel-spine"></div>
        <div class="home-hero-cover-wrap">
          ${card.artTrack ? artHtml(card.artTrack, "home-hero-cover") : `<div class="home-hero-cover home-art-placeholder">♪</div>`}
          ${card.trackId ? eqOverlayHtml() : ""}
        </div>
        <div class="home-hero-cd"></div>
      </div>
      <div class="home-hero-body">
        <span class="home-hero-eyebrow">${escapeHtml(card.eyebrow)}</span>
        <h3 class="home-hero-title">${escapeHtml(card.title)}</h3>
        <p class="home-hero-sub">${escapeHtml(card.subtitle)}</p>
        <div class="home-hero-footer">
          <span class="home-hero-meta">${escapeHtml(card.meta)}</span>
          <span class="home-hero-cta" data-hero-cta="1">${SVG_PLAY}<span>${escapeHtml(card.ctaLabel)}</span></span>
        </div>
      </div>
    </article>`;
}

function render(model) {
  const {
    playable,
    tracksById,
    allAlbums,
    allArtists,
    heroCards,
    quickTracks,
    frequent,
    recommend,
    loved,
    discovery,
    unplayedCount,
    lossless,
    recentAlbums,
    topArtists,
    activePlaylists,
    totalPlays,
    totalDurationSec,
  } = model;

  const headerHtml = `
    <header class="home-top-bar">
      <div class="home-top-titles">
        <span class="home-greeting">${escapeHtml(greetingText())}</span>
        <h1 class="home-page-title">ホーム</h1>
      </div>
      <div class="home-top-actions">
        <button type="button" class="home-icon-pill" data-home-nav="search" aria-label="ライブラリを検索" title="曲を検索">
          ${SVG_SEARCH}
          <span>検索</span>
        </button>
        <button type="button" class="home-icon-pill" data-home-nav="stats" aria-label="リスニング統計" title="Last.fm リスニング統計">
          ${SVG_STATS}
          <span>統計</span>
        </button>
      </div>
    </header>`;

  if (playable.length === 0) {
    return `
      <div class="home-page">
        ${headerHtml}
        <div class="home-empty-hero">
          <div class="home-empty-jewel" aria-hidden="true">
            <div class="home-hero-cover home-art-placeholder">♪</div>
            <div class="home-hero-cd"></div>
          </div>
          <h2 class="home-empty-title">音楽ライブラリをはじめましょう</h2>
          <p class="home-empty-desc">Google Drive の音源やローカルファイルを読み込むと、再生履歴や好みに合わせたトップピックやミックスがここに並びます。</p>
          <div class="home-empty-actions">
            <button type="button" class="btn primary" data-home-action="open-drive">☁ Google Drive から追加</button>
            <button type="button" class="btn" data-home-nav="library">ライブラリを開く</button>
          </div>
        </div>
      </div>`;
  }

  // 1. トップピック（Hero Showcase Carousel）
  const heroSection = heroCards.length === 0 ? "" : `
    <section class="home-section home-hero-section" aria-label="トップピック">
      <div class="home-hero-rail">
        ${heroCards.map(renderHeroCard).join("")}
      </div>
    </section>`;

  // 2. ワンタップ・ステーション＆ミックス
  const stationPills = [
    { key: "shuffle-all", icon: "🔀", title: "シャッフル再生", sub: `全 ${playable.length} 曲`, tone: "coral" },
    loved.length > 0
      ? { key: "mix-loved", icon: "♥", title: "お気に入り", sub: `${loved.length} 曲`, tone: "rose" }
      : { key: "mix-recommend", icon: "✨", title: "おすすめミックス", sub: `${Math.min(playable.length, 20)} 曲`, tone: "rose" },
    { key: "mix-discovery", icon: "🧭", title: "ディスカバリー", sub: unplayedCount > 0 ? `未再生 ${unplayedCount} 曲` : "再発見セレクト", tone: "azure" },
    ...(lossless.length > 0
      ? [{ key: "mix-lossless", icon: "💿", title: "Lossless 選曲", sub: `高音質 ${lossless.length} 曲`, tone: "amber" }]
      : []),
  ];

  const stationsSection = `
    <section class="home-section" aria-label="ステーションとミックス">
      <div class="home-station-rail">
        ${stationPills.map((st) => `
          <button type="button" class="home-station-pill is-tone-${st.tone}" data-station="${st.key}">
            <span class="home-station-icon" aria-hidden="true">${st.icon}</span>
            <span class="home-station-text">
              <span class="home-station-title">${escapeHtml(st.title)}</span>
              <span class="home-station-sub">${escapeHtml(st.sub)}</span>
            </span>
          </button>`).join("")}
      </div>
    </section>`;

  // 3. クイック再開 (2×3 コンパクトグリッド)
  const quickSection = quickTracks.length === 0 ? "" : `
    <section class="home-section">
      ${sectionHead("クイック再開", { section: "recent", playLabel: "連続再生" })}
      <div class="home-quick-grid">
        ${quickTracks.map((t) => `
          <button type="button" class="home-quick-card" data-section="recent" data-track-id="${escapeAttr(t.id)}">
            <span class="home-quick-art-wrap">
              ${artHtml(t, "home-quick-art")}
              ${eqOverlayHtml()}
            </span>
            <span class="home-quick-text">
              <span class="home-quick-title">${escapeHtml(t.title || "無題")}</span>
              <span class="home-quick-artist">${escapeHtml(displayArtistOf(t))}</span>
            </span>
          </button>`).join("")}
      </div>
    </section>`;

  // 4. 最近追加したアルバム（フロストケース・シェルフ）
  const albumSection = recentAlbums.length === 0 ? "" : `
    <section class="home-section">
      ${sectionHead("最近追加したアルバム", { navAction: "albums", navLabel: "すべて表示" })}
      <div class="home-scroll-row home-album-row">
        ${recentAlbums.map((a) => `
          <div class="album-card home-jewel-album" data-key="${escapeAttr(a.key)}" role="button" tabindex="0">
            <div class="album-card-art-wrap">
              ${a.artworkTrack ? artHtml(a.artworkTrack, "album-card-art") : `<div class="album-card-art album-card-placeholder">♪</div>`}
              <button type="button" class="album-quick-play-btn" aria-label="このアルバムを再生">▶</button>
            </div>
            <div class="album-card-info">
              <div class="album-card-title">${escapeHtml(a.title)}</div>
              <div class="album-card-artist">${escapeHtml(a.albumArtist)}</div>
              <div class="album-card-meta">${a.year ? `${escapeHtml(String(a.year))} • ` : ""}${a.trackCount}曲</div>
            </div>
          </div>`).join("")}
      </div>
    </section>`;

  // 5. 最近よく聴く曲（Apple Music 風 3段横スナップ・グリッド）
  const frequentSection = frequent.length === 0 ? "" : `
    <section class="home-section">
      ${sectionHead("最近よく聴く曲", { subtitle: "再生回数の多いお気に入り", section: "frequent", playLabel: "すべて再生" })}
      <div class="home-ranked-pager">
        ${frequent.map((t, i) => `
          <button type="button" class="home-list-row" data-section="frequent" data-track-id="${escapeAttr(t.id)}">
            <span class="home-list-rank">${i + 1}</span>
            <span class="home-list-art-wrap">
              ${artHtml(t, "home-list-art")}
              ${eqOverlayHtml()}
            </span>
            <span class="home-list-text">
              <span class="home-list-title">${escapeHtml(t.title || "無題")}</span>
              <span class="home-list-artist">${escapeHtml(displayArtistOf(t))}</span>
            </span>
            <span class="home-list-meta">${badgeHtml(t)}<span class="home-play-count">${t.playCount}回</span></span>
          </button>`).join("")}
      </div>
    </section>`;

  // 6. あなたへのおすすめ
  const recommendSection = recommend.length === 0 ? "" : `
    <section class="home-section">
      ${sectionHead("あなたへのおすすめ", { section: "recommend", playLabel: "ミックスを再生" })}
      <div class="home-scroll-row">
        ${recommend.map((t) => `
          <button type="button" class="home-track-card" data-section="recommend" data-track-id="${escapeAttr(t.id)}">
            <span class="home-track-art-wrap">
              ${artHtml(t, "home-track-art")}
              ${badgeHtml(t)}
              ${eqOverlayHtml()}
            </span>
            <span class="home-track-title">${escapeHtml(t.title || "無題")}</span>
            <span class="home-track-artist">${escapeHtml(displayArtistOf(t))}</span>
          </button>`).join("")}
      </div>
    </section>`;

  // 7. よく聴くアーティスト（円形アバター棚）
  const artistSection = topArtists.length === 0 ? "" : `
    <section class="home-section">
      ${sectionHead("よく聴くアーティスト", { navAction: "artists", navLabel: "一覧へ" })}
      <div class="home-scroll-row home-artist-row">
        ${topArtists.map((ar) => `
          <button type="button" class="home-artist-card" data-artist-key="${escapeAttr(ar.key)}" data-artist-name="${escapeAttr(ar.name)}">
            <span class="home-artist-avatar-wrap">
              ${ar.artworkTrack ? artHtml(ar.artworkTrack, "home-artist-avatar", "👤") : `<div class="home-artist-avatar home-art-placeholder">👤</div>`}
            </span>
            <span class="home-artist-name">${escapeHtml(ar.name)}</span>
            <span class="home-artist-meta">${ar.albumCount}枚 • ${ar.trackCount}曲</span>
          </button>`).join("")}
      </div>
    </section>`;

  // 8. マイ・プレイリスト棚
  const playlistSection = activePlaylists.length === 0 ? "" : `
    <section class="home-section">
      ${sectionHead("プレイリスト", { navAction: "playlists", navLabel: "すべて表示" })}
      <div class="home-scroll-row home-playlist-row">
        ${activePlaylists.map((pl) => {
          const count = Array.isArray(pl.trackIds) ? pl.trackIds.length : 0;
          return `
            <div class="home-pl-card" data-playlist-id="${escapeAttr(pl.id)}" role="button" tabindex="0">
              <div class="home-pl-art-wrap">
                ${buildPlaylistMosaicHtml(pl, tracksById)}
                ${count > 0 ? `<button type="button" class="home-pl-play-btn" data-play-playlist="${escapeAttr(pl.id)}" aria-label="プレイリストを再生">▶</button>` : ""}
              </div>
              <div class="home-pl-title">${escapeHtml(pl.name || "プレイリスト")}</div>
              <div class="home-pl-meta">${count}曲</div>
            </div>`;
        }).join("")}
      </div>
    </section>`;

  // 9. ディスカバリー（未再生・再発見シェルフ）
  const discoverySection = discovery.length < 3 ? "" : `
    <section class="home-section">
      ${sectionHead(unplayedCount > 0 ? "まだ聴いていない曲" : "久しぶりに聴く曲", {
        subtitle: unplayedCount > 0 ? "ライブラリに眠っている未再生トラック" : "少し前に聴いていたトラックを再発見",
        section: "discovery",
        playLabel: "シャッフル",
      })}
      <div class="home-scroll-row">
        ${discovery.map((t) => `
          <button type="button" class="home-track-card" data-section="discovery" data-track-id="${escapeAttr(t.id)}">
            <span class="home-track-art-wrap">
              ${artHtml(t, "home-track-art")}
              ${badgeHtml(t)}
              ${eqOverlayHtml()}
            </span>
            <span class="home-track-title">${escapeHtml(t.title || "無題")}</span>
            <span class="home-track-artist">${escapeHtml(displayArtistOf(t))}</span>
          </button>`).join("")}
      </div>
    </section>`;

  // 10. ライブラリ概要 & リスニング統計フッターカード
  const overviewSection = `
    <section class="home-section home-overview-section" aria-label="ライブラリ概要">
      <div class="home-overview-card">
        <div class="home-overview-stats">
          <div class="home-stat-cell">
            <span class="home-stat-val">${playable.length.toLocaleString()}</span>
            <span class="home-stat-lbl">トラック</span>
          </div>
          <div class="home-stat-cell">
            <span class="home-stat-val">${allAlbums.length.toLocaleString()}</span>
            <span class="home-stat-lbl">アルバム</span>
          </div>
          <div class="home-stat-cell">
            <span class="home-stat-val">${allArtists.length.toLocaleString()}</span>
            <span class="home-stat-lbl">アーティスト</span>
          </div>
          <div class="home-stat-cell">
            <span class="home-stat-val">${totalPlays > 0 ? totalPlays.toLocaleString() : formatListeningHours(totalDurationSec)}</span>
            <span class="home-stat-lbl">${totalPlays > 0 ? "総再生回数" : "総収録時間"}</span>
          </div>
        </div>
        <div class="home-overview-actions">
          <button type="button" class="btn" data-home-nav="tracks">${SVG_SHUFFLE}<span>全曲一覧を開く</span></button>
          <button type="button" class="btn" data-home-nav="stats">${SVG_STATS}<span>Last.fm 統計を見る</span></button>
        </div>
      </div>
    </section>`;

  return `
    <div class="home-page">
      ${headerHtml}
      ${heroSection}
      ${stationsSection}
      ${quickSection}
      ${albumSection}
      ${frequentSection}
      ${recommendSection}
      ${artistSection}
      ${playlistSection}
      ${discoverySection}
      ${overviewSection}
    </div>`;
}

function syncHomePlayingState(root) {
  if (!root) return;
  const s = appState.get();
  const curId = s.currentTrack?.id || "";
  const activePlaying = Boolean(curId && s.isPlaying);
  root.querySelectorAll("[data-track-id]").forEach((el) => {
    const isCur = Boolean(curId && el.dataset.trackId === curId);
    el.classList.toggle("is-current", isCur);
    el.classList.toggle("is-playing", isCur && activePlaying);
  });
}

export async function mount(root) {
  let model = null;
  let disposed = false;

  const rebuild = async () => {
    const [tracks, playlists] = await Promise.all([
      getAllTracksCached(),
      getAllPlaylists().catch(() => []),
    ]);
    if (disposed) return;
    model = buildHomeModel(tracks, playlists);
    root.innerHTML = render(model);
    syncHomePlayingState(root);

    // アイドル時にクイック再開の上位曲を先読みし、タップ即再生を保証
    if (model.quickTracks.length > 0 && typeof prewarmTracks === "function") {
      const runPrewarm = () => {
        if (!disposed && model?.quickTracks) {
          try { prewarmTracks(model.quickTracks.slice(0, 4).map((t) => t.id)); } catch {}
        }
      };
      if (typeof requestIdleCallback === "function") {
        requestIdleCallback(runPrewarm, { timeout: 1800 });
      } else {
        setTimeout(runPrewarm, 450);
      }
    }
  };

  await rebuild();

  const playQueueWithShuffle = (list, enableShuffle = false) => {
    if (!Array.isArray(list) || list.length === 0) {
      toast("再生可能な曲がありません", "info");
      return;
    }
    if (enableShuffle) {
      const shuffled = shuffleCopy(list);
      setShuffleMode(true);
      setQueueAndPlay(shuffled, 0);
    } else {
      setQueueAndPlay(list, 0);
    }
  };

  const onClick = (e) => {
    if (!model) return;

    const actionEl = e.target.closest("[data-home-action]");
    if (actionEl) {
      if (actionEl.dataset.homeAction === "open-drive") {
        openDriveImportModal(() => rebuild());
      }
      return;
    }

    const navEl = e.target.closest("[data-home-nav]");
    if (navEl) {
      const dest = navEl.dataset.homeNav;
      if (dest === "stats") {
        go("stats");
      } else if (dest === "playlists") {
        go("playlists");
      } else if (dest === "albums") {
        go("library", { tab: "albums" });
      } else if (dest === "artists") {
        go("library", { tab: "artists" });
      } else if (dest === "tracks") {
        go("library", { tab: "tracks" });
      } else if (dest === "search") {
        go("library", { tab: "tracks" });
        setTimeout(() => {
          const input = document.getElementById("lib-search");
          if (input) input.focus();
        }, 120);
      } else {
        go("library");
      }
      return;
    }

    const stationEl = e.target.closest("[data-station]");
    if (stationEl) {
      const st = stationEl.dataset.station;
      if (st === "shuffle-all") {
        playQueueWithShuffle(model.queues.all, true);
      } else if (st === "mix-loved") {
        playQueueWithShuffle(model.queues.loved, true);
      } else if (st === "mix-recommend") {
        playQueueWithShuffle(model.queues.recommend, true);
      } else if (st === "mix-discovery") {
        playQueueWithShuffle(model.queues.discovery, true);
      } else if (st === "mix-lossless") {
        playQueueWithShuffle(model.queues.lossless, false);
      }
      return;
    }

    const plPlayBtn = e.target.closest("[data-play-playlist]");
    if (plPlayBtn) {
      e.stopPropagation();
      const plId = plPlayBtn.dataset.playPlaylist;
      const pl = model.activePlaylists.find((p) => p.id === plId);
      const list = (pl?.trackIds || [])
        .map((id) => model.tracksById.get(id))
        .filter((t) => t && t.enabled !== false);
      playQueueWithShuffle(list, false);
      return;
    }

    const plCard = e.target.closest("[data-playlist-id]");
    if (plCard && plCard.dataset.playlistId) {
      go("playlist", { id: plCard.dataset.playlistId });
      return;
    }

    const artistCard = e.target.closest("[data-artist-key]");
    if (artistCard) {
      go("artist", {
        key: artistCard.dataset.artistKey,
        name: artistCard.dataset.artistName || "",
      });
      return;
    }

    const heroAlbum = e.target.closest("[data-hero-album]");
    if (heroAlbum) {
      const key = heroAlbum.dataset.heroAlbum;
      const clickedCta = Boolean(e.target.closest("[data-hero-cta]"));
      if (clickedCta) {
        const alb = model.allAlbums.find((a) => a.key === key);
        const list = (alb?.tracks || []).filter((t) => t.enabled !== false);
        if (list.length > 0) {
          setShuffleMode(false);
          setQueueAndPlay(list, 0);
        }
      } else if (key) {
        go("album", { key });
      }
      return;
    }

    const playAll = e.target.closest("[data-play-all]");
    if (playAll) {
      const sec = playAll.dataset.playAll;
      const queue = model.queues[sec] || [];
      if (queue.length > 0) {
        playQueueWithShuffle(queue, sec === "discovery");
      }
      return;
    }

    const quickPlay = e.target.closest(".album-quick-play-btn");
    if (quickPlay) {
      e.stopPropagation();
      const key = quickPlay.closest(".album-card")?.dataset?.key;
      const alb = model.allAlbums.find((a) => a.key === key);
      const list = (alb?.tracks || []).filter((t) => t.enabled !== false);
      if (list.length > 0) {
        setShuffleMode(false);
        setQueueAndPlay(list, 0);
      } else {
        toast("再生可能な曲がありません", "info");
      }
      return;
    }

    const card = e.target.closest("[data-section][data-track-id]");
    if (card) {
      const trackId = card.dataset.trackId;
      const s = appState.get();
      if (s.currentTrack?.id === trackId && card.classList.contains("home-hero-card")) {
        togglePlay();
        return;
      }
      const queue = model.queues[card.dataset.section] || [];
      const idx = queue.findIndex((t) => t.id === trackId);
      if (idx >= 0) {
        setQueueAndPlay(queue, idx);
      }
      return;
    }

    const albumCard = e.target.closest(".album-card");
    if (albumCard && albumCard.dataset.key) {
      go("album", { key: albumCard.dataset.key });
    }
  };

  const onKeyDown = (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    const roleBtn = e.target.closest('[role="button"]');
    if (roleBtn && root.contains(roleBtn)) {
      e.preventDefault();
      roleBtn.click();
    }
  };

  let syncDebounceTimer = null;
  const onLibrarySynced = () => {
    if (disposed) return;
    clearTimeout(syncDebounceTimer);
    syncDebounceTimer = setTimeout(() => {
      if (!disposed) rebuild().catch(() => {});
    }, 350);
  };

  const unsubState = appState.subscribe(["currentTrack", "isPlaying"], () => {
    syncHomePlayingState(root);
  });

  root.addEventListener("click", onClick);
  root.addEventListener("keydown", onKeyDown);
  window.addEventListener("music-player:library-synced", onLibrarySynced);

  return () => {
    disposed = true;
    clearTimeout(syncDebounceTimer);
    unsubState();
    root.removeEventListener("click", onClick);
    root.removeEventListener("keydown", onKeyDown);
    window.removeEventListener("music-player:library-synced", onLibrarySynced);
  };
}
