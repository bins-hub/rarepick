# 희귀픽(RarePick) 데일리 희귀도 퀴즈 — 로컬 프로토타입

## 여는 법
- `희귀픽_프로토타입_단일파일.html` 하나만 브라우저로 열면 바로 동작합니다(시드 인라인).
- 또는 `index.html`과 `data.js`를 같은 폴더에 두고 `index.html`을 엽니다.

## 구성
- `index.html` — 듀잇(Duet) 제작 웹게임 코어(HTML/CSS/JS, 외부 의존성 0)
- `data.js` — 샤샤(ChatGPT) 제작 14일치(98문제) 시드 (`window.RARITY_QUIZ_DATA`)
- `?today=YYYY-MM-DD` 쿼리로 날짜 지정 테스트 가능

## 메모
- 실제 결제·광고 코드는 없습니다(데모 모달만). localStorage 키: `raritypick_state_v1`
- 화면 하단 "언락 초기화(데모)/기록 초기화(데모)"로 상태를 초기화할 수 있습니다.
