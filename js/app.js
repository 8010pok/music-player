/**
 * アプリケーションエントリポイント
 *
 * - 設定読込・テーマ適用
 * - 認証状態の復元
 * - 音声エンジン / ミニプレイヤー 初期化
 * - ルーター起動
 * - Service Worker 登録
 * - オンライン復帰 → スクロブルキューフラッシュ
 * - ヘッダーステータス更新
 */

import { getPublic, setPublic } from "./store/settings.js";
import { appState } from "./state.js";
import { register, start, go, back } from "./router.js";
import { initAudioEngine, restoreSessionState, togglePlay, playNext, playPrev, seekTo } from "./player/audio-engine.js";
import { initMiniPlayer } from "./ui/mini-player.js";
import { sendNowPlaying, sendScrobble, refreshBadge, installOnlineListener, flushQueue } from "./lastfm/scrobble.js";
import { sendLbNowPlaying, sendLbScrobble, flushLbQueue } from "./listenbrainz/listenbrainz.js";
import { bootstrapAuth, getAuth } from "./lastfm/auth.js";
// 統計サブシステム(stats-service.js とその依存ツリー)は初回描画に不要なので静的 import せず、
//   起動後に動的 import する(起動時の JS パースを初回描画後へ回し、黒画面の時間を短縮する)。

// ★ 定数定義（マジックナンバー回避）
// 起動時に scrobble キューを flush するまでの遅延。
// 端末の OS ネットワーク状態確定を待つため少しだけ遅らせる。
const STARTUP_FLUSH_DELAY_MS = 1500;

// beforeinstallprompt は早期に発火する可能性があるためルート登録前に拾う
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  window.__deferredInstallPrompt = e;
});

// 各ビューは動的 import（初期表示の体感を速くする）
async function loadView(name) {
  switch (name) {
    case "welcome":      return import("./ui/view-welcome.js");
    case "player":       return import("./ui/view-player.js");
    case "library":      return import("./ui/view-library.js");
    case "albums":       return import("./ui/view-albums.js");
    case "album":        return import("./ui/view-album.js");
    case "artist":       return import("./ui/view-artist.js");
    case "playlists":    return import("./ui/view-playlists.js");
    case "playlist":     return import("./ui/view-playlist.js");
    case "playlist-add": return import("./ui/view-playlist-add.js");
    case "home":         return import("./ui/view-home.js");
    case "stats":        return import("./ui/view-stats.js");
    case "settings":     return import("./ui/view-settings.js");
  }
}

/**
 * 表示モードとライブラリ状態から最初のビューを決める
 *
 * - ブラウザ (非 standalone) → welcome
 * - standalone & 曲なし     → library （追加導線へ）
 * - standalone & 曲あり     → player
 *
 * ※ URL に既に #/xxx がついていればルータがそちらを優先するので、
 *   ここでは「未指定時のフォールバック」だけを返す。
 */
async function chooseInitialRoute() {
  const isStandalone = window.matchMedia("(display-mode: standalone)").matches
                       || window.navigator.standalone === true;
  if (!isStandalone) return "welcome";
  return "home";
}

async function main() {
  // ★ 永続 OAuth (/api/drive-oauth) コールバック回収 (URL にトークンを載せない安全方式)
  if (typeof window !== "undefined" && window.location.search) {
    try {
      const sp = new URLSearchParams(window.location.search);
      const oauthResult = sp.get("drive_oauth");
      const oauthError = sp.get("drive_oauth_error");
      if (oauthResult === "connected" || oauthError) {
        const cleanUrl = `${window.location.pathname}${window.location.hash || "#/library"}`;
        window.history.replaceState(null, "", cleanUrl);
        if (oauthResult === "connected") {
          const { refreshDriveTokenViaServer } = await import("./gdrive/drive-service.js");
          const fresh = await refreshDriveTokenViaServer();
          const { toast } = await import("./ui/components.js");
          if (fresh) {
            toast("🔒 Google Drive に永続接続しました（以後、裏で自動更新されます）", "ok");
          } else {
            toast("Google Drive 認証が完了しましたが、トークン取得に失敗しました", "warn");
          }
        } else if (oauthError) {
          const { toast } = await import("./ui/components.js");
          toast(`Google Drive 永続ログインに失敗しました (${oauthError})`, "err");
        }
      }
    } catch (e) {
      console.warn("[app] 永続 OAuth コールバック処理失敗:", e);
    }
  }

  // ★ Google OAuth リダイレクト (access_token) の自動回収（CSRF 対策: state ナンス必須検証）
  if (typeof window !== "undefined" && window.location.hash && window.location.hash.includes("access_token=")) {
    try {
      const hashClean = window.location.hash.startsWith("#") ? window.location.hash.slice(1) : window.location.hash;
      const params = new URLSearchParams(hashClean);
      const token = params.get("access_token");
      const returnedState = params.get("state");
      const expiresIn = parseInt(params.get("expires_in") || "3600", 10);
      // まず URL ハッシュからトークンを確実に消去する
      window.history.replaceState(null, "", window.location.pathname);
      if (token) {
        const { setDriveToken, testConnection, verifyAndConsumeDriveOAuthState } = await import("./gdrive/drive-service.js");
        if (!verifyAndConsumeDriveOAuthState(returnedState)) {
          console.warn("[app] OAuth state 検証失敗: リダイレクトトークンを拒否しました");
        } else {
          const test = await testConnection(token);
          const actualEmail = (test.ok && test.user && test.user.emailAddress) ? test.user.emailAddress.trim() : "";
          const actualName = (test.ok && test.user && test.user.displayName) ? test.user.displayName.trim() : "";
          const email = actualEmail || actualName || "";
          setPublic({ gdriveUserEmail: email, gdriveUserDisplayName: actualName });
          await setDriveToken(token, { expiresIn, email, displayName: actualName });
          const { toast } = await import("./ui/components.js");
          toast("☁ Google Drive に再連携しました！", "ok");

          // ★ 保留中トラックの自動再開
          try {
            const rawPending = typeof sessionStorage !== "undefined" ? sessionStorage.getItem("music-player:pending-track") : null;
            if (rawPending) {
              sessionStorage.removeItem("music-player:pending-track");
              const pending = JSON.parse(rawPending);
              if (pending && pending.trackId) {
                const { getTrack } = await import("./store/library-db.js");
                const targetTrack = await getTrack(pending.trackId);
                if (targetTrack) {
                  const { setQueueAndPlay } = await import("./player/audio-engine.js");
                  setTimeout(() => {
                    setQueueAndPlay([targetTrack], 0).catch(() => {});
                  }, 350);
                }
              }
            }
          } catch (pendingErr) {
            console.warn("[app] 保留中トラック復帰失敗:", pendingErr);
          }
        }
      }
    } catch (e) {
      console.warn("[app] OAuth リダイレクトトークン処理失敗:", e);
    }
  }

  // 1. テーマ適用（system 選択時も実効テーマ data-resolved-theme と meta theme-color を同期）
  const pub = getPublic();
  // CSP 準拠: インライン onerror 属性を使わず、画像ロード失敗をグローバル capture リスナで一元処理
  if (typeof document !== "undefined" && !window.__imgFallbackInstalled) {
    window.__imgFallbackInstalled = true;
    document.addEventListener("error", (e) => {
      const img = e.target;
      if (!img || img.tagName !== "IMG") return;
      const mode = img.dataset?.imgFallback;
      if (!mode) return;
      if (mode === "icon") {
        if (img.dataset.fallbackApplied) return;
        img.dataset.fallbackApplied = "1";
        img.src = "./icons/icon-192.png";
      } else if (mode === "next") {
        img.style.display = "none";
        if (img.nextElementSibling) img.nextElementSibling.style.display = "flex";
      } else if (mode === "hide") {
        img.style.visibility = "hidden";
      } else if (mode === "placeholder") {
        const div = document.createElement("div");
        div.className = img.dataset.fallbackClass || "track-art";
        div.textContent = img.dataset.fallbackText || "";
        img.replaceWith(div);
      }
    }, true);
  }
  const colorSchemeMq = typeof window !== "undefined" && window.matchMedia
    ? window.matchMedia("(prefers-color-scheme: light)")
    : null;
  const syncResolvedTheme = (themePref) => {
    const pref = themePref || getPublic().theme || "system";
    const resolved = pref === "system" ? (colorSchemeMq?.matches ? "light" : "dark") : pref;
    document.documentElement.dataset.theme = pref;
    document.documentElement.dataset.resolvedTheme = resolved;
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute("content", resolved === "light" ? "#f7f7fa" : "#0b0b0f");
    }
  };
  syncResolvedTheme(pub.theme || "system");
  if (colorSchemeMq) {
    const onSchemeChange = () => syncResolvedTheme(appState.get().theme || getPublic().theme || "system");
    if (typeof colorSchemeMq.addEventListener === "function") {
      colorSchemeMq.addEventListener("change", onSchemeChange);
    } else if (typeof colorSchemeMq.addListener === "function") {
      colorSchemeMq.addListener(onSchemeChange);
    }
  }
  appState.subscribe(["theme"], (s) => syncResolvedTheme(s.theme));

  // 2. appState の初期同期
  appState.set({
    theme: pub.theme || "system",
    enableAudioEffects: !!pub.enableAudioEffects,
    shuffleMode: !!pub.shuffleMode,
    repeatMode: pub.repeatMode || "none",
    username: pub.username || null,
    // オーディオエフェクト関連 (永続化値を復元)
    eqGains: pub.eqGains || {},
    eqPreset: pub.eqPreset || "flat",
    preamp: Number(pub.preamp) || 0,
    bassBoost: Number(pub.bassBoost) || 0,
    compressor: pub.compressor || "off",
    pan: Number(pub.pan) || 0,
    stereoWidth: Number(pub.stereoWidth ?? 1),
    vocalRemove: Number(pub.vocalRemove) || 0,
    mono: !!pub.mono,
    noiseReduction: pub.noiseReduction || "off",
    audioOutputDeviceId: pub.audioOutputDeviceId || "",
    // audio 要素プロパティ
    playbackRate: Number(pub.playbackRate ?? 1),
    preservesPitch: pub.preservesPitch !== false,
  });

  // 3. 認証復元（初回描画をブロックしないよう、ここでは起動だけして後で待つ）。
  //    再生画面の表示に認証は不要。認証の復元(ストレージ読込/復号)は初回描画と並行して進め、
  //    auth 依存処理(バッジ/統計起動)に入る前に start() 後で authReady を await する。
  const authReady = bootstrapAuth().catch((e) => {
    console.warn("bootstrapAuth 失敗", e);
  });

  // 4. 音声エンジン（Last.fm コールバック注入）
  //    設定の scrobbleEnabled / nowPlayingEnabled で送信を抑止できる。
  //    どちらもデフォルト true。フル認証時のみ実際の API 送信が走る。
  initAudioEngine({
    onNowPlaying: (track) => {
      // ListenBrainz へも並行送信（トークン未設定時は内部でスキップ。
      // Last.fm 側の送信トグルとは独立に動作する）
      sendLbNowPlaying(track).catch((e) => {
        console.warn("[app] sendLbNowPlaying 失敗", e);
      });
      const p = getPublic();
      if (p.nowPlayingEnabled === false) return;
      // Now Playing 送信は一過性なので失敗してもキューに積まない。
      // 診断のため warn ログだけは残す。
      sendNowPlaying(track).catch((e) => {
        console.warn("[app] sendNowPlaying 失敗", e);
      });
    },
    onScrobble: (track, dur, startedAtMs, sessionId) => {
      // ListenBrainz へも並行送信（listened_at は Last.fm と同じ再生開始時刻、実測再生時間 dur も渡す。
      // トークン未設定時は内部でスキップし、Last.fm 側のトグルとは独立）
      sendLbScrobble(track, startedAtMs, dur).catch((e) => {
        console.warn("[app] sendLbScrobble 失敗", e);
      });
      const p = getPublic();
      if (p.scrobbleEnabled === false) {
        // 設定でスクロブル無効化されている場合は送信せず、UI 表示も無効を示す
        appState.set({ scrobbleResult: "skipped" });
        return;
      }
      // sendScrobble は "sent" | "ignored" | "queued" | "failed" | "skipped" を返す。
      // 結果を appState に反映することで、再生画面の表示メッセージが
      //   - 送信成功 → 「スクロブル送信済」
      //   - オフライン等でキュー登録 → 「スクロブルをキューに登録」
      // のように正確に切り替わる。
      //
      // startedAtMs は audio-engine から渡される曲の再生開始時刻 (ms)。
      // sendScrobble の timestamp に使われて Last.fm 上の時刻がユーザの
      // 体感に一致する。
      sendScrobble(track, dur, startedAtMs, sessionId)
        .then((result) => {
          appState.set({ scrobbleResult: result || "failed" });
        })
        .catch((e) => {
          console.warn("sendScrobble 例外", e);
          appState.set({ scrobbleResult: "failed" });
        });
    },
  });

  // 5. ミニプレイヤー
  initMiniPlayer();

  // 5.1 前回復帰時のセッション（曲・キュー・再生位置）を復元
  await restoreSessionState().catch((e) => console.warn("restoreSessionState 失敗", e));

  // 6. ルート登録（動的読込）
  register("welcome", async (root) => {
    const m = await loadView("welcome");
    return m.mount(root);
  });
  register("player", async (root) => {
    const m = await loadView("player");
    return m.mount(root);
  });
  register("library", async (root) => {
    const m = await loadView("library");
    return m.mount(root);
  });
  register("albums", async (root) => {
    // 下のアルバムタブ廃止に伴い、ライブラリ内のアルバムタブへ自動誘導
    go("library", { tab: "albums" }, { replace: true });
  });
  register("album", async (root) => {
    const m = await loadView("album");
    return m.mount(root);
  });
  register("artist", async (root) => {
    const m = await loadView("artist");
    return m.mount(root);
  });
  register("playlists", async (root) => {
    const m = await loadView("playlists");
    return m.mount(root);
  });
  register("playlist", async (root) => {
    const m = await loadView("playlist");
    return m.mount(root);
  });
  register("playlist-add", async (root) => {
    const m = await loadView("playlist-add");
    return m.mount(root);
  });
  register("home", async (root) => {
    const m = await loadView("home");
    return m.mount(root);
  });
  register("stats", async (root) => {
    const m = await loadView("stats");
    return m.mount(root);
  });
  register("settings", async (root) => {
    const m = await loadView("settings");
    return m.mount(root);
  });

  // 起動時の初期ビューを「ブラウザ / standalone × 曲の有無」で切替
  const initial = await chooseInitialRoute();
  start(document.getElementById("view-root"), initial);

  // ★ よく使う主要ビューの ES モジュールをアイドル時に先行読込（初回ページ移動の待ち時間を0に近づける）
  const scheduleIdle = typeof requestIdleCallback === "function"
    ? (fn) => requestIdleCallback(fn, { timeout: 2500 })
    : (fn) => setTimeout(fn, 600);
  scheduleIdle(() => {
    ["home", "library", "artist", "album", "player", "playlists"].forEach((viewName) => {
      if (viewName !== initial) {
        loadView(viewName).catch(() => {});
      }
    });
  });

  // ★ ここで再生画面の初回描画が完了(黒画面の終了)。以降の auth 依存処理(バッジ/統計起動)に
  //   入る前に、並行起動した認証復元の完了を待つ(従来の「認証復元後に後続処理」順序を保つ)。
  await authReady;

  // 7. オンライン復帰イベントでキューを流す
  installOnlineListener();
  if (typeof window !== "undefined") {
    window.addEventListener("online", () => {
      flushLbQueue().catch(() => {});
    });
  }
  await refreshBadge();
  // 起動時にもキュー試行 (1.5 秒遅延でネットワーク確定を待つ)
  // 起動直後にキャッシュ済み Blob キー一覧と Drive 中継セッションを裏で先読みし、
  // 1曲目タップ時の IndexedDB 問い合わせ・Cookie セッション確立待ちを 0ms に近づける
  import("./store/library-db.js")
    .then(({ warmCachedBlobKeySet }) => warmCachedBlobKeySet && warmCachedBlobKeySet())
    .catch(() => {});
  if (navigator.onLine) {
    import("./gdrive/drive-service.js")
      .then(async ({ isDriveConnected, getDriveToken, ensureDriveStreamSession, isDriveStreamSessionReady }) => {
        const pub = getPublic() || {};
        if (!pub.driveProxyStreamEnabled) return;
        if (!(await isDriveConnected())) return;
        if (isDriveStreamSessionReady()) return;
        const token = await getDriveToken().catch(() => null);
        if (token) {
          await ensureDriveStreamSession(token, { timeoutMs: 3500 }).catch(() => {});
        }
      })
      .catch(() => {});
    setTimeout(() => {
      flushQueue().catch((e) => {
        // 起動時 flushQueue 失敗は致命的ではない (オンライン復帰イベントで再試行)
        // が、原因把握のため警告ログとして残す
        console.warn("[app] 起動時 flushQueue 失敗", e);
      });
      flushLbQueue().catch(() => {});
    }, STARTUP_FLUSH_DELAY_MS);

    // 起動時の Google Drive 自動同期 (端末間差分をバックグラウンド反映)
    setTimeout(async () => {
      try {
        const { isDriveConnected } = await import("./gdrive/drive-service.js");
        if (await isDriveConnected()) {
          const { syncLibraryWithDrive } = await import("./store/sync-service.js");
          const syncRes = await syncLibraryWithDrive({ silent: true });
          if (syncRes && (syncRes.action === "downloaded" || syncRes.action === "full-sync")) {
            console.log(`[app] クラウド自動同期完了: ${syncRes.message}`);
          }
        }
      } catch (e) {
        console.warn("[app] 起動時自動同期スキップ/失敗:", e);
      }
    }, STARTUP_FLUSH_DELAY_MS + 500);
  }

  // 8. Service Worker 登録 (最新バージョン即時反映)
  if ("serviceWorker" in navigator) {
    try {
      const reg = await navigator.serviceWorker.register("./sw.js");
      // 新バージョンの存在を即時チェック
      reg.update();
      if (reg.waiting) {
        reg.waiting.postMessage({ type: "SKIP_WAITING" });
      }
      reg.addEventListener("updatefound", () => {
        const newWorker = reg.installing;
        if (!newWorker) return;
        newWorker.addEventListener("statechange", () => {
          if (newWorker.state === "installed" && navigator.serviceWorker.controller) {
            newWorker.postMessage({ type: "SKIP_WAITING" });
          }
        });
      });
      navigator.serviceWorker.addEventListener("controllerchange", () => {
        // 新しい Service Worker がページを制御したら最新キャッシュを反映（最大1回）
        // 再生中・読み込み中・再接続待機中・一時的なポーズ中の突然の音切れ・強制リロードを防ぐ
        if (!window.__swReloaded) {
          const triggerReloadOnce = () => {
            if (window.__swReloaded) return;
            window.__swReloaded = true;
            try {
              localStorage.setItem("music-player.last-sw-reload-at", new Date().toISOString());
            } catch {}
            window.location.reload();
          };
          const canAutoReloadNow = (s) => {
            if (!s) return true;
            if (s.isPlaying) return false;
            if (s.playbackStatus === "loading" || s.playbackStatus === "playing" || s.playbackStatus === "drive_reconnect_required") {
              return false;
            }
            return true;
          };
          let idleTimer = null;
          let unsubSw = null;
          const scheduleReloadIfIdle = (s) => {
            if (window.__swReloaded) {
              if (unsubSw) { unsubSw(); unsubSw = null; }
              return;
            }
            if (!canAutoReloadNow(s)) {
              if (idleTimer) {
                clearTimeout(idleTimer);
                idleTimer = null;
              }
              return;
            }
            if (!idleTimer) {
              idleTimer = setTimeout(() => {
                idleTimer = null;
                if (canAutoReloadNow(appState.get())) {
                  if (unsubSw) { unsubSw(); unsubSw = null; }
                  triggerReloadOnce();
                }
              }, 2000);
            }
          };
          if (!canAutoReloadNow(appState.get())) {
            unsubSw = appState.subscribe(["isPlaying", "playbackStatus"], (s) => {
              scheduleReloadIfIdle(s);
            });
          } else {
            triggerReloadOnce();
          }
        }
      });
    } catch (e) {
      console.warn("SW 登録失敗", e);
    }
  }

  // 9. ヘッダ状態の購読
  //
  // ステータスピルの表示優先度（高 → 低）:
  //   1. 未送信スクロブル件数がある → 「未送信スクロブル N 件」(err 表示)
  //      これは認証状態より優先する（オフライン中に送信されていないことを
  //      ユーザに気付かせるため）
  //   2. フル認証中 → 「Last.fm: ユーザ名」(ok 表示)
  //   3. 読取専用認証 → 「読取専用: ユーザ名」
  //   4. 未認証 → 空文字
  //
  // scrobbleQueueCount は scrobble.js の refreshBadge() がキュー操作後に
  // 更新するので、enqueue/送信/破棄のいずれの操作でも自動的にここで反映される。
  const updateStatusPill = (s) => {
    const pill = document.getElementById("status-pill");
    if (!pill) return;
    pill.classList.remove("is-ok", "is-err");
    if ((s.scrobbleQueueCount || 0) > 0) {
      pill.textContent = `未送信スクロブル ${s.scrobbleQueueCount} 件`;
      pill.classList.add("is-err");
    } else if (s.authState === "authenticated") {
      pill.textContent = `Last.fm: ${s.username || ""}`;
      pill.classList.add("is-ok");
    } else if (s.authState === "key-only") {
      pill.textContent = `読取専用: ${s.username || ""}`;
    } else {
      pill.textContent = "";
    }
  };
  // appState.subscribe は登録時に必ず初回発火する（state.js subscribe）ため、
  // ここで updateStatusPill を別途呼ばなくても起動直後のステータスピルは描画される。
  appState.subscribe(["authState", "username", "scrobbleQueueCount"], updateStatusPill);

  // 10. 統計バックグラウンドサービス起動 + ヘッダー進捗インジケータ購読（提案A）
  //
  // 起動時に「今日（JST）のデータが既に IndexedDB にあれば取得しない」
  // 「無ければバックグラウンドで取得開始」する。
  // 統計画面に居ない間も Worker / fetch を継続する。
  //
  // ※ 音声経路 (<audio>/MediaSession/AudioContext) には一切触らない。
  //   iOS のロック画面・バックグラウンド再生は完全に独立。
  // 統計サブシステムは初回描画に不要なため動的 import で遅延読込する(起動時の JS パースを
  //   初回描画後へ回す)。以降の subscribe / startIfNeeded はこのモジュールを使う。
  //   ★ 読込失敗(オフライン+未キャッシュ等)は致命的でない(統計は背景機能)。失敗を main の
  //     catch へ伝播させると描画済みの再生画面が「起動失敗」で上書きされてしまうため、ここで
  //     握りつぶし統計だけ無効化する(以降の使用は statsService の null ガードで保護)。
  let statsService = null;
  try {
    statsService = await import("./lastfm/stats-service.js");
  } catch (e) {
    console.warn("[app] 統計サービス読込失敗(統計は無効化)", e);
  }
  const statsPill = document.getElementById("stats-progress-pill");
  if (statsPill) {
    statsPill.addEventListener("click", () => go("stats"));
  }
  if (statsService && statsPill) {
    statsService.subscribe((s) => {
      if (s.status === "fetching") {
        let label = "📊 " + (s.activity || "集計中");
        if (s.workerProgress && s.workerProgress.totalPages > 0) {
          label += ` (${s.workerProgress.page}/${s.workerProgress.totalPages})`;
        } else if (s.progress && s.progress.total > 0) {
          label += ` (${s.progress.current}/${s.progress.total})`;
        }
        statsPill.textContent = label;
        statsPill.hidden = false;
      } else {
        statsPill.hidden = true;
        statsPill.textContent = "";
      }
    });
  }
  // ユーザ名があれば起動時に取得開始（await しない＝ブロックしない）。
  // ただし apiKey が無い(secret 復号失敗・iOS のストレージ自動削除で username だけ
  // 残った)不整合状態では取得しない。さもないと全タスクが apiKey 無しで失敗し、
  // 起動直後に誤エラートーストが出る(LIFE-4)。
  const pubAfterBoot = getPublic();
  if (statsService && pubAfterBoot.username) {
    getAuth().then((auth) => {
      if (auth && auth.apiKey) {
        statsService.startIfNeeded(pubAfterBoot.username).catch((e) => {
          console.warn("[app] statsService.startIfNeeded 失敗", e);
        });
      }
    }).catch(() => {});
  }

  // PC / iPad 外付けキーボード向けショートカット (UI 層のみ・再生エンジン非改変)
  installKeyboardShortcuts();

  // Google Drive 永続 OAuth 自動更新モニター（裏で期限切れ前に自動更新・再生/スクロブル非接触）
  import("./gdrive/drive-service.js")
    .then((m) => { if (m && typeof m.startDriveAutoRefreshMonitor === "function") m.startDriveAutoRefreshMonitor(); })
    .catch(() => {});
}

function installKeyboardShortcuts() {
  if (typeof window === "undefined" || window.__musicPlayerShortcutsInstalled) return;
  window.__musicPlayerShortcutsInstalled = true;

  const isTypingTarget = (el) => {
    if (!el) return false;
    const tag = (el.tagName || "").toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
    return !!el.isContentEditable;
  };

  window.addEventListener("keydown", async (e) => {
    if (e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
    const target = e.target;

    // Escape: モーダルを閉じる or 詳細画面から1段戻る
    if (e.key === "Escape") {
      if (isTypingTarget(target)) return;
      const modalRoot = document.getElementById("modal-root");
      if (modalRoot && modalRoot.children.length > 0) return;
      const route = document.body?.dataset?.route || "";
      if (route === "artist" || route === "album" || route === "playlist" || route === "player") {
        e.preventDefault();
        back();
      }
      return;
    }

    if (isTypingTarget(target)) return;

    // Space: 再生 / 一時停止（ボタン等にフォーカスがない時）
    if (e.key === " " || e.code === "Space") {
      if (target && target.closest && target.closest("button, a, [role='button']")) return;
      if (appState.get().currentTrack) {
        e.preventDefault();
        togglePlay();
      }
      return;
    }

    // Shift + ← / →: 前曲 / 次曲、← / →: 5秒シーク
    if (e.key === "ArrowRight") {
      if (!appState.get().currentTrack) return;
      e.preventDefault();
      if (e.shiftKey) {
        playNext();
      } else {
        const s = appState.get();
        const dur = s.duration || s.currentTrack?.duration || 0;
        const nextPos = Math.min(dur || (s.currentTime || 0) + 5, (s.currentTime || 0) + 5);
        seekTo(nextPos);
      }
      return;
    }
    if (e.key === "ArrowLeft") {
      if (!appState.get().currentTrack) return;
      e.preventDefault();
      if (e.shiftKey) {
        playPrev();
      } else {
        const s = appState.get();
        seekTo(Math.max(0, (s.currentTime || 0) - 5));
      }
      return;
    }

    // /: 画面内の検索ボックスにフォーカス
    if (e.key === "/") {
      const searchInputs = Array.from(document.querySelectorAll('#view-root input[type="search"]'));
      const visible = searchInputs.find((el) => el.offsetParent !== null);
      if (visible) {
        e.preventDefault();
        visible.focus();
        visible.select?.();
      }
      return;
    }

    // ?: ショートカット一覧モーダル
    if (e.key === "?") {
      e.preventDefault();
      const { openModal } = await import("./ui/components.js");
      openModal({
        title: "⌨️ キーボードショートカット",
        bodyHtml: `
          <div class="shortcuts-help-list">
            <div class="shortcut-row"><kbd>Space</kbd><span>再生 / 一時停止</span></div>
            <div class="shortcut-row"><kbd>←</kbd> / <kbd>→</kbd><span>5 秒戻る / 5 秒進む</span></div>
            <div class="shortcut-row"><kbd>Shift</kbd> + <kbd>←</kbd> / <kbd>→</kbd><span>前の曲 / 次の曲</span></div>
            <div class="shortcut-row"><kbd>/</kbd><span>現在の画面の検索欄にフォーカス</span></div>
            <div class="shortcut-row"><kbd>Esc</kbd><span>モーダルを閉じる / 詳細画面から戻る</span></div>
            <div class="shortcut-row"><kbd>?</kbd><span>このショートカット一覧を表示</span></div>
          </div>
        `,
        actions: [{ label: "閉じる", primary: true }],
      });
    }
  });
}

main().catch((e) => {
  console.error("起動失敗", e);
  const root = document.getElementById("view-root");
  if (root) {
    root.textContent = "";
    const box = document.createElement("div");
    box.className = "empty-state";
    box.textContent = `起動失敗: ${e?.message || e}`;
    root.appendChild(box);
  }
});
