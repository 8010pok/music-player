import handler from "../api/youtube.js";
import { strictEqual, ok } from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function test() {
  console.log("=== Testing api/youtube.js handler ===");

  // 1. OPTIONS preflight (同一オリジンのみ許可、クロスオリジンは 403 拒否)
  const optReq = new Request("http://localhost/api/youtube", {
    method: "OPTIONS",
    headers: { Origin: "http://localhost", Host: "localhost" },
  });
  const optRes = await handler(optReq);
  strictEqual(optRes.status, 204);
  strictEqual(optRes.headers.get("access-control-allow-origin"), "http://localhost");
  strictEqual(optRes.headers.get("x-content-type-options"), "nosniff");

  const crossReq = new Request("http://localhost/api/youtube?action=info&id=dQw4w9WgXcQ", {
    headers: { Origin: "https://evil.example", Host: "localhost", "Sec-Fetch-Site": "cross-site" },
  });
  const crossRes = await handler(crossReq);
  strictEqual(crossRes.status, 403);

  const ssrfReq = new Request("http://localhost/api/youtube?action=stream&url=https://evil.example/xss.html");
  const ssrfRes = await handler(ssrfReq);
  strictEqual(ssrfRes.status, 400);

  const badIdReq = new Request("http://localhost/api/youtube?action=info&id=../../etc/passwd");
  const badIdRes = await handler(badIdReq);
  strictEqual(badIdRes.status, 400);
  console.log("  ✓ OPTIONS preflight, same-origin, SSRF & ID validation tests passed");

  // 2. Info request
  const infoReq = new Request("http://localhost/api/youtube?action=info&id=dQw4w9WgXcQ");
  const infoRes = await handler(infoReq);
  strictEqual(infoRes.status, 200);
  const infoData = await infoRes.json();
  ok(infoData.title);
  strictEqual(infoData.videoId, "dQw4w9WgXcQ");
  console.log("  ✓ action=info test passed, title:", infoData.title.slice(0, 30));

  // 3. Stream request with Range
  const streamReq = new Request("http://localhost/api/youtube?action=stream&id=dQw4w9WgXcQ", {
    headers: { Range: "bytes=0-1023", Origin: "http://localhost", Host: "localhost" }
  });
  const streamRes = await handler(streamReq);
  strictEqual(streamRes.status, 206);
  strictEqual(streamRes.headers.get("access-control-allow-origin"), "http://localhost");
  strictEqual(streamRes.headers.get("x-content-type-options"), "nosniff");
  const streamBuf = await streamRes.arrayBuffer();
  strictEqual(streamBuf.byteLength, 1024);
  console.log("  ✓ action=stream test passed, received bytes:", streamBuf.byteLength);

  // 4. ANDROID_VR が bot 判定される動画でも、複数クライアント試行で音源が取れること
  //    (2026-12 回帰: ANDROID_VR 固定だった頃に取得失敗した実例)
  const gatedReq = new Request("http://localhost/api/youtube?action=info&id=FD2T0nT-Bck");
  const gatedRes = await handler(gatedReq);
  strictEqual(gatedRes.status, 200);
  const gatedData = await gatedRes.json();
  ok(gatedData.audioUrl, "audioUrl should be resolved via a non-ANDROID_VR client");
  strictEqual(gatedData.source, "innertube");
  console.log("  ✓ multi-client fallback test passed, title:", (gatedData.title || "").slice(0, 30));

  // 5. InnerTube が複数クライアント構成であること (単一クライアントへ戻さない)
  const apiCode = fs.readFileSync(path.join(__dirname, "../api/youtube.js"), "utf8");
  ok(apiCode.includes("INNERTUBE_CLIENTS"), "INNERTUBE_CLIENTS table should exist");
  ok(apiCode.includes('clientName: "ANDROID"'), "ANDROID client should be configured");
  ok(apiCode.includes('clientName: "IOS"'), "IOS client should be configured");
  ok(apiCode.includes('clientName: "ANDROID_VR"'), "ANDROID_VR client should remain as a fallback");
  console.log("  ✓ multi-client configuration test passed");

  // 6. Invidious 先頭インスタンスが生きていて、Vercel 出口では InnerTube が
  //    弾かれる動画でも音源フォーマットを返すこと (2026-12 の命綱の死活監視)
  const invRes = await fetch("https://yt.chocolatemoo53.com/api/v1/videos/FD2T0nT-Bck", {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(15000),
  });
  strictEqual(invRes.status, 200);
  const invData = await invRes.json();
  const invAudio = (invData.adaptiveFormats || []).filter((f) => f.type && f.type.includes("audio") && f.url);
  ok(invAudio.length > 0, "live Invidious instance should return audio formats");
  const apiCode2 = fs.readFileSync(path.join(__dirname, "../api/youtube.js"), "utf8");
  ok(apiCode2.includes('"https://yt.chocolatemoo53.com"'), "verified Invidious instance should be listed");
  console.log("  ✓ live Invidious instance test passed, audio formats:", invAudio.length);

  // 7. debug=1 のときだけ段別ログ (debugStageLog) が返り、通常応答には含まれないこと
  const dbgRes = await handler(new Request("http://localhost/api/youtube?action=info&id=dQw4w9WgXcQ&debug=1"));
  strictEqual(dbgRes.status, 200);
  const dbgData = await dbgRes.json();
  ok(Array.isArray(dbgData.debugStageLog), "debugStageLog should be present with debug=1");
  ok(dbgData.debugStageLog.some((e) => e.stage === "savetube"), "stage log should include savetube");
  ok(dbgData.debugStageLog.some((e) => e.stage === "innertube" && e.ok), "stage log should include a successful innertube entry");
  const plainRes = await handler(new Request("http://localhost/api/youtube?action=info&id=dQw4w9WgXcQ"));
  const plainData = await plainRes.json();
  strictEqual(plainData.debugStageLog, undefined, "debugStageLog must not appear without debug=1");
  console.log("  ✓ debug stage log test passed, entries:", dbgData.debugStageLog.length);

  console.log("All api/youtube.js tests passed! ✓");
}

test().catch((e) => {
  console.error("Test failed:", e);
  process.exit(1);
});
