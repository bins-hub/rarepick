# 희귀픽(RarePick) 데일리 희귀도 퀴즈 — 무료 웹게임

라이브: https://bins-hub.github.io/rarepick/

## 여는 법
- `index.html`과 `data.js`, `rarepick-cloud.js`를 같은 폴더에 두고 `index.html`을 엽니다. (외부 라이브러리·CDN 없음. `rarepick-cloud.js`만 Supabase 공개 RPC 2개를 호출하며, 설정이 비면 아무 요청도 보내지 않습니다)
- `?today=YYYY-MM-DD` 쿼리로 날짜를 바꿔 테스트할 수 있습니다.

## 구성
- `index.html` — HTML/CSS/JS 코어. v1.2: 28일치 아카이브, `normalizeAnswer` 끝조사 처리 수정(`사이다→사` 방지), 무료 버전 SEO(타이틀·메타·OG·JSON-LD), 정적 소개·이용안내·FAQ·개인정보처리방침 섹션
- `data.js` — 28일치(196문제) 시드 (`window.RARITY_QUIZ_DATA`, 2026-12-21 ~ 2027-01-17). 1~14일차 98문제 + 15~28일차 98문제
- `rarepick-cloud.js` — 2단계 실시간 답변 집계 모듈(Supabase RPC `submit_answer`·`get_question_stats`만 호출, publishable 키 사용). 문제별 응답이 30건 이상 쌓이면 freq를 하이브리드로 보정
- `og-cover.png` — 1200×630 공유 미리보기(OG/Twitter 카드) 이미지
- `robots.txt`, `sitemap.xml` — 검색엔진 수집용

## 메모
- 100% 무료 버전입니다. 회원가입·로그인·결제·광고가 없으며, 모든 기능을 무료로 씁니다. localStorage 키: `raritypick_state_v1`
- 오늘·지난 날짜 모두 횟수 제한 없이 풀 수 있고, 아직 날짜가 오지 않은 편은 '공개 전'으로 잠깁니다.
- 화면 하단 "기록 초기화"로 플레이 기록을 지울 수 있습니다. 내 플레이 기록은 브라우저 localStorage에 저장되고, 제출한 답(익명 선택·입력 통계)만 Supabase(서울 리전, 무료 플랜)에 익명으로 저장됩니다. 이름·이메일 등 개인정보는 수집하지 않습니다.
- 공백·특수문자·자음/모음 단독 입력(`ㅋㅋ`, `ㅁㄴㅇㄹ` 등)은 입력창 흔들림과 함께 다시 입력받습니다(카톡 반응 문제의 `ㅋㅋ`, `ㅇㅋ`처럼 등재된 자모 답은 예외).
- 답변 빈도(`freq`)는 추정 초기 시드로 시작하고, 실제 답변 집계가 문제별 30건 이상일 때 시드(가상 50건)와 섞어 보정합니다. 서버에는 원시 답변 90일 보관 후 정리하며, 집계는 계속 남습니다.
- Supabase 프로젝트: `rarepick` (ref `ziybjdidqovvfcbdwsvl`, ap-northeast-2, Free Plan). 스키마는 `rarepick_private`(RLS on, 정책 없음)에 두고 public RPC로만 접근합니다. 비밀 키(service_role)는 프론트엔드·저장소에 넣지 않습니다.
