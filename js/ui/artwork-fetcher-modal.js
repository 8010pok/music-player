/**
 * ジャケット画像（アートワーク）単独取得・更新モーダル
 *
 * - 曲名・アーティスト名・アルバム名から iTunes (JP/US) / MusicBrainz (Cover Art Archive) の高解像度ジャケット画像を高精度検索
 * - 候補画像プレビュー（マッチ度バッジ・壊れた画像の自動非表示・ダブルクリック即適用）
 * - クリップボードからの画像コピペ（貼り付けボタン / Ctrl+V・Cmd+V / 画像URL貼り付け / ドラッグ＆ドロップ / 現在の画像をコピー）
 * - 音源本体やタイトル・アーティスト・アルバム・メモなど他のメタデータは一切変更せず、画像のみを安全に更新
 * - アルバム単位または複数曲への一括適用に対応
 */

import { openModal, closeActiveModalSync, toast, escapeHtml, escapeAttr } from "./components.js";
import { searchArtworkCandidates, fetchArtworkBlob, cleanQuery, stripEditionNoise } from "../metadata/musicbrainz.js";
import { validateAndDecodeArtworkBlob } from "../metadata/util.js";
import { bulkUpdateTracks } from "../store/library-db.js";
import { releaseArtwork, getArtworkUrl, recordArtworkDiagnostics } from "./artwork-cache.js";
import { recordLibraryModified } from "../store/sync-service.js";
import { appState } from "../state.js";
import {
  copyArtworkToClipboard,
  readImageFromClipboard,
  extractImageFromDataTransfer,
  fetchImageBlobFromText,
  hasInAppCopiedArtwork,
} from "./clipboard-helper.js";

/**
 * ジャケット画像単独取得・変更モーダルを開く（オンライン高精度検索 + クリップボードコピペ + 端末画像選択）
 * @param {object} options
 * @param {Array<object>} options.tracks 対象のトラック配列（単一曲でも配列）
 * @param {string} [options.albumName] アルバム名（アルバム単位の場合）
 * @param {string} [options.artistName] アーティスト名
 * @param {"track"|"album"|"artist"|"multi"|"playlist"} [options.targetType] 対象種別
 * @param {() => void} [options.onUpdated] 更新完了後のコールバック
 */
export async function openArtworkFetcherModal({ tracks = [], albumName = "", artistName = "", targetType = "", onUpdated } = {}) {
  if (!Array.isArray(tracks) || tracks.length === 0) {
    toast("対象の曲がありません", "err");
    return;
  }

  const primaryTrack = tracks[0];
  const resolvedTargetType = targetType || (albumName ? "album" : artistName && tracks.length > 1 ? "artist" : tracks.length > 1 ? "multi" : "track");
  const targetId = albumName || (artistName && tracks.length > 1 ? artistName : primaryTrack.id);

  const rawArtist = artistName || primaryTrack.albumArtist || primaryTrack.artist || "";
  const rawAlbum = albumName || primaryTrack.album || "";
  const rawTitle = primaryTrack.title || primaryTrack.originalName || "";

  const defaultArtist = cleanQuery(rawArtist);
  const defaultAlbum = stripEditionNoise(cleanQuery(rawAlbum));
  const defaultTitle = stripEditionNoise(cleanQuery(rawTitle));

  const initialQuery = `${defaultArtist ? defaultArtist + " " : ""}${defaultAlbum || defaultTitle}`.trim();

  // 現在設定されている画像（コピーボタン用）
  const existingArtTrack = tracks.find((t) => t && (t.artworkDataUrl || t.artworkBlob || t.artworkUrl));
  const existingArtUrl = existingArtTrack ? getArtworkUrl(existingArtTrack) : null;

  // ワンタップ検索クエリプリセット
  const queryPresets = [];
  const addPreset = (label, q, mode) => {
    const trimmed = String(q || "").trim();
    if (!trimmed) return;
    if (queryPresets.some((p) => p.q === trimmed && p.mode === mode)) return;
    queryPresets.push({ label, q: trimmed, mode });
  };
  if (defaultArtist && defaultAlbum) addPreset("アーティスト+アルバム", `${defaultArtist} ${defaultAlbum}`, "album");
  if (defaultAlbum) addPreset("アルバム名のみ", defaultAlbum, "album");
  if (defaultArtist && defaultTitle && defaultTitle !== defaultAlbum) addPreset("アーティスト+曲名", `${defaultArtist} ${defaultTitle}`, "track");
  if (defaultTitle && defaultTitle !== defaultAlbum) addPreset("曲名のみ", defaultTitle, "track");
  if (defaultArtist) addPreset("アーティスト名", defaultArtist, "all");

  let activeSearchMode = defaultAlbum ? "all" : "track";

  const container = document.createElement("div");
  container.className = "artwork-fetcher-container";
  container.style.cssText = "display:flex; flex-direction:column; gap:10px; max-height:74vh; overflow-y:auto;";

  container.innerHTML = `
    <div style="font-size:0.84rem; color:var(--fg-muted, #9ca3af); line-height:1.45;">
      💡 メタデータは変更せず<strong>ジャケット画像のみ</strong>を更新します。
      対象: <strong>${tracks.length}曲</strong> (${escapeHtml(primaryTrack.title || "曲")}${tracks.length > 1 ? ` ほか${tracks.length - 1}曲` : ""})
    </div>

    <!-- 端末選択・コピペ・D&D バー -->
    <div id="art-drop-zone" class="art-paste-dropzone">
      <img id="art-local-preview" src="${existingArtUrl ? escapeAttr(existingArtUrl) : "./icons/icon-192.png"}" alt="" style="width:56px; height:56px; border-radius:8px; object-fit:cover; ${existingArtUrl ? "display:block;" : "display:none;"} flex-shrink:0; border:1px solid var(--border);" />
      <div style="flex:1; min-width:0;">
        <div style="font-size:0.82rem; font-weight:600; display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
          <span>📋 コピペ・端末画像</span>
          <span style="font-size:0.72rem; font-weight:400; color:var(--fg-muted);">Ctrl/Cmd+V または画像ドロップ対応</span>
        </div>
        <div id="art-local-filename" style="font-size:0.74rem; color:var(--fg-muted, #9ca3af); white-space:nowrap; overflow:hidden; text-overflow:ellipsis; margin-top:2px;">
          ${hasInAppCopiedArtwork() ? "コピー済みの画像があります。「貼り付け」ですぐ適用できます" : "コピーした画像・URLを貼り付け、または端末から選択"}
        </div>
        <div style="display:flex; gap:6px; flex-wrap:wrap; margin-top:6px;">
          <button type="button" class="btn primary" id="btn-art-paste-clip" style="font-size:0.78rem; padding:4px 10px;">📋 貼り付け</button>
          <button type="button" class="btn" id="btn-art-local-file" style="font-size:0.78rem; padding:4px 10px;">📁 画像を選択</button>
          <button type="button" class="btn" id="btn-art-url-toggle" style="font-size:0.78rem; padding:4px 10px;">🔗 URLから</button>
          ${existingArtUrl ? `<button type="button" class="btn" id="btn-art-copy-current" style="font-size:0.78rem; padding:4px 10px;">📄 今の画像をコピー</button>` : ""}
        </div>
      </div>
      <input type="file" id="art-local-file-input" accept="image/jpeg,image/png,image/webp,image/*" style="display:none;" />
    </div>

    <!-- 画像URL直接貼り付け欄（折りたたみ） -->
    <div id="art-url-row" style="display:none; gap:6px; align-items:center;">
      <input type="url" class="input" id="art-url-input" placeholder="画像のURL (https://...) を貼り付け" style="flex:1; font-size:0.82rem;" />
      <button type="button" class="btn primary" id="btn-art-url-load" style="font-size:0.8rem; padding:6px 10px; white-space:nowrap;">読込</button>
    </div>

    <!-- 高精度オンライン検索バー -->
    <div style="display:flex; flex-direction:column; gap:6px;">
      <div style="display:flex; gap:6px;">
        <input type="text" class="input" id="art-search-query" value="${escapeAttr(initialQuery)}" placeholder="アーティスト名 アルバム名・曲名で検索" style="flex:1;" />
        <button type="button" class="btn primary" id="art-search-btn" style="white-space:nowrap;">🔍 検索</button>
      </div>
      <div style="display:flex; align-items:center; justify-content:space-between; gap:6px; flex-wrap:wrap;">
        <div class="art-mode-tabs" role="tablist" aria-label="検索種別" style="display:flex; gap:4px;">
          <button type="button" class="art-mode-pill ${activeSearchMode === "all" ? "is-active" : ""}" data-mode="all">すべて</button>
          <button type="button" class="art-mode-pill ${activeSearchMode === "album" ? "is-active" : ""}" data-mode="album">アルバム</button>
          <button type="button" class="art-mode-pill ${activeSearchMode === "track" ? "is-active" : ""}" data-mode="track">曲</button>
        </div>
        ${queryPresets.length > 1 ? `
          <div class="art-preset-chips" style="display:flex; gap:4px; flex-wrap:wrap;">
            ${queryPresets.map((p, idx) => `<button type="button" class="art-preset-chip" data-preset-idx="${idx}" title="${escapeAttr(p.q)}">${escapeHtml(p.label)}</button>`).join("")}
          </div>
        ` : ""}
      </div>
    </div>

    <div id="art-search-status" style="font-size:0.8rem; color:var(--fg-muted, #9ca3af); min-height:1.2em;"></div>

    <div id="art-results-grid" style="display:grid; grid-template-columns:repeat(auto-fill, minmax(126px, 1fr)); gap:10px; min-height:120px;">
      <div style="grid-column:1/-1; text-align:center; padding:24px 0; color:var(--fg-muted, #9ca3af); font-size:0.86rem;">
        「検索」ボタンを押すか、画像を貼り付け・選択してください
      </div>
    </div>

    ${tracks.length > 1 ? `
      <label style="display:flex; align-items:center; gap:8px; font-size:0.84rem; cursor:pointer; user-select:none; margin-top:4px;">
        <input type="checkbox" id="art-apply-all-chk" checked />
        <span>選択中の全 ${tracks.length} 曲に同じアートワークを適用する</span>
      </label>
    ` : ""}
  `;

  let selectedResult = null;
  let selectedLocalBlob = null;
  let selectedLocalDecoded = null;
  let isApplying = false;
  let searchSeq = 0;

  // モーダル全体の paste リスナ（クローズ時に必ず解除）
  let onModalPaste = null;

  const modal = openModal({
    title: "🖼️ ジャケット画像を取得・変更",
    body: container,
    modalClass: "modal--wide",
    onClose: () => {
      if (onModalPaste && typeof document !== "undefined") {
        document.removeEventListener("paste", onModalPaste);
        onModalPaste = null;
      }
    },
    actions: [
      {
        label: "キャンセル",
        onClick: () => {},
      },
      {
        label: "この画像を適用",
        primary: true,
        id: "btn-art-apply",
        disabled: true,
        onClick: async () => {
          if (!selectedLocalDecoded && !selectedLocalBlob && (!selectedResult || !selectedResult.artworkUrl)) return false;
          if (isApplying) return false;

          const applyAll = tracks.length > 1 ? (container.querySelector("#art-apply-all-chk")?.checked !== false) : false;
          const targetTracks = applyAll ? tracks : [primaryTrack];

          isApplying = true;
          const applyBtn = modal.el ? modal.el.querySelector("#btn-art-apply") : document.getElementById("btn-art-apply");
          if (applyBtn) {
            applyBtn.disabled = true;
            applyBtn.textContent = selectedLocalDecoded ? "⏳ 画像を保存中…" : "⏳ 高画質画像を取得中…";
          }

          recordArtworkDiagnostics({
            targetType: resolvedTargetType,
            targetId,
            fileType: selectedLocalDecoded ? selectedLocalDecoded.fileType : "remote/url",
            fileSize: selectedLocalDecoded ? selectedLocalDecoded.fileSize : 0,
            decoded: !!selectedLocalDecoded,
            resized: !!selectedLocalDecoded,
            saved: false,
            recordUpdated: false,
            syncQueued: false,
            rendered: false,
            errorName: null,
          });

          try {
            let dataUrl = null;
            if (selectedLocalDecoded && selectedLocalDecoded.dataUrl) {
              dataUrl = selectedLocalDecoded.dataUrl;
            } else if (selectedLocalBlob) {
              const decoded = await validateAndDecodeArtworkBlob(selectedLocalBlob, { maxSize: 600 });
              dataUrl = decoded.dataUrl;
              recordArtworkDiagnostics({
                fileType: decoded.fileType,
                fileSize: decoded.fileSize,
                decoded: true,
                resized: true,
              });
            } else {
              toast("高解像度画像をダウンロードしています…", "info", 2000);
              const downloadUrl = selectedResult.hiResArtworkUrl || selectedResult.artworkUrl;
              const blob = await fetchArtworkBlob(downloadUrl);
              if (!blob) {
                const dlErr = new Error("画像のダウンロードに失敗しました。別の候補をお試しください。");
                dlErr.name = "ArtworkDownloadError";
                throw dlErr;
              }
              const decoded = await validateAndDecodeArtworkBlob(blob, { maxSize: 600 });
              dataUrl = decoded.dataUrl;
              recordArtworkDiagnostics({
                fileType: decoded.fileType,
                fileSize: decoded.fileSize,
                decoded: true,
                resized: true,
              });
            }

            const now = Date.now();
            const patch = {
              artworkBlob: null,
              artworkDataUrl: dataUrl,
              hasArtwork: true,
              _noEmbeddedArt: false,
              userEdited: true,
              artworkUpdatedAt: now,
              updatedAt: now,
            };

            const batch = targetTracks.map((t) => ({ id: t.id, patch }));
            await bulkUpdateTracks(batch);
            recordArtworkDiagnostics({ saved: true, recordUpdated: true });

            for (const t of targetTracks) {
              Object.assign(t, patch);
              releaseArtwork(t.id);
            }
            const cur = appState.get().currentTrack;
            if (cur && targetTracks.some((t) => t.id === cur.id)) {
              releaseArtwork(cur.id);
              appState.set({ currentTrack: { ...cur, ...patch } });
            }
            recordLibraryModified();
            recordArtworkDiagnostics({ syncQueued: true });

            if (typeof onUpdated === "function") {
              await onUpdated();
            }
            recordArtworkDiagnostics({ rendered: true, errorName: null });

            toast(`${targetTracks.length} 曲のジャケット画像を更新しました`, "ok");
            closeActiveModalSync();
            return true;
          } catch (err) {
            console.warn("[artwork-fetcher] 適用エラー:", err);
            recordArtworkDiagnostics({
              errorName: err?.name || "ArtworkApplyError",
            });
            toast(err?.message || "画像の適用に失敗しました", "err");
            if (applyBtn) {
              applyBtn.disabled = false;
              applyBtn.textContent = "この画像を適用";
            }
            return false;
          } finally {
            isApplying = false;
          }
        },
      },
    ],
  });

  const searchInput = container.querySelector("#art-search-query");
  const searchBtn = container.querySelector("#art-search-btn");
  const statusEl = container.querySelector("#art-search-status");
  const gridEl = container.querySelector("#art-results-grid");
  const dropZone = container.querySelector("#art-drop-zone");
  const localFileBtn = container.querySelector("#btn-art-local-file");
  const localFileInput = container.querySelector("#art-local-file-input");
  const localPreview = container.querySelector("#art-local-preview");
  const localFilename = container.querySelector("#art-local-filename");
  const pasteBtn = container.querySelector("#btn-art-paste-clip");
  const copyCurrentBtn = container.querySelector("#btn-art-copy-current");
  const urlToggleBtn = container.querySelector("#btn-art-url-toggle");
  const urlRow = container.querySelector("#art-url-row");
  const urlInput = container.querySelector("#art-url-input");
  const urlLoadBtn = container.querySelector("#btn-art-url-load");
  const applyBtn = modal.el ? modal.el.querySelector("#btn-art-apply") : document.getElementById("btn-art-apply");

  // ローカル/クリップボード/URL由来の画像Blobをプレビュー適用する共通関数
  const acceptLocalImageBlob = async (blob, sourceLabel = "画像") => {
    if (!blob) return false;
    recordArtworkDiagnostics({
      targetType: resolvedTargetType,
      targetId,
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
      const decoded = await validateAndDecodeArtworkBlob(blob, { maxSize: 600 });
      selectedLocalBlob = blob;
      selectedLocalDecoded = decoded;
      selectedResult = null;

      recordArtworkDiagnostics({
        fileType: decoded.fileType,
        fileSize: decoded.fileSize,
        decoded: true,
        resized: true,
      });

      if (localPreview) {
        localPreview.src = decoded.dataUrl;
        localPreview.style.display = "block";
      }
      if (localFilename) {
        localFilename.textContent = `✓ ${sourceLabel}を読込済み (${Math.round(blob.size / 1024)} KB) — 「この画像を適用」で確定`;
        localFilename.style.color = "var(--accent, #60a5fa)";
      }
      if (gridEl) {
        gridEl.querySelectorAll(".art-candidate-card").forEach((c) => c.classList.remove("is-selected"));
      }
      if (applyBtn) {
        applyBtn.disabled = false;
      }
      return true;
    } catch (err) {
      selectedLocalBlob = null;
      selectedLocalDecoded = null;
      recordArtworkDiagnostics({
        errorName: err?.name || "ImageDecodeError",
      });
      toast(err?.message || "画像を読み込めませんでした", "err");
      return false;
    }
  };

  // 1. 端末ファイル選択
  if (localFileBtn && localFileInput) {
    localFileBtn.addEventListener("click", () => localFileInput.click());
    localFileInput.addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      e.target.value = "";
      if (!file) return;
      await acceptLocalImageBlob(file, "端末画像");
    });
  }

  // 2. クリップボードから貼り付けボタン
  if (pasteBtn) {
    pasteBtn.addEventListener("click", async () => {
      pasteBtn.disabled = true;
      const orig = pasteBtn.textContent;
      pasteBtn.textContent = "読込中…";
      try {
        const res = await readImageFromClipboard();
        if (res && res.blob) {
          const label = res.source === "in-app" ? "コピー済み画像" : res.source === "os-url" ? "クリップボードURL画像" : "クリップボード画像";
          const ok = await acceptLocalImageBlob(res.blob, label);
          if (ok) toast(`${label}を貼り付けました`, "ok");
        } else {
          toast("クリップボードに画像が見つかりません（画像コピー後にもう一度押すか、Ctrl+V / Cmd+V で貼り付けできます）", "info", 3500);
        }
      } finally {
        pasteBtn.disabled = false;
        pasteBtn.textContent = orig;
      }
    });
  }

  // 3. 現在の画像をコピーボタン
  if (copyCurrentBtn && existingArtUrl) {
    copyCurrentBtn.addEventListener("click", async () => {
      const src = existingArtTrack?.artworkDataUrl || existingArtTrack?.artworkBlob || existingArtUrl;
      const res = await copyArtworkToClipboard(src);
      if (res.ok) {
        toast(res.osCopied ? "画像をクリップボードにコピーしました" : "画像をアプリ内にコピーしました（他の曲・アルバムに貼付できます）", "ok");
      } else {
        toast("画像のコピーに失敗しました", "err");
      }
    });
  }

  // 4. 画像URL入力欄トグル＆読込
  if (urlToggleBtn && urlRow) {
    urlToggleBtn.addEventListener("click", () => {
      const show = urlRow.style.display === "none";
      urlRow.style.display = show ? "flex" : "none";
      if (show && urlInput) urlInput.focus();
    });
  }
  const loadFromUrlInput = async () => {
    const val = (urlInput?.value || "").trim();
    if (!val) return;
    if (urlLoadBtn) { urlLoadBtn.disabled = true; urlLoadBtn.textContent = "読込中…"; }
    try {
      const blob = await fetchImageBlobFromText(val);
      if (!blob) {
        toast("URLから画像を読み込めませんでした（CORS制限または無効な画像URL）", "err");
      } else {
        const ok = await acceptLocalImageBlob(blob, "URL画像");
        if (ok) toast("URLから画像を読み込みました", "ok");
      }
    } finally {
      if (urlLoadBtn) { urlLoadBtn.disabled = false; urlLoadBtn.textContent = "読込"; }
    }
  };
  urlLoadBtn?.addEventListener("click", loadFromUrlInput);
  urlInput?.addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter") { e.preventDefault(); loadFromUrlInput(); }
  });

  // 5. モーダル全体で Ctrl+V / Cmd+V 画像貼り付け対応
  onModalPaste = async (e) => {
    // テキスト入力中に通常文字列をペーストした場合は阻害しない
    const dt = e.clipboardData;
    if (!dt) return;
    const hasFileImg = Array.from(dt.items || []).some((it) => it.kind === "file" && it.type.startsWith("image/"));
    if (hasFileImg) {
      e.preventDefault();
    } else {
      // テキスト入力欄にフォーカス中なら、テキストペーストをそのまま通す
      const activeTag = document.activeElement?.tagName;
      if (activeTag === "INPUT" || activeTag === "TEXTAREA") return;
    }
    const extracted = await extractImageFromDataTransfer(dt);
    if (extracted && extracted.blob) {
      const ok = await acceptLocalImageBlob(extracted.blob, "貼り付け画像");
      if (ok) toast("画像を貼り付けました", "ok");
    }
  };
  if (typeof document !== "undefined") {
    document.addEventListener("paste", onModalPaste);
  }

  // 6. ドラッグ＆ドロップ対応
  if (dropZone) {
    dropZone.addEventListener("dragover", (e) => {
      e.preventDefault();
      dropZone.classList.add("is-dragover");
    });
    dropZone.addEventListener("dragleave", () => {
      dropZone.classList.remove("is-dragover");
    });
    dropZone.addEventListener("drop", async (e) => {
      e.preventDefault();
      dropZone.classList.remove("is-dragover");
      const extracted = await extractImageFromDataTransfer(e.dataTransfer);
      if (extracted && extracted.blob) {
        const ok = await acceptLocalImageBlob(extracted.blob, "ドロップ画像");
        if (ok) toast("ドロップした画像を読み込みました", "ok");
      } else {
        toast("ドロップされたデータに画像が含まれていません", "warn");
      }
    });
  }

  // 7. 検索モード切替 & プリセットチップ
  container.querySelectorAll(".art-mode-pill").forEach((pill) => {
    pill.addEventListener("click", () => {
      activeSearchMode = pill.dataset.mode || "all";
      container.querySelectorAll(".art-mode-pill").forEach((p) => p.classList.toggle("is-active", p === pill));
      runSearch();
    });
  });

  container.querySelectorAll(".art-preset-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      const idx = parseInt(chip.dataset.presetIdx, 10);
      const preset = queryPresets[idx];
      if (!preset) return;
      if (searchInput) searchInput.value = preset.q;
      activeSearchMode = preset.mode || "all";
      container.querySelectorAll(".art-mode-pill").forEach((p) => p.classList.toggle("is-active", p.dataset.mode === activeSearchMode));
      runSearch();
    });
  });

  // 8. 高精度検索実行
  const runSearch = async () => {
    const q = (searchInput && searchInput.value.trim()) || "";
    if (!q) {
      if (statusEl) statusEl.textContent = "検索キーワードを入力してください";
      return;
    }

    const mySeq = ++searchSeq;
    selectedResult = null;
    if (applyBtn && !selectedLocalDecoded) applyBtn.disabled = true;
    if (statusEl) statusEl.textContent = "🔍 iTunes (JP/US) ・ MusicBrainz から高解像度ジャケットを検索中…";
    if (gridEl) {
      gridEl.innerHTML = `<div style="grid-column:1/-1; text-align:center; padding:30px 0;"><span class="track-spinner"></span> 検索中…</div>`;
    }

    try {
      const candidates = await searchArtworkCandidates(q, {
        artist: defaultArtist,
        album: defaultAlbum,
        title: defaultTitle,
        mode: activeSearchMode,
      });

      if (mySeq !== searchSeq) return; // 後発検索が開始済みなら破棄

      if (candidates.length === 0) {
        if (statusEl) statusEl.textContent = "ジャケット画像が見つかりませんでした。上のクイック候補や別のキーワードをお試しください。";
        if (gridEl) {
          gridEl.innerHTML = `<div style="grid-column:1/-1; text-align:center; padding:24px 0; color:var(--fg-muted, #9ca3af);">画像が見つかりませんでした</div>`;
        }
        return;
      }

      let visibleCount = candidates.length;
      const updateCountStatus = () => {
        if (!statusEl) return;
        statusEl.textContent = visibleCount > 0
          ? `${visibleCount} 件の候補画像（一致度順）。選択して適用、またはダブルクリックで即適用:`
          : "有効なジャケット画像が見つかりませんでした。キーワードを変更してお試しください。";
      };
      updateCountStatus();

      if (gridEl) {
        gridEl.innerHTML = candidates.map((item, idx) => {
          const title = item.album || item.title || "";
          const artist = item.artist || item.albumArtist || "";
          const sourceLabel = item.source === "iTunes"
            ? `iTunes ${item.region || "JP"}`
            : "MusicBrainz";
          const qualityBadge = item.matchQuality === "exact"
            ? `<span class="art-match-badge is-exact">最有力</span>`
            : item.matchQuality === "high"
              ? `<span class="art-match-badge is-high">高一致</span>`
              : "";
          const previewSrc = item.thumbUrl || item.artworkUrl;
          return `
            <div class="art-candidate-card" data-idx="${idx}" role="button" tabindex="0">
              <div class="art-candidate-thumb">
                <img src="${escapeAttr(previewSrc)}" alt="" loading="lazy" decoding="async" />
                ${qualityBadge}
              </div>
              <div class="art-candidate-title" title="${escapeAttr(title)}">${escapeHtml(title)}</div>
              <div class="art-candidate-artist" title="${escapeAttr(artist)}">${escapeHtml(artist)}</div>
              <div class="art-candidate-meta">${escapeHtml(sourceLabel)}${item.year ? ` • ${escapeHtml(item.year)}` : ""}</div>
            </div>
          `;
        }).join("");

        // 壊れた Cover Art Archive / 404 画像カードは自動で非表示にして精度と視認性を向上
        gridEl.querySelectorAll(".art-candidate-card img").forEach((img) => {
          img.addEventListener("error", () => {
            const card = img.closest(".art-candidate-card");
            if (card && !card.hidden) {
              card.hidden = true;
              card.style.display = "none";
              visibleCount = Math.max(0, visibleCount - 1);
              updateCountStatus();
            }
          });
        });

        const selectCard = (card) => {
          const idx = parseInt(card.dataset.idx, 10);
          selectedResult = candidates[idx] || null;
          selectedLocalBlob = null;
          selectedLocalDecoded = null;
          if (localPreview) {
            if (existingArtUrl) {
              localPreview.src = existingArtUrl;
              localPreview.style.display = "block";
            } else {
              localPreview.style.display = "none";
            }
          }
          if (localFilename) {
            localFilename.textContent = "コピーした画像・URLを貼り付け、または端末から選択";
            localFilename.style.color = "var(--fg-muted, #9ca3af)";
          }

          gridEl.querySelectorAll(".art-candidate-card").forEach((c) => c.classList.remove("is-selected"));
          card.classList.add("is-selected");

          if (applyBtn) {
            applyBtn.disabled = !selectedResult;
          }
        };

        gridEl.querySelectorAll(".art-candidate-card").forEach((card) => {
          card.addEventListener("click", () => selectCard(card));
          card.addEventListener("dblclick", () => {
            selectCard(card);
            if (applyBtn && !applyBtn.disabled) applyBtn.click();
          });
          card.addEventListener("keydown", (e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              selectCard(card);
            }
          });
        });
      }
    } catch (e) {
      if (mySeq !== searchSeq) return;
      if (statusEl) statusEl.textContent = `検索エラー: ${e.message}`;
    }
  };

  if (searchBtn) {
    searchBtn.addEventListener("click", runSearch);
  }
  if (searchInput) {
    searchInput.addEventListener("keydown", (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Enter") {
        e.preventDefault();
        runSearch();
      }
    });
  }

  // 初回自動検索
  runSearch();
}
