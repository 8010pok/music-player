/**
 * MusicBrainz & iTunes 音楽メタデータ・高画質アートワーク検索サービス
 *
 * - 曲名・アーティスト名・アルバム名からメタデータ（タイトル、アーティスト、アルバム、年、ジャンル、トラック番号、ディスク番号、アートワーク、トラックリスト）を高精度で検索・取得
 * - iTunes Search API (CORS対応、高速、高解像度アートワーク、日本ストア＋USストア併用)
 * - MusicBrainz API + Cover Art Archive (front画像有無検証済み)
 * - NFKC / かな / 記号正規化・ノイズ（オルゴール/カラオケ/トリビュート等）減点による高精度スコアリング
 */

const NOISE_CATEGORIES = [
  [/オルゴール/i, /おるごーる/i, /music\s*box/i, /\borgel\b/i],
  [/カラオケ/i, /からおけ/i, /\bkaraoke\b/i, /vocal\s*off/i, /off\s*vocal/i],
  [/トリビュート/i, /とりびゅーと/i, /\btribute\b/i],
  [/ピアノ\s*(?:カバー|カヴァー|アレンジ|コレクション|バージョン)/i, /piano\s*(?:cover|tribute|lullaby|version)/i],
  [/lullaby\s*(?:version|rendition|cover)/i, /子守唄/i],
  [/\b8[\s-]?bit\b/i, /\bchiptune\b/i],
  [/\bringtone\b/i, /着メロ/i],
  [/made\s+famous\s+by/i, /originally\s+performed\s+by/i, /in\s+the\s+style\s+of/i],
  [/\(cover\)/i, /\[cover\]/i, /カバー\s*コレクション/i, /instrumental\s*cover/i],
];

const EDITION_NOISE_RE = /\s*(?:[\(\[（【](?:disc\s*\d+|cd\s*\d+|disk\s*\d+|deluxe(?:\s+edition)?|remaster(?:ed)?(?:\s*\d{4})?|bonus\s+track(?:\s+edition)?|special\s+edition|expanded\s+edition|limited\s+edition|通常盤|初回(?:限定)?盤[A-Z0-9]?|完全生産限定盤|official\s+(?:music\s+)?video|official\s+audio|mv|pv|lyric\s+video|full(?:\s+ver\.?)?|高音質|歌詞(?:付き?)?|hd|hq)[\)\]）】]|\b(?:feat\.?|ft\.?)\s+[^(\[【]+)$/gi;

/**
 * 比較用の高精度テキスト正規化
 * - NFKC正規化（全角英数・記号を半角化）
 * - カタカナ→ひらがな統一
 * - アポストロフィ・クォート統一
 * - 前後空白・連続空白整理
 * @param {string} str
 * @returns {string}
 */
export function normalizeForMatch(str) {
  if (!str) return "";
  let s = String(str);
  try {
    s = s.normalize("NFKC");
  } catch {}
  s = s
    .toLowerCase()
    .replace(/[\u2018\u2019\u02BC\uFF07\u2032`]/g, "'")
    .replace(/[\u201C\u201D\uFF02]/g, '"')
    .replace(/[‐‑‒–—―ー−]/g, "-")
    .replace(/[\u30a1-\u30f6]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0x60))
    .replace(/\s+/g, " ")
    .trim();
  return s;
}

/**
 * 記号・空白を除去した厳密比較用キー（"B'z" vs "Bz", "Mr.Children" vs "Mr Children" 等の吸収）
 * @param {string} str
 * @returns {string}
 */
function compactNorm(str) {
  return normalizeForMatch(str).replace(/[\s\-_.'",:;!?/\\()\[\]{}「」『』【】（）・&＆+＋~〜]/g, "");
}

/**
 * エディション表記・Disc表記・MV表記などのノイズを除去したクリーン版文字列を返す
 * @param {string} str
 * @returns {string}
 */
export function stripEditionNoise(str) {
  if (!str) return "";
  let s = String(str);
  // 繰り返し末尾のエディション表記を剥ぐ
  for (let i = 0; i < 3; i++) {
    const next = s.replace(EDITION_NOISE_RE, "").trim();
    if (next === s) break;
    s = next;
  }
  return s
    .replace(/\s*[-–—]\s*(?:disc|cd|disk)\s*\d+\s*$/i, "")
    .replace(/\s+(?:disc|cd|disk)\s*\d+\s*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * 検索キーワードのノイズ除去（拡張子、(Google Drive)、トラック番号プレフィクス等を除去）
 * @param {string} str
 * @returns {string}
 */
export function cleanQuery(str) {
  if (!str) return "";
  return String(str)
    .replace(/\.(mp3|flac|m4a|aac|ogg|opus|wav|webm|wma|alac)$/i, "")
    .replace(/\(Google Drive\)/gi, "")
    .replace(/Google Drive/gi, "")
    .replace(/\(不明アーティスト\)/gi, "")
    .replace(/不明な(?:アーティスト|アルバム)/gi, "")
    .replace(/\[.*?\]|\(.*?\)/g, (m) => (m.length > 20 ? "" : m))
    .replace(/^[0-9]+[\s.\-_]+/, "")
    .trim();
}

/**
 * 検索キーワードからトークン（単語配列）を抽出
 * 数字や記号のみの単語（トラック番号等のノイズ）を除去し、検索ヒット率を向上
 * @param {string} str
 * @returns {Array<string>}
 */
export function extractSearchTokens(str) {
  if (!str) return [];
  let s = cleanQuery(str);
  try {
    s = s.normalize("NFKC");
  } catch {}
  return s
    .toLowerCase()
    .split(/[\s　/／・]+/)
    .map((t) => t.replace(/^[0-9]+[\s.\-_]+/, "").replace(/^[\s.\-_()\[\]{}「」『』【】]+|[\s.\-_()\[\]{}「」『』【】]+$/g, ""))
    .filter((t) => t.length > 0 && !/^[\d.\-_]+$/.test(t));
}

/**
 * カラオケ・オルゴール・トリビュート等のカバーノイズ候補かどうか判定
 * ただしユーザー自身が同カテゴリの語をクエリに含めている場合は除外しない
 * @param {object} item
 * @param {string} queryNorm
 * @returns {boolean}
 */
export function isNoiseCandidate(item, queryNorm = "") {
  if (!item) return false;
  const text = `${item.title || ""} ${item.artist || ""} ${item.album || ""} ${item.albumArtist || ""}`;
  const qCheck = `${queryNorm || ""} ${normalizeForMatch(queryNorm || "")}`;
  for (const patterns of NOISE_CATEGORIES) {
    const matchedItem = patterns.some((re) => re.test(text));
    if (matchedItem) {
      const matchedQuery = patterns.some((re) => re.test(qCheck));
      if (!matchedQuery) return true;
    }
  }
  return false;
}

/**
 * 検索結果をクエリトークン＋フィールド文脈との合致度で高精度スコアリングソート
 * @param {Array<object>} items
 * @param {Array<string>} tokens
 * @param {{ artist?: string, album?: string, title?: string, rawQuery?: string, preferAlbum?: boolean }} [context]
 * @returns {Array<object>}
 */
export function scoreAndSortResults(items, tokens, context = {}) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const normTokens = (tokens || []).map((t) => normalizeForMatch(t)).filter(Boolean);
  const ctxArtist = normalizeForMatch(stripEditionNoise(cleanQuery(context.artist || "")));
  const ctxAlbum = normalizeForMatch(stripEditionNoise(cleanQuery(context.album || "")));
  const ctxTitle = normalizeForMatch(stripEditionNoise(cleanQuery(context.title || "")));
  const ctxArtistCompact = compactNorm(ctxArtist);
  const ctxAlbumCompact = compactNorm(ctxAlbum);
  const ctxTitleCompact = compactNorm(ctxTitle);
  const rawQueryNorm = normalizeForMatch(context.rawQuery || normTokens.join(" "));

  if (normTokens.length === 0 && !ctxArtist && !ctxAlbum && !ctxTitle) return items;

  return items
    .map((item) => {
      let score = 0;
      const titleNorm = normalizeForMatch(item.title || "");
      const titleClean = normalizeForMatch(stripEditionNoise(item.title || ""));
      const artistNorm = normalizeForMatch(item.artist || item.albumArtist || "");
      const albumNorm = normalizeForMatch(item.album || item.title || "");
      const albumClean = normalizeForMatch(stripEditionNoise(item.album || item.title || ""));

      const titleCompact = compactNorm(titleClean);
      const artistCompact = compactNorm(artistNorm);
      const albumCompact = compactNorm(albumClean);
      const combined = `${titleNorm} ${artistNorm} ${albumNorm}`;
      const combinedCompact = `${titleCompact}${artistCompact}${albumCompact}`;

      // 1. トークン一致スコア
      let matchedTokens = 0;
      for (const tok of normTokens) {
        const tokCompact = compactNorm(tok);
        if (titleNorm.includes(tok) || (tokCompact && titleCompact.includes(tokCompact))) {
          score += 22;
          if (titleNorm === tok || titleClean === tok) score += 32;
          matchedTokens++;
        } else if (artistNorm.includes(tok) || (tokCompact && artistCompact.includes(tokCompact))) {
          score += 18;
          if (artistNorm === tok || (tokCompact && artistCompact === tokCompact)) score += 28;
          matchedTokens++;
        } else if (albumNorm.includes(tok) || (tokCompact && albumCompact.includes(tokCompact))) {
          score += 14;
          if (albumNorm === tok || albumClean === tok) score += 22;
          matchedTokens++;
        } else if (combined.includes(tok) || (tokCompact && combinedCompact.includes(tokCompact))) {
          score += 6;
          matchedTokens++;
        }
      }

      if (normTokens.length > 0) {
        if (matchedTokens === normTokens.length) {
          score += 100;
        } else {
          // 部分一致率による加点
          score += Math.round((matchedTokens / normTokens.length) * 40);
        }
      }

      // 2. フィールド文脈一致スコア（アーティスト・アルバム・曲名が明確な場合）
      let artistMatched = false;
      if (ctxArtist) {
        if (artistNorm === ctxArtist || (ctxArtistCompact && artistCompact === ctxArtistCompact)) {
          score += 90;
          artistMatched = true;
        } else if (artistNorm.includes(ctxArtist) || ctxArtist.includes(artistNorm) || (ctxArtistCompact && artistCompact && (artistCompact.includes(ctxArtistCompact) || ctxArtistCompact.includes(artistCompact)))) {
          score += 48;
          artistMatched = true;
        } else if (!/various\s+artists|オムニバス|ヴァリアス/i.test(artistNorm)) {
          // アーティスト指定があるのに全く別アーティストなら大幅減点
          score -= 45;
        }
      }

      let targetMatched = false;
      if (ctxAlbum) {
        if (albumClean === ctxAlbum || albumNorm === ctxAlbum || (ctxAlbumCompact && albumCompact === ctxAlbumCompact)) {
          score += 95;
          targetMatched = true;
        } else if (albumClean.includes(ctxAlbum) || ctxAlbum.includes(albumClean) || (ctxAlbumCompact && albumCompact && (albumCompact.includes(ctxAlbumCompact) || ctxAlbumCompact.includes(albumCompact)))) {
          score += 45;
          targetMatched = true;
        }
      }

      if (ctxTitle) {
        if (titleClean === ctxTitle || titleNorm === ctxTitle || (ctxTitleCompact && titleCompact === ctxTitleCompact)) {
          score += 80;
          targetMatched = true;
        } else if (titleClean.includes(ctxTitle) || ctxTitle.includes(titleClean)) {
          score += 35;
          targetMatched = true;
        }
      }

      // アーティスト＋アルバム/曲の両方が一致すれば最有力ブースト
      if (artistMatched && targetMatched) {
        score += 60;
      }

      // 3. アルバム優先指定（ジャケット検索ではコンピ/シングルよりアルバムジャケットをわずかに優先）
      if (context.preferAlbum && item.kind === "album") {
        score += 12;
      }

      // 4. カラオケ・オルゴール・カバー・トリビュート等のノイズを強く減点
      if (isNoiseCandidate(item, rawQueryNorm)) {
        score -= 110;
      }

      // 5. アートワーク信頼性・高画質スコア
      if (item.source === "iTunes") {
        score += 10;
        if (item.region === "JP") score += 4;
      } else if (item.source === "MusicBrainz") {
        if (item.hasVerifiedCover === true) {
          score += 8;
        } else if (item.hasVerifiedCover === false) {
          score -= 60;
        }
      }

      // 6. コンピレーション / ベスト盤の微小調整（オリジナルアルバムを優先しやすくする）
      if (ctxAlbum && !/best|greatest|hits|collection|complete|ベスト/i.test(ctxAlbum)) {
        if (/greatest\s+hits|best\s+of|スーパーベスト|ゴールデン☆ベスト/i.test(albumNorm)) {
          score -= 10;
        }
      }

      const matchQuality =
        score >= 220 ? "exact" :
        score >= 130 ? "high" :
        score >= 60 ? "medium" : "low";

      return { item: { ...item, matchScore: score, matchQuality }, score };
    })
    .sort((a, b) => b.score - a.score)
    .map((x) => x.item);
}

/**
 * iTunes Search API 呼び出しヘルパー
 * @param {string} term
 * @param {"song"|"album"} entity
 * @param {"jp"|"us"} country
 * @param {number} [limit=25]
 * @param {string} [attribute=""]
 */
async function queryItunes(term, entity, country = "jp", limit = 25, attribute = "") {
  if (!term) return [];
  const params = new URLSearchParams({
    term,
    entity,
    limit: String(limit),
  });
  if (country === "jp") {
    params.set("country", "jp");
    params.set("lang", "ja_jp");
  } else if (country === "us") {
    params.set("country", "us");
  }
  if (attribute) {
    params.set("attribute", attribute);
  }
  try {
    const res = await fetch(`https://itunes.apple.com/search?${params.toString()}`);
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data?.results) ? data.results : [];
  } catch {
    return [];
  }
}

/**
 * iTunes アートワーク URL を高解像度URL・サムネイルURLに変換
 * @param {string|null} url100
 * @param {number} [size=600]
 */
function upgradeItunesArtUrl(url100, size = 600) {
  if (!url100 || typeof url100 !== "string") return null;
  return url100.replace(/\/\d+x\d+bb\./i, `/${size}x${size}bb.`).replace("100x100bb", `${size}x${size}bb`);
}

function hasLatinChars(str) {
  return /[a-zA-Z]{2,}/.test(str || "");
}

function hasJapaneseChars(str) {
  return /[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FAF]/.test(str || "");
}

/**
 * MusicBrainz 検索ヘルパー（複数クエリ候補を順次フォールバック）
 */
async function queryMusicBrainz(endpoint, queryCandidates, limit = 15) {
  for (const qStr of queryCandidates) {
    if (!qStr) continue;
    try {
      const mbUrl = `https://musicbrainz.org/ws/2/${endpoint}/?query=${encodeURIComponent(qStr)}&fmt=json&limit=${limit}`;
      const res = await fetch(mbUrl, {
        headers: { "User-Agent": "MUSIC-PLAYER/1.17 (https://music-player.app)" },
      });
      if (res.ok) {
        const data = await res.json();
        const list = endpoint === "recording" ? data.recordings : data.releases;
        if (Array.isArray(list) && list.length > 0) {
          return list;
        }
      }
    } catch {
      // 次のクエリ候補へ
    }
  }
  return [];
}

/**
 * 曲のメタデータを検索（iTunes JP/US + MusicBrainz 並行検索）
 * @param {string} query
 * @param {{ artist?: string }} [opts]
 * @returns {Promise<Array<{ id?: string|number, title: string, artist: string, album: string, albumArtist: string, trackNo: string, discNo: string, year: string, genre: string, artworkUrl: string|null, thumbUrl?: string|null, source: string }>>}
 */
export async function searchTrackMetadata(query, { artist = "" } = {}) {
  const cleanQ = cleanQuery(query);
  const cleanA = cleanQuery(artist);
  const rawTerm = `${cleanA ? cleanA + " " : ""}${cleanQ}`.trim();
  if (!rawTerm) return [];

  const tokens = extractSearchTokens(rawTerm);
  const results = [];
  const seenIds = new Set();

  // iTunes (JP + 必要に応じ US) と MusicBrainz を並行実行して高速化
  const itunesTask = (async () => {
    let items = await queryItunes(rawTerm, "song", "jp", 25);
    const tagged = items.map((x) => ({ ...x, _region: "JP" }));
    if (tagged.length < 5 || (hasLatinChars(rawTerm) && !hasJapaneseChars(rawTerm))) {
      const usItems = await queryItunes(rawTerm, "song", "us", 15);
      tagged.push(...usItems.map((x) => ({ ...x, _region: "US" })));
    }
    return tagged;
  })();

  const mbTask = (async () => {
    const queryCandidates = [];
    const safeQ = stripEditionNoise(cleanQ).replace(/["\\]/g, "");
    const safeA = cleanA.replace(/["\\]/g, "");
    if (safeA && safeQ) {
      queryCandidates.push(`recording:"${safeQ}" AND artist:"${safeA}"`);
    }
    if (tokens.length > 1) {
      const andQuery = tokens.map((t) => `(${t.replace(/["\\]/g, "")})`).join(" AND ");
      queryCandidates.push(andQuery);
    }
    queryCandidates.push(rawTerm);
    return queryMusicBrainz("recording", queryCandidates, 15);
  })();

  const [itunesRaw, mbRecordings] = await Promise.all([
    itunesTask.catch(() => []),
    mbTask.catch(() => []),
  ]);

  for (const item of itunesRaw) {
    const id = `itunes-${item.trackId}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);

    const year = item.releaseDate ? item.releaseDate.substring(0, 4) : "";
    const artUrl = upgradeItunesArtUrl(item.artworkUrl100, 600);
    const hiResUrl = upgradeItunesArtUrl(item.artworkUrl100, 1000);
    const thumbUrl = upgradeItunesArtUrl(item.artworkUrl100, 400);
    results.push({
      id: item.trackId,
      title: item.trackName || "",
      artist: item.artistName || "",
      album: item.collectionName || "",
      albumArtist: item.artistName || "",
      trackNo: item.trackNumber ? String(item.trackNumber) : "",
      discNo: item.discNumber ? String(item.discNumber) : "1",
      year,
      genre: item.primaryGenreName || "",
      artworkUrl: artUrl,
      hiResArtworkUrl: hiResUrl,
      thumbUrl,
      kind: "track",
      region: item._region || "JP",
      source: "iTunes",
    });
  }

  for (const rec of mbRecordings) {
    const id = `mb-${rec.id}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);

    const artistName = rec["artist-credit"]?.[0]?.name || rec["artist-credit"]?.[0]?.artist?.name || "";
    const release = rec.releases?.find((r) => r?.["cover-art-archive"]?.front) || rec.releases?.[0];
    const albumName = release?.title || "";
    const year = release?.date ? release.date.substring(0, 4) : "";
    const trackNo = release?.media?.[0]?.tracks?.[0]?.number || "";
    const discNo = release?.media?.[0]?.position ? String(release.media[0].position) : "1";
    const genre = rec.tags?.[0]?.name || "";
    const releaseId = release?.id;
    const rgId = release?.["release-group"]?.id;
    const hasVerifiedCover = release?.["cover-art-archive"]?.front === true
      ? true
      : release?.["cover-art-archive"]?.front === false
        ? false
        : undefined;
    const artworkUrl = releaseId && hasVerifiedCover !== false
      ? `https://coverartarchive.org/release/${releaseId}/front-500`
      : (rgId ? `https://coverartarchive.org/release-group/${rgId}/front-500` : null);

    results.push({
      id: rec.id,
      title: rec.title || "",
      artist: artistName,
      album: albumName,
      albumArtist: artistName,
      trackNo,
      discNo,
      year,
      genre,
      artworkUrl,
      thumbUrl: artworkUrl,
      hasVerifiedCover,
      kind: "track",
      source: "MusicBrainz",
    });
  }

  return scoreAndSortResults(results, tokens, {
    artist: cleanA,
    title: cleanQ,
    rawQuery: rawTerm,
  });
}

/**
 * アルバムのメタデータを検索（iTunes JP/US + MusicBrainz 並行検索）
 * @param {string} query
 * @param {{ artist?: string }} [opts]
 * @returns {Promise<Array<{ id: string|number, title: string, artist: string, albumArtist: string, year: string, genre: string, trackCount: number, artworkUrl: string|null, thumbUrl?: string|null, source: string }>>}
 */
export async function searchAlbumMetadata(query, { artist = "" } = {}) {
  const cleanQ = cleanQuery(query);
  const cleanA = cleanQuery(artist);
  const rawTerm = `${cleanA ? cleanA + " " : ""}${cleanQ}`.trim();
  if (!rawTerm) return [];

  const tokens = extractSearchTokens(rawTerm);
  const results = [];
  const seenIds = new Set();

  const itunesTask = (async () => {
    const strippedTerm = stripEditionNoise(rawTerm);
    const promises = [queryItunes(rawTerm, "album", "jp", 25).then((arr) => arr.map((x) => ({ ...x, _region: "JP" })))];
    if (strippedTerm && strippedTerm !== rawTerm) {
      promises.push(queryItunes(strippedTerm, "album", "jp", 15).then((arr) => arr.map((x) => ({ ...x, _region: "JP" }))));
    }
    const jpLists = await Promise.all(promises);
    const merged = jpLists.flat();
    if (merged.length < 5 || (hasLatinChars(rawTerm) && !hasJapaneseChars(rawTerm))) {
      const usItems = await queryItunes(strippedTerm || rawTerm, "album", "us", 15);
      merged.push(...usItems.map((x) => ({ ...x, _region: "US" })));
    }
    return merged;
  })();

  const mbTask = (async () => {
    const queryCandidates = [];
    const safeQ = stripEditionNoise(cleanQ).replace(/["\\]/g, "");
    const safeA = cleanA.replace(/["\\]/g, "");
    if (safeA && safeQ) {
      queryCandidates.push(`release:"${safeQ}" AND artist:"${safeA}"`);
    }
    if (tokens.length > 1) {
      const andQuery = tokens.map((t) => `(${t.replace(/["\\]/g, "")})`).join(" AND ");
      queryCandidates.push(andQuery);
    }
    queryCandidates.push(rawTerm);
    return queryMusicBrainz("release", queryCandidates, 15);
  })();

  const [itunesRaw, mbReleases] = await Promise.all([
    itunesTask.catch(() => []),
    mbTask.catch(() => []),
  ]);

  for (const item of itunesRaw) {
    const id = `itunes-${item.collectionId}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);

    const year = item.releaseDate ? item.releaseDate.substring(0, 4) : "";
    const artUrl = upgradeItunesArtUrl(item.artworkUrl100, 600);
    const hiResUrl = upgradeItunesArtUrl(item.artworkUrl100, 1000);
    const thumbUrl = upgradeItunesArtUrl(item.artworkUrl100, 400);
    results.push({
      id: item.collectionId,
      title: item.collectionName || "",
      album: item.collectionName || "",
      artist: item.artistName || "",
      albumArtist: item.artistName || "",
      year,
      genre: item.primaryGenreName || "",
      trackCount: item.trackCount || 0,
      artworkUrl: artUrl,
      hiResArtworkUrl: hiResUrl,
      thumbUrl,
      kind: "album",
      region: item._region || "JP",
      source: "iTunes",
    });
  }

  for (const rel of mbReleases) {
    const id = `mb-${rel.id}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);

    const artistName = rel["artist-credit"]?.[0]?.name || rel["artist-credit"]?.[0]?.artist?.name || "";
    const year = rel.date ? rel.date.substring(0, 4) : "";
    const trackCount = rel["track-count"] || 0;
    const caa = rel["cover-art-archive"];
    const hasVerifiedCover = caa?.front === true ? true : (caa?.front === false ? false : undefined);
    const rgId = rel["release-group"]?.id;
    const artworkUrl = rel.id && hasVerifiedCover !== false
      ? `https://coverartarchive.org/release/${rel.id}/front-500`
      : (rgId ? `https://coverartarchive.org/release-group/${rgId}/front-500` : null);

    results.push({
      id: rel.id,
      title: rel.title || "",
      album: rel.title || "",
      artist: artistName,
      albumArtist: artistName,
      year,
      genre: "",
      trackCount,
      artworkUrl,
      thumbUrl: artworkUrl,
      hasVerifiedCover,
      kind: "album",
      source: "MusicBrainz",
    });
  }

  return scoreAndSortResults(results, tokens, {
    artist: cleanA,
    album: cleanQ,
    rawQuery: rawTerm,
    preferAlbum: true,
  });
}

/**
 * ジャケット写真（アートワーク）専用の高精度統合検索
 *
 * - アーティスト / アルバム / 曲名の文脈を活かして iTunes JP・iTunes US・MusicBrainz(Cover Art Archive) を並行検索
 * - カバー画像が存在しない MusicBrainz リリースや、オルゴール/カラオケ/トリビュート等のノイズを排除・減点
 * - 同一ジャケットの重複を整理し、高解像度 (1000x1000 / 600x600) かつ合致度の高い順に返す
 *
 * @param {string} query
 * @param {{ artist?: string, album?: string, title?: string, mode?: "all"|"album"|"track" }} [opts]
 * @returns {Promise<Array<object>>}
 */
export async function searchArtworkCandidates(query, { artist = "", album = "", title = "", mode = "all" } = {}) {
  const cleanQ = stripEditionNoise(cleanQuery(query));
  const cleanA = cleanQuery(artist);
  const cleanAlb = stripEditionNoise(cleanQuery(album));
  const cleanT = stripEditionNoise(cleanQuery(title));

  const effectiveQuery = cleanQ || `${cleanA ? cleanA + " " : ""}${cleanAlb || cleanT}`.trim();
  if (!effectiveQuery) return [];

  // クエリ自体が手動編集されていたら、コンテキストの artist/album/title がクエリに含まれているときのみ強く参照する
  const qNorm = normalizeForMatch(effectiveQuery);
  const useCtxArtist = cleanA && (qNorm.includes(normalizeForMatch(cleanA)) || !cleanQ);
  const useCtxAlbum = cleanAlb && (qNorm.includes(normalizeForMatch(cleanAlb)) || !cleanQ);
  const useCtxTitle = cleanT && (qNorm.includes(normalizeForMatch(cleanT)) || !cleanQ);

  const tasks = [];
  if (mode !== "track") {
    tasks.push(searchAlbumMetadata(effectiveQuery, { artist: useCtxArtist ? cleanA : "" }).catch(() => []));
    // アルバム名単体での属性指定検索（アーティスト名との結合で漏れるケースを補完）
    if (useCtxAlbum && cleanAlb !== effectiveQuery) {
      tasks.push(
        queryItunes(cleanAlb, "album", "jp", 15, "albumTerm")
          .then((arr) => arr.map((item) => ({
            id: item.collectionId,
            title: item.collectionName || "",
            album: item.collectionName || "",
            artist: item.artistName || "",
            albumArtist: item.artistName || "",
            year: item.releaseDate ? item.releaseDate.substring(0, 4) : "",
            genre: item.primaryGenreName || "",
            trackCount: item.trackCount || 0,
            artworkUrl: upgradeItunesArtUrl(item.artworkUrl100, 600),
            hiResArtworkUrl: upgradeItunesArtUrl(item.artworkUrl100, 1000),
            thumbUrl: upgradeItunesArtUrl(item.artworkUrl100, 400),
            kind: "album",
            region: "JP",
            source: "iTunes",
          })))
          .catch(() => [])
      );
    }
  }
  if (mode !== "album") {
    tasks.push(searchTrackMetadata(effectiveQuery, { artist: useCtxArtist ? cleanA : "" }).catch(() => []));
  }

  const allBatches = await Promise.all(tasks);
  const rawCombined = allBatches.flat().filter((item) => {
    if (!item || !item.artworkUrl) return false;
    // Cover Art Archive にフロント画像が無いと明示されている MusicBrainz リリースは除外
    if (item.source === "MusicBrainz" && item.hasVerifiedCover === false) return false;
    return true;
  });

  const tokens = extractSearchTokens(effectiveQuery);
  const scored = scoreAndSortResults(rawCombined, tokens, {
    artist: useCtxArtist ? cleanA : "",
    album: useCtxAlbum ? cleanAlb : "",
    title: useCtxTitle ? cleanT : "",
    rawQuery: effectiveQuery,
    preferAlbum: mode !== "track",
  });

  // 高スコア優先で URL & (アーティスト, アルバム) 重複除去
  const seenUrls = new Set();
  const seenAlbumArtKeys = new Set();
  const deduped = [];

  for (const item of scored) {
    const urlKey = String(item.artworkUrl).replace(/\/\d+x\d+bb\./i, "/ART.");
    if (seenUrls.has(urlKey)) continue;

    // 同一ソースで同じ (artist, album) の曲結果が大量に並ぶのを抑止（同じジャケットが10枚並ぶのを防止）
    const artKey = `${item.source}:${compactNorm(item.artist || item.albumArtist)}:${compactNorm(item.album || item.title)}`;
    if (artKey.length > 10 && seenAlbumArtKeys.has(artKey)) continue;

    seenUrls.add(urlKey);
    if (artKey.length > 10) seenAlbumArtKeys.add(artKey);
    deduped.push(item);
  }

  return deduped;
}

/**
 * アルバム検索結果から収録曲一覧（トラックリスト）を取得
 * @param {object} albumResult  searchAlbumMetadata の戻り値オブジェクト
 * @returns {Promise<Array<{ trackNo: string, discNo: string, title: string, artist: string, duration: number }>>}
 */
export async function fetchAlbumTracklist(albumResult) {
  if (!albumResult || !albumResult.id) return [];

  if (albumResult.source === "iTunes") {
    try {
      const country = albumResult.region === "US" ? "us" : "jp";
      let url = country === "jp"
        ? `https://itunes.apple.com/lookup?id=${albumResult.id}&entity=song&country=jp&lang=ja_jp`
        : `https://itunes.apple.com/lookup?id=${albumResult.id}&entity=song&country=us`;
      let res = await fetch(url);
      let data = res.ok ? await res.json() : null;

      if (!data || !Array.isArray(data.results) || data.results.length <= 1) {
        url = `https://itunes.apple.com/lookup?id=${albumResult.id}&entity=song`;
        res = await fetch(url);
        if (res.ok) data = await res.json();
      }

      if (data && Array.isArray(data.results)) {
        // 先頭要素 (collection) を除き、曲 (wrapperType === "track" または kind === "song") を抽出
        const songs = data.results.filter((x) => x.wrapperType === "track" || x.kind === "song");
        return songs.map((s) => ({
          trackNo: s.trackNumber ? String(s.trackNumber) : "",
          discNo: s.discNumber ? String(s.discNumber) : "1",
          title: s.trackName || "",
          artist: s.artistName || albumResult.artist || "",
          duration: s.trackTimeMillis ? Math.round(s.trackTimeMillis / 1000) : 0,
        }));
      }
    } catch (e) {
      console.warn("[musicbrainz] iTunes トラックリスト取得失敗:", e);
    }
  } else if (albumResult.source === "MusicBrainz") {
    try {
      const url = `https://musicbrainz.org/ws/2/release/${albumResult.id}?inc=recordings+artist-credits&fmt=json`;
      const res = await fetch(url, { headers: { "User-Agent": "MUSIC-PLAYER/1.17 (https://music-player.app)" } });
      if (res.ok) {
        const data = await res.json();
        const tracks = [];
        for (const medium of data.media || []) {
          const discNo = String(medium.position || "1");
          for (const t of medium.tracks || []) {
            tracks.push({
              trackNo: String(t.position || t.number || ""),
              discNo,
              title: t.title || t.recording?.title || "",
              artist: t["artist-credit"]?.[0]?.name || albumResult.artist || "",
              duration: t.length ? Math.round(t.length / 1000) : 0,
            });
          }
        }
        return tracks;
      }
    } catch (e) {
      console.warn("[musicbrainz] MusicBrainz トラックリスト取得失敗:", e);
    }
  }

  return [];
}

/**
 * 画像 URL から Blob をダウンロード（アートワーク適用用・iTunes高解像度フォールバック付き）
 * @param {string} url
 * @returns {Promise<Blob|null>}
 */
export async function fetchArtworkBlob(url) {
  if (!url) return null;
  const tryFetch = async (targetUrl) => {
    try {
      const res = await fetch(targetUrl);
      if (!res.ok) return null;
      const blob = await res.blob();
      if (!blob || blob.size < 64) return null;
      return blob;
    } catch {
      return null;
    }
  };

  const primary = await tryFetch(url);
  if (primary) return primary;

  // 1000x1000bb 等で失敗した場合は 600x600bb に自動フォールバック
  if (/\/\d+x\d+bb\./i.test(url) && !url.includes("600x600bb")) {
    const fallbackUrl = url.replace(/\/\d+x\d+bb\./i, "/600x600bb.");
    return tryFetch(fallbackUrl);
  }
  return null;
}
