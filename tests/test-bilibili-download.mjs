/**
 * Bilibili 無変換 M4A ダウンロード機能の単体テスト
 * - URL / BV ID / b23.tv / 分P 抽出
 * - SSRF ガード (bilivideo.com / bilivideo.cn / acgvideo.com / hdslb.com / biliapi.net のみ許可)
 * - WBI 署名 (MD5 + パラメータソート) の決定性・整合性
 * - /api/bilibili ハンドラのメソッド・Origin・パラメータ・SSRF 拒否検証
 * - downloadBilibiliM4a の HTML/JSON 応答拒否 & Content-Length 途中切断検知
 */

import assert from "node:assert/strict";
import handler, {
  isValidBvid,
  isAllowedBilibiliAudioUrl,
  isAllowedB23Url,
  signWbiParams,
  extractJsonObjectAfter,
  _resetBiliVisitorCookieCache,
} from "../api/bilibili.js";
import {
  extractBilibiliId,
  extractBilibiliShareTitle,
  downloadBilibiliM4a,
} from "../js/bilibili/bilibili-service.js";
import crypto from "node:crypto";

let passed = 0;
async function test(name, fn) {
  await fn();
  console.log(`  PASS: ${name}`);
  passed++;
}

console.log("=== Bilibili unconverted M4A unit tests ===");

// 1. isValidBvid
await test("isValidBvid accepts valid BV IDs and rejects invalid inputs", () => {
  assert.equal(isValidBvid("BV1xx411c7mD"), true);
  assert.equal(isValidBvid("BV1AbCdEf123"), true);
  assert.equal(isValidBvid("BV123"), false);
  assert.equal(isValidBvid("av170001"), false);
  assert.equal(isValidBvid("BV1xx411c7mD;rm"), false);
  assert.equal(isValidBvid(""), false);
  assert.equal(isValidBvid(null), false);
});

// 2. extractBilibiliId
await test("extractBilibiliId parses BV ID, URL, multi-part p=, and b23.tv short URLs", () => {
  assert.deepEqual(extractBilibiliId("BV1xx411c7mD"), {
    bvid: "BV1xx411c7mD",
    page: 1,
    shortUrl: null,
  });
  assert.deepEqual(
    extractBilibiliId("https://www.bilibili.com/video/BV1xx411c7mD/?p=3&spm_id_from=333.999"),
    { bvid: "BV1xx411c7mD", page: 3, shortUrl: null }
  );
  assert.deepEqual(
    extractBilibiliId("https://m.bilibili.com/video/BV1AbCdEf123?p=2"),
    { bvid: "BV1AbCdEf123", page: 2, shortUrl: null }
  );
  assert.deepEqual(
    extractBilibiliId("http://b23.tv/abc123XYZ?share_source=copy"),
    { bvid: null, page: 1, shortUrl: "https://b23.tv/abc123XYZ" }
  );
  assert.equal(extractBilibiliId("https://www.youtube.com/watch?v=dQw4w9WgXcQ"), null);
  assert.equal(extractBilibiliId("not-a-url"), null);
  assert.equal(extractBilibiliId(""), null);
});

// 3. isAllowedBilibiliAudioUrl (SSRF guards)
await test("isAllowedBilibiliAudioUrl allows only HTTPS Bilibili CDNs", () => {
  assert.equal(isAllowedBilibiliAudioUrl("https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/12/34.m4s"), true);
  assert.equal(isAllowedBilibiliAudioUrl("https://xy123x456.mcdn.bilivideo.cn/v1/resource/abc.m4s"), true);
  assert.equal(isAllowedBilibiliAudioUrl("https://cn-gd-cm-01.acgvideo.com/stream.m4s"), true);
  assert.equal(isAllowedBilibiliAudioUrl("https://i0.hdslb.com/bfs/archive/abc.jpg"), true);
  assert.equal(isAllowedBilibiliAudioUrl("https://api.biliapi.net/x/audio"), true);

  // Disallowed: non-HTTPS, credentials, private IPs, arbitrary domains
  assert.equal(isAllowedBilibiliAudioUrl("http://upos-sz-mirrorcos.bilivideo.com/a.m4s"), false);
  assert.equal(isAllowedBilibiliAudioUrl("https://user:pass@upos-sz-mirrorcos.bilivideo.com/a.m4s"), false);
  assert.equal(isAllowedBilibiliAudioUrl("https://evil.com/bilivideo.com/a.m4s"), false);
  assert.equal(isAllowedBilibiliAudioUrl("https://evil-bilivideo.com/a.m4s"), false);
  assert.equal(isAllowedBilibiliAudioUrl("https://127.0.0.1/a.m4s"), false);
  assert.equal(isAllowedBilibiliAudioUrl("https://169.254.169.254/latest/meta-data"), false);
  assert.equal(isAllowedBilibiliAudioUrl("https://localhost/a.m4s"), false);
  assert.equal(isAllowedBilibiliAudioUrl("https://10.0.0.1/a.m4s"), false);
  assert.equal(isAllowedBilibiliAudioUrl("not-a-url"), false);
});

// 4. isAllowedB23Url
await test("isAllowedB23Url validates HTTPS b23.tv short URLs strictly", () => {
  assert.equal(isAllowedB23Url("https://b23.tv/Abc123_-"), true);
  assert.equal(isAllowedB23Url("http://b23.tv/Abc123"), false);
  assert.equal(isAllowedB23Url("https://user:pass@b23.tv/Abc123"), false);
  assert.equal(isAllowedB23Url("https://b23.tv.evil.com/Abc123"), false);
  assert.equal(isAllowedB23Url("https://b23.tv/"), false);
  assert.equal(isAllowedB23Url("https://b23.tv/a/b"), false);
});

// 5. signWbiParams (pure-JS MD5 matches Node crypto MD5)
await test("signWbiParams produces standard WBI query with exact MD5 w_rid", () => {
  const imgKey = "7cd084941338484aae1ad9425b84077c";
  const subKey = "4932caff0ff746eab6f01bf08b70ac45";
  const WBI_TAB = [
    46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
    33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
    61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
    36, 20, 34, 44, 52,
  ];
  const mixin = WBI_TAB.map((i) => (imgKey + subKey)[i]).join("").slice(0, 32);
  const signed = signWbiParams(
    { bvid: "BV1xx411c7mD", cid: 12345, fnval: 16 },
    imgKey,
    subKey,
    1700000000
  );
  const expectedBase = "bvid=BV1xx411c7mD&cid=12345&fnval=16&wts=1700000000";
  const expectedRid = crypto.createHash("md5").update(expectedBase + mixin).digest("hex");
  assert.equal(signed, `${expectedBase}&w_rid=${expectedRid}`);
});

// 6. API handler validation guards
await test("handler rejects non-GET/HEAD with 405", async () => {
  const req = new Request("https://app.example/api/bilibili?action=info&bvid=BV1xx411c7mD", {
    method: "POST",
  });
  const res = await handler(req);
  assert.equal(res.status, 405);
});

await test("handler rejects cross-site Origin / Sec-Fetch-Site with 403", async () => {
  const req1 = new Request("https://app.example/api/bilibili?action=info&bvid=BV1xx411c7mD", {
    headers: { "sec-fetch-site": "cross-site" },
  });
  assert.equal((await handler(req1)).status, 403);

  const req2 = new Request("https://app.example/api/bilibili?action=info&bvid=BV1xx411c7mD", {
    headers: { origin: "https://evil.example", host: "app.example" },
  });
  assert.equal((await handler(req2)).status, 403);
});

await test("handler rejects invalid bvid and SSRF stream URLs with 400", async () => {
  const badBv = new Request("https://app.example/api/bilibili?action=info&bvid=invalid");
  assert.equal((await handler(badBv)).status, 400);

  const missingStream = new Request("https://app.example/api/bilibili?action=stream");
  assert.equal((await handler(missingStream)).status, 400);

  const ssrfStream = new Request(
    `https://app.example/api/bilibili?action=stream&url=${encodeURIComponent("https://169.254.169.254/latest/meta-data")}`
  );
  assert.equal((await handler(ssrfStream)).status, 400);

  const badShort = new Request(
    `https://app.example/api/bilibili?action=info&shortUrl=${encodeURIComponent("https://evil.example/abc")}`
  );
  assert.equal((await handler(badShort)).status, 400);
});

// 7. downloadBilibiliM4a guards (mocked fetch)
await test("downloadBilibiliM4a rejects HTML/JSON payloads and truncated Content-Length streams", async () => {
  const origFetch = globalThis.fetch;
  try {
    // 7a. Content-Type: text/html rejected
    globalThis.fetch = async () =>
      new Response("<html>error</html>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      });
    await assert.rejects(
      () => downloadBilibiliM4a({ audioUrl: "https://upos-sz-mirrorcos.bilivideo.com/a.m4s" }),
      /音声ではない/
    );

    // 7b. HTML disguised as audio/mp4 rejected by magic byte sniffing
    globalThis.fetch = async () =>
      new Response("<!DOCTYPE html><html>blocked</html>", {
        status: 200,
        headers: { "Content-Type": "audio/mp4" },
      });
    await assert.rejects(
      () => downloadBilibiliM4a({ audioUrl: "https://upos-sz-mirrorcos.bilivideo.com/a.m4s" }),
      /音声ではない/
    );

    // 7c. Truncated body rejected when Content-Length > received bytes
    const partialBytes = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]);
    globalThis.fetch = async () =>
      new Response(partialBytes, {
        status: 200,
        headers: { "Content-Type": "audio/mp4", "Content-Length": "1024" },
      });
    await assert.rejects(
      () => downloadBilibiliM4a({ audioUrl: "https://upos-sz-mirrorcos.bilivideo.com/a.m4s" }),
      /途中で切断/
    );

    // 7d. Valid M4A bytes succeed with audio/mp4 Blob type
    const validBytes = new Uint8Array([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
      0x4d, 0x34, 0x41, 0x20, 0x00, 0x00, 0x00, 0x00,
    ]);
    let progressHits = [];
    globalThis.fetch = async () =>
      new Response(validBytes, {
        status: 200,
        headers: { "Content-Type": "audio/mp4", "Content-Length": String(validBytes.length) },
      });
    const blob = await downloadBilibiliM4a(
      { audioUrl: "https://upos-sz-mirrorcos.bilivideo.com/a.m4s" },
      { onProgress: (pct) => progressHits.push(pct) }
    );
    assert.equal(blob.type, "audio/mp4");
    assert.equal(blob.size, validBytes.length);
    assert.equal(progressHits[progressHits.length - 1], 100);
  } finally {
    globalThis.fetch = origFetch;
  }
});

// 8. Share text with leading title (real-world Bilibili app copy format)
await test("extractBilibiliId and extractBilibiliShareTitle parse pasted share text with leading title", () => {
  const pasted =
    "【THE YELLOW MONKEY -- 1999.12.29 We Are Petticoat Laner de 公演「This Is For You」Liv-哔哩哔哩】 https://b23.tv/Nbo9uka";
  assert.deepEqual(extractBilibiliId(pasted), {
    bvid: null,
    page: 1,
    shortUrl: "https://b23.tv/Nbo9uka",
  });
  assert.equal(
    extractBilibiliShareTitle(pasted),
    "THE YELLOW MONKEY -- 1999.12.29 We Are Petticoat Laner de 公演「This Is For You」Liv"
  );

  const pastedBv = "【ライブ映像_哔哩哔哩_bilibili】 https://www.bilibili.com/video/BV1xx411c7mD?p=2";
  assert.deepEqual(extractBilibiliId(pastedBv), {
    bvid: "BV1xx411c7mD",
    page: 2,
    shortUrl: null,
  });
  assert.equal(extractBilibiliShareTitle(pastedBv), "ライブ映像");

  const pastedShortWithPage = "【分Pテスト-bilibili】 https://b23.tv/AbCd1234?p=3&share_source=copy";
  assert.deepEqual(extractBilibiliId(pastedShortWithPage), {
    bvid: null,
    page: 3,
    shortUrl: "https://b23.tv/AbCd1234",
  });
});

// 9. Balanced JSON extraction from HTML scripts
await test("extractJsonObjectAfter safely parses nested JSON with braces and escaped quotes", () => {
  const html =
    '<script>window.__INITIAL_STATE__={"videoData":{"bvid":"BV1xx411c7mD","title":"Test } \\"Quote\\""}};(function(){})();</script>';
  const parsed = extractJsonObjectAfter(html, "window.__INITIAL_STATE__=");
  assert.deepEqual(parsed, {
    videoData: { bvid: "BV1xx411c7mD", title: 'Test } "Quote"' },
  });
  assert.equal(extractJsonObjectAfter(html, "window.__MISSING__="), null);
});

// 10. HTTP 412 fallback: visitor cookie + HTML __INITIAL_STATE__ / __playinfo__
await test("handler resolves b23.tv and falls back to HTML state when view API returns HTTP 412", async () => {
  const origFetch = globalThis.fetch;
  _resetBiliVisitorCookieCache();
  const seenCookies = [];
  try {
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      const ck = opts?.headers?.Cookie || "";
      if (ck) seenCookies.push(ck);

      if (u.includes("/x/frontend/finger/spi")) {
        return new Response(
          JSON.stringify({ code: 0, data: { b_3: "test-buvid3", b_4: "test-buvid4" } }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (u === "https://b23.tv/Nbo9uka") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://www.bilibili.com/video/BV1xx411c7mD/?p=1" },
        });
      }
      if (u.includes("/x/web-interface/view") || u.includes("/x/web-interface/wbi/view") || u.includes("/x/web-interface/nav")) {
        return new Response("Precondition Failed", { status: 412 });
      }
      if (u.startsWith("https://www.bilibili.com/video/BV1xx411c7mD/")) {
        const state = {
          videoData: {
            bvid: "BV1xx411c7mD",
            cid: 999,
            title: "This Is For You",
            pic: "https://i0.hdslb.com/bfs/archive/cover.jpg",
            owner: { name: "Uploader" },
            duration: 240,
            pages: [{ page: 1, cid: 999, part: "Live", duration: 240 }],
          },
        };
        const playinfo = {
          data: {
            dash: {
              audio: [
                {
                  bandwidth: 192000,
                  codecs: "mp4a.40.2",
                  baseUrl: "https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/12/34.m4s",
                },
              ],
            },
          },
        };
        const html = `<script>window.__INITIAL_STATE__=${JSON.stringify(state)};</script><script>window.__playinfo__=${JSON.stringify(playinfo)};</script>`;
        return new Response(html, { status: 200, headers: { "Content-Type": "text/html" } });
      }
      throw new Error(`Unexpected fetch URL: ${u}`);
    };

    const req = new Request(
      `https://app.example/api/bilibili?action=info&shortUrl=${encodeURIComponent("https://b23.tv/Nbo9uka")}`
    );
    const res = await handler(req);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.bvid, "BV1xx411c7mD");
    assert.equal(data.title, "This Is For You");
    assert.equal(data.audioUrl, "https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/12/34.m4s");
    assert.equal(data.mimeType, "audio/mp4");
    assert.ok(seenCookies.some((c) => c.includes("buvid3=test-buvid3") && c.includes("buvid4=test-buvid4")));
  } finally {
    globalThis.fetch = origFetch;
    _resetBiliVisitorCookieCache();
  }
});

console.log(`ALL ${passed}/${passed} Bilibili tests PASSED!`);
