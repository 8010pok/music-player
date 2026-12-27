/**
 * Bilibili 無変換 M4A (audio/mp4) ダウンロード & Google Drive / ライブラリ保存モーダル
 *
 * - Bilibili URL / BV ID / b23.tv から最高ビットレートの DASH M4A を無変換（無劣化パススルー）で取得
 * - 分P（複数パート）動画のパート選択に対応
 * - Google Drive（「MUSIC-PLAYER」フォルダ）/ 端末ダウンロード / ライブラリのみ の 3 経路で保存
 */

import { openModal, toast, escapeHtml } from "./components.js";
import {
  fetchBilibiliInfo,
  downloadBilibiliM4a,
  fetchBilibiliArtworkBlob,
  extractBilibiliShareTitle,
} from "../bilibili/bilibili-service.js";
import { isDriveConnected, uploadFileToDrive, requestGisToken } from "../gdrive/drive-service.js";
import { putTrack, getAllTracks } from "../store/library-db.js";
import { getPublic } from "../store/settings.js";
import { setQueueAndPlay } from "../player/audio-engine.js";
import { findDuplicateInList } from "../store/dedup-service.js";

function fmtDur(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${r < 10 ? "0" : ""}${r}`;
}

/**
 * Bilibili 無変換 M4A ダウンロードモーダルを開く
 * @param {object} [opts]
 * @param {() => void} [opts.onSaved]
 */
export function openBilibiliDownloadModal({ onSaved = null } = {}) {
  const container = document.createElement("div");
  container.className = "bili-modal-container";
  container.innerHTML = `
    <style>
      .bili-modal-container { font-size: 13px; color: var(--fg); }
      .bili-card { background: var(--bg-elev); border-radius: 12px; padding: 14px; margin-bottom: 12px; border: 1px solid var(--border); }
      .bili-row { display: flex; gap: 8px; align-items: center; margin-bottom: 8px; }
      .bili-input { flex: 1; height: 36px; padding: 0 10px; border-radius: 8px; border: 1px solid var(--border); background: var(--bg-elev-2); color: var(--fg); font-size: 13px; width: 100%; box-sizing: border-box; }
      .bili-input:focus { outline: none; border-color: #fb7299; }
      .bili-progress-wrap { height: 8px; border-radius: 4px; background: var(--bg-elev-2); overflow: hidden; margin: 8px 0 4px; }
      .bili-progress-fill { height: 100%; width: 0%; background: #fb7299; transition: width 0.15s ease; }
      .bili-badge { display: inline-block; padding: 2px 8px; border-radius: 6px; font-size: 11px; font-weight: 600; background: rgba(251, 114, 153, 0.15); color: #fb7299; }
    </style>

    <div id="bili-step-input">
      <div style="margin-bottom: 12px; line-height: 1.5; color: var(--fg-muted); font-size: 12px;">
        Bilibili の動画リンク・BV ID・シェア文（<code>【タイトル】 https://b23.tv/...</code>）をそのまま貼り付けできます。<br/>
        最高ビットレートの <strong>無変換 M4A (AAC / audio/mp4)</strong> をそのまま取得します（再エンコードによる劣化なし）。
      </div>
      <div class="bili-row">
        <input type="text" id="bili-url-input" class="bili-input" placeholder="URL / BV... / 【タイトル】 https://b23.tv/..." />
        <button class="btn primary" id="btn-bili-fetch" style="background: #fb7299; color: #fff; font-weight: 600; border: none; white-space: nowrap;">情報取得</button>
      </div>
    </div>

    <div id="bili-step-loading" style="display: none; margin: 16px 0;">
      <div id="bili-loading-status" style="font-size: 12px; margin-bottom: 6px; font-weight: 600;">動画情報を取得中…</div>
      <div class="bili-progress-wrap">
        <div class="bili-progress-fill" id="bili-loading-bar"></div>
      </div>
    </div>

    <div id="bili-step-ready" style="display: none;">
      <div class="bili-card" style="display: flex; gap: 12px; align-items: flex-start;">
        <img id="bili-meta-art" src="" style="width: 68px; height: 68px; border-radius: 8px; object-fit: cover; background: #222; flex-shrink: 0;" alt="Thumbnail" />
        <div style="flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 5px;">
          <input type="text" id="bili-meta-title" class="bili-input" style="height: 30px; font-weight: 600;" placeholder="曲名" />
          <input type="text" id="bili-meta-artist" class="bili-input" style="height: 28px; font-size: 12px;" placeholder="アーティスト名" />
          <input type="text" id="bili-meta-album" class="bili-input" style="height: 26px; font-size: 11px;" value="Bilibili" placeholder="アルバム名" />
          <input type="text" id="bili-meta-memo" class="bili-input" style="height: 26px; font-size: 11px;" placeholder="メモ (任意)" />
        </div>
      </div>

      <div id="bili-part-wrap" class="bili-card" style="display: none;">
        <label style="font-size: 12px; font-weight: 600; display: block; margin-bottom: 6px;">パート選択 (分P動画)</label>
        <select id="bili-part-select" class="bili-input" style="height: 32px;"></select>
      </div>

      <div class="bili-card" style="display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap;">
        <div style="display: flex; gap: 6px; align-items: center;">
          <span class="bili-badge">無変換 M4A</span>
          <span id="bili-meta-specs" style="font-size: 11px; color: var(--fg-muted);"></span>
        </div>
        <button class="btn" id="btn-bili-back" style="font-size: 11px; padding: 4px 8px;">← 別URLを入力</button>
      </div>

      <div style="display: flex; flex-direction: column; gap: 8px;">
        <button class="btn primary" id="btn-bili-save-gdrive" style="padding: 10px; font-weight: 600;">☁️ Google Drive に M4A 保存 & 再生</button>
        <button class="btn" id="btn-bili-save-download" style="padding: 9px;">⬇️ 端末に M4A 保存 & ライブラリ追加</button>
        <button class="btn" id="btn-bili-save-local" style="padding: 9px;">📚 ライブラリのみに追加 (ローカル)</button>
      </div>
    </div>
  `;

  const stepInput = container.querySelector("#bili-step-input");
  const stepLoading = container.querySelector("#bili-step-loading");
  const stepReady = container.querySelector("#bili-step-ready");
  const urlInput = container.querySelector("#bili-url-input");
  const fetchBtn = container.querySelector("#btn-bili-fetch");
  const loadingStatus = container.querySelector("#bili-loading-status");
  const loadingBar = container.querySelector("#bili-loading-bar");
  const artEl = container.querySelector("#bili-meta-art");
  const titleEl = container.querySelector("#bili-meta-title");
  const artistEl = container.querySelector("#bili-meta-artist");
  const albumEl = container.querySelector("#bili-meta-album");
  const memoEl = container.querySelector("#bili-meta-memo");
  const partWrap = container.querySelector("#bili-part-wrap");
  const partSelect = container.querySelector("#bili-part-select");
  const specsEl = container.querySelector("#bili-meta-specs");
  const backBtn = container.querySelector("#btn-bili-back");
  const saveGdriveBtn = container.querySelector("#btn-bili-save-gdrive");
  const saveDownloadBtn = container.querySelector("#btn-bili-save-download");
  const saveLocalBtn = container.querySelector("#btn-bili-save-local");

  let currentInfo = null;
  let currentArtworkBlob = null;
  let abortCtrl = null;
  let isBusy = false;
  let isClosed = false;

  const modal = openModal({
    title: "📺 Bilibili 無変換 M4A 保存",
    body: container,
    actions: [{ label: "閉じる", onClick: () => true }],
    onClose: () => {
      isClosed = true;
      if (abortCtrl) {
        try { abortCtrl.abort(); } catch {}
        abortCtrl = null;
      }
    },
  });

  function showInfo(info) {
    currentInfo = info;
    titleEl.value = info.title || info.bvid || "無題";
    artistEl.value = info.author || "Bilibili";
    albumEl.value = "Bilibili";
    const kbps = info.bandwidth ? `${Math.round(info.bandwidth / 1000)} kbps` : "最高音質";
    specsEl.textContent = `${kbps} / ${fmtDur(info.duration)}`;
    if (info.thumbnailUrl) {
      artEl.src = info.thumbnailUrl;
      artEl.style.visibility = "visible";
    } else {
      artEl.removeAttribute("src");
      artEl.style.visibility = "hidden";
    }

    if (Array.isArray(info.pages) && info.pages.length > 1) {
      partWrap.style.display = "block";
      partSelect.innerHTML = info.pages
        .map((p) => `<option value="${Number(p.page)}" ${Number(p.page) === Number(info.page) ? "selected" : ""}>P${Number(p.page)}: ${escapeHtml(p.part || "")} (${fmtDur(p.duration)})</option>`)
        .join("");
    } else {
      partWrap.style.display = "none";
      partSelect.innerHTML = "";
    }

    stepInput.style.display = "none";
    stepLoading.style.display = "none";
    stepReady.style.display = "block";
  }

  async function loadInfo(rawInput, page = null) {
    if (isBusy) return;
    isBusy = true;
    const shareTitle = extractBilibiliShareTitle(rawInput);
    stepInput.style.display = "none";
    stepReady.style.display = "none";
    stepLoading.style.display = "block";
    loadingStatus.textContent = shareTitle
      ? `「${shareTitle}」の情報を取得中…`
      : "Bilibili 動画情報を取得中…";
    loadingBar.style.width = "30%";
    try {
      const info = await fetchBilibiliInfo(rawInput, { page });
      if (shareTitle && (!info.title || info.title === info.bvid)) {
        info.title = shareTitle;
      }
      loadingBar.style.width = "100%";
      currentArtworkBlob = null;
      if (info.thumbnailUrl) {
        fetchBilibiliArtworkBlob(info.thumbnailUrl).then((b) => {
          if (currentInfo === info && b) currentArtworkBlob = b;
        }).catch(() => {});
      }
      showInfo(info);
    } catch (e) {
      toast(e?.message || "Bilibili 動画情報の取得に失敗しました", "err", 4500);
      stepLoading.style.display = "none";
      stepInput.style.display = "block";
    } finally {
      isBusy = false;
    }
  }

  fetchBtn.addEventListener("click", () => {
    const raw = urlInput.value.trim();
    if (!raw) {
      toast("Bilibili の URL または BV ID を入力してください", "info");
      return;
    }
    loadInfo(raw);
  });

  urlInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      fetchBtn.click();
    }
  });

  partSelect.addEventListener("change", () => {
    if (!currentInfo?.bvid) return;
    const p = parseInt(partSelect.value, 10) || 1;
    loadInfo(currentInfo.bvid, p);
  });

  backBtn.addEventListener("click", () => {
    if (isBusy) return;
    currentInfo = null;
    currentArtworkBlob = null;
    stepReady.style.display = "none";
    stepInput.style.display = "block";
  });

  async function handleSave(destination) {
    if (isBusy || !currentInfo) return;
    isBusy = true;

    const title = titleEl.value.trim() || "無題";
    const artist = artistEl.value.trim() || "Bilibili";
    const album = albumEl.value.trim() || "Bilibili";
    const memo = memoEl.value.trim();
    const filename = `${artist} - ${title}.m4a`.replace(/[\\/:*?"<>|]/g, "_");

    stepReady.style.display = "none";
    stepLoading.style.display = "block";
    loadingStatus.textContent = "無変換 M4A をダウンロード中…";
    loadingBar.style.width = "5%";

    abortCtrl = new AbortController();

    try {
      const m4aBlob = await downloadBilibiliM4a(currentInfo, {
        signal: abortCtrl.signal,
        onProgress: (pct) => {
          loadingBar.style.width = `${Math.max(5, Math.min(72, Math.round(pct * 0.72)))}%`;
          loadingStatus.textContent = `無変換 M4A をダウンロード中… ${pct}%`;
        },
      });
      abortCtrl = null;

      if (!currentArtworkBlob && currentInfo.thumbnailUrl) {
        currentArtworkBlob = await fetchBilibiliArtworkBlob(currentInfo.thumbnailUrl);
      }

      const saveLocal = async ({ downloadFile = false } = {}) => {
        if (downloadFile) {
          loadingStatus.textContent = "端末へ M4A を保存中…";
          loadingBar.style.width = "88%";
          const dlUrl = URL.createObjectURL(m4aBlob);
          const a = document.createElement("a");
          a.href = dlUrl;
          a.download = filename;
          document.body.appendChild(a);
          a.click();
          setTimeout(() => {
            a.remove();
            URL.revokeObjectURL(dlUrl);
          }, 1500);
        }

        loadingStatus.textContent = "ライブラリに追加中…";
        loadingBar.style.width = "95%";

        const allExisting = await getAllTracks().catch(() => []);
        const candidate = { title, artist, album, duration: Number(currentInfo.duration) || 0 };
        const duplicate = findDuplicateInList(candidate, allExisting);
        const trackId = duplicate ? duplicate.id : `loc-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

        const newTrack = {
          ...(duplicate || {}),
          id: trackId,
          title,
          artist,
          album,
          albumArtist: artist,
          duration: candidate.duration,
          source: duplicate?.source || "local",
          format: "m4a",
          extension: "m4a",
          mimeType: "audio/mp4",
          fileSize: m4aBlob.size,
          addedAt: duplicate ? (duplicate.addedAt || Date.now()) : Date.now(),
          userEdited: true,
          playCount: duplicate ? (duplicate.playCount || 0) : 0,
          lastPlayedAt: duplicate ? (duplicate.lastPlayedAt || 0) : 0,
          loved: duplicate ? !!duplicate.loved : false,
          enabled: duplicate ? (duplicate.enabled !== false) : true,
        };
        if (duplicate?.driveFileId) newTrack.driveFileId = duplicate.driveFileId;
        if (duplicate?.driveFileName) newTrack.driveFileName = duplicate.driveFileName;
        if (memo) newTrack.memo = memo;
        else if (duplicate?.memo) newTrack.memo = duplicate.memo;
        if (currentArtworkBlob) newTrack.artworkBlob = currentArtworkBlob;
        else if (duplicate?.artworkBlob) newTrack.artworkBlob = duplicate.artworkBlob;
        if (duplicate && typeof duplicate.order === "number") newTrack.order = duplicate.order;

        await putTrack(newTrack, m4aBlob);
        if (typeof onSaved === "function") {
          try { onSaved(newTrack); } catch {}
        }
        loadingBar.style.width = "100%";
        if (!isClosed) {
          try { await setQueueAndPlay([newTrack], 0); } catch {}
        }
        toast(downloadFile ? `「${title}」(.m4a) を端末とライブラリに保存しました` : `「${title}」(.m4a) をライブラリに追加しました`, "ok", 4000);
        if (!isClosed) modal.close();
      };

      if (destination === "local") {
        await saveLocal({ downloadFile: false });
        return;
      }
      if (destination === "download") {
        await saveLocal({ downloadFile: true });
        return;
      }

      // Google Drive 保存
      loadingStatus.textContent = "Google Drive 接続を確認中…";
      loadingBar.style.width = "76%";
      let connected = await isDriveConnected();
      if (!connected) {
        const pub = getPublic();
        if (pub.gdriveClientId) {
          try {
            await requestGisToken(pub.gdriveClientId);
            connected = await isDriveConnected();
          } catch {}
        }
      }
      if (!connected) {
        toast("Google Drive 未接続のため、アプリ内ライブラリに保存しました", "info", 4000);
        await saveLocal({ downloadFile: false });
        return;
      }

      loadingStatus.textContent = "Google Drive「MUSIC-PLAYER」へアップロード中…";
      const uploaded = await uploadFileToDrive({
        name: filename,
        blob: m4aBlob,
        mimeType: "audio/mp4",
        folderName: "MUSIC-PLAYER",
        onProgress: (pct) => {
          loadingBar.style.width = `${76 + Math.round(pct * 0.2)}%`;
        },
      });

      const allExisting = await getAllTracks().catch(() => []);
      const candidate = {
        title,
        artist,
        album,
        duration: Number(currentInfo.duration) || 0,
        driveFileId: uploaded.id,
      };
      const duplicate = findDuplicateInList(candidate, allExisting);
      const trackId = duplicate ? duplicate.id : `gd-${uploaded.id || Date.now()}`;

      const newTrack = {
        ...(duplicate || {}),
        id: trackId,
        title,
        artist,
        album,
        albumArtist: artist,
        duration: candidate.duration,
        source: duplicate && duplicate.source === "local" ? "local" : "gdrive",
        format: "m4a",
        extension: "m4a",
        mimeType: "audio/mp4",
        fileSize: m4aBlob.size,
        addedAt: duplicate ? (duplicate.addedAt || Date.now()) : Date.now(),
        userEdited: true,
        driveFileId: uploaded.id,
        driveFileName: filename,
        playCount: duplicate ? (duplicate.playCount || 0) : 0,
        lastPlayedAt: duplicate ? (duplicate.lastPlayedAt || 0) : 0,
        loved: duplicate ? !!duplicate.loved : false,
        enabled: duplicate ? (duplicate.enabled !== false) : true,
      };
      if (memo) newTrack.memo = memo;
      else if (duplicate?.memo) newTrack.memo = duplicate.memo;
      if (currentArtworkBlob) newTrack.artworkBlob = currentArtworkBlob;
      else if (duplicate?.artworkBlob) newTrack.artworkBlob = duplicate.artworkBlob;
      if (duplicate && typeof duplicate.order === "number") newTrack.order = duplicate.order;

      await putTrack(newTrack, m4aBlob);
      if (typeof onSaved === "function") {
        try { onSaved(newTrack); } catch {}
      }
      loadingBar.style.width = "100%";
      if (!isClosed) {
        try { await setQueueAndPlay([newTrack], 0); } catch {}
      }
      toast(`「${title}」(.m4a) を Google Drive とライブラリに保存しました`, "ok", 4000);
      if (!isClosed) modal.close();
    } catch (e) {
      abortCtrl = null;
      if (e?.name !== "AbortError") {
        toast(e?.message || "Bilibili M4A の保存に失敗しました", "err", 4500);
      }
      stepLoading.style.display = "none";
      stepReady.style.display = "block";
    } finally {
      isBusy = false;
    }
  }

  saveGdriveBtn.addEventListener("click", () => handleSave("gdrive"));
  saveDownloadBtn.addEventListener("click", () => handleSave("download"));
  saveLocalBtn.addEventListener("click", () => handleSave("local"));
}
