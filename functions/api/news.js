// 이슈레이더 뉴스 API (Cloudflare Pages Function) → 주소: /api/news
// /api/news?mode=search&q=키워드1|키워드2  → 키워드별 최신 뉴스
// /api/news?mode=trends                   → 구글 트렌드 한국 급상승 검색어 + 관련 기사
// 네이버 API 키(NAVER_CLIENT_ID / NAVER_CLIENT_SECRET)가 있으면 네이버 뉴스, 없으면 구글 뉴스 RSS 사용

const UA = "Mozilla/5.0 (compatible; IssueRadar/1.0)";
const MAX_KEYWORDS = 8;

export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  const mode = url.searchParams.get("mode") || "search";
  try {
    if (mode === "trends") return json(await getTrends());
    const q = (url.searchParams.get("q") || "")
      .split("|").map((s) => s.trim()).filter(Boolean).slice(0, MAX_KEYWORDS);
    if (!q.length) return json({ error: "키워드가 없어요" }, 400);
    return json(await searchAll(q, env));
  } catch (e) {
    return json({ error: String(e?.message || e) }, 502);
  }
}

// ---------- 검색 ----------
async function searchAll(keywords, env) {
  const useNaver = !!(env.NAVER_CLIENT_ID && env.NAVER_CLIENT_SECRET);
  const fn = useNaver ? (q) => naver(q, env) : googleNews;
  const results = await Promise.allSettled(keywords.map(fn));
  const seen = new Set();
  const items = [];
  let failed = 0;
  for (const r of results) {
    if (r.status !== "fulfilled") { failed++; continue; }
    for (const it of r.value) {
      if (!it.title || !it.link) continue;
      const key = it.title.replace(/[^가-힣a-zA-Z0-9]/g, "").slice(0, 30);
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(it);
    }
  }
  if (failed === results.length) throw new Error("뉴스를 가져오지 못했어요");
  items.sort((a, b) => (b.date || "").localeCompare(a.date || ""));
  return { items: items.slice(0, 80), source: useNaver ? "네이버 뉴스" : "구글 뉴스", at: Date.now() };
}

async function naver(q, env) {
  const r = await fetch(
    `https://openapi.naver.com/v1/search/news.json?query=${encodeURIComponent(q)}&display=20&sort=date`,
    { headers: { "X-Naver-Client-Id": env.NAVER_CLIENT_ID, "X-Naver-Client-Secret": env.NAVER_CLIENT_SECRET } }
  );
  if (!r.ok) throw new Error(`naver ${r.status}`);
  const j = await r.json();
  return (j.items || []).map((it) => {
    const link = it.originallink || it.link;
    return {
      title: clean(it.title),
      desc: clean(it.description),
      link,
      source: sourceName(link),
      date: toISO(it.pubDate),
      keyword: q,
    };
  });
}

async function googleNews(q) {
  const r = await fetch(
    `https://news.google.com/rss/search?q=${encodeURIComponent(q + " when:3d")}&hl=ko&gl=KR&ceid=KR:ko`,
    { headers: { "User-Agent": UA } }
  );
  if (!r.ok) throw new Error(`google ${r.status}`);
  return parseGoogleNews(await r.text(), q);
}

function parseGoogleNews(xml, q) {
  return rssItems(xml).slice(0, 20).map((x) => {
    const src = tag(x, "source");
    let title = tag(x, "title");
    if (src && title.endsWith(" - " + src)) title = title.slice(0, -(src.length + 3));
    return { title, desc: "", link: tag(x, "link"), source: src, date: toISO(tag(x, "pubDate")), keyword: q };
  });
}

// ---------- 급상승 트렌드 ----------
async function getTrends() {
  const r = await fetch("https://trends.google.com/trending/rss?geo=KR", { headers: { "User-Agent": UA } });
  if (!r.ok) throw new Error(`trends ${r.status}`);
  return parseTrends(await r.text());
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

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": status === 200 ? "public, max-age=60" : "no-store" },
  });
}
