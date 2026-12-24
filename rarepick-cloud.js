/*!
 * rarepick-cloud.js — 희귀픽(RarePick) 2단계 클라이언트 모듈
 * ---------------------------------------------------------------------------
 * - 외부 라이브러리 0개. 브라우저 내장 fetch + AbortController 만 사용.
 *   (supabase-js CDN 대신 PostgREST RPC 를 직접 호출: 호출이 RPC 2개뿐이라
 *    라이브러리가 필요 없고, 1단계의 "외부 CDN 0" 원칙과 공급망 위험을 그대로 유지)
 * - SUPABASE_URL 또는 SUPABASE_ANON_KEY 가 비어 있으면 자동 비활성:
 *   모든 함수가 즉시 "아무것도 안 함"으로 끝나 1단계 로컬 게임과 100% 같게 동작.
 * - 모든 네트워크 호출은 화면을 막지 않는 비동기 + 기본 3초 타임아웃.
 *   실패해도 예외를 밖으로 던지지 않음(조용히 로그만).
 * - 개인정보 수집 없음: localStorage 에 익명 랜덤 UUID(device_id) 1개만 저장.
 *   쿠키·이메일·위치·IP 를 클라이언트가 수집하지 않음.
 *
 * 공개 API (window.RPCloud)
 *   RPCloud.configure(partialConfig)          설정 덮어쓰기
 *   RPCloud.isEnabled()                       → boolean
 *   RPCloud.getDeviceId()                     → 익명 UUID 문자열
 *   RPCloud.getQuestionStats(questionIds)     → Promise<{ [qid]: {total, counts:{key:n}, newKeys:{key:true}, fetchedAt} }>
 *   RPCloud.fetchFreqMap(dayOrDate, ids?)     → Promise<{ [qid]: {total, freqByKey:{key:freq}} }>
 *   RPCloud.prefetchDay(day)                  → 백그라운드로 하루치 집계를 캐시에 받아 둠
 *   RPCloud.applyToDay(day, normalizeFn?)     → (동기) 캐시된 집계로 day.questions[].accepted[].freq 를 하이브리드 보정
 *   RPCloud.blendFreq(seedFreq, count, total) → 하이브리드 규칙(순수 함수)
 *   RPCloud.serverFreqFor(qid, key)           → 캐시 기준 {freq,count,total} | null (신규 답 활용용, 선택)
 *   RPCloud.submitAnswer({questionId, raw, answerNorm, answerKey, matchedAnswer, isNew, score, dayDate})
 *                                             → Promise<{ok, code}> (절대 reject 하지 않음)
 *   RPCloud.logVisit(page, dayDate?)          → Promise<{ok, code}> 비공개 방문 기록(화면 표시 0, 같은 탭 세션 중복 발송 안 함)
 *   RPCloud.flushQueue()                      → 오프라인일 때 쌓인 제출 재전송
 *   RPCloud.hasEntitlement()                  → Promise<boolean|null> (결제 붙인 뒤 사용)
 *   RPCloud.restoreEntitlement(orderId, code) → Promise<{ok, code}>
 * ---------------------------------------------------------------------------
 */
(function (global) {
  'use strict';

  var DEFAULTS = {
    SUPABASE_URL: '',            // 예: 'https://<project-ref>.supabase.co'  (자리 표시자)
    SUPABASE_ANON_KEY: '',       // publishable key(sb_publishable_...) 또는 legacy anon key. 비밀 키 절대 금지
    TIMEOUT_MS: 3000,            // 요청 1건 제한 시간
    MIN_TOTAL: 30,               // 문제별 서버 응답 수가 이보다 적으면 시드 freq 만 사용
    PRIOR_WEIGHT: 50,            // 시드 freq 를 "가상 응답 50건"으로 섞는 가중치(베이지안 평활)
    NEW_KEY_MIN_COUNT: 3,        // 신규 답을 serverFreqFor 로 인정할 최소 횟수
    STATS_TTL_MS: 10 * 60 * 1000,// 집계 캐시 유효 시간
    STATS_LIMIT: 30,             // 문제당 받아 올 상위 답 개수(서버 상한 100)
    QUEUE_MAX: 70,               // 오프라인 대기열 최대 건수(=10판)
    FAIL_COOLDOWN_MS: 5 * 60 * 1000, // 연속 실패 시 쉬는 시간
    FAIL_THRESHOLD: 3,           // 연속 실패 몇 번이면 쉬는지
    CLIENT_VERSION: 'p2.2',
    DEBUG: false
  };

  var KEYS = {
    DEVICE: 'raritypick_device_v1',
    CACHE: 'raritypick_cloud_stats_v1',
    QUEUE: 'raritypick_cloud_queue_v1',
    SENT: 'raritypick_cloud_sent_v1'
  };

  var cfg = assign({}, DEFAULTS, global.RAREPICK_CLOUD_CONFIG || {});
  var mem = {};                 // localStorage 를 못 쓸 때 메모리 대체
  var statsCache = null;        // { [qid]: {total, counts, newKeys, fetchedAt} }
  var inflight = {};            // qid → Promise (같은 문제 중복 요청 방지)
  var failCount = 0;
  var pausedUntil = 0;
  var flushing = null;

  /* ---------------- 작은 도우미 ---------------- */
  function assign(t) {
    for (var i = 1; i < arguments.length; i++) {
      var s = arguments[i];
      if (!s) continue;
      for (var k in s) if (Object.prototype.hasOwnProperty.call(s, k)) t[k] = s[k];
    }
    return t;
  }
  function log() {
    if (!cfg.DEBUG || !global.console) return;
    var a = Array.prototype.slice.call(arguments);
    a.unshift('[희귀픽 cloud]');
    try { global.console.log.apply(global.console, a); } catch (e) { /* 무시 */ }
  }
  function now() { return Date.now(); }
  function charLen(s) { return Array.from(String(s == null ? '' : s)).length; }
  function cut(s, n) { return Array.from(String(s == null ? '' : s)).slice(0, n).join(''); }
  function lsGet(k) {
    try { var v = global.localStorage.getItem(k); return v; } catch (e) { return Object.prototype.hasOwnProperty.call(mem, k) ? mem[k] : null; }
  }
  function lsSet(k, v) {
    try { global.localStorage.setItem(k, v); } catch (e) { mem[k] = v; }
  }
  function readJSON(k, fallback) {
    var raw = lsGet(k);
    if (!raw) return fallback;
    try { var v = JSON.parse(raw); return v && typeof v === 'object' ? v : fallback; } catch (e) { return fallback; }
  }
  function writeJSON(k, v) {
    try { lsSet(k, JSON.stringify(v)); } catch (e) { /* 무시 */ }
  }
  var UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  var QID_RE = /^[A-Za-z0-9_-]{2,32}$/;
  var DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

  function randomUUID() {
    var c = global.crypto;
    if (c && typeof c.randomUUID === 'function') return c.randomUUID();
    var b = new Uint8Array(16);
    if (c && typeof c.getRandomValues === 'function') c.getRandomValues(b);
    else for (var i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
    b[6] = (b[6] & 0x0f) | 0x40; // version 4
    b[8] = (b[8] & 0x3f) | 0x80; // variant
    var h = Array.prototype.map.call(b, function (x) { return (x + 0x100).toString(16).slice(1); }).join('');
    return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
  }

  /* ---------------- 설정 · 활성 여부 ---------------- */
  function configure(partial) {
    cfg = assign({}, cfg, partial || {});
    return assign({}, cfg);
  }
  function keyKind(key) {
    key = String(key || '');
    if (key.indexOf('sb_secret_') === 0) return 'secret';
    if (key.indexOf('sb_publishable_') === 0) return 'publishable';
    if (key.split('.').length === 3) return 'jwt'; // legacy anon key (JWT)
    return key ? 'unknown' : 'empty';
  }
  var warnedSecret = false;
  function isEnabled() {
    var url = String(cfg.SUPABASE_URL || '').trim();
    var kind = keyKind(cfg.SUPABASE_ANON_KEY);
    if (!url || kind === 'empty') return false;
    if (kind === 'secret') {
      if (!warnedSecret && global.console) { warnedSecret = true; global.console.error('[희귀픽 cloud] 비밀 키(sb_secret_)는 브라우저에 넣으면 안 돼요. 클라우드 기능을 끕니다.'); }
      return false;
    }
    if (!/^https:\/\//i.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?/i.test(url)) return false;
    return typeof global.fetch === 'function';
  }
  function coolingDown() { return pausedUntil && now() < pausedUntil; }

  function getDeviceId() {
    var id = lsGet(KEYS.DEVICE);
    if (id && UUID_RE.test(id)) return id;
    id = randomUUID();
    lsSet(KEYS.DEVICE, id);
    return id;
  }

  /* ---------------- RPC 호출 (fetch + 타임아웃) ---------------- */
  function headers() {
    var key = String(cfg.SUPABASE_ANON_KEY || '');
    var hd = { 'Content-Type': 'application/json', 'Accept': 'application/json', 'apikey': key };
    // legacy anon key(JWT)는 Authorization 헤더에도 넣고, publishable key 는 apikey 헤더에만 넣는다.
    if (keyKind(key) === 'jwt') hd.Authorization = 'Bearer ' + key;
    return hd;
  }
  // quiet=true: 방문 기록처럼 실패해도 조용히 무시하는 호출. 연속 실패 카운트·쉼(cooldown)에 영향을 주지 않음.
  function rpc(name, body, quiet) {
    if (!isEnabled()) return Promise.reject(new Error('disabled'));
    if (!quiet && coolingDown()) return Promise.reject(new Error('cooldown'));
    var url = String(cfg.SUPABASE_URL).replace(/\/+$/, '') + '/rest/v1/rpc/' + encodeURIComponent(name);
    var ctrl = typeof global.AbortController === 'function' ? new global.AbortController() : null;
    var timer = null;
    var timeout = new Promise(function (_, reject) {
      timer = setTimeout(function () { if (ctrl) { try { ctrl.abort(); } catch (e) { /* 무시 */ } } reject(new Error('timeout')); }, cfg.TIMEOUT_MS);
    });
    var req = global.fetch(url, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify(body || {}),
      signal: ctrl ? ctrl.signal : undefined,
      cache: 'no-store',
      credentials: 'omit',
      keepalive: true
    }).then(function (res) {
      if (!res.ok) {
        var err = new Error('http_' + res.status);
        err.status = res.status;
        throw err;
      }
      return res.json();
    });
    return Promise.race([req, timeout]).then(function (data) {
      clearTimeout(timer);
      if (!quiet) failCount = 0;
      return data;
    }, function (err) {
      clearTimeout(timer);
      // 4xx(입력·권한 문제)는 네트워크 장애가 아니므로 쉬지 않음. 네트워크·5xx·타임아웃만 누적.
      if (!quiet && (!err.status || err.status >= 500 || err.status === 429)) {
        failCount += 1;
        if (failCount >= cfg.FAIL_THRESHOLD) { pausedUntil = now() + cfg.FAIL_COOLDOWN_MS; failCount = 0; log('연속 실패로 잠시 쉼'); }
      }
      throw err;
    });
  }

  /* ---------------- 집계 조회 · 캐시 ---------------- */
  function loadCache() {
    if (!statsCache) statsCache = readJSON(KEYS.CACHE, {});
    return statsCache;
  }
  function saveCache() {
    var c = loadCache();
    // 오래된 항목 정리(최대 200문제 보관)
    var ids = Object.keys(c);
    if (ids.length > 200) {
      ids.sort(function (a, b) { return (c[a].fetchedAt || 0) - (c[b].fetchedAt || 0); });
      ids.slice(0, ids.length - 200).forEach(function (id) { delete c[id]; });
    }
    writeJSON(KEYS.CACHE, c);
  }
  function fresh(entry) { return entry && entry.fetchedAt && now() - entry.fetchedAt < cfg.STATS_TTL_MS; }

  function fetchChunk(ids) {
    return rpc('get_question_stats', { p_question_ids: ids, p_limit: cfg.STATS_LIMIT }).then(function (rows) {
      var c = loadCache();
      var t = now();
      ids.forEach(function (id) { c[id] = { total: 0, counts: {}, newKeys: {}, fetchedAt: t }; });
      (Array.isArray(rows) ? rows : []).forEach(function (r) {
        if (!r || !c[r.question_id]) return;
        var e = c[r.question_id];
        e.total = Number(r.total) || 0;
        e.counts[r.answer_key] = Number(r.cnt) || 0;
        if (r.is_new) e.newKeys[r.answer_key] = true;
      });
      saveCache();
      return c;
    });
  }

  /** 문제 id 목록의 서버 집계를 받아 옴. 실패하면 캐시(오래됐어도)를 그대로 돌려줌. 절대 reject 안 함. */
  function getQuestionStats(questionIds) {
    var ids = (Array.isArray(questionIds) ? questionIds : [questionIds])
      .map(function (x) { return String(x || ''); })
      .filter(function (x, i, a) { return QID_RE.test(x) && a.indexOf(x) === i; });
    var c = loadCache();
    function pick() { var out = {}; ids.forEach(function (id) { if (c[id]) out[id] = c[id]; }); return out; }
    if (!ids.length || !isEnabled()) return Promise.resolve(pick());

    var need = ids.filter(function (id) { return !fresh(c[id]) && !inflight[id]; });
    var waits = ids.filter(function (id) { return inflight[id]; }).map(function (id) { return inflight[id]; });
    var jobs = [];
    for (var i = 0; i < need.length; i += 20) jobs.push(startChunk(need.slice(i, i + 20)));
    return Promise.all(jobs.concat(waits)).then(function () {
      c = loadCache();
      return pick();
    }, function () { return pick(); });
  }
  function startChunk(chunk) {
    var p = fetchChunk(chunk).then(null, function (err) { log('집계 조회 실패', err && err.message); })
      .then(function () { chunk.forEach(function (id) { delete inflight[id]; }); });
    chunk.forEach(function (id) { inflight[id] = p; });
    return p;
  }

  function questionIdsOf(day) {
    return day && Array.isArray(day.questions) ? day.questions.map(function (q) { return q && q.id; }).filter(Boolean) : [];
  }
  function findDayByDate(date) {
    var d = global.RARITY_QUIZ_DATA;
    if (typeof d === 'string') { try { d = JSON.parse(d); } catch (e) { d = null; } }
    var days = d && Array.isArray(d.days) ? d.days : [];
    for (var i = 0; i < days.length; i++) if (days[i] && days[i].date === date) return days[i];
    return null;
  }

  /** 하루치(또는 지정 id들)의 서버 freq 맵. 서버 표본이 없으면 그 문제는 빠짐 → 호출자는 시드 사용 */
  function fetchFreqMap(dayOrDate, ids) {
    var qids = Array.isArray(ids) ? ids : null;
    if (!qids && dayOrDate && typeof dayOrDate === 'object') qids = questionIdsOf(dayOrDate);
    if (!qids && typeof dayOrDate === 'string' && DATE_RE.test(dayOrDate)) qids = questionIdsOf(findDayByDate(dayOrDate));
    return getQuestionStats(qids || []).then(function (stats) {
      var out = {};
      Object.keys(stats).forEach(function (qid) {
        var e = stats[qid];
        if (!e || !e.total) return;
        var m = {};
        Object.keys(e.counts).forEach(function (k) { m[k] = e.counts[k] / e.total; });
        out[qid] = { total: e.total, freqByKey: m };
      });
      return out;
    });
  }

  function prefetchDay(day) {
    var ids = questionIdsOf(day);
    if (!ids.length || !isEnabled()) return;
    getQuestionStats(ids); // 결과는 캐시에만 저장. 화면은 기다리지 않음.
  }

  /**
   * 하이브리드 규칙
   *   total < MIN_TOTAL          → 시드 freq 그대로
   *   total ≥ MIN_TOTAL          → (count + seed × K) / (total + K),  K = PRIOR_WEIGHT
   *   (표본이 커질수록 실측 비율에 수렴. 서버에 한 번도 안 나온 등재 답은 count = 0 으로 계산)
   */
  function blendFreq(seedFreq, count, total) {
    var seed = Math.max(0, Number(seedFreq) || 0);
    var n = Math.max(0, Number(total) || 0);
    var c = Math.max(0, Math.min(n, Number(count) || 0));
    if (n < cfg.MIN_TOTAL) return seed;
    var k = Math.max(0, Number(cfg.PRIOR_WEIGHT) || 0);
    var f = (c + seed * k) / (n + k);
    return Math.round(Math.min(1, Math.max(0, f)) * 1e6) / 1e6;
  }

  function defaultNormalize(s) {
    if (typeof global.normalizeAnswer === 'function') return global.normalizeAnswer(s);
    return String(s == null ? '' : s).normalize('NFC').trim().toLowerCase().replace(/\s+/g, '');
  }

  /**
   * (동기) 캐시에 있는 서버 집계로 day 의 등재 답 freq 를 보정.
   * 원래 시드 값은 entry._seedFreq 에 한 번만 보관 → 몇 번 호출해도 결과가 같음(멱등).
   * 클라우드가 꺼져 있거나 캐시가 없으면 시드 값으로 되돌림.
   * @returns {number} 보정된 문제 수
   */
  function applyToDay(day, normalizeFn) {
    if (!day || !Array.isArray(day.questions)) return 0;
    var norm = typeof normalizeFn === 'function' ? normalizeFn : defaultNormalize;
    var c = isEnabled() ? loadCache() : {};
    var changed = 0;
    day.questions.forEach(function (q) {
      if (!q || !Array.isArray(q.accepted)) return;
      var st = c[q.id];
      var useServer = !!(st && st.total >= cfg.MIN_TOTAL);
      q.accepted.forEach(function (e) {
        if (!e || typeof e.answer !== 'string') return;
        if (typeof e._seedFreq !== 'number') e._seedFreq = Number(e.freq) || 0;
        if (!useServer) { e.freq = e._seedFreq; return; }
        var key = norm(e.answer);
        var cnt = st.counts && Object.prototype.hasOwnProperty.call(st.counts, key) ? st.counts[key] : 0;
        e.freq = blendFreq(e._seedFreq, cnt, st.total);
      });
      if (useServer) changed += 1;
    });
    return changed;
  }

  /** 캐시 기준으로 (문제, 답 키)의 서버 비율. 신규 답 점수에 쓰고 싶을 때(선택 기능) */
  function serverFreqFor(questionId, key) {
    if (!isEnabled()) return null;
    var st = loadCache()[questionId];
    if (!st || !st.total || st.total < cfg.MIN_TOTAL) return null;
    var cnt = st.counts ? st.counts[key] : undefined;
    if (typeof cnt !== 'number' || cnt < cfg.NEW_KEY_MIN_COUNT) return null;
    return { freq: cnt / st.total, count: cnt, total: st.total };
  }

  /* ---------------- 답 제출 (대기열 + 재전송) ---------------- */
  function sentKey(p) { return p.p_device_id + '|' + p.p_question_id + '|' + p.p_day_date; }
  function readSent() { return readJSON(KEYS.SENT, {}); }
  function markSent(k) {
    var s = readSent();
    s[k] = 1;
    var ks = Object.keys(s);
    if (ks.length > 500) ks.slice(0, ks.length - 500).forEach(function (x) { delete s[x]; });
    writeJSON(KEYS.SENT, s);
  }
  function readQueue() { var q = readJSON(KEYS.QUEUE, []); return Array.isArray(q) ? q : []; }
  function writeQueue(q) { writeJSON(KEYS.QUEUE, q.slice(-cfg.QUEUE_MAX)); }

  function buildPayload(a) {
    a = a || {};
    var qid = String(a.questionId || '');
    var dayDate = String(a.dayDate || '');
    var raw = String(a.raw == null ? '' : a.raw).trim();
    var norm = a.answerNorm != null ? String(a.answerNorm) : defaultNormalize(raw);
    var isNew = !!a.isNew;
    var key = a.answerKey != null ? String(a.answerKey) : (isNew || !a.matchedAnswer ? norm : defaultNormalize(a.matchedAnswer));
    var score = Math.round(Number(a.score));
    if (!QID_RE.test(qid)) return { error: 'invalid_question' };
    if (!DATE_RE.test(dayDate)) return { error: 'invalid_date' };
    if (!raw || charLen(norm) < 1 || charLen(key) < 1) return { error: 'empty' };
    if (charLen(norm) > 40 || charLen(key) > 40) return { error: 'too_long' }; // 자르면 다른 답과 섞이므로 보내지 않음
    if (!(score >= 0 && score <= 100)) return { error: 'invalid_score' };
    return {
      payload: {
        p_question_id: qid,
        p_day_date: dayDate,
        p_device_id: getDeviceId(),
        p_answer_norm: norm,
        p_answer_key: key,
        p_answer_display: cut(raw, 60),
        p_matched_answer: !isNew && a.matchedAnswer ? cut(String(a.matchedAnswer), 60) : null,
        p_is_new: isNew,
        p_score: score,
        p_client_version: cut(cfg.CLIENT_VERSION, 16)
      }
    };
  }

  function sendOne(p) {
    return rpc('submit_answer', p).then(function (res) {
      var code = res && res.code ? String(res.code) : 'unknown';
      // ok·duplicate·invalid·unknown_question 은 다시 보내도 결과가 같으므로 "처리 끝"
      var done = code === 'ok' || code === 'duplicate' || code === 'invalid' || code === 'unknown_question';
      if (done) markSent(sentKey(p));
      return { ok: code === 'ok', code: code, done: done };
    }, function (err) {
      var st = err && err.status;
      // 4xx(429 제외)는 재시도해도 같음 → 버림
      var done = !!(st && st >= 400 && st < 500 && st !== 429);
      return { ok: false, code: err && err.message ? err.message : 'network', done: done };
    });
  }

  /** 대기열을 순서대로 비움. 동시에 한 번만 실행 */
  function flushQueue() {
    if (flushing) return flushing;
    if (!isEnabled() || coolingDown()) return Promise.resolve({ sent: 0, left: readQueue().length });
    var q = readQueue();
    if (!q.length) return Promise.resolve({ sent: 0, left: 0 });
    var sent = 0;
    flushing = (function loop() {
      var cur = readQueue();
      if (!cur.length) return Promise.resolve();
      var p = cur[0];
      return sendOne(p).then(function (r) {
        if (!r.done) return; // 네트워크 실패·쉼·rate_limited·paused: 다음 기회에
        var rest = readQueue().filter(function (x) { return sentKey(x) !== sentKey(p); });
        writeQueue(rest);
        sent += 1;
        return loop();
      });
    })().then(function () {
      flushing = null;
      return { sent: sent, left: readQueue().length };
    }, function () {
      flushing = null;
      return { sent: sent, left: readQueue().length };
    });
    return flushing;
  }

  /**
   * 답 1건 제출. 화면을 기다리게 하지 말고 결과를 무시해도 됨.
   * @returns {Promise<{ok:boolean, code:string}>}  절대 reject 하지 않음
   */
  function submitAnswer(a) {
    try {
      if (!isEnabled()) return Promise.resolve({ ok: false, code: 'disabled' });
      var b = buildPayload(a);
      if (b.error) { log('제출 생략', b.error); return Promise.resolve({ ok: false, code: b.error }); }
      var p = b.payload;
      var k = sentKey(p);
      if (readSent()[k]) return Promise.resolve({ ok: false, code: 'duplicate_local' });
      var q = readQueue();
      if (!q.some(function (x) { return sentKey(x) === k; })) { q.push(p); writeQueue(q); }
      return flushQueue().then(function () {
        if (readSent()[k]) return { ok: true, code: 'sent' };
        return { ok: false, code: 'queued' };
      }, function () { return { ok: false, code: 'queued' }; });
    } catch (e) {
      log('submitAnswer 예외', e && e.message);
      return Promise.resolve({ ok: false, code: 'error' });
    }
  }

  /* ---------------- 비공개 방문 기록 (유저 화면 노출 0) ---------------- */
  var visitMemo = {};                 // sessionStorage 를 못 쓸 때의 중복 방지 기억
  function todayKST() {
    // 한국은 서머타임이 없어 +9시간 고정 오프셋이면 충분
    return new Date(now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
  }
  function referrerHostOnly() {
    try {
      var ref = global.document && global.document.referrer;
      if (!ref) return null;
      var u = new global.URL(ref);
      var host = String(u.hostname || '').toLowerCase();
      var here = global.location && global.location.hostname ? String(global.location.hostname).toLowerCase() : '';
      if (!host || host === here) return null;   // 같은 사이트 안 이동은 유입으로 치지 않음
      return cut(host, 64);                       // 호스트 이름만(경로·쿼리 없음)
    } catch (e) { return null; }
  }

  /**
   * 비공개 방문 기록 1건. 화면 표시 없음, 실패해도 조용히 무시, 절대 reject 안 함.
   * 같은 탭 세션에서는 같은 날·같은 페이지를 한 번만 보내 중복 적재를 막는다
   * (새 탭/새 방문이면 다시 기록 → 하루 PV·UV 구분 가능).
   * @param {string} page    'home' | 'play' | 'archive' 등 (소문자·16자 이하)
   * @param {string} [dayDate] 'YYYY-MM-DD' 방문 날짜(한국 시간). 생략하면 오늘 KST.
   * @returns {Promise<{ok:boolean, code:string}>}
   */
  function logVisit(page, dayDate) {
    try {
      if (!isEnabled()) return Promise.resolve({ ok: false, code: 'disabled' });
      var pg = String(page == null ? '' : page).toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 16);
      if (!/^[a-z][a-z0-9_-]{0,15}$/.test(pg)) return Promise.resolve({ ok: false, code: 'invalid_page' });
      var day = DATE_RE.test(String(dayDate || '')) ? String(dayDate) : todayKST();
      var sk = 'raritypick_visit_v1:' + day + ':' + pg;
      if (visitMemo[sk]) return Promise.resolve({ ok: false, code: 'session_duplicate' });
      try {
        if (global.sessionStorage && global.sessionStorage.getItem(sk)) { visitMemo[sk] = 1; return Promise.resolve({ ok: false, code: 'session_duplicate' }); }
        if (global.sessionStorage) global.sessionStorage.setItem(sk, '1');
      } catch (e) { /* 저장소가 막혀 있어도 메모리 기억으로만 중복 방지 */ }
      visitMemo[sk] = 1;
      var body = { p_device_id: getDeviceId(), p_page: pg, p_day_date: day };
      var refHost = referrerHostOnly();
      if (refHost) body.p_referrer_host = refHost;
      body.p_client_version = cut(cfg.CLIENT_VERSION, 16);
      return rpc('log_visit', body, true).then(function (res) {
        return { ok: !!(res && res.ok), code: res && res.code ? String(res.code) : 'ok' };
      }, function (err) {
        return { ok: false, code: err && err.message ? err.message : 'network' };
      });
    } catch (e) {
      log('logVisit 예외', e && e.message);
      return Promise.resolve({ ok: false, code: 'error' });
    }
  }

  /* ---------------- 언락 권한 (결제 연동 뒤 사용) ---------------- */
  function hasEntitlement() {
    if (!isEnabled()) return Promise.resolve(null);
    return rpc('has_entitlement', { p_device_id: getDeviceId() }).then(function (v) { return v === true; }, function () { return null; });
  }
  function restoreEntitlement(orderId, restoreCode) {
    if (!isEnabled()) return Promise.resolve({ ok: false, code: 'disabled' });
    return rpc('restore_entitlement', {
      p_order_id: String(orderId || '').trim(),
      p_restore_code: String(restoreCode || '').trim(),
      p_new_device_id: getDeviceId()
    }).then(function (r) { return { ok: !!(r && r.ok), code: r && r.code ? String(r.code) : 'unknown' }; },
            function (e) { return { ok: false, code: e && e.message ? e.message : 'network' }; });
  }

  /* ---------------- 시작 시 처리 ---------------- */
  if (typeof global.addEventListener === 'function') {
    global.addEventListener('online', function () { flushQueue(); });
  }
  // 페이지가 열리면 지난번에 못 보낸 제출을 조용히 재전송(설정이 비었으면 아무것도 안 함)
  setTimeout(function () { flushQueue(); }, 1500);

  global.RPCloud = {
    configure: configure,
    isEnabled: isEnabled,
    getDeviceId: getDeviceId,
    getQuestionStats: getQuestionStats,
    fetchFreqMap: fetchFreqMap,
    prefetchDay: prefetchDay,
    applyToDay: applyToDay,
    blendFreq: blendFreq,
    serverFreqFor: serverFreqFor,
    submitAnswer: submitAnswer,
    logVisit: logVisit,
    flushQueue: flushQueue,
    hasEntitlement: hasEntitlement,
    restoreEntitlement: restoreEntitlement,
    _keys: KEYS
  };
})(typeof window !== 'undefined' ? window : globalThis);
