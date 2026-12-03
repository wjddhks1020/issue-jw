// 이슈레이더 뉴스 API → 주소: /api/news
// /api/news?mode=search&q=키워드1|키워드2  → 키워드별 최신 뉴스
// /api/news?mode=trends                   → 급상승 검색어 + 관련 기사 (막히면 주요 헤드라인으로 대체)
//
// 출처 순서: 네이버(키 있을 때) → 구글 뉴스 → 빙(Bing) 뉴스
// 한 곳이 막혀도(429 등) 다음 출처로 자동으로 넘어가요.
// 같은 요청은 10분 동안 서버가 기억해서, 구글에 너무 자주 묻지 않게 했어요.

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const HEADERS = { "User-Agent": UA, "Accept-Language": "ko-KR,ko;q=0.9", Accept: "application/rss+xml,application/xml,text/xml,*/*" };
const MAX_KEYWORDS = 8;
const FRESH_MS = 10 * 60 * 1000;   // 10분 안의 결과는 그대로 재사용
const STALE_MS = 6 * 3600 * 1000;  // 모든 출처가 막히면 6시간 안의 예전 결과라도 보여주기
const memo = new Map();            // 서버 메모리 캐시 (키워드별)
const blockedUntil = {};           // 429로 막힌 출처는 잠시 쉬게 하기

export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  const mode = url.searchParams.get("mode") || "search";
  try {
    if (mode === "trends") return json(await getTrends());
    if (mode === "og") return json(await ogImage(url.searchParams.get("url") || ""), 200, 86400);
    if (mode === "summary") return json(await summarize(url.searchParams.get("url") || "", url.searchParams.get("title") || "", env), 200, 86400);
    const q = (url.searchParams.get("q") || "")
      .split("|").map((s) => s.trim()).filter(Boolean).slice(0, MAX_KEYWORDS);
    if (!q.length) return json({ error: "키워드가 없어요" }, 400);
    if (mode === "social") {
      if (!env.KAKAO_REST_KEY) return json({ items: [], needKey: true, source: "", at: Date.now() });
      return json(await socialAll(q.slice(0, 6), env));
    }
    return json(await searchAll(q, env));
  } catch (e) {
    return json({ error: String(e?.message || e) }, 502);
  }
}

// ---------- 공통: 캐시 + 출처 순서대로 시도 ----------
async function cached(key, loader) {
  const hit = memo.get(key);
  const now = Date.now();
  if (hit && now - hit.at < FRESH_MS) return hit.value;
  try {
    const value = await loader();
    memo.set(key, { at: now, value });
    if (memo.size > 300) memo.delete(memo.keys().next().value);
    return value;
  } catch (e) {
    if (hit && now - hit.at < STALE_MS) return hit.value;
    throw e;
  }
}

async function firstWorking(sources) {
  const errors = [];
  for (const [name, fn] of sources) {
    if ((blockedUntil[name] || 0) > Date.now()) { errors.push(`${name} 대기중`); continue; }
    try {
      const items = await fn();
      if (items.length) return { items, source: name };
      errors.push(`${name} 결과없음`);
    } catch (e) {
      const msg = String(e?.message || e);
      if (/\b(429|403|503)\b/.test(msg)) blockedUntil[name] = Date.now() + 15 * 60 * 1000;
      errors.push(msg);
    }
  }
  throw new Error(errors.join(", "));
}

async function get(url, init = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), init.timeout || 5000);
  try {
    const r = await fetch(url, { ...init, headers: { ...HEADERS, ...(init.headers || {}) }, signal: ctrl.signal });
    return r;
  } finally { clearTimeout(t); }
}

// ---------- 검색 ----------
async function searchAll(keywords, env) {
  const results = await Promise.allSettled(keywords.map((q) => cached("s:" + q, () => searchOne(q, env))));
  const seen = new Set();
  const items = [];
  const sources = new Set();
  const errors = [];
  for (const r of results) {
    if (r.status !== "fulfilled") { errors.push(String(r.reason?.message || r.reason)); continue; }
    sources.add(r.value.source);
    for (const it of r.value.items) {
      if (!it.title || !it.link) continue;
      const key = it.title.replace(/[^가-힣a-zA-Z0-9]/g, "").slice(0, 30);
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(it);
    }
  }
  if (!items.length) throw new Error("뉴스를 가져오지 못했어요 (" + (errors[0] || "결과 없음") + ")");
  items.sort((a, b) => (b.date || "").localeCompare(a.date || ""));
  return { items: items.slice(0, 80), source: [...sources].join("·"), at: Date.now() };
}

function searchOne(q, env) {
  const list = [];
  if (env.NAVER_CLIENT_ID && env.NAVER_CLIENT_SECRET) list.push(["네이버 뉴스", () => naver(q, env)]);
  list.push(["빙 뉴스", () => bingNews(q)]);   // 사진·요약이 같이 와서 1순위
  list.push(["구글 뉴스", () => googleNews(q)]);
  return firstWorking(list).then((r) => ({ ...r, items: r.items.map((it) => ({ ...it, keyword: q })) }));
}

async function naver(q, env) {
  const r = await get(
    `https://openapi.naver.com/v1/search/news.json?query=${encodeURIComponent(q)}&display=20&sort=date`,
    { headers: { "X-Naver-Client-Id": env.NAVER_CLIENT_ID, "X-Naver-Client-Secret": env.NAVER_CLIENT_SECRET } }
  );
  if (!r.ok) throw new Error(`naver ${r.status}`);
  const j = await r.json();
  return (j.items || []).map((it) => {
    const link = it.originallink || it.link;
    return { title: clean(it.title), desc: clean(it.description), link, source: sourceName(link), date: toISO(it.pubDate) };
  });
}

async function googleNews(q) {
  const r = await get(`https://news.google.com/rss/search?q=${encodeURIComponent(q + " when:3d")}&hl=ko&gl=KR&ceid=KR:ko`);
  if (!r.ok) throw new Error(`google ${r.status}`);
  return parseGoogleNews(await r.text());
}

function parseGoogleNews(xml) {
  return rssItems(xml).slice(0, 20).map((x) => {
    const src = tag(x, "source");
    let title = tag(x, "title");
    if (src && title.endsWith(" - " + src)) title = title.slice(0, -(src.length + 3));
    return { title, desc: "", link: tag(x, "link"), source: src, date: toISO(tag(x, "pubDate")) };
  });
}

async function bingNews(q) {
  const r = await get(
    `https://www.bing.com/news/search?q=${encodeURIComponent(q)}&format=rss&qft=sortbydate%3d%221%22&setlang=ko-KR&cc=KR&mkt=ko-KR`
  );
  if (!r.ok) throw new Error(`bing ${r.status}`);
  return parseBing(await r.text());
}

function parseBing(xml) {
  return rssItems(xml).slice(0, 20).map((x) => {
    let link = tag(x, "link");
    try {
      const u = new URL(link);
      const real = u.searchParams.get("url");
      if (real) link = real;
    } catch {}
    const src = tag(x, "News:Source") || sourceName(link);
    let image = tag(x, "News:Image");
    if (image) image = image.replace(/^http:/, "https:") + (image.includes("?") ? "&" : "?") + "w=320&h=200&c=7";
    return { title: tag(x, "title"), desc: tag(x, "description"), link, source: src, image, date: toISO(tag(x, "pubDate")) };
  });
}

// ---------- 블로그·카페 (카카오 다음 검색) ----------
async function socialAll(keywords, env) {
  const results = await Promise.allSettled(keywords.map((q) => cached("k:" + q, () => kakaoBoth(q, env))));
  const seen = new Set();
  const items = [];
  const errors = [];
  for (const r of results) {
    if (r.status !== "fulfilled") { errors.push(String(r.reason?.message || r.reason)); continue; }
    for (const it of r.value) {
      if (!it.title || !it.link || seen.has(it.link)) continue;
      seen.add(it.link);
      items.push(it);
    }
  }
  if (!items.length && errors.length) throw new Error(errors[0]);
  items.sort((a, b) => (b.date || "").localeCompare(a.date || ""));
  return { items: items.slice(0, 80), source: "카카오 블로그·카페", at: Date.now() };
}

async function kakaoBoth(q, env) {
  const [b, c] = await Promise.allSettled([kakao("blog", q, env), kakao("cafe", q, env)]);
  if (b.status === "rejected" && c.status === "rejected") throw b.reason;
  return [...(b.value || []), ...(c.value || [])];
}

async function kakao(type, q, env) {
  const r = await get(
    `https://dapi.kakao.com/v2/search/${type}?query=${encodeURIComponent(q)}&sort=recency&size=15`,
    { headers: { Authorization: `KakaoAK ${env.KAKAO_REST_KEY}`, Accept: "application/json" } }
  );
  if (!r.ok) {
    let m = "";
    try { const j = await r.json(); m = j.message || j.msg || ""; } catch {}
    throw new Error(`kakao ${r.status} ${m}`.trim());
  }
  const j = await r.json();
  return (j.documents || []).map((d) => ({
    title: clean(d.title),
    desc: clean(d.contents),
    link: d.url,
    source: d.blogname || d.cafename || "",
    image: d.thumbnail || "",
    type,
    date: toISO(d.datetime),
    keyword: q,
  }));
}

// ---------- 기사 대표 사진 (og:image) ----------
const NO_OG = /(^|\.)news\.google\.com$|(^|\.)bing\.com$/;
function ogImage(target) {
  let u;
  try { u = new URL(target); } catch { return { image: "" }; }
  if (!/^https?:$/.test(u.protocol) || NO_OG.test(u.hostname)) return { image: "" };
  return cached("og:" + u.href, async () => {
    const r = await get(u.href, { timeout: 4000, headers: { Accept: "text/html,*/*" } });
    if (!r.ok || !r.body) return { image: "" };
    // 페이지 앞부분(최대 120KB)만 읽어서 대표 사진 주소 찾기
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let html = "";
    while (html.length < 120000) {
      const { done, value } = await reader.read();
      if (done) break;
      html += dec.decode(value, { stream: true });
      if (/<\/head>/i.test(html)) break;
    }
    try { reader.cancel(); } catch {}
    const m =
      html.match(/<meta[^>]+(?:property|name)=["'](?:og:image|twitter:image)(?::src)?["'][^>]*content=["']([^"']+)["']/i) ||
      html.match(/<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["'](?:og:image|twitter:image)["']/i);
    const dm =
      html.match(/<meta[^>]+(?:property|name)=["'](?:og:description|description)["'][^>]*content=["']([^"']+)["']/i) ||
      html.match(/<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["'](?:og:description|description)["']/i);
    const desc = dm ? clean(dm[1]).slice(0, 220) : "";
    if (!m) return { image: "", desc };
    let img = decode(m[1].trim());
    try { img = new URL(img, u.href).href.replace(/^http:/, "https:"); } catch { return { image: "", desc }; }
    return { image: img, desc };
  }).catch(() => ({ image: "" }));
}

// ---------- AI 요약 (Cloudflare Workers AI, 무료 한도 안에서) ----------
const AI_MODELS = ["@cf/google/gemma-4-26b-a4b-it", "@cf/zai-org/glm-4.7-flash", "@cf/meta/llama-3.1-8b-instruct"];

async function articleText(u) {
  const r = await get(u.href, { timeout: 6000, headers: { Accept: "text/html,*/*" } });
  if (!r.ok || !r.body) throw new Error(`article ${r.status}`);
  const buf = new Uint8Array(await r.arrayBuffer()).slice(0, 300000);
  let html = new TextDecoder("utf-8").decode(buf);
  const cs = ((r.headers.get("content-type") || "") + html.slice(0, 3000)).match(/charset=["']?(euc-kr|ks_c_5601-1987|cp949)/i);
  if (cs) { try { html = new TextDecoder("euc-kr").decode(buf); } catch {} }
  const meta = (name) => {
    const m = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${name}["'][^>]*content=["']([^"']+)["']`, "i")) ||
      html.match(new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["']${name}["']`, "i"));
    return m ? clean(m[1]) : "";
  };
  const image = meta("og:image");
  const desc = meta("og:description") || meta("description");
  const body = html
    .replace(/<(script|style|noscript|header|footer|nav|aside|form|iframe|svg)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>|<\/(p|div|li|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  const seen = new Set();
  const lines = [];
  let len = 0;
  for (let line of decode(body).split("\n")) {
    line = line.replace(/\s+/g, " ").trim();
    if (line.length < 35 || !/[가-힣]/.test(line) || seen.has(line)) continue;
    if (/저작권|무단|전재|재배포|구독|로그인|Copyright|기자\s*=|ⓒ|©/.test(line) && line.length < 80) continue;
    seen.add(line);
    lines.push(line);
    len += line.length;
    if (len > 3500) break;
  }
  return { text: lines.join("\n"), image: image ? new URL(image, u.href).href.replace(/^http:/, "https:") : "", desc };
}

async function runAI(env, messages) {
  let lastErr;
  for (const model of AI_MODELS) {
    try {
      const out = await env.AI.run(model, { messages, max_tokens: 500, temperature: 0.3 });
      const text = out?.response ?? out?.choices?.[0]?.message?.content ?? out?.result?.response ?? "";
      if (String(text).trim()) return String(text).trim();
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error("AI 응답 없음");
}

function summarize(target, title, env) {
  let u;
  try { u = new URL(target); } catch { return { summary: "", reason: "주소 오류" }; }
  return cached("sum:" + u.href, async () => {
    if (NO_OG.test(u.hostname)) return { summary: "", reason: "이 기사는 원문 페이지를 열 수 없어 요약을 못 만들어요." };
    const art = await articleText(u);
    if (!env.AI) return { summary: "", image: art.image, desc: art.desc, reason: "AI 연결이 아직 안 되어 있어요." };
    if (art.text.length < 150) return { summary: "", image: art.image, desc: art.desc, reason: "본문을 읽지 못했어요." };
    const summary = await runAI(env, [
      {
        role: "system",
        content:
          "너는 한국어 뉴스 요약 도우미야. 독자는 프랜차이즈 F&B 브랜드의 슈퍼바이저(SV)야. " +
          "기사 본문에 있는 내용만 사용하고, 추측하거나 지어내지 마. 광고·관련기사·기자 정보는 무시해.",
      },
      {
        role: "user",
        content:
          `기사 제목: ${title}\n\n기사 본문:\n${art.text}\n\n` +
          "아래 형식으로만 답해줘. 다른 말은 쓰지 마.\n" +
          "첫 줄: 기사 핵심을 한 문장으로 (40자 안팎)\n" +
          "그 다음: '• '로 시작하는 핵심 내용 3~5줄 (각 한 문장, 숫자·이름·날짜 등 구체적 사실 위주)\n" +
          "마지막 줄(선택): 프랜차이즈·외식 매장 운영에 참고할 점이 분명히 있을 때만 '💡 '로 시작해 한 줄. 없으면 쓰지 마.",
      },
    ]);
    return { summary, image: art.image, desc: art.desc };
  }).catch((e) => ({ summary: "", reason: "요약을 만들지 못했어요. (" + String(e?.message || e).slice(0, 60) + ")" }));
}

// ---------- 뜨는 이슈 ----------
function getTrends() {
  return cached("trends", async () => {
    // 1순위: 구글 트렌드 급상승 검색어
    try {
      const r = await get("https://trends.google.com/trending/rss?geo=KR");
      if (!r.ok) throw new Error(`trends ${r.status}`);
      const t = parseTrends(await r.text());
      if (t.trends.length) return t;
    } catch (e) { /* 아래 대체 경로로 */ }

    // 2순위: 주요 헤드라인 (구글 뉴스 → 빙 뉴스)
    const r = await firstWorking([
      ["구글 뉴스 헤드라인", async () => {
        const res = await get("https://news.google.com/rss?hl=ko&gl=KR&ceid=KR:ko");
        if (!res.ok) throw new Error(`google ${res.status}`);
        return parseGoogleNews(await res.text());
      }],
      ["빙 뉴스 헤드라인", async () => {
        const res = await get("https://www.bing.com/news?format=rss&setlang=ko-KR&cc=KR&mkt=ko-KR");
        if (!res.ok) throw new Error(`bing ${res.status}`);
        return parseBing(await res.text());
      }],
    ]);
    return { trends: [], items: r.items.map((it) => ({ ...it, keyword: "주요뉴스" })), source: r.source, at: Date.now() };
  });
}

function parseTrends(xml) {
  const trends = rssItems(xml).slice(0, 20).map((x) => ({
    keyword: tag(x, "title"),
    traffic: tag(x, "ht:approx_traffic"),
    date: toISO(tag(x, "pubDate")),
    news: blocks(x, "ht:news_item").map((n) => ({
      title: tag(n, "ht:news_item_title"),
      link: tag(n, "ht:news_item_url"),
      source: tag(n, "ht:news_item_source"),
      image: tag(n, "ht:news_item_picture"),
    })),
  }));
  const items = trends.flatMap((t) =>
    t.news.slice(0, 2).map((n) => ({ ...n, desc: "", date: t.date, keyword: t.keyword }))
  );
  return { trends, items, source: "구글 트렌드", at: Date.now() };
}

// ---------- 유틸 ----------
function rssItems(xml) { return blocks(xml, "item"); }

function blocks(xml, name) {
  const re = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "g");
  return [...xml.matchAll(re)].map((m) => m[1]);
}

function tag(xml, name) {
  const m = xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`));
  if (!m) return "";
  let v = m[1].trim();
  const cd = v.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/);
  if (cd) v = cd[1];
  return clean(v);
}

const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", middot: "·", hellip: "…", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”" };
function decode(s) {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, n) => ENT[n.toLowerCase()] ?? m);
}
function clean(s = "") { return decode(decode(String(s)).replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim(); }

function toISO(s) {
  const d = new Date(s);
  return isNaN(d) ? "" : d.toISOString();
}

const SOURCES = {
  "yna.co.kr": "연합뉴스", "newsis.com": "뉴시스", "news1.kr": "뉴스1", "chosun.com": "조선일보",
  "joongang.co.kr": "중앙일보", "donga.com": "동아일보", "hani.co.kr": "한겨레", "khan.co.kr": "경향신문",
  "mk.co.kr": "매일경제", "hankyung.com": "한국경제", "sedaily.com": "서울경제", "edaily.co.kr": "이데일리",
  "mt.co.kr": "머니투데이", "asiae.co.kr": "아시아경제", "heraldcorp.com": "헤럴드경제", "fnnews.com": "파이낸셜뉴스",
  "kbs.co.kr": "KBS", "imbc.com": "MBC", "sbs.co.kr": "SBS", "ytn.co.kr": "YTN", "jtbc.co.kr": "JTBC",
  "mbn.co.kr": "MBN", "ichannela.com": "채널A", "tvchosun.com": "TV조선", "nocutnews.co.kr": "노컷뉴스",
  "hankookilbo.com": "한국일보", "seoul.co.kr": "서울신문", "kmib.co.kr": "국민일보", "segye.com": "세계일보",
  "inven.co.kr": "인벤", "foodbank.co.kr": "식품외식경제", "thebell.co.kr": "더벨", "bizwatch.co.kr": "비즈워치",
  "insight.co.kr": "인사이트", "wikitree.co.kr": "위키트리", "dispatch.co.kr": "디스패치", "ddaily.co.kr": "디지털데일리",
  "etnews.com": "전자신문", "zdnet.co.kr": "지디넷코리아", "biz.chosun.com": "조선비즈", "news.naver.com": "네이버뉴스",
};
function sourceName(link) {
  try {
    const h = new URL(link).hostname.replace(/^www\./, "");
    const hit = Object.keys(SOURCES).find((d) => h === d || h.endsWith("." + d));
    return hit ? SOURCES[hit] : h;
  } catch { return ""; }
}

function json(body, status = 200, maxAge = 60) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": status === 200 ? `public, max-age=${maxAge}` : "no-store" },
  });
}
