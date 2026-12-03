// Cloudflare Workers 진입점: /api/news 는 뉴스 서버, 나머지는 public 폴더의 앱 화면
import { onRequestGet } from "../functions/api/news.js";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/news") return onRequestGet({ request, env });
    return env.ASSETS.fetch(request);
  },
};
