# TiCAT — 나의 뮤지컬 매니저

- `index.html` — 화면 시안 (GitHub Pages: https://parksujeong0625.github.io/ticat/)
- `server/` — v0 Agent 서버 (Render)
- `supabase/schema.sql` — DB 스키마 (Supabase SQL Editor에서 1회 실행)

## v0에서 동작하는 것

| 기능 | 위치 |
| --- | --- |
| 대화형 Agent (Plan → Act → Observe → Replan) | `server/src/agent.js` |
| Tool: 프로필, 티켓 통계, 공연 검색, 추천, 감시 생성/조회 | `server/src/tools.js` |
| KOPIS 뮤지컬 동기화 (31일 창 × 4, afterdate 증분) | `server/src/jobs.js sync` |
| 캐스팅 레이더 (배우 감시 → 새/변경 공연 → 알림) | `server/src/jobs.js radar` |
| 웹 푸시 + 알림 중복 방지 | `server/src/push.js` |
| Agent 로그 (trace, 도구 호출, 토큰, 지연) | `agent_logs` 테이블 |

결제·예매 대행, 잔여석 감시는 v0 범위 밖입니다.

## 환경 변수 (Render)

| 키 | 어디서 |
| --- | --- |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | Supabase → Project Settings → API |
| `ANTHROPIC_API_KEY` | Anthropic Console |
| `KOPIS_API_KEY` | KOPIS 인증키 메일 |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | `npx web-push generate-vapid-keys` |
| `JOB_TOKEN` | 자동 생성 (수동 잡 실행용) |

## API

- `POST /api/chat` `{messages:[{role,content}]}` → `{text, steps, trace}` (Supabase 로그인 토큰 필요)
- `GET /api/home` → 프로필, 감시, 최근 알림
- `POST /api/push/subscribe`, `GET /api/push/key`
- `POST /jobs/sync|radar` (헤더 `x-job-token`)

출처: (재)예술경영지원센터 공연예술통합전산망(www.kopis.or.kr)
