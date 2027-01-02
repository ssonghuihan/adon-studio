/*!
 * 애드 온 스튜디오 · Supabase 3단계 프론트엔드 연동 모듈 "초안" (auth-db-draft.js)
 * ----------------------------------------------------------------------------
 * 작성   : 2026-12-28 (이호 / 피클) · 로컬 설계 단계 — 라이브 사이트 미반영
 * 위치   : work/adon-studio-supabase/auth-db-draft.js
 * 의존   : @supabase/supabase-js v2 (window.supabase.createClient)
 *          → 연동 시 assets/vendor/supabase/supabase.min.js 로 벤더링해 넣는다(CDN 미사용 권장)
 * 설정   : <script>window.__SUPABASE_CONFIG__ = {
 *            url: "https://<project-ref>.supabase.co",
 *            anonKey: "<anon public key>",
 *            enabled: true,                       // false 면 이 모듈은 아무것도 하지 않음
 *            siteUrl: "https://ssonghuihan.github.io/adon-studio/"  // OAuth 복귀 주소(허용 Redirect URL과 일치)
 *          };</script>
 *
 * 절대 규칙
 *   · 여기에는 anon key(공개 키)만 쓴다. 서버 전용 비밀 키는 어떤 경우에도 넣지 않는다.
 *   · 데이터 보호는 전부 DB의 RLS가 담당한다(schema.sql). 이 파일의 검증은 편의용일 뿐이다.
 *   · 비로그인(anon)은 quick_inquiries INSERT만 가능 → SELECT를 붙이지 않는다(.select() 금지).
 *   · 고객 화면 문구에는 내부 비율·대행 조건·거래처·대표 실명을 넣지 않는다.
 *
 * 노출 API : window.AOAuthDB
 *   isConfigured() / mount() / openQuick() / close()
 *   getSession() / signInWithGoogle() / signInWithKakao() / signInWithEmail(email) / signOut()
 *   fetchProfile() / updateProfile({display_name, phone, industry})
 *   validateQuick(payload) / submitQuickInquiry(payload) / submitDetailedInquiry({contact, industry, memo})
 *   buildDetailedPayload() / saveSimulatorSnapshot() / listMyInquiries() / listMySnapshots()
 *   sessionToken() / BUDGET_BANDS / STATUS_LABELS
 */
(function (global) {
  'use strict';

  var CFG = global.__SUPABASE_CONFIG__ || {};
  var SESSION_TOKEN_KEY = 'ao_sim_session_token';
  var AUTH_STORAGE_KEY = 'ao-auth';

  /* 예산대 선택 키 — schema.sql quick_inquiries_budget_band_check 와 1:1 */
  var BUDGET_BANDS = [
    { key: 'under_100', label: '100만 원 미만' },
    { key: '100_300',   label: '100~300만 원' },
    { key: '300_500',   label: '300~500만 원' },
    { key: '500_1000',  label: '500~1,000만 원' },
    { key: '1000_3000', label: '1,000~3,000만 원' },
    { key: 'over_3000', label: '3,000만 원 이상' },
    { key: 'undecided', label: '미정 · 상담 후 결정' }
  ];

  /* 고객 화면 매체 이름 — sim.js MEDIA_ORDER·schema.sql selected_media.key 와 1:1 */
  var MEDIA_NAMES = { ev_tv: '엘리베이터TV', iptv: 'IPTV', flyer: '전단광고' };

  var STATUS_LABELS = {
    'new': '접수',
    'contacted': '연락 완료',
    'quoted': '견적 안내',
    'won': '진행 확정',
    'closed': '종료'
  };

  var VIDEO_OPTIONS = ['none', 'ad_A', 'ad_B', 'ad_C', 'ad_D'];
  var PERIODS_ALLOWED = [1, 3, 6, 12];

  var client = null;
  var cachedSession = null;
  var cachedProfile = null;
  var authListeners = [];
  var uiBuilt = false;
  var uiNodes = {};

  /* ── 공통 유틸 ─────────────────────────────────────────────────────────── */
  function trim(s) { return String(s == null ? '' : s).replace(/^\s+|\s+$/g, ''); }
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function fmtWon(n) { return Math.round(+n || 0).toLocaleString('ko-KR'); }
  function fmtDate(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso).slice(0, 10);
    var p = function (x) { return String(x).padStart(2, '0'); };
    return d.getFullYear() + '.' + p(d.getMonth() + 1) + '.' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }
  function errMessage(err) {
    if (!err) return '알 수 없는 오류가 발생했습니다.';
    if (typeof err === 'string') return err;
    return err.message || err.error_description || err.msg || '요청을 처리하지 못했습니다.';
  }
  function authRequiredError() {
    var e = new Error('로그인이 필요합니다. 구글·카카오 또는 이메일로 간편 로그인해 주세요.');
    e.code = 'AUTH_REQUIRED';
    return e;
  }

  function isConfigured() {
    return !!(CFG.enabled && CFG.url && CFG.anonKey &&
      global.supabase && typeof global.supabase.createClient === 'function');
  }

  function getClient() {
    if (!isConfigured()) return null;
    if (client) return client;
    client = global.supabase.createClient(CFG.url, CFG.anonKey, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,
        flowType: 'pkce',
        storageKey: AUTH_STORAGE_KEY
      }
    });
    client.auth.onAuthStateChange(function (event, session) {
      cachedSession = session || null;
      if (event === 'SIGNED_OUT') cachedProfile = null;
      if (event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED' || event === 'INITIAL_SESSION') {
        if (session && session.user) { loadProfile().catch(function () {}); }
      }
      authListeners.forEach(function (fn) { try { fn(event, cachedSession); } catch (e) {} });
      renderAuthArea();
    });
    return client;
  }

  /* OAuth·매직링크 복귀 주소. Supabase Redirect URLs 허용 목록·siteUrl 과 정확히 같아야 한다. */
  function siteBase() {
    if (CFG.siteUrl) return CFG.siteUrl;
    var path = global.location.pathname.replace(/admin\.html$/i, '');
    return global.location.origin + path;
  }
  function redirectTo(anchor) {
    var base = siteBase();
    if (!/\/$/.test(base) && !/\.[a-z0-9]+$/i.test(base)) base += '/';
    var url = base + (anchor || '');
    return url;
  }

  /* ── 세션 토큰 (로그인 전 시뮬레이터 선택을 로그인 후 저장할 때 묶는 열쇠) ── */
  function randomToken() {
    try {
      if (global.crypto && global.crypto.randomUUID) return global.crypto.randomUUID().replace(/-/g, '');
      if (global.crypto && global.crypto.getRandomValues) {
        var a = new Uint8Array(16);
        global.crypto.getRandomValues(a);
        var s = '';
        for (var i = 0; i < a.length; i++) s += ('0' + a[i].toString(16)).slice(-2);
        return s;
      }
    } catch (e) {}
    return 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
  }
  function sessionToken() {
    var t = null;
    try { t = global.localStorage.getItem(SESSION_TOKEN_KEY); } catch (e) {}
    if (t && /^[A-Za-z0-9_-]{8,80}$/.test(t)) return t;
    t = randomToken().slice(0, 40);
    try { global.localStorage.setItem(SESSION_TOKEN_KEY, t); } catch (e) {}
    return t;
  }

  /* ── 인증 ──────────────────────────────────────────────────────────────── */
  function getSession() {
    var c = getClient();
    if (!c) return Promise.resolve(null);
    return c.auth.getSession().then(function (res) {
      if (res && res.error) throw res.error;
      cachedSession = (res && res.data && res.data.session) || null;
      return cachedSession;
    });
  }
  function requireSession() {
    return getSession().then(function (s) {
      if (!s || !s.user) throw authRequiredError();
      return s;
    });
  }
  function signInWithGoogle() {
    var c = getClient();
    if (!c) return Promise.reject(new Error('로그인 기능이 아직 연결되지 않았습니다.'));
    return c.auth.signInWithOAuth({
      provider: 'google',
      options: { redirectTo: redirectTo('#ao-account'), queryParams: { prompt: 'select_account' } }
    }).then(checkAuthResult);
  }
  function signInWithKakao() {
    var c = getClient();
    if (!c) return Promise.reject(new Error('로그인 기능이 아직 연결되지 않았습니다.'));
    return c.auth.signInWithOAuth({
      provider: 'kakao',
      options: { redirectTo: redirectTo('#ao-account') }
    }).then(checkAuthResult);
  }
  function signInWithEmail(email) {
    var c = getClient();
    if (!c) return Promise.reject(new Error('로그인 기능이 아직 연결되지 않았습니다.'));
    var e = trim(email).toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e) || e.length > 320) {
      return Promise.reject(new Error('이메일 주소를 정확히 입력해 주세요.'));
    }
    return c.auth.signInWithOtp({
      email: e,
      options: { emailRedirectTo: redirectTo('#ao-account'), shouldCreateUser: true }
    }).then(checkAuthResult);
  }
  function signOut() {
    var c = getClient();
    if (!c) return Promise.resolve();
    return c.auth.signOut().then(function () {
      cachedSession = null; cachedProfile = null; renderAuthArea();
    });
  }
  function checkAuthResult(res) {
    if (res && res.error) throw res.error;
    return res && res.data ? res.data : res;
  }
  function onAuthChange(fn) { if (typeof fn === 'function') authListeners.push(fn); }

  /* ── 프로필 ────────────────────────────────────────────────────────────── */
  function loadProfile() {
    return requireSession().then(function (s) {
      var c = getClient();
      return c.from('profiles')
        .select('id, email, provider, display_name, phone, industry, role')
        .eq('id', s.user.id)
        .maybeSingle()
        .then(function (res) {
          if (res.error) throw res.error;
          cachedProfile = res.data || null;
          return cachedProfile;
        });
    });
  }
  function fetchProfile() {
    if (cachedProfile) return Promise.resolve(cachedProfile);
    return loadProfile();
  }
  /* role 컬럼은 DB가 수정 불가로 막고 있다(컬럼 권한·트리거). 여기서도 보내지 않는다. */
  function updateProfile(patch) {
    var p = patch || {};
    var row = {};
    if (p.display_name !== undefined) row.display_name = trim(p.display_name).slice(0, 80) || null;
    if (p.phone !== undefined) row.phone = trim(p.phone).slice(0, 30) || null;
    if (p.industry !== undefined) row.industry = trim(p.industry).slice(0, 80) || null;
    if (!Object.keys(row).length) return Promise.resolve(cachedProfile);
    return requireSession().then(function (s) {
      var c = getClient();
      return c.from('profiles').update(row).eq('id', s.user.id)
        .select('id, email, provider, display_name, phone, industry, role').single()
        .then(function (res) {
          if (res.error) throw res.error;
          cachedProfile = res.data;
          return cachedProfile;
        });
    });
  }

  /* ── 1) 비로그인 10초 퀵 문의 ──────────────────────────────────────────── */
  function validateQuick(payload) {
    var p = payload || {};
    var errors = [];
    var row = {
      region: trim(p.region).slice(0, 100),
      industry: trim(p.industry).slice(0, 80),
      budget_band: trim(p.budget_band),
      contact: trim(p.contact).slice(0, 120),
      memo: trim(p.memo) ? trim(p.memo).slice(0, 1000) : null,
      source_url: null
    };
    var keys = BUDGET_BANDS.map(function (b) { return b.key; });
    var url = trim(p.source_url) || (global.location ? String(global.location.href) : '');
    if (url && /^https?:\/\//i.test(url) && url.length <= 500) row.source_url = url;

    if (!row.region) errors.push('지역을 입력해 주세요.');
    if (!row.industry) errors.push('업종을 입력해 주세요.');
    if (keys.indexOf(row.budget_band) < 0) errors.push('예산대를 선택해 주세요.');
    if (row.contact.length < 3) errors.push('연락처(카톡 ID·이메일·전화번호)를 입력해 주세요.');
    return { ok: errors.length === 0, errors: errors, row: row };
  }

  /* anon 은 quick_inquiries 에 INSERT만 가능(SELECT 권한 없음) → .select() 를 붙이면 실패한다. */
  function submitQuickInquiry(payload) {
    var v = validateQuick(payload);
    if (!v.ok) return Promise.reject(new Error(v.errors[0]));
    var c = getClient();
    if (!c) return Promise.reject(new Error('접수 기능이 아직 연결되지 않았습니다.'));
    return c.from('quick_inquiries').insert(v.row).then(function (res) {
      if (res.error) throw res.error;
      return { ok: true };
    });
  }

  /* ── 2) 시뮬레이터 선택 조건 → DB 행 ───────────────────────────────────── */
  function getSim() { return global.__QUOTE_SIM__ || null; }

  function readFilterRegion() {
    try {
      var sido = global.document.getElementById('f-sido');
      var sgg = global.document.getElementById('f-sgg');
      var s = (sido && sido.selectedIndex > 0 && sido.options[sido.selectedIndex]) ? sido.options[sido.selectedIndex].text : '';
      var g = (sgg && sgg.selectedIndex > 0 && sgg.options[sgg.selectedIndex]) ? sgg.options[sgg.selectedIndex].text : '';
      var t = trim([s, g].filter(Boolean).join(' ')).slice(0, 100);
      return t || null;
    } catch (e) { return null; }
  }

  /* sim.js 의 window.__QUOTE_SIM__.state · calcQuote() 를 읽어 DB 컬럼 모양으로 정리한다.
     내부 계산용 값(비율·원가 등)은 담지 않고 고객 화면에 보이는 값만 담는다. */
  function buildDetailedPayload() {
    var sim = getSim();
    if (!sim || !sim.state) return null;
    var st = sim.state;
    var q = sim.calcQuote();

    var complexes = (st.basket || []).map(function (it) {
      var media = [];
      try { media = sim.availableMediaOfRow ? sim.availableMediaOfRow(it.rowIdx) : []; } catch (e) { media = []; }
      return {
        rowIdx: it.rowIdx,
        name: it.name,
        qty: it.qty || 1,
        households: it.hh,
        elevators: it.elev || 0,
        dong: it.dong || '',
        sggIdx: it.sggIdx,
        media: media
      };
    });

    var mediaRows = (q.rows || []).map(function (r) {
      return {
        key: r.key,
        name: MEDIA_NAMES[r.key] || r.key,
        amount_vat_incl: Math.max(0, Math.round(+r.subIncl || 0))
      };
    });

    var videoOption = 'none';
    if (q.videoList > 0) {
      videoOption = 'ad_' + (st.videoStyle || 'A');
      if (VIDEO_OPTIONS.indexOf(videoOption) < 0) videoOption = 'ad_A';
    }
    var period = PERIODS_ALLOWED.indexOf(st.period) >= 0 ? st.period : 3;

    return {
      selected_complexes: complexes,
      selected_media: mediaRows,
      period_months: period,
      video_option: videoOption,
      estimated_total_vat: Math.max(0, Math.round(+q.total || 0)),
      region: readFilterRegion() || (complexes.length && complexes[0].dong ? String(complexes[0].dong).slice(0, 100) : null),
      complexes_count: complexes.reduce(function (n, c) { return n + (c.qty || 1); }, 0),
      payload: {
        basket: complexes,
        period: st.period,
        video: st.video,
        videoStyle: st.videoStyle,
        options: st.options,
        flyer: st.flyer,
        selected: st.selected
      }
    };
  }

  /* ── 3) 로그인 상세 문의 ───────────────────────────────────────────────── */
  function submitDetailedInquiry(input) {
    var p = input || {};
    var contact = trim(p.contact).slice(0, 120);
    var industry = trim(p.industry).slice(0, 80) || null;
    var memo = trim(p.memo) ? trim(p.memo).slice(0, 2000) : null;
    if (contact.length < 3) return Promise.reject(new Error('연락처(카톡 ID·이메일·전화번호)를 입력해 주세요.'));
    var built = buildDetailedPayload();
    if (!built) return Promise.reject(new Error('시뮬레이터가 아직 준비되지 않았습니다. 잠시 후 다시 시도해 주세요.'));
    if (!built.selected_complexes.length) return Promise.reject(new Error('시뮬레이터에서 단지를 1곳 이상 담아 주세요.'));

    return requireSession().then(function (s) {
      var c = getClient();
      var row = {
        user_id: s.user.id,
        selected_complexes: built.selected_complexes,
        selected_media: built.selected_media,
        period_months: built.period_months,
        video_option: built.video_option,
        estimated_total_vat: built.estimated_total_vat,
        contact: contact,
        industry: industry,
        memo: memo
      };
      return c.from('detailed_inquiries').insert(row)
        .select('id, status, created_at').single()
        .then(function (res) {
          if (res.error) throw res.error;
          return res.data;
        });
    });
  }

  /* 고객은 status='new' 인 자기 문의만 수정할 수 있다(RLS). status 는 보내지 않는다. */
  function updateDetailedInquiry(id, input) {
    var p = input || {};
    var row = {};
    if (p.contact !== undefined) row.contact = trim(p.contact).slice(0, 120);
    if (p.industry !== undefined) row.industry = trim(p.industry).slice(0, 80) || null;
    if (p.memo !== undefined) row.memo = trim(p.memo) ? trim(p.memo).slice(0, 2000) : null;
    if (!id || !Object.keys(row).length) return Promise.reject(new Error('수정할 내용이 없습니다.'));
    return requireSession().then(function () {
      var c = getClient();
      return c.from('detailed_inquiries').update(row).eq('id', id)
        .select('id, status, created_at').single()
        .then(function (res) {
          if (res.error) throw res.error;
          return res.data;
        });
    });
  }

  function listMyInquiries() {
    return requireSession().then(function (s) {
      var c = getClient();
      return c.from('detailed_inquiries')
        .select('id, selected_complexes, selected_media, period_months, video_option, estimated_total_vat, contact, industry, memo, status, created_at')
        .eq('user_id', s.user.id)
        .order('created_at', { ascending: false })
        .limit(50)
        .then(function (res) {
          if (res.error) throw res.error;
          return res.data || [];
        });
    });
  }

  /* ── 4) 시뮬레이터 스냅샷 저장 ─────────────────────────────────────────── */
  function saveSimulatorSnapshot() {
    var built = buildDetailedPayload();
    if (!built) return Promise.reject(new Error('시뮬레이터가 아직 준비되지 않았습니다.'));
    return requireSession().then(function (s) {
      var c = getClient();
      var row = {
        user_id: s.user.id,
        session_token: sessionToken(),
        region: built.region,
        complexes_count: built.complexes_count,
        payload: built.payload,
        estimated_total_vat: built.estimated_total_vat
      };
      return c.from('simulator_snapshots').insert(row)
        .select('id, created_at').single()
        .then(function (res) {
          if (res.error) throw res.error;
          return res.data;
        });
    });
  }

  function listMySnapshots() {
    return requireSession().then(function (s) {
      var c = getClient();
      return c.from('simulator_snapshots')
        .select('id, region, complexes_count, estimated_total_vat, created_at')
        .eq('user_id', s.user.id)
        .order('created_at', { ascending: false })
        .limit(30)
        .then(function (res) {
          if (res.error) throw res.error;
          return res.data || [];
        });
    });
  }

  /* ── UI 초안 (플로팅 버튼 + 문의 모달) ─────────────────────────────────── */
  var CSS = [
    '.aoq-fab{position:fixed;left:18px;bottom:22px;z-index:119;display:inline-flex;align-items:center;gap:6px;',
    'height:44px;padding:0 18px;border:0;border-radius:999px;background:var(--navy,#0F172A);color:#fff;',
    'font:600 13.5px/1 inherit;cursor:pointer;box-shadow:0 16px 40px -14px rgba(15,23,42,.45)}',
    '.aoq-fab:hover{background:#1E293B}',
    '@media (max-width:960px){.aoq-fab{left:12px;bottom:86px;height:38px;padding:0 14px;font-size:12.5px}}',
    '.aoq-backdrop{position:fixed;inset:0;z-index:200;background:rgba(15,23,42,.5);display:flex;align-items:center;justify-content:center;padding:16px}',
    '.aoq-backdrop[hidden]{display:none}',
    '.aoq-modal{width:100%;max-width:460px;max-height:calc(100vh - 32px);overflow:auto;background:#fff;border-radius:16px;',
    'box-shadow:0 24px 60px -12px rgba(15,23,42,.45);padding:22px;color:var(--ink,#0F172A);font-size:14px;line-height:1.55}',
    '.aoq-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-bottom:4px}',
    '.aoq-head h3{margin:0;font-size:18px;font-weight:800;letter-spacing:-.01em}',
    '.aoq-close{border:0;background:none;font-size:20px;line-height:1;cursor:pointer;color:#64748B;padding:2px 6px}',
    '.aoq-sub{margin:0 0 14px;color:#64748B;font-size:12.5px}',
    '.aoq-form{display:grid;gap:10px}',
    '.aoq-row{display:grid;gap:10px;grid-template-columns:repeat(2,minmax(0,1fr))}',
    '@media (max-width:420px){.aoq-row{grid-template-columns:1fr}}',
    '.aoq-field{display:grid;gap:4px;font-size:12.5px;font-weight:600;color:#334155}',
    '.aoq-field em{color:#DC2626;font-style:normal}',
    '.aoq-field input,.aoq-field select,.aoq-field textarea{width:100%;box-sizing:border-box;border:1px solid var(--line,#E2E8F0);',
    'border-radius:9px;padding:9px 11px;font:inherit;font-weight:500;color:#0F172A;background:#fff}',
    '.aoq-field textarea{resize:vertical;min-height:60px}',
    '.aoq-agree{display:flex;gap:8px;align-items:flex-start;font-size:12px;color:#475569;font-weight:500}',
    '.aoq-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:42px;padding:0 16px;border-radius:10px;',
    'border:1px solid transparent;font:700 13.5px/1 inherit;cursor:pointer}',
    '.aoq-btn--primary{background:var(--navy,#0F172A);color:#fff}',
    '.aoq-btn--outline{background:#fff;color:#0F172A;border-color:var(--line,#E2E8F0)}',
    '.aoq-btn--kakao{background:#FEE500;color:#191600}',
    '.aoq-btn--google{background:#fff;color:#1F1F1F;border-color:#DADCE0}',
    '.aoq-btn--block{width:100%}',
    '.aoq-btn[disabled]{opacity:.55;cursor:default}',
    '.aoq-msg{margin:0;font-size:12.5px;color:#B91C1C;font-weight:600}',
    '.aoq-ok{margin:0;font-size:12.5px;color:#166534;font-weight:600}',
    '.aoq-sep{margin:18px 0 12px;border:0;border-top:1px solid var(--line,#E2E8F0)}',
    '.aoq-note{margin:8px 0 0;font-size:11.5px;color:#64748B}',
    '.aoq-authbox{display:grid;gap:8px}',
    '.aoq-authbox h4{margin:0 0 2px;font-size:14.5px;font-weight:800}',
    '.aoq-me{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12.5px;color:#334155;margin-bottom:4px}',
    '.aoq-me b{color:#0F172A}',
    '.aoq-list{display:grid;gap:6px;margin-top:10px}',
    '.aoq-item{border:1px solid var(--line,#E2E8F0);border-radius:10px;padding:9px 11px;font-size:12.5px}',
    '.aoq-item b{font-size:13px}',
    '.aoq-item small{color:#64748B}',
    '.aoq-tag{display:inline-block;padding:1px 8px;border-radius:999px;background:#F1F5F9;font-size:11px;font-weight:700;margin-left:6px}'
  ].join('');

  function injectCss() {
    if (global.document.getElementById('aoq-style')) return;
    var st = global.document.createElement('style');
    st.id = 'aoq-style';
    st.textContent = CSS;
    global.document.head.appendChild(st);
  }

  function budgetOptionsHtml() {
    return '<option value="">선택해 주세요</option>' + BUDGET_BANDS.map(function (b) {
      return '<option value="' + b.key + '">' + esc(b.label) + '</option>';
    }).join('');
  }

  function buildUi() {
    if (uiBuilt) return;
    injectCss();
    var doc = global.document;

    var fab = doc.createElement('button');
    fab.type = 'button';
    fab.className = 'aoq-fab';
    fab.id = 'aoq-fab';
    fab.textContent = '10초 퀵 문의';
    fab.setAttribute('aria-haspopup', 'dialog');
    doc.body.appendChild(fab);

    var back = doc.createElement('div');
    back.className = 'aoq-backdrop';
    back.id = 'aoq-modal';
    back.hidden = true;
    back.innerHTML =
      '<div class="aoq-modal" role="dialog" aria-modal="true" aria-labelledby="aoq-title">' +
        '<div class="aoq-head">' +
          '<div><h3 id="aoq-title">애드 온 스튜디오 문의</h3></div>' +
          '<button type="button" class="aoq-close" data-aoq="close" aria-label="닫기">✕</button>' +
        '</div>' +
        '<p class="aoq-sub">로그인 없이 10초면 접수됩니다 · 카카오톡·채팅 중심으로 빠르게 안내드립니다.</p>' +
        '<form class="aoq-form" id="aoq-quick-form" novalidate>' +
          '<div class="aoq-row">' +
            '<label class="aoq-field"><span>지역 <em>*</em></span>' +
              '<input type="text" name="region" maxlength="100" placeholder="예: 서울 송파구" autocomplete="off" required></label>' +
            '<label class="aoq-field"><span>업종 <em>*</em></span>' +
              '<input type="text" name="industry" maxlength="80" placeholder="예: 치과 · 학원 · 인테리어" autocomplete="off" required></label>' +
          '</div>' +
          '<div class="aoq-row">' +
            '<label class="aoq-field"><span>예산대 <em>*</em></span>' +
              '<select name="budget_band" required>' + budgetOptionsHtml() + '</select></label>' +
            '<label class="aoq-field"><span>연락처 <em>*</em></span>' +
              '<input type="text" name="contact" maxlength="120" placeholder="카톡 ID / 이메일 / 연락처" autocomplete="off" required></label>' +
          '</div>' +
          '<label class="aoq-field"><span>한 줄 메모 (선택)</span>' +
            '<textarea name="memo" maxlength="1000" placeholder="궁금한 점이나 원하는 매체를 적어 주세요"></textarea></label>' +
          '<label class="aoq-agree"><input type="checkbox" name="agree">' +
            '<span>입력한 내용이 상담을 위해 담당자에게 전달되는 것에 동의합니다. (카카오톡·채팅으로 우선 안내드리며 필요 시 유선 연락드릴 수 있습니다.)</span></label>' +
          '<button type="submit" class="aoq-btn aoq-btn--primary aoq-btn--block">퀵 문의 접수</button>' +
          '<p class="aoq-msg" id="aoq-quick-msg" role="alert" hidden></p>' +
        '</form>' +
        '<hr class="aoq-sep">' +
        '<div class="aoq-authbox" id="aoq-auth-area"></div>' +
      '</div>';
    doc.body.appendChild(back);

    uiNodes = { fab: fab, back: back, authArea: back.querySelector('#aoq-auth-area'), quickForm: back.querySelector('#aoq-quick-form'), quickMsg: back.querySelector('#aoq-quick-msg') };
    uiBuilt = true;

    fab.addEventListener('click', function () { openQuick(); });
    back.addEventListener('click', function (e) { if (e.target === back) close(); });
    back.addEventListener('click', function (e) {
      var t = e.target.closest ? e.target.closest('[data-aoq]') : null;
      if (t && t.getAttribute('data-aoq') === 'close') close();
    });
    uiNodes.quickForm.addEventListener('submit', onQuickSubmit);
    global.document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && uiNodes.back && !uiNodes.back.hidden) close(); });
    renderAuthArea();
  }

  function showMsg(el, text, ok) {
    if (!el) return;
    el.textContent = text || '';
    el.hidden = !text;
    el.className = ok ? 'aoq-ok' : 'aoq-msg';
  }

  function onQuickSubmit(e) {
    e.preventDefault();
    var f = uiNodes.quickForm;
    var msg = uiNodes.quickMsg;
    var agree = f.querySelector('[name="agree"]');
    if (!agree.checked) { showMsg(msg, '동의 체크를 해 주세요.', false); return; }
    var payload = {
      region: f.querySelector('[name="region"]').value,
      industry: f.querySelector('[name="industry"]').value,
      budget_band: f.querySelector('[name="budget_band"]').value,
      contact: f.querySelector('[name="contact"]').value,
      memo: f.querySelector('[name="memo"]').value
    };
    var v = validateQuick(payload);
    if (!v.ok) { showMsg(msg, v.errors[0], false); return; }
    var btn = f.querySelector('button[type="submit"]');
    btn.disabled = true;
    showMsg(msg, '', false);
    submitQuickInquiry(payload).then(function () {
      f.reset();
      showMsg(msg, '접수되었습니다. 확인 후 남겨 주신 연락처로 안내드리겠습니다.', true);
    }).catch(function (err) {
      showMsg(msg, '접수하지 못했습니다: ' + errMessage(err), false);
    }).then(function () { btn.disabled = false; });
  }

  function renderAuthArea() {
    if (!uiBuilt || !uiNodes.authArea) return;
    var area = uiNodes.authArea;
    var s = cachedSession;
    if (!s || !s.user) {
      /* 이메일 매직링크는 커스텀 SMTP를 붙이기 전까지 고객 UI에 노출하지 않는다(CFG.emailLink === true 일 때만 표시). */
      var emailBlock = (CFG.emailLink === true) ? (
        '<div class="aoq-row" style="grid-template-columns:1fr auto">' +
          '<label class="aoq-field"><span>이메일로 로그인 링크 받기</span>' +
            '<input type="email" id="aoq-email" placeholder="name@example.com" autocomplete="email"></label>' +
          '<button type="button" class="aoq-btn aoq-btn--outline" data-aoq="email" style="align-self:end">링크 받기</button>' +
        '</div>'
      ) : '';
      area.innerHTML =
        '<h4>로그인하고 상세 견적 문의·내 견적 보기</h4>' +
        '<p class="aoq-note" style="margin:0 0 4px">간편 로그인 후 실제 진행 가능 단지 확인과 상세 문의, 내 견적 내역 조회가 가능합니다.</p>' +
        '<button type="button" class="aoq-btn aoq-btn--google aoq-btn--block" data-aoq="google">구글로 계속하기</button>' +
        '<button type="button" class="aoq-btn aoq-btn--kakao aoq-btn--block" data-aoq="kakao">카카오로 계속하기</button>' +
        emailBlock +
        '<p class="aoq-msg" id="aoq-auth-msg" role="alert" hidden></p>' +
        '<p class="aoq-note">로그인은 상담·견적 보관 용도이며, 다른 고객의 정보는 보이지 않습니다.</p>';
      bindAuthButtons(area);
      return;
    }
    var name = (cachedProfile && (cachedProfile.display_name || cachedProfile.email)) || s.user.email || '로그인 중';
    area.innerHTML =
      '<div class="aoq-me"><span><b>' + esc(name) + '</b> 님 로그인됨</span>' +
      '<button type="button" class="aoq-btn aoq-btn--outline" data-aoq="logout" style="height:30px;padding:0 10px;font-size:12px">로그아웃</button></div>' +
      '<div class="aoq-row">' +
        '<button type="button" class="aoq-btn aoq-btn--outline" data-aoq="snapshot">현재 조건 저장</button>' +
        '<button type="button" class="aoq-btn aoq-btn--primary" data-aoq="detail-toggle">현재 견적으로 상세 문의</button>' +
      '</div>' +
      '<div id="aoq-detail-form" hidden>' +
        '<div class="aoq-row" style="margin-top:8px">' +
          '<label class="aoq-field"><span>연락처 <em>*</em></span><input type="text" id="aoq-d-contact" maxlength="120" placeholder="카톡 ID / 이메일 / 연락처" value="' + esc((cachedProfile && cachedProfile.phone) || s.user.email || '') + '"></label>' +
          '<label class="aoq-field"><span>업종</span><input type="text" id="aoq-d-industry" maxlength="80" placeholder="예: 치과" value="' + esc((cachedProfile && cachedProfile.industry) || '') + '"></label>' +
        '</div>' +
        '<label class="aoq-field" style="margin-top:8px"><span>상담 메모 (선택)</span><textarea id="aoq-d-memo" maxlength="2000" placeholder="원하는 일정이나 조건을 적어 주세요"></textarea></label>' +
        '<button type="button" class="aoq-btn aoq-btn--primary aoq-btn--block" data-aoq="detail-submit" style="margin-top:8px">상세 문의 접수</button>' +
      '</div>' +
      '<button type="button" class="aoq-btn aoq-btn--outline aoq-btn--block" data-aoq="my-list">내 문의·견적 내역 보기</button>' +
      '<a class="aoq-btn aoq-btn--outline aoq-btn--block" href="points.html" style="text-decoration:none;box-sizing:border-box">내 포인트 지갑 · 사용/교환 →</a>' +
      '<p class="aoq-msg" id="aoq-auth-msg" role="alert" hidden></p>' +
      '<div class="aoq-list" id="aoq-my-list"></div>';
    bindAuthButtons(area);
    loadProfile().then(renderAuthArea).catch(function () {});
  }

  function bindAuthButtons(area) {
    area.onclick = function (e) {
      var t = e.target.closest ? e.target.closest('[data-aoq]') : null;
      if (!t) return;
      var act = t.getAttribute('data-aoq');
      var msg = area.querySelector('#aoq-auth-msg');
      if (act === 'google') { signInWithGoogle().catch(function (err) { showMsg(msg, errMessage(err), false); }); }
      if (act === 'kakao') { signInWithKakao().catch(function (err) { showMsg(msg, errMessage(err), false); }); }
      if (act === 'email') {
        var em = area.querySelector('#aoq-email');
        signInWithEmail(em ? em.value : '').then(function () {
          showMsg(msg, '로그인 링크를 보냈습니다. 메일함을 확인해 주세요.', true);
        }).catch(function (err) { showMsg(msg, errMessage(err), false); });
      }
      if (act === 'logout') { signOut(); showMsg(msg, '', true); }
      if (act === 'detail-toggle') {
        var box = area.querySelector('#aoq-detail-form');
        if (box) box.hidden = !box.hidden;
      }
      if (act === 'snapshot') {
        t.disabled = true;
        saveSimulatorSnapshot().then(function () { showMsg(msg, '현재 시뮬레이터 조건을 저장했습니다.', true); })
          .catch(function (err) { showMsg(msg, errMessage(err), false); })
          .then(function () { t.disabled = false; });
      }
      if (act === 'detail-submit') {
        var d = area.querySelector('#aoq-d-contact').value;
        var ind = area.querySelector('#aoq-d-industry').value;
        var memo = area.querySelector('#aoq-d-memo').value;
        t.disabled = true;
        submitDetailedInquiry({ contact: d, industry: ind, memo: memo }).then(function (row) {
          showMsg(msg, '상세 문의 #' + row.id + ' 가 접수되었습니다. 확인 후 연락드리겠습니다.', true);
          area.querySelector('#aoq-detail-form').hidden = true;
        }).catch(function (err) { showMsg(msg, errMessage(err), false); })
          .then(function () { t.disabled = false; });
      }
      if (act === 'my-list') { renderMyList(area, msg); }
    };
  }

  function renderMyList(area, msg) {
    var list = area.querySelector('#aoq-my-list');
    list.innerHTML = '<div class="aoq-note">불러오는 중…</div>';
    listMyInquiries().then(function (rows) {
      if (!rows.length) { list.innerHTML = '<div class="aoq-note">아직 접수한 상세 문의가 없습니다.</div>'; return; }
      list.innerHTML = rows.map(function (r) {
        var n = Array.isArray(r.selected_complexes) ? r.selected_complexes.reduce(function (a, c) { return a + (+c.qty || 1); }, 0) : 0;
        var media = Array.isArray(r.selected_media) ? r.selected_media.map(function (m) { return MEDIA_NAMES[m.key] || m.name || m.key; }).join('·') : '';
        var status = STATUS_LABELS[r.status] || r.status;
        return '<div class="aoq-item"><b>#' + esc(r.id) + ' · ' + fmtWon(r.estimated_total_vat) + '원</b><span class="aoq-tag">' + esc(status) + '</span>' +
          '<div><small>' + fmtDate(r.created_at) + ' · 단지 ' + n + '곳 · ' + r.period_months + '개월' + (media ? ' · ' + esc(media) : '') + '</small></div></div>';
      }).join('');
    }).catch(function (err) { list.innerHTML = ''; showMsg(msg, errMessage(err), false); });
  }

  function openQuick() {
    buildUi();
    uiNodes.back.hidden = false;
    getSession().then(function (s) { cachedSession = s; renderAuthArea(); }).catch(function () {});
    var first = uiNodes.quickForm.querySelector('[name="region"]');
    if (first) setTimeout(function () { first.focus(); }, 30);
  }
  function close() { if (uiNodes.back) uiNodes.back.hidden = true; }

  /* ── 설정 없을 때: 아무 동작도 하지 않는 안전 모드 ─────────────────────── */
  if (!isConfigured()) {
    global.AOAuthDB = {
      isConfigured: function () { return false; },
      configuredReason: 'window.__SUPABASE_CONFIG__(enabled·url·anonKey) 또는 window.supabase(supabase-js v2)가 없어 기능이 꺼져 있습니다.',
      mount: function () {}, openQuick: function () {}, close: function () {},
      BUDGET_BANDS: BUDGET_BANDS, STATUS_LABELS: STATUS_LABELS, MEDIA_NAMES: MEDIA_NAMES,
      validateQuick: validateQuick, buildDetailedPayload: buildDetailedPayload, sessionToken: sessionToken
    };
    return;
  }

  global.AOAuthDB = {
    isConfigured: isConfigured,
    mount: function () { buildUi(); return getSession().then(function (s) { cachedSession = s; renderAuthArea(); return s; }).catch(function () { return null; }); },
    openQuick: openQuick, close: close,
    getSession: getSession, onAuthChange: onAuthChange,
    signInWithGoogle: signInWithGoogle, signInWithKakao: signInWithKakao, signInWithEmail: signInWithEmail, signOut: signOut,
    fetchProfile: fetchProfile, updateProfile: updateProfile,
    validateQuick: validateQuick, submitQuickInquiry: submitQuickInquiry,
    buildDetailedPayload: buildDetailedPayload, submitDetailedInquiry: submitDetailedInquiry, updateDetailedInquiry: updateDetailedInquiry,
    listMyInquiries: listMyInquiries, saveSimulatorSnapshot: saveSimulatorSnapshot, listMySnapshots: listMySnapshots,
    sessionToken: sessionToken,
    BUDGET_BANDS: BUDGET_BANDS, STATUS_LABELS: STATUS_LABELS, MEDIA_NAMES: MEDIA_NAMES
  };

  if (global.document && (global.document.readyState === 'loading')) {
    global.document.addEventListener('DOMContentLoaded', function () {
      global.AOAuthDB.mount().then(function () {
        if (global.location && global.location.hash === '#ao-account') openQuick();
      });
    });
  } else if (global.document) {
    global.AOAuthDB.mount().then(function () {
      if (global.location && global.location.hash === '#ao-account') openQuick();
    });
  }
})(typeof window !== 'undefined' ? window : this);
