/**
 * Vercel Edge Function: Google Drive 永続 OAuth (Authorization Code + PKCE + Refresh Token)
 *
 * 【目的】
 * Google OAuth のアクセストークンは 1 時間で必ず失効するため、
 * Refresh Token をサーバー側で AES-256-GCM 暗号化して HttpOnly Cookie に保存し、
 * ポップアップ不要で裏から自動更新し続けられるようにする。
 *
 * 【必要な Vercel 環境変数】
 * - GOOGLE_CLIENT_ID       : Google Cloud OAuth 2.0 クライアント ID
 * - GOOGLE_CLIENT_SECRET   : Google Cloud OAuth 2.0 クライアントシークレット
 * - DRIVE_TOKEN_ENC_KEY    : Refresh Token 暗号化用のランダム秘密鍵 (32文字以上推奨)
 *
 * 【セキュリティ方針】
 * - Refresh Token はクライアント JS から一切読めない (HttpOnly; Secure; SameSite=Lax; Path=/api/drive-oauth)
 * - URL クエリやハッシュに access_token / refresh_token を載せない
 * - CSRF 対策: state + PKCE (S256) を短寿命 HttpOnly Cookie で検証
 * - POST / DELETE は同一オリジン検証を必須化
 */

export const config = {
  runtime: "edge",
};

const REFRESH_COOKIE_NAME = "drive_refresh_token";
const STATE_COOKIE_NAME = "drive_oauth_state";
const STREAM_COOKIE_NAME = "drive_stream_token";
const REFRESH_MAX_AGE_SEC = 180 * 24 * 60 * 60; // 180 days
const STATE_MAX_AGE_SEC = 600; // 10 min

const DRIVE_SCOPE =
  "https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.file openid email profile";

function getEnv(name) {
  try {
    if (typeof process !== "undefined" && process.env && process.env[name]) {
      return String(process.env[name]).trim();
    }
  } catch {}
  return "";
}

function getConfig() {
  const clientId = getEnv("GOOGLE_CLIENT_ID");
  const clientSecret = getEnv("GOOGLE_CLIENT_SECRET");
  const encKey = getEnv("DRIVE_TOKEN_ENC_KEY");
  const missing = [];
  if (!clientId) missing.push("GOOGLE_CLIENT_ID");
  if (!clientSecret) missing.push("GOOGLE_CLIENT_SECRET");
  if (!encKey) missing.push("DRIVE_TOKEN_ENC_KEY");
  else if (encKey.length < 16) missing.push("DRIVE_TOKEN_ENC_KEY (16文字以上必要)");
  const configured = missing.length === 0;
  return { clientId, clientSecret, encKey, configured, missing };
}

function isSecureRequest(req) {
  try {
    const u = new URL(req.url);
    return u.protocol === "https:" || (u.hostname !== "localhost" && u.hostname !== "127.0.0.1");
  } catch {
    return true;
  }
}

function getRedirectUri(req) {
  const u = new URL(req.url);
  return `${u.origin}/api/drive-oauth`;
}

function parseCookies(req) {
  const raw = req.headers.get("cookie") || "";
  const map = {};
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (!k) continue;
    try {
      map[k] = decodeURIComponent(v);
    } catch {
      map[k] = v;
    }
  }
  return map;
}

function verifyOrigin(req) {
  const origin = req.headers.get("origin");
  const host = req.headers.get("host");
  const secFetchSite = req.headers.get("sec-fetch-site");

  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return false;
  }
  if (origin) {
    try {
      const originUrl = new URL(origin);
      const reqHost = host || new URL(req.url).host;
      if (originUrl.host !== reqHost) return false;
      const isLocal = originUrl.hostname === "localhost" || originUrl.hostname === "127.0.0.1";
      if (!isLocal && originUrl.protocol !== "https:") return false;
    } catch {
      return false;
    }
  } else if (req.method === "POST" || req.method === "DELETE") {
    if (secFetchSite !== "same-origin") return false;
  }
  return true;
}

function base64UrlEncode(bytes) {
  let binary = "";
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < view.length; i++) {
    binary += String.fromCharCode(view[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlDecode(str) {
  const padded = String(str || "").replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (padded.length % 4)) % 4;
  const binary = atob(padded + "=".repeat(padLen));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

async function deriveAesKey(secret) {
  const enc = new TextEncoder();
  const hash = await crypto.subtle.digest("SHA-256", enc.encode(secret));
  return crypto.subtle.importKey("raw", hash, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function encryptPayload(payloadObj, secret) {
  const key = await deriveAesKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify(payloadObj));
  const cipherBuf = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext);
  return `${base64UrlEncode(iv)}.${base64UrlEncode(new Uint8Array(cipherBuf))}`;
}

export async function decryptPayload(encoded, secret) {
  if (!encoded || typeof encoded !== "string" || !encoded.includes(".")) return null;
  const [ivStr, dataStr] = encoded.split(".");
  if (!ivStr || !dataStr) return null;
  const key = await deriveAesKey(secret);
  const iv = base64UrlDecode(ivStr);
  const data = base64UrlDecode(dataStr);
  const plainBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, data);
  return JSON.parse(new TextDecoder().decode(plainBuf));
}

async function createPkcePair() {
  const verifierBytes = crypto.getRandomValues(new Uint8Array(32));
  const verifier = base64UrlEncode(verifierBytes);
  const challengeBuf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = base64UrlEncode(new Uint8Array(challengeBuf));
  return { verifier, challenge };
}

function makeCookie(name, value, { path, maxAge, secure }) {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    `Path=${path}`,
    `Max-Age=${maxAge}`,
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (secure) parts.push("Secure");
  if (maxAge === 0) parts.push("Expires=Thu, 01 Jan 1970 00:00:00 GMT");
  return parts.join("; ");
}

function jsonResponse(obj, status = 200, extraHeaders = null) {
  const headers = new Headers({
    "Content-Type": "application/json",
    "Cache-Control": "no-store, private",
    "X-Content-Type-Options": "nosniff",
  });
  if (extraHeaders) {
    for (const [k, v] of extraHeaders) headers.append(k, v);
  }
  return new Response(JSON.stringify(obj), { status, headers });
}

function redirectResponse(location, cookies = []) {
  const headers = new Headers({
    Location: location,
    "Cache-Control": "no-store, private",
  });
  for (const c of cookies) headers.append("Set-Cookie", c);
  return new Response(null, { status: 302, headers });
}

export default async function handler(req) {
  const url = new URL(req.url);
  const cfg = getConfig();
  const secure = isSecureRequest(req);
  const cookies = parseCookies(req);

  // 1. GET リクエスト
  if (req.method === "GET") {
    const action = url.searchParams.get("action") || "";

    // 1a. サーバー設定・Cookie 有無の確認
    if (action === "status") {
      return jsonResponse({
        ok: true,
        configured: cfg.configured,
        hasRefreshToken: cfg.configured && Boolean(cookies[REFRESH_COOKIE_NAME]),
        missing: cfg.missing,
      });
    }

    // 1b. OAuth 認証フロー開始 (Google 同意画面へリダイレクト)
    if (action === "start") {
      if (!cfg.configured) {
        return jsonResponse(
          { ok: false, error: "Server OAuth is not configured (missing GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / DRIVE_TOKEN_ENC_KEY)" },
          503
        );
      }
      const stateBytes = crypto.getRandomValues(new Uint8Array(24));
      const state = base64UrlEncode(stateBytes);
      const { verifier, challenge } = await createPkcePair();
      const rawReturn = url.searchParams.get("returnHash") || "#/library";
      const safeReturnHash = rawReturn.startsWith("#/") && rawReturn.length <= 120 ? rawReturn : "#/library";

      const stateToken = await encryptPayload({ state, verifier, returnHash: safeReturnHash, at: Date.now() }, cfg.encKey);
      const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      authUrl.searchParams.set("client_id", cfg.clientId);
      authUrl.searchParams.set("redirect_uri", getRedirectUri(req));
      authUrl.searchParams.set("response_type", "code");
      authUrl.searchParams.set("scope", DRIVE_SCOPE);
      authUrl.searchParams.set("access_type", "offline");
      authUrl.searchParams.set("prompt", "select_account consent");
      authUrl.searchParams.set("include_granted_scopes", "true");
      authUrl.searchParams.set("state", state);
      authUrl.searchParams.set("code_challenge", challenge);
      authUrl.searchParams.set("code_challenge_method", "S256");

      return redirectResponse(authUrl.toString(), [
        makeCookie(STATE_COOKIE_NAME, stateToken, { path: "/api/drive-oauth", maxAge: STATE_MAX_AGE_SEC, secure }),
      ]);
    }

    // 1c. Google からのコールバック (code / error)
    const oauthErr = url.searchParams.get("error");
    const code = url.searchParams.get("code");
    const returnedState = url.searchParams.get("state");
    const clearStateCookie = makeCookie(STATE_COOKIE_NAME, "", { path: "/api/drive-oauth", maxAge: 0, secure });

    if (oauthErr) {
      return redirectResponse(`/?drive_oauth_error=${encodeURIComponent(oauthErr)}#/settings`, [clearStateCookie]);
    }

    if (code) {
      if (!cfg.configured) {
        return redirectResponse(`/?drive_oauth_error=not_configured#/settings`, [clearStateCookie]);
      }
      let stateData = null;
      try {
        stateData = await decryptPayload(cookies[STATE_COOKIE_NAME], cfg.encKey);
      } catch {
        stateData = null;
      }
      if (!stateData || !returnedState || stateData.state !== returnedState || !stateData.verifier) {
        return redirectResponse(`/?drive_oauth_error=invalid_state#/settings`, [clearStateCookie]);
      }

      const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: cfg.clientId,
          client_secret: cfg.clientSecret,
          code,
          code_verifier: stateData.verifier,
          grant_type: "authorization_code",
          redirect_uri: getRedirectUri(req),
        }),
      });
      const tokenJson = await tokenRes.json().catch(() => ({}));
      if (!tokenRes.ok || !tokenJson.access_token) {
        const errCode = tokenJson.error || "token_exchange_failed";
        return redirectResponse(`/?drive_oauth_error=${encodeURIComponent(errCode)}#/settings`, [clearStateCookie]);
      }

      // アカウント識別子を取得（失敗しても継続）
      let email = "";
      let displayName = "";
      try {
        const aboutRes = await fetch("https://www.googleapis.com/drive/v3/about?fields=user(emailAddress,displayName)", {
          headers: { Authorization: `Bearer ${tokenJson.access_token}` },
        });
        if (aboutRes.ok) {
          const about = await aboutRes.json();
          email = String(about?.user?.emailAddress || "").trim();
          displayName = String(about?.user?.displayName || "").trim();
        }
      } catch {}

      const outCookies = [clearStateCookie];
      const maxAgeStream = Math.min(3600, Math.max(60, Math.floor(Number(tokenJson.expires_in) || 3600)));
      outCookies.push(makeCookie(STREAM_COOKIE_NAME, tokenJson.access_token, { path: "/api/drive-stream", maxAge: maxAgeStream, secure }));

      if (tokenJson.refresh_token) {
        const encryptedRefresh = await encryptPayload(
          { rt: tokenJson.refresh_token, email, displayName, at: Date.now() },
          cfg.encKey
        );
        outCookies.push(makeCookie(REFRESH_COOKIE_NAME, encryptedRefresh, { path: "/api/drive-oauth", maxAge: REFRESH_MAX_AGE_SEC, secure }));
      }

      const retHash = stateData.returnHash && stateData.returnHash.startsWith("#/") ? stateData.returnHash : "#/library";
      return redirectResponse(`/?drive_oauth=connected${retHash}`, outCookies);
    }

    return jsonResponse({ ok: false, error: "Invalid request" }, 400);
  }

  // 2. POST: Refresh Token から最新アクセストークンを発行
  if (req.method === "POST") {
    if (!verifyOrigin(req)) {
      return jsonResponse({ ok: false, error: "Forbidden: cross-origin requests rejected" }, 403);
    }
    if (!cfg.configured) {
      return jsonResponse({ ok: false, error: "not_configured", configured: false }, 503);
    }
    const rawCookie = cookies[REFRESH_COOKIE_NAME];
    if (!rawCookie) {
      return jsonResponse({ ok: false, error: "no_refresh_token", hasRefreshToken: false }, 401);
    }

    let saved = null;
    try {
      saved = await decryptPayload(rawCookie, cfg.encKey);
    } catch {
      saved = null;
    }
    if (!saved || !saved.rt) {
      const clearRefresh = makeCookie(REFRESH_COOKIE_NAME, "", { path: "/api/drive-oauth", maxAge: 0, secure });
      return jsonResponse({ ok: false, error: "invalid_refresh_cookie" }, 401, [["Set-Cookie", clearRefresh]]);
    }

    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
        refresh_token: saved.rt,
        grant_type: "refresh_token",
      }),
    });
    const tokenJson = await tokenRes.json().catch(() => ({}));
    if (!tokenRes.ok || !tokenJson.access_token) {
      const isRevoked = tokenJson.error === "invalid_grant";
      const extra = [];
      if (isRevoked) {
        extra.push(["Set-Cookie", makeCookie(REFRESH_COOKIE_NAME, "", { path: "/api/drive-oauth", maxAge: 0, secure })]);
        extra.push(["Set-Cookie", makeCookie(STREAM_COOKIE_NAME, "", { path: "/api/drive-stream", maxAge: 0, secure })]);
      }
      return jsonResponse(
        { ok: false, error: tokenJson.error || "refresh_failed", revoked: isRevoked },
        isRevoked ? 401 : 502,
        extra
      );
    }

    const expiresIn = Math.min(3600, Math.max(60, Math.floor(Number(tokenJson.expires_in) || 3600)));
    const extraHeaders = [
      ["Set-Cookie", makeCookie(STREAM_COOKIE_NAME, tokenJson.access_token, { path: "/api/drive-stream", maxAge: expiresIn, secure })],
    ];

    // Google が新しい refresh_token を返した場合はローテーション保存
    if (tokenJson.refresh_token && tokenJson.refresh_token !== saved.rt) {
      const rotated = await encryptPayload(
        { rt: tokenJson.refresh_token, email: saved.email || "", displayName: saved.displayName || "", at: Date.now() },
        cfg.encKey
      );
      extraHeaders.push(["Set-Cookie", makeCookie(REFRESH_COOKIE_NAME, rotated, { path: "/api/drive-oauth", maxAge: REFRESH_MAX_AGE_SEC, secure })]);
    }

    return jsonResponse(
      {
        ok: true,
        access_token: tokenJson.access_token,
        expires_in: expiresIn,
        email: saved.email || "",
        displayName: saved.displayName || "",
      },
      200,
      extraHeaders
    );
  }

  // 3. DELETE: 永続セッション破棄
  if (req.method === "DELETE") {
    if (!verifyOrigin(req)) {
      return jsonResponse({ ok: false, error: "Forbidden: cross-origin requests rejected" }, 403);
    }
    return jsonResponse({ ok: true, cleared: true }, 200, [
      ["Set-Cookie", makeCookie(REFRESH_COOKIE_NAME, "", { path: "/api/drive-oauth", maxAge: 0, secure })],
      ["Set-Cookie", makeCookie(STATE_COOKIE_NAME, "", { path: "/api/drive-oauth", maxAge: 0, secure })],
      ["Set-Cookie", makeCookie(STREAM_COOKIE_NAME, "", { path: "/api/drive-stream", maxAge: 0, secure })],
    ]);
  }

  return jsonResponse({ ok: false, error: "Method Not Allowed" }, 405, [["Allow", "GET, POST, DELETE"]]);
}
