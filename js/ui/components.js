/**
 * 共通UIコンポーネント（トースト・モーダル・確認ダイアログ）
 */

/**
 * トースト通知を出す
 * @param {string} msg
 * @param {"info"|"ok"|"err"} kind
 * @param {number} ms
 */
export function toast(msg, kind = "info", ms = 2500, action = null) {
  if (typeof document === "undefined") return;
  const root = document.getElementById("toast-root");
  if (!root) return;
  const el = document.createElement("div");
  el.className = "toast" + (kind === "ok" ? " is-ok" : kind === "err" ? " is-err" : kind === "warn" ? " is-warn" : "");

  const span = document.createElement("span");
  span.textContent = msg;
  el.appendChild(span);

  if (action && action.label && typeof action.onClick === "function") {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "toast-action-btn";
    btn.textContent = action.label;
    btn.style.marginLeft = "10px";
    btn.style.padding = "2px 8px";
    btn.style.fontSize = "12px";
    btn.style.fontWeight = "600";
    btn.style.borderRadius = "4px";
    btn.style.border = "1px solid currentColor";
    btn.style.background = "transparent";
    btn.style.color = "inherit";
    btn.style.cursor = "pointer";
    btn.onclick = (e) => {
      e.stopPropagation();
      try { action.onClick(); } catch {}
    };
    el.appendChild(btn);
  }

  root.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transition = "opacity 0.2s";
    setTimeout(() => el.remove(), 220);
  }, ms);
}

/**
 * 進行中の非同期処理（ダウンロード等）の進捗を単一のトーストで更新表示
 * @param {string} msg
 */
export function updateProgressToast(msg) {
  if (typeof document === "undefined") return;
  const root = document.getElementById("toast-root");
  if (!root) return;
  let el = document.getElementById("toast-progress-active");
  if (!el) {
    el = document.createElement("div");
    el.id = "toast-progress-active";
    el.className = "toast is-progress";
    el.style.fontWeight = "600";
    el.style.letterSpacing = "0.02em";
    root.appendChild(el);
  }
  el.textContent = msg;
}

/**
 * 進行中トーストを消去
 */
export function dismissProgressToast() {
  if (typeof document === "undefined") return;
  const el = document.getElementById("toast-progress-active");
  if (el) {
    el.style.opacity = "0";
    el.style.transition = "opacity 0.2s";
    setTimeout(() => {
      try { el.remove(); } catch {}
    }, 220);
  }
}

// 現在アクティブなモーダルのインスタンス管理（二重オープン時の自動解放＆安全な連動）
let currentModalInstance = null;

/**
 * モーダルを開く
 * @param {object} opts
 * @param {string} opts.title
 * @param {string|Node} opts.body
 * @param {Array<{label: string, primary?: boolean, danger?: boolean, onClick: () => (boolean|void|Promise<boolean|void>)}>} opts.actions
 *   onClick が false を返すとモーダルが閉じない
 * @returns {Promise<void>}
 */
let modalTitleSeq = 0;

function getFocusableElements(container) {
  if (!container || typeof container.querySelectorAll !== "function") return [];
  return Array.from(
    container.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')
  ).filter((el) => !el.hidden && el.offsetParent !== null);
}

export function openModal({ title, body, bodyHtml, actions, buttons, onClose, modalClass = "" } = {}) {
  const resolvedBody = body !== undefined ? body : bodyHtml;
  const resolvedActions = Array.isArray(actions) ? actions : (Array.isArray(buttons) ? buttons : []);
  let modalRef = null;
  let closeRef = () => closeActiveModalSync();

  const p = new Promise((resolve) => {
    const root = document.getElementById("modal-root");
    if (!root) { resolve(); return; }

    const prevFocused = (typeof document !== "undefined" && typeof HTMLElement !== "undefined" && document.activeElement instanceof HTMLElement)
      ? document.activeElement
      : null;

    // 既に開いているモーダルがあれば、そのリスナー等を確実に解放し、直前の Promise を解決
    if (currentModalInstance && typeof currentModalInstance.cleanup === "function") {
      currentModalInstance.cleanup({ keepVisible: true });
    }

    root.innerHTML = "";
    root.hidden = false;
    if (document.body && document.body.classList) document.body.classList.add("modal-open");

    const modal = document.createElement("div");
    modal.className = modalClass ? `modal ${modalClass}` : "modal";
    if (typeof modal.setAttribute === "function") {
      modal.setAttribute("role", "dialog");
      modal.setAttribute("aria-modal", "true");
    }
    modal.tabIndex = -1;
    modalRef = modal;

    if (title) {
      const h = document.createElement("h2");
      const titleId = `modal-title-${++modalTitleSeq}`;
      h.id = titleId;
      h.textContent = title;
      if (typeof modal.setAttribute === "function") {
        modal.setAttribute("aria-labelledby", titleId);
      }
      modal.appendChild(h);
    }

    const bodyWrap = document.createElement("div");
    if (typeof resolvedBody === "string") {
      bodyWrap.innerHTML = resolvedBody;
    } else if (resolvedBody instanceof Node) {
      bodyWrap.appendChild(resolvedBody);
    }
    modal.appendChild(bodyWrap);

    const actionsWrap = document.createElement("div");
    actionsWrap.className = "modal-actions";

    // キーボード操作（全ダイアログ共通）:
    //   - Tab / Shift+Tab: モーダル内フォーカストラップ
    //   - Enter:  primary ボタン（送信/OK）を押下
    //   - Escape: 先頭ボタン（慣例上キャンセル）を押下してダイアログを閉じる
    let lastCompositionEndedAt = 0;
    const onCompositionEnd = () => { lastCompositionEndedAt = Date.now(); };
    document.addEventListener("compositionend", onCompositionEnd);

    const onKeydown = (e) => {
      if (e.isComposing || e.keyCode === 229 || (Date.now() - lastCompositionEndedAt < 100)) return;
      if (e.key === "Tab") {
        const focusables = getFocusableElements(modal);
        if (focusables.length === 0) {
          e.preventDefault();
          modal.focus();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey) {
          if (document.activeElement === first || !modal.contains(document.activeElement)) {
            e.preventDefault();
            last.focus();
          }
        } else if (document.activeElement === last || !modal.contains(document.activeElement)) {
          e.preventDefault();
          first.focus();
        }
        return;
      }
      if (e.key === "Enter") {
        if (e.target && (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA")) {
          if (e.target.dataset.enterSubmit !== "true") return;
        }
        const primary = modal.querySelector(".modal-actions .btn.primary");
        if (primary) { e.preventDefault(); primary.click(); }
      } else if (e.key === "Escape") {
        const cancelBtn = modal.querySelector(".modal-actions .btn:not(.danger):not(.primary)") || modal.querySelector(".modal-actions .btn:not(.danger)");
        if (cancelBtn) { e.preventDefault(); cancelBtn.click(); }
        else { close(); }
      }
    };

    const onRootClick = (e) => {
      if (e.target === root) {
        close();
      }
    };
    root.addEventListener("click", onRootClick);

    let isCleanedUp = false;
    const cleanup = ({ keepVisible = false } = {}) => {
      if (isCleanedUp) return;
      isCleanedUp = true;
      document.removeEventListener("keydown", onKeydown);
      document.removeEventListener("compositionend", onCompositionEnd);
      root.removeEventListener("click", onRootClick);
      if (typeof onClose === "function") {
        try { onClose(); } catch {}
      }
      if (!keepVisible) {
        // 次のモーダルが開かれていない場合のみ root を非表示・クリア
        if (currentModalInstance === instance) {
          root.hidden = true;
          root.innerHTML = "";
          currentModalInstance = null;
          if (document.body && document.body.classList) document.body.classList.remove("modal-open");
          if (prevFocused && prevFocused.isConnected && typeof prevFocused.focus === "function") {
            try { prevFocused.focus(); } catch {}
          }
        }
      }
      resolve();
    };

    const instance = { modal, cleanup };
    currentModalInstance = instance;

    const close = () => {
      cleanup({ keepVisible: false });
    };
    closeRef = close;

    if (resolvedActions.length === 0) {
      const ok = document.createElement("button");
      ok.type = "button";
      ok.className = "btn primary";
      ok.textContent = "OK";
      ok.addEventListener("click", close);
      actionsWrap.appendChild(ok);
    } else {
      for (const a of resolvedActions) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = a.className
          ? a.className
          : ("btn" + (a.primary ? " primary" : "") + (a.danger ? " danger" : ""));
        if (a.id) btn.id = a.id;
        if (a.disabled) btn.disabled = true;
        btn.textContent = a.label;
        btn.addEventListener("click", async () => {
          try {
            const r = typeof a.onClick === "function" ? await a.onClick() : true;
            if (r !== false) close();
          } catch (err) {
            toast(String(err && err.message || err), "err");
          }
        });
        actionsWrap.appendChild(btn);
      }
    }

    modal.appendChild(actionsWrap);
    root.appendChild(modal);

    // モーダル表示中のみ Tab/Enter/Escape を待ち受ける（close 時に解除）
    document.addEventListener("keydown", onKeydown);
    // フォーカスをモーダル内へ移動
    try {
      const focusables = getFocusableElements(modal);
      if (focusables.length > 0) focusables[0].focus();
      else modal.focus();
    } catch {}
  });

  p.el = modalRef;
  p.close = closeRef;
  return p;
}

/**
 * 現在開いている共通モーダルを直接・同期的に閉じる（リスナー解除・DOMクリア・Promise解決）
 */
export function closeActiveModalSync() {
  if (currentModalInstance && typeof currentModalInstance.cleanup === "function") {
    currentModalInstance.cleanup({ keepVisible: false });
  } else {
    const root = document.getElementById("modal-root");
    if (root) {
      root.hidden = true;
      root.innerHTML = "";
    }
  }
}

/**
 * 現在開いている共通モーダル(openModal / confirm / promptForm 由来)を「キャンセル」で閉じる。
 *   #modal-root は全画面共有のため、モーダルを開いたまま画面遷移(Android のハードウェア戻る/
 *   ブラウザ戻る/プログラム遷移)すると、半透明 backdrop(全画面 inset:0)が遷移後の画面に残り
 *   全タップを吸収してアプリが操作不能になる。router が遷移時にこれを呼んで確実に閉じる。
 *   先頭ボタン(慣例上キャンセル)を click することで、各ダイアログの onClick が走り、待機中の
 *   Promise が cancel 値(false/null)で resolve され、keydown リスナ解除・root 非表示まで既存の
 *   close 経路を通る(Promise の取りこぼし・リスナ漏れを防ぐ)。
 */
export function dismissActiveModal() {
  const root = document.getElementById("modal-root");
  if (!root || root.hidden) return;
  const cancelBtn = root.querySelector(".modal-actions .btn:not(.danger):not(.primary)") || root.querySelector(".modal-actions .btn:not(.danger)");
  if (cancelBtn) {
    cancelBtn.click();
  } else {
    // 共通モーダル以外(独自構造のモーダル)が開いている場合のフォールバック: 直接閉じる。
    closeActiveModalSync();
  }
}

/**
 * 確認ダイアログ
 * @returns {Promise<boolean>}
 */
export function confirm(message, { title = "確認", okLabel = "OK", cancelLabel = "キャンセル", danger = false } = {}) {
  return new Promise((resolve) => {
    openModal({
      title,
      // white-space:pre-line で本文中の改行(\n)を尊重する(複数行の確認メッセージが
      //   HTML 折りたたみで 1 行に潰れないように。escapeHtml 済みなので XSS は無い)。
      body: `<p style="white-space:pre-line;">${escapeHtml(message)}</p>`,
      actions: [
        { label: cancelLabel, onClick: () => { resolve(false); } },
        { label: okLabel, primary: !danger, danger, onClick: () => { resolve(true); } },
      ],
    }).then(() => {
      resolve(false);
    });
  });
}

/**
 * 簡単な入力フォームを表示
 * @param {Array<{name: string, label: string, type?: string, value?: string, placeholder?: string, autocomplete?: string}>} fields
 * @returns {Promise<Record<string,string>|null>}
 */
export function promptForm(title, fields, { okLabel = "OK", cancelLabel = "キャンセル" } = {}) {
  return new Promise((resolve) => {
    const wrap = document.createElement("div");
    const inputs = {};
    for (const f of fields) {
      const row = document.createElement("div");
      row.className = "modal-row";
      const inputId = `prompt-field-${++modalTitleSeq}-${String(f.name || "f").replace(/[^a-zA-Z0-9_-]/g, "")}`;
      const label = document.createElement("label");
      label.htmlFor = inputId;
      label.textContent = f.label;
      const input = document.createElement("input");
      input.id = inputId;
      input.type = f.type || "text";
      input.value = f.value || "";
      input.placeholder = f.placeholder || "";
      // autocomplete は呼出側が指定可能。type=password では "off" がブラウザに
      // 無視されパスワードマネージャ保存を誘発するため、秘匿フィールドは
      // "new-password" を渡して保存プロンプトを抑止できるようにする。
      input.autocomplete = f.autocomplete || "off";
      input.spellcheck = false;
      input.dataset.enterSubmit = "true";
      inputs[f.name] = input;
      row.appendChild(label);
      row.appendChild(input);
      wrap.appendChild(row);
    }
    openModal({
      title,
      body: wrap,
      actions: [
        { label: cancelLabel, onClick: () => resolve(null) },
        { label: okLabel, primary: true, onClick: () => {
          const out = {};
          for (const k of Object.keys(inputs)) out[k] = inputs[k].value;
          resolve(out);
        }},
      ],
    }).then(() => {
      resolve(null);
    });
    // 最初の入力にフォーカス
    setTimeout(() => {
      const first = Object.values(inputs)[0];
      if (first) first.focus();
    }, 50);
  });
}

/**
 * ステータスピル更新
 */
export function setStatus(text, kind = "") {
  const el = document.getElementById("status-pill");
  if (!el) return;
  el.textContent = text || "";
  el.classList.remove("is-ok", "is-err");
  if (kind === "ok") el.classList.add("is-ok");
  if (kind === "err") el.classList.add("is-err");
}

/**
 * HTML / 属性値のエスケープ
 * null / undefined は空文字として扱う（src="" や data-xxx="" の安全な初期値）
 *
 * < > & " ' を全てエスケープするので、テキストノード・属性値どちらの
 * コンテキストでも安全に使える。属性値専用に意味付けたい場合は escapeAttr を使う
 * (実装は同じだが、コードを読む人に「この箇所は属性値である」と明示できる)。
 */
export function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[c]);
}

/**
 * 属性値専用のエスケープ（escapeHtml の別名）。
 * 各 view-*.js で `const escapeAttr = escapeHtml;` と重複定義していた箇所を
 * 共通化するために導入。
 */
export const escapeAttr = escapeHtml;

/**
 * 時間表示 (秒 → mm:ss)
 */
export function formatTime(sec) {
  if (!isFinite(sec) || sec < 0) return "0:00";
  const s = Math.floor(sec);
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${r.toString().padStart(2, "0")}`;
}
