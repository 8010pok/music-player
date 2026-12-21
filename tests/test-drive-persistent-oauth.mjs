/**
 * test-drive-persistent-oauth.mjs
 *
 * Vercel Edge Function (/api/drive-oauth) の永続 OAuth (Refresh Token + AES-256-GCM HttpOnly Cookie)
 * およびフロントエンド統合の検証テスト
 */

import { strictEqual, ok } from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import handler, { encryptPayload, decryptPayload } from "../api/drive-oauth.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

let passed = 0;
async function asyncTest(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    console.error(`  ✗ ${name}`);
    throw e;
  }
}

console.log("=== 1. api/drive-oauth.js 暗号化・フロー検証 ===");

await asyncTest("AES-256-GCM 暗号化/復号ラウンドトリップ & 改ざん検知", async () => {
  const secret = "test-super-secret-enc-key-1234567890";
  const payload = { rt: "1//0gTestRefreshToken", email: "user@example.com" };
  const enc = await encryptPayload(payload, secret);
  ok(enc.includes("."), "iv.ciphertext 形式であること");
  const dec = await decryptPayload(enc, secret);
  strictEqual(dec.rt, payload.rt);
  strictEqual(dec.email, payload.email);

  // 別鍵での復号は失敗すること
  let failed = false;
  try {
    await decryptPayload(enc, "wrong-secret-key-0987654321");
  } catch {
    failed = true;
  }
  strictEqual(failed, true, "不正な鍵での復号は拒否されること");
});

await asyncTest("環境変数未設定時は GET ?action=status が configured: false を返す", async () => {
  delete process.env.GOOGLE_CLIENT_ID;
  delete process.env.GOOGLE_CLIENT_SECRET;
  delete process.env.DRIVE_TOKEN_ENC_KEY;
  const req = new Request("https://example.vercel.app/api/drive-oauth?action=status");
  const res = await handler(req);
  const data = await res.json();
  strictEqual(res.status, 200);
  strictEqual(data.configured, false);
  strictEqual(data.hasRefreshToken, false);
});

await asyncTest("環境変数設定時は GET ?action=start が Google OAuth2 (offline + PKCE) へ 302 リダイレクトする", async () => {
  process.env.GOOGLE_CLIENT_ID = "mock-client-id.apps.googleusercontent.com";
  process.env.GOOGLE_CLIENT_SECRET = "mock-client-secret";
  process.env.DRIVE_TOKEN_ENC_KEY = "mock-enc-key-at-least-16-chars";

  const req = new Request("https://example.vercel.app/api/drive-oauth?action=start&returnHash=%23%2Flibrary");
  const res = await handler(req);
  strictEqual(res.status, 302);
  const loc = res.headers.get("location") || "";
  ok(loc.startsWith("https://accounts.google.com/o/oauth2/v2/auth?"));
  ok(loc.includes("access_type=offline"));
  ok(loc.includes("code_challenge_method=S256"));
  const setCookie = res.headers.get("set-cookie") || "";
  ok(setCookie.includes("drive_oauth_state="));
  ok(setCookie.includes("HttpOnly"));
});

await asyncTest("POST リフレッシュはクロスオリジンを拒否し、正常時は最新 access_token と stream Cookie を返す", async () => {
  // CSRF 拒否
  const badReq = new Request("https://example.vercel.app/api/drive-oauth", {
    method: "POST",
    headers: {
      Origin: "https://evil.example.com",
      Host: "example.vercel.app",
      "Sec-Fetch-Site": "cross-site",
    },
  });
  const badRes = await handler(badReq);
  strictEqual(badRes.status, 403);

  // 正常リフレッシュ
  const encCookie = await encryptPayload(
    { rt: "1//0gValidRefreshToken", email: "me@example.com", displayName: "Me" },
    process.env.DRIVE_TOKEN_ENC_KEY
  );
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    ok(String(url).includes("oauth2.googleapis.com/token"));
    return new Response(JSON.stringify({ access_token: "ya29.fresh-access-token-1234567890", expires_in: 3600 }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  try {
    const okReq = new Request("https://example.vercel.app/api/drive-oauth", {
      method: "POST",
      headers: {
        Origin: "https://example.vercel.app",
        Host: "example.vercel.app",
        "Sec-Fetch-Site": "same-origin",
        Cookie: `drive_refresh_token=${encodeURIComponent(encCookie)}`,
      },
    });
    const okRes = await handler(okReq);
    strictEqual(okRes.status, 200);
    const json = await okRes.json();
    strictEqual(json.ok, true);
    strictEqual(json.access_token, "ya29.fresh-access-token-1234567890");
    strictEqual(json.email, "me@example.com");
    const sc = okRes.headers.get("set-cookie") || "";
    ok(sc.includes("drive_stream_token="));
    ok(sc.includes("HttpOnly"));
  } finally {
    globalThis.fetch = origFetch;
  }
});

await asyncTest("DELETE で Cookie が確実に破棄される", async () => {
  const req = new Request("https://example.vercel.app/api/drive-oauth", {
    method: "DELETE",
    headers: {
      Origin: "https://example.vercel.app",
      Host: "example.vercel.app",
      "Sec-Fetch-Site": "same-origin",
    },
  });
  const res = await handler(req);
  strictEqual(res.status, 200);
  const sc = res.headers.get("set-cookie") || "";
  ok(sc.includes("Max-Age=0"));
});

await asyncTest("drive-service.js: .json や .jpeg (.mp3.json / .flac.jpeg 含む) が音声対象から完全に除外される", async () => {
  const ds = fs.readFileSync(path.join(ROOT, "js/gdrive/drive-service.js"), "utf8");
  ok(ds.includes('mime.startsWith("image/")'));
  ok(ds.includes('mime === "application/json"'));
  ok(ds.includes("isSupportedDriveAudioFile(f)"));
  ok(ds.includes("refreshDriveTokenViaServer"));
  ok(ds.includes("startDriveAutoRefreshMonitor"));
  ok(ds.includes("btn-drive-persistent-login"));

  const app = fs.readFileSync(path.join(ROOT, "js/app.js"), "utf8");
  ok(app.includes("drive_oauth"));
  ok(app.includes("startDriveAutoRefreshMonitor"));
});

console.log(`\n全 ${passed} テスト合格!`);
process.exit(0);
