# 이슈레이더 (Cloudflare Pages 버전)

## 폴더 구성
issue-radar/
├─ public/               ← 앱 화면 (index.html, sw.js, manifest, icons, _headers)
└─ functions/api/news.js ← 뉴스를 가져오는 서버 코드 (/api/news)

## 배포 순서
1. GitHub 저장소에 이 폴더 안의 public, functions 를 올리기
   (기존 netlify 폴더·netlify.toml 은 지워도 되고 남겨도 무방)
2. dash.cloudflare.com 가입 → Workers & Pages → Create → Pages 탭 → Connect to Git
3. 저장소 선택 후 빌드 설정
   - Framework preset: None
   - Build command: (비워두기)
   - Build output directory: public
4. Save and Deploy → https://프로젝트이름.pages.dev 생성
5. (선택) Settings → Variables and Secrets → NAVER_CLIENT_ID / NAVER_CLIENT_SECRET (Secret) 추가
   → Deployments → 최신 배포 ⋯ → Retry deployment
