/**
 * メタデータ編集モーダル（聴きながら編集・コピペ・ディスク番号・一括整形対応）
 *
 * - 曲を聴きながらシーク（-15s/+15s・シークバー）して編集できる内蔵試聴バー
 * - 単一曲編集での「◀ 前の曲 / 保存して次へ ▶」連続タグ付けモード
 * - アルバム・複数曲一括編集での各曲「▶ 試聴」ボタン・ディスク番号(Disc)・トラック番号・曲名・アーティスト・メモ同時編集
 * - コピペ統合（タグ一括コピー/貼付・ジャケット画像コピー/貼付/Ctrl+V/D&D・曲名リスト一括貼付）
 * - ディスク別連番・Disc一括設定・曲名クリーンアップ・一括検索置換・既存ライブラリからのオートコンプリート
 * - MusicBrainz & iTunes API からの高精度メタデータ＆高画質ジャケット検索・トラックリスト一括流し込み
 * - 編集内容は IndexedDB (tracks) に永続化し、userEdited=true を付与して再スキャンからの上書きを防止
 */

import { openModal, toast, escapeHtml, escapeAttr, formatTime } from "./components.js";
import { updateTrack, bulkUpdateTracks, deleteTrack, removeTrackFromAllPlaylists, getAllTracksCached } from "../store/library-db.js";
import { stopPlayback, setQueueAndPlay, togglePlay, seekTo } from "../player/audio-engine.js";
import { appState } from "../state.js";
import { releaseArtwork, getArtworkUrl, recordArtworkDiagnostics } from "./artwork-cache.js";
import {
  searchTrackMetadata,
  searchAlbumMetadata,
  searchArtworkCandidates,
  fetchArtworkBlob,
  fetchAlbumTracklist,
  cleanQuery,
  stripEditionNoise,
} from "../metadata/musicbrainz.js";
import { retryScrobbleForTrack } from "../lastfm/scrobble.js";
import { openNormalizeModal } from "./normalize-modal.js";
import { recordLibraryModified } from "../store/sync-service.js";
import { validateAndDecodeArtworkBlob } from "../metadata/util.js";
import {
  copyArtworkToClipboard,
  readImageFromClipboard,
  extractImageFromDataTransfer,
  copyTrackTags,
  getCopiedTrackTags,
  hasCopiedTrackTags,
  parseTracklistText,
  cleanTrackTitleAndNumber,
  dataUrlToBlob,
} from "./clipboard-helper.js";

/**
 * 既存ライブラリからアーティスト・アルバム・ジャンルの補完候補 (<datalist>) を生成
 * @param {string} idPrefix
 * @returns {Promise<string>}
 */
async function buildDatalistsHtml(idPrefix) {
  try {
    const all = await getAllTracksCached();
    const artists = new Set();
    const albums = new Set();
    const genres = new Set();
    for (const t of all || []) {
      if (!t) continue;
      if (t.artist && t.artist !== "(不明アーティスト)") artists.add(t.artist);
      if (t.albumArtist && t.albumArtist !== "不明なアーティスト") artists.add(t.albumArtist);
      if (t.album && t.album !== "Google Drive" && t.album !== "不明なアルバム") albums.add(t.album);
      if (t.genre) genres.add(t.genre);
    }
    const toOpts = (set, limit = 150) =>
      Array.from(set).sort((a, b) => a.localeCompare(b, "ja")).slice(0, limit)
        .map((v) => `<option value="${escapeAttr(v)}"></option>`).join("");
    return `
      <datalist id="${idPrefix}-dl-artists">${toOpts(artists)}</datalist>
      <datalist id="${idPrefix}-dl-albums">${toOpts(albums)}</datalist>
      <datalist id="${idPrefix}-dl-genres">${toOpts(genres, 80)}</datalist>
    `;
  } catch {
    return "";
  }
}

/**
 * モーダル上部常駐「聴きながら編集」試聴バーを生成
 * @param {object} opts
 * @param {object|null} opts.defaultTrack  単一曲編集時の対象トラック（一括編集時は先頭曲）
 * @param {Array<object>} [opts.queueTracks]  試聴時にキューへ渡す曲一覧
 * @param {(state: object) => void} [opts.onStateSync]  再生状態変化時の追加コールバック（行ハイライト等）
 */
function createInlineListenBar({ defaultTrack = null, queueTracks = [], onStateSync = null } = {}) {
  const wrap = document.createElement("div");
  wrap.className = "meta-listen-bar";
  wrap.innerHTML = `
    <div class="meta-listen-top">
      <button type="button" class="btn primary meta-listen-play-btn" id="meta-listen-play" title="再生 / 一時停止" aria-label="再生 / 一時停止">▶</button>
      <button type="button" class="btn meta-listen-skip-btn" id="meta-listen-back15" title="15秒戻る">-15s</button>
      <button type="button" class="btn meta-listen-skip-btn" id="meta-listen-fwd15" title="15秒進む">+15s</button>
      <div class="meta-listen-info">
        <div class="meta-listen-now" id="meta-listen-title">🎧 再生して聴きながら編集できます</div>
        <div class="meta-listen-time"><span id="meta-listen-cur">0:00</span> / <span id="meta-listen-dur">0:00</span></div>
      </div>
    </div>
    <input type="range" class="meta-listen-seek" id="meta-listen-seek" min="0" max="100" step="0.5" value="0" aria-label="試聴シークバー" />
  `;

  const playBtn = wrap.querySelector("#meta-listen-play");
  const backBtn = wrap.querySelector("#meta-listen-back15");
  const fwdBtn = wrap.querySelector("#meta-listen-fwd15");
  const titleEl = wrap.querySelector("#meta-listen-title");
  const curEl = wrap.querySelector("#meta-listen-cur");
  const durEl = wrap.querySelector("#meta-listen-dur");
  const seekEl = wrap.querySelector("#meta-listen-seek");

  let isScrubbing = false;
  let lastActiveTrack = defaultTrack;

  const playTargetTrack = async (trackToPlay) => {
    const target = trackToPlay || lastActiveTrack || defaultTrack;
    if (!target) return;
    lastActiveTrack = target;
    const st = appState.get();
    if (st.currentTrack && st.currentTrack.id === target.id) {
      togglePlay();
      return;
    }
    const list = Array.isArray(queueTracks) && queueTracks.length > 0 ? queueTracks : [target];
    const idx = Math.max(0, list.findIndex((t) => t && t.id === target.id));
    try {
      await setQueueAndPlay(list, idx);
    } catch (err) {
      toast("再生を開始できませんでした: " + (err?.message || err), "err");
    }
  };

  playBtn?.addEventListener("click", () => {
    const st = appState.get();
    // 単一曲編集で別曲が再生中なら編集対象曲を再生する
    if (defaultTrack && queueTracks.length <= 1) {
      playTargetTrack(defaultTrack);
    } else if (st.currentTrack && (!queueTracks.length || queueTracks.some((t) => t.id === st.currentTrack.id))) {
      togglePlay();
    } else {
      playTargetTrack(lastActiveTrack || defaultTrack || queueTracks[0]);
    }
  });

  backBtn?.addEventListener("click", () => {
    const st = appState.get();
    if (!st.currentTrack) return;
    seekTo(Math.max(0, (st.currentTime || 0) - 15));
  });

  fwdBtn?.addEventListener("click", () => {
    const st = appState.get();
    if (!st.currentTrack) return;
    const dur = st.duration || st.currentTrack.duration || 0;
    const next = dur > 0 ? Math.min(dur - 0.5, (st.currentTime || 0) + 15) : (st.currentTime || 0) + 15;
    seekTo(Math.max(0, next));
  });

  seekEl?.addEventListener("pointerdown", () => { isScrubbing = true; });
  seekEl?.addEventListener("input", () => {
    if (curEl) curEl.textContent = formatTime(Number(seekEl.value) || 0);
  });
  seekEl?.addEventListener("change", () => {
    isScrubbing = false;
    const st = appState.get();
    if (!st.currentTrack) return;
    seekTo(Number(seekEl.value) || 0);
  });
  const endScrub = () => { isScrubbing = false; };
  seekEl?.addEventListener("pointerup", endScrub);
  seekEl?.addEventListener("pointercancel", endScrub);
  seekEl?.addEventListener("touchend", endScrub, { passive: true });
  seekEl?.addEventListener("touchcancel", endScrub, { passive: true });

  const unsub = appState.subscribe(["currentTrack", "isPlaying", "currentTime", "duration", "loadingTrackId"], (s) => {
    const cur = s.currentTrack;
    const isTargetPlaying = !!(cur && s.isPlaying && (
      !defaultTrack || queueTracks.length > 1 || cur.id === defaultTrack.id
    ));
    const isTargetLoading = !!(s.loadingTrackId && (
      !defaultTrack || queueTracks.length > 1 || s.loadingTrackId === defaultTrack.id
    ));

    if (playBtn) {
      playBtn.textContent = isTargetLoading ? "…" : isTargetPlaying ? "⏸" : "▶";
      playBtn.classList.toggle("is-playing", isTargetPlaying);
    }

    const dur = (cur ? (s.duration || cur.duration || 0) : (defaultTrack?.duration || 0));
    const pos = cur ? (s.currentTime || 0) : 0;

    if (titleEl) {
      if (cur) {
        const badge = isTargetLoading ? "⏳ 読込中" : s.isPlaying ? "🎧 再生中" : "⏸ 一時停止";
        titleEl.textContent = `${badge}: ${cur.title || "(無題)"}`;
      } else {
        titleEl.textContent = `🎧 ▶ を押して聴きながら編集 (${defaultTrack?.title || "曲を選択"})`;
      }
    }
    if (durEl) durEl.textContent = formatTime(dur);
    if (!isScrubbing) {
      if (curEl) curEl.textContent = formatTime(pos);
      if (seekEl) {
        seekEl.max = String(Math.max(1, Math.floor(dur)));
        seekEl.value = String(Math.min(dur || 0, pos));
        seekEl.disabled = !cur;
      }
    }

    if (typeof onStateSync === "function") {
      try { onStateSync(s); } catch {}
    }
  });

  return {
    el: wrap,
    playTrack: playTargetTrack,
    destroy: () => {
      if (typeof unsub === "function") unsub();
    },
  };
}

/**
 * インライン高画質ジャケット画像検索ミニパネルをバインド
 * （メタデータ編集中にモーダルを閉じずに入力内容を保持したまま画像だけ検索＆適用できる）
 */
function bindInlineArtworkSearch({ container, getQueryContext, onSelectBlob }) {
  const toggleBtn = container.querySelector("[data-act='toggle-art-search']");
  const panel = container.querySelector(".meta-inline-art-search");
  if (!toggleBtn || !panel) return;

  const qInput = panel.querySelector(".meta-art-q-input");
  const goBtn = panel.querySelector(".meta-art-q-btn");
  const statusEl = panel.querySelector(".meta-art-q-status");
  const gridEl = panel.querySelector(".meta-art-q-grid");
  let seq = 0;

  const run = async () => {
    const q = (qInput?.value || "").trim();
    if (!q) return;
    const mySeq = ++seq;
    if (goBtn) { goBtn.disabled = true; goBtn.textContent = "検索中…"; }
    if (statusEl) statusEl.textContent = "高画質ジャケット画像を検索中…";
    if (gridEl) gridEl.innerHTML = "";
    try {
      const ctx = getQueryContext ? getQueryContext() : {};
      const candidates = await searchArtworkCandidates(q, {
        artist: ctx.artist || "",
        album: ctx.album || "",
        title: ctx.title || "",
        mode: "all",
      });
      if (mySeq !== seq) return;
      if (candidates.length === 0) {
        if (statusEl) statusEl.textContent = "候補が見つかりませんでした。キーワードを調整してお試しください。";
        return;
      }
      if (statusEl) statusEl.textContent = `${candidates.length} 件の候補（タップで適用）:`;
      if (gridEl) {
        gridEl.innerHTML = candidates.slice(0, 18).map((c, idx) => `
          <button type="button" class="meta-inline-art-item" data-idx="${idx}" title="${escapeAttr(`${c.album || c.title} — ${c.artist}`)}">
            <img src="${escapeAttr(c.thumbUrl || c.artworkUrl)}" alt="" loading="lazy" decoding="async" />
            ${c.matchQuality === "exact" ? `<span class="art-match-badge is-exact">最有力</span>` : ""}
          </button>
        `).join("");

        gridEl.querySelectorAll("img").forEach((img) => {
          img.addEventListener("error", () => {
            const btn = img.closest(".meta-inline-art-item");
            if (btn) btn.remove();
          });
        });

        gridEl.querySelectorAll(".meta-inline-art-item").forEach((btn) => {
          btn.addEventListener("click", async () => {
            const idx = parseInt(btn.dataset.idx, 10);
            const sel = candidates[idx];
            if (!sel) return;
            btn.classList.add("is-loading");
            toast("高解像度画像を取得中…", "info", 1500);
            const blob = await fetchArtworkBlob(sel.hiResArtworkUrl || sel.artworkUrl);
            btn.classList.remove("is-loading");
            if (!blob) {
              toast("画像の取得に失敗しました。別の候補をお試しください", "err");
              return;
            }
            await onSelectBlob(blob, `${sel.album || sel.title} (${sel.source})`);
            panel.hidden = true;
          });
        });
      }
    } catch (err) {
      if (mySeq !== seq) return;
      if (statusEl) statusEl.textContent = `検索エラー: ${err?.message || err}`;
    } finally {
      if (mySeq === seq && goBtn) { goBtn.disabled = false; goBtn.textContent = "🔍 検索"; }
    }
  };

  toggleBtn.addEventListener("click", () => {
    panel.hidden = !panel.hidden;
    if (!panel.hidden && qInput) {
      const ctx = getQueryContext ? getQueryContext() : {};
      const autoQ = `${cleanQuery(ctx.artist || "")} ${stripEditionNoise(cleanQuery(ctx.album || ctx.title || ""))}`.trim();
      if (autoQ && !qInput.value.trim()) qInput.value = autoQ;
      else if (autoQ) qInput.value = autoQ;
      qInput.focus();
      run();
    }
  });
  goBtn?.addEventListener("click", run);
  qInput?.addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter") { e.preventDefault(); run(); }
  });
}

/**
 * 数値ステッパー (- / +) をトラック番号・ディスク番号にバインド
 */
function bindNumberSteppers(root) {
  root.querySelectorAll("[data-step-target]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetId = btn.dataset.stepTarget;
      const delta = parseInt(btn.dataset.stepDelta || "0", 10);
      const input = root.querySelector(`#${targetId}`);
      if (!input) return;
      const raw = String(input.value || "").trim();
      // "1/12" 形式なら先頭数値のみ増減して "/12" を保持
      const slashMatch = raw.match(/^(\d+)(\/\d+)$/);
      if (slashMatch) {
        const next = Math.max(1, parseInt(slashMatch[1], 10) + delta);
        input.value = `${next}${slashMatch[2]}`;
      } else {
        const cur = parseInt(raw, 10);
        const next = Number.isFinite(cur) ? Math.max(1, cur + delta) : 1;
        input.value = String(next);
      }
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  });
}

/**
 * アルバム/選択曲一括編集用のトラックリスト一括操作ツール＆キーボード移動をバインド
 */
function bindBulkTracklistTools(body, listSelector, tracks, listenBar) {
  const listEl = body.querySelector(listSelector);
  if (!listEl) return;

  // 各行の「▶ 試聴」ボタン
  listEl.addEventListener("click", (e) => {
    const playBtn = e.target.closest(".meta-row-play-btn");
    if (!playBtn) return;
    const row = playBtn.closest(".meta-album-track-row");
    const tid = row?.dataset?.trackId;
    const t = tracks.find((x) => x && x.id === tid);
    if (t && listenBar) {
      listenBar.playTrack(t);
    }
  });

  // Excel風キーボード移動: Enter / ↓ で次の行の同じ入力欄へ、Shift+Enter / ↑ で前の行へ
  listEl.addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    const input = e.target;
    if (!input || input.tagName !== "INPUT") return;

    let dir = 0;
    if (e.key === "Enter") dir = e.shiftKey ? -1 : 1;
    else if (e.key === "ArrowDown") dir = 1;
    else if (e.key === "ArrowUp") dir = -1;
    if (dir === 0) return;

    const row = input.closest(".meta-album-track-row");
    const rows = Array.from(listEl.querySelectorAll(".meta-album-track-row"));
    const curIdx = rows.indexOf(row);
    const nextRow = rows[curIdx + dir];
    if (!nextRow) return;

    const colClass = ["meta-track-disc-input", "meta-track-no-input", "meta-track-title-input", "meta-track-artist-input", "meta-track-memo-input"]
      .find((c) => input.classList.contains(c));
    if (!colClass) return;

    const targetInput = nextRow.querySelector(`.${colClass}`);
    if (targetInput) {
      e.preventDefault();
      targetInput.focus();
      targetInput.select?.();
    }
  });

  // 1. ディスク別に 1 から連番を振り直す
  body.querySelector("[data-tool='auto-num']")?.addEventListener("click", () => {
    const rows = Array.from(listEl.querySelectorAll(".meta-album-track-row"));
    const discCounters = new Map();
    for (const row of rows) {
      const discVal = (row.querySelector(".meta-track-disc-input")?.value || "1").trim() || "1";
      const nextNo = (discCounters.get(discVal) || 0) + 1;
      discCounters.set(discVal, nextNo);
      const noInput = row.querySelector(".meta-track-no-input");
      if (noInput) noInput.value = String(nextNo);
    }
    const discCount = discCounters.size;
    toast(discCount > 1
      ? `${discCount} 枚のディスクごとに 1 からトラック番号を振り直しました`
      : `1〜${rows.length} のトラック番号を設定しました`, "ok");
  });

  // 2. Disc一括設定ミニパネル
  const discPanel = body.querySelector("[data-panel='disc-tool']");
  body.querySelector("[data-tool='toggle-disc']")?.addEventListener("click", () => {
    if (!discPanel) return;
    discPanel.hidden = !discPanel.hidden;
  });
  body.querySelector("[data-act='apply-disc-all']")?.addEventListener("click", () => {
    const discNum = (body.querySelector("[data-field='disc-bulk-val']")?.value || "1").trim() || "1";
    const fromRow = parseInt(body.querySelector("[data-field='disc-from-row']")?.value || "1", 10) || 1;
    const rows = Array.from(listEl.querySelectorAll(".meta-album-track-row"));
    let count = 0;
    rows.forEach((row, idx) => {
      if (idx + 1 >= fromRow) {
        const dInput = row.querySelector(".meta-track-disc-input");
        if (dInput) {
          dInput.value = discNum;
          count++;
        }
      }
    });
    // 範囲適用後に各ディスクごとに連番も自動調整するオプション
    const renumChk = body.querySelector("[data-field='disc-auto-renum']");
    if (renumChk && renumChk.checked) {
      const counters = new Map();
      for (const row of rows) {
        const d = (row.querySelector(".meta-track-disc-input")?.value || "1").trim() || "1";
        const n = (counters.get(d) || 0) + 1;
        counters.set(d, n);
        const noIn = row.querySelector(".meta-track-no-input");
        if (noIn) noIn.value = String(n);
      }
    }
    toast(`${fromRow}曲目以降の ${count} 曲を Disc ${discNum} に設定しました`, "ok");
  });

  // 3. 曲名リスト一括貼り付けパネル
  const pastePanel = body.querySelector("[data-panel='paste-list']");
  const pasteTextarea = body.querySelector("[data-field='paste-tracklist-text']");
  body.querySelector("[data-tool='toggle-paste-list']")?.addEventListener("click", () => {
    if (!pastePanel) return;
    pastePanel.hidden = !pastePanel.hidden;
    if (!pastePanel.hidden && pasteTextarea) pasteTextarea.focus();
  });
  body.querySelector("[data-act='read-clip-tracklist']")?.addEventListener("click", async () => {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.readText === "function") {
        const txt = await navigator.clipboard.readText();
        if (txt && pasteTextarea) {
          pasteTextarea.value = txt;
          toast("クリップボードからテキストを読み込みました", "info");
        } else {
          toast("クリップボードにテキストがありません", "warn");
        }
      } else {
        toast("下の欄に直接貼り付け (Ctrl+V / 長押しペースト) してください", "info");
      }
    } catch {
      toast("下の欄に直接貼り付け (Ctrl+V / 長押しペースト) してください", "info");
    }
  });
  body.querySelector("[data-act='apply-paste-tracklist']")?.addEventListener("click", () => {
    const raw = pasteTextarea?.value || "";
    const parsed = parseTracklistText(raw);
    if (parsed.length === 0) {
      toast("曲名リストを読み取れませんでした", "warn");
      return;
    }
    const rows = Array.from(listEl.querySelectorAll(".meta-album-track-row"));
    const limit = Math.min(rows.length, parsed.length);
    for (let i = 0; i < limit; i++) {
      const row = rows[i];
      const p = parsed[i];
      const titleIn = row.querySelector(".meta-track-title-input");
      const noIn = row.querySelector(".meta-track-no-input");
      const discIn = row.querySelector(".meta-track-disc-input");
      const artistIn = row.querySelector(".meta-track-artist-input");
      if (titleIn && p.title) titleIn.value = p.title;
      if (noIn && p.trackNo) noIn.value = p.trackNo;
      if (discIn && p.discNo) discIn.value = p.discNo;
      if (artistIn && p.artist) artistIn.value = p.artist;
    }
    toast(`${limit} 曲の曲名・番号を一括反映しました`, "ok");
    if (pastePanel) pastePanel.hidden = true;
  });

  // 4. 曲名・番号の自動クリーンアップ
  body.querySelector("[data-tool='clean-titles']")?.addEventListener("click", () => {
    const rows = Array.from(listEl.querySelectorAll(".meta-album-track-row"));
    let changed = 0;
    for (const row of rows) {
      const titleIn = row.querySelector(".meta-track-title-input");
      const noIn = row.querySelector(".meta-track-no-input");
      const discIn = row.querySelector(".meta-track-disc-input");
      const artistIn = row.querySelector(".meta-track-artist-input");
      if (!titleIn) continue;
      const before = titleIn.value;
      const cleaned = cleanTrackTitleAndNumber(before);
      if (cleaned.title && cleaned.title !== before) {
        titleIn.value = cleaned.title;
        changed++;
      }
      if (cleaned.trackNo && noIn) noIn.value = cleaned.trackNo;
      if (cleaned.discNo && discIn) discIn.value = cleaned.discNo;
      if (cleaned.artist && artistIn && !artistIn.value.trim()) artistIn.value = cleaned.artist;
    }
    toast(changed > 0 ? `${changed} 曲の曲名・番号を整形しました` : "整形が必要な曲名はありませんでした", "info");
  });

  // 5. 一括検索＆置換パネル
  const replacePanel = body.querySelector("[data-panel='replace-tool']");
  body.querySelector("[data-tool='toggle-replace']")?.addEventListener("click", () => {
    if (!replacePanel) return;
    replacePanel.hidden = !replacePanel.hidden;
    if (!replacePanel.hidden) {
      replacePanel.querySelector("[data-field='replace-find']")?.focus();
    }
  });
  body.querySelector("[data-act='run-replace']")?.addEventListener("click", () => {
    const findStr = body.querySelector("[data-field='replace-find']")?.value || "";
    const replStr = body.querySelector("[data-field='replace-with']")?.value || "";
    const targetCol = body.querySelector("[data-field='replace-col']")?.value || "title";
    if (!findStr) {
      toast("検索する文字列を入力してください", "warn");
      return;
    }
    const selector =
      targetCol === "artist" ? ".meta-track-artist-input" :
      targetCol === "memo" ? ".meta-track-memo-input" :
      ".meta-track-title-input";
    let hitCount = 0;
    listEl.querySelectorAll(selector).forEach((inp) => {
      if (inp.value && inp.value.includes(findStr)) {
        inp.value = inp.value.split(findStr).join(replStr).trim();
        hitCount++;
      }
    });
    toast(hitCount > 0 ? `${hitCount} 箇所を置換しました` : `「${findStr}」に一致する項目がありませんでした`, "info");
  });
}

/**
 * 再生中状態に合わせて一括編集トラックリストの各行ハイライトと ▶/⏸ アイコンを更新
 */
function syncBulkRowsPlayingState(listEl, state) {
  if (!listEl) return;
  const curId = state?.currentTrack?.id || null;
  const isPlaying = !!state?.isPlaying;
  const loadingId = state?.loadingTrackId || null;
  listEl.querySelectorAll(".meta-album-track-row").forEach((row) => {
    const id = row.dataset.trackId;
    const isCur = !!curId && id === curId;
    const isLoading = !!loadingId && id === loadingId;
    row.classList.toggle("is-preview-playing", isCur && isPlaying);
    row.classList.toggle("is-preview-current", isCur);
    const btn = row.querySelector(".meta-row-play-btn");
    if (btn) {
      btn.textContent = isLoading ? "…" : (isCur && isPlaying ? "⏸" : "▶");
      btn.classList.toggle("is-playing", isCur && isPlaying);
    }
  });
}

/**
 * アルバム/選択曲一括編集用の収録曲行HTMLを生成（試聴▶・Disc・Track・曲名・アーティスト・メモ）
 */
function renderBulkTrackRowHtml(t, i) {
  return `
    <div class="meta-album-track-row" data-track-id="${escapeAttr(t.id)}">
      <button type="button" class="meta-row-play-btn" title="この曲を聴きながら編集" aria-label="試聴">▶</button>
      <input type="text" class="meta-track-disc-input" value="${escapeAttr(t.discNo || "1")}" placeholder="D" title="ディスク番号 (Disc)" aria-label="ディスク番号" inputmode="numeric" />
      <input type="text" class="meta-track-no-input" value="${escapeAttr(t.trackNo || String(i + 1))}" placeholder="#" title="トラック番号" aria-label="トラック番号" inputmode="numeric" />
      <input type="text" class="meta-track-title-input" value="${escapeAttr(t.title || "")}" placeholder="曲名" title="曲名（Enterで次の曲へ）" aria-label="曲名" />
      <input type="text" class="meta-track-artist-input" value="${escapeAttr(t.artist || "")}" placeholder="アーティスト" title="アーティスト（空欄ならアルバムアーティスト）" aria-label="アーティスト" />
      <input type="text" class="meta-track-memo-input" value="${escapeAttr(t.memo || "")}" placeholder="メモ" title="メモ (例: Live, Acoustic ※Scrobble非対象)" aria-label="メモ" />
    </div>
  `;
}

/**
 * 一括編集トラックリスト上部の便利ツールバーHTML
 */
function renderBulkToolsHtml(trackCount) {
  return `
    <div class="meta-bulk-tools-bar">
      <button type="button" class="btn meta-mini-btn" data-tool="auto-num" title="ディスクごとに 1 からトラック番号を振り直す">🔢 ディスク別連番</button>
      <button type="button" class="btn meta-mini-btn" data-tool="toggle-disc" title="複数曲のディスク番号を一括設定">💿 Disc一括</button>
      <button type="button" class="btn meta-mini-btn" data-tool="toggle-paste-list" title="Wikipedia等からコピーした曲名リストを一括貼付">📋 曲名リスト貼付</button>
      <button type="button" class="btn meta-mini-btn" data-tool="clean-titles" title="曲名の先頭番号・拡張子・[公式MV]等を一括整形">🧹 曲名整形</button>
      <button type="button" class="btn meta-mini-btn" data-tool="toggle-replace" title="曲名・アーティスト・メモの文字列を一括置換">🔍 一括置換</button>
    </div>

    <!-- Disc一括設定パネル -->
    <div class="meta-sub-panel" data-panel="disc-tool" hidden>
      <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap; font-size:11px;">
        <span>開始行:</span>
        <input type="number" min="1" max="${Math.max(1, trackCount)}" value="1" data-field="disc-from-row" style="width:52px; padding:3px 6px; font-size:11px;" />
        <span>曲目以降を Disc</span>
        <input type="number" min="1" max="99" value="2" data-field="disc-bulk-val" style="width:52px; padding:3px 6px; font-size:11px;" />
        <span>に設定</span>
        <label style="display:inline-flex; align-items:center; gap:4px; margin:0; cursor:pointer;">
          <input type="checkbox" data-field="disc-auto-renum" checked />
          <span>番号を1から振り直す</span>
        </label>
        <button type="button" class="btn primary meta-mini-btn" data-act="apply-disc-all">適用</button>
      </div>
    </div>

    <!-- 曲名リスト一括貼り付けパネル -->
    <div class="meta-sub-panel" data-panel="paste-list" hidden>
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px; gap:6px; flex-wrap:wrap;">
        <span style="font-size:11px; color:var(--fg-muted);">1行1曲で貼り付け（<code>1. 曲名</code>、<code>Disc 2</code>、再生時間付きも自動解析）</span>
        <button type="button" class="btn meta-mini-btn" data-act="read-clip-tracklist">📋 クリップボードから読込</button>
      </div>
      <textarea data-field="paste-tracklist-text" rows="5" placeholder="Disc 1&#10;1. 曲名A (3:45)&#10;2. 曲名B (4:12)&#10;Disc 2&#10;1. 曲名C" style="width:100%; font-size:11px; padding:6px; border-radius:6px; border:1px solid var(--border); background:var(--bg); color:var(--fg); box-sizing:border-box; resize:vertical;"></textarea>
      <div style="display:flex; justify-content:flex-end; margin-top:4px;">
        <button type="button" class="btn primary meta-mini-btn" data-act="apply-paste-tracklist">全曲に一括反映</button>
      </div>
    </div>

    <!-- 一括検索＆置換パネル -->
    <div class="meta-sub-panel" data-panel="replace-tool" hidden>
      <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
        <select data-field="replace-col" style="font-size:11px; padding:4px 6px;">
          <option value="title">曲名</option>
          <option value="artist">アーティスト</option>
          <option value="memo">メモ</option>
        </select>
        <input type="text" data-field="replace-find" placeholder="検索文字 (例: (Remastered))" style="flex:1; min-width:110px; font-size:11px; padding:4px 6px;" />
        <span style="font-size:11px;">→</span>
        <input type="text" data-field="replace-with" placeholder="置換後 (空欄で削除)" style="flex:1; min-width:100px; font-size:11px; padding:4px 6px;" />
        <button type="button" class="btn primary meta-mini-btn" data-act="run-replace">置換</button>
      </div>
    </div>
  `;
}

/**
 * 1曲分のメタデータ編集モーダルを表示（聴きながら編集・コピペ・前後曲シームレス切替対応）
 * @param {object} track
 * @param {(updatedTrack: object|null) => void} [onUpdated]
 * @param {{ trackList?: Array<object>, autoPlayOnNav?: boolean }} [options]
 * @returns {Promise<object|null>}
 */
export function editTrackMetadata(track, onUpdated, options = {}) {
  if (!track || !track.id) return Promise.resolve(null);

  const trackList = Array.isArray(options.trackList) ? options.trackList.filter((t) => t && t.id) : [];
  const currentIndex = trackList.length > 1 ? trackList.findIndex((t) => t.id === track.id) : -1;
  const hasPrev = currentIndex > 0;
  const hasNext = currentIndex >= 0 && currentIndex < trackList.length - 1;
  let autoPlayOnNav = !!options.autoPlayOnNav;

  return new Promise((resolve) => {
    let isSaving = false;
    let pendingArtworkBlob = undefined;
    let pendingArtworkDecoded = null;
    const initialArtUrl = getArtworkUrl(track);
    let localPreviewUrl = null;
    let onModalPaste = null;
    let onModalKeydown = null;

    const body = document.createElement("div");
    body.className = "metadata-form";

    const hasMeaningfulArtist = track.artist && !track.artist.includes("Google Drive") && !track.artist.includes("不明");
    const cleanArtist = cleanQuery(track.artist || "");
    const cleanTitle = cleanQuery(track.title || track.originalName || "");
    const initialQuery = `${hasMeaningfulArtist && cleanArtist ? cleanArtist + " " : ""}${cleanTitle !== "(無題)" ? cleanTitle : cleanQuery(track.originalName || "")}`.trim();

    // 聴きながら編集バーを先頭に配置
    const listenBar = createInlineListenBar({
      defaultTrack: track,
      queueTracks: trackList.length > 0 ? trackList : [track],
    });
    body.appendChild(listenBar.el);

    const formContent = document.createElement("div");
    formContent.innerHTML = `
      ${currentIndex >= 0 ? `
        <div class="meta-nav-strip">
          <button type="button" class="btn meta-mini-btn" id="btn-meta-prev-track" ${hasPrev ? "" : "disabled"}>◀ 前の曲</button>
          <div class="meta-nav-strip-center">
            <span class="meta-nav-counter">${currentIndex + 1} / ${trackList.length}</span>
            <label class="meta-nav-autoplay-chk">
              <input type="checkbox" id="meta-nav-autoplay" ${autoPlayOnNav ? "checked" : ""} />
              <span>切替時に試聴</span>
            </label>
          </div>
          <button type="button" class="btn primary meta-mini-btn" id="btn-meta-save-next" ${hasNext ? "" : "disabled"}>保存して次へ ▶</button>
        </div>
      ` : ""}

      <!-- タグのコピペ＆ワンタップ便利操作バー -->
      <div class="meta-quick-bar">
        <button type="button" class="btn meta-mini-btn" id="btn-meta-copy-tags" title="この曲のタグと画像をコピー">📋 タグコピー</button>
        <button type="button" class="btn meta-mini-btn" id="btn-meta-paste-common" ${hasCopiedTrackTags() ? "" : "disabled"} title="コピーしたアーティスト・アルバム・Disc・年・ジャンル・画像を貼付（曲名とトラック番号は維持）">📥 共通タグ貼付</button>
        <button type="button" class="btn meta-mini-btn" id="btn-meta-paste-all" ${hasCopiedTrackTags() ? "" : "disabled"} title="コピーした全タグを貼付">📥 全貼付</button>
        <button type="button" class="btn meta-mini-btn" id="btn-meta-swap-ta" title="曲名とアーティスト名を入れ替え">⇄ 曲名⇄歌手</button>
        <button type="button" class="btn meta-mini-btn" id="btn-meta-clean-file" title="曲名/ファイル名から番号・拡張子・アーティストを自動抽出">🧹 整形</button>
      </div>

      <!-- MusicBrainz / iTunes 自動検索ボックス -->
      <div class="meta-section-card">
        <div class="meta-section-label">🌐 メタデータを自動検索 (iTunes JP/US・MusicBrainz)</div>
        <div style="display: flex; gap: 6px;">
          <input type="text" id="meta-search-input" value="${escapeAttr(initialQuery)}" placeholder="曲名やアーティスト名を入力…" style="flex: 1; font-size: 12px; padding: 6px 8px; border-radius: 6px; border: 1px solid var(--border); background: var(--bg); color: var(--fg);" />
          <button type="button" class="btn primary" id="btn-meta-search" style="padding: 4px 10px; font-size: 12px; white-space: nowrap;">検索</button>
        </div>
        <div id="meta-search-results" style="max-height: 190px; overflow-y: auto; margin-top: 8px; display: none;"></div>
      </div>

      <!-- ジャケット写真プレビュー & コピペ・検索 -->
      <div class="modal-row meta-section-card" id="meta-track-art-dropzone">
        <label class="meta-section-label">🖼 ジャケット画像 <span style="font-weight:400; color:var(--fg-muted);">(Ctrl/Cmd+V・ドロップ対応)</span></label>
        <div style="display: flex; align-items: center; gap: 12px;">
          <div id="meta-track-art-box" style="width: 68px; height: 68px; border-radius: 8px; border: 1px solid var(--border); background: rgba(255,255,255,0.05); display: flex; align-items: center; justify-content: center; overflow: hidden; flex-shrink: 0; box-shadow: 0 2px 6px rgba(0,0,0,0.2);"></div>
          <div style="display: flex; flex-direction: column; gap: 6px; flex: 1; min-width: 0;">
            <div style="display: flex; gap: 5px; align-items: center; flex-wrap: wrap;">
              <button type="button" class="btn meta-mini-btn" data-act="toggle-art-search">🔍 画像検索</button>
              <button type="button" class="btn meta-mini-btn" id="btn-meta-track-paste-art">📋 貼付</button>
              <button type="button" class="btn meta-mini-btn" id="btn-meta-track-copy-art">📄 コピー</button>
              <label for="meta-track-file-input" class="btn meta-mini-btn" style="cursor: pointer; display: inline-flex; align-items: center; margin: 0;">📁 選択</label>
              <input type="file" id="meta-track-file-input" accept="image/png, image/jpeg, image/webp, image/gif, image/*" style="display: none;" />
              <button type="button" class="btn danger meta-mini-btn" id="btn-meta-track-remove-art">✕ 削除</button>
            </div>
            <div id="meta-track-art-status" style="font-size: 11px; color: var(--fg-muted); line-height: 1.3;">現在の画像</div>
          </div>
        </div>
        <div class="meta-inline-art-search" hidden style="margin-top:8px; padding-top:8px; border-top:1px solid var(--border);">
          <div style="display:flex; gap:6px; margin-bottom:6px;">
            <input type="text" class="meta-art-q-input" placeholder="ジャケット検索キーワード…" style="flex:1; font-size:12px; padding:5px 8px;" />
            <button type="button" class="btn primary meta-art-q-btn meta-mini-btn">🔍 検索</button>
          </div>
          <div class="meta-art-q-status" style="font-size:11px; color:var(--fg-muted); margin-bottom:4px;"></div>
          <div class="meta-art-q-grid"></div>
        </div>
      </div>

      <!-- メインメタデータ入力フィールド -->
      <div class="meta-fields-grid">
        <div class="modal-row meta-col-span-2">
          <label for="meta-title">曲名</label>
          <input type="text" id="meta-title" value="${escapeAttr(track.title || "")}" placeholder="曲名" />
        </div>
        <div class="modal-row">
          <label for="meta-artist">アーティスト</label>
          <input type="text" id="meta-artist" list="meta-tr-dl-artists" value="${escapeAttr(track.artist || "")}" placeholder="アーティスト" />
        </div>
        <div class="modal-row">
          <label for="meta-album-artist" style="display:flex; justify-content:space-between; align-items:center;">
            <span>アルバムアーティスト</span>
            <button type="button" class="meta-link-btn" id="btn-sync-album-artist" title="アーティスト名をコピー">← 同じにする</button>
          </label>
          <input type="text" id="meta-album-artist" list="meta-tr-dl-artists" value="${escapeAttr(track.albumArtist || "")}" placeholder="アルバムアーティスト" />
        </div>
        <div class="modal-row meta-col-span-2">
          <label for="meta-album">アルバム名</label>
          <input type="text" id="meta-album" list="meta-tr-dl-albums" value="${escapeAttr(track.album || "")}" placeholder="アルバム名" />
        </div>
        <div class="modal-row">
          <label for="meta-track-no">トラック番号</label>
          <div class="meta-stepper-wrap">
            <button type="button" class="btn meta-step-btn" data-step-target="meta-track-no" data-step-delta="-1" aria-label="減らす">−</button>
            <input type="text" id="meta-track-no" value="${escapeAttr(track.trackNo || "")}" placeholder="例: 1 または 1/12" inputmode="numeric" />
            <button type="button" class="btn meta-step-btn" data-step-target="meta-track-no" data-step-delta="1" aria-label="増やす">＋</button>
          </div>
        </div>
        <div class="modal-row">
          <label for="meta-disc-no">ディスク番号 (Disc)</label>
          <div class="meta-stepper-wrap">
            <button type="button" class="btn meta-step-btn" data-step-target="meta-disc-no" data-step-delta="-1" aria-label="減らす">−</button>
            <input type="text" id="meta-disc-no" value="${escapeAttr(track.discNo || "")}" placeholder="例: 1" inputmode="numeric" />
            <button type="button" class="btn meta-step-btn" data-step-target="meta-disc-no" data-step-delta="1" aria-label="増やす">＋</button>
          </div>
        </div>
        <div class="modal-row">
          <label for="meta-year">リリース年</label>
          <input type="text" id="meta-year" value="${escapeAttr(track.year || "")}" placeholder="例: 2024" inputmode="numeric" />
        </div>
        <div class="modal-row">
          <label for="meta-genre">ジャンル</label>
          <input type="text" id="meta-genre" list="meta-tr-dl-genres" value="${escapeAttr(track.genre || "")}" placeholder="ジャンル" />
        </div>
      </div>

      <div class="modal-row" style="background: rgba(255,255,255,0.03); border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px; margin-top: 6px;">
        <label for="meta-memo" style="font-weight: 600; color: var(--accent); display: flex; align-items: center; justify-content: space-between; margin-bottom: 4px;">
          <span>📝 メモ / バージョン情報 (Scrobble非対象)</span>
          <span style="font-size: 10px; font-weight: normal; color: var(--fg-muted);">曲名の横にバッジ表示</span>
        </label>
        <input type="text" id="meta-memo" value="${escapeAttr(track.memo || "")}" placeholder="例: 京都大作戦2025、Acoustic Ver.、Live at 武道館" style="width: 100%; box-sizing: border-box;" />
        <div style="font-size: 10px; color: var(--fg-muted); margin-top: 4px; line-height: 1.3;">
          ※Last.fm の scrobble や歌詞取得には本来の曲名・アーティスト名のみが送信され、メモは影響しません。
        </div>
      </div>

      <div class="modal-row" style="background: rgba(0, 113, 227, 0.05); border: 1px solid rgba(0, 113, 227, 0.2); border-radius: 8px; padding: 10px; margin-top: 8px; display: flex; justify-content: space-between; align-items: center;">
        <div>
          <div style="font-weight: 600; font-size: 12px; color: var(--fg); display: flex; align-items: center; gap: 6px;">
            <span>🔊 音量ノーマライズ</span>
            ${track.normalized ? `<span style="font-size: 10px; background: rgba(52, 168, 83, 0.15); color: #34a853; padding: 1px 6px; border-radius: 4px; font-weight: 600;">適用済 (${track.normalizedGainDb >= 0 ? "+" : ""}${track.normalizedGainDb}dB)</span>` : ""}
          </div>
          <div style="font-size: 11px; color: var(--fg-muted); margin-top: 2px;">基準曲に合わせて音量を均一化・最適化します</div>
        </div>
        <button type="button" class="btn" id="btn-meta-open-normalize" style="font-size: 11px; padding: 4px 10px; white-space: nowrap;">音量を調整…</button>
      </div>

      <div id="meta-tr-datalists-slot"></div>
    `;
    body.appendChild(formContent);

    // ライブラリ補完候補を非同期注入（表示を一切ブロックしない）
    buildDatalistsHtml("meta-tr").then((html) => {
      const slot = body.querySelector("#meta-tr-datalists-slot");
      if (slot && html) slot.innerHTML = html;
    });

    bindNumberSteppers(body);

    const refreshPasteTagButtons = () => {
      const hasTags = hasCopiedTrackTags();
      const b1 = body.querySelector("#btn-meta-paste-common");
      const b2 = body.querySelector("#btn-meta-paste-all");
      if (b1) b1.disabled = !hasTags;
      if (b2) b2.disabled = !hasTags;
    };

    // アートワークプレビュー描画
    const renderTrackArtPreview = () => {
      const box = body.querySelector("#meta-track-art-box");
      const status = body.querySelector("#meta-track-art-status");
      const removeBtn = body.querySelector("#btn-meta-track-remove-art");
      const copyBtn = body.querySelector("#btn-meta-track-copy-art");
      if (!box) return;

      if (localPreviewUrl) {
        try { URL.revokeObjectURL(localPreviewUrl); } catch {}
        localPreviewUrl = null;
      }

      let displayUrl = null;
      if (pendingArtworkDecoded && pendingArtworkDecoded.dataUrl) {
        displayUrl = pendingArtworkDecoded.dataUrl;
      } else if (pendingArtworkBlob instanceof Blob) {
        localPreviewUrl = URL.createObjectURL(pendingArtworkBlob);
        displayUrl = localPreviewUrl;
      } else if (pendingArtworkBlob === null) {
        displayUrl = null;
      } else {
        displayUrl = initialArtUrl;
      }

      if (displayUrl) {
        box.innerHTML = `<img src="${escapeAttr(displayUrl)}" style="width: 100%; height: 100%; object-fit: cover; display: block;" />`;
        if (removeBtn) removeBtn.style.display = "inline-flex";
        if (copyBtn) copyBtn.disabled = false;
      } else {
        box.innerHTML = `<div style="font-size: 26px;">🎵</div>`;
        if (removeBtn) removeBtn.style.display = "none";
        if (copyBtn) copyBtn.disabled = true;
      }

      if (status) {
        if (pendingArtworkBlob instanceof Blob) {
          const sizeKb = Math.round(pendingArtworkBlob.size / 1024);
          status.innerHTML = `<span style="color: var(--success); font-weight: 600;">✓ 新しい画像を設定中 (${sizeKb} KB)</span>`;
        } else if (pendingArtworkBlob === null) {
          status.innerHTML = `<span style="color: var(--danger); font-weight: 600;">✕ 画像を削除（未設定になります）</span>`;
        } else {
          status.textContent = initialArtUrl ? "現在の画像" : "画像なし";
        }
      }
    };

    renderTrackArtPreview();

    const acceptArtworkBlob = async (blob, label = "画像") => {
      recordArtworkDiagnostics({
        targetType: "track",
        targetId: track.id,
        fileType: blob.type || "unknown",
        fileSize: blob.size || 0,
        decoded: false,
        resized: false,
        saved: false,
        recordUpdated: false,
        syncQueued: false,
        rendered: false,
        errorName: null,
      });
      try {
        const decoded = await validateAndDecodeArtworkBlob(blob, { maxSize: 500 });
        pendingArtworkBlob = blob;
        pendingArtworkDecoded = decoded;
        recordArtworkDiagnostics({
          fileType: decoded.fileType,
          fileSize: decoded.fileSize,
          decoded: true,
          resized: true,
        });
        renderTrackArtPreview();
        toast(`${label}を設定しました。「保存」で反映されます`, "ok");
        return true;
      } catch (err) {
        recordArtworkDiagnostics({ errorName: err?.name || "ImageDecodeError" });
        toast(err?.message || "画像を読み込めませんでした", "err");
        return false;
      }
    };

    // ファイル選択
    const trackFileInput = body.querySelector("#meta-track-file-input");
    trackFileInput?.addEventListener("change", async (e) => {
      const file = e.target.files && e.target.files[0];
      e.target.value = "";
      if (!file) return;
      await acceptArtworkBlob(file, "画像");
    });

    // 画像貼り付け・コピー・検索・削除・D&D
    body.querySelector("#btn-meta-track-paste-art")?.addEventListener("click", async () => {
      const res = await readImageFromClipboard();
      if (res && res.blob) {
        await acceptArtworkBlob(res.blob, "クリップボード画像");
      } else {
        toast("クリップボードに画像が見つかりません（画像コピー後にもう一度押すか Ctrl+V / Cmd+V で貼付できます）", "info", 3200);
      }
    });

    body.querySelector("#btn-meta-track-copy-art")?.addEventListener("click", async () => {
      const src = pendingArtworkDecoded?.dataUrl || pendingArtworkBlob || track.artworkDataUrl || track.artworkBlob || initialArtUrl;
      const res = await copyArtworkToClipboard(src);
      if (res.ok) {
        toast(res.osCopied ? "画像をクリップボードにコピーしました" : "画像をアプリ内にコピーしました", "ok");
      } else {
        toast("コピーできる画像がありません", "warn");
      }
    });

    body.querySelector("#btn-meta-track-remove-art")?.addEventListener("click", () => {
      pendingArtworkBlob = null;
      pendingArtworkDecoded = null;
      renderTrackArtPreview();
      toast("画像を削除に設定しました", "info");
    });

    bindInlineArtworkSearch({
      container: body,
      getQueryContext: () => ({
        artist: body.querySelector("#meta-artist")?.value || track.artist || "",
        album: body.querySelector("#meta-album")?.value || track.album || "",
        title: body.querySelector("#meta-title")?.value || track.title || "",
      }),
      onSelectBlob: async (blob, label) => {
        await acceptArtworkBlob(blob, label);
      },
    });

    const artDropZone = body.querySelector("#meta-track-art-dropzone");
    if (artDropZone) {
      artDropZone.addEventListener("dragover", (e) => { e.preventDefault(); artDropZone.classList.add("is-dragover"); });
      artDropZone.addEventListener("dragleave", () => artDropZone.classList.remove("is-dragover"));
      artDropZone.addEventListener("drop", async (e) => {
        e.preventDefault();
        artDropZone.classList.remove("is-dragover");
        const extracted = await extractImageFromDataTransfer(e.dataTransfer);
        if (extracted?.blob) await acceptArtworkBlob(extracted.blob, "ドロップ画像");
      });
    }

    // タグコピペ・クイックツール
    body.querySelector("#btn-meta-copy-tags")?.addEventListener("click", () => {
      copyTrackTags({
        title: body.querySelector("#meta-title")?.value || "",
        artist: body.querySelector("#meta-artist")?.value || "",
        album: body.querySelector("#meta-album")?.value || "",
        albumArtist: body.querySelector("#meta-album-artist")?.value || "",
        trackNo: body.querySelector("#meta-track-no")?.value || "",
        discNo: body.querySelector("#meta-disc-no")?.value || "",
        year: body.querySelector("#meta-year")?.value || "",
        genre: body.querySelector("#meta-genre")?.value || "",
        memo: body.querySelector("#meta-memo")?.value || "",
        artworkDataUrl: pendingArtworkDecoded?.dataUrl || (pendingArtworkBlob === undefined ? track.artworkDataUrl : null),
        artworkBlob: pendingArtworkBlob instanceof Blob ? pendingArtworkBlob : (pendingArtworkBlob === undefined ? track.artworkBlob : null),
      });
      refreshPasteTagButtons();
      toast("この曲のタグ＆画像をコピーしました", "ok");
    });

    const applyCopiedTags = async (includeTitleAndTrackNo) => {
      const copied = getCopiedTrackTags();
      if (!copied) {
        toast("コピーされたタグがありません", "warn");
        return;
      }
      if (includeTitleAndTrackNo) {
        if (copied.title) body.querySelector("#meta-title").value = copied.title;
        if (copied.trackNo) body.querySelector("#meta-track-no").value = copied.trackNo;
        if (copied.memo !== undefined) body.querySelector("#meta-memo").value = copied.memo;
      }
      if (copied.artist) body.querySelector("#meta-artist").value = copied.artist;
      if (copied.album) body.querySelector("#meta-album").value = copied.album;
      if (copied.albumArtist) body.querySelector("#meta-album-artist").value = copied.albumArtist;
      if (copied.discNo) body.querySelector("#meta-disc-no").value = copied.discNo;
      if (copied.year) body.querySelector("#meta-year").value = copied.year;
      if (copied.genre) body.querySelector("#meta-genre").value = copied.genre;
      if (copied.artworkDataUrl || copied.artworkBlob) {
        const blob = copied.artworkBlob || dataUrlToBlob(copied.artworkDataUrl);
        if (blob) {
          pendingArtworkBlob = blob;
          pendingArtworkDecoded = copied.artworkDataUrl ? { dataUrl: copied.artworkDataUrl, fileType: blob.type || "image/jpeg", fileSize: blob.size } : null;
          renderTrackArtPreview();
        }
      }
      toast(includeTitleAndTrackNo ? "全タグを貼り付けました" : "共通タグ（歌手・アルバム・Disc・年・ジャンル・画像）を貼り付けました", "ok");
    };

    body.querySelector("#btn-meta-paste-common")?.addEventListener("click", () => applyCopiedTags(false));
    body.querySelector("#btn-meta-paste-all")?.addEventListener("click", () => applyCopiedTags(true));

    body.querySelector("#btn-meta-swap-ta")?.addEventListener("click", () => {
      const tEl = body.querySelector("#meta-title");
      const aEl = body.querySelector("#meta-artist");
      if (!tEl || !aEl) return;
      const tmp = tEl.value;
      tEl.value = aEl.value;
      aEl.value = tmp;
      toast("曲名とアーティストを入れ替えました", "info");
    });

    body.querySelector("#btn-meta-clean-file")?.addEventListener("click", () => {
      const tEl = body.querySelector("#meta-title");
      const aEl = body.querySelector("#meta-artist");
      const noEl = body.querySelector("#meta-track-no");
      const discEl = body.querySelector("#meta-disc-no");
      const source = (tEl?.value || track.originalName || "").trim();
      const cleaned = cleanTrackTitleAndNumber(source);
      if (cleaned.title && tEl) tEl.value = cleaned.title;
      if (cleaned.trackNo && noEl) noEl.value = cleaned.trackNo;
      if (cleaned.discNo && discEl) discEl.value = cleaned.discNo;
      if (cleaned.artist && aEl && (!aEl.value.trim() || aEl.value.includes("不明") || aEl.value.includes("Google Drive"))) {
        aEl.value = cleaned.artist;
      }
      toast("曲名・番号を整形しました", "info");
    });

    body.querySelector("#btn-sync-album-artist")?.addEventListener("click", () => {
      const aVal = body.querySelector("#meta-artist")?.value?.trim() || "";
      const aaEl = body.querySelector("#meta-album-artist");
      if (aaEl && aVal) {
        aaEl.value = aVal;
        toast("アルバムアーティストにコピーしました", "info");
      }
    });

    body.querySelector("#btn-meta-open-normalize")?.addEventListener("click", () => {
      openNormalizeModal(track, {
        onCompleted: (updated) => {
          Object.assign(track, updated);
          if (typeof onUpdated === "function") onUpdated(track);
        },
      });
    });

    // 自動検索ハンドラ
    const searchInput = body.querySelector("#meta-search-input");
    const searchBtn = body.querySelector("#btn-meta-search");
    const resultsContainer = body.querySelector("#meta-search-results");

    const performSearch = async () => {
      const q = searchInput.value.trim();
      if (!q) return;

      searchBtn.disabled = true;
      searchBtn.textContent = "検索中…";
      resultsContainer.style.display = "block";
      resultsContainer.innerHTML = `<div style="padding: 12px; text-align: center; color: var(--fg-muted); font-size: 11px;">候補を検索中…</div>`;

      try {
        const results = await searchTrackMetadata(q);
        if (results.length === 0) {
          resultsContainer.innerHTML = `<div style="padding: 12px; text-align: center; color: var(--fg-muted); font-size: 11px;">該当する曲が見つかりませんでした</div>`;
          return;
        }

        const itunesResults = results.filter((r) => r.source === "iTunes");
        const mbResults = results.filter((r) => r.source === "MusicBrainz");
        const defaultTab = itunesResults.length > 0 ? "itunes" : "mb";

        const renderItemList = (list, prefix) => {
          if (!list || list.length === 0) {
            return `<div style="padding: 10px; text-align: center; color: var(--fg-muted); font-size: 11px;">候補がありません</div>`;
          }
          return list.map((res, i) => `
            <div class="meta-search-item" data-source="${escapeAttr(prefix)}" data-idx="${i}" style="display: flex; align-items: center; justify-content: space-between; padding: 6px 8px; border-bottom: 1px solid var(--border); font-size: 11px; cursor: pointer; border-radius: 4px;">
              <div style="display: flex; align-items: center; gap: 8px; flex: 1; min-width: 0;">
                <div style="width: 34px; height: 34px; border-radius: 4px; overflow: hidden; background: rgba(255,255,255,0.06); display: flex; align-items: center; justify-content: center; flex-shrink: 0; font-size: 14px; position: relative;">
                  ${res.artworkUrl
                    ? `<img src="${escapeAttr(res.thumbUrl || res.artworkUrl)}" style="width: 100%; height: 100%; object-fit: cover; display: block;" data-img-fallback="next" /><div style="display: none; width: 100%; height: 100%; align-items: center; justify-content: center;">🎵</div>`
                    : `🎵`}
                </div>
                <div style="flex: 1; min-width: 0;">
                  <div style="font-weight: 600; color: var(--fg); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${escapeHtml(res.title)}</div>
                  <div style="color: var(--fg-muted); font-size: 10px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${escapeHtml(res.artist)} • ${escapeHtml(res.album || "アルバム不明")}${res.year ? ` (${escapeHtml(res.year)})` : ""}${res.discNo && res.discNo !== "1" ? ` • Disc ${escapeHtml(res.discNo)}` : ""}</div>
                </div>
              </div>
              <button type="button" class="btn btn-apply-meta" data-source="${escapeAttr(prefix)}" data-idx="${i}" style="padding: 3px 8px; font-size: 10px; white-space: nowrap; margin-left: 6px;">反映</button>
            </div>
          `).join("");
        };

        resultsContainer.innerHTML = `
          <div class="meta-source-tabs" style="display: flex; gap: 4px; border-bottom: 1px solid var(--border); margin-bottom: 6px; padding-bottom: 6px;">
            <button type="button" class="btn btn-source-tab ${defaultTab === "itunes" ? "primary" : ""}" data-tab="itunes" style="padding: 3px 8px; font-size: 11px; flex: 1;">🍎 iTunes (${itunesResults.length})</button>
            <button type="button" class="btn btn-source-tab ${defaultTab === "mb" ? "primary" : ""}" data-tab="mb" style="padding: 3px 8px; font-size: 11px; flex: 1;">🧠 MusicBrainz (${mbResults.length})</button>
          </div>
          <div id="meta-tab-pane-itunes" style="display: ${defaultTab === "itunes" ? "block" : "none"};">${renderItemList(itunesResults, "itunes")}</div>
          <div id="meta-tab-pane-mb" style="display: ${defaultTab === "mb" ? "block" : "none"};">${renderItemList(mbResults, "mb")}</div>
        `;

        resultsContainer.querySelectorAll(".btn-source-tab").forEach((tabBtn) => {
          tabBtn.addEventListener("click", () => {
            resultsContainer.querySelectorAll(".btn-source-tab").forEach((b) => b.classList.remove("primary"));
            tabBtn.classList.add("primary");
            const tab = tabBtn.dataset.tab;
            const paneItunes = resultsContainer.querySelector("#meta-tab-pane-itunes");
            const paneMb = resultsContainer.querySelector("#meta-tab-pane-mb");
            if (paneItunes) paneItunes.style.display = tab === "itunes" ? "block" : "none";
            if (paneMb) paneMb.style.display = tab === "mb" ? "block" : "none";
          });
        });

        resultsContainer.querySelectorAll(".btn-apply-meta").forEach((btn) => {
          btn.addEventListener("click", async (e) => {
            e.stopPropagation();
            const source = btn.dataset.source;
            const idx = parseInt(btn.dataset.idx, 10);
            const targetList = source === "itunes" ? itunesResults : mbResults;
            const sel = targetList[idx];
            if (!sel) return;

            body.querySelector("#meta-title").value = sel.title || "";
            body.querySelector("#meta-artist").value = sel.artist || "";
            body.querySelector("#meta-album").value = sel.album || "";
            body.querySelector("#meta-album-artist").value = sel.albumArtist || sel.artist || "";
            if (sel.trackNo) body.querySelector("#meta-track-no").value = sel.trackNo;
            if (sel.discNo) body.querySelector("#meta-disc-no").value = sel.discNo;
            if (sel.year) body.querySelector("#meta-year").value = sel.year;
            if (sel.genre) body.querySelector("#meta-genre").value = sel.genre;

            if (sel.artworkUrl) {
              btn.textContent = "画像取得…";
              const blob = await fetchArtworkBlob(sel.hiResArtworkUrl || sel.artworkUrl);
              if (blob) {
                pendingArtworkBlob = blob;
                pendingArtworkDecoded = null;
                renderTrackArtPreview();
              }
            }

            toast(`「${sel.title}」(${sel.source}) の情報を反映しました`, "ok");
            resultsContainer.style.display = "none";
          });
        });
      } catch (err) {
        resultsContainer.innerHTML = `<div style="padding: 8px; color: var(--danger); font-size: 11px;">検索エラー: ${escapeHtml(err.message)}</div>`;
      } finally {
        searchBtn.disabled = false;
        searchBtn.textContent = "検索";
      }
    };

    searchBtn.addEventListener("click", performSearch);
    searchInput.addEventListener("keydown", (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Enter") { e.preventDefault(); performSearch(); }
    });

    // 保存コア処理
    const saveCurrentTrack = async () => {
      if (isSaving) return false;
      isSaving = true;
      try {
        const title = body.querySelector("#meta-title").value.trim() || "(無題)";
        const artist = body.querySelector("#meta-artist").value.trim() || "(不明アーティスト)";
        const album = body.querySelector("#meta-album").value.trim();
        const albumArtist = body.querySelector("#meta-album-artist").value.trim();
        const trackNo = body.querySelector("#meta-track-no").value.trim();
        const discNo = body.querySelector("#meta-disc-no").value.trim();
        const year = body.querySelector("#meta-year").value.trim();
        const genre = body.querySelector("#meta-genre").value.trim();
        const memo = body.querySelector("#meta-memo")?.value.trim() || "";

        const patch = {
          title,
          artist,
          album,
          albumArtist,
          trackNo,
          discNo,
          year,
          genre,
          memo,
          userEdited: true,
        };

        if (pendingArtworkBlob !== undefined) {
          if (pendingArtworkBlob instanceof Blob) {
            const decoded = pendingArtworkDecoded || (await validateAndDecodeArtworkBlob(pendingArtworkBlob, { maxSize: 500 }));
            patch.artworkDataUrl = decoded.dataUrl;
            patch.artworkBlob = null;
            patch._noEmbeddedArt = false;
            patch.artworkUpdatedAt = Date.now();
            recordArtworkDiagnostics({
              targetType: "track",
              targetId: track.id,
              fileType: decoded.fileType,
              fileSize: decoded.fileSize,
              decoded: true,
              resized: true,
              saved: false,
              recordUpdated: false,
              syncQueued: false,
              rendered: false,
              errorName: null,
            });
          } else {
            patch.artworkBlob = null;
            patch.artworkDataUrl = null;
            patch._noEmbeddedArt = true;
            patch.artworkUpdatedAt = Date.now();
          }
        }

        releaseArtwork(track.id);
        await updateTrack(track.id, patch);
        releaseArtwork(track.id);
        recordLibraryModified();
        if (pendingArtworkBlob instanceof Blob) {
          recordArtworkDiagnostics({ saved: true, recordUpdated: true, syncQueued: true });
        }
        const updatedTrack = { ...track, ...patch };
        Object.assign(track, patch);

        const cur = appState.get().currentTrack;
        if (cur && cur.id === track.id) {
          releaseArtwork(cur.id);
          appState.set({ currentTrack: updatedTrack });
        }

        const rejectedTrack = appState.get().scrobbleRejectedTrack;
        if (
          (rejectedTrack && rejectedTrack.id === track.id) ||
          (cur && cur.id === track.id && appState.get().scrobbleResult === "ignored")
        ) {
          retryScrobbleForTrack(updatedTrack).catch((err) => {
            console.warn("[meta-edit] 自動再スクロブルエラー:", err);
          });
        }

        if (localPreviewUrl) try { URL.revokeObjectURL(localPreviewUrl); } catch {}
        toast("メタデータを更新しました", "ok");
        if (typeof onUpdated === "function") onUpdated(track);
        if (pendingArtworkBlob instanceof Blob) {
          recordArtworkDiagnostics({ rendered: true, errorName: null });
        }
        resolve(track);
        return true;
      } catch (err) {
        console.error("[metadata-editor] 保存エラー:", err);
        if (pendingArtworkBlob instanceof Blob) {
          recordArtworkDiagnostics({ errorName: err?.name || "MetadataSaveError" });
        }
        toast("保存に失敗しました: " + (err.message || err), "err");
        isSaving = false;
        return false;
      }
    };

    // 前の曲 / 保存して次へ のシームレス遷移
    const autoPlayChk = body.querySelector("#meta-nav-autoplay");
    autoPlayChk?.addEventListener("change", () => {
      autoPlayOnNav = !!autoPlayChk.checked;
    });

    const openAdjacentTrack = (nextIdx) => {
      const nextTrack = trackList[nextIdx];
      if (!nextTrack) return;
      if (autoPlayOnNav) {
        setQueueAndPlay(trackList, nextIdx).catch(() => {});
      }
      // 次の曲のエディタを開く（openModal が現在モーダルをクリーンアップして切り替える）
      setTimeout(() => {
        editTrackMetadata(nextTrack, onUpdated, { trackList, autoPlayOnNav });
      }, 0);
    };

    body.querySelector("#btn-meta-prev-track")?.addEventListener("click", () => {
      if (!hasPrev) return;
      openAdjacentTrack(currentIndex - 1);
    });

    body.querySelector("#btn-meta-save-next")?.addEventListener("click", async () => {
      if (!hasNext) return;
      const saved = await saveCurrentTrack();
      if (saved) {
        openAdjacentTrack(currentIndex + 1);
      }
    });

    // モーダル全体の paste (画像貼付) & Ctrl/Cmd+S (即保存)
    onModalPaste = async (e) => {
      const dt = e.clipboardData;
      if (!dt) return;
      const hasFileImg = Array.from(dt.items || []).some((it) => it.kind === "file" && it.type.startsWith("image/"));
      if (hasFileImg) {
        e.preventDefault();
      } else {
        const tag = document.activeElement?.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA") return;
      }
      const extracted = await extractImageFromDataTransfer(dt);
      if (extracted?.blob) {
        await acceptArtworkBlob(extracted.blob, "貼り付け画像");
      }
    };
    onModalKeydown = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        saveCurrentTrack().then((ok) => {
          if (ok && modalRef?.close) modalRef.close();
        });
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("paste", onModalPaste);
      document.addEventListener("keydown", onModalKeydown);
    }

    const modalRef = openModal({
      title: "曲の情報を編集",
      body,
      modalClass: "modal--wide",
      onClose: () => {
        listenBar.destroy();
        if (onModalPaste && typeof document !== "undefined") {
          document.removeEventListener("paste", onModalPaste);
          onModalPaste = null;
        }
        if (onModalKeydown && typeof document !== "undefined") {
          document.removeEventListener("keydown", onModalKeydown);
          onModalKeydown = null;
        }
        if (localPreviewUrl) {
          try { URL.revokeObjectURL(localPreviewUrl); } catch {}
          localPreviewUrl = null;
        }
      },
      actions: [
        {
          label: "🗑 曲を削除",
          danger: true,
          onClick: async () => {
            const confirmed = window.confirm(`「${track.title || "(無題)"}」をライブラリから完全に削除しますか？\n（本体・Google Drive音源データは保持されます）`);
            if (!confirmed) return false;
            if (appState.get().currentTrack?.id === track.id) {
              stopPlayback();
            }
            try {
              const delRes = await deleteTrack(track.id);
              await removeTrackFromAllPlaylists(track.id).catch(() => {});
              releaseArtwork(track.id);
              recordLibraryModified();
              if (delRes && delRes.tombstoneSaved === false) {
                toast("曲は削除されましたが、端末間同期用の削除履歴を保存できませんでした。別端末から曲が復活する可能性があります。", "warn");
              } else {
                toast("曲を削除しました", "ok");
              }
              if (typeof onUpdated === "function") onUpdated(null);
              resolve(null);
              return true;
            } catch (err) {
              console.warn("曲削除失敗:", err);
              toast("削除に失敗しました", "err");
              return false;
            }
          },
        },
        {
          label: "キャンセル",
          onClick: () => {
            resolve(null);
          },
        },
        {
          label: "保存",
          primary: true,
          onClick: saveCurrentTrack,
        },
      ],
    });

    modalRef.then(() => {
      resolve(null);
    });
  });
}

/**
 * アルバム全体の一括メタデータ編集モーダルを表示（各曲試聴・ディスク番号・コピペ・一括ツール対応）
 * @param {object} album
 * @param {(updatedAlbum: object|null) => void} [onUpdated]
 * @returns {Promise<object|null>}
 */
export function editAlbumMetadata(album, onUpdated) {
  if (!album || !album.tracks || album.tracks.length === 0) return Promise.resolve(null);

  return new Promise((resolve) => {
    let isSaving = false;
    let pendingArtworkBlob = undefined;
    let pendingArtworkDecoded = null;
    const currentArtTrack = album.artworkTrack || album.tracks.find((t) => t.artworkBlob || t.artworkDataUrl);
    const initialArtUrl = currentArtTrack ? getArtworkUrl(currentArtTrack) : null;
    let localPreviewUrl = null;
    let onModalPaste = null;
    let onModalKeydown = null;

    const body = document.createElement("div");
    body.className = "metadata-form";

    const validArtists = [...new Set(album.tracks.map((t) => String(t?.artist || "").trim()).filter((a) => a && a !== "(不明アーティスト)" && a !== "true"))];
    const commonArtist = validArtists.length === 1 ? validArtists[0] : (validArtists.length === 0 && album.albumArtist ? album.albumArtist : "");

    const cleanArtist = cleanQuery(album.albumArtist || "");
    const cleanAlb = cleanQuery(album.title || "");
    const initialQuery = `${cleanArtist ? cleanArtist + " " : ""}${cleanAlb !== "Google Drive" ? cleanAlb : ""}`.trim();

    let trackListElRef = null;
    const listenBar = createInlineListenBar({
      defaultTrack: album.tracks[0],
      queueTracks: album.tracks,
      onStateSync: (s) => syncBulkRowsPlayingState(trackListElRef, s),
    });
    body.appendChild(listenBar.el);

    const formContent = document.createElement("div");
    formContent.innerHTML = `
      <div class="meta-quick-bar" style="justify-content: space-between;">
        <span style="font-size: 11px; color: var(--fg-muted);">
          全 <strong>${album.tracks.length} 曲</strong> を一括編集（各曲の ▶ で聴きながら編集できます）
        </span>
        <div style="display:flex; gap:5px; flex-wrap:wrap;">
          <button type="button" class="btn meta-mini-btn" id="btn-meta-alb-copy-tags">📋 タグコピー</button>
          <button type="button" class="btn meta-mini-btn" id="btn-meta-alb-paste-tags" ${hasCopiedTrackTags() ? "" : "disabled"}>📥 タグ貼付</button>
        </div>
      </div>

      <!-- MusicBrainz / iTunes アルバム自動検索ボックス -->
      <div class="meta-section-card">
        <div class="meta-section-label">🌐 アルバム＆曲目を自動検索 (iTunes JP/US・MusicBrainz)</div>
        <div style="display: flex; gap: 6px;">
          <input type="text" id="meta-alb-search-input" value="${escapeAttr(initialQuery)}" placeholder="アルバム名やアーティスト名を入力…" style="flex: 1; font-size: 12px; padding: 6px 8px; border-radius: 6px; border: 1px solid var(--border); background: var(--bg); color: var(--fg);" />
          <button type="button" class="btn primary" id="btn-meta-alb-search" style="padding: 4px 10px; font-size: 12px; white-space: nowrap;">検索</button>
        </div>
        <div id="meta-alb-search-results" style="max-height: 190px; overflow-y: auto; margin-top: 8px; display: none;"></div>
      </div>

      <!-- アルバムジャケット画像プレビュー & コピペ・検索 -->
      <div class="modal-row meta-section-card" id="meta-alb-art-dropzone">
        <label class="meta-section-label">🖼 アルバムジャケット画像（全曲一括・Ctrl/Cmd+V・ドロップ対応）</label>
        <div style="display: flex; align-items: center; gap: 12px;">
          <div id="meta-alb-art-box" style="width: 72px; height: 72px; border-radius: 8px; border: 1px solid var(--border); background: rgba(255,255,255,0.05); display: flex; align-items: center; justify-content: center; overflow: hidden; flex-shrink: 0; box-shadow: 0 2px 6px rgba(0,0,0,0.2);"></div>
          <div style="display: flex; flex-direction: column; gap: 6px; flex: 1; min-width: 0;">
            <div style="display: flex; gap: 5px; align-items: center; flex-wrap: wrap;">
              <button type="button" class="btn meta-mini-btn" data-act="toggle-art-search">🔍 画像検索</button>
              <button type="button" class="btn meta-mini-btn" id="btn-meta-alb-paste-art">📋 貼付</button>
              <button type="button" class="btn meta-mini-btn" id="btn-meta-alb-copy-art">📄 コピー</button>
              <label for="meta-alb-file-input" class="btn meta-mini-btn" style="cursor: pointer; display: inline-flex; align-items: center; margin: 0;">📁 選択</label>
              <input type="file" id="meta-alb-file-input" accept="image/png, image/jpeg, image/webp, image/gif, image/*" style="display: none;" />
              <button type="button" class="btn danger meta-mini-btn" id="btn-meta-alb-remove-art">✕ 削除</button>
            </div>
            <div id="meta-alb-art-status" style="font-size: 11px; color: var(--fg-muted); line-height: 1.3;">現在のアルバム画像</div>
          </div>
        </div>
        <div class="meta-inline-art-search" hidden style="margin-top:8px; padding-top:8px; border-top:1px solid var(--border);">
          <div style="display:flex; gap:6px; margin-bottom:6px;">
            <input type="text" class="meta-art-q-input" placeholder="ジャケット検索キーワード…" style="flex:1; font-size:12px; padding:5px 8px;" />
            <button type="button" class="btn primary meta-art-q-btn meta-mini-btn">🔍 検索</button>
          </div>
          <div class="meta-art-q-status" style="font-size:11px; color:var(--fg-muted); margin-bottom:4px;"></div>
          <div class="meta-art-q-grid"></div>
        </div>
      </div>

      <div class="meta-fields-grid">
        <div class="modal-row meta-col-span-2">
          <label for="meta-alb-title">アルバム名</label>
          <input type="text" id="meta-alb-title" list="meta-alb-dl-albums" value="${escapeAttr(album.title || "")}" placeholder="アルバム名" />
        </div>
        <div class="modal-row">
          <label for="meta-alb-artist">アルバムアーティスト</label>
          <input type="text" id="meta-alb-artist" list="meta-alb-dl-artists" value="${escapeAttr(album.albumArtist || "")}" placeholder="アルバムアーティスト" />
        </div>
        <div class="modal-row">
          <label for="meta-alb-track-artist">全曲アーティスト統一 (任意)</label>
          <input type="text" id="meta-alb-track-artist" list="meta-alb-dl-artists" value="${escapeAttr(commonArtist)}" placeholder="${validArtists.length > 1 ? "空欄なら各曲の元の歌手を維持" : "全曲に適用するアーティスト名"}" />
        </div>
        <div class="modal-row">
          <label for="meta-alb-year">リリース年</label>
          <input type="text" id="meta-alb-year" value="${escapeAttr(album.year || "")}" placeholder="例: 2024" inputmode="numeric" />
        </div>
        <div class="modal-row">
          <label for="meta-alb-genre">ジャンル</label>
          <input type="text" id="meta-alb-genre" list="meta-alb-dl-genres" value="${escapeAttr(album.genre || "")}" placeholder="ジャンル" />
        </div>
      </div>

      <!-- 収録曲の個別タイトル・ディスク番号・トラック番号一括編集リスト -->
      <div class="modal-row" style="margin-top: 12px; border-top: 1px solid var(--border); padding-top: 10px;">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px; gap: 6px; flex-wrap: wrap;">
          <label style="font-size: 12px; font-weight: 600; color: var(--accent); margin: 0;">
            🎵 収録曲の個別編集 — 試聴・Disc・番号・曲名 (${album.tracks.length}曲)
          </label>
          <span style="font-size: 10px; color: var(--fg-muted);">Enter / ↑↓ で上下の曲へ移動</span>
        </div>

        ${renderBulkToolsHtml(album.tracks.length)}

        <div class="meta-tracklist-header">
          <span class="meta-th-play"></span>
          <span class="meta-th-disc" title="ディスク番号">D</span>
          <span class="meta-th-no" title="トラック番号">#</span>
          <span class="meta-th-title">曲名</span>
          <span class="meta-th-artist">アーティスト</span>
          <span class="meta-th-memo">メモ</span>
        </div>
        <div class="meta-album-tracklist" id="meta-alb-tracklist">
          ${album.tracks.map((t, i) => renderBulkTrackRowHtml(t, i)).join("")}
        </div>
      </div>

      <div id="meta-alb-datalists-slot"></div>
    `;
    body.appendChild(formContent);

    trackListElRef = body.querySelector("#meta-alb-tracklist");
    syncBulkRowsPlayingState(trackListElRef, appState.get());
    bindBulkTracklistTools(body, "#meta-alb-tracklist", album.tracks, listenBar);

    buildDatalistsHtml("meta-alb").then((html) => {
      const slot = body.querySelector("#meta-alb-datalists-slot");
      if (slot && html) slot.innerHTML = html;
    });

    // アートワークプレビュー描画
    const renderAlbArtPreview = () => {
      const box = body.querySelector("#meta-alb-art-box");
      const status = body.querySelector("#meta-alb-art-status");
      const removeBtn = body.querySelector("#btn-meta-alb-remove-art");
      const copyBtn = body.querySelector("#btn-meta-alb-copy-art");
      if (!box) return;

      if (localPreviewUrl) {
        try { URL.revokeObjectURL(localPreviewUrl); } catch {}
        localPreviewUrl = null;
      }

      let displayUrl = null;
      if (pendingArtworkDecoded && pendingArtworkDecoded.dataUrl) {
        displayUrl = pendingArtworkDecoded.dataUrl;
      } else if (pendingArtworkBlob instanceof Blob) {
        localPreviewUrl = URL.createObjectURL(pendingArtworkBlob);
        displayUrl = localPreviewUrl;
      } else if (pendingArtworkBlob === null) {
        displayUrl = null;
      } else {
        displayUrl = initialArtUrl;
      }

      if (displayUrl) {
        box.innerHTML = `<img src="${escapeAttr(displayUrl)}" style="width: 100%; height: 100%; object-fit: cover; display: block;" />`;
        if (removeBtn) removeBtn.style.display = "inline-flex";
        if (copyBtn) copyBtn.disabled = false;
      } else {
        box.innerHTML = `<div style="font-size: 26px;">💿</div>`;
        if (removeBtn) removeBtn.style.display = "none";
        if (copyBtn) copyBtn.disabled = true;
      }

      if (status) {
        if (pendingArtworkBlob instanceof Blob) {
          const sizeKb = Math.round(pendingArtworkBlob.size / 1024);
          status.innerHTML = `<span style="color: var(--success); font-weight: 600;">✓ 新しい画像を設定中 (${sizeKb} KB、全曲に反映)</span>`;
        } else if (pendingArtworkBlob === null) {
          status.innerHTML = `<span style="color: var(--danger); font-weight: 600;">✕ 画像を削除（全曲から未設定になります）</span>`;
        } else {
          status.textContent = initialArtUrl ? "現在のアルバム画像" : "画像なし";
        }
      }
    };

    renderAlbArtPreview();

    const acceptAlbArtworkBlob = async (blob, label = "アルバム画像") => {
      recordArtworkDiagnostics({
        targetType: "album",
        targetId: album.key || album.title || album.tracks[0]?.id,
        fileType: blob.type || "unknown",
        fileSize: blob.size || 0,
        decoded: false,
        resized: false,
        saved: false,
        recordUpdated: false,
        syncQueued: false,
        rendered: false,
        errorName: null,
      });
      try {
        const decoded = await validateAndDecodeArtworkBlob(blob, { maxSize: 500 });
        pendingArtworkBlob = blob;
        pendingArtworkDecoded = decoded;
        recordArtworkDiagnostics({
          fileType: decoded.fileType,
          fileSize: decoded.fileSize,
          decoded: true,
          resized: true,
        });
        renderAlbArtPreview();
        toast(`${label}を設定しました。「全曲に一括保存」で反映されます`, "ok");
        return true;
      } catch (err) {
        recordArtworkDiagnostics({ errorName: err?.name || "ImageDecodeError" });
        toast(err?.message || "画像を読み込めませんでした", "err");
        return false;
      }
    };

    body.querySelector("#meta-alb-file-input")?.addEventListener("change", async (e) => {
      const file = e.target.files && e.target.files[0];
      e.target.value = "";
      if (!file) return;
      await acceptAlbArtworkBlob(file, "アルバム画像");
    });

    body.querySelector("#btn-meta-alb-paste-art")?.addEventListener("click", async () => {
      const res = await readImageFromClipboard();
      if (res && res.blob) {
        await acceptAlbArtworkBlob(res.blob, "クリップボード画像");
      } else {
        toast("クリップボードに画像が見つかりません（Ctrl+V / Cmd+V でも貼付できます）", "info", 3200);
      }
    });

    body.querySelector("#btn-meta-alb-copy-art")?.addEventListener("click", async () => {
      const src = pendingArtworkDecoded?.dataUrl || pendingArtworkBlob || currentArtTrack?.artworkDataUrl || currentArtTrack?.artworkBlob || initialArtUrl;
      const res = await copyArtworkToClipboard(src);
      if (res.ok) {
        toast(res.osCopied ? "アルバム画像をクリップボードにコピーしました" : "アルバム画像をアプリ内にコピーしました", "ok");
      } else {
        toast("コピーできる画像がありません", "warn");
      }
    });

    body.querySelector("#btn-meta-alb-remove-art")?.addEventListener("click", () => {
      pendingArtworkBlob = null;
      pendingArtworkDecoded = null;
      renderAlbArtPreview();
      toast("アルバム画像を削除に設定しました", "info");
    });

    bindInlineArtworkSearch({
      container: body,
      getQueryContext: () => ({
        artist: body.querySelector("#meta-alb-artist")?.value || album.albumArtist || "",
        album: body.querySelector("#meta-alb-title")?.value || album.title || "",
        title: "",
      }),
      onSelectBlob: async (blob, label) => {
        await acceptAlbArtworkBlob(blob, label);
      },
    });

    const albDropZone = body.querySelector("#meta-alb-art-dropzone");
    if (albDropZone) {
      albDropZone.addEventListener("dragover", (e) => { e.preventDefault(); albDropZone.classList.add("is-dragover"); });
      albDropZone.addEventListener("dragleave", () => albDropZone.classList.remove("is-dragover"));
      albDropZone.addEventListener("drop", async (e) => {
        e.preventDefault();
        albDropZone.classList.remove("is-dragover");
        const extracted = await extractImageFromDataTransfer(e.dataTransfer);
        if (extracted?.blob) await acceptAlbArtworkBlob(extracted.blob, "ドロップ画像");
      });
    }

    // アルバムタグコピー / 貼付
    body.querySelector("#btn-meta-alb-copy-tags")?.addEventListener("click", () => {
      copyTrackTags({
        album: body.querySelector("#meta-alb-title")?.value || "",
        albumArtist: body.querySelector("#meta-alb-artist")?.value || "",
        artist: body.querySelector("#meta-alb-track-artist")?.value || body.querySelector("#meta-alb-artist")?.value || "",
        year: body.querySelector("#meta-alb-year")?.value || "",
        genre: body.querySelector("#meta-alb-genre")?.value || "",
        artworkDataUrl: pendingArtworkDecoded?.dataUrl || (pendingArtworkBlob === undefined ? currentArtTrack?.artworkDataUrl : null),
        artworkBlob: pendingArtworkBlob instanceof Blob ? pendingArtworkBlob : (pendingArtworkBlob === undefined ? currentArtTrack?.artworkBlob : null),
      });
      const pasteBtn = body.querySelector("#btn-meta-alb-paste-tags");
      if (pasteBtn) pasteBtn.disabled = false;
      toast("アルバムのタグ＆画像をコピーしました", "ok");
    });

    body.querySelector("#btn-meta-alb-paste-tags")?.addEventListener("click", () => {
      const copied = getCopiedTrackTags();
      if (!copied) return;
      if (copied.album) body.querySelector("#meta-alb-title").value = copied.album;
      if (copied.albumArtist || copied.artist) body.querySelector("#meta-alb-artist").value = copied.albumArtist || copied.artist;
      if (copied.artist) body.querySelector("#meta-alb-track-artist").value = copied.artist;
      if (copied.year) body.querySelector("#meta-alb-year").value = copied.year;
      if (copied.genre) body.querySelector("#meta-alb-genre").value = copied.genre;
      if (copied.artworkDataUrl || copied.artworkBlob) {
        const blob = copied.artworkBlob || dataUrlToBlob(copied.artworkDataUrl);
        if (blob) {
          pendingArtworkBlob = blob;
          pendingArtworkDecoded = copied.artworkDataUrl ? { dataUrl: copied.artworkDataUrl, fileType: blob.type || "image/jpeg", fileSize: blob.size } : null;
          renderAlbArtPreview();
        }
      }
      toast("コピーしたタグ情報を貼り付けました", "ok");
    });

    // アルバム検索ハンドラ
    const searchInput = body.querySelector("#meta-alb-search-input");
    const searchBtn = body.querySelector("#btn-meta-alb-search");
    const resultsContainer = body.querySelector("#meta-alb-search-results");

    const performSearch = async () => {
      const q = searchInput.value.trim();
      if (!q) return;

      searchBtn.disabled = true;
      searchBtn.textContent = "検索中…";
      resultsContainer.style.display = "block";
      resultsContainer.innerHTML = `<div style="padding: 12px; text-align: center; color: var(--fg-muted); font-size: 11px;">アルバム候補を検索中…</div>`;

      try {
        const results = await searchAlbumMetadata(q);
        if (results.length === 0) {
          resultsContainer.innerHTML = `<div style="padding: 12px; text-align: center; color: var(--fg-muted); font-size: 11px;">該当するアルバムが見つかりませんでした</div>`;
          return;
        }

        const itunesResults = results.filter((r) => r.source === "iTunes");
        const mbResults = results.filter((r) => r.source === "MusicBrainz");
        const defaultTab = itunesResults.length > 0 ? "itunes" : "mb";

        const renderAlbumList = (list, prefix) => {
          if (!list || list.length === 0) {
            return `<div style="padding: 10px; text-align: center; color: var(--fg-muted); font-size: 11px;">候補がありません</div>`;
          }
          return list.map((res, i) => `
            <div class="meta-search-item" data-source="${escapeAttr(prefix)}" data-idx="${i}" style="display: flex; align-items: center; justify-content: space-between; padding: 6px 8px; border-bottom: 1px solid var(--border); font-size: 11px; cursor: pointer; border-radius: 4px;">
              <div style="display: flex; align-items: center; gap: 8px; flex: 1; min-width: 0;">
                <div style="width: 34px; height: 34px; border-radius: 4px; overflow: hidden; background: rgba(255,255,255,0.06); display: flex; align-items: center; justify-content: center; flex-shrink: 0; font-size: 14px; position: relative;">
                  ${res.artworkUrl
                    ? `<img src="${escapeAttr(res.thumbUrl || res.artworkUrl)}" style="width: 100%; height: 100%; object-fit: cover; display: block;" data-img-fallback="next" /><div style="display: none; width: 100%; height: 100%; align-items: center; justify-content: center;">💿</div>`
                    : `💿`}
                </div>
                <div style="flex: 1; min-width: 0;">
                  <div style="font-weight: 600; color: var(--fg); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${escapeHtml(res.title)}</div>
                  <div style="color: var(--fg-muted); font-size: 10px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${escapeHtml(res.artist)} • ${escapeHtml(res.year || "年不明")}${res.trackCount ? ` (${res.trackCount}曲)` : ""}</div>
                </div>
              </div>
              <button type="button" class="btn btn-apply-alb-meta" data-source="${escapeAttr(prefix)}" data-idx="${i}" style="padding: 3px 8px; font-size: 10px; white-space: nowrap; margin-left: 6px;">一括反映</button>
            </div>
          `).join("");
        };

        resultsContainer.innerHTML = `
          <div class="meta-source-tabs" style="display: flex; gap: 4px; border-bottom: 1px solid var(--border); margin-bottom: 6px; padding-bottom: 6px;">
            <button type="button" class="btn btn-alb-source-tab ${defaultTab === "itunes" ? "primary" : ""}" data-tab="itunes" style="padding: 3px 8px; font-size: 11px; flex: 1;">🍎 iTunes (${itunesResults.length})</button>
            <button type="button" class="btn btn-alb-source-tab ${defaultTab === "mb" ? "primary" : ""}" data-tab="mb" style="padding: 3px 8px; font-size: 11px; flex: 1;">🧠 MusicBrainz (${mbResults.length})</button>
          </div>
          <div id="meta-alb-tab-pane-itunes" style="display: ${defaultTab === "itunes" ? "block" : "none"};">${renderAlbumList(itunesResults, "itunes")}</div>
          <div id="meta-alb-tab-pane-mb" style="display: ${defaultTab === "mb" ? "block" : "none"};">${renderAlbumList(mbResults, "mb")}</div>
        `;

        resultsContainer.querySelectorAll(".btn-alb-source-tab").forEach((tabBtn) => {
          tabBtn.addEventListener("click", () => {
            resultsContainer.querySelectorAll(".btn-alb-source-tab").forEach((b) => b.classList.remove("primary"));
            tabBtn.classList.add("primary");
            const tab = tabBtn.dataset.tab;
            const paneItunes = resultsContainer.querySelector("#meta-alb-tab-pane-itunes");
            const paneMb = resultsContainer.querySelector("#meta-alb-tab-pane-mb");
            if (paneItunes) paneItunes.style.display = tab === "itunes" ? "block" : "none";
            if (paneMb) paneMb.style.display = tab === "mb" ? "block" : "none";
          });
        });

        resultsContainer.querySelectorAll(".btn-apply-alb-meta").forEach((btn) => {
          btn.addEventListener("click", async (e) => {
            e.stopPropagation();
            const source = btn.dataset.source;
            const idx = parseInt(btn.dataset.idx, 10);
            const targetList = source === "itunes" ? itunesResults : mbResults;
            const sel = targetList[idx];
            if (!sel) return;

            btn.textContent = "曲目取得中…";
            btn.disabled = true;

            body.querySelector("#meta-alb-title").value = sel.title || "";
            body.querySelector("#meta-alb-artist").value = sel.artist || "";
            body.querySelector("#meta-alb-track-artist").value = sel.artist || "";
            if (sel.year) body.querySelector("#meta-alb-year").value = sel.year;
            if (sel.genre) body.querySelector("#meta-alb-genre").value = sel.genre;

            if (sel.artworkUrl) {
              const blob = await fetchArtworkBlob(sel.hiResArtworkUrl || sel.artworkUrl);
              if (blob) {
                pendingArtworkBlob = blob;
                pendingArtworkDecoded = null;
                renderAlbArtPreview();
              }
            }

            const onlineTracks = await fetchAlbumTracklist(sel);
            if (onlineTracks && onlineTracks.length > 0) {
              const rows = body.querySelectorAll("#meta-alb-tracklist .meta-album-track-row");
              rows.forEach((row, rowIdx) => {
                const onlineSong = onlineTracks[rowIdx];
                if (onlineSong) {
                  const discInput = row.querySelector(".meta-track-disc-input");
                  const noInput = row.querySelector(".meta-track-no-input");
                  const titleInput = row.querySelector(".meta-track-title-input");
                  const artistInput = row.querySelector(".meta-track-artist-input");
                  if (discInput && onlineSong.discNo) discInput.value = onlineSong.discNo;
                  if (noInput && onlineSong.trackNo) noInput.value = onlineSong.trackNo;
                  if (titleInput && onlineSong.title) titleInput.value = onlineSong.title;
                  if (artistInput && onlineSong.artist) artistInput.value = onlineSong.artist;
                }
              });
              toast(`「${sel.title}」(${sel.source}) の情報と ${Math.min(rows.length, onlineTracks.length)} 曲の曲目・Discを反映しました`, "ok");
            } else {
              toast(`「${sel.title}」(${sel.source}) のアルバム情報を反映しました`, "ok");
            }

            btn.textContent = "一括反映";
            btn.disabled = false;
            resultsContainer.style.display = "none";
          });
        });
      } catch (err) {
        resultsContainer.innerHTML = `<div style="padding: 8px; color: var(--danger); font-size: 11px;">検索エラー: ${escapeHtml(err.message)}</div>`;
      } finally {
        searchBtn.disabled = false;
        searchBtn.textContent = "検索";
      }
    };

    searchBtn.addEventListener("click", performSearch);
    searchInput.addEventListener("keydown", (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Enter") { e.preventDefault(); performSearch(); }
    });

    const saveAlbum = async () => {
      if (isSaving) return false;
      isSaving = true;
      try {
        const albumName = body.querySelector("#meta-alb-title").value.trim() || "不明なアルバム";
        const albumArtist = body.querySelector("#meta-alb-artist").value.trim() || "不明なアーティスト";
        const trackArtist = body.querySelector("#meta-alb-track-artist").value.trim();
        const year = body.querySelector("#meta-alb-year").value.trim();
        const genre = body.querySelector("#meta-alb-genre").value.trim();

        const trackRows = body.querySelectorAll("#meta-alb-tracklist .meta-album-track-row");
        const trackPatchMap = new Map();
        trackRows.forEach((row) => {
          const tid = row.dataset.trackId;
          const discVal = row.querySelector(".meta-track-disc-input")?.value.trim();
          const noVal = row.querySelector(".meta-track-no-input")?.value.trim();
          const titleVal = row.querySelector(".meta-track-title-input")?.value.trim();
          const artistVal = row.querySelector(".meta-track-artist-input")?.value.trim();
          const memoVal = row.querySelector(".meta-track-memo-input")?.value.trim();
          trackPatchMap.set(tid, {
            discNo: discVal,
            trackNo: noVal,
            title: titleVal,
            artist: artistVal,
            memo: memoVal !== undefined ? memoVal : undefined,
          });
        });

        const basePatch = {
          album: albumName,
          albumArtist,
          year,
          userEdited: true,
        };
        if (genre) basePatch.genre = genre;
        if (pendingArtworkBlob !== undefined) {
          if (pendingArtworkBlob instanceof Blob) {
            const decoded = pendingArtworkDecoded || (await validateAndDecodeArtworkBlob(pendingArtworkBlob, { maxSize: 500 }));
            basePatch.artworkDataUrl = decoded.dataUrl;
            basePatch.artworkBlob = null;
            basePatch._noEmbeddedArt = false;
            basePatch.artworkUpdatedAt = Date.now();
            recordArtworkDiagnostics({
              targetType: "album",
              targetId: album.key || albumName,
              fileType: decoded.fileType,
              fileSize: decoded.fileSize,
              decoded: true,
              resized: true,
              saved: false,
              recordUpdated: false,
              syncQueued: false,
              rendered: false,
              errorName: null,
            });
          } else {
            basePatch.artworkBlob = null;
            basePatch.artworkDataUrl = null;
            basePatch._noEmbeddedArt = true;
            basePatch.artworkUpdatedAt = Date.now();
          }
        }

        const batchUpdates = [];
        for (const t of album.tracks) {
          const perTrack = trackPatchMap.get(t.id) || {};
          const individualPatch = { ...basePatch };
          if (perTrack.title) individualPatch.title = perTrack.title;
          if (perTrack.discNo !== undefined) individualPatch.discNo = perTrack.discNo;
          if (perTrack.trackNo !== undefined) individualPatch.trackNo = perTrack.trackNo;
          if (trackArtist) individualPatch.artist = trackArtist;
          else if (perTrack.artist) individualPatch.artist = perTrack.artist;
          if (perTrack.memo !== undefined) individualPatch.memo = perTrack.memo;

          batchUpdates.push({ id: t.id, patch: individualPatch });
        }
        await bulkUpdateTracks(batchUpdates);
        for (const item of batchUpdates) {
          const target = album.tracks.find((x) => x.id === item.id);
          if (target) Object.assign(target, item.patch);
          releaseArtwork(item.id);
        }
        recordLibraryModified();
        if (pendingArtworkBlob instanceof Blob) {
          recordArtworkDiagnostics({ saved: true, recordUpdated: true, syncQueued: true });
        }

        album.title = albumName;
        album.albumArtist = albumArtist;
        album.year = year;
        if (genre) album.genre = genre;
        if (pendingArtworkBlob !== undefined) {
          if (pendingArtworkBlob) {
            album.artworkTrack = { ...album.tracks[0], artworkBlob: null, artworkDataUrl: basePatch.artworkDataUrl || null };
          } else {
            album.artworkTrack = null;
          }
        }

        const cur = appState.get().currentTrack;
        const updatedCur = cur ? album.tracks.find((t) => t.id === cur.id) : null;
        if (updatedCur) {
          releaseArtwork(cur.id);
          appState.set({ currentTrack: { ...cur, ...updatedCur } });
        }

        toast(`${album.tracks.length} 曲のアルバム情報と曲名を更新しました`, "ok");
        if (typeof onUpdated === "function") onUpdated(album);
        if (pendingArtworkBlob instanceof Blob) {
          recordArtworkDiagnostics({ rendered: true, errorName: null });
        }
        resolve(album);
        return true;
      } catch (err) {
        console.error("[metadata-editor] アルバム一括保存エラー:", err);
        recordArtworkDiagnostics({ errorName: err?.code || err?.name || "SaveError", saved: false });
        toast("保存に失敗しました: " + (err.message || err), "err");
        isSaving = false;
        return false;
      }
    };

    onModalPaste = async (e) => {
      const dt = e.clipboardData;
      if (!dt) return;
      const hasFileImg = Array.from(dt.items || []).some((it) => it.kind === "file" && it.type.startsWith("image/"));
      if (!hasFileImg) {
        const tag = document.activeElement?.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA") return;
      }
      const extracted = await extractImageFromDataTransfer(dt);
      if (extracted?.blob) {
        e.preventDefault();
        await acceptAlbArtworkBlob(extracted.blob, "貼り付け画像");
      }
    };
    onModalKeydown = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        saveAlbum().then((ok) => {
          if (ok && modalRef?.close) modalRef.close();
        });
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("paste", onModalPaste);
      document.addEventListener("keydown", onModalKeydown);
    }

    const modalRef = openModal({
      title: "アルバム情報を一括編集",
      body,
      modalClass: "modal--wide",
      onClose: () => {
        listenBar.destroy();
        if (onModalPaste && typeof document !== "undefined") {
          document.removeEventListener("paste", onModalPaste);
          onModalPaste = null;
        }
        if (onModalKeydown && typeof document !== "undefined") {
          document.removeEventListener("keydown", onModalKeydown);
          onModalKeydown = null;
        }
        if (localPreviewUrl) {
          try { URL.revokeObjectURL(localPreviewUrl); } catch {}
          localPreviewUrl = null;
        }
      },
      actions: [
        {
          label: "🗑 アルバムを削除",
          danger: true,
          onClick: async () => {
            const confirmed = window.confirm(`アルバム「${album.title || "(無題)"}」と属する全 ${album.tracks.length} 曲をすべて削除しますか？\n（曲データは完全に削除されます）`);
            if (!confirmed) return false;
            for (const t of album.tracks) {
              if (appState.get().currentTrack?.id === t.id) stopPlayback();
              await deleteTrack(t.id);
              await removeTrackFromAllPlaylists(t.id).catch(() => {});
              releaseArtwork(t.id);
            }
            recordLibraryModified();
            toast(`アルバムと全 ${album.tracks.length} 曲を削除しました`, "ok");
            if (typeof onUpdated === "function") onUpdated(null);
            resolve(null);
            return true;
          },
        },
        {
          label: "キャンセル",
          onClick: () => {
            resolve(null);
          },
        },
        {
          label: "全曲に一括保存",
          primary: true,
          onClick: saveAlbum,
        },
      ],
    });

    modalRef.then(() => {
      resolve(null);
    });
  });
}

/**
 * 選択した任意の複数曲の一括メタデータ編集モーダルを表示（試聴・Disc・コピペ・一括ツール対応）
 * @param {Array<object>} tracks
 * @param {(updatedTracks: Array<object>|null) => void} [onUpdated]
 * @returns {Promise<Array<object>|null>}
 */
export function editSelectedTracksMetadata(tracks, onUpdated) {
  if (!Array.isArray(tracks) || tracks.length === 0) return Promise.resolve(null);

  return new Promise((resolve) => {
    let isSaving = false;
    let pendingArtworkBlob = undefined;
    let pendingArtworkDecoded = null;
    const currentArtTrack = tracks.find((t) => t && (t.artworkBlob || t.artworkDataUrl));
    const initialArtUrl = currentArtTrack ? getArtworkUrl(currentArtTrack) : null;
    let localPreviewUrl = null;
    let onModalPaste = null;
    let onModalKeydown = null;

    const validAlbums = [...new Set(tracks.map((t) => String(t?.album || "").trim()).filter((a) => a && a !== "true" && a !== "false" && a !== "Google Drive" && a !== "不明なアルバム"))];
    const commonAlbum = validAlbums.length === 1 ? validAlbums[0] : "";

    const validAlbumArtists = [...new Set(tracks.map((t) => String(t?.albumArtist || "").trim()).filter((a) => a && a !== "true"))];
    const commonAlbumArtist = validAlbumArtists.length === 1 ? validAlbumArtists[0] : "";

    const validArtists = [...new Set(tracks.map((t) => String(t?.artist || "").trim()).filter((a) => a && a !== "(不明アーティスト)" && a !== "true"))];
    const commonArtist = validArtists.length === 1 ? validArtists[0] : "";

    const validYears = [...new Set(tracks.map((t) => String(t?.year || "").trim()).filter(Boolean))];
    const commonYear = validYears.length === 1 ? validYears[0] : "";

    const validGenres = [...new Set(tracks.map((t) => String(t?.genre || "").trim()).filter(Boolean))];
    const commonGenre = validGenres.length === 1 ? validGenres[0] : "";

    const body = document.createElement("div");
    body.className = "metadata-form";

    const cleanArtist = cleanQuery(commonArtist || commonAlbumArtist || "");
    const cleanAlb = cleanQuery(commonAlbum || "");
    const initialQuery = `${cleanArtist ? cleanArtist + " " : ""}${cleanAlb}`.trim();

    let trackListElRef = null;
    const listenBar = createInlineListenBar({
      defaultTrack: tracks[0],
      queueTracks: tracks,
      onStateSync: (s) => syncBulkRowsPlayingState(trackListElRef, s),
    });
    body.appendChild(listenBar.el);

    const formContent = document.createElement("div");
    formContent.innerHTML = `
      <div class="meta-quick-bar" style="justify-content: space-between;">
        <span style="font-size: 11px; color: var(--fg-muted);">
          選択した <strong>${tracks.length} 曲</strong> を一括編集（各曲の ▶ で聴きながら編集できます）
        </span>
        <div style="display:flex; gap:5px; flex-wrap:wrap;">
          <button type="button" class="btn meta-mini-btn" id="btn-meta-sel-copy-tags">📋 タグコピー</button>
          <button type="button" class="btn meta-mini-btn" id="btn-meta-sel-paste-tags" ${hasCopiedTrackTags() ? "" : "disabled"}>📥 タグ貼付</button>
        </div>
      </div>

      <!-- MusicBrainz / iTunes アルバム自動検索ボックス -->
      <div class="meta-section-card">
        <div class="meta-section-label">🌐 アルバム＆曲目を自動検索 (iTunes JP/US・MusicBrainz)</div>
        <div style="display: flex; gap: 6px;">
          <input type="text" id="meta-sel-search-input" value="${escapeAttr(initialQuery)}" placeholder="アルバム名やアーティスト名を入力…" style="flex: 1; font-size: 12px; padding: 6px 8px; border-radius: 6px; border: 1px solid var(--border); background: var(--bg); color: var(--fg);" />
          <button type="button" class="btn primary" id="btn-meta-sel-search" style="padding: 4px 10px; font-size: 12px; white-space: nowrap;">検索</button>
        </div>
        <div id="meta-sel-search-results" style="max-height: 190px; overflow-y: auto; margin-top: 8px; display: none;"></div>
      </div>

      <!-- ジャケット画像プレビュー & コピペ・検索 -->
      <div class="modal-row meta-section-card" id="meta-sel-art-dropzone">
        <label class="meta-section-label">🖼 ジャケット画像（選択全曲に一括適用・Ctrl/Cmd+V・ドロップ対応）</label>
        <div style="display: flex; align-items: center; gap: 12px;">
          <div id="meta-sel-art-box" style="width: 68px; height: 68px; border-radius: 8px; border: 1px solid var(--border); background: rgba(255,255,255,0.05); display: flex; align-items: center; justify-content: center; overflow: hidden; flex-shrink: 0; box-shadow: 0 2px 6px rgba(0,0,0,0.2);"></div>
          <div style="display: flex; flex-direction: column; gap: 6px; flex: 1; min-width: 0;">
            <div style="display: flex; gap: 5px; align-items: center; flex-wrap: wrap;">
              <button type="button" class="btn meta-mini-btn" data-act="toggle-art-search">🔍 画像検索</button>
              <button type="button" class="btn meta-mini-btn" id="btn-meta-sel-paste-art">📋 貼付</button>
              <button type="button" class="btn meta-mini-btn" id="btn-meta-sel-copy-art">📄 コピー</button>
              <label for="meta-sel-file-input" class="btn meta-mini-btn" style="cursor: pointer; display: inline-flex; align-items: center; margin: 0;">📁 選択</label>
              <input type="file" id="meta-sel-file-input" accept="image/png, image/jpeg, image/webp, image/gif, image/*" style="display: none;" />
              <button type="button" class="btn danger meta-mini-btn" id="btn-meta-sel-remove-art">✕ 削除</button>
            </div>
            <div id="meta-sel-art-status" style="font-size: 11px; color: var(--fg-muted); line-height: 1.3;">変更しない場合は各曲の現在の画像を維持します</div>
          </div>
        </div>
        <div class="meta-inline-art-search" hidden style="margin-top:8px; padding-top:8px; border-top:1px solid var(--border);">
          <div style="display:flex; gap:6px; margin-bottom:6px;">
            <input type="text" class="meta-art-q-input" placeholder="ジャケット検索キーワード…" style="flex:1; font-size:12px; padding:5px 8px;" />
            <button type="button" class="btn primary meta-art-q-btn meta-mini-btn">🔍 検索</button>
          </div>
          <div class="meta-art-q-status" style="font-size:11px; color:var(--fg-muted); margin-bottom:4px;"></div>
          <div class="meta-art-q-grid"></div>
        </div>
      </div>

      <div class="meta-fields-grid">
        <div class="modal-row meta-col-span-2">
          <label for="meta-sel-album">アルバム名（入力すると選択した全 ${tracks.length} 曲に適用）</label>
          <input type="text" id="meta-sel-album" list="meta-sel-dl-albums" value="${escapeAttr(commonAlbum)}" placeholder="${validAlbums.length > 1 ? "複数のアルバムが選択中（入力すると一括変更）" : "新しいアルバム名を入力"}" />
        </div>
        <div class="modal-row">
          <label for="meta-sel-album-artist">アルバムアーティスト</label>
          <input type="text" id="meta-sel-album-artist" list="meta-sel-dl-artists" value="${escapeAttr(commonAlbumArtist || commonArtist)}" placeholder="アルバムアーティスト" />
        </div>
        <div class="modal-row">
          <label for="meta-sel-track-artist">選択曲のアーティスト統一 (任意)</label>
          <input type="text" id="meta-sel-track-artist" list="meta-sel-dl-artists" value="${escapeAttr(commonArtist)}" placeholder="${validArtists.length > 1 ? "空欄なら各曲の元の歌手を維持" : "全選択曲に適用するアーティスト名"}" />
        </div>
        <div class="modal-row">
          <label for="meta-sel-year">リリース年</label>
          <input type="text" id="meta-sel-year" value="${escapeAttr(commonYear)}" placeholder="例: 2024" inputmode="numeric" />
        </div>
        <div class="modal-row">
          <label for="meta-sel-genre">ジャンル</label>
          <input type="text" id="meta-sel-genre" list="meta-sel-dl-genres" value="${escapeAttr(commonGenre)}" placeholder="ジャンル" />
        </div>
      </div>

      <!-- 選択曲の個別タイトル・ディスク番号・トラック番号一括編集リスト -->
      <div class="modal-row" style="margin-top: 12px; border-top: 1px solid var(--border); padding-top: 10px;">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px; gap: 8px; flex-wrap: wrap;">
          <label style="font-size: 12px; font-weight: 600; color: var(--accent); margin: 0;">
            🎵 各曲の個別編集 — 試聴・Disc・番号・曲名・メモ (${tracks.length}曲)
          </label>
          <span style="font-size: 10px; color: var(--fg-muted);">Enter / ↑↓ で上下の曲へ移動</span>
        </div>

        ${renderBulkToolsHtml(tracks.length)}

        <div class="meta-tracklist-header">
          <span class="meta-th-play"></span>
          <span class="meta-th-disc" title="ディスク番号">D</span>
          <span class="meta-th-no" title="トラック番号">#</span>
          <span class="meta-th-title">曲名</span>
          <span class="meta-th-artist">アーティスト</span>
          <span class="meta-th-memo">メモ</span>
        </div>
        <div class="meta-album-tracklist" id="meta-sel-tracklist">
          ${tracks.map((t, i) => renderBulkTrackRowHtml(t, i)).join("")}
        </div>
      </div>

      <div id="meta-sel-datalists-slot"></div>
    `;
    body.appendChild(formContent);

    trackListElRef = body.querySelector("#meta-sel-tracklist");
    syncBulkRowsPlayingState(trackListElRef, appState.get());
    bindBulkTracklistTools(body, "#meta-sel-tracklist", tracks, listenBar);

    buildDatalistsHtml("meta-sel").then((html) => {
      const slot = body.querySelector("#meta-sel-datalists-slot");
      if (slot && html) slot.innerHTML = html;
    });

    // アートワークプレビュー描画
    const renderSelArtPreview = () => {
      const box = body.querySelector("#meta-sel-art-box");
      const status = body.querySelector("#meta-sel-art-status");
      const removeBtn = body.querySelector("#btn-meta-sel-remove-art");
      const copyBtn = body.querySelector("#btn-meta-sel-copy-art");
      if (!box) return;

      if (localPreviewUrl) {
        try { URL.revokeObjectURL(localPreviewUrl); } catch {}
        localPreviewUrl = null;
      }

      let displayUrl = null;
      if (pendingArtworkDecoded && pendingArtworkDecoded.dataUrl) {
        displayUrl = pendingArtworkDecoded.dataUrl;
      } else if (pendingArtworkBlob instanceof Blob) {
        localPreviewUrl = URL.createObjectURL(pendingArtworkBlob);
        displayUrl = localPreviewUrl;
      } else if (pendingArtworkBlob === null) {
        displayUrl = null;
      } else {
        displayUrl = initialArtUrl;
      }

      if (displayUrl) {
        box.innerHTML = `<img src="${escapeAttr(displayUrl)}" style="width: 100%; height: 100%; object-fit: cover; display: block;" />`;
        if (removeBtn) removeBtn.style.display = "inline-flex";
        if (copyBtn) copyBtn.disabled = false;
      } else {
        box.innerHTML = `<div style="font-size: 26px;">💿</div>`;
        if (removeBtn) removeBtn.style.display = "none";
        if (copyBtn) copyBtn.disabled = true;
      }

      if (status) {
        if (pendingArtworkBlob instanceof Blob) {
          const sizeKb = Math.round(pendingArtworkBlob.size / 1024);
          status.innerHTML = `<span style="color: var(--success); font-weight: 600;">✓ 新しい画像を設定中 (${sizeKb} KB、選択曲すべてに反映)</span>`;
        } else if (pendingArtworkBlob === null) {
          status.innerHTML = `<span style="color: var(--danger); font-weight: 600;">✕ 画像を削除（選択曲から未設定になります）</span>`;
        } else {
          status.textContent = "変更しない場合は各曲の現在の画像を維持します";
        }
      }
    };

    renderSelArtPreview();

    const acceptSelArtworkBlob = async (blob, label = "画像") => {
      try {
        const decoded = await validateAndDecodeArtworkBlob(blob, { maxSize: 500 });
        pendingArtworkBlob = blob;
        pendingArtworkDecoded = decoded;
        recordArtworkDiagnostics({
          targetType: "album",
          targetId: commonAlbum || tracks[0]?.id || "selected",
          fileType: decoded.fileType,
          fileSize: decoded.fileSize,
          decoded: true,
          resized: true,
          saved: false,
          recordUpdated: false,
          syncQueued: false,
          rendered: true,
          errorName: null,
        });
        renderSelArtPreview();
        toast(`${label}を選択しました。「一括保存」で反映されます`, "ok");
        return true;
      } catch (err) {
        recordArtworkDiagnostics({
          targetType: "album",
          targetId: commonAlbum || tracks[0]?.id || "selected",
          fileType: blob.type || "unknown",
          fileSize: blob.size || 0,
          decoded: false,
          resized: false,
          saved: false,
          recordUpdated: false,
          syncQueued: false,
          rendered: false,
          errorName: err?.code || err?.name || "DecodeError",
        });
        toast(err?.message || "画像を読み込めませんでした", "err");
        return false;
      }
    };

    body.querySelector("#meta-sel-file-input")?.addEventListener("change", async (e) => {
      const file = e.target.files && e.target.files[0];
      e.target.value = "";
      if (!file) return;
      await acceptSelArtworkBlob(file, "画像");
    });

    body.querySelector("#btn-meta-sel-paste-art")?.addEventListener("click", async () => {
      const res = await readImageFromClipboard();
      if (res && res.blob) {
        await acceptSelArtworkBlob(res.blob, "クリップボード画像");
      } else {
        toast("クリップボードに画像が見つかりません（Ctrl+V / Cmd+V でも貼付できます）", "info", 3200);
      }
    });

    body.querySelector("#btn-meta-sel-copy-art")?.addEventListener("click", async () => {
      const src = pendingArtworkDecoded?.dataUrl || pendingArtworkBlob || currentArtTrack?.artworkDataUrl || currentArtTrack?.artworkBlob || initialArtUrl;
      const res = await copyArtworkToClipboard(src);
      if (res.ok) {
        toast(res.osCopied ? "画像をクリップボードにコピーしました" : "画像をアプリ内にコピーしました", "ok");
      } else {
        toast("コピーできる画像がありません", "warn");
      }
    });

    body.querySelector("#btn-meta-sel-remove-art")?.addEventListener("click", () => {
      pendingArtworkBlob = null;
      pendingArtworkDecoded = null;
      renderSelArtPreview();
      toast("画像を削除に設定しました", "info");
    });

    bindInlineArtworkSearch({
      container: body,
      getQueryContext: () => ({
        artist: body.querySelector("#meta-sel-album-artist")?.value || commonArtist || "",
        album: body.querySelector("#meta-sel-album")?.value || commonAlbum || "",
        title: tracks[0]?.title || "",
      }),
      onSelectBlob: async (blob, label) => {
        await acceptSelArtworkBlob(blob, label);
      },
    });

    const selDropZone = body.querySelector("#meta-sel-art-dropzone");
    if (selDropZone) {
      selDropZone.addEventListener("dragover", (e) => { e.preventDefault(); selDropZone.classList.add("is-dragover"); });
      selDropZone.addEventListener("dragleave", () => selDropZone.classList.remove("is-dragover"));
      selDropZone.addEventListener("drop", async (e) => {
        e.preventDefault();
        selDropZone.classList.remove("is-dragover");
        const extracted = await extractImageFromDataTransfer(e.dataTransfer);
        if (extracted?.blob) await acceptSelArtworkBlob(extracted.blob, "ドロップ画像");
      });
    }

    // タグコピー / 貼付
    body.querySelector("#btn-meta-sel-copy-tags")?.addEventListener("click", () => {
      copyTrackTags({
        album: body.querySelector("#meta-sel-album")?.value || "",
        albumArtist: body.querySelector("#meta-sel-album-artist")?.value || "",
        artist: body.querySelector("#meta-sel-track-artist")?.value || body.querySelector("#meta-sel-album-artist")?.value || "",
        year: body.querySelector("#meta-sel-year")?.value || "",
        genre: body.querySelector("#meta-sel-genre")?.value || "",
        artworkDataUrl: pendingArtworkDecoded?.dataUrl || (pendingArtworkBlob === undefined ? currentArtTrack?.artworkDataUrl : null),
        artworkBlob: pendingArtworkBlob instanceof Blob ? pendingArtworkBlob : (pendingArtworkBlob === undefined ? currentArtTrack?.artworkBlob : null),
      });
      const pasteBtn = body.querySelector("#btn-meta-sel-paste-tags");
      if (pasteBtn) pasteBtn.disabled = false;
      toast("タグ＆画像をコピーしました", "ok");
    });

    body.querySelector("#btn-meta-sel-paste-tags")?.addEventListener("click", () => {
      const copied = getCopiedTrackTags();
      if (!copied) return;
      if (copied.album) body.querySelector("#meta-sel-album").value = copied.album;
      if (copied.albumArtist || copied.artist) body.querySelector("#meta-sel-album-artist").value = copied.albumArtist || copied.artist;
      if (copied.artist) body.querySelector("#meta-sel-track-artist").value = copied.artist;
      if (copied.year) body.querySelector("#meta-sel-year").value = copied.year;
      if (copied.genre) body.querySelector("#meta-sel-genre").value = copied.genre;
      if (copied.artworkDataUrl || copied.artworkBlob) {
        const blob = copied.artworkBlob || dataUrlToBlob(copied.artworkDataUrl);
        if (blob) {
          pendingArtworkBlob = blob;
          pendingArtworkDecoded = copied.artworkDataUrl ? { dataUrl: copied.artworkDataUrl, fileType: blob.type || "image/jpeg", fileSize: blob.size } : null;
          renderSelArtPreview();
        }
      }
      toast("コピーしたタグ情報を貼り付けました", "ok");
    });

    // アルバム検索ハンドラ
    const searchInput = body.querySelector("#meta-sel-search-input");
    const searchBtn = body.querySelector("#btn-meta-sel-search");
    const resultsContainer = body.querySelector("#meta-sel-search-results");

    const performSearch = async () => {
      const q = searchInput.value.trim();
      if (!q) return;

      searchBtn.disabled = true;
      searchBtn.textContent = "検索中…";
      resultsContainer.style.display = "block";
      resultsContainer.innerHTML = `<div style="padding: 12px; text-align: center; color: var(--fg-muted); font-size: 11px;">アルバム候補を検索中…</div>`;

      try {
        const results = await searchAlbumMetadata(q);
        if (results.length === 0) {
          resultsContainer.innerHTML = `<div style="padding: 12px; text-align: center; color: var(--fg-muted); font-size: 11px;">該当するアルバムが見つかりませんでした</div>`;
          return;
        }

        const itunesResults = results.filter((r) => r.source === "iTunes");
        const mbResults = results.filter((r) => r.source === "MusicBrainz");
        const defaultTab = itunesResults.length > 0 ? "itunes" : "mb";

        const renderAlbumList = (list, prefix) => {
          if (!list || list.length === 0) {
            return `<div style="padding: 10px; text-align: center; color: var(--fg-muted); font-size: 11px;">候補がありません</div>`;
          }
          return list.map((res, i) => `
            <div class="meta-search-item" data-source="${escapeAttr(prefix)}" data-idx="${i}" style="display: flex; align-items: center; justify-content: space-between; padding: 6px 8px; border-bottom: 1px solid var(--border); font-size: 11px; cursor: pointer; border-radius: 4px;">
              <div style="display: flex; align-items: center; gap: 8px; flex: 1; min-width: 0;">
                <div style="width: 34px; height: 34px; border-radius: 4px; overflow: hidden; background: rgba(255,255,255,0.06); display: flex; align-items: center; justify-content: center; flex-shrink: 0; font-size: 14px; position: relative;">
                  ${res.artworkUrl
                    ? `<img src="${escapeAttr(res.thumbUrl || res.artworkUrl)}" style="width: 100%; height: 100%; object-fit: cover; display: block;" data-img-fallback="next" /><div style="display: none; width: 100%; height: 100%; align-items: center; justify-content: center;">💿</div>`
                    : `💿`}
                </div>
                <div style="flex: 1; min-width: 0;">
                  <div style="font-weight: 600; color: var(--fg); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${escapeHtml(res.title)}</div>
                  <div style="color: var(--fg-muted); font-size: 10px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${escapeHtml(res.artist)} • ${escapeHtml(res.year || "年不明")}${res.trackCount ? ` (${res.trackCount}曲)` : ""}</div>
                </div>
              </div>
              <button type="button" class="btn btn-apply-sel-meta" data-source="${escapeAttr(prefix)}" data-idx="${i}" style="padding: 3px 8px; font-size: 10px; white-space: nowrap; margin-left: 6px;">一括反映</button>
            </div>
          `).join("");
        };

        resultsContainer.innerHTML = `
          <div class="meta-source-tabs" style="display: flex; gap: 4px; border-bottom: 1px solid var(--border); margin-bottom: 6px; padding-bottom: 6px;">
            <button type="button" class="btn btn-sel-source-tab ${defaultTab === "itunes" ? "primary" : ""}" data-tab="itunes" style="padding: 3px 8px; font-size: 11px; flex: 1;">🍎 iTunes (${itunesResults.length})</button>
            <button type="button" class="btn btn-sel-source-tab ${defaultTab === "mb" ? "primary" : ""}" data-tab="mb" style="padding: 3px 8px; font-size: 11px; flex: 1;">🧠 MusicBrainz (${mbResults.length})</button>
          </div>
          <div id="meta-sel-tab-pane-itunes" style="display: ${defaultTab === "itunes" ? "block" : "none"};">${renderAlbumList(itunesResults, "itunes")}</div>
          <div id="meta-sel-tab-pane-mb" style="display: ${defaultTab === "mb" ? "block" : "none"};">${renderAlbumList(mbResults, "mb")}</div>
        `;

        resultsContainer.querySelectorAll(".btn-sel-source-tab").forEach((tabBtn) => {
          tabBtn.addEventListener("click", () => {
            resultsContainer.querySelectorAll(".btn-sel-source-tab").forEach((b) => b.classList.remove("primary"));
            tabBtn.classList.add("primary");
            const tab = tabBtn.dataset.tab;
            const paneItunes = resultsContainer.querySelector("#meta-sel-tab-pane-itunes");
            const paneMb = resultsContainer.querySelector("#meta-sel-tab-pane-mb");
            if (paneItunes) paneItunes.style.display = tab === "itunes" ? "block" : "none";
            if (paneMb) paneMb.style.display = tab === "mb" ? "block" : "none";
          });
        });

        resultsContainer.querySelectorAll(".btn-apply-sel-meta").forEach((btn) => {
          btn.addEventListener("click", async (e) => {
            e.stopPropagation();
            const source = btn.dataset.source;
            const idx = parseInt(btn.dataset.idx, 10);
            const targetList = source === "itunes" ? itunesResults : mbResults;
            const sel = targetList[idx];
            if (!sel) return;

            btn.textContent = "曲目取得中…";
            btn.disabled = true;

            body.querySelector("#meta-sel-album").value = sel.title || "";
            body.querySelector("#meta-sel-album-artist").value = sel.artist || "";
            body.querySelector("#meta-sel-track-artist").value = sel.artist || "";
            if (sel.year) body.querySelector("#meta-sel-year").value = sel.year;
            if (sel.genre) body.querySelector("#meta-sel-genre").value = sel.genre;

            if (sel.artworkUrl) {
              const blob = await fetchArtworkBlob(sel.hiResArtworkUrl || sel.artworkUrl);
              if (blob) {
                pendingArtworkBlob = blob;
                pendingArtworkDecoded = null;
                renderSelArtPreview();
              }
            }

            const onlineTracks = await fetchAlbumTracklist(sel);
            if (onlineTracks && onlineTracks.length > 0) {
              const rows = body.querySelectorAll("#meta-sel-tracklist .meta-album-track-row");
              rows.forEach((row, rowIdx) => {
                const onlineSong = onlineTracks[rowIdx];
                if (onlineSong) {
                  const discInput = row.querySelector(".meta-track-disc-input");
                  const noInput = row.querySelector(".meta-track-no-input");
                  const titleInput = row.querySelector(".meta-track-title-input");
                  const artistInput = row.querySelector(".meta-track-artist-input");
                  if (discInput && onlineSong.discNo) discInput.value = onlineSong.discNo;
                  if (noInput && onlineSong.trackNo) noInput.value = onlineSong.trackNo;
                  if (titleInput && onlineSong.title) titleInput.value = onlineSong.title;
                  if (artistInput && onlineSong.artist) artistInput.value = onlineSong.artist;
                }
              });
              toast(`「${sel.title}」(${sel.source}) の情報と曲目・Discを反映しました`, "ok");
            } else {
              toast(`「${sel.title}」(${sel.source}) のアルバム情報を反映しました`, "ok");
            }

            btn.textContent = "一括反映";
            btn.disabled = false;
            resultsContainer.style.display = "none";
          });
        });
      } catch (err) {
        resultsContainer.innerHTML = `<div style="padding: 8px; color: var(--danger); font-size: 11px;">検索エラー: ${escapeHtml(err.message)}</div>`;
      } finally {
        searchBtn.disabled = false;
        searchBtn.textContent = "検索";
      }
    };

    searchBtn.addEventListener("click", performSearch);
    searchInput.addEventListener("keydown", (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Enter") { e.preventDefault(); performSearch(); }
    });

    const saveSelected = async () => {
      if (isSaving) return false;
      isSaving = true;
      try {
        const albumName = body.querySelector("#meta-sel-album").value.trim();
        const albumArtist = body.querySelector("#meta-sel-album-artist").value.trim();
        const trackArtist = body.querySelector("#meta-sel-track-artist").value.trim();
        const year = body.querySelector("#meta-sel-year").value.trim();
        const genre = body.querySelector("#meta-sel-genre").value.trim();

        const trackRows = body.querySelectorAll("#meta-sel-tracklist .meta-album-track-row");
        const trackPatchMap = new Map();
        trackRows.forEach((row) => {
          const tid = row.dataset.trackId;
          const discVal = row.querySelector(".meta-track-disc-input")?.value.trim();
          const noVal = row.querySelector(".meta-track-no-input")?.value.trim();
          const titleVal = row.querySelector(".meta-track-title-input")?.value.trim();
          const artistVal = row.querySelector(".meta-track-artist-input")?.value.trim();
          const memoVal = row.querySelector(".meta-track-memo-input")?.value.trim();
          trackPatchMap.set(tid, {
            discNo: discVal,
            trackNo: noVal,
            title: titleVal,
            artist: artistVal,
            memo: memoVal !== undefined ? memoVal : undefined,
          });
        });

        const basePatch = {
          userEdited: true,
        };
        if (albumName || commonAlbum) basePatch.album = albumName;
        if (albumArtist || commonAlbumArtist) basePatch.albumArtist = albumArtist;
        if (year || commonYear) basePatch.year = year;
        if (genre || commonGenre) basePatch.genre = genre;

        if (pendingArtworkBlob !== undefined) {
          if (pendingArtworkBlob instanceof Blob) {
            const decoded = pendingArtworkDecoded || (await validateAndDecodeArtworkBlob(pendingArtworkBlob, { maxSize: 500 }));
            basePatch.artworkDataUrl = decoded.dataUrl;
            basePatch.artworkBlob = null;
            basePatch._noEmbeddedArt = false;
            basePatch.artworkUpdatedAt = Date.now();
            recordArtworkDiagnostics({
              targetType: "album",
              targetId: albumName || commonAlbum || tracks[0]?.id || "selected",
              fileType: decoded.fileType,
              fileSize: decoded.fileSize,
              decoded: true,
              resized: true,
              saved: false,
              recordUpdated: false,
              syncQueued: false,
              rendered: false,
              errorName: null,
            });
          } else {
            basePatch.artworkBlob = null;
            basePatch.artworkDataUrl = null;
            basePatch._noEmbeddedArt = true;
            basePatch.artworkUpdatedAt = Date.now();
          }
        }

        const batchUpdates = [];
        for (const t of tracks) {
          const perTrack = trackPatchMap.get(t.id) || {};
          const individualPatch = { ...basePatch };
          if (perTrack.title) individualPatch.title = perTrack.title;
          if (perTrack.discNo !== undefined) individualPatch.discNo = perTrack.discNo;
          if (perTrack.trackNo !== undefined) individualPatch.trackNo = perTrack.trackNo;
          if (trackArtist) individualPatch.artist = trackArtist;
          else if (perTrack.artist) individualPatch.artist = perTrack.artist;
          if (perTrack.memo !== undefined) individualPatch.memo = perTrack.memo;

          batchUpdates.push({ id: t.id, patch: individualPatch });
        }
        await bulkUpdateTracks(batchUpdates);
        for (const item of batchUpdates) {
          const target = tracks.find((x) => x.id === item.id);
          if (target) Object.assign(target, item.patch);
          releaseArtwork(item.id);
        }
        recordLibraryModified();
        if (pendingArtworkBlob instanceof Blob) {
          recordArtworkDiagnostics({ saved: true, recordUpdated: true, syncQueued: true });
        }

        const cur = appState.get().currentTrack;
        const updatedCur = cur ? tracks.find((t) => t.id === cur.id) : null;
        if (updatedCur) {
          releaseArtwork(cur.id);
          appState.set({ currentTrack: { ...cur, ...updatedCur } });
        }

        toast(`${tracks.length} 曲のメタデータを一括更新しました`, "ok");
        if (typeof onUpdated === "function") onUpdated(tracks);
        if (pendingArtworkBlob instanceof Blob) {
          recordArtworkDiagnostics({ rendered: true, errorName: null });
        }
        resolve(tracks);
        return true;
      } catch (err) {
        console.error("[metadata-editor] 選択曲一括保存エラー:", err);
        recordArtworkDiagnostics({ errorName: err?.code || err?.name || "SaveError", saved: false });
        toast("保存に失敗しました: " + (err.message || err), "err");
        isSaving = false;
        return false;
      }
    };

    onModalPaste = async (e) => {
      const dt = e.clipboardData;
      if (!dt) return;
      const hasFileImg = Array.from(dt.items || []).some((it) => it.kind === "file" && it.type.startsWith("image/"));
      if (!hasFileImg) {
        const tag = document.activeElement?.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA") return;
      }
      const extracted = await extractImageFromDataTransfer(dt);
      if (extracted?.blob) {
        e.preventDefault();
        await acceptSelArtworkBlob(extracted.blob, "貼り付け画像");
      }
    };
    onModalKeydown = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        saveSelected().then((ok) => {
          if (ok && modalRef?.close) modalRef.close();
        });
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("paste", onModalPaste);
      document.addEventListener("keydown", onModalKeydown);
    }

    const modalRef = openModal({
      title: `選択した ${tracks.length} 曲を一括編集`,
      body,
      modalClass: "modal--wide",
      onClose: () => {
        listenBar.destroy();
        if (onModalPaste && typeof document !== "undefined") {
          document.removeEventListener("paste", onModalPaste);
          onModalPaste = null;
        }
        if (onModalKeydown && typeof document !== "undefined") {
          document.removeEventListener("keydown", onModalKeydown);
          onModalKeydown = null;
        }
        if (localPreviewUrl) {
          try { URL.revokeObjectURL(localPreviewUrl); } catch {}
          localPreviewUrl = null;
        }
      },
      actions: [
        {
          label: "🗑 選択曲を削除",
          danger: true,
          onClick: async () => {
            const confirmed = window.confirm(`選択中の ${tracks.length} 曲をすべてライブラリから削除しますか？\n（曲データは完全に削除されます）`);
            if (!confirmed) return false;
            for (const t of tracks) {
              if (appState.get().currentTrack?.id === t.id) stopPlayback();
              await deleteTrack(t.id);
              await removeTrackFromAllPlaylists(t.id).catch(() => {});
              releaseArtwork(t.id);
            }
            recordLibraryModified();
            toast(`選択した ${tracks.length} 曲を削除しました`, "ok");
            if (typeof onUpdated === "function") onUpdated(null);
            resolve(null);
            return true;
          },
        },
        {
          label: "キャンセル",
          onClick: () => {
            resolve(null);
          },
        },
        {
          label: `選択した ${tracks.length} 曲に一括保存`,
          primary: true,
          onClick: saveSelected,
        },
      ],
    });

    modalRef.then(() => {
      resolve(null);
    });
  });
}
