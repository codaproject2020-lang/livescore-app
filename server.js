// ============================================================
//  LiveScore AI · Backend
//  - TheSportsDB 프록시 (실시간 경기 데이터)
//  - WebSocket: 실시간 채팅 + 접속인원(presence)
//  - 정적 프론트엔드 서빙
// ============================================================
// ⚠️⚠️ 데이터 소스 정책(2026-11 확정): 모든 API는 **TheSports(tsFetch)만** 사용.
//   API-Sports 구독 해지됨 → asRaw()/APISPORTS_KEY 에 의존하는 경로는 전부 '죽은 코드'이며
//   신규 기능에서 asRaw() 사용 금지. 기존 API-Sports 전용 엔드포인트(아래)는 TheSports로 이관 필요:
//   /api/team/as, /api/team/squad, /api/team/stats, /api/player, /api/table(축구外 폴백),
//   /api/football/teamanalysis, /api/basketball/{teamstats,shotchart,playerbox}, /api/mlb/predlineup 등.
//   (라이브 스코어 메인 피드는 TS/GS=TheSports·Goalserve 이므로 영향 없음.)
//   migration 체크리스트: LIVEUP-API-SOURCE-AUDIT.md 참고.
// ============================================================
import express from 'express';
import { WebSocketServer } from 'ws';
import http from 'http';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import webpush from 'web-push';
import nodemailer from 'nodemailer';
import { MongoClient } from 'mongodb';
import crypto from 'crypto';
import _dnsMod from 'dns';   // v688: 뉴스 원문/이미지 조회 대상 주소 검사·시간초과 원인 분리
import _netMod from 'net';
import _osMod from 'os';
import { AsyncLocalStorage as _AlsCls } from 'async_hooks';   // v688: Google 호출 출처(화면 경로) 집계
import geoip from 'fast-geoip';   // 오프라인 IP→국가 (저메모리)

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const server = http.createServer(app);

const PORT = process.env.PORT || 3000;
const APP_VERSION = 'v755';
// v679: 운영 종목 = 축구·농구·배구·하키. 야구(내년 봄 재개)·e스포츠(재개 미정)는 코드·저장 데이터는 보존하고 수집·갱신·알림만 중단.
//   재개 시 Render 환경변수 SPORTS_OFF 를 비우거나(예: SPORTS_OFF=esports) 조정 → 코드 수정 없이 복구.
const SPORTS_OFF = new Set(String(process.env.SPORTS_OFF != null ? process.env.SPORTS_OFF : 'baseball,esports').split(',').map(x => x.trim()).filter(Boolean));
const sportOn = sp => !SPORTS_OFF.has(String(sp || ''));

// ============================================================
//  📏 성능 계측(instrumentation) — 엔드포인트 지연·캐시·공급사·WS·이벤트루프
//     개인정보·토큰·비밀키는 절대 기록하지 않음(경로/숫자만)
// ============================================================
const METRICS = {
  startAt: Date.now(), version: APP_VERSION,
  ep: new Map(),                                  // label -> {n, err, samples:[ms,...] (ring, cap 400)}
  cache: { hit: 0, miss: 0, refresh: 0, merge: 0 },   // 공용 캐시: 적중/미적중(콜드빌드)/백그라운드갱신/병합(single-flight 공유)
  supplier: { asCall: 0, as429: 0, asFail: 0, tsCall: 0, tsFail: 0 },  // 공급사 실호출/429/실패
  ws: { connects: 0, disconnects: 0, fails: 0 },
  elLagMs: 0
};
function epLabelFromPath(p) {
  // ID·날짜 등 가변 세그먼트를 접어 라벨 폭발 방지
  if (p.indexOf('/api/') !== 0) return p === '/' ? '/(root)' : 'STATIC';
  const parts = p.split('/').slice(0, 4).map(s => /^\d/.test(s) || s.length > 24 ? ':v' : s);
  return parts.join('/');
}
function recordEp(label, ms, isErr) {
  let m = METRICS.ep.get(label);
  if (!m) { m = { n: 0, err: 0, samples: [] }; METRICS.ep.set(label, m); }
  m.n++; if (isErr) m.err++;
  m.samples.push(ms); if (m.samples.length > 400) m.samples.shift();
}
function pctl(sorted, p) { if (!sorted.length) return null; const i = Math.min(sorted.length - 1, Math.floor(p / 100 * sorted.length)); return Math.round(sorted[i]); }
// 이벤트 루프 지연: 1초 타이머의 실제 지연을 측정
let _elTick = Date.now();
setInterval(() => { const now = Date.now(); METRICS.elLagMs = Math.max(0, now - _elTick - 1000); _elTick = now; }, 1000).unref?.();
// 요청 지연 미들웨어(가장 먼저 — 정적 포함 전체 측정)
app.use((req, res, next) => {
  const t = process.hrtime.bigint();
  res.on('finish', () => {
    try { const ms = Number(process.hrtime.bigint() - t) / 1e6; recordEp(req.method + ' ' + epLabelFromPath(req.path), ms, res.statusCode >= 500); } catch (e) {}
  });
  next();
});
// TheSportsDB 무료 테스트 키("3"/"123"). 유료 키가 있으면 환경변수로 교체.
const TSDB_KEY = process.env.THESPORTSDB_KEY || '3';
const TSDB = `https://www.thesportsdb.com/api/v1/json/${TSDB_KEY}`;

// 🔁 onrender.com 기본주소로 들어오면 커스텀 도메인(liveup.fans)으로 301 리다이렉트 → 사용자에겐 liveup.fans만 노출
app.use((req, res, next) => {
  const host = (req.headers.host || '').toLowerCase();
  if (host.includes('onrender.com')) {
    return res.redirect(301, 'https://liveup.fans' + req.originalUrl);
  }
  next();
});
app.set('trust proxy', true);   // Render 프록시 뒤 실제 클라이언트 IP 인식
app.use(express.json());
// 앱 셸(HTML)·서비스워커는 매 로드 재검증(배포 즉시 반영) — 정적 자산(이미지/폰트)은 기본 캐시 유지
// v680: 화면도 서버와 같은 SPORTS_OFF를 쓰도록 동기 스크립트로 전달(환경변수 하나로 화면·서버 일관). 비밀값 없음.
app.get('/sports-off.js', (req, res) => { res.set('Content-Type', 'application/javascript; charset=utf-8'); res.set('Cache-Control', 'no-store'); res.send('window.__SPORTS_OFF=' + JSON.stringify([...SPORTS_OFF]) + ';'); });
/* v755 (CEO 지시 12/10): API 재가동(1월 20일) 전까지 사이트 화면 대신 '업데이트 중 · 1월 20일 정식 오픈 예정' 안내.
   - 기본 켜짐. 환경변수 MAINTENANCE=off 로 끔(재배포 없이 Render 환경변수만 바꿔 정식 오픈 가능).
   - 사용자 화면(HTML 페이지)만 안내로 바꿈. /admin·/api·/healthz·서비스워커·아이콘 등 정적 자산은 그대로(관리자 작업·상태 확인 유지). */
const MAINT_ON = String(process.env.MAINTENANCE || 'on').toLowerCase() !== 'off';
const _MAINT_FILE = path.join(__dirname, 'public', 'maintenance.html');
app.use((req, res, next) => {
  if (!MAINT_ON || (req.method !== 'GET' && req.method !== 'HEAD')) return next();
  const p = req.path || '/';
  if (/^\/(api|admin|healthz)(\/|$)/i.test(p) || /^\/admin/i.test(p)) return next();
  const isPage = p === '/' || /\.html?$/i.test(p) || (!/\.[a-z0-9]{1,6}$/i.test(p) && /text\/html/i.test(req.get('accept') || ''));
  if (!isPage || /maintenance\.html$/i.test(p)) return next();
  res.set('Cache-Control', 'no-cache, must-revalidate');
  res.set('X-Liveup-Maintenance', '1');
  return res.status(200).sendFile(_MAINT_FILE);
});
app.use(express.static(path.join(__dirname, 'public'), { setHeaders: function(res, p){
  if(/\.html$/i.test(p) || /sw\.js$/i.test(p)){ res.setHeader('Cache-Control', 'no-cache, must-revalidate'); }
} }));

// ============================================================
//  📊 접속자 추적(analytics) — 방문·버튼클릭·IP·시각 수집
//     메모리 링버퍼 + (MONGODB 있으면) events 컬렉션 영구저장
// ============================================================
const EVENTS = [];              // 최근 이벤트 링버퍼(화면 표시용)
const EVENTS_MAX = 8000;
let eventsCol = null;           // 원본 이벤트(최근 90일만 보관)
let statsCol = null;            // 일별 요약(영구 보관)
let subsCol = null;             // 웹푸시 구독(재시작·재배포 시 유지)
// 👥 재방문자 추적: 방문자키 → {key,name,count(방문횟수),first,last,ip,cc}
const VISITORS = new Map();
const ONLINE_WIN = 5 * 60 * 1000;   // 최근 5분 이내 활동(활동 접속자 카드)
/* v695: '현재 접속' = 화면을 열고 있는 기기 수(실시간). 앱·관리자 화면이 30초(관리자 15초)마다 ping → 70초 안에 ping 이 있고 닫힘(bye) 신호가 없으면 접속중.
   종전: WebSocket(채팅방) 연결 수만 세어 상세 채팅을 열지 않은 접속자가 0으로 보였음. */
const LIVE_WIN = 70 * 1000;
function isLiveVisitor(v, now) { return !!v && (now - (v.last || 0)) <= LIVE_WIN && !(v.bye && v.bye >= (v.last || 0)); }
function liveVisitorCount(now) { now = now || Date.now(); let n = 0, adm = 0; for (const v of VISITORS.values()) { if (isLiveVisitor(v, now)) { n++; if (v.admin) adm++; } } return { n, adm }; }
// 📡 재배포(재시작) 직후 접속자 숫자가 0으로 꺼졌다 다시 차오르는 현상 방지용 '바닥값'.
// 직전 접속수를 DB에 저장해두고, 부팅 후 잠깐 동안 그 값을 바닥으로 깔아 끊김 없이 실제 수치로 넘겨준다.
let _presenceFloor = 0;
let visitorsCol = null;             // 방문자 영속 컬렉션(연결 시)

// ============================================================
//  🛠️ 운영 관리자: 에러 모니터링 + 관리자 폰 알림 + 기능 토글(라이브 config)
// ============================================================
const ERRLOG = [];                 // 최근 에러 링버퍼(관리자 화면 표시)
const ERR_MAX = 300;
let errorsCol = null, configCol = null, adminSubsCol = null, highlightsCol = null, bskSnapCol = null, langCol = null, hlQueueCol = null, hlExcludeCol = null, fbPStatsCol = null;
// ⚽ 축구 선수 매치스탯 캐시(경기 id → {ps:[player_stats], t}). player_stats/list는 '최근 120초 변경분' 증분 피드라
//    라이브 중 1분마다 폴링해 누적 저장해야 종료 후에도 상세 스탯을 보여줄 수 있다(AiScore와 동일 방식).
const _fbPStats = new Map();
// 🎬 하이라이트 자동탐색 상태(메모리 미러): 검수 대기 큐 + 제외(오연결 재등록 방지)
const HL_QUEUE = new Map();   // key -> candidate doc
const HL_EXCLUDE = new Set(); // 'match:'+key | 'vid:'+videoId
// 🌐 TheSports 한국어 번역 캐시(팀/리그 id → 한글명). 종목별. 메모리 + Mongo(ts_lang) 영속.
const TS_LANG = {};
/* v745: 공급사 한국어 대회명 ID별 정정 — 영문과 뜻이 다른 값만 ID로 바로잡음(이름 문자열 일괄 치환 안 함 → 다른 대회 영향 없음).
   kn54qllhx26qvy9 = Mumbai Premier League(축구)인데 공급사 name_ko 가 '인도 매니푸르 주리그'(다른 대회 이름)로 옴. */
const TS_KO_FIX = { football: { comp: { kn54qllhx26qvy9: '인도 뭄바이 프리미어리그' } },
  /* v747 (④): 중국 농구 — 팀 ID·대회로 확인(12/8 TheSports team/list·운영 목록). 공급사 한글 번역값이 다른 이름이라 대표명만 정정(ID·경기·기록 연결 그대로).
     gpxwrx5tongqyk0 = Zhejiang Guangsha Lions (CBA ngy0or5gteqwzv3) — 공급사 '절강동양의약'(2023-24 후원사명)
     23xmv1to37ymg8n = Hefei Kuangfeng (CNBL kz8yomovtdq0j6l) — 공급사 '푸젠 푸톈싱파'(이전 연고 구단명) */
  /* v748 (중국 하위 리그·CBA 오표기): 팀 ID별 공급사 원명(team/list·운영 목록 12/1~12/11 대조)을 한국어로 표기. 공급사 한글값이
     다른 팀·다른 지역(예: Jiangsu→'강서', Dalian→'레오닝', Beijing Beiqi→'덕스'), 옛 후원사명(예: '마르코 폴로', '지우타이 농촌상업은행'), 오타('상크스', '제강')인 경우만.
     정상 표기(칭다오·랴오닝·광둥 서던 타이거즈 등)는 그대로. 점수·기록·관심·팀 ID 연결은 바꾸지 않음. */
  basketball: { team: { gpxwrx5tongqyk0: '저장 광사 라이온스', '23xmv1to37ymg8n': '허페이 쾅펑',
    // CBA (ngy0or5gteqwzv3)
    v2y8m4pt9v2ml07: '베이징 서우강 덕스', e4wyrn1tpv0q86p: '베이징 로열 파이터스', p3glrwyt591qdyj: '선전 레오파즈', e4wyrn1tn11q86p: '난징 몽키 킹스',
    e4wyrn1tny1q86p: '지린 노스이스트 타이거스', vjxm8xtg055q6od: '닝보 로키츠', vl7oqd4tkjpq510: '신장 플라잉 타이거스',
    // CBDL 예비팀 (z8yomovt092q0j6)
    '2y8m4ptj082ml07': '상하이 샤크스 예비팀', dj2ry7tyvgzr1zp: '난징 몽키 킹스 예비팀', '2y8m4ptj0g2ml07': '장쑤 켄디야 예비팀', l7oqd4t6y4pq510: '저장 라이온스 예비팀',
    zp5rzkt7yp0r82w: '저장 골든 불스 예비팀', n54ql7te58drvy9: '베이징 베이치 예비팀', y39mp4t5lxpmojx: '산둥 고속 예비팀', '23xmv1tovkgmg8n': '쓰촨 블루 웨일스 예비팀',
    '3glrwytw9pgqdyj': '광둥 서던 타이거즈 예비팀', y0or5gt4gnwqwzv: '선전 레오파즈 예비팀',
    // CNBL (kz8yomovtdq0j6l)
    jw2r02tn52oqz84: '충칭 수커', n54ql7teo1prvy9: '홍콩 불스', '23xmv1ton98mg8n': '장시 다첸',
    // WCBA (1v2y8m4ptoml074)
    d23xmv1tz1xmg8n: '저장 처우저우은행 여자팀', x7lm73tk504r2wd: '푸젠 샤먼 여자팀', kn54ql7ty35rvy9: '광둥 버밀리언 버즈 여자팀',
    '56ypq3ktj8vmd7o': '쓰촨 진창 여자팀', gpxwrx5tw08qyk0: '다롄 여자팀', '9vjxm8xtoogq6od': '장쑤 난강 여자팀' } } };
function tsKoFix(sport, L) { const f = TS_KO_FIX[sport]; if (!f || !L) return L; for (const k of ['team', 'comp']) { if (f[k]) { L[k] = L[k] || {}; Object.assign(L[k], f[k]); } } return L; }
const TS_LANG_SPORTS = { football: 'football', basketball: 'basketball', baseball: 'baseball', volleyball: 'volleyball', hockey: 'ice_hockey' };
// 🎬 경기 하이라이트(관리자 수동 등록) — key: "sport:matchId"
const HIGHLIGHTS = new Map();
// 공식 채널 허용목록(채널ID·핸들). 자동수집·공식 배지 판정에 사용. 수동 등록은 경고만.
const OFFICIAL_CHANNELS = [
  { league: 'NBA', name: 'NBA', channelId: 'UCWJ2lWNubArHWmf3FIHbfcQ', handle: '@nba' },
  { league: 'KBL', name: 'KBL TV', channelId: 'UCoki0B1g_yItdxRWRxe_syg', handle: '@onkbl' },
  // v752: 리그·구단 공식 채널(YouTube 인증 배지·채널 ID 실측 2026-12-09). kind: league|club = '공식 하이라이트'
  { league: 'LaLiga', name: 'LALIGA EA SPORTS', channelId: 'UCTv-XvfzLX3i4IGWAm4sbmA', handle: '@laliga', kind: 'league' },
  { league: 'LaLiga', name: 'Sevilla FC', channelId: 'UCLy9lmj_0cqffXUzbGHNmYA', handle: '', kind: 'club' },
  { league: 'NHL', name: 'NHL', channelId: 'UCqFMzb-4AUf6WAIbl132QKA', handle: '@nhl', kind: 'league' }
];
function ytVideoId(url) {
  if (!url) return '';
  const s = String(url).trim();
  const m = s.match(/(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:[^&]*&)*v=|embed\/|shorts\/|live\/|v\/))([0-9A-Za-z_-]{11})/)
    || s.match(/^([0-9A-Za-z_-]{11})$/);
  return m ? m[1] : '';
}
function officialMatch(channelId, authorUrl) {
  const cid = String(channelId || '');
  const au = String(authorUrl || '').toLowerCase();
  return OFFICIAL_CHANNELS.find(o => (cid && cid === o.channelId) || (au && au.indexOf(o.handle) >= 0)) || null;
}
// oEmbed로 제목·채널명·썸네일 확보(+가능하면 채널ID). 실패해도 videoId만으로 등록 가능.
async function ytMeta(videoId) {
  const out = { title: '', channel: '', authorUrl: '', channelId: '', thumb: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg` };
  try {
    const ctrl = new AbortController(); const to = setTimeout(() => ctrl.abort(), 4500);
    const r = await fetch(`https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${videoId}&format=json`, { signal: ctrl.signal });
    clearTimeout(to);
    if (r.ok) { const j = await r.json(); out.title = j.title || ''; out.channel = j.author_name || ''; out.authorUrl = j.author_url || ''; if (j.thumbnail_url) out.thumb = j.thumbnail_url; }
  } catch (e) { }
  // authorUrl이 /channel/UC... 형태면 채널ID 추출
  const cm = String(out.authorUrl).match(/channel\/(UC[0-9A-Za-z_-]{22})/); if (cm) out.channelId = cm[1];
  return out;
}
const adminSubs = new Map();        // 관리자 알림 구독: endpoint -> subscription
let _lastErrPush = 0;
// 기능 토글/메인터넌스 (관리자가 바꾸면 전체 유저에 즉시 반영, 코드/배포 불필요)
const CFG = { flags: {}, maint: '', bskSrc: 'thesports', ftbSrc: 'thesports', volSrc: 'thesports', bsbSrc: 'thesports', alertsOff: false, alertsNight: false, bigPin: '', starTeamIds: '', updatedAt: 0 };
function logError(src, type, msg, extra, force) {
  try {
    const e = { ts: Date.now(), src: src || 'server', type: type || 'error', msg: String((msg && msg.message) || msg || '').slice(0, 600), extra: extra || null };
    ERRLOG.push(e); if (ERRLOG.length > ERR_MAX) ERRLOG.splice(0, ERRLOG.length - ERR_MAX);
    if (errorsCol) errorsCol.insertOne({ ts: e.ts, at: new Date(e.ts), src: e.src, type: e.type, msg: e.msg, extra: e.extra }).catch(() => {});
    adminAlert(e, force);
  } catch (_) {}
}
// 📡 운영 경보: API 소진·연속 실패처럼 '조용히 처리되던' 장애를 관리자 폰으로 알림.
// 2분 글로벌 쓰로틀을 우회(force)하는 대신, 경보 종류별 쿨다운으로 스팸을 막는다.
const _opAlertAt = new Map();   // key -> 마지막 발송 ts
function opAlert(key, body, gapMs) {
  try {
    const now = Date.now();
    if (now - (_opAlertAt.get(key) || 0) < (gapMs || 1800000)) return;   // 기본 30분 쿨다운
    _opAlertAt.set(key, now);
    logError('api', key, body, { op: true }, true);   // 오류 로그에도 남기고 + 폰 알림 강제 발송
  } catch (_) {}
}
const _alertDedup = new Map();   // 'src/type' -> 마지막 폰알림 발송 ts (동일 유형 반복 억제)
function inQuietHours() {   // 야간(KST 0~8시) = 폰 알림 억제 시간대. 로그에는 계속 쌓임.
  const h = (new Date().getUTCHours() + 9) % 24;
  return h >= 0 && h < 8;
}
function adminAlert(e, force) {
  try {
    if (typeof PUSH_ON === 'undefined' || !PUSH_ON || !adminSubs.size) return;
    const isTest = e && e.src === 'admin' && e.type === 'test';   // 관리자 '테스트 알림' 버튼은 항상 발송
    if (!isTest) {
      if (CFG.alertsOff) return;                       // 🔕 관리자페이지에서 알림 완전 OFF
      if (e && e.src === 'client') return;             // 브라우저(사용자) JS 에러는 폰 알림 X — 너무 잦음. 로그만.
      if (inQuietHours() && !CFG.alertsNight) return;  // 🌙 야간 억제(기본 ON). 에러는 로그에 남아 아침에 확인 가능.
      const now = Date.now();
      const sig = (e && (e.src + '/' + e.type)) || 'x';
      if (now - (_alertDedup.get(sig) || 0) < 3600000) return;   // 동일 유형은 60분에 한 번만
      if (!force && now - _lastErrPush < 120000) return;         // 전체 최소 간격 2분
      _alertDedup.set(sig, now);
      _lastErrPush = now;
    }
    const title = isTest ? '🔔 LIVE UP 테스트' : (e && e.src === 'api') ? '📡 LIVE UP 데이터 경보' : '⚠️ LIVE UP 오류 감지';
    const payload = JSON.stringify({ title, body: `[${e.src}/${e.type}] ${e.msg}`.slice(0, 140), admin: true, url: '/admin' });
    for (const [ep, sub] of adminSubs) {
      webpush.sendNotification(sub, payload).catch(err => { if (err && (err.statusCode === 404 || err.statusCode === 410)) { adminSubs.delete(ep); if (adminSubsCol) adminSubsCol.deleteOne({ endpoint: ep }).catch(() => {}); } });
    }
  } catch (_) {}
}
// ⚠️ 복구 불가능한 프로세스 오류(uncaughtException)는 상태가 불확정 → 로그 남기고 '깨끗하게 재시작'
//    (요청별 오류는 각 라우트의 try/catch에서 처리됨. 여기는 그 바깥에서 샌 '프로세스 레벨' 오류만 도달)
//    unhandledRejection은 대부분 요청-스코프라 로그만 남기고 계속 실행.
let _shuttingDown = false;
function gracefulExit(code, reason) {
  if (_shuttingDown) return; _shuttingDown = true;
  try { if (typeof _gncFlushSync === 'function') _gncFlushSync(); } catch (_) {}   // v748: 뉴스 마지막 성공 결과 저장
  try { if (typeof _nlgFlushSync === 'function') _nlgFlushSync(); } catch (_) {}   // v750: 구역별 마지막 성공 기사
  logError('server', 'shutdown', reason || 'graceful', {}, true);
  try { wss && wss.clients && wss.clients.forEach(c => { try { c.close(1012, 'restart'); } catch (_) {} }); } catch (_) {}
  try { server.close(() => process.exit(code)); } catch (_) { process.exit(code); }
  setTimeout(() => process.exit(code), 3000).unref?.();   // 드레인 타임아웃
}
process.on('uncaughtException', (e) => {
  logError('server', 'uncaughtException', e, { stack: String((e && e.stack) || '').slice(0, 400) }, true);
  opAlert('server-fatal', `치명 오류(uncaughtException) — 프로세스 재시작: ${String((e && e.message) || e).slice(0, 100)}`, 300000);
  gracefulExit(1, 'uncaughtException');   // 재시작은 플랫폼(Render)이 담당
});
process.on('unhandledRejection', (e) => { logError('server', 'unhandledRejection', e, { stack: String((e && e.stack) || '').slice(0, 400) }); });
// Render 배포/재시작 시 SIGTERM → 안전 종료(연결 드레인)
process.on('SIGTERM', () => gracefulExit(0, 'SIGTERM'));
process.on('SIGINT', () => gracefulExit(0, 'SIGINT'));

function maskKey(k) {
  k = String(k || '');
  if (k.startsWith('u:')) return '회원';
  if (k.startsWith('d:')) return '기기·' + k.slice(2, 8);
  if (k.startsWith('ip:')) { const p = k.slice(3).split('.'); return 'IP ' + (p[0] || '') + '.' + (p[1] || '') + '.*.*'; }
  return k.slice(0, 12);
}
function recordVisitor(key, name, ip, cc, type, now) {
  if (!key) return;
  let v = VISITORS.get(key);
  if (!v) { v = { key, name: name || '', count: 0, first: now, last: now, ip, cc }; VISITORS.set(key, v); }
  v.last = now; if (name) v.name = name; if (ip) v.ip = ip; if (cc) v.cc = cc;
  if (type === 'visit') {
    v.count = (v.count || 0) + 1;
    if (!visitorsCol) v.pend = (v.pend || 0) + 1;   // v695: DB 미연결 중 방문 — 연결되면 DB에 합산
    if (visitorsCol) visitorsCol.updateOne({ key }, { $inc: { count: 1 }, $set: { name: v.name, ip, cc, last: now }, $setOnInsert: { first: now } }, { upsert: true }).catch(() => {});
  } else if (visitorsCol) {
    visitorsCol.updateOne({ key }, { $set: { last: now } }).catch(() => {});
  }
}
function clientIP(req) {
  const xf = (req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  let ip = xf || req.ip || (req.socket && req.socket.remoteAddress) || '';
  return ip.replace(/^::ffff:/, '');   // IPv4-mapped 정리
}
// IP → 국가코드 (오프라인 GeoIP + 캐시)
const geoCache = new Map();   // ip -> countryCode
function isPrivateIP(ip) { return !ip || /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1|fc|fd|fe80|localhost)/i.test(ip); }
async function geoCountry(ip) {
  if (isPrivateIP(ip)) return '';
  if (geoCache.has(ip)) return geoCache.get(ip);
  let cc = '';
  try { const g = await geoip.lookup(ip); cc = (g && g.country) || ''; } catch (e) { cc = ''; }
  geoCache.set(ip, cc);
  if (geoCache.size > 20000) geoCache.delete(geoCache.keys().next().value);
  return cc;
}
// KST(한국시간) 기준 날짜/시(요약 집계용)
function kstParts(ts) { const d = new Date(ts + 9 * 3600000); return { day: d.toISOString().slice(0, 10), hour: d.getUTCHours() }; }
function fieldSafe(s) { return String(s || '(기타)').replace(/[.$]/g, '_').slice(0, 40); }
// 일별 요약 업데이트(영구 보관) — 방문/클릭/시간대/버튼별/순IP
async function aggregateDaily(ev) {
  if (!statsCol) return;
  const { day, hour } = kstParts(ev.ts);
  const inc = {};
  if (ev.t === 'visit') { inc['visits'] = 1; inc['hours.' + hour] = 1; if (ev.cc) inc['countries.' + ev.cc] = 1; }
  else if (ev.t === 'click') { inc['clicks'] = 1; inc['buttons.' + fieldSafe(ev.n)] = 1; }
  const op = { $inc: inc, $set: { day, lastTs: ev.ts } };
  if (ev.t === 'visit' && ev.ip) op.$addToSet = { ips: ev.ip };
  try { await statsCol.updateOne({ _id: day }, op, { upsert: true }); } catch (e) {}
}
function pushEvent(ev) {
  EVENTS.push(ev);
  if (EVENTS.length > EVENTS_MAX) EVENTS.splice(0, EVENTS.length - EVENTS_MAX);
  if (eventsCol) { ev._db = 1; eventsCol.insertOne(ev).catch(_idxErr); }
  aggregateDaily(ev);   // 요약은 영구 보관(용량 최소)
}

// ============================================================
//  🔐 구글 로그인 (Google Identity Services · ID토큰 서버검증)
//  · Google Cloud에서 OAuth 웹 클라이언트ID 발급 → 환경변수 GOOGLE_CLIENT_ID 에 넣기
//  · 클라이언트ID는 공개값이라 노출돼도 안전 (시크릿 아님)
// ============================================================
const GOOGLE_CLIENT_ID = (process.env.GOOGLE_CLIENT_ID || '').trim();
const USERS = new Map(); // sub -> {id,email,name,picture,first,last,token}
const TOKENS = new Map(); // 로그인 토큰 -> sub (API 인증용)

function genToken() { return crypto.randomBytes(24).toString('hex'); }
function userFromReq(req) { const tk = req.get('x-user-token') || (req.body && req.body.token) || ''; const sub = TOKENS.get(String(tk)); return sub ? USERS.get(sub) : null; }

// ============================================================
//  🗄️ MongoDB (선택) — 회원 영구 저장. MONGODB_URI 없으면 메모리 모드로 동작.
//     Render 환경변수: MONGODB_URI = mongodb+srv://... (MongoDB Atlas 무료 M0)
// ============================================================
const MONGODB_URI = (process.env.MONGODB_URI || process.env.DATABASE_URL || '').trim();
let usersCol = null;   // 연결되면 회원 컬렉션, 아니면 null(메모리 모드)
/* v699: Atlas 무료(M0) 512MB 용량 초과 시 '쓰기 차단'(읽기는 가능). 종전: 시작 시 인덱스 생성(쓰기)이 실패해 DB 전체를 못 쓰고 메모리 모드로 떨어짐
   → 인덱스 실패는 무시하고 읽기는 계속(회원·방문자·푸시 구독 로드), 용량 초과 상태를 관리자에 표시하고 정리 도구 제공. */
let _dbQuotaFull = 0, _dbRef = null;
/* v700: 관리자 설정 보존 — 저장소에서 기존 설정을 실제로 읽은 뒤에만 저장 허용(읽기 실패·미연결 상태의 기본값이 DB 설정을 덮어쓰지 않게).
   저장은 기다렸다가 다시 읽어 값이 일치하는지 확인하고 결과(saved)를 그대로 응답. */
let _cfgLoaded = false, _cfgLoadErr = '', _cfgLoadedAt = 0;
function cfgGuard(res) {
  if (configCol && _cfgLoaded) return true;
  res.status(503).json({ ok: false, error: 'config-not-loaded', msg: !configCol ? '저장소(DB)에 연결되지 않아 기존 설정을 읽지 못했습니다. 기존 설정 보호를 위해 저장을 막았습니다.' : ('기존 설정을 읽지 못해 저장을 막았습니다: ' + _cfgLoadErr), db: dbStatus() });
  return false;
}
async function cfgSave(set) {
  try {
    _cfgGen++;   // v702: 저장 세대 증가(진행 중인 읽기가 이 저장 전 값으로 덮지 못하게)
    await configCol.updateOne({ _id: 'main' }, { $set: set }, { upsert: true });
    _markWrite(true);
    let d; try { d = await configCol.findOne({ _id: 'main' }, { maxTimeMS: 8000 }); } catch (e2) { return { saved: false, error: '저장 후 다시 읽기 실패: ' + _dbSanitize(e2 && e2.message) }; }
    const bad = Object.keys(set).filter(k => JSON.stringify(d && d[k]) !== JSON.stringify(set[k]));
    return { saved: !bad.length, mismatch: bad.length ? bad : undefined };
  } catch (e) { _markWrite(false, e); return { saved: false, error: _dbSanitize(e && e.message) }; }
}
function _isQuotaErr(e) { return /space quota|over your space|Writes are blocked/i.test(String((e && (e.errmsg || e.message)) || e || '')); }
function _idxErr(e) { if (_isQuotaErr(e)) { _dbQuotaFull = Date.now(); _dbWrite = { state: 'blocked', at: Date.now(), err: _dbSanitize(e && (e.errmsg || e.message)) }; } }
let _dbTries = 0, _dbLastErr = '', _dbLastErrAt = 0, _dbNextAt = 0, _dbConnectedAt = 0;
/* v695: 관리자에 DB 상태를 그대로 보여줌(왜 메모리 모드인지). 접속 문자열·계정 정보는 지움. */
function _dbSanitize(m) { return String(m || '').replace(/mongodb(\+srv)?:\/\/[^\s]+/ig, 'mongodb://***').replace(/(user|pass(word)?|auth)[=:][^\s&]+/ig, '$1=***').slice(0, 300); }
function dbStatus() { return { connected: !!usersCol, read: _cfgState, write: _dbWrite.state, writeErr: _dbWrite.err || undefined, writeCheckedAt: _dbWrite.at || null, quotaFull: !!_dbQuotaFull, cfgLoaded: _cfgLoaded, cfgLoadErr: _cfgLoadErr || undefined, cfgLoadedAt: _cfgLoadedAt || null, uriSet: !!MONGODB_URI, tries: _dbTries, lastErr: _dbLastErr, lastErrAt: _dbLastErrAt || null, nextRetryAt: (!usersCol && _dbNextAt) ? _dbNextAt : null, connectedAt: _dbConnectedAt || null }; }
/* v701: 관리자 설정 읽기를 시작 시 '쓰기'(인덱스 생성·로그 기록 등)와 분리.
   상태: loaded(문서 읽음) · empty(정상 조회, 저장된 설정 없음) · failed(조회 오류) · timeout(시간 초과). loaded/empty 일 때만 저장 허용. */
let _cfgState = 'not-read';
/* v702 (추가보완 2차 A3): 설정 읽기 순서 보호 — 읽기마다 번호(_cfgReadSeq), 저장마다 세대(_cfgGen).
   ① 더 나중에 시작한 읽기가 있으면 앞선 읽기의 늦은 결과는 버림 ② 읽기 시작 후 저장이 일어났으면 그 읽기 결과(저장 전 값)로 메모리 설정을 덮지 않음
   ③ 시간초과 뒤 늦게 도착한 응답은 이미 버려짐(Promise.race) — 상태도 바꾸지 않음. */
let _cfgReadSeq = 0, _cfgGen = 0;
async function _loadConfigDoc() {
  if (!configCol) { _cfgState = 'not-read'; return null; }
  let c = null; const mySeq = ++_cfgReadSeq, genAtStart = _cfgGen;
  try {
    c = await Promise.race([configCol.findOne({ _id: 'main' }, { maxTimeMS: 8000 }), new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('config read timeout'), { _timeout: 1 })), 10000))]);
    if (mySeq !== _cfgReadSeq) { console.log('[DB] 오래된 설정 읽기 결과 폐기(seq ' + mySeq + ' < ' + _cfgReadSeq + ')'); return null; }
    if (genAtStart !== _cfgGen) { console.log('[DB] 읽는 동안 설정이 저장됨 → 읽은 값(저장 전)으로 덮지 않음'); _cfgLoaded = true; _cfgLoadedAt = Date.now(); _cfgLoadErr = ''; _cfgState = 'loaded'; return null; }
    _cfgLoaded = true; _cfgLoadedAt = Date.now(); _cfgLoadErr = ''; _cfgState = c ? 'loaded' : 'empty';
  } catch (e) {
    if (mySeq !== _cfgReadSeq || _cfgLoaded) return null;   // v702: 더 새 읽기가 있거나 이미 읽은 상태면 실패로 되돌리지 않음
    _cfgLoaded = false; _cfgLoadErr = _dbSanitize(e && e.message); _cfgState = (e && e._timeout) ? 'timeout' : 'failed';
    console.error('[DB] 설정 읽기 실패(저장 차단):', _cfgLoadErr);
    setTimeout(() => { if (!_cfgLoaded) _loadConfigDoc().catch(() => {}); }, 30000);   // 읽기만 다시 시도(쓰기 없음)
    return null;
  }
      if (c) { CFG.flags = c.flags || {}; CFG.maint = c.maint || ''; CFG.bskSrc = c.bskSrc || 'thesports'; CFG.ftbSrc = c.ftbSrc || 'thesports'; CFG.volSrc = c.volSrc || 'thesports'; CFG.bsbSrc = c.bsbSrc || 'thesports'; CFG.alertsOff = !!c.alertsOff; CFG.alertsNight = !!c.alertsNight; CFG.bigPin = c.bigPin || ''; CFG.starTeamIds = c.starTeamIds || ''; CFG.ytChannels = Array.isArray(c.ytChannels) ? c.ytChannels : []; CFG.updatedAt = c.updatedAt || 0;
    // 🎥 트래커 URL(72시간마다 갱신) 복원 — 관리자가 저장한 값이 하드코딩 기본값을 덮어씀(재배포 불필요)
    if (c.tracker) { ['football', 'basketball', 'volleyball', 'baseball', 'hockey', 'lol', 'dota2', 'csgo'].forEach(s => { if (typeof c.tracker[s] === 'string' && c.tracker[s] && !TRACKER_RETIRED_PROFILES.some(p => c.tracker[s].indexOf(p) >= 0)) TRACKER_URLS[s] = c.tracker[s]; });   /* v695: 종료된 이전 profile 이 DB에 저장돼 있으면 복원하지 않음 */ console.log('[DB] 트래커 URL 복원'); }
    if (Array.isArray(c.trackerOddsOk)) TRACKER_ODDS_OK = new Set(c.trackerOddsOk.map(x => String(x).toLowerCase()));   // v693
    if (Array.isArray(c.trackerOff) && process.env.TRACKER_OFF == null) TRACKER_OFF = new Set(c.trackerOff.map(x => String(x).toLowerCase()).filter(x => !(c.tracker && typeof c.tracker[x] === 'string' && TRACKER_RETIRED_PROFILES.some(p => c.tracker[x].indexOf(p) >= 0)) && !(x === 'hockey' && !c.trackerOffV695)));   // v690 / v695: 이전 profile 때문에 꺼둔 종목은 복원하지 않음
  }
  return c;
}
/* v701: 실제 쓰기 가능 여부(연결과 별개). 시작 시 작은 확인 기록 1건(config._probe 덮어쓰기)으로 판정 — 용량 초과면 blocked. */
let _dbWrite = { state: 'unknown', at: 0, err: '' };
function _markWrite(ok, e) { _dbWrite = { state: ok ? 'ok' : (_isQuotaErr(e) ? 'blocked' : 'failed'), at: Date.now(), err: ok ? '' : _dbSanitize(e && e.message) }; if (ok) _dbQuotaFull = 0; else if (_isQuotaErr(e)) _dbQuotaFull = Date.now(); }
async function _probeWrite() { if (!configCol) return; try { await configCol.updateOne({ _id: '_probe' }, { $set: { at: Date.now() } }, { upsert: true }); _markWrite(true); } catch (e) { _markWrite(false, e); } }
async function initDB() {
  if (!MONGODB_URI) { console.log('[DB] MONGODB_URI 미설정 — 메모리 모드(재시작 시 회원 초기화)'); return; }
  if (usersCol) return;   // 이미 연결됨
  try {
    const client = new MongoClient(MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
    await client.connect();
    const db = client.db(process.env.MONGODB_DB || 'liveup');
    _dbRef = db;   // v699: 관리자 용량 확인·정리용
    configCol = db.collection('config');
    await _loadConfigDoc();          // v701: 설정을 먼저 읽음 — 이후 쓰기(인덱스·로그)가 실패해도 설정은 이미 반영
    _probeWrite().catch(() => {});   // v701: 실제 쓰기 가능 여부 확인(읽기와 분리)
    usersCol = db.collection('users');
    await usersCol.createIndex({ id: 1 }, { unique: true }).catch(_idxErr);
    // 📊 접속 추적 — 원본은 최근 90일만(TTL 자동정리), 일별 요약은 영구 보관
    eventsCol = db.collection('events');
    statsCol = db.collection('stats_daily');
    try {
      await eventsCol.createIndex({ ts: 1 }).catch(_idxErr);
      await eventsCol.createIndex({ at: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 90 }).catch(_idxErr);   // 원본 90일 후 자동삭제
      const _memEv = EVENTS.filter(e => !e._db);   // v695: 메모리 모드 중 쌓인 이벤트 — DB에 저장 후 합침
      if (_memEv.length) { _memEv.forEach(e => { e._db = 1; }); await eventsCol.insertMany(_memEv.map(e => Object.assign({}, e)), { ordered: false }).catch(() => {}); }
      const recent = await eventsCol.find({}).sort({ ts: -1 }).limit(EVENTS_MAX).toArray();
      EVENTS.length = 0; recent.reverse().forEach(e => { e._db = 1; EVENTS.push(e); });
      console.log(`[DB] 접속 원본 ${recent.length}건 로드 · 일별요약 영구보관`);
    } catch (e) { console.error('[DB] events 초기화 실패:', e.message); }
    // 👥 재방문자 컬렉션
    visitorsCol = db.collection('visitors');
    try {
      await visitorsCol.createIndex({ key: 1 }, { unique: true }).catch(_idxErr);
      await visitorsCol.createIndex({ last: -1 }).catch(_idxErr);
      const vs = await visitorsCol.find({}).sort({ last: -1 }).limit(8000).toArray();
      vs.forEach(v => { const m = VISITORS.get(v.key); VISITORS.set(v.key, { key: v.key, name: (m && m.name) || v.name || '', count: (v.count || 0) + ((m && m.pend) || 0), first: Math.min(v.first || Infinity, (m && m.first) || Infinity) || 0, last: Math.max(v.last || 0, (m && m.last) || 0), ip: (m && m.ip) || v.ip || '', cc: (m && m.cc) || v.cc || '', bye: m && m.bye, admin: m && m.admin, pend: (m && m.pend) || 0 }); });
      // v695: 메모리 모드 중 방문 기록(pend) DB에 합산 저장 — 재시작해도 방문 수가 사라지지 않게
      for (const m of VISITORS.values()) { if (m.pend) { const n = m.pend; m.pend = 0; visitorsCol.updateOne({ key: m.key }, { $inc: { count: n }, $set: { name: m.name || '', ip: m.ip || '', cc: m.cc || '', last: m.last || Date.now() }, $setOnInsert: { first: m.first || Date.now() } }, { upsert: true }).catch(() => {}); } }
      console.log(`[DB] 방문자 ${vs.length}명 로드`);
    } catch (e) { console.error('[DB] visitors 초기화 실패:', e.message); }
    // 🔔 웹푸시 구독 — 재시작·재배포 후에도 알림이 계속 오도록 DB에 영구 저장
    subsCol = db.collection('push_subs');
    try {
      await subsCol.createIndex({ endpoint: 1 }, { unique: true }).catch(_idxErr);
      const allSubs = await subsCol.find({}).toArray();
      for (const s of allSubs) { if (s.endpoint && s.sub) subs.set(s.endpoint, { sub: s.sub, fav: s.fav || [], favGames: pushNormFavGames((s.favGames || []).map(x => (x && x.sport) ? x.sport + ':' + x.id : x)), prefs: s.prefs || {}, lang: s.lang || 'en' }); }
      console.log(`[DB] 푸시 구독 ${allSubs.length}건 로드`);
    } catch (e) { console.error('[DB] push_subs 초기화 실패:', e.message); }
    // 🛠️ 운영: 에러로그·기능토글·관리자알림 컬렉션
    try {
      errorsCol = db.collection('errors'); await errorsCol.createIndex({ ts: -1 }).catch(() => {}).catch(_idxErr);
      _gnGuardLoadDb().catch(() => {});
      _vbKeepLoadDb().catch(() => {});   // v754: 배구 최신 뉴스 마지막 정상 첫 페이지 복원(재배포 후)
      _nlgLoadDb().catch(() => {});   // v750: 구역별 마지막 성공 기사 복원(재배포 후)
      _nmLoadDb().catch(() => {});   // v710: 뉴스 원문 주소·대표 이미지 복원   // v688: 뉴스 Google 보호 상태 복원(재시작 후에도 대기 유지)
      // v701: 설정 읽기는 연결 직후 _loadConfigDoc() 에서 먼저 수행(시작 시 쓰기 성공과 무관)
      // 📡 직전 접속수 복원 — 10분 이내에 저장된 값만 바닥값으로 사용(오래된 값은 무시)
      try { const pdoc = await configCol.findOne({ _id: 'presence' }); if (pdoc && pdoc.n > 0 && (Date.now() - (pdoc.at || 0) < 10 * 60 * 1000)) { _presenceFloor = pdoc.n; console.log(`[DB] 접속수 바닥값 복원: ${_presenceFloor}`); } } catch (_) {}
      adminSubsCol = db.collection('admin_subs');
      const asList = await adminSubsCol.find({}).toArray();
      for (const s of asList) { if (s.endpoint && s.sub) adminSubs.set(s.endpoint, s.sub); }
      console.log(`[DB] 운영 config/에러/관리자알림 로드 (관리자구독 ${asList.length})`);
      // 🎬 하이라이트 로드
      try { highlightsCol = db.collection('highlights'); await highlightsCol.createIndex({ key: 1 }, { unique: true }).catch(() => {}).catch(_idxErr); const hls = await highlightsCol.find({}).toArray(); for (const h of hls) { if (h.key) HIGHLIGHTS.set(h.key, h); } console.log(`[DB] 하이라이트 ${hls.length}건 로드`); } catch (e) { console.error('[DB] highlights 로드 실패:', e.message); }
      // 🎬 하이라이트 자동탐색: 검수 대기 큐 + 제외(오연결 재등록 방지) 로드
      try { hlQueueCol = db.collection('hl_queue'); await hlQueueCol.createIndex({ key: 1 }, { unique: true }).catch(() => {}).catch(_idxErr); const qs = await hlQueueCol.find({}).toArray(); for (const q of qs) { if (q.key) HL_QUEUE.set(q.key, q); } hlExcludeCol = db.collection('hl_exclude'); const ex = await hlExcludeCol.find({}).toArray(); for (const e of ex) { if (e._id) HL_EXCLUDE.add(e._id); } console.log(`[DB] 하이라이트 큐 ${qs.length}건 · 제외 ${ex.length}건 로드`); } catch (e) { console.error('[DB] hl 큐/제외 로드 실패:', e.message); }
      // 🗄️ 농구 종료경기 박스/흐름 스냅샷 영속 저장(서버 재시작 후에도 유지). 48h TTL 자동정리.
      try { bskSnapCol = db.collection('bsk_snap'); await bskSnapCol.createIndex({ at: 1 }, { expireAfterSeconds: 172800 }).catch(() => {}).catch(_idxErr); const cnt = await bskSnapCol.estimatedDocumentCount().catch(() => 0); console.log(`[DB] 농구 스냅샷 컬렉션 준비(보존 ${cnt}건)`); } catch (e) { console.error('[DB] bsk_snap 초기화 실패:', e.message); }
      try { fbPStatsCol = db.collection('fb_pstats'); await fbPStatsCol.createIndex({ at: 1 }, { expireAfterSeconds: 259200 }).catch(() => {}).catch(_idxErr); const docs = await fbPStatsCol.find({}).limit(5000).toArray().catch(() => []); for (const d of docs) { if (d._id && d.ps) _fbPStats.set(d._id, { ps: d.ps, t: d.at ? +new Date(d.at) : Date.now() }); } console.log(`[DB] 축구 선수스탯 캐시 로드 ${docs.length}건`); } catch (e) { console.error('[DB] fb_pstats 초기화 실패:', e.message); }
      // 🌐 TheSports 한국어 번역(팀/리그) 영속 캐시 — 재시작 후에도 유지, 24h마다 갱신
      try { langCol = db.collection('ts_lang'); for (const sp of Object.keys(TS_LANG_SPORTS)) { const d = await langCol.findOne({ _id: sp }).catch(() => null); if (d && d.team) { const _ct = _koMapClean(d.team), _cc = _koMapClean(d.comp || {}); TS_LANG[sp] = tsKoFix(sp, { team: _ct.map, comp: _cc.map, at: d.at || 0, loading: false }); if (_ct.drop || _cc.drop) console.log(`[lang] ${sp} 저장된 번역 중 잘못된 값 제외: 팀 ${_ct.drop} · 리그 ${_cc.drop}`); } } console.log('[DB] TheSports 한국어 번역 캐시 로드'); } catch (e) { console.error('[DB] ts_lang 초기화 실패:', e.message); }
    } catch (e) { console.error('[DB] 운영 컬렉션 초기화 실패:', e.message); }
    const _memUsers = [...USERS.values()];   // v695: DB 연결 전(메모리 모드) 가입 회원 — 연결 후 DB에 저장
    const all = await usersCol.find({}).toArray();   // 기존 회원 메모리에 로드
    { const ids = new Set(all.map(u => u.id)); _memUsers.forEach(u => { if (u && u.id && !ids.has(u.id)) persistUser(u); }); }
    for (const u of all) {
      USERS.set(u.id, { id: u.id, email: u.email, name: u.name, picture: u.picture, verified: u.verified, first: u.first, last: u.last, token: u.token });
      if (u.token) TOKENS.set(u.token, u.id);   // 로그인 토큰 복원
    }
    console.log(`[DB] MongoDB 연결됨 · 회원 ${all.length}명 로드`);
    _dbConnectedAt = Date.now(); _dbLastErr = ''; _dbNextAt = 0;
  } catch (e) {
    usersCol = null; _dbTries++; _dbLastErr = _dbSanitize(e && e.message); _dbLastErrAt = Date.now();
    const wait = _dbTries <= 6 ? 15000 : 60000;   // v695: 처음엔 15초 간격으로 빨리 재시도
    _dbNextAt = Date.now() + wait;
    console.error(`[DB] 연결 실패(#${_dbTries}) → ${wait / 1000}초 후 자동 재시도:`, _dbLastErr);
    setTimeout(initDB, wait);   // IP 화이트리스트 추가 등으로 나중에 열리면 자동 연결
  }
}
initDB();
// 회원 1명 저장(업서트) — DB 있으면 영구 저장, 없으면 메모리만
function persistUser(rec) {
  if (!usersCol || !rec || !rec.id) return;
  usersCol.updateOne({ id: rec.id }, { $set: rec }, { upsert: true }).catch(e => { _idxErr(e); console.error('[DB] upsert 실패:', e.message); });
}
// ✉️ 회원가입 안내 메일 발송 (Google Workspace SMTP · @liveup.fans)
//   Render 환경변수: SMTP_USER=noreply@liveup.fans, SMTP_PASS=<Workspace 앱 비밀번호>
const SMTP_USER = (process.env.SMTP_USER || '').trim();
const SMTP_PASS = (process.env.SMTP_PASS || '').trim();
const MAIL_FROM = (process.env.MAIL_FROM || `LIVE UP <${SMTP_USER || 'noreply@liveup.fans'}>`).trim();
let mailer = null;
if (SMTP_USER && SMTP_PASS) {
  try { mailer = nodemailer.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user: SMTP_USER, pass: SMTP_PASS } }); } catch (e) { mailer = null; }
}
async function sendWelcomeMail(to, name) {
  if (!mailer || !to) return;
  const html = `<div style="max-width:520px;margin:0 auto;font-family:Apple SD Gothic Neo,Arial,sans-serif;color:#1a2333">
    <div style="background:radial-gradient(120% 150% at 50% 0%,#1a2740,#0b0f16);border-radius:16px;padding:26px;text-align:center">
      <div style="font-size:26px;font-weight:900;font-style:italic;color:#f0c14e">LIVE<span style="color:#7fc7ff">UP</span></div>
      <div style="color:#c7d0dd;font-size:12px;margin-top:4px">REAL TIME, ALL THE TIME</div>
    </div>
    <div style="padding:22px 6px">
      <h2 style="margin:0 0 8px">${name || '회원'}님, 가입을 환영합니다 🎉</h2>
      <p style="color:#444;line-height:1.6;font-size:14px">LIVE UP에 오신 것을 환영해요! 이제 실시간 스코어·AI 코멘트·커뮤니티를 모두 이용하실 수 있어요.</p>
      <ul style="color:#444;font-size:14px;line-height:1.8;padding-left:18px">
        <li>⚡ KBO·NPB·MLB 실시간 스코어와 선수 기록</li>
        <li>🤖 AI 경기 코멘트 · 최근 전적·상대전적</li>
        <li>💬 경기별 실시간 채팅</li>
      </ul>
      <div style="text-align:center;margin:22px 0">
        <a href="https://liveup.fans" style="background:linear-gradient(135deg,#f6d67a,#e0a92e);color:#2a1e05;text-decoration:none;font-weight:800;padding:12px 26px;border-radius:12px;display:inline-block">지금 시작하기 ›</a>
      </div>
      <p style="color:#8b93a0;font-size:11px;line-height:1.5">본 메일은 회원가입 안내용으로 발송되었습니다. · LIVE UP · liveup.fans</p>
    </div>
  </div>`;
  try { await mailer.sendMail({ from: MAIL_FROM, to, subject: 'LIVE UP 가입을 환영합니다 🎉', html }); }
  catch (e) { console.error('welcome mail failed:', e.message); }
}
app.get('/api/config', (req, res) => res.json({ build: APP_VERSION, sportsOff: [...SPORTS_OFF], googleClientId: GOOGLE_CLIENT_ID, flags: CFG.flags || {}, maint: CFG.maint || '', bskSrc: CFG.bskSrc || 'auto', ftbSrc: CFG.ftbSrc || 'thesports', volSrc: CFG.volSrc || 'thesports', bigPin: CFG.bigPin || '', starTeamIds: CFG.starTeamIds || '' }));
app.post('/api/auth/google', async (req, res) => {
  const cred = req.body && req.body.credential;
  if (!GOOGLE_CLIENT_ID) return res.json({ ok: false, error: '서버에 GOOGLE_CLIENT_ID 미설정' });
  if (!cred) return res.json({ ok: false, error: 'no credential' });
  try {
    const r = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(cred));
    const info = await r.json();
    if (!info || info.error_description) return res.json({ ok: false, error: 'invalid token' });
    if (info.aud !== GOOGLE_CLIENT_ID) return res.json({ ok: false, error: 'audience mismatch' });
    if (!/accounts\.google\.com$/.test(String(info.iss || '').replace(/^https?:\/\//, ''))) return res.json({ ok: false, error: 'issuer mismatch' });
    if (info.exp && Number(info.exp) * 1000 < Date.now()) return res.json({ ok: false, error: 'expired' });
    const now = Date.now();
    const prev = USERS.get(info.sub);
    const user = { id: info.sub, email: info.email || '', name: info.name || (info.email || 'user').split('@')[0], picture: info.picture || '', verified: String(info.email_verified) === 'true' };
    const token = (prev && prev.token) || genToken();
    const rec = Object.assign({ first: prev ? prev.first : now }, user, { last: now, token });
    USERS.set(info.sub, rec);
    TOKENS.set(token, info.sub);
    persistUser(rec);   // 🗄️ DB에 영구 저장(있을 때)
    if (!prev) sendWelcomeMail(user.email, user.name);   // 첫 가입 시 환영 메일
    res.json({ ok: true, user, isNew: !prev, token });
  } catch (e) { res.json({ ok: false, error: String(e.message || e) }); }
});
app.get('/api/auth/count', (req, res) => res.json({ users: USERS.size }));

// 🗑️ 회원 탈퇴 — 토큰으로 본인 확인 후 실제 삭제(메모리 + DB)
app.post('/api/auth/delete', async (req, res) => {
  const token = (req.body && req.body.token) || (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  const sub = token && TOKENS.get(token);
  if (!sub) return res.json({ ok: false, error: '인증 필요(토큰 없음)' });
  const rec = USERS.get(sub);
  try {
    USERS.delete(sub);
    TOKENS.delete(token);
    if (usersCol) await usersCol.deleteOne({ id: sub });
    res.json({ ok: true });
  } catch (e) { res.json({ ok: false, error: String(e.message || e) }); }
});

// ============================================================
//  👑 관리자 (비밀번호 인증) — Render 환경변수 ADMIN_KEY 설정
//     /admin 페이지에서 비밀번호 입력 → 회원 목록·통계 확인
// ============================================================
const ADMIN_KEY = (process.env.ADMIN_KEY || '').trim();
function adminOK(req) {
  const k = req.get('x-admin-key') || (req.query && req.query.key) || (req.body && req.body.key) || '';
  return !!ADMIN_KEY && String(k) === ADMIN_KEY;
}
// 관리자 로그인 확인(비밀번호 검증만)
app.post('/api/admin/login', (req, res) => {
  if (!ADMIN_KEY) return res.json({ ok: false, error: '서버에 ADMIN_KEY 환경변수가 설정되지 않았습니다' });
  res.json({ ok: !!(req.body && String(req.body.key) === ADMIN_KEY) });
});
// 회원 통계
/* v699: DB 용량 확인·정리(관리자 전용). 정리는 '다시 만들어지는 캐시·로그'만 허용(회원·방문자·푸시구독·설정·하이라이트는 대상 아님).
   삭제는 관리자 화면에서 운영자가 확인창으로 직접 실행 — 서버가 자동으로 지우지 않음. */
const DB_CLEANABLE = {
  bsk_snap: { label: '농구 경기 흐름·박스 스냅샷(캐시, 경기 중 다시 쌓임)', mode: 'all' },
  fb_pstats: { label: '축구 선수 경기기록 캐시(다시 쌓임)', mode: 'all' },
  ts_lang: { label: 'TheSports 한국어 번역 캐시(24시간 내 다시 받음)', mode: 'all' },
  errors: { label: '서버 오류 로그', mode: 'all' },
  hl_exclude: { label: '하이라이트 자동탐색 제외 목록', mode: 'none' },
  events: { label: '접속·클릭 원본 로그(일별 요약은 stats_daily에 보존)', mode: 'olderThan' }
};
app.get('/api/admin/db/usage', async (req, res) => {
  if (!adminOK(req)) return res.status(401).json({ ok: false, error: 'unauthorized' });
  res.set('Cache-Control', 'no-store');
  if (!_dbRef) return res.json({ ok: false, db: dbStatus(), reason: 'not-connected' });
  const out = []; let total = 0;
  try {
    const cols = await _dbRef.listCollections({}, { nameOnly: true }).toArray();
    for (const c of cols) {
      const row = { name: c.name, count: null, sizeMB: null, storageMB: null, cleanable: DB_CLEANABLE[c.name] && DB_CLEANABLE[c.name].mode !== 'none' ? DB_CLEANABLE[c.name] : null };
      try { row.count = await _dbRef.collection(c.name).estimatedDocumentCount(); } catch (e) {}
      try { const st = await _dbRef.collection(c.name).aggregate([{ $collStats: { storageStats: {} } }]).toArray(); const ss = st[0] && st[0].storageStats; if (ss) { row.sizeMB = +((ss.size || 0) / 1048576).toFixed(1); row.storageMB = +(((ss.storageSize || 0) + (ss.totalIndexSize || 0)) / 1048576).toFixed(1); total += row.storageMB; } } catch (e) {}
      out.push(row);
    }
  } catch (e) { return res.json({ ok: false, error: String((e && e.message) || e).slice(0, 200), db: dbStatus() }); }
  out.sort((a, b) => (b.storageMB || 0) - (a.storageMB || 0));
  res.json({ ok: true, db: dbStatus(), totalMB: +total.toFixed(1), limitMB: 512, collections: out });
});
app.post('/api/admin/db/cleanup', express.json(), async (req, res) => {
  if (!adminOK(req)) return res.status(401).json({ ok: false, error: 'unauthorized' });
  const name = String((req.body && req.body.coll) || ''); const cfg = DB_CLEANABLE[name];
  if (!cfg || cfg.mode === 'none') return res.status(400).json({ ok: false, error: 'not-cleanable' });
  if (!_dbRef) return res.json({ ok: false, error: 'not-connected' });
  if (!(req.body && req.body.confirm === name)) return res.status(400).json({ ok: false, error: 'confirm-required' });   // 운영자 확인(컬렉션 이름 일치)
  try {
    let r;
    if (cfg.mode === 'olderThan') { const days = Math.max(7, Math.min(365, +(req.body.days || 30))); r = await _dbRef.collection(name).deleteMany({ ts: { $lt: Date.now() - days * 864e5 } }); }
    else r = await _dbRef.collection(name).deleteMany({});
    console.log(`[DB] 관리자 정리: ${name} ${r.deletedCount}건 삭제`);
    if (_dbQuotaFull) _dbQuotaFull = 0;   // 다음 쓰기 실패 시 다시 표시
    res.json({ ok: true, coll: name, deleted: r.deletedCount });
  } catch (e) { res.json({ ok: false, error: String((e && e.message) || e).slice(0, 200) }); }
});
app.get('/api/admin/stats', (req, res) => {
  if (!adminOK(req)) return res.status(401).json({ ok: false, error: 'unauthorized' });
  const now = Date.now();
  const t0 = new Date(); t0.setHours(0, 0, 0, 0);
  const todayStart = t0.getTime(), weekAgo = now - 7 * 86400000;
  const arr = [...USERS.values()];
  res.json({
    ok: true,
    total: arr.length,
    todayNew: arr.filter(u => (u.first || 0) >= todayStart).length,
    weekNew: arr.filter(u => (u.first || 0) >= weekAgo).length,
    online: liveVisitorCount().n, onlineAdmin: liveVisitorCount().adm, onlineSocket: totalOnline(),   // v695: 실제 화면 접속 기기 수(관리자 포함)
    persist: !!usersCol, db: dbStatus()
  });
});
// 회원 목록(최신 가입순)
app.get('/api/admin/users', (req, res) => {
  if (!adminOK(req)) return res.status(401).json({ ok: false, error: 'unauthorized' });
  const list = [...USERS.values()]
    .sort((a, b) => (b.first || 0) - (a.first || 0))
    .map(u => ({ name: u.name, email: u.email, picture: u.picture, verified: u.verified, first: u.first, last: u.last }));
  res.json({ ok: true, count: list.length, persist: !!usersCol, users: list });
});

// 📊 접속/클릭 수집 (공개) — 클라이언트가 방문·버튼클릭 전송
app.post('/api/track', async (req, res) => {
  try {
    const b = req.body || {};
    const type = String(b.t || 'visit').slice(0, 12);           // 'visit' | 'click'
    const name = String(b.n || '').slice(0, 60);                // 버튼/탭 라벨
    const page = String(b.p || '').slice(0, 60);
    const lang = String(b.l || '').slice(0, 6);
    const u = userFromReq(req);
    const now = Date.now();
    const ip = clientIP(req);
    const cc = await geoCountry(ip);                            // 국가코드(오프라인)
    // 👥 재방문자 기록: 회원=uid, 비회원=기기 vid, 없으면 IP 기준
    const vid = String(b.vid || '').slice(0, 40);
    const isAdm = !!b.adm && adminOK(req);   // v695: 관리자 화면 접속(관리자 키 확인된 경우만 표시)
    const vkey = isAdm ? ('adm:' + (vid || ip)) : ((u && u.id) ? ('u:' + u.id) : (vid ? ('d:' + vid) : ('ip:' + ip)));
    if (type === 'bye') { const bv = VISITORS.get(vkey); if (bv) bv.bye = now; return res.json({ ok: true }); }   // v695: 화면 닫힘 → 즉시 접속 해제
    recordVisitor(vkey, isAdm ? '관리자' : (u ? u.name : ''), ip, cc, type, now);
    if (isAdm) { const av = VISITORS.get(vkey); if (av) av.admin = true; }
    if (type === 'ping') { return res.json({ ok: true }); }   // 하트비트는 이벤트버퍼에 안 쌓음
    pushEvent({
      ts: now, at: new Date(now), t: type, n: name, p: page, l: lang,
      ip, cc,
      ua: String(req.get('user-agent') || '').slice(0, 200),
      uid: u ? u.id : '', uname: u ? u.name : ''
    });
  } catch (e) {}
  res.json({ ok: true });
});

// 📊 관리자 접속자 추적 통계
app.get('/api/admin/analytics', async (req, res) => {
  if (!adminOK(req)) return res.status(401).json({ ok: false, error: 'unauthorized' });
  try {
  const now = Date.now();
  const t0 = new Date(); t0.setHours(0, 0, 0, 0);
  const todayStart = t0.getTime();
  const dayAgo = now - 24 * 3600000;
  const visits = EVENTS.filter(e => e.t === 'visit');
  const clicks = EVENTS.filter(e => e.t === 'click');
  let todayVisits = visits.filter(e => e.ts >= todayStart);
  let uniqIPToday = new Set(todayVisits.map(e => e.ip)).size;
  // 시간대별(최근 24시간) 방문 수 — 메모리(롤링)
  const byHour = [];
  for (let h = 23; h >= 0; h--) {
    const start = now - (h + 1) * 3600000, end = now - h * 3600000;
    const d = new Date(end);
    byHour.push({ label: String(d.getHours()).padStart(2, '0'), count: visits.filter(e => e.ts >= start && e.ts < end).length });
  }
  // 📊 영구 요약(stats_daily) 기반 — 전체 통계·클릭TOP·국가TOP·14일 추이
  let totalVisits, totalClicks, topClicks, topCountries = [], trend = [];
  if (statsCol) {
    try {
      // ⚡ ips 배열(대용량)은 제외하고 로드 → analytics 응답 빠르게(타임아웃·에러 방지)
      const docs = await statsCol.find({}, { projection: { ips: 0 } }).toArray();
      const todayKey = kstParts(now).day;
      let tv = 0, tc = 0; const bmap = {}, cmap = {};
      docs.forEach(d => {
        tv += d.visits || 0; tc += d.clicks || 0;
        const b = d.buttons || {}; for (const k in b) bmap[k] = (bmap[k] || 0) + b[k];
        const c = d.countries || {}; for (const k in c) cmap[k] = (cmap[k] || 0) + c[k];
      });
      totalVisits = tv; totalClicks = tc;
      topClicks = Object.entries(bmap).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count).slice(0, 20);
      topCountries = Object.entries(cmap).map(([cc, count]) => ({ cc, count })).sort((a, b) => b.count - a.count).slice(0, 12);
      const td = docs.find(d => d._id === todayKey);
      todayVisits = td ? (td.visits || 0) : 0;
      // 오늘 순방문 IP 수는 today 문서만 따로(가볍게) 조회
      try { const tdoc = await statsCol.findOne({ _id: todayKey }, { projection: { ips: 1 } }); uniqIPToday = tdoc && tdoc.ips ? tdoc.ips.length : 0; } catch { uniqIPToday = 0; }
      trend = docs.map(d => ({ day: d._id, visits: d.visits || 0 })).filter(x => x.day).sort((a, b) => a.day < b.day ? -1 : 1).slice(-14);
    } catch (e) { totalVisits = undefined; }
  }
  // 메모리 폴백 (DB 없을 때)
  if (totalVisits === undefined) {
    totalVisits = visits.length; totalClicks = clicks.length;
    todayVisits = visits.filter(e => e.ts >= todayStart).length;
    uniqIPToday = new Set(visits.filter(e => e.ts >= todayStart).map(e => e.ip)).size;
    const clickMap = {}; clicks.forEach(e => { const k = e.n || '(기타)'; clickMap[k] = (clickMap[k] || 0) + 1; });
    topClicks = Object.entries(clickMap).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count).slice(0, 20);
    const ccMap = {}; visits.forEach(e => { if (e.cc) ccMap[e.cc] = (ccMap[e.cc] || 0) + 1; });
    topCountries = Object.entries(ccMap).map(([cc, count]) => ({ cc, count })).sort((a, b) => b.count - a.count).slice(0, 12);
  }
  // 최근 접속/클릭 로그 (최신순 80건) — 국가 포함
  const recent = EVENTS.slice(-80).reverse().map(e => ({
    ts: e.ts, t: e.t, n: e.n, ip: e.ip, cc: e.cc || '', ua: e.ua, uname: e.uname, l: e.l, p: e.p
  }));
  // 👥 재방문자 통계 (총 접속중 / 재방문 접속중 / 방문자별 방문횟수)
  const nowT = Date.now();
  let onlineVisitors = 0, returningOnline = 0, returningTotal = 0;
  const vlist = [];
  for (const v of VISITORS.values()) {
    const act = (nowT - (v.last || 0)) <= ONLINE_WIN && !(v.bye && v.bye >= (v.last || 0));   // 최근 5분 활동
    const on = isLiveVisitor(v, nowT);                                                      // v695: 지금 화면을 열고 있음(70초 ping)
    const ret = (v.count || 0) >= 2;
    if (ret) returningTotal++;
    if (act) { onlineVisitors++; if (ret) returningOnline++; }
    vlist.push({ who: v.name || maskKey(v.key), count: v.count || 0, online: on, active: act, admin: !!v.admin, returning: ret, last: v.last || 0, cc: v.cc || '' });
  }
  vlist.sort((a, b) => (b.online - a.online) || (b.count - a.count) || (b.last - a.last));
  const visitors = vlist.slice(0, 80);
  res.json({
    ok: true,
    persist: !!statsCol,
    stored: EVENTS.length,
    online: liveVisitorCount().n, onlineAdmin: liveVisitorCount().adm, onlineSocket: totalOnline(), db: dbStatus(),   // v695: 화면 접속 기기 수(실시간)
    todayVisits, uniqIPToday,
    visits24h: visits.filter(e => e.ts >= dayAgo).length,
    totalVisits, totalClicks,
    onlineVisitors, returningOnline, returningTotal, uniqueVisitors: VISITORS.size,
    byHour, topClicks, topCountries, trend, recent, visitors
  });
  } catch (e) {
    // 어떤 이유로든 집계 실패해도 500(비JSON)이 아니라 JSON으로 안전 응답 → 관리자 "-"/에러 방지
    res.json({ ok: true, degraded: true, err: String((e && e.message) || e), stored: EVENTS.length, online: (typeof livePresence === 'function') ? livePresence() : 0, todayVisits: 0, uniqIPToday: 0, totalVisits: 0, totalClicks: 0, onlineVisitors: 0, returningOnline: 0, returningTotal: 0, uniqueVisitors: VISITORS.size, byHour: [], topClicks: [], topCountries: [], trend: [], recent: [], visitors: [] });
  }
});

// ============================================================
//  🛠️ 운영 관리자 API — 에러 모니터링 / 기능 토글 / 관리자 폰 알림 / 캐시
// ============================================================
// (공개 config는 위의 /api/config 에 병합됨 — flags/maint/bskSrc 포함)
// 클라이언트 JS 에러 수집 (window.onerror 등)
app.post('/api/clienterror', (req, res) => {
  const b = req.body || {};
  logError('client', String(b.type || 'js').slice(0, 30), b.msg, { url: String(b.url || '').slice(0, 200), line: b.line, ua: String(req.headers['user-agent'] || '').slice(0, 140) });
  res.json({ ok: true });
});
// 관리자: 에러 목록 / 비우기
app.get('/api/admin/errors', (req, res) => { if (!adminOK(req)) return res.status(401).json({ ok: false }); res.json({ ok: true, count: ERRLOG.length, errors: ERRLOG.slice(-150).reverse() }); });
app.post('/api/admin/errors/clear', (req, res) => { if (!adminOK(req)) return res.status(401).json({ ok: false }); ERRLOG.length = 0; res.json({ ok: true }); });
// 관리자: 기능 토글 / 메인터넌스 / 농구소스 저장 (전체 유저 즉시 반영)
app.get('/api/admin/config', (req, res) => { if (!adminOK(req)) return res.status(401).json({ ok: false }); res.json({ ok: true, cfgLoaded: _cfgLoaded, db: dbStatus(), flags: CFG.flags, maint: CFG.maint, bskSrc: CFG.bskSrc, ftbSrc: CFG.ftbSrc, volSrc: CFG.volSrc, alertsOff: CFG.alertsOff, alertsNight: CFG.alertsNight, bigPin: CFG.bigPin || '', updatedAt: CFG.updatedAt }); });
app.post('/api/admin/config', async (req, res) => {
  if (!adminOK(req)) return res.status(401).json({ ok: false });
  if (!cfgGuard(res)) return;   // v700: 기존 설정을 읽지 못했으면 저장 금지(기본값 덮어쓰기 방지)
  const b = req.body || {};
  if (b.flags && typeof b.flags === 'object' && !Array.isArray(b.flags)) CFG.flags = Object.assign({}, CFG.flags || {}, b.flags);   // v700: 보낸 항목만 변경, 나머지 기존 값 보존
  if (typeof b.maint === 'string') CFG.maint = b.maint.slice(0, 300);
  if (typeof b.bskSrc === 'string') CFG.bskSrc = b.bskSrc;
  if (typeof b.ftbSrc === 'string') CFG.ftbSrc = b.ftbSrc;
  if (typeof b.volSrc === 'string') CFG.volSrc = b.volSrc;
  if (typeof b.alertsOff === 'boolean') CFG.alertsOff = b.alertsOff;
  if (typeof b.alertsNight === 'boolean') CFG.alertsNight = b.alertsNight;
  // 🏅 운영자 대표경기 수동 지정 핀 ('sport:id' 또는 빈 문자열로 해제)
  if (typeof b.bigPin === 'string') CFG.bigPin = b.bigPin.trim().slice(0, 80);
  if (typeof b.starTeamIds === 'string') CFG.starTeamIds = b.starTeamIds.trim().slice(0, 200);
  CFG.updatedAt = Date.now();
  const _sv = await cfgSave({ flags: CFG.flags, maint: CFG.maint, bskSrc: CFG.bskSrc, ftbSrc: CFG.ftbSrc, volSrc: CFG.volSrc, alertsOff: CFG.alertsOff, alertsNight: CFG.alertsNight, bigPin: CFG.bigPin || '', starTeamIds: CFG.starTeamIds || '', ytChannels: CFG.ytChannels || [], updatedAt: CFG.updatedAt });
  res.json({ ok: true, saved: _sv.saved, saveError: _sv.error, mismatch: _sv.mismatch, flags: CFG.flags, maint: CFG.maint, bskSrc: CFG.bskSrc, ftbSrc: CFG.ftbSrc, volSrc: CFG.volSrc, alertsOff: CFG.alertsOff, alertsNight: CFG.alertsNight, bigPin: CFG.bigPin || '' });
});
// 관리자: 폰 알림 구독 / 테스트
app.post('/api/admin/push/subscribe', (req, res) => {
  if (!adminOK(req)) return res.status(401).json({ ok: false });
  const s = req.body && req.body.subscription;
  if (!s || !s.endpoint) return res.status(400).json({ ok: false, error: 'no subscription' });
  adminSubs.set(s.endpoint, s);
  if (adminSubsCol) adminSubsCol.updateOne({ endpoint: s.endpoint }, { $set: { endpoint: s.endpoint, sub: s, at: new Date() } }, { upsert: true }).catch(() => {});
  res.json({ ok: true, count: adminSubs.size });
});
app.post('/api/admin/push/test', (req, res) => {
  if (!adminOK(req)) return res.status(401).json({ ok: false });
  adminAlert({ src: 'admin', type: 'test', msg: '테스트 알림 — 정상 작동합니다 ✅' }, true);
  res.json({ ok: true, admins: adminSubs.size });
});
// 관리자: 서버 캐시 비우기 (스코어 지연·오염 즉시 해소)
app.post('/api/admin/cache/clear', (req, res) => {
  if (!adminOK(req)) return res.status(401).json({ ok: false });
  let cleared = [];
  try { if (typeof cache !== 'undefined' && cache.clear) { cache.clear(); cleared.push('raw'); } } catch {}
  try { if (typeof gamesCoreCache !== 'undefined') { gamesCoreCache.clear(); cleared.push('core'); } } catch {}
  try { if (typeof fullGamesCache !== 'undefined') { fullGamesCache.clear(); cleared.push('full'); } } catch {}
  res.json({ ok: true, cleared });
});

// 📰 스포츠 뉴스 (ESPN RSS 프록시) — 전체/축구/MLB/NBA/NFL/NHL
const NEWS_FEEDS = {
  all: 'https://www.espn.com/espn/rss/news',
  soccer: 'https://www.espn.com/espn/rss/soccer/news',
  mlb: 'https://www.espn.com/espn/rss/mlb/news',
  nba: 'https://www.espn.com/espn/rss/nba/news',
  nfl: 'https://www.espn.com/espn/rss/nfl/news',
  nhl: 'https://www.espn.com/espn/rss/nhl/news'
};
const newsCache = new Map();
function decodeEnt(s) { return String(s).replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (m, n) => String.fromCharCode(+n)); }
function parseRss(xml) {
  const items = [];
  const blocks = String(xml).split(/<item[\s>]/i).slice(1);
  for (const b of blocks) {
    const end = b.search(/<\/item>/i); const seg = end >= 0 ? b.slice(0, end) : b;
    const pick = (tag) => { const m = seg.match(new RegExp('<' + tag + '[^>]*>([\\s\\S]*?)<\\/' + tag + '>', 'i')); if (!m) return ''; let v = m[1].trim(); v = v.replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, '').trim(); return v; };
    const title = pick('title'); const link = pick('link'); const pub = pick('pubDate'); const desc = pick('description');
    // RSS 자체에 이미지가 있으면 사용(media:thumbnail/content, enclosure)
    let img = '';
    const mm = seg.match(/<media:(?:thumbnail|content)[^>]*url=["']([^"']+)["']/i) || seg.match(/<enclosure[^>]*url=["']([^"']+)["']/i);
    if (mm) img = mm[1];
    if (title) items.push({ title: decodeEnt(title), link: link || '', desc: decodeEnt(desc).replace(/<[^>]+>/g, '').slice(0, 140), ts: pub ? (Date.parse(pub) || 0) : 0, image: img });
  }
  return items;
}
// 기사 자체의 대표 이미지(og:image) 추출 — RSS에 이미지가 없을 때 실데이터 썸네일 확보
const ogCache = new Map();
/* v688: 기사 원문/이미지 추가조회 범위 제한 — http(s)·기본 포트·공인 주소만(루프백·사설망·링크로컬·메타데이터 주소 차단). 리다이렉트도 매 단계 검사. 원문 HTML은 문자열로만 읽고 실행하지 않음. */
/*NEWS-GUARD-BEGIN*/
const _dnsP = _dnsMod.promises; const _netM = _netMod;
function _privIp(ip) {
  if (_netM.isIPv4(ip)) { const [a, b] = ip.split('.').map(Number); return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224; }
  if (_netM.isIPv6(ip)) { const x = ip.toLowerCase(); if (x.startsWith('::ffff:')) return _privIp(x.slice(7)); return x === '::1' || x === '::' || x.startsWith('fc') || x.startsWith('fd') || x.startsWith('fe80'); }
  return true;
}
async function _isPublicHost(host) {
  host = String(host || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || /\.(localhost|local|internal|lan|home|corp)$/.test(host)) return false;
  if (_netM.isIP(host)) return !_privIp(host);
  try { const rs = await Promise.race([_dnsP.lookup(host, { all: true }), new Promise((_, rj) => setTimeout(() => rj(new Error('dns-timeout')), 2000))]); return rs.length > 0 && rs.every(r => !_privIp(r.address)); } catch (e) { return false; }
}
async function _publicUrl(u) { try { const x = new URL(u); if (!/^https?:$/.test(x.protocol)) return false; if (x.port && x.port !== '80' && x.port !== '443') return false; return await _isPublicHost(x.hostname); } catch (e) { return false; } }
/*NEWS-GUARD-END*/
function _ogSet(url, img, st) { ogCache.set(url, { t: Date.now(), img, st: st || '' }); if (ogCache.size > 3000) ogCache.delete(ogCache.keys().next().value); if (img && typeof _nmSave === 'function') _nmSave(); }
// v706 (후속 §1B): 원문 도착 상태(이미지 조회와 같은 1회 요청 결과 재사용, 추가 호출 없음) — ok·notfound·list·unverified
function _pageStatus(url) { const c = ogCache.get(url); return c ? (c.st || '') : ''; }
async function fetchOgImage(url) {
  if (!url) return '';
  const c = ogCache.get(url);
  /* v708 (후속 §3): 일시 실패(403·429·5xx·시간초과 = 'unverified')로 빈 이미지가 1일 캐시되어 사진이 하루 동안 복구되지 않았고,
     만료 뒤 재조회가 일시 실패하면 이미 확보했던 같은 기사 이미지가 ''로 덮였음.
     → 일시 실패는 15분만 캐시, 같은 주소의 이전 정상 이미지가 있으면 유지(다른 기사·팀 사진으로 대체하지 않음). */
  if (c && Date.now() - c.t < ((c.st === 'unverified' && !c.img) ? 900000 : 86400000)) return c.img;
  const _prevImg = (c && c.img) || '';
  const _soft = () => { _ogSet(url, _prevImg, 'unverified'); return _prevImg; };
  try {
    const ctrl = new AbortController(); const to = setTimeout(() => ctrl.abort(), 4500);
    let cur = url, r = null;
    for (let hop = 0; hop < 4; hop++) {   // v688: 리다이렉트 수동 추적(최대 3회) — 각 단계 공인 주소 확인
      if (!(await _publicUrl(cur))) { clearTimeout(to); _ogSet(url, ''); return ''; }
      r = await fetch(cur, { headers: { 'User-Agent': 'Mozilla/5.0 (LiveUp News)' }, signal: ctrl.signal, redirect: 'manual' });
      const loc = r.status >= 300 && r.status < 400 && r.headers && r.headers.get ? r.headers.get('location') : '';
      if (!loc) break;
      cur = new URL(loc, cur).href; r = null;
    }
    clearTimeout(to);
    if (!r) return _soft();
    if (r.status === 404 || r.status === 410) { _ogSet(url, '', 'notfound'); return ''; }
    if (r.status === 403 || r.status === 429 || r.status >= 500) return _soft();
    const html = (await r.text()).slice(0, 60000);   // head 영역만 보면 충분
    let _st = 'ok';
    const _tt = (html.match(/<title[^>]*>([\s\S]{0,300}?)<\/title>/i) || [])[1] || '';
    const _txt = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    // 제목에 '기사 없음' 안내가 있거나, 본문이 매우 짧은 오류 안내 페이지일 때만 기사 없음(정상 기사 본문의 일반 문구 오판 방지)
    if (_NOTFOUND_RE.test(_tt) || (_txt.length < 3000 && _NOTFOUND_RE.test(_txt))) _st = 'notfound';
    try { const fu = new URL(cur); if (_st === 'ok' && /article|view|read|news/i.test(new URL(url).pathname) && (fu.pathname === '/' || /articlelist|\/list(\.html)?$|\/index(\.html?)?$/i.test(fu.pathname))) _st = 'list'; } catch (e) {}
    const m = html.match(/<meta[^>]+property=["']og:image(?::url)?["'][^>]*content=["']([^"']+)["']/i)
      || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]*property=["']og:image(?::url)?["']/i)
      || html.match(/<meta[^>]+name=["']twitter:image["'][^>]*content=["']([^"']+)["']/i);
    let img = m ? decodeEnt(m[1]) : '';
    if (img) { try { img = new URL(img, r.url || url).href; if (!/^https?:\/\//.test(img)) img = ''; } catch (e) { img = ''; } }
    _ogSet(url, img, _st);
    return img;
  } catch (e) { return _soft(); }
}
// 축구 메인 편중 완화: 제목으로 대회를 추정해 상단 N개에 여러 대회가 보이도록 재정렬(동일 대회 ≤cap).
//   기사·출처·링크는 그대로 두고 순서만 조정. 다른 대회 기사가 부족하면 확보된 기사로 채움(중복 없음).
const SOCCER_COMPS = [
  ['WorldCup', /world cup|월드컵|uswnt|usmnt|wwc/i],
  ['UCL', /champions league|europa league|\bucl\b|\buel\b|uefa|conference league/i],
  ['EPL', /premier league|\bepl\b|arsenal|chelsea|liverpool|manchester|man utd|man city|tottenham|newcastle|everton|west ham|nottingham forest|aston villa/i],
  ['LaLiga', /\blaliga\b|la liga|real madrid|barcelona|atletico|sevilla|valencia|betis/i],
  ['SerieA', /serie a|juventus|inter milan|ac milan|napoli|roma|lazio/i],
  ['Bundesliga', /bundesliga|bayern|dortmund|leverkusen|leipzig/i],
  ['Ligue1', /ligue 1|\bpsg\b|paris saint|marseille|monaco/i],
  ['MLS', /\bmls\b|inter miami|messi|lionel messi|galaxy|lafc/i],
  ['Saudi', /saudi|al nassr|al hilal|al ittihad|ronaldo|cristiano/i],
  ['KLeague', /k league|k리그|k-league/i],
  ['JLeague', /j1 league|j\.league|j리그|j-league/i]
];
function _soccerComp(it) { const t = String((it.title || '') + ' ' + (it.desc || '')); for (const [name, re] of SOCCER_COMPS) { if (re.test(t)) return name; } return 'misc'; }
function _diversifySoccer(items, topN, cap) {
  topN = topN || 6; cap = cap || 2;
  const head = [], deferred = [], cnt = {};
  for (const it of items) {
    const c = _soccerComp(it);
    if (head.length < topN && (cnt[c] || 0) < cap) { head.push(it); cnt[c] = (cnt[c] || 0) + 1; }
    else deferred.push(it);
  }
  for (const it of deferred.slice()) { if (head.length >= topN) break; head.push(it); deferred.splice(deferred.indexOf(it), 1); }
  return head.concat(deferred);
}
/* v688 N04: 종목 분류 — UI가 쓰는 cat(soccer/nba/nhl/volleyball/all)과 ESPN 경로를 명시 매핑. 'football' 문자열은 축구(soccer)로만 해석(미식축구 경로는 nfl/college-football).
   전체(all)는 기사 URL 경로(출처 종목 메타데이터)로 4종목만 남기고, 경로가 종목을 말하지 않는 /espn/ 기사만 제목·요약 내용으로 판정. */
const NEWS_CAT_ALIAS = { football: 'soccer', basketball: 'nba', hockey: 'nhl' };
const NEWS_CAT_SPORT = { soccer: 'football', nba: 'basketball', nhl: 'hockey', volleyball: 'volleyball', mlb: 'baseball', nfl: 'american-football' };
const _ESPN_PATH_SPORT = { soccer: 'football', nba: 'basketball', wnba: 'basketball', 'mens-college-basketball': 'basketball', 'womens-college-basketball': 'basketball', nhl: 'hockey', volleyball: 'volleyball' };
function _espnSport(it) {
  const m = String(it.link || '').match(/espn\.com\/([a-z0-9-]+)\//i); const seg = m ? m[1].toLowerCase() : '';
  if (_ESPN_PATH_SPORT[seg]) return _ESPN_PATH_SPORT[seg];
  if (seg && seg !== 'espn' && seg !== 'story') return '';   // nfl·college-football·mlb·boxing·mma·golf·fantasy·olympics 등 → 4종목 아님
  const t = (it.title || '') + ' ' + (it.desc || '');
  if (/\b(NFL|MLB|NCAAF|quarterback|touchdown|home run|pitcher|UFC|boxing|golf|tennis|NASCAR|F1|Super Bowl)\b/i.test(t)) return '';
  if (/\b(NBA|WNBA|basketball)\b/i.test(t)) return 'basketball';
  if (/\b(NHL|hockey|Stanley Cup)\b/i.test(t)) return 'hockey';
  if (/\b(soccer|Premier League|MLS|Champions League|FIFA|LaLiga|La Liga|Serie A|Bundesliga|Ligue 1)\b/i.test(t)) return 'football';
  if (/volleyball/i.test(t)) return 'volleyball';
  return '';
}
const _feedFail = new Map();
async function _newsFeedItems(cat) {
  const now = Date.now(); const hit = newsCache.get(cat);
  if (hit && now - hit.t < 600000) return { items: hit.items, st: hit.items.length ? 'ok' : 'empty', at: hit.t };
  const url = NEWS_FEEDS[cat]; if (!url) return { items: [], st: 'failed', at: 0, err: 'no-feed' };
  const nf = _feedFail.get(cat); if (nf && now < nf.until) return hit && hit.items.length ? { items: hit.items, st: 'stale', at: hit.t, err: nf.err } : { items: [], st: 'failed', at: 0, err: nf.err, retryAfterMs: nf.until - now };   // v688: 실패 직후 반복 호출 방지(60초)
  const ctrl = new AbortController(); const to = setTimeout(() => ctrl.abort(), 8000);
  try {
    const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (LiveUp News)' }, signal: ctrl.signal });
    const xml = await r.text(); clearTimeout(to);
    if (!r.ok || !/<rss[\s>]|<channel[\s>]/i.test(xml)) throw Object.assign(new Error('bad-feed'), { code: r.ok ? 'bad-body' : 'http-' + r.status });
    let items = parseRss(xml);
    { const seen = new Set(); items = items.filter(it => { const k = _fbNorm(it.title).slice(0, 48); const lk = String(it.link || ''); if (!k || seen.has(k) || (lk && seen.has(lk))) return false; seen.add(k); if (lk) seen.add(lk); return true; }); }
    if (cat === 'all') items = items.map(it => Object.assign(it, { sport: _espnSport(it) })).filter(it => it.sport && sportOn(it.sport));
    else { const sp = NEWS_CAT_SPORT[cat] || ''; items.forEach(it => { it.sport = sp; }); }
    if (cat === 'soccer' || cat === 'all') items = _diversifySoccer(items, 6, 2);
    newsCache.set(cat, { t: now, items }); _feedFail.delete(cat);
    return { items, st: items.length ? 'ok' : 'empty', at: now };
  } catch (e) {
    clearTimeout(to); _feedFail.set(cat, { until: Date.now() + 60e3, err: String(e.code || e.name || e).slice(0, 30) });
    if (hit && hit.items.length) return { items: hit.items, st: 'stale', at: hit.t, err: String(e.code || e.name || e).slice(0, 30) };
    return { items: [], st: 'failed', at: 0, err: String(e.code || e.name || e).slice(0, 30) };
  }
}
/* v688: 배구 — ESPN 배구 피드가 없어 종전에는 all(타 종목)로 떨어짐. 배구 전용 검색(Google News, 15분 캐시)만 사용하고 배구 단어가 없는 기사는 제외. 실패/0건은 상태로 구분(타 종목으로 채우지 않음). */
const _VB_Q = '"프로배구" OR "V-리그" OR "V리그 배구" OR "배구" OR "volleyball"';
const _VB_RE = /배구|v-?리그|volleyball|발리볼|バレーボール/i;
async function _volleyNews() {
  const raw = await _gnewsSearch(_VB_Q);
  const st = raw._st || 'ok', at = raw._at || 0;
  const items = _dedupStory(_dedup(raw.filter(it => _VB_RE.test((it.title || '') + ' ' + (it.desc || '')) && !/비치|beach/i.test(it.title || '')))).slice(0, 30)
    .map(it => ({ title: it.title, link: it.link, source: it.source, desc: it.desc || '', ts: it.ts, image: '', sport: 'volleyball' }));
  return { items, st: items.length ? (st === 'stale' ? 'stale' : 'ok') : (st === 'failed' ? 'failed' : 'empty'), at, retryAt: raw._retryAt || 0 };
}
/* v725 (3차 02): 국내 농구(KBL·WKBL) — ESPN 농구 피드에 국내 기사가 없어(NBA 전용) 배구와 같은 기존 Google 뉴스 검색(같은 15분 캐시·호출 제한·차단 대기)으로
   리그 단위 1개 검색만 사용. 농구 단어가 없는 기사·3x3·대학/고교·국가대표 기사는 제외. 팀 판정(팀 ID별 한글 구단명·남녀 구분)은 화면에서 함. 실패/0건은 상태로 구분. */
const _KB_Q = '"프로농구" OR "KBL" OR "WKBL" OR "여자프로농구"';
const _KB_RE = /농구|KBL|WKBL/i;
const _KB_EX = /3x3|3대3|대학농구|고교농구|중고농구|유소년|대표팀/i;
async function _kbasketNews() {
  const raw = await _gnewsSearch(_KB_Q);
  const st = raw._st || 'ok', at = raw._at || 0;
  const items = _dedupStory(_dedup(raw.filter(it => { const t = (it.title || '') + ' ' + (it.desc || ''); return _KB_RE.test(t) && !_KB_EX.test(it.title || ''); }))).slice(0, 40)
    .map(it => ({ title: it.title, link: it.link, source: it.source, desc: it.desc || '', ts: it.ts, image: '', sport: 'basketball', scope: 'kbasket' }));
  return { items, st: items.length ? (st === 'stale' ? 'stale' : 'ok') : (st === 'failed' ? 'failed' : 'empty'), at, retryAt: raw._retryAt || 0 };
}
/* v754 (12/10 17:12 배구 뉴스 0건·수신 시각 없음): 재배포로 파일·메모리 캐시가 비고 Google 차단(blocked-503·circuit-open) 중이라 새 브라우저에는 보여 줄 기사가 없었음.
   배구 최신 뉴스(cat=volleyball) 첫 페이지 최대 15건 + 원래 수신 시각을 서버(MongoDB config 'news_keep_volleyball' + 파일)에 보관.
   - 정상(status ok) 응답일 때만 저장, 수신 시각이 더 오래된 결과로는 덮어쓰지 않음. 실패·0건 응답으로는 절대 덮어쓰지 않음.
   - 조회 실패(status failed)이고 보관본이 있으면 status 'kept' + 보관 기사 + 원래 수신 시각(fetchedAt) + retryAt 으로 응답. 보관본이 없으면 기존 실패 응답 그대로. */
const _VBK_FILE = process.env.VB_KEEP_FILE || path.join(_osMod.tmpdir(), 'liveup_vb_keep.json');
let _vbKeep = null;   // { items, at, savedAt }
try { const d = JSON.parse(fs.readFileSync(_VBK_FILE, 'utf8')); if (d && Array.isArray(d.items) && d.items.length && d.at) _vbKeep = d; } catch (e) {}
function _vbKeepClean(it) { const { _ogTried, _res, ...x } = it || {}; return (x.ts && !x.pubDate) ? Object.assign({}, x, { pubDate: new Date(x.ts).toISOString() }) : x; }
function _vbKeepSave(page, at) {
  if (!Array.isArray(page) || !page.length || !at) return false;
  if (_vbKeep && Number(_vbKeep.at) > Number(at)) return false;   // 더 최근 수신본 보존
  const items = page.slice(0, 15).map(_vbKeepClean);
  const sig = items.map(x => x.link || x.title).join('|');
  if (_vbKeep && Number(_vbKeep.at) === Number(at) && _vbKeep.sig === sig) return false;
  _vbKeep = { items, at: Number(at), savedAt: Date.now(), sig };
  try { fs.writeFile(_VBK_FILE, JSON.stringify(_vbKeep), () => {}); } catch (e) {}
  try { if (typeof configCol !== 'undefined' && configCol) configCol.updateOne({ _id: 'news_keep_volleyball' }, { $set: { v: _vbKeep } }, { upsert: true }).catch(() => {}); } catch (e) {}
  return true;
}
async function _vbKeepLoadDb() { if (typeof configCol === 'undefined' || !configCol) return; const doc = await configCol.findOne({ _id: 'news_keep_volleyball' }); const d = doc && doc.v; if (d && Array.isArray(d.items) && d.items.length && d.at && (!_vbKeep || Number(d.at) > Number(_vbKeep.at))) _vbKeep = d; }
app.get('/api/news', async (req, res) => {
  _gnAls.enterWith({ origin: 'news:' + String(req.query.cat || 'all').slice(0, 12) });
  let cat = String(req.query.cat || 'all').toLowerCase(); cat = NEWS_CAT_ALIAS[cat] || cat;
  if (cat === 'mlb' && !sportOn('baseball')) return res.json({ items: [], off: true, note: 'sport-paused' });   // v679
  if (cat !== 'volleyball' && cat !== 'kbasket' && !NEWS_FEEDS[cat]) cat = 'all';   // v725: kbasket(국내 농구) 추가
  // 무한 스크롤: offset/limit 페이지. 전체 피드를 한 번 파싱·중복제거해 캐시하고, 요청 페이지만 og:image 보강.
  const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
  const limit = Math.min(30, Math.max(1, parseInt(req.query.limit, 10) || 15));
  const fr = cat === 'volleyball' ? await _volleyNews() : cat === 'kbasket' ? await _kbasketNews() : await _newsFeedItems(cat);
  const all = (fr.items || []).filter(_newsItemOk);   // v718: 공통 기사 검증(데이터 페이지·잘못된 날짜 제외), 캐시 항목 포함
  const page = all.slice(offset, offset + limit);
  if (cat === 'volleyball' || cat === 'kbasket') { await _resolveList(page.filter(it => !it._res)); page.forEach(it => { it._res = 1; }); }
  // 이미지 없는 항목은 기사 og:image로 보강(요청 페이지만, 최대 3개 동시·타임아웃·1일 캐시). 결과는 캐시 항목에 기록.
  const need = page.filter(it => !it.image && it.link && !it._ogTried && it.linkOk !== false);
  for (let i = 0; i < need.length; i += 3) await Promise.all(need.slice(i, i + 3).map(async it => { it.image = await fetchOgImage(it.link); it._ogTried = 1; }));
  const next = offset + page.length;
  if (cat === 'volleyball' && offset === 0 && fr.st === 'ok' && page.length) _vbKeepSave(page, fr.at);   // v754: 정상 첫 페이지만 보관
  if (cat === 'volleyball' && fr.st === 'failed' && !all.length && _vbKeep && _vbKeep.items && _vbKeep.items.length) {   // v754: 실패 → 서버 보관본(원래 수신 시각)
    res.set('Cache-Control', 'no-store');
    const kp = offset === 0 ? _vbKeep.items : [];
    return res.json({ ok: kp.length > 0, cat, status: 'kept', fetchedAt: new Date(_vbKeep.at).toISOString(), keptAt: new Date(_vbKeep.savedAt || _vbKeep.at).toISOString(), retryAt: fr.retryAt ? new Date(fr.retryAt).toISOString() : '', items: kp, offset, next: offset + kp.length, total: _vbKeep.items.length, end: true });
  }
  res.set('Cache-Control', fr.st === 'failed' || fr.st === 'stale' ? 'no-store' : 'public, max-age=120');
  res.json({ ok: all.length > 0, cat, status: fr.st, fetchedAt: fr.at ? new Date(fr.at).toISOString() : '', retryAt: fr.retryAt ? new Date(fr.retryAt).toISOString() : (fr.st === 'failed' && fr.retryAfterMs ? new Date(Date.now() + fr.retryAfterMs).toISOString() : ''), items: page.map(({ _ogTried, _res, ...x }) => (x.ts && !x.pubDate ? Object.assign({}, x, { pubDate: new Date(x.ts).toISOString() }) : x)), offset, next, total: all.length, end: next >= all.length });
});
/* v688 N02/N03: 종목 일반 기사(ESPN) — 경기·팀·리그 화면 공통 대체 영역. /api/news 와 같은 정규화·캐시를 사용해 image·link·날짜·출처를 그대로 보존.
   이미지 없는 기사만 og:image(공인 주소 검사·타임아웃·캐시) 보강. 경기/팀 기사로 표시하지 않도록 scope='sport-general'. */
async function _sportGeneral(cat, excludeTitles, n) {
  const fr = await _newsFeedItems(cat);
  const seen = new Set((excludeTitles || []).map(t => _fbNorm(t).slice(0, 48)));
  const out = [];
  for (const it of fr.items) { const k = _fbNorm(it.title).slice(0, 48); if (!k || seen.has(k)) continue; seen.add(k); out.push(it); if (out.length >= n) break; }
  const need = out.filter(it => !it.image && it.link && !it._ogTried);
  for (let i = 0; i < need.length; i += 3) await Promise.all(need.slice(i, i + 3).map(async it => { it.image = await fetchOgImage(it.link); it._ogTried = 1; }));
  return { items: out.map(it => ({ title: it.title, source: 'ESPN', link: it.link, ts: it.ts, date: it.ts ? new Date(it.ts).toISOString() : '', image: it.image || '', linkOk: /^https?:/.test(it.link || ''), scope: 'sport-general', sport: it.sport || NEWS_CAT_SPORT[cat] || '' })), st: fr.st, at: fr.at };
}

// 📰 축구 팀/경기 뉴스 — 구단명(한/영/현지)으로 Google News RSS 검색.
//   근거: ESPN 종합 축구 피드는 K리그·J리그 등 아시아 구단의 '직접 기사'를 제공하지 않음(샘플 0건 확인).
//   원칙: 직접 기사 우선 → 부족하면 리그 뉴스(팀) / 홈·원정 분리(경기). 출처·게시일·원문 링크 유지. 미수신을 가짜로 채우지 않음.
//   현지어 별칭(검색 재현율↑). key: 정규화 영문명 일부. 과매칭 방지 위해 정확 구문만 사용.
const FBNEWS_LOCAL = {
  'urawaredsdiamonds': '浦和レッズ', 'urawareddiamonds': '浦和レッズ', 'urawareds': '浦和レッズ',
  'kawasakifrontale': '川崎フロンターレ', 'kashimaantlers': '鹿島アントラーズ', 'yokohamafmarinos': '横浜F・マリノス',
  'viselkobe': 'ヴィッセル神戸', 'gambaosaka': 'ガンバ大阪', 'cerezoosaka': 'セレッソ大阪', 'fctokyo': 'FC東京',
  'kashiwareysol': '柏レイソル', 'sanfreccehiroshima': 'サンフレッチェ広島'   // v677: 가시와-히로시마 이번경기 기사 0건 원인(한국어 검색 결과가 집계 페이지뿐)
};
// 한글 별칭(한글 출처 재현율↑). 공급사 영문명에 한국어 번역이 없을 때 검색어로 사용. key: 정규화 영문명.
const FBNEWS_KO = {
  'urawaredsdiamonds': '우라와 레즈', 'urawareddiamonds': '우라와 레즈', 'urawareds': '우라와 레즈',
  'kawasakifrontale': '가와사키 프론탈레', 'kashimaantlers': '가시마 앤틀러스', 'yokohamafmarinos': '요코하마 마리노스',
  'viselkobe': '비셀 고베', 'gambaosaka': '감바 오사카', 'cerezoosaka': '세레소 오사카', 'fctokyo': 'FC도쿄'
};
// 리그명 별칭(한/영 모두 검색어로). key: 정규화 영문/한글 리그명. 모호어(족구 'J1리그')는 영문 병기로 완화.
const FBNEWS_LEAGUE_KO = {
  'kleague1': 'K리그1', 'kleague': 'K리그', 'k리그1': 'K League 1', 'k리그': 'K League',
  'japanesej1league': 'J리그', 'j1league': 'J리그', 'j1리그': 'J1 League', 'j리그': 'J1 League', 'jleague': 'J리그'
};
const fbNewsCache = new Map();
function _fbNorm(s) { return String(s || '').toLowerCase().replace(/[\s.\-_''`,]/g, ''); }
// Google News RSS 파서: 제목 끝 " - 출처" 제거, <source> 추출.
function parseGNews(xml) {
  const items = []; const blocks = String(xml).split(/<item[\s>]/i).slice(1);
  for (const b of blocks) {
    const end = b.search(/<\/item>/i); const seg = end >= 0 ? b.slice(0, end) : b;
    const pick = (tag) => { const m = seg.match(new RegExp('<' + tag + '[^>]*>([\\s\\S]*?)<\\/' + tag + '>', 'i')); if (!m) return ''; let v = m[1].trim(); v = v.replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, '').trim(); return v; };
    let title = decodeEnt(pick('title')); const link = decodeEnt(pick('link'));   /* v750 ①: RSS 이스케이프(&amp;)를 풀어 원문 주소 원형 유지 */ const pub = pick('pubDate'); const desc = decodeEnt(pick('description')).replace(/<[^>]+>/g, '').slice(0, 140);
    const sm = seg.match(/<source[^>]*>([\s\S]*?)<\/source>/i); const source = sm ? decodeEnt(sm[1].replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, '').trim()) : '';
    if (source && title.endsWith(' - ' + source)) title = title.slice(0, -(source.length + 3)).trim();
    /* v710 (뉴스 대표사진 §1-3): 피드 항목 자체에 같은 기사 사진 후보가 있으면 사용(media:content·media:thumbnail·image enclosure·설명 속 img).
       https만, Google 로고·아이콘 제외. 없으면 기존대로 원문 주소 확인 후 대표 이미지. */
    let fimg = '';
    { const raw = seg; const m1 = raw.match(/<media:(?:content|thumbnail)[^>]*\surl=["']([^"']+)["']/i) || raw.match(/<enclosure[^>]*\surl=["']([^"']+)["'][^>]*type=["']image\//i) || decodeEnt(raw).match(/<img[^>]+src=["']([^"']+)["']/i);
      if (m1) { const u = decodeEnt(m1[1]).trim(); if (/^https:\/\//.test(u) && !/googlelogo|gstatic\.com\/gnews|\/favicon|news\.google\.com\/api\/attachments/i.test(u)) fimg = u; } }
    if (title) { const it = { title, link: link || '', source, desc, ts: pub ? (Date.parse(pub) || 0) : 0 }; if (fimg) { it.image = fimg; it.imgSrc = 'feed'; } items.push(it); }
  }
  return items;
}
/* v688 N01: Google News 검색 상태 분리
   - blocked-503 / blocked-429: 차단 응답 확인(본문 일부 진단 기록) → 제한된 backoff(10→20→40→60분 상한)
   - timeout-headers(응답 헤더 전 6초 초과: DNS·TLS·연결·서버 지연 중 어느 것인지 이 단계에선 구분 불가 → 같은 시점 DNS 조회 시간 별도 기록) / timeout-body
   - net-<code>(ENOTFOUND=DNS, ECONNRESET·ECONNREFUSED=연결, CERT_*=TLS 등) / http-<code> / bad-body(200이지만 RSS 아님)
   - 기한 후에는 1건만 시험 호출(half-open), 성공하면 차단 상태 해제. 무제한 재시도·우회 없음.
   - 반환 배열에 비열거 속성 _st('ok'|'empty'|'stale'|'failed'|'naver') · _at(조회 시각) — 실패를 정상 0건으로 위장하지 않음. 실패 응답은 캐시하지 않음. */
let _gnSearch429Until = 0, _gnLevel = 0, _gnProbe = false, _gnFails = [], _gnTripReason = '', _gnDns = null, _gnTripCtx = null; const _gnDiag = [];
let _gnLevelAt = 0, _gnLastOkAt = 0, _gnRetryAfterMin = 0;   // v740: 단계가 마지막으로 오른 시각·마지막 성공 시각·공급처 지정 대기(분)
/* v688 보호 보강
   ① 전체 Google 호출 집계: 검색·원문해석(기사페이지·RPC)·진단 경로를 모두 출처(화면 경로)와 함께 60분 기록 → 429/503 발생 시점 직전 5분 호출량을 tripContext 로 남김(인과 판단 근거).
   ② 로컬 호출 한도(토큰 버킷, 기본 분당 20회, NEWS_GOOGLE_PER_MIN): 검색 우선, 원문해석은 여유분(>5)일 때만.
   ③ 검색어별 실패 대기(_gnQFail): 일시 실패 후 같은 검색어 재요청은 60초→2분→…→15분 동안 Google 호출 없이 실패 상태 반환. 기사 캐시에는 넣지 않음.
   ④ 보호 상태(차단 기한·단계·사유·검색어별 대기·직전 차단 맥락)를 파일(+MongoDB config 'gnews_guard')에 저장 → 재시작 후 복원. MongoDB 사용 시 복원 완료 전에는 Google 호출 보류(최대 10초).
   사용자 '다시 시도'는 같은 서버 경로를 타므로 ①~④를 우회하지 못함. 응답 retryAt 으로 화면 버튼도 그 시각까지 비활성. */
const _gnAls = new _AlsCls();
const _gCalls = [];   // {t, kind, origin}
const _GN_PER_MIN = Math.max(4, parseInt(process.env.NEWS_GOOGLE_PER_MIN, 10) || 20);
let _gTok = _GN_PER_MIN, _gTokAt = Date.now();
function _gOrigin() { const st = _gnAls.getStore(); return (st && st.origin) || 'other'; }
/* v748 (뉴스 ② 공통 호출 관리): 분당 한도와 별도로 '5분 창' 공통 예산 — 검색·원문 주소 변환(기사 페이지·RPC)·확인 요청을 모든 종목 합산.
   원인 — 12/8 18:56:08 429: 직전 5분 Google 호출 6건(검색 5·원문 변환 1, 축구 3·배구 2·국내 농구 1). 분당 한도(20)로는 5분 누적을 막지 못함.
   검색 우선 — 원문 변환은 창에 GN_RESOLVE_RESERVE(기본 4)건 이상 남았을 때만. 기본 5분 10건(NEWS_GOOGLE_PER_5MIN) — 경기 개요 1회 검색 4~5건 기준 2경기분. Google 차단 기준은 알 수 없어 운영값은 환경변수로 조정. 초과 시 Google 호출 없이 이전 기사/대기 응답. */
const _GN_PER_5MIN = Math.max(3, parseInt(process.env.NEWS_GOOGLE_PER_5MIN, 10) || 10);
const _GN_RESOLVE_RESERVE = Math.max(1, parseInt(process.env.GN_RESOLVE_RESERVE, 10) || 4);
function _gWinUsed(now) { now = now || Date.now(); let n = 0; for (let i = _gCalls.length - 1; i >= 0; i--) { if (now - _gCalls[i].t > 300e3) break; n++; } return n; }
function _gWinOk(kind) { const left = _GN_PER_5MIN - _gWinUsed(); return kind === 'search' ? left >= 1 : left >= _GN_RESOLVE_RESERVE; }
function _gTake(kind) {
  const now = Date.now(); _gTok = Math.min(_GN_PER_MIN, _gTok + (now - _gTokAt) / 60000 * _GN_PER_MIN); _gTokAt = now;
  const need = kind === 'search' ? 1 : 6;   // 원문해석은 검색용 여유 5개를 남겨 둠
  if (!_gWinOk(kind)) { _gnDiagPush({ q: kind, status: 'local-rate-limit', limit: '5m-window', items: 0, origin: _gOrigin(), used5m: _gWinUsed(now), cap5m: _GN_PER_5MIN }); return false; }   // v748 ②: 기존 진단 상태명(local-rate-limit) 유지, 창 한도는 limit 값으로 구분
  if (_gTok < need) { _gnDiagPush({ q: kind, status: 'local-rate-limit', items: 0, origin: _gOrigin() }); return false; }
  _gTok -= 1; _gCalls.push({ t: now, kind, origin: _gOrigin() }); while (_gCalls.length && now - _gCalls[0].t > 3600e3) _gCalls.shift(); if (_gCalls.length > 6000) _gCalls.shift();
  return true;
}
function _gCallSummary(win) { const now = Date.now(); const by = {}, byO = {}; let n = 0; for (const c of _gCalls) { if (now - c.t > win) continue; n++; by[c.kind] = (by[c.kind] || 0) + 1; byO[c.origin] = (byO[c.origin] || 0) + 1; } return { n, byKind: by, byOrigin: byO }; }
const _GN_LEVEL_TTL = 3 * 3600e3;   // v740: 차단 단계 유지 시간 — 마지막 차단 후 3시간이 지나면 단계 0부터 다시 셈
function _gnLevelNow() { if (_gnLevel && (!_gnLevelAt || Date.now() - _gnLevelAt >= _GN_LEVEL_TTL)) _gnLevel = 0; return _gnLevel; }
const _gnQFail = new Map();   // 검색어 키 → { until, n, kind }
function _gnQFailSet(ck, kind) { const prev = _gnQFail.get(ck); const n = prev ? prev.n + 1 : 1; const _soft = /^timeout|^net-/.test(String(kind || '')); const until = Date.now() + Math.min(_soft ? 5 * 60e3 : 15 * 60e3, 60e3 * Math.pow(2, n - 1));   /* v736: 시간초과·연결 오류는 그 검색어만 최대 5분 */ _gnQFail.set(ck, { until, n, kind }); if (_gnQFail.size > 500) _gnQFail.delete(_gnQFail.keys().next().value); _gnGuardSave(); return until; }
const _GN_GUARD_FILE = process.env.NEWS_GUARD_FILE || path.join(_osMod.tmpdir(), 'liveup_gnews_guard.json');
let _gnGuardSaveT = null, _gnGuardPendingUntil = (typeof MONGODB_URI !== 'undefined' && MONGODB_URI) ? Date.now() + 10000 : 0;
function _gnGuardData() { const now = Date.now(); return { until: _gnSearch429Until, level: _gnLevel, levelAt: _gnLevelAt, lastOkAt: _gnLastOkAt, reason: _gnTripReason, rUntil: (typeof _gn429Until !== 'undefined' ? _gn429Until : 0), trip: _gnTripCtx, qfail: [..._gnQFail.entries()].filter(([, v]) => v.until > now).slice(-300), savedAt: now }; }
function _gnGuardApply(d) {
  if (!d || typeof d !== 'object') return;
  if (d.until > _gnSearch429Until && !/^timeouts$|^timeout-|^net-/.test(String(d.reason || ''))) { _gnSearch429Until = d.until; _gnTripReason = d.reason || _gnTripReason; }   // v736: 시간초과로 저장된 전체 대기는 복원하지 않음
  /* v740 (12/7 뉴스 60분 대기): 저장된 단계는 시각과 함께 복원하고, 마지막 성공보다 오래됐거나 3시간 넘게 지난 단계는 버림.
     원인 — 운영 12/7 05:21:30Z: Google 503 1건(5분간 호출 5건)에 이전부터 남아 있던 단계 3이 적용돼 곧바로 60분 전체 대기(베트남 13:21까지). */
  if (d.level > _gnLevel) { const la = Number(d.levelAt) || 0; const ok = Number(d.lastOkAt) || 0; if (la && Date.now() - la < _GN_LEVEL_TTL && la >= ok) { _gnLevel = Math.min(3, d.level); _gnLevelAt = la; } }
  if (Number(d.lastOkAt) > _gnLastOkAt) _gnLastOkAt = Number(d.lastOkAt);
  if (d.rUntil && typeof _gn429Until !== 'undefined' && d.rUntil > _gn429Until) _gn429Until = d.rUntil;
  if (d.trip && !_gnTripCtx) _gnTripCtx = d.trip;
  const now = Date.now(); for (const [k, v] of (d.qfail || [])) { if (v && v.until > now) { const cur = _gnQFail.get(k); if (!cur || cur.until < v.until) _gnQFail.set(k, v); } }
}
function _gnGuardSave() {
  if (_gnGuardSaveT) return;
  _gnGuardSaveT = setTimeout(() => { _gnGuardSaveT = null; const d = _gnGuardData();
    try { fs.writeFile(_GN_GUARD_FILE, JSON.stringify(d), () => {}); } catch (e) {}
    try { if (typeof configCol !== 'undefined' && configCol) configCol.updateOne({ _id: 'gnews_guard' }, { $set: { v: d } }, { upsert: true }).catch(() => {}); } catch (e) {}
  }, 500); if (_gnGuardSaveT.unref) _gnGuardSaveT.unref();
}
/* v748 (뉴스 ① 마지막 성공 보존): 검색어(언어판 포함)별 마지막 '성공' 결과를 파일에 저장 → 프로세스 재시작 후에도 실패·대기 때 이전 기사(stale, 조회 시각 표시)로 유지.
   원인 — 12/8 세비야–말라가: 기사 조회 캐시가 프로세스 메모리에만 있어 재시작을 넘기면 대기 중 '조회 실패·0건'만 남음(서버 진단 cacheScope='process-memory').
   저장 대상은 기사 1건 이상인 성공 응답만(실패·대기·0건은 저장하지 않음). 7일 지난 결과·600개 초과분은 버림. 15분 신선도 판정은 그대로(복원분은 이전 기사로만 쓰임). */
const _GNC_FILE = process.env.NEWS_CACHE_FILE || path.join(_osMod.tmpdir(), 'liveup_gnews_cache.json');
const _GNC_MAX = 600, _GNC_AGE = 7 * 86400e3; let _gncSaveT = null, _gncLoaded = 0, _gncSavedAt = 0;
function _gncData() { const now = Date.now(), e = [];
  for (const [k, c] of fbNewsCache) { if (!c || !Array.isArray(c.items) || !c.items.length || now - c.t >= _GNC_AGE || !/^(gn|nv)\|/.test(k)) continue;
    e.push([k, c.t, c.items.slice(0, 20).map(it => ({ title: it.title, link: it.link, source: it.source, desc: String(it.desc || '').slice(0, 160), ts: it.ts, image: it.image || undefined, imgSrc: it.imgSrc || undefined, via: it.via || undefined, linkOk: it.linkOk })) ]); }
  e.sort((a, b) => b[1] - a[1]); return { v: 1, at: now, e: e.slice(0, _GNC_MAX) }; }
function _gncApply(d) { if (!d || d.v !== 1 || !Array.isArray(d.e)) return 0; const now = Date.now(); let n = 0;
  for (const [k, t, items] of d.e) { if (!k || !Array.isArray(items) || !items.length || now - t >= _GNC_AGE) continue; const cur = fbNewsCache.get(k); if (cur && cur.t >= t) continue; fbNewsCache.set(k, { t, items, restored: true }); n++; }
  return n; }
function _gncSave() { if (_gncSaveT) return; _gncSaveT = setTimeout(() => { _gncSaveT = null; try { fs.writeFile(_GNC_FILE, JSON.stringify(_gncData()), () => { _gncSavedAt = Date.now(); }); } catch (e) {} }, 15000); if (_gncSaveT.unref) _gncSaveT.unref(); }
function _gncFlushSync() { try { fs.writeFileSync(_GNC_FILE, JSON.stringify(_gncData())); _gncSavedAt = Date.now(); } catch (e) {} }
try { _gncLoaded = _gncApply(JSON.parse(fs.readFileSync(_GNC_FILE, 'utf8'))); } catch (e) {}
/* v750 (뉴스 ① 구역별 마지막 성공 기사 — 재배포 후에도 보존):
   원인 — 운영 12/8 세비야–말라가: v748 보존은 검색어별·파일(임시 폴더)만이라 재배포(15:37Z) 때 파일이 사라져 복원 0건(diag lastGood.restored 0·entries 0),
   15:44Z·15:55Z 개요 요청에서 Google 시간초과·503·대기 중 4개 구역 모두 0건으로 표시. 처음 실패한 단계 = 재배포 후 복구 읽기(파일 없음).
   조치 — 경기 개요·경기 화면 응답의 구역(이번 경기·홈·원정·리그)별 최종 기사를 '종목|경기 ID|언어|구역' 키로 저장.
   저장 위치는 기존 Google 보호 상태·원문 주소 보존(v688·v710)과 같은 방식(파일 + 설정 저장소 문서 1개 'news_lastgood').
   성공(기사 1건 이상) 구역만 덮어쓰고, 실패·대기·이전 기사 구역은 저장값으로 채움(수신 시각 = 저장 시각). 정상 0건은 저장값으로 덮지 않음.
   원문·이미지 주소는 자르지 않음. 쓰기·읽기 결과는 /api/news/lastgood 에서 확인. */
const _NLG_FILE = process.env.NEWS_LASTGOOD_FILE || path.join(_osMod.tmpdir(), 'liveup_news_lastgood.json');
const _NLG = new Map(); const _NLG_MAX = 400, _NLG_ITEMS = 10, _NLG_AGE = 14 * 86400e3;
let _nlgSaveT = null; const _nlgLog = { write: null, read: { file: null, db: null } };
const _NLG_SECS = ['thisMatch', 'home', 'away', 'league'];
function _nlgItem(it) { const z = {}; ['title', 'source', 'link', 'ts', 'date', 'image', 'lang', 'langMismatch', 'scope', 'linkOk', 'linkVia', 'linkCheck', 'imgSrc'].forEach(f => { if (it && it[f] !== undefined && it[f] !== null && typeof it[f] !== 'object') z[f] = it[f]; }); return z; }   // 문자열 길이 제한 없음(원문·이미지 주소 원형)
function _nlgKey(sport, mid, lang, sec) { return [sport || 'football', mid, lang || 'ko', sec].join('|'); }
function _nlgData() { const now = Date.now(); const e = [..._NLG.entries()].filter(([, v]) => v && v.items && v.items.length && now - v.t < _NLG_AGE).sort((a, b) => b[1].t - a[1].t).slice(0, _NLG_MAX); return { v: 1, at: now, e: e.map(([k, v]) => [k, v.t, v.items]) }; }
function _nlgApply(d) { if (!d || d.v !== 1 || !Array.isArray(d.e)) return 0; const now = Date.now(); let n = 0;
  for (const [k, t, items] of d.e) { if (!k || !Array.isArray(items) || !items.length || now - t >= _NLG_AGE) continue; const cur = _NLG.get(k); if (cur && cur.t >= t) continue; _NLG.set(k, { t, items, restored: true }); n++; }
  return n; }
function _nlgWrite(sync) { const d = _nlgData(); const rec = { at: new Date().toISOString(), keys: d.e.length, file: 'pending', db: (typeof configCol !== 'undefined' && configCol) ? 'pending' : 'no-db' }; _nlgLog.write = rec;
  try { if (sync) { fs.writeFileSync(_NLG_FILE, JSON.stringify(d)); rec.file = 'ok'; } else fs.writeFile(_NLG_FILE, JSON.stringify(d), e => { rec.file = e ? 'error: ' + String(e.code || e.message).slice(0, 40) : 'ok'; }); } catch (e) { rec.file = 'error: ' + String(e.code || e.message).slice(0, 40); }
  try { if (typeof configCol !== 'undefined' && configCol) configCol.updateOne({ _id: 'news_lastgood' }, { $set: { v: d } }, { upsert: true }).then(() => { rec.db = 'ok'; }, e => { rec.db = 'error: ' + String(e && e.message || e).slice(0, 60); }); } catch (e) { rec.db = 'error'; }
  return rec; }
function _nlgSave() { if (_nlgSaveT) return; _nlgSaveT = setTimeout(() => { _nlgSaveT = null; _nlgWrite(false); }, 2000); if (_nlgSaveT.unref) _nlgSaveT.unref(); }
function _nlgFlushSync() { try { if (_nlgSaveT) { clearTimeout(_nlgSaveT); _nlgSaveT = null; } if (_NLG.size) _nlgWrite(true); } catch (e) {} }
try { const _raw = fs.readFileSync(_NLG_FILE, 'utf8'); _nlgLog.read.file = { n: _nlgApply(JSON.parse(_raw)), at: new Date().toISOString() }; } catch (e) { _nlgLog.read.file = { n: 0, err: e && e.code === 'ENOENT' ? 'missing' : 'error', at: new Date().toISOString() }; }
async function _nlgLoadDb() { const r = { n: 0, at: new Date().toISOString() }; try { if (typeof configCol !== 'undefined' && configCol) { const doc = await configCol.findOne({ _id: 'news_lastgood' }); if (doc && doc.v) r.n = _nlgApply(doc.v); else r.err = 'none'; } else r.err = 'no-db'; } catch (e) { r.err = 'error'; } _nlgLog.read.db = r; }
/* 응답 직전: 성공 구역 저장 → 실패·대기 구역은 저장값으로. 실패 구역만 다시 받으면 그 구역만 갱신됨(다른 구역 저장값은 그대로). */
function _nlgApplyResp(o, sport, mid, lang) {
  if (!o || !o.status || !mid) return; o.fetchedAt = o.fetchedAt || {}; let ch = 0; const now = Date.now(); const used = {};
  for (const sec of _NLG_SECS) { if (!(sec in o.status)) continue; const st = o.status[sec], arr = Array.isArray(o[sec]) ? o[sec] : [], k = _nlgKey(sport, mid, lang, sec);
    if (st === 'ok' && arr.length) { _NLG.set(k, { t: now, items: arr.slice(0, _NLG_ITEMS).map(_nlgItem) }); ch = 1; continue; }
    if ((st === 'failed' || st === 'stale') ) { const lg = _NLG.get(k); if (lg && lg.items.length && (!arr.length || (st === 'stale' && Date.parse(o.fetchedAt[sec] || '') < lg.t))) { o[sec] = lg.items.map(x => Object.assign({}, x)); o.status[sec] = 'stale'; o.fetchedAt[sec] = new Date(lg.t).toISOString(); used[sec] = 1; } } }
  if (o.h2h && used.thisMatch) o.h2h = o.thisMatch;
  if (Object.keys(used).length) o.lastGood = used;
  if (ch) { if (_NLG.size > _NLG_MAX * 1.5) { const ks = [..._NLG.entries()].sort((a, b) => a[1].t - b[1].t).slice(0, _NLG.size - _NLG_MAX).map(x => x[0]); ks.forEach(x => _NLG.delete(x)); } _nlgSave(); }
}
function _gnGuardFlushSync() { try { fs.writeFileSync(_GN_GUARD_FILE, JSON.stringify(_gnGuardData())); } catch (e) {} }
try { _gnGuardApply(JSON.parse(fs.readFileSync(_GN_GUARD_FILE, 'utf8'))); } catch (e) {}   // 같은 인스턴스 재시작 시 즉시 복원
async function _gnGuardLoadDb() { try { if (typeof configCol !== 'undefined' && configCol) { const doc = await configCol.findOne({ _id: 'gnews_guard' }); if (doc && doc.v) _gnGuardApply(doc.v); } } finally { _gnGuardPendingUntil = 0; } }
function _gnRetryAt(ck) { const q = ck ? _gnQFail.get(ck) : null; const t = Math.max(_gnSearch429Until > Date.now() ? _gnSearch429Until : 0, q && q.until > Date.now() ? q.until : 0, _gnGuardPendingUntil > Date.now() ? _gnGuardPendingUntil : 0); return t || 0; }
function _gnTag(arr, st, at, err, retryAt) { if (retryAt) Object.defineProperty(arr, '_retryAt', { value: retryAt, enumerable: false, writable: true, configurable: true }); Object.defineProperty(arr, '_st', { value: st, enumerable: false, writable: true, configurable: true }); Object.defineProperty(arr, '_at', { value: at || 0, enumerable: false, writable: true, configurable: true }); if (err) Object.defineProperty(arr, '_err', { value: err, enumerable: false, writable: true, configurable: true }); return arr; }
function _gnTrip(reason) { if (Date.now() < _gnSearch429Until && !_gnProbe) { if (!_gnTripReason) _gnTripReason = reason; return; }   /* v690: 이미 차단 중이면 단계 상승 안 함 — 동시 원문해석 429 여러 건이 한 번에 10→60분으로 올리던 원인(운영 12/1 07:16Z resolve-blocked-429 ×8, backoff 60분) */
  /* v734 (2차 뉴스 누락): 실제 차단(429·503·비정상 본문)만 단계를 올림. 시간초과·연결 오류는 Google 차단이 아니므로 10분 고정, 단계 유지.
     원인 — 운영 12/6 07:41Z: 이전 차단 단계(3)가 파일·DB에서 복원된 상태에서 시험 호출 1건(5분간 호출 1건)이 시간초과 → 곧바로 60분 차단 →
     그동안 모든 축구 경기 뉴스가 '관련 기사를 불러오지 못했습니다'(재시도 60분 뒤). */
  const _hard = /^blocked-|^bad-body/.test(String(reason || ''));
  /* v740: ① 오래된 단계는 버리고(_gnLevelNow) ② 공급처가 Retry-After로 대기 시간을 지정하면 그 시간을 그대로 지킴(1~120분). */
  const _lv = (typeof _gnLevelNow === 'function') ? _gnLevelNow() : _gnLevel; const _ra = (_hard && typeof _gnRetryAfterMin !== 'undefined') ? _gnRetryAfterMin : 0; if (typeof _gnRetryAfterMin !== 'undefined') _gnRetryAfterMin = 0;
  const mins = _ra ? _ra : (_hard ? Math.min(60, 10 * Math.pow(2, _lv)) : 10); if (_hard) { _gnLevel = Math.min(_lv + 1, 3); _gnLevelAt = Date.now(); } _gnSearch429Until = Date.now() + mins * 60e3; _gnTripReason = reason; const w = _gCallSummary(300e3); _gnTripCtx = { at: new Date().toISOString(), reason, backoffMin: mins, levelBefore: _lv, retryAfterMin: _ra || null, callsPrev5m: w.n, byKind: w.byKind, byOrigin: w.byOrigin, callsPrev60m: _gCallSummary(3600e3).n }; _gnGuardSave(); }
function _gnRecover() { const had = _gnSearch429Until || _gnLevel; _gnFails = []; _gnLevel = 0; _gnLevelAt = 0; _gnLastOkAt = Date.now(); _gnSearch429Until = 0; _gnTripReason = ''; if (had) _gnGuardSave(); }
function _gnErrKind(e, phase) { if (e && e.name === 'AbortError') return phase === 'body' ? 'timeout-body' : 'timeout-headers'; const c = e && e.cause && (e.cause.code || e.cause.name); return 'net-' + String(c || (e && e.code) || (e && e.name) || 'error').slice(0, 30); }
async function _gnDnsCheck() {   // 시간초과 원인 분리용 — 같은 시점 DNS 조회 소요(10분에 1회)
  if (_gnDns && Date.now() - Date.parse(_gnDns.at) < 600000) return;
  const t0 = Date.now(); _gnDns = { at: new Date().toISOString(), ok: null, ms: null };
  try { await Promise.race([_dnsMod.promises.lookup('news.google.com'), new Promise((_, rj) => setTimeout(() => rj(new Error('dns-timeout')), 3000))]); _gnDns.ok = true; } catch (e) { _gnDns.ok = false; _gnDns.err = String(e.code || e.message).slice(0, 30); }
  _gnDns.ms = Date.now() - t0;
}
/* v694 (6차 R01): 선택 언어 → Google News 판(언어/지역). 미지정('')은 종전과 같은 한국어 판(기존 호출·캐시 호환). */
function _gnLocParams(loc) {
  const M = { esES: 'hl=es&gl=ES&ceid=ES:es', ko: 'hl=ko&gl=KR&ceid=KR:ko', ja: 'hl=ja&gl=JP&ceid=JP:ja', en: 'hl=en-US&gl=US&ceid=US:en', es: 'hl=es-419&gl=MX&ceid=MX:es-419', fr: 'hl=fr&gl=FR&ceid=FR:fr', de: 'hl=de&gl=DE&ceid=DE:de', it: 'hl=it&gl=IT&ceid=IT:it', vi: 'hl=vi&gl=VN&ceid=VN:vi', th: 'hl=th&gl=TH&ceid=TH:th', ru: 'hl=ru&gl=RU&ceid=RU:ru', hi: 'hl=hi&gl=IN&ceid=IN:hi', zh: 'hl=zh-TW&gl=TW&ceid=TW:zh-Hant' };
  return M[String(loc || 'ko')] || M.en;
}
/* v741 (12/7 2차 ② 히혼–그라나다 0건): 한국어 화면은 Google 한국판만 검색 → 스페인 현지 매체 기사는 처음부터 받지 못함(코드 경로 확인).
   리그 국가의 현지판에서 '이번 경기' 기사만 1회 추가 검색(두 팀 핵심 이름 동시 언급 기사만 채택, 15분 캐시·요청 재사용 적용). */
function _fbLocalLoc(league) { const l = String(league || ''); if (/spanish|la ?liga|segunda|copa del rey/i.test(l)) return 'esES'; if (/italian|serie [abc]\b|coppa italia/i.test(l)) return 'it'; if (/french|ligue [12]|coupe de france/i.test(l)) return 'fr'; if (/bundesliga|german|dfb/i.test(l)) return 'de'; if (/english|premier league|championship|fa cup|efl/i.test(l)) return 'en'; return ''; }
const _FB_GENERIC_TOK = new Set(['fc', 'cf', 'cd', 'sd', 'ad', 'ud', 'sc', 'ac', 'as', 'ss', 'us', 'rc', 'afc', 'real', 'club', 'de', 'la', 'el', 'calcio', 'balompie', 'sad', 'futbol', 'football', 'acd', 'virtus', 'sv', 'vfb', 'vfl', 'tsg', '07', '1899', 'ogc', 'olympique', 'stade', 'hotspur', 'sporting', 'hellas', 'inter', 'racing', 'deportivo', 'united', 'city', 'athletic', 'atletico']);
function _fbCoreName(name) { const toks = String(name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(t => t.length >= 3 && !_FB_GENERIC_TOK.has(t)); if (!toks.length) return String(name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim(); return toks[toks.length - 1]; }   // 구단명 마지막 고유어(대개 도시명): Sporting Gijon→gijon, Granada CF→granada
function _fbHasCore(it, core) { const tx = ((it.title || '') + ' ' + (it.desc || '')).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase(); return new RegExp('(^|[^a-z])' + core.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '([^a-z]|$)').test(tx); }
/* v694: 화면 언어가 한국어가 아니면 한글 검색어(구단 한글명·한글 별칭·한글 리그명)를 빼서 해당 언어 판 기사만 찾음. 남는 검색어가 없으면 원래 목록 유지(0건 방지). */
function _fbTermsForLang(terms, lang) {
  if (!lang || lang === 'ko') return terms;
  const keep = terms.filter(t => !/[\uac00-\ud7a3]/.test(t) && (lang === 'ja' || !/[\u3040-\u30ff]/.test(t)));
  return keep.length ? keep : terms;
}
/* v694: 기사 제목의 실제 문자 체계(ko/ja/zh/latin…) — 선택 언어와 다른 기사는 '다른 언어 기사'로 표기(번역·원문 혼동 방지). */
function _artLang(title) {
  const t = String(title || '');
  if (/[\uac00-\ud7a3]/.test(t)) return 'ko';
  if (/[\u3040-\u30ff]/.test(t)) return 'ja';
  if (/[\u4e00-\u9fff]/.test(t)) return 'zh';
  if (/[\u0e00-\u0e7f]/.test(t)) return 'th';
  if (/[\u0400-\u04ff]/.test(t)) return 'ru';
  if (/[\u0900-\u097f]/.test(t)) return 'hi';
  return 'latin';
}
function _langMismatch(title, lang) {
  const a = _artLang(title), l = String(lang || 'ko');
  if (['ko', 'ja', 'zh', 'th', 'ru', 'hi'].indexOf(l) >= 0) return a !== l && !(l === 'zh' && a === 'ja');
  return a !== 'latin';   // en·es·fr·de·it·vi: 라틴 문자 기사만 같은 언어로 간주
}
/* v702 (추가보완 2차 B4): 같은 검색(언어판+검색어)은 동시에 1번만 외부 호출 — 결과는 복사본으로 나눔(호출자가 배열을 바꿔도 서로 영향 없음, 상태 태그 유지). */
const _gnInflight = new Map();
function _gnCopy(a) { const b = a.slice(); ['_st', '_at', '_err', '_retryAt'].forEach(k => { if (a[k] !== undefined) Object.defineProperty(b, k, { value: a[k], enumerable: false, writable: true, configurable: true }); }); return b; }
async function _gnewsSearch(q, loc) {
  const key = 'gn|' + (loc || '') + '|' + q;
  let p = _gnInflight.get(key);
  if (!p) { p = _gnewsSearchRaw(q, loc).finally(() => _gnInflight.delete(key)); _gnInflight.set(key, p); }
  return _gnCopy(await p);
}
async function _gnewsSearchRaw(q, loc) {
  // v677: loc='ja' → 일본어 판 검색(J리그 구단 경기 기사는 한국어 판에 집계 페이지만 잡힘). v694: 선택 언어별 판(_gnLocParams).
  const url = 'https://news.google.com/rss/search?q=' + encodeURIComponent(q) + '&' + _gnLocParams(loc);
  const ck = 'gn|' + (loc || '') + '|' + q; const hit = fbNewsCache.get(ck);
  if (hit && Date.now() - hit.t < 900000) return _gnTag(hit.items.slice(), hit.items.length ? 'ok' : 'empty', hit.t);   // 15분 캐시(성공 응답만 저장됨)
  if (Date.now() < _gnGuardPendingUntil) { _gnDiagPush({ q: q.slice(0, 60), status: 'guard-loading', items: 0 }); return await _gnFallback(q, loc, hit, 'guard-loading', ck); }
  if (Date.now() < _gnSearch429Until || (_gnSearch429Until && _gnProbe)) { _gnDiagPush({ q: q.slice(0, 60), status: 'circuit-open', items: hit ? hit.items.length : 0 }); return await _gnFallback(q, loc, hit, 'circuit-open', ck); }
  if (_gnSearch429Until && typeof _resolveGNews === 'function' && _resolveGNews._probe) { _gnDiagPush({ q: q.slice(0, 60), status: 'circuit-open', items: hit ? hit.items.length : 0 }); return await _gnFallback(q, loc, hit, 'circuit-open', ck); }   // v750 ②: 원문 변환 확인 요청 진행 중이면 검색 확인 요청을 따로 보내지 않음(전체 1건)
  const qf = _gnQFail.get(ck); if (qf && Date.now() < qf.until) { _gnDiagPush({ q: q.slice(0, 60), status: 'query-backoff', items: 0 }); return await _gnFallback(q, loc, hit, 'query-backoff', ck); }
  const probing = _gnSearch429Until > 0;
  if (probing && !_gWinOk('search')) return await _gnFallback(q, loc, hit, 'local-rate-limit', ck);   // v748 ②: 확인 요청도 공통 예산 안에서
  if (!probing && !_gTake('search')) return await _gnFallback(q, loc, hit, 'local-rate-limit', ck);
  if (probing) { _gnProbe = true; _gCalls.push({ t: Date.now(), kind: 'search', origin: _gOrigin() }); }
  const ctrl = new AbortController(); const to = setTimeout(() => ctrl.abort(), 6000); let phase = 'headers'; const t0 = Date.now();
  try {
    const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (LiveUp News)' }, signal: ctrl.signal });
    phase = 'body';
    const body = await r.text(); clearTimeout(to);
    if (!r.ok) {
      const kind = (r.status === 429 || r.status === 503) ? 'blocked-' + r.status : 'http-' + r.status;
      { const _rah = r.headers && r.headers.get && r.headers.get('retry-after'); if (_rah && kind.indexOf('blocked') === 0) { let _s = /^\d+$/.test(_rah.trim()) ? Number(_rah) : (Date.parse(_rah) - Date.now()) / 1000; if (isFinite(_s) && _s > 0) _gnRetryAfterMin = Math.min(120, Math.max(1, Math.ceil(_s / 60))); } }   // v740: 공급처 지정 대기
      if (kind.indexOf('blocked') === 0 || probing) _gnTrip(kind); else _gnQFailSet(ck, kind);
      if (probing && _gn429Until && Date.now() >= _gn429Until) _gn429Until = Math.max(_gn429Until, _gnSearch429Until);   // v750 ②: 확인 요청이 막히면 변환도 다시 대기(두 번째 확인 요청 없음)
      _gnDiagPush({ q: q.slice(0, 60), status: kind, ms: Date.now() - t0, bytes: body.length, items: 0, body: body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160) });
      return await _gnFallback(q, loc, hit, kind, ck);   // 오류 페이지를 '0건'으로 캐시하지 않음
    }
    if (!/<rss[\s>]|<channel[\s>]/i.test(body)) {   // 200이지만 RSS 아님(동의·오류 페이지) → 실패. 정상 0건으로 저장하지 않음.
      if (probing) _gnTrip('bad-body'); else _gnQFailSet(ck, 'bad-body');
      _gnDiagPush({ q: q.slice(0, 60), status: 'bad-body', ms: Date.now() - t0, bytes: body.length, items: 0, body: body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) });
      return await _gnFallback(q, loc, hit, 'bad-body', ck);
    }
    _gnRecover(); if (_gnQFail.delete(ck)) _gnGuardSave();
    if (probing && _gn429Until && Date.now() >= _gn429Until) { _gn429Until = 0; _gnGuardSave(); }   // v750 ②: 확인 요청(검색) 통과 → 끝난 변환 대기도 해제
    /* v736: 연결이 회복됐으므로 시간초과·연결 오류로 쉬던 다른 검색어도 즉시 다시 조회 가능(차단 응답으로 쉬는 검색어는 그대로). */
    { let _cl = 0; for (const [k, v] of _gnQFail) { if (v && /^timeout|^net-/.test(String(v.kind || ''))) { _gnQFail.delete(k); _cl++; } } if (_cl) _gnGuardSave(); }
    const items = parseGNews(body);
    _gnDiagPush({ q: q.slice(0, 60), status: r.status, ms: Date.now() - t0, bytes: body.length, items: items.length });
    fbNewsCache.set(ck, { t: Date.now(), items });
    if (fbNewsCache.size > 2000) fbNewsCache.delete(fbNewsCache.keys().next().value);
    if (items.length) _gncSave();   // v748 ①
    return _gnTag(items.slice(), items.length ? 'ok' : 'empty', Date.now());
  } catch (e) {
    clearTimeout(to); const kind = _gnErrKind(e, phase); const now = Date.now(); _gnFails = _gnFails.filter(t => now - t < 120000); _gnFails.push(now);
    /* v736 (뉴스 자동 복구): 시간초과·연결 오류는 그 검색어(경기)만 잠시 쉼 — Google 전체 차단을 걸지 않음.
       원인 — 운영 12/6 08:51Z: 배구 경기 검색 1건이 6초 시간초과 → 전체 Google 검색이 10분 멈춤(그동안 다른 종목 검색 19건 circuit-open).
       실제 차단 응답(429·503·비정상 본문)만 기존처럼 전체를 쉼. 시험 호출(probing) 중 시간초과도 전체 차단을 다시 걸지 않음. */
    _gnQFailSet(ck, kind);
    if (probing && _gnSearch429Until && /^timeouts$|^timeout-|^net-/.test(String(_gnTripReason || ''))) { _gnSearch429Until = 0; _gnTripReason = ''; _gnGuardSave(); }
    _gnDiagPush({ q: q.slice(0, 60), status: kind, ms: now - t0, items: 0 });
    if (kind === 'timeout-headers') _gnDnsCheck().catch(() => {});
    return await _gnFallback(q, loc, hit, kind, ck);
  } finally { if (probing) _gnProbe = false; }
}
/* Google 실패 시 — ① 이전 성공 캐시(시간 제한 없이, stale 표시+조회 시각) ② 네이버 뉴스 검색 API(키 설정 시, 한국어판만) ③ 빈 배열(failed) */
async function _gnFallback(q, loc, hit, why, ck) {
  const ra = _gnRetryAt(ck); { const st = _gnAls.getStore(); if (st && ra) st.retryAt = Math.max(st.retryAt || 0, ra); }
  if (hit && hit.items && hit.items.length) return _gnTag(hit.items.slice(), 'stale', hit.t, why, ra);
  const id = process.env.NAVER_CLIENT_ID, sec = process.env.NAVER_CLIENT_SECRET;
  if (!id || !sec || (loc && loc !== 'ko')) return _gnTag([], 'failed', 0, why, ra);   // v694: 네이버 대체 검색은 한국어 판에서만
  const nk = 'nv|' + q; const nh = fbNewsCache.get(nk); if (nh && Date.now() - nh.t < 900000) return _gnTag(nh.items.slice(), nh.items.length ? 'naver' : 'empty', nh.t);
  try {
    const nq = q.replace(/["()]/g, ' ').replace(/\s+OR\s+/g, ' ').replace(/\s+/g, ' ').trim();
    const ctrl = new AbortController(); const to = setTimeout(() => ctrl.abort(), 5000);
    const r = await fetch('https://openapi.naver.com/v1/search/news.json?display=30&sort=date&query=' + encodeURIComponent(nq), { headers: { 'X-Naver-Client-Id': id, 'X-Naver-Client-Secret': sec }, signal: ctrl.signal });
    clearTimeout(to);
    if (!r.ok) { _gnDiagPush({ q: q.slice(0, 60), status: 'naver-' + r.status, items: 0 }); return nh ? _gnTag(nh.items.slice(), 'stale', nh.t) : _gnTag([], 'failed', 0, 'naver-' + r.status); }
    const j = await r.json(); const strip = x => decodeEnt(String(x || '').replace(/<[^>]+>/g, ''));
    if (!j || !Array.isArray(j.items)) { _gnDiagPush({ q: q.slice(0, 60), status: 'naver-bad-body', items: 0 }); return _gnTag([], 'failed', 0, 'naver-bad-body'); }
    // 네이버 응답에는 대표 이미지 필드가 없음 → 이미지는 원문 og:image 조회로만(없으면 기본 이미지)
    const items = j.items.map(it => { let host = ''; try { host = new URL(it.originallink || it.link).hostname.replace(/^www\./, ''); } catch (e) {} return { title: strip(it.title), link: it.originallink || it.link || '', source: host, desc: strip(it.description).slice(0, 140), ts: Date.parse(it.pubDate) || 0, linkOk: !!it.originallink, via: 'naver' }; }).filter(x => x.title);
    _gnDiagPush({ q: q.slice(0, 60), status: 'naver-200', items: items.length });
    fbNewsCache.set(nk, { t: Date.now(), items }); if (items.length) _gncSave();   // v748 ①
    return _gnTag(items.slice(), items.length ? 'naver' : 'empty', Date.now());
  } catch (e) { _gnDiagPush({ q: q.slice(0, 60), status: 'naver-error', items: 0 }); return nh ? _gnTag(nh.items.slice(), 'stale', nh.t) : _gnTag([], 'failed', 0, 'naver-error'); }
}
/* v684: Google News 호출 결과 진단(최근 20건, 키·비밀값 없음) — /api/footballnews 응답 gdiag 와 /api/news/diag 로 확인 */
function _gnDiagPush(o) { o.at = new Date().toISOString(); _gnDiag.push(o); if (_gnDiag.length > 20) _gnDiag.shift(); }
function _gnDiagSummary() { const last = _gnDiag[_gnDiag.length - 1] || null; const by = {}; _gnDiag.forEach(d => { by[d.status] = (by[d.status] || 0) + 1; }); const nv = !!(process.env.NAVER_CLIENT_ID && process.env.NAVER_CLIENT_SECRET); return { last, byStatus: by, searchBackoffUntil: _gnSearch429Until ? new Date(_gnSearch429Until).toISOString() : '', backoffLevel: _gnLevel, levelAt: _gnLevelAt ? new Date(_gnLevelAt).toISOString() : null, lastOkAt: _gnLastOkAt ? new Date(_gnLastOkAt).toISOString() : null, circuitReason: _gnTripReason, resolveBackoffUntil: _gn429Until ? new Date(_gn429Until).toISOString() : '', dnsCheck: _gnDns, tripContext: _gnTripCtx, googleCalls: { perMinLimit: _GN_PER_MIN, last5m: _gCallSummary(300e3), last60m: _gCallSummary(3600e3) }, queryBackoff: [..._gnQFail.values()].filter(v => v.until > Date.now()).length, guardLoading: Date.now() < _gnGuardPendingUntil, guardStore: (typeof configCol !== 'undefined' && configCol) ? 'file+mongodb' : 'file', naverReady: nv, naver: nv ? 'configured' : 'blocked-config', cacheScope: 'process-memory + file(v748: 검색어별 마지막 성공 기사 파일 보존 — 재시작 후 이전 기사로 유지, 재배포 시 파일 초기화될 수 있음) — 원문 주소·대표 이미지는 파일+DB 보존(v710)', mediaStore: (function(){ let r=0,o=0; for (const [,c] of _glResolveCache) if (c&&c.v&&c.v.via==='publisher') r++; for (const [,c] of ogCache) if (c&&c.img) o++; return { resolved: r, images: o, restored: _nmLoaded }; })() }; }
app.get('/api/news/lastgood', (req, res) => { res.set('Cache-Control', 'no-store'); const q = String(req.query.q || '').toLowerCase().slice(0, 60);
  const keys = [..._NLG.entries()].filter(([k]) => !q || k.toLowerCase().indexOf(q) >= 0).slice(0, 80).map(([k, v]) => ({ key: k, at: new Date(v.t).toISOString(), items: v.items.length, restored: !!v.restored, firstLinkLen: v.items[0] && v.items[0].link ? String(v.items[0].link).length : 0 }));
  res.json({ ok: true, file: _NLG_FILE.split(/[\\/]/).pop(), entries: _NLG.size, write: _nlgLog.write, read: _nlgLog.read, keys }); });
app.get('/api/news/diag', (req, res) => { res.set('Cache-Control', 'no-store'); res.json({ ok: true, ..._gnDiagSummary(), budget5m: { used: _gWinUsed(), cap: _GN_PER_5MIN, resolveReserve: _GN_RESOLVE_RESERVE }, resolveWaitUntil: _gn429Until ? new Date(_gn429Until).toISOString() : '', resolveProbe: !!_resolveGNews._probe, lastGood: { file: _GNC_FILE.split(/[\\/]/).pop(), restored: _gncLoaded, entries: [...fbNewsCache.values()].filter(c => c && c.items && c.items.length).length, savedAt: _gncSavedAt ? new Date(_gncSavedAt).toISOString() : '' }, recent: _gnDiag.slice(-10), fbTrace: (typeof _fbnTraceLog !== 'undefined' ? _fbnTraceLog.slice(-10) : []), respReuse: (typeof _fbnResp !== 'undefined' ? _fbnResp.size : 0), vbKeep: _vbKeep ? { n: _vbKeep.items.length, at: new Date(_vbKeep.at).toISOString(), savedAt: _vbKeep.savedAt ? new Date(_vbKeep.savedAt).toISOString() : '' } : null }); });   // v741: 경기 개요 뉴스 단계 기록·재사용 응답 수
// 정확 구문 OR 쿼리(과매칭 방지). terms: 표시/검색용 문자열 배열.
function _orPhrase(terms) { return terms.filter(Boolean).map(t => '"' + String(t).replace(/"/g, '') + '"').join(' OR '); }
// 관련성: 제목/요약에 팀 용어가 '경계 있는 토큰'으로 등장할 때만 직접 기사로 인정.
//   단순 부분일치 금지(오매칭 방지): '우라와'가 '히우라와(야구)·우라와학원(학교)·오우라와(특허)'에 섞이는 사례 제거.
//   한글은 앞경계(한글/영숫자 앞 글자 금지) + 뒤경계(조사 또는 비한글 허용)로 판정. 리그 명칭 등 짧은 모호어도 동일 적용.
const _KPART = '은는이가을를와과의에도만로까서고나란라랑야여께';
const _reCache = new Map();
function _termRe(term) {
  const key = 't|' + term; const c0 = _reCache.get(key); if (c0 !== undefined) return c0;
  const t = String(term || '').toLowerCase().trim(); if (!t) { _reCache.set(key, null); return null; }
  const scr = x => /[가-힣]/.test(x) ? 'k' : (/[a-z0-9]/.test(x) ? 'l' : (/[぀-ヿ一-鿿]/.test(x) ? 'j' : 'o'));
  let core = '';
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    core += (ch === ' ') ? '\\s+' : ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (i < t.length - 1) { const a = scr(t[i]), b = scr(t[i + 1]); if (a !== b && a !== 'o' && b !== 'o') core += '\\s*'; }
  }
  let re = null;
  try { re = new RegExp('(?<![0-9a-z가-힣])' + core + '(?=$|[^가-힣]|[' + _KPART + '])', 'i'); } catch (e) { re = null; }
  _reCache.set(key, re); return re;
}
function _relevant(it, termSets) {
  /* v740: 라틴 악센트 무시(Gijón=Gijon, Atlético=Atletico, Castellón=Castellon) — Google 검색은 악센트를 같은 글자로 찾아 오지만 관련 판정은 글자 그대로 비교해 버리던 차이 제거. 한글·일본어는 NFD→NFC로 원래대로 복원. */
  const _fold = x => String(x || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC');
  const text = _fold(String((it.title || '') + ' ' + (it.desc || ''))).toLowerCase();
  return termSets.every(set => set.some(term0 => { const term = _fold(term0); const re = _termRe(term); return re ? re.test(text) : _fbNorm(text).includes(_fbNorm(term)); }));
}
function _dedup(list) { const seen = new Set(); const out = []; for (const it of list) { const k = _fbNorm(it.title).slice(0, 48); if (!k || seen.has(k)) continue; seen.add(k); out.push(it); } return out; }
// 성인 1군 경기와 무관한 기사 제외: 유스·하위·여자팀·리저브.
const _EXCL_RE = /유스|유소년|청소년|\bU-?1[0-9]\b|\bU-?2[0-3]\b|고교|고등부|학원축구|챌린지리그|주니어|리저브|reserve|youth|여자|여성|우먼|women|womens|wk리그|we리그|위리그|we ?league|wk-?league|여자부|레지나|regina|벨레자|beleza|마이나비|mynavi|이나크|inac|나데시코|nadeshiko/i;
// 축구 맥락 단서(팀 뉴스에서 '지명·도시 동명이의' 노이즈 제거용). 하나라도 있으면 축구 기사로 인정.
const _FBCUE_RE = /축구|k리그|k-?league|j리그|j-?league|감독|구단|선수단|이적|원정|홈경기|승점|리그컵|르방컵|acl|챔피언스리그|우승|프리뷰|라인업|선발 명단|골키퍼|미드필더|수비수|공격수|도움|해트트릭|득점|실점|은퇴식|경기력|맞대결|프로축구|fc\b|united|시티즌|스틸러스|블루윙즈|상무|하나은행|전북 현대|레즈|엘로|선수가|선수는/i;
// 프리뷰/맞대결 예고 단서: 제목·요약에 상대팀명이 없어도(본문에만 명시) 이번 경기 기사로 승격 판정하는 데 사용.
const _PREVIEW_RE = /프리뷰|미리보기|프리 ?매치|맞대결|관전 ?포인트|예상 ?(라인업|선발|스코어)|선발 ?예상|격돌|대격돌|최종전|홈 ?최종|킥오프|선취|연승 ?도전|승격 ?도전|승리 ?도전|반등|노린다|겨룬다|격돌한다|원정 ?길|원정 ?나선|홈에서 ?맞|를 ?상대로|와 ?격돌|과 ?격돌/i;
// 경기일 창 안 여부(프리뷰 승격용 — 본창보다 약간 타이트: −6 ~ +2일).
function _inMatchWin(it, matchTs, lo, hi) { if (!matchTs || !it.ts) return false; const d = (it.ts - matchTs) / 86400000; return d >= (lo == null ? -6 : lo) && d <= (hi == null ? 2 : hi); }
function _lgHit(txt, lgTerms) { const t = _fbNorm(txt); return (lgTerms || []).some(x => { const n = _fbNorm(x); return n.length >= 2 && t.includes(n); }); }
// 이번 경기 직접 기사 판정: 제외군 + 게시일이 경기일 창(−8일~+3일) 안.
// v673: 경기 결과·하이라이트 집계 페이지(기사 아님)는 경기·팀 기사 자리에서 제외
const _NOTARTICLE_RE = /경기 결과[·・ ]*하이라이트|하이라이트[·・ ]*골 기록|라이브 ?스코어|live ?score|match result|head to head|h2h stats|vs .{1,40} (prediction|odds)|배당|중계 일정|official ?site$|オフィシャルサイト$|公式サイト$/i;   // v679: 구단 공식 홈페이지 항목(기사 아님) 제외
const _NOTARTICLE_SRC = /懂球帝|dongqiudi|flashscore|sofascore|aiscore|livescore|fotmob|besoccer|soccerway|forebet|betexplorer|oddsportal/i;
/* v718: 기사 아닌 '데이터 페이지' 공통 판정 — 실측 12/3 라이언 시티–타이포 개요(Forza Football):
   "이용불가능한 플레이어 - Lion City Sailors"(부상자 목록), "순위 표 - Adelaide United"(순위표), "Adelaide United - Wofoo Tai Po (3-0), AFC Champions League Two 2026, International Clubs"(경기 결과)가
   Google 뉴스 검색 결과로 들어와 팀·리그 기사로 표시됨. 원인: ① 출처 차단 목록에 데이터 사이트(Forza Football 등) 누락 ② 제목 판정이 '경기 결과·하이라이트' 등 일부 한국어 문구만 검사.
   → 출처(데이터·통계 사이트)와 '페이지 종류 - 팀/대회' 제목 형식, '팀 - 팀 (점수)' 결과 페이지 형식을 언어 무관하게 판정. 특정 기사 제목을 개별 차단하지 않음. */
function _isArticle(it) {
  // 판정 규칙은 함수 안에 둠(다른 모듈·검사에서 이 함수만 떼어 써도 동작)
  const DS = _isArticle._ds || (_isArticle._ds = /forza ?football|forzafootball|transfermarkt|fbref|whoscored|footystats|365scores|livesport|scoreaxis|worldfootball|footballdatabase|soccer24|fctables|soccerstats|playmakerstats|zerozero/i);
  const KIND = '(이용\\s?불가능한\\s?(플레이어|선수)|부상(자|\\s?선수)?\\s?(명단|목록)?|결장(자|\\s?선수)?|출전\\s?불가|순위\\s?표|순위|리그\\s?순위|일정|경기\\s?일정|결과|경기\\s?결과|선수단|선수\\s?명단|스쿼드|통계|기록|라인업|선발\\s?명단|이적\\s?(현황|목록)|unavailable players|injur(y|ies)( list)?|suspensions?|standings|(league )?table|fixtures?|results|schedule|squad|roster|stats|statistics|line-?ups?|transfers|clasificaci[oó]n|plantilla|calendario|resultados|classement|effectif|tabelle|kader|spielplan|classifica|rosa|順位表|日程|結果|メンバー|积分榜|赛程|阵容)';
  const DT = _isArticle._dt || (_isArticle._dt = new RegExp('^\\s*' + KIND + '\\s*[-–—|:：]\\s*\\S', 'i'));
  const SP = /^[^|()]{2,60}\s[-–—]\s[^|()]{2,60}\s\(\d{1,2}\s?[-–:]\s?\d{1,2}\)\s*(,|$|[-–—|])/;   // "팀 - 팀 (3-0), 대회 2026, …" 결과 페이지
  let host = ''; try { host = new URL(it.link).hostname; } catch (e) {}
  const t = String(it.title || ''); const src = String(it.source || '') + ' ' + host;
  const PRED = /(축구|승부|경기)\s?예측\s*$|\s대\s.{2,40}\s예측\s*$|예상\s?배당|베팅\s?팁|betting\s?tips?/i;   // v721: 경기 예측(배팅 정보) 페이지 — 운영 12/3 '브렌트포드 대 아스날 축구 예측'
  return !(_NOTARTICLE_RE.test(t) || _NOTARTICLE_SRC.test(src) || DS.test(src) || DT.test(t) || SP.test(t) || PRED.test(t)); }
/* v718: 발행일 검증 — 날짜 없음·숫자 아님·2000년 이전·현재보다 1일 넘게 미래면 신뢰 불가 */
function _tsValid(it) { const ts = it && it.ts; return typeof ts === 'number' && isFinite(ts) && ts > 946684800000 && ts <= Date.now() + 86400000; }
function _newsItemOk(it) { return !!it && _isArticle(it) && _tsValid(it); }
/* v706 (후속 §1A): 종목·기사 유형·시기 판정.
   원인(운영 재현 2026-12-02 오르두스포르–카라금루크): 리그 섹션 필터가 '대회명 문자열 일치(_relevant)'+유스·여자 제외만 검사 →
   ① '터키 컵' 문자열이 같은 여자배구 기사(김연경) 통과 ② 리그 경로에는 _isArticle(통계·집계 페이지 제외)이 빠져 FotMob 통계 통과
   ③ 팀 섹션은 게시일 상한이 없어 2013년 동명 구단 기사 통과. → 종목 단서·기사 유형·게시 시기를 별도 판정. */
const _FB_STRICT_RE = /축구|풋볼|football|soccer|fútbol|futbol|futebol|fussball|fußball|calcio|サッカー|足球|\bFC\b|\bF\.C\.|K리그|J리그|Jリーグ|中超|프리미어리그|라리가|분데스리가|세리에\s?A|리그앙|챔피언스리그|유로파리그|컨퍼런스리그|premier league|la ?liga|bundesliga|serie a\b|ligue 1|champions league|europa league|conference league|\bMLS\b|eredivisie|s[üu]per lig|liga mx|brasileir|k ?league|j\.? ?league|a-league|fa cup|\bEFL\b|copa del rey|dfb-pokal|coppa italia|coupe de france|t[üu]rkiye kupas|ziraat|골키퍼|해트트릭|페널티킥|프리킥|코너킥|오프사이드|공격수|미드필더|수비수|스트라이커|윙어|센터백|풀백|선제골|결승골|동점골|멀티골|추가골|자책골|goalkeeper|striker|midfielder|defender|hat-?trick|clean sheet|futbolcu|teknik direkt[öo]r|\bgol(ü|e|es|s)?\b/i;
const _OTHER_SPORT_RE = /배구|volleyball|voleybol|vôlei|농구|basketball|basketbol|\bNBA\b|\bKBL\b|WKBL|야구|baseball|\bKBO\b|\bMLB\b|핸드볼|handball|하키|hockey|\bNHL\b|e스포츠|esports|테니스|tennis|골프|golf|배드민턴|badminton|탁구|당구|족구|풋살|futsal|럭비|rugby|크리켓|cricket/i;
function _sportOk(it) { if (it && it._feedSport === 'soccer') return true;
  if (/e-?sports?\b|esport|게이밍|gaming/i.test(String((it && it.source) || ''))) return false;   // v721: e스포츠 매체 기사(운영 12/3 첼시–팰리스 리그 뉴스 'Sheep Esports · Vengeance Esports 0–3 HydraCor') — 요약에 'Premier League'가 있어 축구로 오판   // v720: ESPN '축구' 피드에서 온 기사는 종목이 이미 축구로 확정('handball'=핸드볼 반칙 등 축구 용어로 오판 방지, 운영 12/3 'Gyökeres handball vs. Man City' 제외 재현). 다른 경로는 그대로
  const tx = (it.title || '') + ' ' + (it.desc || ''); return !(_OTHER_SPORT_RE.test(tx) && !_FB_STRICT_RE.test(tx.replace(_OTHER_SPORT_RE, ' '))); }
// 리그 섹션: 대회명이 종목 공용('컵'·'리그')일 수 있어 축구 단서가 있는 기사만(종목 오분류 방지). 여자 대회를 이유로 일괄 배제하지 않음(여자 제외는 기존 _EXCL_RE 정책 그대로).
/* v711: EPL 리그 뉴스에 'Canadian Premier League' 기사가 섞인 경로 — 리그 검색어가 'Premier League'(국가명 제거)라 _relevant가 부분 일치로 통과.
   → 선택 리그가 잉글랜드 프리미어 리그일 때만, 'Premier League' 앞에 다른 나라 수식어가 붙은 기사(캐나다·러시아·이집트 등)를 제외. 다른 리그·다른 판정은 그대로. */
const _EPL_SEL_RE = /english\s*premier\s*league|잉글랜드\s*프리미어\s*리그|^premier\s*league$|\bEPL\b/i;
const _FOREIGN_PL_RE = /\b(canadian|canada|russian|egyptian|ukrainian|israeli|kuwaiti|lebanese|bangladesh(?:i)?|welsh|cymru|northern\s+irish|nifl|hong\s*kong|maltese|armenian|belarusian|belarus|kazakh(?:stan)?|ghana(?:ian)?|nigeria(?:n)?|npfl|jamaica(?:n)?|barbados|bahrain(?:i)?|syrian|tanzanian|kenyan|zambian|zimbabwe(?:an)?|ugandan|ethiopian|mauritian|malawi(?:an)?|pakistan(?:i)?|indian|iraqi|iranian|jordanian|palestinian|libyan|singapore|scottish|south\s+african|australian\s+npl|caribbean|gibraltar|bhutan(?:ese)?|nepal(?:i)?|sri\s+lankan|afghan|tajik|kyrgyz|uzbek|cambodian|myanmar|solomon|fiji(?:an)?|vanuatu|samoa(?:n)?|tonga(?:n)?|papua)\s+premier\s+league\b|(?:캐나다|러시아|이집트|우크라이나|이스라엘|쿠웨이트|레바논|방글라데시|웨일스|북아일랜드|홍콩|몰타|아르메니아|벨라루스|카자흐스탄|가나|나이지리아|자메이카|바레인|시리아|탄자니아|케냐|잠비아|짐바브웨|우간다|에티오피아|인도|파키스탄|이라크|이란|요르단|팔레스타인|리비아|싱가포르|스코틀랜드|남아공|지브롤터)\s*프리미어\s*리그|\bCanPL\b/i;
function _lgForeignOk(it, league) { if (!_EPL_SEL_RE.test(String(league || ''))) return true; const tx = (it.title || '') + ' ' + (it.desc || ''); return !_FOREIGN_PL_RE.test(tx); }
function _leagueArticleOk(it) { const tx = (it.title || '') + ' ' + (it.desc || ''); return _isArticle(it) && _sportOk(it) && _FB_STRICT_RE.test(tx); }
// 시기: 기준일(경기일 또는 오늘)에서 365일 넘은 기사는 팀·리그 섹션에 넣지 않음(동명 구단 과거 기사·지난 시즌 통계 방지).
function _fresh(it, refTs, days) { if (!it || !it.ts) return true; const ref = refTs || Date.now(); return (ref - it.ts) <= (days || 365) * 86400000; }
// 결과 링크가 통계·집계 사이트로 해석된 경우(검색 제목만으로 못 거른 경우) 응답에서 제외
function _articleHostOk(it) { try { const h = new URL(it.link).hostname; return !_NOTARTICLE_SRC.test(h); } catch (e) { return true; } }
function _thisMatch(items, matchTs) {
  items = (items || []).filter(_isArticle);
  const DAY = 86400000;
  return items.filter(it => {
    const txt = (it.title || '') + ' ' + (it.desc || '');
    if (_EXCL_RE.test(txt)) return false;
    if (!_sportOk(it)) return false;   // v706: 타 종목 제외
    if (matchTs && it.ts) { const d = (it.ts - matchTs) / DAY; if (d < -8 || d > 3) return false; }
    return true;
  });
}
// 팀 뉴스 필터: 제외군 아님 + (풀네임 매칭이면 통과, 짧은 지명성 용어는 축구 단서 필요).
function _teamNews(items, teamTerms, refTs) {
  items = (items || []).filter(_isArticle);   // v673: 결과 집계 페이지 제외
  return items.filter(it => {
    const txt = (it.title || '') + ' ' + (it.desc || '');
    if (_EXCL_RE.test(txt)) return false;
    if (!_sportOk(it) || !_fresh(it, refTs, 365)) return false;   // v706: 타 종목·1년 넘은 기사 제외
    // 구단 풀네임/영문/별칭이 들어있거나(명확), 아니면 축구 단서가 있어야 함(도시 동명이의 제거).
    const longHit = teamTerms.some(t => String(t).replace(/\s/g, '').length >= 5 && _relevant({ title: txt }, [[t]]));
    return longHit || _FBCUE_RE.test(txt);
  });
}
/* v741 (12/7 2차 ② 뉴스 0건 원인): 경기 개요 팀 기사의 단계별 통과 수와 빠진 기사 표본(제목·날짜·단계)을 남김.
   외부 호출 없음. 응답 trace + /api/news/diag fbTrace(최근 20건)로 자연 유입만으로 '받았는지 / 어느 단계에서 빠졌는지' 확인. */
const _fbnTraceLog = [];
function _fbnTrace(raw, terms, refTs, nowTs) {
  const st = { received: (raw || []).length }, drop = [];
  let cur = raw || [];
  const step = (name, fn) => { const keep = []; cur.forEach(it => { if (fn(it)) keep.push(it); else if (drop.length < 6) drop.push({ stage: name, title: String(it.title || '').slice(0, 90), date: it.ts ? new Date(it.ts).toISOString().slice(0, 10) : '' }); }); cur = keep; st[name] = keep.length; };
  step('article', _isArticle);
  step('notYouthWomen', it => !_EXCL_RE.test((it.title || '') + ' ' + (it.desc || '')));
  step('football', it => _sportOk(it));
  step('within1y', it => _fresh(it, refTs, 365));
  step('teamOrCue', it => { const txt = (it.title || '') + ' ' + (it.desc || ''); return terms.some(t => String(t).replace(/\s/g, '').length >= 5 && _relevant({ title: txt }, [[t]])) || _FBCUE_RE.test(txt); });
  step('within30d', it => !it.ts || ((nowTs || Date.now()) - it.ts) <= 30 * 86400000);
  return { stages: st, dropped: drop };
}
// 같은 사건의 재게시/다른 각도 기사 묶기: 토큰 겹침(자카드) 또는 핵심어(인물·사건) 공유로 판정.
//   매체별 리워딩·다른 각도의 같은 소식을 1건으로. 다른 프리뷰/결과(핵심어 다름)는 분리 유지.
const _STOP = new Set(['the', 'and', 'for', 'with', '에서', '경기', '대한', '관련', '위해', '오늘', '선수', '그리고']);
// 핵심어에서 제외할 일반 스포츠·수식어(2글자는 길이로 이미 제외 → 팀·도시명 자동 제외).
const _GENERIC = new Set(['프로축구', '홈경기', '원정경기', '마지막', '다양한', '이벤트', '경기력', '현장에서', '하이라이트', '인터뷰', '풀타임', '라인업', '출전명단', '베스트', '승강', '플레이오프', '시즌', '리그', '라운드', '우승', '순위', '기록', '영상', '사진', '포토']);
function _tokset(it) { return new Set(String(it.title || '').toLowerCase().replace(/[^가-힣a-z0-9 ]/g, ' ').split(/\s+/).filter(w => w.length >= 2 && !_STOP.has(w))); }
function _keyset(it) { return new Set(String(it.title || '').toLowerCase().replace(/[^가-힣a-z0-9 ]/g, ' ').split(/\s+/).filter(w => w.length >= 3 && !_GENERIC.has(w))); }
function _jac(a, b) { if (!a.size || !b.size) return 0; let inter = 0; a.forEach(x => { if (b.has(x)) inter++; }); return inter / (a.size + b.size - inter); }
function _sharedKeys(a, b) { let n = 0; a.forEach(x => { if (b.has(x)) n++; }); return n; }
function _simTo(tok, keptToks, thr) { return keptToks.some(kt => _jac(tok, kt) >= (thr || 0.5)); }
// v720: ign = 이 섹션 양 팀 이름 단어. 팀 이름은 모든 기사에 들어가므로 '같은 소식' 핵심어로 세지 않음
//   (운영 12/3: 'Liverpool…Iraola' 기사가 'Liverpool win late'와 liverpool+win 2개 공유로 같은 소식 처리돼 빠짐). 자카드 규칙은 그대로.
function _dedupStory(list, ign) {
  const kept = [], toks = [], keys = [];
  for (const it of list) {
    const tk = _tokset(it), ky = _keyset(it); if (ign && ign.size) ign.forEach(w => ky.delete(w));
    // 자카드 유사 OR 핵심어(인물+사건 등) 2개 이상 공유 → 같은 소식으로 간주.
    let dup = false;
    for (let i = 0; i < kept.length; i++) { if (_jac(tk, toks[i]) >= 0.5 || _sharedKeys(ky, keys[i]) >= 2) { dup = true; break; } }
    if (dup) continue;
    kept.push(it); toks.push(tk); keys.push(ky);
  }
  return kept;
}
// 상대팀 느슨 언급(‘광주전/광주 원정’ 등 포함) — 이미 홈팀 기사+창 안이라 느슨해도 안전.
// v673: 한글 구단명은 'FC·축구단' 꼬리를 뗀 도시 어간도 인정('광주 FC' → '광주전'). 은퇴식 기사(포항 '광주전 은퇴식')가 이번 경기에서 빠지던 원인.
function _koStem(x) { const s = String(x || '').replace(/\s*(FC|fc|에프씨|축구단|유나이티드|시티|스틸러스|현대|하나시티즌)$/g, '').trim(); return /[가-힣]/.test(s) && s.length >= 2 ? s : ''; }
// v674: 도시 어간('광주')만으로 맞은 경우는 축구 문맥(축구·K리그·FC·경기·골·감독·선수·라운드·원정·홈·전 등)이 있어야 인정 — 광주시 일반·타 종목 기사 제외.
const _FB_CTX_RE = /축구|K리그|K리그1|J리그|FC|fc|에프씨|라운드|원정|홈경기|골|감독|선수|킥오프|스틸야드|득점|승점|리그|전\b|[가-힣]{2}전[ \s,.'"’”…·]|football|soccer|サッカー/;
const _NONFB_RE = /야구|타이거즈|농구|배구|페퍼|AI페퍼스|핸드볼|e스포츠|광역시장|시의회|구청|교육청|부동산|아파트|날씨/;
function _mentionsLoose(it, terms) {
  const raw = (it.title || '') + ' ' + (it.desc || ''); const t = _fbNorm(raw);
  if (terms.some(x => { const n = _fbNorm(x); return n.length >= 2 && t.includes(n); })) return true;
  const stems = terms.map(_koStem).filter(Boolean);
  if (!stems.some(x => { const n = _fbNorm(x); return n.length >= 2 && t.includes(n); })) return false;
  const stemCtx = stems.some(x => new RegExp(x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*(전|원정|FC|에프씨|과의|와의|상대)').test(raw));
  return (stemCtx || _FB_CTX_RE.test(raw)) && !(_NONFB_RE.test(raw) && !/축구|K리그|FC/.test(raw));
}
// Google News RSS 링크 → 실제 언론사 URL 해결.
//   원인 확정(v660): 서버(Render) IP는 Google이 HTTP 429로 차단 → 기사 페이지 HTML 미수신 → 서명(data-n-a-sg) 없음 → batchexecute 디코드 불가.
//   그러나 사용자 브라우저/폰에서 Google News URL은 클라이언트에서 발행사로 정상 리다이렉트됨(스포츠경향 등 검증 완료).
//   → 전략: 서버 디코드는 '베스트에포트'(200 수신 시 발행사 직링크 반환). 실패하면 Google News URL 자체를 **클릭 가능(ok:true)**으로 반환(사용자 기기에서 원문 도달).
//   비구글 URL(ESPN 등)은 그대로 통과. 1일 캐시.
const _UAW = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const _GHDR = { 'User-Agent': _UAW, 'Cookie': 'CONSENT=YES+cb; SOCS=CAISNQgDEitib3E', 'Accept-Language': 'en-US,en;q=0.9' };   // 구글 동의 인터스티셜 우회
const _glResolveCache = new Map();
/* v710 (뉴스 대표사진 §1): 원인 — 원문 주소 확인 결과(_glResolveCache)와 대표 이미지(ogCache)가 프로세스 메모리에만 있어
   배포·재시작마다 비워짐(운영 cacheScope='process-memory'). 재시작 직후 모든 기사를 다시 Google에서 원문 확인 → 몇 건 만에 429 → 사진 전부 공란.
   조치 — 정상으로 확인된 것만(원문 주소=publisher, 같은 주소의 대표 이미지) 기존 보호 상태와 같은 방식(파일+DB)으로 저장·복원.
   실패·대기 결과는 저장하지 않음. Google 호출 경로·한도·대기는 그대로(복원된 항목은 Google을 다시 부르지 않으므로 호출이 줄어듦). */
const _NEWS_MEDIA_FILE = process.env.NEWS_MEDIA_FILE || path.join(_osMod.tmpdir(), 'liveup_news_media.json');
let _nmSaveT = null, _nmLoaded = { file: 0, db: 0 };
function _nmData() {
  const now = Date.now(), r = [], o = [];
  for (const [k, c] of _glResolveCache) if (c && c.v && c.v.via === 'publisher' && now - c.t < 86400000) r.push([k, c.v.url, c.t]);
  for (const [u, c] of ogCache) if (c && c.img && now - c.t < 86400000) o.push([u, c.img, c.st || '', c.t]);
  return { v: 1, at: now, r: r.slice(-1500), o: o.slice(-1500) };
}
function _nmApply(d) { if (!d || d.v !== 1) return 0; const now = Date.now(); let n = 0;
  (d.r || []).forEach(([k, url, t]) => { if (!k || !url || now - t >= 86400000) return; const c = _glResolveCache.get(k); if (c && c.t >= t) return; _glResolveCache.set(k, { t, v: { url, ok: true, via: 'publisher' } }); n++; });
  (d.o || []).forEach(([u, img, st, t]) => { if (!u || !img || now - t >= 86400000) return; const c = ogCache.get(u); if (c && c.t >= t && c.img) return; ogCache.set(u, { t, img, st: st || 'ok' }); n++; });
  return n; }
function _nmSave() { if (_nmSaveT) return; _nmSaveT = setTimeout(() => { _nmSaveT = null; const d = _nmData();
    try { fs.writeFile(_NEWS_MEDIA_FILE, JSON.stringify(d), () => {}); } catch (e) {}
    try { if (typeof configCol !== 'undefined' && configCol) configCol.updateOne({ _id: 'news_media' }, { $set: { v: d } }, { upsert: true }).catch(() => {}); } catch (e) {}
  }, 20000); if (_nmSaveT.unref) _nmSaveT.unref(); }
try { _nmLoaded.file = _nmApply(JSON.parse(fs.readFileSync(_NEWS_MEDIA_FILE, 'utf8'))); } catch (e) {}
async function _nmLoadDb() { try { if (typeof configCol !== 'undefined' && configCol) { const doc = await configCol.findOne({ _id: 'news_media' }); if (doc && doc.v) _nmLoaded.db = _nmApply(doc.v); } } catch (e) {} }
// Google News 기사 URL을 사용자 브라우저가 발행사로 리다이렉트할 수 있는 정식 형태로 정규화(한국어 로케일 부여).
function _gnewsCanon(id, origLink) {
  const path = /\/read\//.test(origLink || '') ? 'read' : 'rss/articles';
  return 'https://news.google.com/' + path + '/' + id + '?oc=5&hl=ko&gl=KR&ceid=KR:ko';
}
let _gn429Until = 0; let _gnResolveLevel = 0;   // v721: 원문 주소 변환(resolve) 전용 대기 단계(10→20→40→60분)
// v706 (후속 §1B): batchexecute 응답에서 발행사 URL 추출 — JSON 해석 우선(이스케이프 복원 포함), 정규식은 보조.
function _gnUnesc(u) { let x = String(u || ''); for (let i = 0; i < 3; i++) { const y = x.replace(/\\+u([0-9a-fA-F]{4})/g, (m, h) => String.fromCharCode(parseInt(h, 16))).replace(/\\+\//g, '/'); if (y === x) break; x = y; } return x; }
function _gnExtractUrl(txt) {
  const t = String(txt || '');
  try {
    for (const line of t.split('\n')) {
      const L = line.trim(); if (L[0] !== '[') continue;
      let arr; try { arr = JSON.parse(L); } catch (e) { continue; }
      const stack = [arr];
      while (stack.length) { const v = stack.pop();
        if (Array.isArray(v)) { if (v[0] === 'garturlres' && typeof v[1] === 'string' && /^https?:/.test(v[1])) return v[1]; v.forEach(z => stack.push(z)); }
        else if (typeof v === 'string' && v.indexOf('garturlres') >= 0) { try { stack.push(JSON.parse(v)); } catch (e) {} } }
    }
  } catch (e) {}
  const m = t.match(/garturlres\\*",\\*"(https?:(?:[^"\\]|\\+u[0-9a-fA-F]{4}|\\+\/)+)/);
  return m ? _gnUnesc(m[1]) : '';
}
// v706 (후속 §1B): 기사 식별값이 빠진 주소(값 없는 idxno·ncd·no 등) — 정상 원문으로 표시하지 않음.
const _ID_KEYS = /^(idxno|ncd|no|aid|oid|nid|sid|seq|idx|id|artid|article_?id|article_?no|news_?id|news_?no|newsid|code|key|num|arcid|cntntsid)$/i;
function _urlIdOk(u) {
  let U; try { U = new URL(u); } catch (e) { return false; }
  const q = U.search.replace(/^\?/, ''); if (!q) return true;
  for (const part of q.split('&')) { if (!part) continue; const eq = part.indexOf('='); const k = decodeURIComponent(eq < 0 ? part : part.slice(0, eq)); const v = eq < 0 ? '' : part.slice(eq + 1); if (_ID_KEYS.test(k) && !v) return false; if (eq < 0 && /^[a-z_]{2,12}$/i.test(k) && /article|view|read|news/i.test(U.pathname)) return false; }
  return true;
}
const _NOTFOUND_RE = /기사를\s*찾을\s*수\s*없|존재하지\s*않는\s*기사|삭제된\s*기사|페이지를\s*찾을\s*수\s*없|요청하신\s*페이지(를|가)|잘못된\s*접근|page\s*not\s*found|404\s*not\s*found|article\s*not\s*found|記事が見つかりません/i;
/* v741: 원문 주소 해석(기사 1건 = Google 호출 최대 2회)도 검색과 같은 Google 한도를 씀 → ① 같은 기사 동시 해석은 1회 ② 전체 대기 후 확인 요청(시험 검색)이 끝나기 전엔 해석 안 함
   ③ 한 요청에서 새로 해석하는 기사는 최대 4건(나머지는 Google 기사 주소 그대로 — 눌러서 열 수 있음, 다음 조회 때 이어서 해석). */
async function _resolveGNews(link) {
  const _glInflight = _resolveGNews._inf || (_resolveGNews._inf = new Map());
  const _m0 = /\/(?:articles|read)\/([^?\/]+)/.exec(String(link || '')); const _ik = _m0 ? _m0[1] : '';
  if (_ik && _glInflight.has(_ik)) return await _glInflight.get(_ik);
  const _p = _resolveGNews0(link); if (_ik) { _glInflight.set(_ik, _p); _p.finally(() => _glInflight.delete(_ik)).catch(() => {}); }
  return await _p;
  async function _resolveGNews0(link) {
  if (!link) return { url: '', ok: false };
  if (!/news\.google\.com\/(rss\/)?(articles|read)/.test(link)) return { url: link, ok: /^https?:/.test(link) };
  const idm = link.match(/\/(?:articles|read)\/([^?\/]+)/); if (!idm) return { url: link, ok: false };
  const id = idm[1];
  const ck = 'gl|' + id; const c = _glResolveCache.get(ck); if (c && Date.now() - c.t < (c.v && c.v.via === 'publisher' ? 86400000 : 900000)) return c.v;   // v680: 해결 실패(Google URL 유지)는 15분만 캐시 — 종전 24시간 캐시로 한 번 막히면 하루 동안 원문·이미지 미취득
  // 폴백: 디코드 실패해도 Google News URL은 사용자 기기에서 발행사로 리다이렉트되므로 클릭 가능하게 둔다.
  const gurl = _gnewsCanon(id, link);
  let out = { url: gurl, ok: true, via: 'gnews' };
  if (_gnSearch429Until > 0 || (typeof _gnProbe !== 'undefined' && _gnProbe)) return out;   // v741: 전체 대기 중이거나 끝난 뒤 시험 검색이 아직 성공하지 않았으면 해석 보류(캐시 안 함 — 회복 후 바로 해석)
  { const _st = (typeof _gnAls !== 'undefined') ? _gnAls.getStore() : null; if (_st) { _st.resN = (_st.resN || 0) + 1; if (_st.resN > 4) return out; } }   // v741: 요청당 새 해석 최대 4건
  if (Date.now() < _gn429Until || Date.now() < _gnGuardPendingUntil) { _glResolveCache.set(ck, { t: Date.now(), v: out }); return out; }
  /* v748 ② 대기 종료 후 확인 요청 1건: 원문 변환 대기가 끝나면 변환 1건만 먼저 시도 — 통과해야 나머지 변환을 재개(그동안 다른 변환은 Google 호출 없이 Google 기사 주소 유지·캐시 안 함). */
  const _rProbe = _gn429Until > 0; if (_rProbe && _resolveGNews._probe) return out;
  if (_rProbe && _gnProbe) return out;   // v750 ②: 검색·원문 변환 전체에서 확인 요청 1건(검색 확인 중이면 변환 확인도 보류)
  if (!_gTake('resolve')) { _glResolveCache.set(ck, { t: Date.now(), v: out }); return out; }
  if (_rProbe) { _resolveGNews._probe = true; _gnDiagPush({ q: 'resolve', status: 'resolve-probe', items: 0, origin: _gOrigin() }); }   // v680: Google 429 직후 보류 · v688: 검색 차단 중·호출 한도 초과 시에도 원문해석 호출 안 함(공통 보호)
  try {
    // 1) 기사 페이지에서 서명(data-n-a-sg)·타임스탬프(data-n-a-ts) 추출 (정식 /articles/ 경로)
    const ctrl1 = new AbortController(); const to1 = setTimeout(() => ctrl1.abort(), 5000);
    const r1 = await fetch('https://news.google.com/articles/' + id, { headers: _GHDR, signal: ctrl1.signal });
    const html = await r1.text(); clearTimeout(to1);
    if (r1.status === 429 || r1.status === 503) { const _rm = Math.min(60, 10 * Math.pow(2, _gnResolveLevel)); _gnResolveLevel = Math.min(_gnResolveLevel + 1, 3); _gn429Until = Date.now() + _rm * 60e3; if (_rProbe && _gnSearch429Until > 0 && Date.now() >= _gnSearch429Until) { _gnSearch429Until = _gn429Until; _gnGuardSave(); }   /* v750 ②: 확인 요청이 다시 막히면 검색도 같은 대기(두 번째 확인 요청 없음) */ out.via = 'gnews-' + r1.status; _gnDiagPush({ q: 'resolve', status: 'resolve-blocked-' + r1.status, items: 0, origin: _gOrigin() }); }
    /* v721 (공급원 장애 격리, 12/3 지시 '가져올 수 있는 건 가져오고 못 가져오는 건 억지로 가져오지 말 것'):
       운영 12/3 15:58:44Z 검색(RSS) 200 ×2 직후 15:58:45Z 원문 변환 429 ×5 → 종전(v688)엔 변환 429가 검색까지 10분 차단해 정상 응답하던 검색도 끊김.
       → 원문 변환이 막히면 '변환만' 쉼(10→20→40→60분, 그동안 변환 호출 0). 검색은 검색 자체가 429/503일 때만 차단(기존 그대로). 우회 시도 없음. */
    if (r1.status !== 429 && r1.status !== 503 && _gn429Until && Date.now() >= _gn429Until) { _gn429Until = 0; if (_gnSearch429Until > 0 && Date.now() >= _gnSearch429Until) _gnRecover(); _gnGuardSave(); }   // v748 ②·v750: 확인 요청 통과 → 변환·검색 재개   // v748 ②: 확인 요청 통과 → 변환 재개
    const sg = html.match(/data-n-a-sg="([^"]+)"/); const ts = html.match(/data-n-a-ts="([^"]+)"/);
    if (sg && ts && _gTake('resolve-rpc')) {
      // 2) batchexecute RPC
      const inner = ['garturlreq', [['X', 'X', ['X', 'X'], null, null, 1, 1, 'US:en', null, 1, null, null, null, null, null, 0, 1], 'X', 'X', 1, [1, 1, 1], 1, 1, null, 0, 0, null, 0], id, Number(ts[1]), sg[1]];
      const freq = [[['Fbv4je', JSON.stringify(inner)]]];   // 검증된 디코더 형식(f.req=[[["Fbv4je", <inner-json>]]])
      const body = 'f.req=' + encodeURIComponent(JSON.stringify(freq));
      const ctrl2 = new AbortController(); const to2 = setTimeout(() => ctrl2.abort(), 5000);
      const r2 = await fetch('https://news.google.com/_/DotsSplashUi/data/batchexecute', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8', 'User-Agent': _UAW, 'Cookie': 'CONSENT=YES+cb' }, body, signal: ctrl2.signal });
      const txt = await r2.text(); clearTimeout(to2);
      // 응답 내 garturlres 뒤의 실제 URL 추출(이스케이프 복원)
      // v706 (후속 §1B): 원인 — 종전 정규식 [^"\\]+ 가 첫 백슬래시에서 끊겨, '='가 \u003d 로 이스케이프된 URL이
      //   'articleView.html?idxno'(값 없음)로 잘렸다(KBS ncd·경남도민일보 idxno 등 '=' 가 있는 주소만 해당, 경로형 주소는 정상).
      //   → 응답을 JSON으로 해석해 garturlres 값을 그대로 꺼내고, 실패 시에만 이스케이프 포함 정규식으로 보조.
      let url = _gnExtractUrl(txt);
      if (url && /^https?:/.test(url) && !/news\.google\.com/.test(url)) { out = { url, ok: true, via: 'publisher' }; _gnResolveLevel = 0; }
    }
  } catch (e) { /* 네트워크 실패 → Google URL 폴백 유지(ok:true) */ } finally { if (_rProbe) _resolveGNews._probe = false; }
  _glResolveCache.set(ck, { t: Date.now(), v: out });
  if (out.via === 'publisher' && typeof _nmSave === 'function') _nmSave();   // v710: 정상 원문 주소만 저장
  return out;
  }
}
// 동시 해결(최대 8건 병렬 배치)로 지연 억제. 캐시 후엔 즉시.
// v674: 기사 썸네일 — Google News RSS에는 이미지 URL이 없음(포항-광주 표본 전부 공란 확인).
//   1) 발행사 URL로 해석된 기사 → 발행사 og:image(1일 캐시)
//   2) 아직 Google URL이면 NAVER 검색 API(상업 서비스 사용 허용, 키 필요: NAVER_CLIENT_ID/NAVER_CLIENT_SECRET)로
//      같은 제목 기사를 찾아 originallink(발행사 원문) → og:image. 링크도 발행사 원문으로 교체.
//   3) 둘 다 없으면 이미지 없이 제목·링크만(가짜 이미지 생성 안 함).
const _nvCache = new Map();
const _nvNorm = x => String(x || '').replace(/<[^>]+>/g, '').replace(/&[a-z#0-9]+;/gi, ' ').replace(/[^0-9A-Za-z가-힣ぁ-んァ-ン一-龥]/g, '').toLowerCase();
async function _naverFind(title) {
  const id = process.env.NAVER_CLIENT_ID, sec = process.env.NAVER_CLIENT_SECRET;
  if (!id || !sec || !title) return null;
  const key = _nvNorm(title).slice(0, 40); if (!key) return null;
  const c = _nvCache.get(key); if (c && Date.now() - c.t < 86400000) return c.v;
  let v = null;
  try {
    const ctrl = new AbortController(); const to = setTimeout(() => ctrl.abort(), 4000);
    const q = String(title).replace(/\s+-\s+[^-]+$/, '').slice(0, 80);
    const r = await fetch('https://openapi.naver.com/v1/search/news.json?display=5&sort=sim&query=' + encodeURIComponent(q), { headers: { 'X-Naver-Client-Id': id, 'X-Naver-Client-Secret': sec }, signal: ctrl.signal });
    clearTimeout(to);
    const j = await r.json();
    const k20 = key.slice(0, 20);
    const hit = (j.items || []).find(x => { const n = _nvNorm(x.title); return n && (n.indexOf(k20) >= 0 || key.indexOf(n.slice(0, 20)) >= 0); });
    if (hit) v = { url: hit.originallink || hit.link || '' };
  } catch (e) {}
  _nvCache.set(key, { t: Date.now(), v });
  return v;
}
async function _newsImage(it) {
  if (it.image) { if (!it.imgSrc) it.imgSrc = 'kept'; return; }
  let pub = it.link && !/news\.google\.com/.test(it.link) ? it.link : '';
  if (!pub) { const nv = await _naverFind(it.title); if (nv && nv.url && /^https?:/.test(nv.url)) { pub = nv.url; it.link = nv.url; it.linkOk = true; it.via = 'naver'; } }
  if (pub) { const img = await fetchOgImage(pub); if (img && !/news\.google|gstatic\.com\/gnews|googlelogo/.test(img)) { it.image = img; it.imgSrc = 'og'; } else { const st = _pageStatus(pub); it.imgWhy = st === 'unverified' ? 'og-temp-fail' : (st === 'notfound' || st === 'list' ? 'og-' + st : 'og-none'); } }
  else it.imgWhy = 'no-publisher-url' + (it.linkVia ? ':' + it.linkVia : '');   // v710: 기사별 사진 누락 단계 기록(원문 주소 미확보/대표 이미지 없음/일시 실패)
}
// v706 (후속 §1B): 최종 링크 판정(캐시된 응답 포함 매 응답마다) — 식별값 누락·기사 없음·목록 이동은 정상 원문 아님, 시간초과·차단은 '미확인'으로 구분
function _linkVerdict(arr) { (arr || []).forEach(it => { if (!it || !it.link) return;
  if (it.linkOk !== false && !/news\.google\.com/.test(it.link) && !_urlIdOk(it.link)) { it.linkOk = false; it.linkVia = 'bad-url'; return; }
  const st = _pageStatus(it.link);
  if (st === 'notfound' || st === 'list') { it.linkOk = false; it.linkVia = st; }
  else if (st === 'unverified') it.linkCheck = 'unverified'; else if (st === 'ok') it.linkCheck = 'ok'; }); return arr; }
async function _resolveList(items) {
  const arr = items || [];
  /* v680: 동시 8→3(요청 제한 완화) */ for (let i = 0; i < arr.length; i += 3) { await Promise.all(arr.slice(i, i + 3).map(async it => { const r = await _resolveGNews(it.link); it.link = r.url; it.linkOk = r.ok; if (r.via) it.linkVia = r.via; if (it.linkOk && !_urlIdOk(it.link)) { it.linkOk = false; it.linkVia = 'bad-url'; } /* v688: 'gnews'=원문 미확인(Google 뉴스 경유) — 화면에서 원문처럼 표시하지 않음 */ try { await _newsImage(it); } catch (e) {} })); }
  _linkVerdict(arr);
  return arr;
}
/* v741 (12/7 2차 ① 뉴스 검색 횟수): 같은 조건의 축구 뉴스 요청은 한 번만 만들고 결과를 재사용.
   - 동시에 들어온 같은 요청(여러 사용자·재진입)은 먼저 들어온 요청의 결과를 그대로 받음(외부 검색·원문 해석 0회).
   - 완성된 응답은 3분 재사용. 일부 실패·이전 기사 응답은 서버 재시도 시각까지만(최대 2분) 재사용 → 대기 중 반복 조회 없음.
   근거 — 운영 12/7 09:15Z: 5분간 Google 호출 12건(검색 6·원문 해석 6, 모두 축구 경기 개요)만으로 429 차단. */
const _fbnResp = new Map(), _fbnInflight = new Map();
function _fbnWrap(handler) {
  return async (req, res) => {
    const rk = 'fbn|' + JSON.stringify(Object.keys(req.query || {}).sort().map(k => [k, String(req.query[k])]));
    const hit = _fbnResp.get(rk);
    if (hit && Date.now() < hit.until) { res.set('Cache-Control', hit.cc || 'no-store'); return res.json(Object.assign({}, hit.body, { reused: 'cache' })); }
    const inf = _fbnInflight.get(rk);
    if (inf) { const b = await inf.catch(() => null); if (b) { res.set('Cache-Control', 'no-store'); return res.json(Object.assign({}, b, { reused: 'inflight' })); } }
    let done; const p = new Promise(r => { done = r; }); _fbnInflight.set(rk, p);
    const json0 = res.json.bind(res); let sent = null;
    res.json = o => { sent = o; try { const sts = Object.values((o && o.status) || {}); const bad = sts.some(v => v === 'failed' || v === 'stale');
        const ttl = (!o || o.ok === false || res.statusCode >= 400) ? 0 : (bad ? Math.max(0, Math.min(120e3, (Date.parse(o.retryAt || '') || 0) - Date.now())) : 180e3);
        if (ttl > 0) { _fbnResp.set(rk, { until: Date.now() + ttl, body: o, cc: res.get('Cache-Control') }); if (_fbnResp.size > 400) _fbnResp.delete(_fbnResp.keys().next().value); } } catch (e) {}
      return json0(o); };
    try { await handler(req, res); } finally { _fbnInflight.delete(rk); done(sent); }
  };
}
app.get('/api/footballnews', _fbnWrap(async (req, res) => {
  _gnAls.enterWith({ origin: 'footballnews:' + String(req.query.mode || 'team').slice(0, 10) });
  res.set('Cache-Control', 'public, max-age=300');
  res.set('X-Naver-Ready', (process.env.NAVER_CLIENT_ID && process.env.NAVER_CLIENT_SECRET) ? '1' : '0');   // v676: 키 값은 노출하지 않고 설정 여부만
  const _m = String(req.query.mode || 'team'); const mode = (_m === 'match' || _m === 'league' || _m === 'overview') ? _m : 'team';
  const matchTs = Date.parse(String(req.query.date || '')) || 0;   // 경기일(이번 경기 직접 기사 판정)
  /* v694 (6차 R01): 선택 언어(lang) → 검색 판·검색어·응답 표기. lang 미전달(구버전 화면)은 종전과 같은 한국어 판. */
  const _LANGS = ['ko', 'en', 'ja', 'zh', 'es', 'hi', 'vi', 'th', 'ru', 'de', 'fr', 'it'];
  const lang = _LANGS.indexOf(String(req.query.lang || '')) >= 0 ? String(req.query.lang) : 'ko';
  const gl = lang === 'ko' ? '' : lang;   // 한국어는 기존 캐시 키('') 유지
  const team = String(req.query.team || '').trim(), teamKo = String(req.query.teamKo || '').trim();
  const league = String(req.query.league || '').trim(), leagueKo = String(req.query.leagueKo || '').trim();
  const opp = String(req.query.opp || '').trim(), oppKo = String(req.query.oppKo || '').trim();
  const local = FBNEWS_LOCAL[_fbNorm(team)] || '';
  const oppLocal = FBNEWS_LOCAL[_fbNorm(opp)] || '';
  const koAlias = FBNEWS_KO[_fbNorm(team)] || '';          // 한글 번역 미보유 구단의 한글 출처 재현율 보강
  const oppKoAlias = FBNEWS_KO[_fbNorm(opp)] || '';
  const teamTerms = _fbTermsForLang(Array.from(new Set([teamKo, team, local, koAlias].filter(Boolean))), lang);
  const oppTerms = _fbTermsForLang(Array.from(new Set([oppKo, opp, oppLocal, oppKoAlias].filter(Boolean))), lang);
  // v672: 공급사 대회명의 국가 접두어·숫자 앞 공백 정규화 — '한국 K리그 1'/'Korean K League 1'로는 기사 검색 0건(실측) → 'K리그1'/'K League 1'
  const _lgClean = x => String(x || '').replace(/^(한국|일본|중국|Korean|Japanese|Chinese|English|Spanish|Italian|German|French)\s+/i, '').replace(/(K리그|J리그|J1리그)\s+(\d)/, '$1$2').trim();
  // v673: 정리된 대회명만 검색어로 — 원 대회명('한국 K리그 1')을 함께 넣으면 Google 결과 7건·관련 0건(운영 실측), 정리명만이면 100건·관련 91건
  const leagueTerms = _fbTermsForLang(Array.from(new Set([_lgClean(leagueKo), _lgClean(league)].filter(Boolean))), lang);
  const map = it => ({ title: it.title, source: it.source, link: it.link, ts: it.ts, date: it.ts ? new Date(it.ts).toISOString() : '', image: it.image || '', lang: _artLang(it.title), langMismatch: _langMismatch(it.title, lang) || undefined });
  /* v688 N01/N03: 섹션별 상태(ok·empty·stale·failed·skipped)와 이전 기사 조회 시각. 실패·이전기사 포함 응답은 공유 캐시 금지. */
  const _secSt = (raws, items) => { const sts = raws.map(r => (r && r._st) || 'ok'); if (items.length) return sts.indexOf('stale') >= 0 ? 'stale' : 'ok'; return sts.indexOf('failed') >= 0 ? 'failed' : 'empty'; };
  const _secAt = raws => { const st = raws.filter(r => r && r._st === 'stale' && r._at); return st.length ? new Date(Math.min.apply(null, st.map(r => r._at))).toISOString() : ''; };
  const _scope = (arr, sc) => arr.map(x => Object.assign(x, { scope: sc }));
  /* v718: 모든 섹션 응답 직전 공통 기사 검증(수집 경로·캐시·이전 기사 무관): 기사 아닌 데이터 페이지·잘못된/미래 발행일 제외.
     경기 화면(match·overview)은 현재 기준 30일 이내만 허용, 7일 이내 기사를 먼저(개수 채우려고 오래된 기사 넣지 않음).
     경기 화면에는 팀·리그와 무관한 종목 일반(ESPN) 대체 기사를 넣지 않음(12/3 승인). 뉴스 탭·리그·팀 화면의 ESPN 공급은 유지. */
  const _isMatchMode = (mode === 'match' || mode === 'overview');
  const _nowTs = Date.now();
  const _commonOk = (it, k) => { if (!_newsItemOk(it)) return false; if (_isMatchMode) return (_nowTs - it.ts) <= 30 * 86400000; return true; };
  const _recentFirst = arr => { if (!_isMatchMode) return arr; const a = arr.filter(it => _nowTs - it.ts <= 7 * 86400000), b = arr.filter(it => _nowTs - it.ts > 7 * 86400000); return a.concat(b); };
  /* v748 (뉴스 ③): 정상 조회 후 0건인 구역은 공급 목록 → 관련 판정 → 경기일 창 → 선택 → 출처 확인 → 발행일 확인 단계별 건수를 응답(zeroTrace)·진단(/api/news/diag)에 남김. */
  let _preStages = {};
  const send = o => { const _stg = {}; ['thisMatch', 'h2h', 'home', 'away', 'league', 'direct'].forEach(k => { if (Array.isArray(o[k])) { const _a0 = o[k].length, _a1 = o[k].filter(_articleHostOk), _a2 = _a1.filter(it => _commonOk(it, k)); _stg[k] = { picked: _a0, hostOk: _a1.length, dateOk: _a2.length }; o[k] = _linkVerdict(_recentFirst(_a2)); } }); if (_isMatchMode) { /* v721: 경기 상세 뉴스는 대표사진이 확보된 기사만(12/3 지시 '사진 안 나오는 뉴스 절대 없어야 함'). 사진 없는 기사는 표시하지 않고 건수만 진단값(noPhoto)으로. 다른 화면은 그대로 */ /* v722 (12/4 지시 '엠블럼+전체뉴스'): 사진 없는 관련 기사는 빼지 않고 화면에서 해당 팀·리그 엠블럼을 대표이미지로 표시(noPhoto=그 건수, 진단용).
         http 사진은 화면에서 깨지므로 비움. 전체 축구 뉴스(general)는 관련 기사가 0건일 때만, 사진 있는 기사만. */
      const _np = {}; ['thisMatch', 'h2h', 'home', 'away', 'league'].forEach(k => { if (!Array.isArray(o[k])) return; o[k].forEach(it => { if (!/^https:\/\//.test(String(it.image || ''))) { it.image = ''; _np[k] = (_np[k] || 0) + 1; } }); }); if (Object.keys(_np).length) o.noPhoto = _np;
      o.general = Array.isArray(o.general) ? o.general.filter(it => /^https:\/\//.test(String(it.image || ''))).slice(0, 8) : []; if (o.status) { delete o.status.general; ['thisMatch', 'home', 'away', 'league'].forEach(k => { if (o.status[k] === 'ok' && Array.isArray(o[k]) && !o[k].length) o.status[k] = 'empty'; }); } } try { if (o.status) { const _zt = {}; Object.keys(o.status).forEach(k => { if (o.status[k] === 'empty' && Array.isArray(o[k]) && !o[k].length && k !== 'general') _zt[k] = Object.assign({}, _preStages[k] || {}, _stg[k] || {}, { shown: 0 }); }); if (Object.keys(_zt).length) { o.zeroTrace = _zt; _fbnTraceLog.push({ at: new Date().toISOString(), kind: 'zero', mode, lang, match: (team + (opp ? ' – ' + opp : '') || league).slice(0, 80), zeroTrace: _zt }); if (_fbnTraceLog.length > 20) _fbnTraceLog.shift(); } } } catch (e) {}   // v748 ③
      const sts = Object.values(o.status || {}); res.set('Cache-Control', sts.some(v => v === 'failed' || v === 'stale') ? 'no-store' : 'public, max-age=300'); const _st = _gnAls.getStore(); const _ra = Math.max((_st && _st.retryAt) || 0, _gnRetryAt()); if (_ra && sts.some(v => v === 'failed' || v === 'stale')) o.retryAt = new Date(_ra).toISOString(); try { if (_isMatchMode && o && o.ok) _nlgApplyResp(o, 'football', _mid, lang); } catch (e) {}   /* v750 ① */ const _sts2 = Object.values(o.status || {}); if (!_sts2.some(v => v === 'failed' || v === 'stale')) { delete o.retryAt; res.set('Cache-Control', 'public, max-age=300'); } else res.set('Cache-Control', 'no-store'); o.gdiag = _gnDiagSummary(); res.json(o); };
  const _mid = String(req.query.mid || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || (team && opp ? _fbNorm(team) + '~' + _fbNorm(opp) + '~' + String(req.query.date || '').slice(0, 10) : '');   // v750 ①: 구역별 저장 키(경기 ID — 구버전 화면은 팀·날짜)
  try {
    if (mode === 'match' || mode === 'overview') {
      if (!teamTerms.length || !oppTerms.length) return res.json({ ok: false, mode, reason: 'need both teams', h2h: [], thisMatch: [], home: [], away: [], league: [], general: [] });
      const linkFirst = arr => arr.slice().sort((a, b) => (b.linkOk ? 1 : 0) - (a.linkOk ? 1 : 0));   // 검증 원문(linkOk) 우선
      // 1) 맞대결(양 팀) + 홈·원정 팀 기사 수집
      const [rawVs, rawH, rawA] = await Promise.all([
        _gnewsSearch('(' + _orPhrase(teamTerms) + ') (' + _orPhrase(oppTerms) + ')', gl),
        _gnewsSearch(_orPhrase(teamTerms), gl), _gnewsSearch(_orPhrase(oppTerms), gl)]);
      // v677: 양 팀 모두 현지(일본어) 표기가 있으면 일본어 판 맞대결 검색을 추가(경기 기사 원문이 일본어로만 존재)
      if (local && oppLocal && (lang === 'ko' || lang === 'ja')) { try { const rawJa = await _gnewsSearch('"' + local + '" "' + oppLocal + '"', 'ja'); rawVs.push(...rawJa); } catch (e) {} }
      // 2) 이번 경기 직접 기사 = 맞대결 결과 + (팀 기사 중 상대팀도 언급 + 축구단서). 유스·여자·과거 제외 + 경기일 창 + 스토리 중복 묶음.
      //   + 프리뷰 승격: 상대팀명이 제목·요약에 없어도(본문에만 명시) 프리뷰 단서 + 경기일 창 + (대회명 언급 or 상대 느슨 언급)이면 이번 경기로 승격.
      const lgPromo = _fbTermsForLang(Array.from(new Set([_lgClean(leagueKo), _lgClean(league), FBNEWS_LEAGUE_KO[_fbNorm(_lgClean(league))] || '', FBNEWS_LEAGUE_KO[_fbNorm(_lgClean(leagueKo))] || ''].filter(Boolean))), lang);
      const _promote = (it, oppT) => {
        const tx = (it.title || '') + ' ' + (it.desc || '');
        if (!_FBCUE_RE.test(tx)) return false;
        if (_mentionsLoose(it, oppT)) return true;                                   // 상대팀 명시(종전 로직)
        return _PREVIEW_RE.test(tx) && _inMatchWin(it, matchTs) && (_lgHit(tx, lgPromo) || _mentionsLoose(it, oppT));   // 프리뷰+창+대회명(본문-only 경기 명시 보완)
      };
      let _locVs = []; const _locL = _fbLocalLoc(league);
      if (_locL && _locL.replace(/ES$/, '') !== (gl || 'ko')) { try { const cA = _fbCoreName(team), cB = _fbCoreName(opp); if (cA && cB && cA !== cB) { const rawLoc = await _gnewsSearch('"' + cA + '" "' + cB + '"', _locL); _locVs = rawLoc.filter(it => _fbHasCore(it, cA.toLowerCase()) && _fbHasCore(it, cB.toLowerCase())); _locVs.forEach(it => { it._localEd = _locL; }); } } catch (e) {} }   // v741: 리그 현지판 이번 경기 기사
      const vsCand = rawVs.filter(it => _relevant(it, [teamTerms]) || _relevant(it, [oppTerms])).concat(_locVs);
      const promoH = rawH.filter(it => _promote(it, oppTerms));
      const promoA = rawA.filter(it => _promote(it, teamTerms));
      // v677: 경기 전(프리뷰·은퇴식 등)과 경기 후 기사를 나눠 각각 상한 — 경기 후 기사가 늘면서 상위 6개에서 신광훈 은퇴식(11/24) 기사가 밀려나던 원인
      const _tmAll = _dedupStory(_thisMatch(_dedup([...vsCand, ...promoH, ...promoA]), matchTs));
      const _tmPost = _tmAll.filter(it => !matchTs || !it.ts || it.ts >= matchTs).slice(0, 6), _tmPre = _tmAll.filter(it => matchTs && it.ts && it.ts < matchTs).slice(0, 3);
      const thisMatch = [..._tmPost, ..._tmPre].map(map);
      const tmToks = thisMatch.map(_tokset); const tmKeys = thisMatch.map(_keyset);
      const inTm = it => { const a = _tokset(it), k = _keyset(it); return tmToks.some((t, i) => _jac(a, t) >= 0.5 || _sharedKeys(k, tmKeys[i]) >= 2); };
      // 3) 팀 뉴스(성인팀, 도시 동명이의 제거) — 이번 경기 기사(유사·같은 소식 포함)는 제외.
      /* v719: 공급원 장애 격리 — Google 검색이 막혀도 ESPN 축구 피드(구글과 무관, 10분 캐시)에서 '해당 팀명이 제목·요약에 있는' 기사만 팀 섹션에 함께 사용.
         팀과 무관한 ESPN 일반 기사 대체 표시는 계속 하지 않음(v718). 언어 표기(외국어 기사)는 기존 규칙 그대로. */
      let espnRel = [];
      try { const ef = await _newsFeedItems('soccer'); espnRel = (ef.items || []).map(it => Object.assign({}, it, { source: it.source || 'ESPN', _feedSport: 'soccer' })); } catch (e) { espnRel = []; }
      /* v720: ESPN 제목의 영문 약칭(예: 'Man City') — 검증된 별칭 사전(DISC_TEAM_ALIAS)의 영문 항목만 ESPN 대조에 추가. 구글 검색어는 바꾸지 않음(외부 호출 불변). */
      const _enAl = name => { let a = []; try { a = (typeof DISC_TEAM_ALIAS === 'object' && DISC_TEAM_ALIAS[_fbNorm(name)]) || []; } catch (e) { a = []; } return a.filter(t => /^[a-z][a-z .'-]{3,}$/i.test(t)); };
      const _espnFor = (terms, name) => { const t2 = Array.from(new Set([...terms, ..._enAl(name)])); return _teamNews(espnRel.filter(it => _relevant(it, [t2.filter(t => /[a-z]/i.test(t))])), t2, matchTs); };
      const _ignW = new Set([...teamTerms, ...oppTerms, ..._enAl(team), ..._enAl(opp)].join(' ').toLowerCase().replace(/[^가-힣a-z0-9 ]/g, ' ').split(/\s+/).filter(w => w.length >= 3));
      const home = _dedupStory(_teamNews(_dedup([...rawH, ..._espnFor(teamTerms, team)]), Array.from(new Set([...teamTerms, ..._enAl(team)])), matchTs), _ignW).filter(it => !inTm(it)).slice(0, 5).map(map);
      /* v720: 홈·원정 섹션 같은 기사 중복 제거(운영 12/3 첼시–팰리스: 두 팀을 모두 언급한 같은 ESPN 기사가 두 섹션에 표시). 홈 섹션에 이미 있는 기사(제목·원문 주소 동일)는 원정 섹션에서 제외. */
      const _hk = new Set(home.map(x => _fbNorm(x.title).slice(0, 48))), _hl = new Set(home.map(x => x.link).filter(Boolean));
      const away = _dedupStory(_teamNews(_dedup([...rawA, ..._espnFor(oppTerms, opp)]), Array.from(new Set([...oppTerms, ..._enAl(opp)])), matchTs), _ignW).filter(it => !inTm(it) && !_hk.has(_fbNorm(it.title).slice(0, 48)) && !(it.link && _hl.has(it.link))).slice(0, 5).map(map);
      _scope(thisMatch, 'match'); _scope(home, 'team'); _scope(away, 'team');
      let _trace = null; try { _trace = { at: new Date().toISOString(), match: (team + ' – ' + opp).slice(0, 80), lang, home: _fbnTrace(rawH, teamTerms, matchTs, _nowTs), away: _fbnTrace(rawA, oppTerms, matchTs, _nowTs), shown: { thisMatch: thisMatch.length, home: home.length, away: away.length } }; _fbnTraceLog.push(_trace); if (_fbnTraceLog.length > 20) _fbnTraceLog.shift(); } catch (e) {}   // v741
      _preStages = { thisMatch: { supplied: rawVs.length + _locVs.length, suppliedTeam: rawH.length + rawA.length, relevant: vsCand.length, promoted: promoH.length + promoA.length, inWindow: _tmAll.length }, home: { supplied: rawH.length, espnFeed: espnRel.length }, away: { supplied: rawA.length, espnFeed: espnRel.length } };   // v748 ③
      const stM = { thisMatch: _secSt([rawVs, rawH, rawA], thisMatch), home: _secSt([rawH], home), away: _secSt([rawA], away) };
      const atM = { thisMatch: _secAt([rawVs, rawH, rawA]), home: _secAt([rawH]), away: _secAt([rawA]) };
      if (mode === 'match') {
        await Promise.all([_resolveList(thisMatch), _resolveList(home), _resolveList(away)]);
        let generalM = [];
        /* v722 (12/4 지시): 관련 기사가 하나도 없을 때만 '전체 축구 뉴스'(ESPN, 사진 있는 기사) — 화면에 '이 경기·팀 기사 아님' 표기. Google 호출 없음 */
        try { const g = await _sportGeneral('soccer', [...thisMatch, ...home, ...away].map(x => x.title), 8); generalM = g.items; stM.general = g.st; } catch (e) {}   // v722: ESPN 축구 뉴스 항상 함께(12/4 지시)
        return send({ ok: true, mode, homeName: lang === 'ko' ? (teamKo || team) : team, awayName: lang === 'ko' ? (oppKo || opp) : opp, lang, h2h: linkFirst(thisMatch), thisMatch: linkFirst(thisMatch), home: linkFirst(home), away: linkFirst(away), general: generalM, status: stM, fetchedAt: atM });
      }
      // overview: 이번 경기 → 팀 → 리그 → 전체 축구(보조). 뒤 섹션에서 앞 섹션 스토리 중복 제거.
      const lgTermsO = _fbTermsForLang(Array.from(new Set([...leagueTerms, FBNEWS_LEAGUE_KO[_fbNorm(_lgClean(league))] || '', FBNEWS_LEAGUE_KO[_fbNorm(_lgClean(leagueKo))] || ''].filter(Boolean))), lang);
      let leagueItems = [], rawLO = null;
      if (lgTermsO.length) { const rawL = rawLO = await _gnewsSearch(_orPhrase(lgTermsO), gl); const BLK = /족구|풋살|당구/i; leagueItems = _dedupStory(rawL.filter(it => _relevant(it, [lgTermsO]) && !BLK.test((it.title || '') + ' ' + (it.desc || '')) && !_EXCL_RE.test((it.title || '') + ' ' + (it.desc || '')) && _leagueArticleOk(it) && _lgForeignOk(it, league) && _fresh(it, matchTs, 365))).slice(0, 6).map(map); }
      const seenToks = [...thisMatch, ...home, ...away].map(_tokset);
      leagueItems = leagueItems.filter(x => { const tk = _tokset(x); if (_simTo(tk, seenToks, 0.5)) return false; seenToks.push(tk); return true; });
      _scope(leagueItems, 'league');
      stM.league = rawLO ? _secSt([rawLO], leagueItems) : 'skipped'; atM.league = rawLO ? _secAt([rawLO]) : ''; _preStages.league = { supplied: rawLO ? rawLO.length : 0 };   // v748 ③
      let general = [];
      const total = thisMatch.length + home.length + away.length + leagueItems.length;
      /* v722 (12/4 지시): 관련 기사 0건일 때만 '전체 축구 뉴스'(ESPN·사진) 보조 표시 — v718에서 뺀 것을 사용자 지시로 이 조건에서만 복원. Google 호출 없음 */
      /* v722 (12/4 추가 지시 'ESPN으로 가져올 수 있는 뉴스 다 가져와'): 관련 기사 유무와 관계없이 ESPN 축구 뉴스(사진)를 '전체 축구 뉴스'로 아래에 함께 — 위 섹션과 같은 기사는 제외. ESPN 피드 10분 캐시, Google 호출 없음 */
      try { const g = await _sportGeneral('soccer', [...thisMatch, ...home, ...away, ...leagueItems].map(x => x.title), 8); general = g.items; stM.general = g.st; } catch (e) {}   /* v718: 경기 화면은 종목 일반(ESPN) 대체 기사를 조회·표시하지 않음(무관 기사 노출 원인, 12/3 승인) */
      await Promise.all([_resolveList(thisMatch), _resolveList(home), _resolveList(away), _resolveList(leagueItems)]);
      return send({ ok: true, mode, homeName: lang === 'ko' ? (teamKo || team) : team, awayName: lang === 'ko' ? (oppKo || opp) : opp, lang, leagueName: lang === 'ko' ? (leagueKo || league) : league, thisMatch: linkFirst(thisMatch), home: linkFirst(home), away: linkFirst(away), league: linkFirst(leagueItems), general, status: stM, fetchedAt: atM });
    }
    if (mode === 'league') {
      // 리그 화면: 대회 직접 기사(+그 리그를 직접 다룬 구단 기사 — 리그명 언급으로 함께 수집됨) 우선.
      //   부족하면 '전체 축구 뉴스'(ESPN soccer, 출처·링크 유지)를 별도 구분으로 보조. 중복 제거. 0건과 조회실패는 ok로 구분.
      const lgTerms = _fbTermsForLang(Array.from(new Set([...leagueTerms, FBNEWS_LEAGUE_KO[_fbNorm(_lgClean(league))] || '', FBNEWS_LEAGUE_KO[_fbNorm(_lgClean(leagueKo))] || ''].filter(Boolean))), lang);
      if (!lgTerms.length) return res.json({ ok: false, mode, reason: 'need league', league: [], general: [] });
      const rawL = await _gnewsSearch(_orPhrase(lgTerms), gl);
      // 동일 문자열 타 종목 제거: 'J1리그'는 족구 리그와 문자열 충돌 → 명백한 비축구 도메인어 블록.
      const BLOCK = /족구|풋살|당구|e스?포츠|배구리그|농구리그/i;
      const leagueItems = _dedupStory(rawL.filter(it => { const tx = (it.title || '') + ' ' + (it.desc || ''); return _relevant(it, [lgTerms]) && !BLOCK.test(tx) && !_EXCL_RE.test(tx) && _leagueArticleOk(it) && _lgForeignOk(it, league) && _fresh(it, 0, 365); })).slice(0, 10).map(map);
      _scope(leagueItems, 'league');
      const stL = { league: _secSt([rawL], leagueItems) }, atL = { league: _secAt([rawL]) }; _preStages.league = { supplied: rawL.length };   // v748 ③
      let general = [];
      if (leagueItems.length === 0) {   // 리그 기사가 없을 때만 종목 일반(ESPN 축구) 별도 영역. v688: 종전 별도 변환에서 image 필드가 빠지던 원인 제거(공통 _sportGeneral 사용).
        const g = await _sportGeneral('soccer', leagueItems.map(x => x.title), 6); general = g.items; stL.general = g.st;
      }
      await _resolveList(leagueItems);
      return send({ ok: true, mode, leagueName: lang === 'ko' ? (leagueKo || league) : league, league: leagueItems, general, status: stL, fetchedAt: atL });
    }
    // team 모드: 성인팀 직접 기사(도시 동명이의 제거) 우선 → 부족(<3)하면 리그 뉴스 별도.
    if (!teamTerms.length) return res.json({ ok: false, mode, reason: 'need team', direct: [], league: [] });
    const rawT = await _gnewsSearch(_orPhrase(teamTerms), gl);
    const direct = _scope(_dedupStory(_teamNews(_dedup(rawT), teamTerms, 0)).slice(0, 8).map(map), 'team');
    let leagueNews = [], rawLT = null;
    if (direct.length < 3 && leagueTerms.length) {
      const rawL = rawLT = await _gnewsSearch(_orPhrase(leagueTerms), gl);
      leagueNews = _scope(_dedupStory(rawL.filter(it => _relevant(it, [leagueTerms]) && !_EXCL_RE.test((it.title || '') + ' ' + (it.desc || '')) && _leagueArticleOk(it) && _lgForeignOk(it, league) && _fresh(it, 0, 365))).slice(0, 6).map(map), 'league');
    }
    const stT = { direct: _secSt([rawT], direct), league: rawLT ? _secSt([rawLT], leagueNews) : 'skipped' }, atT = { direct: _secAt([rawT]), league: rawLT ? _secAt([rawLT]) : '' };
    let generalT = [];
    if (!direct.length && !leagueNews.length) { const g = await _sportGeneral('soccer', [], 5); generalT = g.items; stT.general = g.st; }   // v688: 팀·리그 기사 0건이면 종목 일반 기사를 별도 영역으로(팀 기사로 표시하지 않음)
    await Promise.all([_resolveList(direct), _resolveList(leagueNews)]);
    const _lf = arr => arr.slice().sort((a, b) => (b.linkOk ? 1 : 0) - (a.linkOk ? 1 : 0));
    send({ ok: true, mode, teamName: lang === 'ko' ? (teamKo || team) : team, lang, leagueName: lang === 'ko' ? (leagueKo || league) : league, direct: _lf(direct), league: _lf(leagueNews), general: generalT, status: stT, fetchedAt: atT });
  } catch (e) { res.set('Cache-Control', 'no-store'); res.json({ ok: false, mode, error: String((e && e.message) || e), direct: [], league: [], h2h: [], home: [], away: [], general: [], status: { all: 'failed' } }); }
}));
// 🔎 진단: 축구 뉴스 공급량 확인(원시 건수·관련성 통과·샘플). 운영에서 1회 호출해 표본 확인.
// 🔎 진단: Google News 링크 1건 해결 — 단계별 상세(어디서 막히는지). verbose=1이면 각 단계 노출.
app.get('/api/debug/glresolve', async (req, res) => {
  _gnAls.enterWith({ origin: 'debug:glresolve' });
  res.set('Cache-Control', 'no-store');
  const u = String(req.query.u || ''); const verbose = String(req.query.verbose || '') === '1';
  if (!u) return res.json({ err: 'need u' });
  try {
    const r = await _resolveGNews(u);
    if (!verbose) return res.json({ input: u, resolved: r.url, ok: r.ok });
    // verbose: 단계 재현
    const idm = u.match(/\/(?:articles|read)\/([^?\/]+)/); let id = idm ? idm[1] : '';
    const out = { input: u, id, steps: {} };
    if (id && (Date.now() < _gnSearch429Until || Date.now() < _gn429Until || !_gTake('debug'))) { out.steps.blocked = 'news-guard'; id = ''; }   // v688: 진단 경로도 보호 우회 금지
    if (id) {
      try {
        const r1 = await fetch('https://news.google.com/articles/' + id, { headers: _GHDR });
        const html = await r1.text();
        const sg = html.match(/data-n-a-sg="([^"]+)"/); const ts = html.match(/data-n-a-ts="([^"]+)"/);
        const dp = html.match(/data-p="([^"]{0,120})/);
        out.steps.page = { status: r1.status, htmlLen: html.length, sgFound: !!sg, tsFound: !!ts, sg: sg ? sg[1].slice(0, 12) + '…' : null, ts: ts ? ts[1] : null, dataPPrefix: dp ? dp[1] : null, htmlHead: html.slice(0, 200) };
        if (sg && ts) {
          const inner = ['garturlreq', [['X', 'X', ['X', 'X'], null, null, 1, 1, 'US:en', null, 1, null, null, null, null, null, 0, 1], 'X', 'X', 1, [1, 1, 1], 1, 1, null, 0, 0, null, 0], id, Number(ts[1]), sg[1]];
          const body = 'f.req=' + encodeURIComponent(JSON.stringify([[['Fbv4je', JSON.stringify(inner)]]]));
          const r2 = await fetch('https://news.google.com/_/DotsSplashUi/data/batchexecute', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8', 'User-Agent': _UAW, 'Cookie': 'CONSENT=YES+cb' }, body });
          const txt = await r2.text();
          out.steps.rpc = { status: r2.status, len: txt.length, snippet: txt.slice(0, 400) };
        }
      } catch (e) { out.steps.err = String((e && e.message) || e); }
    }
    out.resolved = r.url; out.ok = r.ok;
    res.json(out);
  } catch (e) { res.json({ input: u, err: String((e && e.message) || e) }); }
});
app.get('/api/debug/fbnews', async (req, res) => {
  _gnAls.enterWith({ origin: 'debug:fbnews' });
  res.set('Cache-Control', 'no-store');
  const team = String(req.query.team || '').trim(), teamKo = String(req.query.teamKo || '').trim(), league = String(req.query.league || '').trim(), leagueKo = String(req.query.leagueKo || '').trim();
  const local = FBNEWS_LOCAL[_fbNorm(team)] || '', koAlias = FBNEWS_KO[_fbNorm(team)] || '';
  const teamTerms = Array.from(new Set([teamKo, team, local, koAlias].filter(Boolean))), leagueTerms = [leagueKo, league].filter(Boolean);
  const out = { at: new Date().toISOString(), teamTerms, leagueTerms };
  try {
    const rawT = await _gnewsSearch(_orPhrase(teamTerms));
    const rel = rawT.filter(it => _relevant(it, [teamTerms]));
    out.team = { rawCount: rawT.length, relevantCount: rel.length, dropped: rawT.length - rel.length, sample: _dedup(rel).slice(0, 8).map(it => ({ title: it.title, source: it.source, date: it.ts ? new Date(it.ts).toISOString().slice(0, 10) : '', link: it.link })) };
    if (leagueTerms.length) { const rawL = await _gnewsSearch(_orPhrase(leagueTerms)); const relL = rawL.filter(it => _relevant(it, [leagueTerms])); out.league = { rawCount: rawL.length, relevantCount: relL.length, sample: _dedup(relL).slice(0, 5).map(it => ({ title: it.title, source: it.source, date: it.ts ? new Date(it.ts).toISOString().slice(0, 10) : '' })) }; }
  } catch (e) { out.error = String((e && e.message) || e); }
  res.send(JSON.stringify(out, null, 2));
});

// ============================================================
//  🎬 경기 하이라이트 (관리자 수동 등록 CRUD + 공개 조회)
// ============================================================
function hlKey(sport, matchId) { return String(sport || '').toLowerCase() + ':' + String(matchId || ''); }
function hlPublic(h) { return h ? { sport: h.sport, matchId: h.matchId, videoId: h.videoId, url: h.url, title: h.title || '', channel: h.channel || '', channelId: h.channelId || '', authorUrl: h.authorUrl || '', thumb: h.thumb || (h.videoId ? `https://i.ytimg.com/vi/${h.videoId}/hqdefault.jpg` : ''), official: !!h.official, approved: !!h.approved && !h.official, officialName: h.officialName || '', home: h.home || '', away: h.away || '', league: h.league || '', updatedAt: h.updatedAt || 0 } : null; }
// 공개: 해당 경기의 하이라이트 1건
app.get('/api/highlight', async (req, res) => {
  const sport = String(req.query.sport || '').toLowerCase(), id = String(req.query.id || '');
  const k = hlKey(sport, id);
  let hl = HIGHLIGHTS.get(k);
  // 등록분이 없고 '종료' 경기(finished=1 + 팀명)면 서버가 1회 자동 탐색(경기당 캐시·제외·할당량 보호).
  if (!hl && String(req.query.finished) === '1' && req.query.home && req.query.away) {
    try {
      const r = await hlLookupOnce({ sport, matchId: id, home: String(req.query.home), away: String(req.query.away), league: String(req.query.league || ''), date: String(req.query.date || '') });
      if (r && r.highlight) return res.json({ ok: true, highlight: r.highlight });
      // v692 (4차): 미승인 후보는 '공식 채널' 일 때만 공개(운영 실측: UTA–MTL 에 비공식 3시간 해설 방송이 '공식 하이라이트'로 노출).
      if (r && r.candidate) { const pc = hlPublic(r.candidate); const offc = pc ? officialMatch2(pc.channelId, pc.authorUrl) : null; if (pc && offc) { if (offc.kind === 'approved') { pc.official = false; pc.approved = true; } else { pc.official = true; pc.approved = false; } pc.officialName = pc.officialName || offc.name || ''; }   // v693: 후보 객체에 official 필드가 없어 공식 채널 후보까지 숨겨지던 문제 → 제공 시점에 등록 채널로 판정
        // v752: 리그·구단 공식 = '공식 하이라이트', 운영자 승인 유튜버(kind:'approved') = '하이라이트'. 그 외 채널은 계속 숨김.
        if (pc && (pc.official || pc.approved)) return res.json({ ok: true, highlight: pc, candidate: true }); return res.json({ ok: true, highlight: null, candidateHidden: 'unofficial-channel' }); }
    } catch (e) {}
  }
  res.json({ ok: true, highlight: hlPublic(hl) });
});
// 관리자: 전체 목록
app.get('/api/admin/highlights', (req, res) => {
  if (!adminOK(req)) return res.status(401).json({ ok: false });
  const list = Array.from(HIGHLIGHTS.values()).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).map(hlPublic);
  res.json({ ok: true, count: list.length, items: list, officialChannels: OFFICIAL_CHANNELS });
});
// 관리자: 등록·수정(업서트) — {sport, matchId, url, home, away, league}
app.post('/api/admin/highlight', async (req, res) => {
  if (!adminOK(req)) return res.status(401).json({ ok: false });
  const b = req.body || {};
  const sport = String(b.sport || '').toLowerCase(), matchId = String(b.matchId || '').trim();
  if (!sport || !matchId) return res.json({ ok: false, error: '경기(sport·matchId)를 지정하세요.' });
  const vid = ytVideoId(b.url);
  if (!vid) return res.json({ ok: false, error: '유효한 YouTube 링크가 아닙니다.' });
  const meta = await ytMeta(vid);
  const off = officialMatch(meta.channelId, meta.authorUrl);
  const key = hlKey(sport, matchId);
  const prev = HIGHLIGHTS.get(key) || {};
  const doc = {
    key, sport, matchId,
    url: 'https://www.youtube.com/watch?v=' + vid, videoId: vid,
    title: meta.title, channel: meta.channel, channelId: meta.channelId, authorUrl: meta.authorUrl, thumb: meta.thumb,
    official: !!off, officialName: off ? off.name : '',
    home: b.home != null ? String(b.home) : (prev.home || ''), away: b.away != null ? String(b.away) : (prev.away || ''),
    league: b.league != null ? String(b.league) : (prev.league || ''),
    addedAt: prev.addedAt || Date.now(), updatedAt: Date.now()
  };
  HIGHLIGHTS.set(key, doc);
  if (highlightsCol) highlightsCol.updateOne({ key }, { $set: doc }, { upsert: true }).catch(e => console.error('[HL] 저장 실패', e.message));
  res.json({ ok: true, highlight: hlPublic(doc), warnOfficial: !off });
});
// 관리자: 삭제 — {sport, matchId}
app.post('/api/admin/highlight/delete', (req, res) => {
  if (!adminOK(req)) return res.status(401).json({ ok: false });
  const key = hlKey((req.body || {}).sport, (req.body || {}).matchId);
  HIGHLIGHTS.delete(key);
  if (highlightsCol) highlightsCol.deleteOne({ key }).catch(() => {});
  res.json({ ok: true });
});

// 🩺 헬스체크(공개·경량) — Render 헬스체크 경로로 지정하면 장애 시 자동재시작/롤백에 활용
app.get('/healthz', (req, res) => {
  const mem = process.memoryUsage();
  res.json({ ok: true, version: APP_VERSION, maintenance: MAINT_ON, uptimeSec: Math.round((Date.now() - METRICS.startAt) / 1000),
    db: usersCol ? 'connected' : 'memory', dbRead: _cfgState, dbWrite: _dbWrite.state, dbErr: usersCol ? undefined : (_dbLastErr || (MONGODB_URI ? 'connecting' : 'MONGODB_URI not set')), rssMB: Math.round(mem.rss / 1048576), elLagMs: METRICS.elLagMs });
});
// 📏 성능 지표(관리자 전용) — 개인정보·토큰·비밀키 미포함, 경로/숫자만
app.get('/api/admin/metrics', (req, res) => {
  if (!adminOK(req)) return res.status(401).json({ ok: false });
  const mem = process.memoryUsage();
  const eps = [];
  for (const [label, m] of METRICS.ep) {
    const s = m.samples.slice().sort((a, b) => a - b);
    eps.push({ ep: label, n: m.n, errRate: m.n ? +(m.err / m.n * 100).toFixed(2) : 0,
      p50: pctl(s, 50), p95: pctl(s, 95), p99: pctl(s, 99), max: s.length ? Math.round(s[s.length - 1]) : null });
  }
  eps.sort((a, b) => b.n - a.n);
  res.json({
    ok: true, version: APP_VERSION,
    process: { startAt: new Date(METRICS.startAt).toISOString(), uptimeSec: Math.round((Date.now() - METRICS.startAt) / 1000), node: process.version,
      rssMB: +(mem.rss / 1048576).toFixed(1), heapUsedMB: +(mem.heapUsed / 1048576).toFixed(1), elLagMs: METRICS.elLagMs },
    db: { connected: !!usersCol, mode: usersCol ? 'mongodb' : 'memory' },
    presence: { online접속추정: (typeof livePresence === 'function') ? livePresence() : null, ws채팅연결: (wss && wss.clients) ? wss.clients.size : null },
    ws: METRICS.ws,
    cache: METRICS.cache,
    supplier: { ...METRICS.supplier, apiSports오늘남음: _asUsage ? _asUsage.remaining : null, apiSports하루한도: _asUsage ? _asUsage.limit : null },
    endpoints: eps.slice(0, 40)
  });
});
// 관리자 페이지
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));

// ---------- 간단 캐시 (레이트리밋 보호) ----------
const cache = new Map();
// 🚑 공급사 호출 요청 타임아웃(장애 복구): fetch에 데드라인이 없으면 느린 공급사(TheSports 등)에서
//   요청이 무한 대기 → 1,700 동시접속에서 누적 → 이벤트루프/소켓 포화 → 사이트 전체 멈춤.
//   reqTimeout(기본 6s) 내 응답 없으면 abort. 실패 시 직전 정상 캐시가 있으면 그걸 반환(빈 결과·오류로 뭉뚱그리지 않음).
async function cachedJSON(url, ttlMs = 30000, reqTimeout = 6000) {
  const hit = cache.get(url);
  const now = Date.now();
  if (hit && now - hit.t < ttlMs) return hit.v;
  const isTs = /thesports|\/ts\/v1/i.test(url);   // 공급사 실호출 계측(캐시 미스만)
  if (isTs) METRICS.supplier.tsCall++;
  let r;
  const ctrl = new AbortController();
  const timer = setTimeout(() => { try { ctrl.abort(); } catch (_) {} }, reqTimeout);
  try { r = await fetch(url, { headers: { 'User-Agent': 'livescore-ai/1.0' }, signal: ctrl.signal }); }
  catch (e) { if (isTs) METRICS.supplier.tsFail++; if (hit) return hit.v; throw e; }   // 타임아웃/네트워크 실패 → 직전 캐시라도 유지
  finally { clearTimeout(timer); }
  if (!r.ok) { if (isTs) METRICS.supplier.tsFail++; if (hit) return hit.v; throw new Error(`upstream ${r.status}`); }
  const v = await r.json();
  cache.set(url, { t: now, v });
  return v;
}

// ---------- 관심 리그 (프론트 좌측 네비 + 종목 매핑) ----------
const LEAGUES = [
  { id: '4328', name: '프리미어리그', en: 'English Premier League', sport: 'Soccer', flag: '🏴', country: '잉글랜드' },
  { id: '4335', name: '라리가', en: 'Spanish La Liga', sport: 'Soccer', flag: '🇪🇸', country: '스페인' },
  { id: '4480', name: '챔피언스리그', en: 'UEFA Champions League', sport: 'Soccer', flag: '🇪🇺', country: '유럽' },
  { id: '4689', name: 'K리그1', en: 'South Korean K League 1', sport: 'Soccer', flag: '🇰🇷', country: '대한민국' },
  { id: '4424', name: 'MLB', en: 'MLB', sport: 'Baseball', flag: '🇺🇸', country: '미국' },
  { id: '4830', name: 'KBO', en: 'Korean KBO League', sport: 'Baseball', flag: '🇰🇷', country: '대한민국' },
  { id: '4426', name: 'NBA', en: 'NBA', sport: 'Basketball', flag: '🇺🇸', country: '미국' },
  { id: '4423', name: 'NPB', en: 'Japanese Baseball League', sport: 'Baseball', flag: '🇯🇵', country: '일본' }
];

// 종목 한글 라벨
const SPORT_KO = { Soccer: '축구', Baseball: '야구', Basketball: '농구', 'Ice Hockey': '하키', Tennis: '테니스', 'American Football': '미식축구', Volleyball: '배구', Esports: 'e스포츠' };

// ---------- 이벤트 정규화 ----------
function normEvent(e) {
  const live = /(1st|2nd|3rd|4th|half|inning|live|playing|in progress|q1|q2|q3|q4)/i.test(e.strStatus || e.strProgress || '');
  const finished = /^(ft|aet|match finished|finished)$/i.test((e.strStatus || '').trim());
  return {
    id: e.idEvent,
    name: e.strEvent,
    sport: e.strSport,
    sportKo: SPORT_KO[e.strSport] || e.strSport,
    leagueId: e.idLeague,
    league: e.strLeague,
    leagueBadge: e.strLeagueBadge,
    round: e.intRound,
    season: e.strSeason,
    home: e.strHomeTeam,
    away: e.strAwayTeam,
    homeId: e.idHomeTeam,
    awayId: e.idAwayTeam,
    homeBadge: e.strHomeTeamBadge,
    awayBadge: e.strAwayTeamBadge,
    homeScore: e.intHomeScore,
    awayScore: e.intAwayScore,
    date: e.dateEvent,
    time: e.strTime,
    timestamp: e.strTimestamp,
    status: e.strStatus,
    progress: e.strProgress,
    venue: e.strVenue,
    thumb: e.strThumb,
    video: e.strVideo,
    state: finished ? 'finished' : (live ? 'live' : 'scheduled')
  };
}

// ============================================================
//  REST API
// ============================================================

// 관심 리그 목록
app.get('/api/leagues', (req, res) => res.json({ leagues: LEAGUES }));

// 특정 날짜 + 종목의 경기 (실시간/결과)
app.get('/api/events', async (req, res) => {
  try {
    const date = req.query.date || new Date().toISOString().slice(0, 10);
    const sport = req.query.sport || 'Soccer';
    const url = `${TSDB}/eventsday.php?d=${date}&s=${encodeURIComponent(sport)}`;
    const data = await cachedJSON(url, 25000);
    const events = (data.events || []).map(normEvent);
    // 관심 리그 우선 정렬
    const pref = new Set(LEAGUES.map(l => l.id));
    events.sort((a, b) => (pref.has(b.leagueId) - pref.has(a.leagueId)) ||
      (a.state === 'live' ? -1 : 0) - (b.state === 'live' ? -1 : 0));
    res.json({ date, sport, count: events.length, events });
  } catch (e) {
    res.status(502).json({ error: String(e.message || e) });
  }
});

// 리그 순위표
app.get('/api/table', async (req, res) => {
  try {
    const id = req.query.id;
    const season = req.query.season || String(new Date().getFullYear());
    if (!id) return res.status(400).json({ error: 'id required' });
    const url = `${TSDB}/lookuptable.php?l=${id}&s=${encodeURIComponent(season)}`;
    const data = await cachedJSON(url, 120000);
    res.json({ table: data.table || [] });
  } catch (e) {
    res.status(502).json({ error: String(e.message || e) });
  }
});

// ============================================================
//  🏆 순위표 (실데이터) — 축구=API-Football, 야구=MLB StatsAPI/TheSports, 농구=API-Sports
// ============================================================
// 축구 리그명 → API-Football 리그 ID
const AF_RANK_ID = {
  'Premier League': 39, 'Championship': 40, 'La Liga': 140, 'Segunda División': 141, 'Serie A': 135, 'Serie B': 136,
  'Bundesliga': 78, 'Bundesliga 2': 79, 'Ligue 1': 61, 'Ligue 2': 62, 'Eredivisie': 88, 'Primeira Liga': 94,
  'Süper Lig': 203, 'Saudi Pro League': 307, 'K League 1': 292, 'K League 2': 293, 'J1 League': 98, 'J2 League': 99,
  'Major League Soccer': 253, 'Liga MX': 262, 'Brasileirão': 71, 'Liga Profesional Argentina': 128,
  'UEFA Champions League': 2, 'UEFA Europa League': 3, 'Eliteserien': 103, 'Allsvenskan': 113
};
// 농구 리그명 → API-Sports 농구 리그 ID
// R011: KBL 남자는 API-Sports 미커버(과거 48은 아이슬란드 리그여서 제거). WKBL=92 확인됨.
const AB_RANK_ID = { 'NBA': 12, 'EuroLeague': 120, 'KBL': 91, 'WKBL': 92 };   // B06: KBL=91, WKBL=92 (diag 확인)
const BASEBALL_RANK_ID = { 'MLB': 1, 'NPB': 2, 'KBO': 5 };   // R012/R013: API-Sports 야구 리그 id(검증됨)
function bskLeagueAlias(name) { const n = String(name || ''); if ((/\bNBA\b/i.test(n) || /national\s+basketball\s+association/i.test(n)) && !/g[\s-]?league|g\s*리그/i.test(n)) return 'NBA'; if (/euroleague/i.test(n)) return 'EuroLeague'; if (/\bWKBL\b|women'?s?\s*korean|여자\s*농구/i.test(n)) return 'WKBL'; if (/\bKBL\b|korean?\s*basketball|한국?\s*농구/i.test(n)) return 'KBL'; return name; }
async function rankFootball(league, season) {
  const lid = AF_RANK_ID[league] || (/^\d+$/.test(league) ? league : null);
  if (!lid) return { table: [], note: 'unmapped' };
  const yr = String(season || '').match(/\d{4}/); const sy = yr ? +yr[0] : new Date().getFullYear();
  const parse = j => {
    const resp = j && j.response && j.response[0];
    const st = resp && resp.league && resp.league.standings;
    const rows = (st && (st[0] || [])) || [];
    return rows.map(r => ({ rank: r.rank, teamId: r.team.id, team: r.team.name, logo: r.team.logo, played: r.all.played, win: r.all.win, draw: r.all.draw, loss: r.all.lose, points: r.points, gd: r.goalsDiff, form: r.form || '' }));
  };
  // 요청 시즌 → 비어있으면(새 시즌 시작 전 등) 직전 시즌으로 폴백
  for (const s of [sy, sy - 1]) {
    const j = await asRaw('football', `/standings?league=${lid}&season=${s}`, 3600000).catch(() => null);
    const table = parse(j);
    if (table.length) return { table, kind: 'football', season: s };
  }
  return { table: [], kind: 'football' };
}
async function rankMLB(season) {
  const m = String(season || '').match(/\d{4}/); const sy = m ? +m[0] : new Date().getFullYear();
  const DIV = { 200: 'AL West', 201: 'AL East', 202: 'AL Central', 203: 'NL West', 204: 'NL East', 205: 'NL Central' };
  for (const yr of [sy, sy - 1]) {
    const st = await mlbFetch(`/api/v1/standings?leagueId=103,104&season=${yr}&standingsTypes=regularSeason`, 600000).catch(() => null);
    if (!st) continue;
    const rows = [];
    (st.records || []).forEach(rec => (rec.teamRecords || []).forEach(tr => {
      rows.push({ team: tr.team.name, div: DIV[rec.division && rec.division.id] || '', win: tr.wins, loss: tr.losses, pct: tr.winningPercentage, gb: tr.gamesBack, streak: tr.streak ? tr.streak.streakCode : '' });
    }));
    if (rows.length) {
      // 🏟️ 지구(division)별로 묶어 6개 그룹으로 표시(평탄 26~30행 분리 방지).
      //    rankTableHtml은 r.div가 바뀔 때마다 새 표를 시작하므로 '지구순 → 지구 내 승률순'으로 정렬해야 지구별 1개 표로 묶인다.
      const DIVORD = { 'AL East': 0, 'AL Central': 1, 'AL West': 2, 'NL East': 3, 'NL Central': 4, 'NL West': 5 };
      rows.sort((a, b) => {
        const da = (DIVORD[a.div] != null ? DIVORD[a.div] : 9), db = (DIVORD[b.div] != null ? DIVORD[b.div] : 9);
        if (da !== db) return da - db;
        return parseFloat(b.pct) - parseFloat(a.pct);   // 같은 지구 내 승률 내림차순
      });
      // 순위는 지구 내 순번으로 부여(전체 통합 1~30이 아님)
      const _seen = {};
      rows.forEach(r => { const d = r.div || '-'; _seen[d] = (_seen[d] || 0) + 1; r.rank = _seen[d]; });
      return { table: rows, kind: 'baseball', season: yr };
    }
  }
  return { table: [], kind: 'baseball' };
}
// API-Sports 농구/배구 리그명 → 리그 ID 자동 검색 (하드코딩 없이 커버)
const _leagueIdCache = new Map();
// 🏐 배구 리그명(현지어 포함) → API-Sports 리그명 별칭. 성별 구분 유지(여자부는 남자 리그로 매핑 금지).
//  한국 V리그 정규리그 = API-Sports "Volleyball League"(남) / "Volleyball League Women"(여). (컵대회 Group A·B 아님)
function vbLeagueAlias(name) {
  const n = String(name || '');
  if (/v\s*리그|v-?\s*league|kovo|volleyball\s*league/i.test(n)) {
    if (/여자|여성|women|female|\bw\b/i.test(n)) return 'Volleyball League Women';   // 여자부
    if (/남자|남성|men|male|\bm\b/i.test(n)) return 'Volleyball League';             // 남자부
  }
  return name;
}
// 한국 V리그: 동명(카타르 "Volleyball League" 등) 혼입 방지 위해 국가=한국으로 정확 매핑.
async function asVolleyKRLeagueId(name) {
  const ck = 'vbkr|' + _nrm(name);
  if (_leagueIdCache.has(ck)) return _leagueIdCache.get(ck);
  let id = null;
  try {
    const j = await asRaw('volleyball', `/leagues?search=${encodeURIComponent(name)}`, 86400000);
    const arr = (j && j.response) || [];
    const nl = _nrm(name);
    const ctryName = l => String((l && l.country && (l.country.name || l.country)) || '').toLowerCase();
    const kr = l => /korea|대한민국|republic of korea|south korea/.test(ctryName(l));
    const exact = l => _nrm(l.name) === nl;
    // 1) 이름 정확일치 + 한국  2) 한국 + 'volleyball league' 포함  3) 이름 정확일치
    const best = arr.find(l => exact(l) && kr(l)) || arr.find(l => kr(l) && /volleyball\s*league/i.test(l.name || '')) || arr.find(l => exact(l) && kr(l)) || null;
    id = best && best.id;
  } catch { }
  _leagueIdCache.set(ck, id);
  return id;
}
// 🏐 배구 순위 파서 — 팀·경기·승·패·세트(goals.for/against)·승점. 단일표(정규리그) 기준.
function parseVolleyStandings(j) {
  const groups = (j && j.response) || [];
  const asStr = v => { if (v == null) return ''; if (typeof v === 'object') return String(v.name || v.long || v.short || ''); return String(v); };
  const num = v => { if (v == null || v === '') return null; if (typeof v === 'object') { const n = (v.total != null ? v.total : (v.value != null ? v.value : v.count)); return n == null ? null : +n; } const n = +v; return isNaN(n) ? null : n; };
  const out = [];
  groups.forEach(g => (Array.isArray(g) ? g : [g]).forEach(r => {
    if (!r || !r.team) return;
    out.push({
      rank: r.position || r.rank || null, teamId: r.team.id, team: asStr(r.team.name), logo: r.team.logo,
      group: asStr(r.group) || asStr(r.stage),
      played: num(r.games && r.games.played),
      win: num(r.games && r.games.win), loss: num(r.games && (r.games.lose != null ? r.games.lose : r.games.loss)),
      points: (r.points == null || typeof r.points === 'object') ? num(r.points) : r.points,
      sf: num(r.goals && r.goals.for), sa: num(r.goals && r.goals.against),
      form: (typeof r.form === 'string' ? r.form.replace(/[^WLwl]/g, '').toUpperCase().slice(-5) : '')
    });
  }));
  out.sort((a, b) => String(a.group || '').localeCompare(String(b.group || '')) || (a.rank || 99) - (b.rank || 99));
  return out;
}
// 🏐 실제 종료 경기로 팀별 집계(공유). KOVO 승점: 3-0/3-1=3, 3-2=2, 2-3=1, 0·1-3=0.
//  form 정렬: 가장 최근이 '맨 왼쪽'(newest-first) — AiScore와 동일. 중복 경기 ID 제거.
async function volleyTeamAgg(lid, sy) {
  const j = await asRaw('volleyball', `/games?league=${lid}&season=${encodeURIComponent(sy)}`, 1800000).catch(() => null);
  const arr = (j && j.response) || [];
  const T = new Map();
  const get = t => { if (!t || t.id == null) return null; if (!T.has(t.id)) T.set(t.id, { teamId: t.id, team: t.name, logo: t.logo, played: 0, win: 0, loss: 0, sf: 0, sa: 0, points: 0, _f: [] }); return T.get(t.id); };
  let finished = 0; const seen = new Set();
  arr.forEach(g => {
    if (!g || !g.teams || !g.teams.home || !g.teams.away || !g.scores) return;
    const gid = g.id != null ? String(g.id) : null; if (gid && seen.has(gid)) return; if (gid) seen.add(gid);  // 중복 경기 ID 제거
    const H = g.scores.home == null ? null : +g.scores.home, A = g.scores.away == null ? null : +g.scores.away;
    if (H == null || A == null || isNaN(H) || isNaN(A)) return;
    // 완료 경기만: 누군가 3세트 선취하고 동점 아님(예정·진행·미확정 제외)
    if (!(Math.max(H, A) >= 3 && H !== A)) return;
    const h = get(g.teams.home), a = get(g.teams.away); if (!h || !a) return;
    finished++;
    const ts = g.date ? Date.parse(g.date) : (g.timestamp ? g.timestamp * 1000 : 0);
    h.played++; a.played++; h.sf += H; h.sa += A; a.sf += A; a.sa += H;
    const hWin = H > A;
    if (hWin) { h.win++; a.loss++; if (H - A >= 2) { h.points += 3; } else { h.points += 2; a.points += 1; } }
    else { a.win++; h.loss++; if (A - H >= 2) { a.points += 3; } else { a.points += 2; h.points += 1; } }
    h._f.push({ t: ts, r: hWin ? 'W' : 'L' }); a._f.push({ t: ts, r: hWin ? 'L' : 'W' });
  });
  // form: 시간 오름차순 정렬 후 최근 5개를 뒤집어 newest-first(최신=왼쪽) 문자열로.
  T.forEach(r => { r._f.sort((p, q) => p.t - q.t); r.form = r._f.slice(-5).reverse().map(x => x.r).join(''); delete r._f; });
  return { map: T, finished };
}
// 🏐 공식 순위표 미제공 시 결과(경기)로 순위 집계 — AiScore 방식.
async function rankVolleyFromGames(lid, sy) {
  const { map, finished } = await volleyTeamAgg(lid, sy);
  const rows = [...map.values()].filter(r => r.played > 0);
  rows.sort((x, y) => y.points - x.points || (y.sf - y.sa) - (x.sf - x.sa) || y.win - x.win || String(x.team).localeCompare(String(y.team)));
  rows.forEach((r, i) => { r.rank = i + 1; });
  return finished ? rows : [];
}
async function asLeagueId(sport, name) {
  if (!name) return null;
  const ck = sport + '|' + name;
  if (_leagueIdCache.has(ck)) return _leagueIdCache.get(ck);
  let id = null;
  try {
    const j = await asRaw(sport, `/leagues?search=${encodeURIComponent(name)}`, 86400000);
    const arr = (j && j.response) || [];
    const nl = _nrm(name);
    let best = arr.find(l => _nrm(l.name) === nl) || arr.find(l => _nrm(l.name).includes(nl) || nl.includes(_nrm(l.name))) || arr[0];
    id = best && best.id;
  } catch { }
  _leagueIdCache.set(ck, id);
  return id;
}
function parseHoopStandings(j) {
  const groups = (j && j.response) || [];
  // 팀별 1행만(콘퍼런스/디비전/전체 중복 제거). 콘퍼런스 레벨 그룹을 우선 보존.
  const byTeam = new Map();
  const asStr = v => { if (v == null) return ''; if (typeof v === 'object') return String(v.name || v.long || v.short || ''); return String(v); };  // R010: 객체 문자열화 방지
  const asNum = v => { if (v == null || v === '') return null; if (typeof v === 'object') { const n = v.total ?? v.value ?? v.count; return (n == null ? null : +n); } const n = +v; return isNaN(n) ? null : n; };
  groups.forEach(g => (Array.isArray(g) ? g : [g]).forEach(r => {
    if (!r || !r.team) return;
    const gname = asStr(r.group) || asStr(r.stage);
    const key = r.team.id || r.team.name;
    const _w = asNum(r.games && (r.games.win));
    const _l = asNum(r.games && (r.games.lose != null ? r.games.lose : r.games.loss));
    // 🏀 승률: 공급사 percentage(예: "0.750") 우선, 없으면 승/(승+패)로 계산. (농구 순위는 승점이 아닌 승률 기준)
    let _pct = null;
    const _wp = r.games && r.games.win && typeof r.games.win === 'object' ? (r.games.win.percentage) : null;
    if (_wp != null && _wp !== '') { const n = parseFloat(_wp); if (!isNaN(n)) _pct = (n <= 1 ? n : n / 100).toFixed(3).replace(/^0/, ''); }
    if (_pct == null && _w != null && _l != null && (_w + _l) > 0) _pct = (_w / (_w + _l)).toFixed(3).replace(/^0/, '');
    const row = {
      rank: r.position || null, teamId: r.team.id, team: asStr(r.team.name), logo: r.team.logo, group: gname,
      played: asNum(r.games && r.games.played),
      win: _w, loss: _l, pct: _pct,
      points: (r.points == null || typeof r.points === 'object') ? asNum(r.points) : r.points
    };
    const prev = byTeam.get(key);
    const isConf = s => /(conference|east|west)/i.test(s || '');
    if (!prev || (isConf(gname) && !isConf(prev.group))) byTeam.set(key, row);
  }));
  const flat = Array.from(byTeam.values());
  flat.sort((a, b) => String(a.group || '').localeCompare(String(b.group || '')) || (a.rank || 99) - (b.rank || 99));
  return flat;
}
// 현재 농구 시즌(가을 개막 기준). 예: 2026-11 → "2026-2027"
function hoopSeason(d) { d = d || new Date(); const y = d.getUTCFullYear(), m = d.getUTCMonth() + 1; const s = (m >= 9) ? y : (y - 1); return s + '-' + (s + 1); }
async function rankBasketball(league, season) {
  // R008/R011: 농구 feed의 숫자 리그 id는 API-Sports 네임스페이스가 아님 → 숫자 그대로 신뢰 금지(아이슬란드 등 오매칭 원인). 이름으로만 해석.
  let lid = AB_RANK_ID[bskLeagueAlias(league)] || AB_RANK_ID[league] || null;
  if (!lid && !/^\d+$/.test(String(league))) lid = await asLeagueId('basketball', bskLeagueAlias(league));
  if (!lid) return { table: [], note: 'unmapped' };
  const cur = hoopSeason();
  const py = parseInt(cur, 10) - 1;
  for (const sy of [String(season || cur), cur, py + '-' + (py + 1)]) {
    const j = await asRaw('basketball', `/standings?league=${lid}&season=${encodeURIComponent(sy)}`, 3600000).catch(() => null);
    const table = parseHoopStandings(j);
    if (table.length) return { table, kind: 'basketball', season: sy };
  }
  return { table: [], kind: 'basketball' };
}
async function rankVolleyball(league, season) {
  const alias = vbLeagueAlias(league);
  let lid;
  if (/^\d+$/.test(String(league))) lid = league;
  else if (/^Volleyball League( Women)?$/i.test(alias)) lid = await asVolleyKRLeagueId(alias);   // 한국 V리그(국가=한국)
  else lid = await asLeagueId('volleyball', alias);
  if (!lid) return { table: [], note: 'unmapped' };
  const m = String(season || '').match(/\d{4}/); const y = m ? +m[0] : new Date().getFullYear();
  const reqY = !!m;
  // 선택 시즌 우선(연도-연도+1 / 연도). 요청 시즌이 있으면 그 시즌만 시도 → 없으면 'season-na'(현재/과거로 대체 금지).
  const cands = reqY ? [`${y}-${y + 1}`, String(y)] : [`${y}-${y + 1}`, String(y), `${y - 1}-${y}`, String(y - 1)];
  for (const sy of cands) {
    const j = await asRaw('volleyball', `/standings?league=${lid}&season=${encodeURIComponent(sy)}`, 3600000).catch(() => null);
    const table = parseVolleyStandings(j);
    if (table.length) {
      // 공식 순위표는 form이 비거나(남자부) 정렬 방향이 제각각 → 실제 종료 경기에서 newest-first form 계산해 teamId로 통일.
      //  세트 득실(sf/sa)이 비어 있으면 집계값으로 보완. 공유 캐시(asRaw 30분)로 중복 호출 방지.
      try {
        const { map } = await volleyTeamAgg(lid, sy);
        table.forEach(r => {
          const a = r.teamId != null ? map.get(r.teamId) : null;
          if (a) { if (a.form) r.form = a.form; if (r.sf == null && a.sf != null) r.sf = a.sf; if (r.sa == null && a.sa != null) r.sa = a.sa; }
        });
      } catch { }
      return { table, kind: 'volleyball', season: sy };
    }
  }
  // 공식 순위표 미제공(예: 여자부 신시즌 초반) → 결과 집계로 폴백(AiScore 방식). 완료 경기 없으면 미제공.
  for (const sy of cands) {
    const g = await rankVolleyFromGames(lid, sy).catch(() => []);
    if (g.length) return { table: g, kind: 'volleyball', season: sy, source: 'games' };
  }
  return { table: [], kind: 'volleyball', note: reqY ? 'season-na' : 'unmapped' };
}
async function rankHockey(league, season) {
  let lid = /^\d+$/.test(league) ? league : await asLeagueId('hockey', league);
  if (!lid) return { table: [], note: 'unmapped' };
  const m = String(season || '').match(/\d{4}/); const y = m ? +m[0] : new Date().getFullYear();
  for (const sy of [String(y), String(y - 1)]) {
    const j = await asRaw('hockey', `/standings?league=${lid}&season=${encodeURIComponent(sy)}`, 3600000).catch(() => null);
    const table = parseHoopStandings(j);
    if (table.length) return { table, kind: 'hockey', season: sy };
  }
  return { table: [], kind: 'hockey' };
}
// R012/R013: KBO·NPB 순위 — API-Sports 야구 /standings (리그 48=아이슬란드 같은 교차 네임스페이스 숫자 신뢰 금지)
async function rankBaseballAS(league, season) {
  let lid = BASEBALL_RANK_ID[league] || null;
  if (!lid) { if (/kbo|korea|대한민국/i.test(league)) lid = 5; else if (/npb|nippon|japan|일본/i.test(league)) lid = 2; }
  if (!lid) return { table: [], note: 'unmapped', kind: 'baseball' };
  const m = String(season || '').match(/\d{4}/); const y = m ? +m[0] : new Date().getFullYear();
  for (const sy of [y, y - 1]) {
    const j = await asRaw('baseball', `/standings?league=${lid}&season=${sy}`, 1800000).catch(() => null);
    const table = parseHoopStandings(j);   // games.win/lose·position 구조 공통
    if (table.length) return { table, kind: 'baseball', season: String(sy) };
  }
  return { table: [], kind: 'baseball' };
}
// 🔎 야구 순위 원문 진단(관리자 전용) — API-Sports 원문 games 구조(win/lose/draw/tie 유무)와 서버 변환 비교용.
//    목적: 무승부가 패에 접혀 있는지(별도 draw 필드 유무) '원문'으로 확인. 소스 전환·데이터 변경 없음. 비밀값 미노출.
app.get('/api/diag/baseballstand', async (req, res) => {
  if (!ADMIN_KEY || (req.query.key || '') !== ADMIN_KEY) return res.status(403).json({ ok: false, error: 'forbidden' });
  const league = String(req.query.league || 'KBO');
  let lid = (typeof BASEBALL_RANK_ID !== 'undefined' && BASEBALL_RANK_ID[league]) || null;
  if (!lid) { if (/kbo|korea|대한민국/i.test(league)) lid = 5; else if (/npb|nippon|japan|일본/i.test(league)) lid = 2; }
  if (!lid) return res.json({ ok: false, note: 'unmapped' });
  const m = String(req.query.season || '').match(/\d{4}/); const y = m ? +m[0] : new Date().getFullYear();
  try {
    const j = await asRaw('baseball', `/standings?league=${lid}&season=${y}`, 60000).catch(() => null);
    const rows = []; const groups = (j && j.response) || [];
    groups.forEach(g => (Array.isArray(g) ? g : [g]).forEach(r => { if (!r || !r.team) return; rows.push({ team: r.team.name, position: r.position, gamesRaw: r.games }); }));   // gamesRaw = 원문 그대로(win/lose/draw/played 등)
    res.json({ ok: true, league, lid, season: y, count: rows.length, note: 'gamesRaw는 API-Sports 원문. draw/tie 필드 유무로 무승부 분리 가능 여부 확인.', rows });
  } catch (e) { res.json({ ok: false, error: String((e && e.message) || e) }); }
});
app.get('/api/rank', async (req, res) => {
  const sport = req.query.sport || 'football', league = req.query.league || '', season = req.query.season || '';
  try {
    let out = { table: [] };
    if (sport === 'football') {
      // #EPL/유럽 순위: TheSports 공식표 우선(현재+과거 시즌). 실패 시 API-Football 폴백.
      out = await rankFootballTS(league, season).catch(() => null);
      // 과거 시즌 데이터 없음(season-na)은 '미제공'으로 그대로 반환 — 현재 시즌으로 대체하지 않음.
      if (out && out.note === 'season-na') { /* keep as-is */ }
      else if (!out || !out.table || !out.table.length) {
        const af = await rankFootball(league, season).catch(() => null);
        if (af && af.table && af.table.length) out = af;
        else if (!out) out = (af || { table: [], kind: 'football' });
      }
      /* v728 (1차 보완 03): 요청 시즌과 응답 시즌이 같을 때만 표시 — 다른 연도 표로 대체 금지.
         (12/5 운영 실측: 'Saudi Pro League' 2025 요청 → 다른 공급원 폴백이 2024 표 반환. TheSports 대회 매칭 실패가 원인)
         응답 시즌 연도가 요청 연도와 다르거나 확인할 수 없으면 '해당 시즌 순위 미제공'. 요청 시즌이 없으면 종전과 같음. */
      { const _rq = (String(season || '').match(/\d{4}/) || [])[0];
        if (_rq && out && out.table && out.table.length) {
          const _ry = (String(out.season == null ? '' : out.season).match(/\d{4}/) || [])[0];
          if (_ry !== _rq) out = { table: [], note: 'season-na', kind: 'football', season: _rq, reason: 'season-mismatch', gotSeason: out.season == null ? null : out.season };
        } }
    }
    else if (sport === 'baseball') {
      if (/KBO|NPB|CPBL|korea|japan|대한민국|일본/i.test(league)) out = await rankBaseballAS(league, season);   // R012/R013: KBO·NPB API-Sports 순위
      // #3: MLB(및 리그 미지정)만 MLB 순위. ABL 등 미매핑 리그는 MLB로 오폴백 금지 → 'unmapped'로 제공불가 안내.
      else if (!league || /MLB|major\s*league|메이저|american\s*league|national\s*league|아메리칸|내셔널/i.test(league)) out = await rankMLB(season);
      else out = { table: [], note: 'unmapped' };
    }
    else if (sport === 'basketball') {
      // v676: 순위 메뉴도 TheSports 공식표(팀 ID = TheSports) 우선. 다른 공급사 숫자 ID가 팀 상세로 넘어가 이름 추정 연결되던 경로 제거.
      try {
        const comps = await _bskResolveMajorComps().catch(() => ({}));
        const c = comps[bskLeagueAlias(league)] || null;
        const reqY = (String(season || '').match(/\d{4}/) || [])[0];
        if (c && c.id && (!reqY || reqY === hoopSeason().slice(0, 4))) {
          const v = await bskStandingTS(c.id);
          const rowsOf = v && v.found ? (v.groups && v.groups.length ? v.groups.flatMap(g => g.table.map(r => Object.assign({}, r, { group: g.name }))) : (v.table || [])) : [];
          if (rowsOf.length >= 2) out = { table: rowsOf.map(r => ({ rank: r.rank, teamId: r.teamId, team: r.team, teamKo: r.teamKo, logo: r.logo, group: r.group || '', played: r.played, win: r.win, loss: r.loss, pct: (r.pct != null ? Number(r.pct).toFixed(3).replace(/^0/, '') : null), points: null })), kind: 'basketball', season: hoopSeason(), seasonId: v.seasonId || '', compId: c.id, src: 'thesports' };
        }
      } catch (e) { }
      /* v727 (CEO 지시 12/4): KBL·WKBL '이전 시즌'은 API-Sports 조회를 하지 않는다(그 공급원의 저장 결과도 쓰지 않음 — 조회 자체를 하지 않으므로 캐시도 읽지 않음, 기존 데이터 삭제 없음).
         TheSports 시즌 목록에서 요청 연도의 시즌을 찾아 공식 표를 받으면 그 표만 표시. 확인할 수 없으면 '해당 시즌 순위 미제공'(season-na).
         현재 시즌·NBA 등 다른 리그는 종전 경로 그대로. */
      const _kbAlias = bskLeagueAlias(league), _kbReqY = (String(season || '').match(/\d{4}/) || [])[0];
      const _kbPast = (_kbAlias === 'KBL' || _kbAlias === 'WKBL') && !!_kbReqY && _kbReqY !== hoopSeason().slice(0, 4);
      if (_kbPast && (!out || !out.table || !out.table.length)) {
        out = null;
        try {
          const comps = await _bskResolveMajorComps().catch(() => ({}));
          const c = comps[_kbAlias] || null;
          const sl = (c && c.id) ? await tsFetch('/basketball/season/list', { uuid: c.id }, 6 * 3600e3, 9000).catch(() => null) : null;
          const ss = (sl && Array.isArray(sl.results)) ? sl.results : [];
          const hit = ss.find(x => x && String(x.year || '').indexOf(_kbReqY) === 0);
          if (hit && hit.id) {
            const sd = await tsFetch('/basketball/season/recent/table/detail', { uuid: hit.id }, 1800e3, 9000).catch(() => null);
            const t = ((sd && sd.results) || []).find(x => x && (x.rows || []).length >= 2);
            if (t) {
              const nm = await bskResolveNames(t.rows.map(r => r.team_id)).catch(() => ({}));
              const table = t.rows.map(r => { const w = +r.won || 0, l = +r.lost || 0; return { rank: +r.position || null, teamId: r.team_id, team: (nm[r.team_id] && nm[r.team_id].name) || '', logo: (nm[r.team_id] && nm[r.team_id].logo) || '', played: w + l, win: w, loss: l, pct: (w + l) ? (w / (w + l)).toFixed(3).replace(/^0/, '') : null, points: null }; }).sort((a, b) => (a.rank || 99) - (b.rank || 99));
              out = { table, kind: 'basketball', season: String(hit.year || _kbReqY), seasonId: hit.id, compId: c.id, src: 'thesports' };
            }
          }
          if (!out) out = { table: [], note: 'season-na', kind: 'basketball', reqSeason: String(season), reason: 'kb-past-ts-unavailable', tsSeasonList: sl ? ss.length : 'failed' };
        } catch (e) { out = { table: [], note: 'season-na', kind: 'basketball', reqSeason: String(season), reason: 'kb-past-ts-unavailable' }; }
      }
      if (!_kbPast && (!out || !out.table || !out.table.length)) { out = await rankBasketball(league, season); if (out && out.table && out.table.length) { out.src = 'apisports'; out.idNs = 'apisports'; } }
      /* v726 (3차 통합 2단계): 선택 시즌과 응답 시즌이 다르면 표시 금지. 실측(12/4 운영 v725): KBL·WKBL season=2025·2024 요청 →
         TheSports 경로는 현재 시즌만이라 건너뛰고, 다른 공급사 폴백이 2026-2027 표를 그대로 반환(선택 2025인데 현재 시즌 표 표시).
         TheSports 계정은 KBL season/list 0건·diary 최근 30일만 허용 → 이전 시즌 공식 표 없음 → '선택 시즌 미제공'(season-na). 현재 시즌 동작은 그대로. */
      { const reqY2 = (String(season || '').match(/\d{4}/) || [])[0];
        const gotY = (String((out && out.season) || '').match(/\d{4}/) || [])[0];
        if (reqY2 && reqY2 !== hoopSeason().slice(0, 4) && (!gotY || gotY !== reqY2)) out = { table: [], note: 'season-na', kind: 'basketball', reqSeason: String(season), gotSeason: (out && out.season) || '', reason: (out && out.reason) || '' }; }
    }
    else if (sport === 'volleyball') out = await rankVolleyball(league, season);
    else if (sport === 'hockey') out = await rankHockey(league, season);
    res.json(out);
  } catch (e) { res.status(502).json({ table: [], error: String(e.message || e) }); }
});

// 🔎 축구 순위 연결 진단(배포 후 검증용): 리그명/대회ID → TheSports 대회·현재시즌·팀수 확인
app.get('/api/football/rankdebug', async (req, res) => {
  try {
    const league = String(req.query.league || 'Premier League');
    const season = String(req.query.season || '');
    const idx = await _fbLoadCompIdx();
    const compId = idx.byId.has(league) ? league : _fbMatchCompByName(idx, league);
    const comp = compId ? idx.byId.get(compId) : null;
    const seasons = compId ? ((await _fbLoadSeasonList()).byComp.get(compId) || []).map(s => s.year) : [];
    const out = await rankFootballTS(league, season).catch(e => ({ error: String((e && e.message) || e) }));
    res.json({
      league, season, compId, compName: comp && comp.name, cur_season_id: comp && comp.cur_season_id,
      compsLoaded: idx.byId.size, seasonsKnown: seasons, source: out && out.source, note: out && out.note, seasonLabel: out && out.season,
      teams: (out && out.table) ? out.table.length : 0,
      top3: (out && out.table) ? out.table.slice(0, 3).map(r => ({ rank: r.rank, team: r.team, p: r.played, gf: r.gf, ga: r.ga, pts: r.points })) : []
    });
  } catch (e) { res.json({ error: String((e && e.message) || e) }); }
});

// 🔎 배구 V리그 순위 연결 진단: 리그명 → API-Sports 리그ID(국가 포함)·시즌·팀수 확인
app.get('/api/volleyball/rankdebug', async (req, res) => {
  try {
    const league = String(req.query.league || 'V리그 남자부');
    const season = String(req.query.season || '2026-2027');
    const alias = vbLeagueAlias(league);
    let lid = null, cands = [];
    try {
      const j = await asRaw('volleyball', `/leagues?search=${encodeURIComponent(alias)}`, 86400000);
      (j && j.response || []).forEach(l => cands.push({ id: l.id, name: l.name, country: (l.country && (l.country.name || l.country)) || '' }));
    } catch (e) {}
    lid = /^Volleyball League( Women)?$/i.test(alias) ? await asVolleyKRLeagueId(alias) : await asLeagueId('volleyball', alias);
    const out = await rankVolleyball(league, season).catch(e => ({ error: String((e && e.message) || e) }));
    res.json({
      league, alias, resolvedLeagueId: lid, season, note: out && out.note, seasonUsed: out && out.season, source: (out && out.source) || 'standings',
      teams: (out && out.table) ? out.table.length : 0, searchCandidates: cands.slice(0, 8),
      rows: (out && out.table) ? out.table.slice(0, 8).map(r => ({ rank: r.rank, team: r.team, teamId: r.teamId, logo: !!r.logo, p: r.played, w: r.win, l: r.loss, sets: (r.sf != null || r.sa != null) ? (r.sf + ':' + r.sa) : null, pts: r.points, last5: r.form || '' })) : []
    });
  } catch (e) { res.json({ error: String((e && e.message) || e) }); }
});

// 경기 상세 (클릭 시)
app.get('/api/event', async (req, res) => {
  try {
    const id = req.query.id;
    if (!id) return res.status(400).json({ error: 'id required' });
    const url = `${TSDB}/lookupevent.php?id=${id}`;
    const data = await cachedJSON(url, 20000);
    const ev = (data.events && data.events[0]) ? normEvent(data.events[0]) : null;
    const raw = (data.events && data.events[0]) || null;
    res.json({ event: ev, boxscore: raw ? raw.strResult : null, description: raw ? raw.strDescriptionEN : null });
  } catch (e) {
    res.status(502).json({ error: String(e.message || e) });
  }
});

// 간단 AI 예측 (배당/최근 상태 기반 규칙 — 데모용, 후에 모델로 교체 가능)
app.get('/api/predict', async (req, res) => {
  const h = Number(req.query.h ?? NaN), a = Number(req.query.a ?? NaN);
  // 스코어 기반 간이 승률 (실데이터 없을 때 균형값)
  let pw = 40, pd = 25, pl = 35;
  if (!isNaN(h) && !isNaN(a)) {
    const diff = h - a;
    pw = Math.max(8, Math.min(88, 45 + diff * 12));
    pl = Math.max(8, Math.min(88, 45 - diff * 12));
    pd = Math.max(4, 100 - pw - pl);
    const s = pw + pd + pl; pw = Math.round(pw / s * 100); pd = Math.round(pd / s * 100); pl = 100 - pw - pd;
  }
  res.json({ home: pw, draw: pd, away: pl, confidence: Math.min(92, 60 + Math.abs((h||0)-(a||0)) * 8) });
});


// 팀 최근 경기 (TheSportsDB · 팀명 검색 → 최근 5경기)
app.get('/api/team/recent', async (req, res) => {
  try {
    const name = req.query.name;
    if (!name) return res.status(400).json({ error: 'name' });
    const s = await cachedJSON(`${TSDB}/searchteams.php?t=${encodeURIComponent(name)}`, 86400000).catch(() => ({ teams: [] }));
    // 종목 힌트가 오면 동명이인(여자팀·유소년 등) 구분: 이름 정확일치 + (가능하면)종목 일치 우선
    const wantSport = (req.query.sport || '').toLowerCase();
    const SP_MAP = { football: 'soccer', basketball: 'basketball', baseball: 'baseball', volleyball: 'volleyball', hockey: 'ice hockey' };
    const arr = (s.teams || []);
    const nl = String(name).toLowerCase().trim();
    let team = arr.find(t => String(t.strTeam || '').toLowerCase() === nl && (!wantSport || String(t.strSport || '').toLowerCase() === (SP_MAP[wantSport] || wantSport)))
      || arr.find(t => (!wantSport || String(t.strSport || '').toLowerCase() === (SP_MAP[wantSport] || wantSport)))
      || arr[0];
    if (!team) return res.json({ team: null, events: [], next: [] });
    const [last, next] = await Promise.all([
      cachedJSON(`${TSDB}/eventslast.php?id=${team.idTeam}`, 300000).catch(() => ({ results: [] })),
      cachedJSON(`${TSDB}/eventsnext.php?id=${team.idTeam}`, 600000).catch(() => ({ events: [] }))
    ]);
    const mapEv = e => ({ id: e.idEvent, date: e.dateEvent, time: e.strTime, home: e.strHomeTeam, away: e.strAwayTeam, hs: e.intHomeScore, as: e.intAwayScore, league: e.strLeague });
    const events = (last.results || []).slice(0, 8).map(mapEv);
    const nextEvents = (next.events || []).slice(0, 6).map(mapEv);
    res.json({
      team: { id: team.idTeam, name: team.strTeam, badge: team.strTeamBadge || team.strBadge || '',
        country: team.strCountry || '', league: team.strLeague || '', sport: team.strSport || '',
        stadium: team.strStadium || '', formed: team.intFormedYear || '', manager: team.strManager || '',
        desc: (team.strDescriptionEN || '').slice(0, 320) },
      events, next: nextEvents
    });
  } catch (e) {
    res.json({ team: null, events: [], next: [] });
  }
});

// 🏟️ 팀 상세(API-Sports team_id 기반) — 이름검색이 아닌 정확한 ID로 조회(동명·여자팀 혼입 방지)
//    TheSportsDB 무료키(3)가 searchteams에 403을 반환하므로, 순위표에서 넘어온 team_id를 사용.
app.get('/api/team/as', async (req, res) => {
  // 🟢 TheSports ONLY. 팀 상세 기본(팀정보 + 최근/다음 경기). API-Sports 미사용.
  const sport = String(req.query.sport || 'football').toLowerCase();
  const id = req.query.id;
  if (!id) return res.json({ team: null, events: [], next: [], note: 'noId' });
  const today = new Date().toISOString().slice(0, 10);
  const idStr = String(id);
  try {
    if (sport === 'football') {
      let team = null;
      if (typeof TS_ON === 'undefined' ? true : TS_ON) {
        const tt = await tsFootTeam(idStr).catch(() => null);
        if (tt && tt.name) {
          const cc = await _tsCountryName(tt.countryId).catch(() => '');
          const fy = Number(tt.foundation);   // 창단 '연도'
          // 감독·경기장 보강(모두 TheSports 인증 경로). 미제공 필드는 숨김(가짜 생성 없음).
          const [coach, venue] = await Promise.all([
            tt.coachId ? tsCoach(tt.coachId).catch(() => null) : Promise.resolve(null),
            tt.venueId ? tsVenue(tt.venueId).catch(() => null) : Promise.resolve(null)
          ]);
          team = {
            id: idStr, name: tt.name, badge: tt.logo || '', country: cc || '',
            formed: (fy >= 1800 && fy <= (new Date().getUTCFullYear() + 1)) ? fy : '',
            totalPlayers: tt.totalPlayers || 0, foreignPlayers: tt.foreignPlayers || 0,
            marketValue: tt.marketValue || 0, marketCur: tt.marketCur || '',
            manager: (coach && coach.name) || '', coachNat: (coach && coach.nationality) || '', formation: (coach && coach.formation) || '',
            stadium: (venue && venue.name) || '', venueCity: (venue && venue.city) || '', venueCap: (venue && venue.capacity != null) ? venue.capacity : null
          };
        }
      }
      const tg = await tsTeamDiaryGames('football', idStr, today).catch(() => null);
      if (!team && tg && tg.name) team = { id: idStr, name: tg.name, badge: tg.logo || '' };
      return res.json({ team, events: (tg && tg.events) || [], next: (tg && tg.next) || [], source: 'thesports' });
    }
    if (sport === 'basketball' || sport === 'baseball' || sport === 'volleyball' || sport === 'hockey') {
      const nameQ = String(req.query.name || '').trim();
      let useId = idStr;
      let tg = await tsTeamDiaryGames(sport, useId, today).catch(() => null);
      // R01: 순위표가 공급사 숫자 ID(API-Sports)를 넘겨 TheSports 조회가 비는 경우 → 팀명으로 실제 TheSports ID 복원 후 재조회.
      //   (숫자 ID이고 결과가 비었을 때만 1회 복원. 이미 열린 경우는 그대로 사용.)
      if (nameQ && (!tg || (!tg.name && !((tg.events || []).length) && !((tg.next || []).length))) && /^\d+$/.test(useId)) {
        const rid = await tsResolveTeamIdByName(sport, nameQ, today).catch(() => null);
        if (rid && rid !== useId) { useId = rid; tg = await tsTeamDiaryGames(sport, useId, today).catch(() => null); }
      }
      const team = { id: useId, name: (tg && tg.name) || nameQ || '', badge: (tg && tg.logo) || '' };
      return res.json({ team, events: (tg && tg.events) || [], next: (tg && tg.next) || [], source: 'thesports', resolvedId: (useId !== idStr) ? useId : undefined });
    }
    return res.json({ team: null, events: [], next: [], note: 'sport-todo' });
  } catch (e) { return res.json({ team: null, events: [], next: [], error: String(e.message || e) }); }
});

// 팀 선수단 (쿼터 보호: 24h 장기 캐시 — 탭을 열 때만 1회 호출, 전 지역 공유 캐시)
// ⭐ v661: TheSports 공식 선수단(고급데이터 team/squad/list) — 축구·농구 공용. 6시간 캐시.
//   응답: results=[{id, team:{id,name}, squad:[{player:{id,name}, position, shirt_number}]}]
//   축구는 선수 사진을 player/list(영구 메모리 캐시)로 보강. 미제공 값은 빈칸(추정 금지).
function _parseTsSquad(r) {
  const row = (r && Array.isArray(r.results)) ? r.results[0] : null;
  const sq = (row && Array.isArray(row.squad)) ? row.squad : [];
  return sq.map(s => ({
    id: (s.player && s.player.id) || '',
    name: String((s.player && s.player.name) || '').trim(),
    number: (s.shirt_number != null && s.shirt_number !== '') ? String(s.shirt_number) : '',
    pos: String(s.position || '').toUpperCase(),
    photo: ''
  })).filter(p => p.id && p.name);
}
// v674: 종목별 선수 사진(같은 TheSports 선수 ID). 축구=with_stat/list, 그 외=/{sport}/player/list(농구 인증 확인). 24h 캐시.
const _PHOTO = new Map();
async function tsPlayerPhoto(sport, pid) {
  if (!pid) return '';
  const k = sport + '|' + pid; if (_PHOTO.has(k)) return _PHOTO.get(k);
  let ph = '';
  if (sport === 'football') { const inf = await tsFbPlayer(pid).catch(() => ({})); ph = (inf && inf.logo) || ''; }
  else { const r = await tsFetch('/' + sport + '/player/list', { uuid: pid }, 24 * 3600e3, 8000).catch(() => null); const p = (r && Array.isArray(r.results)) ? r.results[0] : null; ph = (p && String(p.id) === String(pid) && p.logo) || ''; }
  _PHOTO.set(k, ph); return ph;
}
async function tsFillPhotos(sport, players, max) {
  const need = players.filter(p => p && p.id && !p.photo).slice(0, max || 60);
  for (let i = 0; i < need.length; i += 8) await Promise.all(need.slice(i, i + 8).map(async p => { const ph = await tsPlayerPhoto(sport, p.id).catch(() => ''); if (ph) p.photo = ph; }));
  return players;
}
// 목록 화면용 일괄 사진 — 화면이 선수 수만큼 개별 요청하지 않도록 서버에서 묶어서 전달
app.get('/api/players/photos', async (req, res) => {
  const sport = String(req.query.sport || 'football').toLowerCase();
  const ids = String(req.query.ids || '').split(',').map(x => x.trim()).filter(x => /^[a-z0-9]{6,20}$/i.test(x)).slice(0, 60);
  const out = {};
  for (let i = 0; i < ids.length; i += 8) await Promise.all(ids.slice(i, i + 8).map(async id => { const ph = await tsPlayerPhoto(sport, id).catch(() => ''); if (ph) out[id] = ph; }));
  res.set('Cache-Control', 'public, max-age=3600');
  res.json({ sport, photos: out, asked: ids.length, found: Object.keys(out).length });
});
async function tsOfficialSquad(sport, tid) {
  const r = await tsFetch('/' + sport + '/team/squad/list', { uuid: tid }, 6 * 3600e3, 9000).catch(() => null);
  const players = _parseTsSquad(r);
  if (sport === 'football' && players.length) {
    for (let i = 0; i < players.length; i += 10) {
      await Promise.all(players.slice(i, i + 10).map(async p => { const inf = await tsFbPlayer(p.id).catch(() => ({})); if (inf && inf.logo) p.photo = inf.logo; }));
    }
  }
  if (sport !== 'football' && players.length) await tsFillPhotos(sport, players, 40);   // v674: 농구 등 선수단 사진 보강(선수 개별 정보의 사진)
  const order = sport === 'football' ? { G: 0, D: 1, M: 2, F: 3 } : { G: 0, F: 1, C: 2 };
  players.sort((a, b) => ((order[a.pos] != null ? order[a.pos] : 9) - (order[b.pos] != null ? order[b.pos] : 9)) || ((parseInt(a.number, 10) || 999) - (parseInt(b.number, 10) || 999)));
  return players;
}
app.get('/api/team/squad', async (req, res) => {
  const sport = String(req.query.sport || 'football').toLowerCase();
  const id = req.query.id;
  if (!id && !req.query.name) return res.json({ players: [], note: 'noId' });
  try {
    if (sport === 'football') {
      // ⭐ v661: TheSports 고급데이터 공식 선수단(team/squad/list) 우선.
      if (id) {
        const off = await tsOfficialSquad('football', String(id)).catch(() => null);
        if (off && off.length) return res.json({ players: off, kind: 'official', src: 'thesports' });
      }
      // 폴백: 공식 선수단 미수신 시 '직전 경기 라인업(선발+벤치)'(실제 출전 선수, 가짜 생성 없음).
      if (!id) return res.json({ players: [], note: 'noId', src: 'thesports' });
      const last = await tsFbTeamLastLineup(String(id), new Date().toISOString().slice(0, 10)).catch(() => null);
      if (last && (last.startXI || []).length) {
        const mk = (p, role) => ({ id: p.id, name: p.name, number: (p.number != null ? p.number : ''), pos: p.pos || '', photo: p.photo || '', role });
        const lp = [].concat((last.startXI || []).map(p => mk(p, 'start')), (last.subs || []).map(p => mk(p, 'bench')));
        return res.json({ players: lp, kind: 'last', formation: last.formation || '', coach: last.coach || '', lastDate: last.lastDate || '', lastOpp: last.lastOpp || '', note: 'last', src: 'thesports' });
      }
      return res.json({ players: [], note: 'empty', src: 'thesports' });
    }
    if (sport === 'basketball') {
      // ⭐ v661: TheSports 고급데이터 공식 선수단(basketball/team/squad/list). (API-Sports 해지 → 기존 경로 제거)
      //   id가 TheSports 팀 id가 아니면(Goalserve 등) 팀명으로 TheSports 팀 id를 실제 diary 매칭으로 해석.
      let tid = /^[a-z0-9]{12,18}$/.test(String(id || '')) ? String(id) : '';
      if (!tid && req.query.name) {
        const c = await tsResolveTeamCandidates('basketball', String(req.query.name), new Date().toISOString().slice(0, 10)).catch(() => []);
        const pick = (c || []).find(x => x.exact) || (c || [])[0];
        if (pick) tid = pick.id;
      }
      if (!tid) return res.json({ players: [], note: 'empty', src: 'thesports' });
      const players = await tsOfficialSquad('basketball', tid).catch(() => []);
      if (players && players.length) return res.json({ players, kind: 'official', note: '', src: 'thesports', tid });
      // v677 W04 / v679: 공식 선수단이 비면 같은 팀 ID의 최근 종료 경기 박스스코어(live/history)의 실제 출전 선수만 표시(kind:'recent').
      //   다른 팀·이름 유사 선수로 채우지 않음. 확인 근거(원본 응답 형태·건수, 조회 경기 ID·기간, 파싱 결과)를 evidence로 함께 반환.
      //   '빈 배열'은 미제공·권한 부족의 확정 근거가 아님 → status는 확인된 사실만('empty-array' 등) 기록.
      const ev = { teamId: tid, competitionId: '', seasonId: '', squad: null, recent: null, conclusion: 'cause-under-investigation' };   // v680: 빈 배열만으로 미제공·권한 부족 확정 안 함
      try {
        const rq = await tsFetch('/basketball/team/squad/list', { uuid: tid }, 6 * 3600e3, 9000).catch(e => ({ __err: String((e && e.message) || e) }));
        const rr = rq && rq.results;
        ev.squad = { endpoint: '/basketball/team/squad/list', httpOk: !(rq && rq.__err), err: (rq && (rq.__err || rq.err || rq.error)) || null, code: (rq && rq.code != null) ? rq.code : null,
          resultsType: Array.isArray(rr) ? 'array(' + rr.length + ')' : (rr == null ? 'null' : typeof rr),
          status: (rq && rq.__err) ? 'request-failed' : (Array.isArray(rr) && !rr.length ? 'empty-array' : (rr == null ? 'no-results' : 'has-results')), parsed: 0 };
      } catch (e) { ev.squad = { endpoint: '/basketball/team/squad/list', status: 'check-failed', err: String((e && e.message) || e) }; }
      try {
        const today = new Date().toISOString().slice(0, 10);
        const tg = await tsTeamDiaryGames('basketball', tid, today).catch(() => null);
        const games = ((tg && tg.events) || []).slice(0, 4);
        const seen = new Map(); let used = 0; const gl = [];
        for (const gm of games) {
          const side = String(gm.homeId) === String(tid) ? 'home' : (String(gm.awayId) === String(tid) ? 'away' : '');
          if (!side) { gl.push({ matchId: gm.id, date: gm.date, side: '', status: 'team-not-in-match' }); continue; }
          const raw = await tsFetch('/basketball/match/live/history', { uuid: gm.id }, 1800000).catch(e => ({ __err: String((e && e.message) || e) }));
          const it = raw && raw.results; const rp = it && it.players;
          const rawSide = Array.isArray(rp) && Array.isArray(rp[side === 'home' ? 0 : 1]) ? rp[side === 'home' ? 0 : 1].length : null;
          const h = await tsBskHistory(gm.id).catch(() => null); const arr = (h && h[side]) || [];
          gl.push({ matchId: gm.id, date: gm.date, side, status: (raw && raw.__err) ? 'request-failed' : (!it ? 'no-results' : (Array.isArray(rp) && !rp.length ? 'players-empty-array' : (rawSide === 0 ? 'side-empty' : 'has-players'))), rawPlayers: Array.isArray(rp) ? rp.length : null, rawSide, parsed: arr.length });
          if (!arr.length) continue; used++;
          arr.forEach(p => { if (!p || !p.id || !p.name) return; const o = seen.get(p.id) || { id: p.id, name: p.name, number: p.number || '', pos: '', photo: p.photo || '', apps: 0 }; if (p.min > 0 || p.pts > 0) o.apps++; seen.set(p.id, o); });
        }
        try { const _gm0 = games[0]; if (_gm0) { const _md = await tsFetch('/basketball/match/diary', { date: String(_gm0.date || '').slice(0, 10).replace(/-/g, '') }, 3600e3, 8000).catch(() => null); const _r = ((_md && _md.results) || []).find(x => String(x.id) === String(_gm0.id)); if (_r) { ev.competitionId = _r.competition_id || _r.unique_tournament_id || ''; ev.seasonId = _r.season_id || ''; } } } catch (e) {}
        ev.recent = { endpoint: '/basketball/match/live/history', from: games.length ? games[games.length - 1].date : null, to: games.length ? games[0].date : null, gamesChecked: gl.length, gamesWithPlayers: used, games: gl };
        const rp = [...seen.values()].filter(p => p.apps > 0).sort((a, b) => b.apps - a.apps || (parseInt(a.number, 10) || 999) - (parseInt(b.number, 10) || 999));
        if (rp.length) { await tsFillPhotos('basketball', rp, 30).catch(() => {}); return res.json({ players: rp, kind: 'recent', gamesUsed: used, note: 'official-empty', squadSrc: (ev.squad && ev.squad.status) || '', evidence: ev, src: 'thesports', tid }); }
      } catch (e) { ev.recentErr = String((e && e.message) || e); }
      return res.json({ players: [], kind: '', note: 'empty', squadSrc: (ev.squad && ev.squad.status) || '', histChecked: (ev.recent && ev.recent.gamesChecked) || 0, histEmpty: ev.recent ? ev.recent.games.filter(g => !g.parsed).length : 0, evidence: ev, src: 'thesports', tid });
    }
    if (sport === 'volleyball') return res.json({ players: [], note: 'sport-todo', reason: 'vb-contract-na', checked: VB_PLAYER_SCOPE });   // v747 (③): 확인 범위 명시(note 유지)
    return res.json({ players: [], note: 'sport-todo' });
  } catch (e) { return res.json({ players: [], error: String(e.message || e) }); }
});

// 팀 시즌 통계 (쿼터 보호: 6h 장기 캐시 — 탭을 열 때만 호출). 축구만 제공사 통계 지원.
app.get('/api/team/stats', async (req, res) => {
  const sport = String(req.query.sport || 'football').toLowerCase();
  const id = req.query.id, league = req.query.league, season = req.query.season;
  if (!APISPORTS_KEY) return res.json({ stats: null, note: 'needKey' });
  if (!id) return res.json({ stats: null, note: 'noId' });
  try {
    if (sport === 'football') {
      let lid = AF_RANK_ID[league] || (/^\d+$/.test(String(league || '')) ? league : null);
      if (!lid) return res.json({ stats: null, note: 'noLeague' });
      const m = String(season || '').match(/\d{4}/); const sy = m ? +m[0] : new Date().getFullYear();
      let j = null;
      for (const s of [sy, sy - 1]) {
        j = await asRaw('football', `/teams/statistics?team=${encodeURIComponent(id)}&league=${encodeURIComponent(lid)}&season=${s}`, 21600000).catch(() => null);
        if (j && j.response && j.response.fixtures && j.response.fixtures.played && j.response.fixtures.played.total != null) { j._sy = s; break; }
        j = null;
      }
      const r = j && j.response;
      if (!r) return res.json({ stats: null, note: 'empty' });
      const gi = o => (o && o.total && o.total.total != null) ? o.total.total : (o && o.total != null ? o.total : null);
      const stats = {
        season: j._sy,
        played: r.fixtures && r.fixtures.played && r.fixtures.played.total,
        wins: r.fixtures && r.fixtures.wins && r.fixtures.wins.total,
        draws: r.fixtures && r.fixtures.draws && r.fixtures.draws.total,
        loses: r.fixtures && r.fixtures.loses && r.fixtures.loses.total,
        gf: gi(r.goals && r.goals.for), ga: gi(r.goals && r.goals.against),
        form: r.form || '', cleanSheet: r.clean_sheet && r.clean_sheet.total,
        failedToScore: r.failed_to_score && r.failed_to_score.total
      };
      return res.json({ stats });
    }
    return res.json({ stats: null, note: 'sport-todo' });
  } catch (e) { return res.json({ stats: null, error: String(e.message || e) }); }
});

// 👤 선수 상세(명령서 ②-7·#8): API-Sports 선수 프로필 + 시즌 기록 (team_id 아닌 정확한 player_id 사용). 장기 캐시(쿼터 보호).
// 선수 상세 — TheSports 전용(`/{sport}/player/list?uuid=`). API-Sports 제거.
//  핵심 필드(name·logo·position)는 검증됨. 그 외(생년·신장·체중·국적·등번호)는 있으면 표시, 없으면 숨김(가짜 생성 금지).
async function _tsPlayerTeamName(sport, teamId) {
  if (!teamId) return '';
  try {
    if (sport === 'football') { const t = await tsFootTeam(teamId); return (t && t.name) || ''; }
    const r = await tsFetch('/' + sport + '/team/list', { uuid: teamId }, 24 * 3600e3, 8000).catch(() => null);
    const t = r && r.results && r.results[0]; return (t && (t.name || t.short_name)) || '';
  } catch (e) { return ''; }
}
app.get('/api/player', async (req, res) => {
  const sport = String(req.query.sport || 'football').toLowerCase();
  const id = req.query.id;
  if (!id) return res.json({ player: null, note: 'noId' });
  const sp = ['football', 'basketball', 'baseball'].includes(sport) ? sport : 'football';
  try {
    // 선수 상세 경로/파라미터가 플랜·버전마다 달라, 여러 후보를 순차 시도하고 '선수 필드가 실제로 담긴' 첫 응답을 사용.
    //   후보: basic-info/player, player/list, player/additional/list, player (각각 uuid·id 파라미터 둘 다 시도).
    const bases = sp === 'football'
      ? ['/football/player/with_stat/list', '/football/basic-info/player', '/football/player/list', '/football/player/additional/list', '/football/player']   // v674: with_stat 가 인증된 경로(나이·키·국적·사진)
      : ['/' + sp + '/player/list', '/' + sp + '/basic-info/player', '/' + sp + '/player'];
    const isPlayer = o => o && typeof o === 'object' && (o.name || o.shirt_number != null || o.birthday != null || o.position != null || o.height != null);
    let p = null;
    outer:
    for (const path of bases) {
      for (const pk of ['uuid', 'id']) {
        const r = await tsFetch(path, { [pk]: id }, 6 * 3600e3, 9000).catch(() => null);
        const x = r && r.results;
        const cand = Array.isArray(x) ? x[0] : x;
        if (isPlayer(cand)) { p = cand; break outer; }
      }
    }
    if (!p) return res.json({ player: null, note: 'empty', src: 'thesports' });
    const num = v => (v == null || v === '' || isNaN(+v)) ? null : +v;
    // 생년(unix초) → 나이
    let age = null;
    const bd = num(p.birthday);
    if (bd && bd > 0) { const y = Math.floor((Date.now() / 1000 - bd) / (365.25 * 86400)); if (y > 0 && y < 120) age = y; }
    const ht = num(p.height), wt = num(p.weight);
    // 국적: 숫자 id가 아닌 문자열만 표시(국가 id는 숨김)
    const nat = (typeof p.nationality === 'string' && !/^\d+$/.test(p.nationality)) ? p.nationality : '';
    const team = await _tsPlayerTeamName(sp, p.team_id).catch(() => '');
    return res.json({
      player: {
        id: p.id, name: p.name || '', photo: p.logo || '', nationality: nat, teamId: p.team_id ? String(p.team_id) : '',   /* v690 F01: 시즌 문맥 없는 진입에서 소속팀 시즌 복원용 */
        position: p.position || '', number: p.shirt_number != null ? p.shirt_number : (p.number != null ? p.number : null),
        // v676: 원본에 단위 필드가 없음(Armstrong 190/180 실측). kg로 보기 어려운 값(>160)은 단위를 붙이지 않고 원본 숫자만 표시 — 임의 변환 금지.
        age, height: ht ? (ht + ' cm') : '', weight: wt ? (wt > 160 ? String(wt) : (wt + ' kg')) : '', weightUnitUnknown: !!(wt && wt > 160), team, season: '', stats: null,
        marketValue: num(p.market_value), marketCur: p.market_value_currency || '', contractUntil: num(p.contract_until) ? new Date(num(p.contract_until) * 1000).toISOString().slice(0, 10) : ''
      }, src: 'thesports'
    });
  } catch (e) { return res.json({ player: null, error: String((e && e.message) || e) }); }
});

// ============================================================
//  API-Sports (정식 다종목 실시간) · 프록시 + 캐싱
//  키: 환경변수 APISPORTS_KEY (헤더 x-apisports-key)
// ============================================================
// 방어적으로 읽기 (이름 변형·앞뒤 공백 대응)
const APISPORTS_KEY = (
  process.env.APISPORTS_KEY ||
  process.env.API_SPORTS_KEY ||
  process.env.APISPORT_KEY ||
  process.env.APIFOOTBALL_KEY ||
  ''
).trim();
const AS = {
  football: { host: 'v3.football.api-sports.io', ko: '축구', em: '⚽', path: '/fixtures' },
  baseball: { host: 'v1.baseball.api-sports.io', ko: '야구', em: '⚾', path: '/games' },
  basketball: { host: 'v1.basketball.api-sports.io', ko: '농구', em: '🏀', path: '/games' },
  volleyball: { host: 'v1.volleyball.api-sports.io', ko: '배구', em: '🏐', path: '/games' },
  hockey: { host: 'v1.hockey.api-sports.io', ko: '하키', em: '🏒', path: '/games' },
  handball: { host: 'v1.handball.api-sports.io', ko: '핸드볼', em: '🤾', path: '/games' },
  rugby: { host: 'v1.rugby.api-sports.io', ko: '럭비', em: '🏉', path: '/games' },
  mma: { host: 'v1.mma.api-sports.io', ko: '격투기', em: '🥊', path: '/fights' },
  esports: { host: '', ko: 'e스포츠', em: '🎮', path: '' }   // TheSports 전용(LOL/DOTA2/CS2) — API-Sports 미사용
};

// 타임존 쿼리: API-Sports는 "Asia/Seoul"처럼 슬래시가 살아있어야 인식. encodeURIComponent는 슬래시를 %2F로 바꿔
// v1 종목(배구·농구·하키 등)이 '잘못된 타임존'으로 보고 0건 반환 → 슬래시만 원복(다른 특수문자는 안전하게 인코딩 유지)
function tzq(tz) { return encodeURIComponent(tz || 'Asia/Seoul').replace(/%2F/gi, '/'); }
// 옛 타임존 별칭 → 표준 IANA 이름으로 정규화. (일부 서버/ICU가 Asia/Saigon 같은 옛 이름을 잘못 처리해
//  날짜 필터가 깨지고 경기가 0건이 되는 문제 방어. 베트남 기기가 흔히 Asia/Saigon을 보냄)
const TZ_ALIAS = {
  'Asia/Saigon': 'Asia/Ho_Chi_Minh', 'Asia/Calcutta': 'Asia/Kolkata', 'Asia/Rangoon': 'Asia/Yangon',
  'Asia/Katmandu': 'Asia/Kathmandu', 'Asia/Ulan_Bator': 'Asia/Ulaanbaatar', 'Asia/Chongqing': 'Asia/Shanghai',
  'Asia/Harbin': 'Asia/Shanghai', 'Europe/Kiev': 'Europe/Kyiv', 'America/Buenos_Aires': 'America/Argentina/Buenos_Aires'
};
function canonTz(tz) {
  tz = String(tz || '').trim() || 'Asia/Seoul';
  if (TZ_ALIAS[tz]) tz = TZ_ALIAS[tz];
  try { new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date()); return tz; }
  catch { return 'Asia/Seoul'; }   // 인식 못 하는 타임존은 안전하게 서울로
}
let _asCalls = 0, _asUsage = null, _bootAt = Date.now();   // 📊 API-Sports 호출량 추적
let _asFailStreak = 0;   // 🔴 API-Sports 연속 실패(네트워크/429/5xx/한도초과) 카운트 — 성공 시 0으로 리셋
async function asRaw(sport, path, ttl = 30000) {
  const cfg = AS[sport]; if (!cfg) throw new Error('bad sport');
  const url = `https://${cfg.host}${path}`;
  const hit = cache.get(url), now = Date.now();
  if (hit && now - hit.t < ttl) return hit.v;
  _asCalls++; METRICS.supplier.asCall++;   // 📊 실제 API-Sports 호출 1건 (캐시 miss)
  let r;
  // 🚑 API-Sports 요청 타임아웃(장애 복구): 응답이 7s 내 없으면 abort → 느린 공급사로 요청이 무한 대기하지 않게.
  const _ctrl = new AbortController();
  const _timer = setTimeout(() => { try { _ctrl.abort(); } catch (_) {} }, 7000);
  try {
    r = await fetch(url, { headers: { 'x-apisports-key': APISPORTS_KEY }, signal: _ctrl.signal });
  } catch (netErr) {   // 네트워크 자체 실패(연결 끊김) 또는 타임아웃(abort)
    _asFailStreak++; METRICS.supplier.asFail++;
    if (_asFailStreak >= 5) opAlert('apisports-down', `API-Sports 연속 실패 ${_asFailStreak}회(연결 불가/지연): ${String((netErr && netErr.message) || netErr).slice(0, 80)}`, 600000);
    if (hit) { hit.t = now; return hit.v; }
    throw netErr;
  } finally { clearTimeout(_timer); }
  try {   // 응답 헤더에서 하루 한도/남은 횟수 캡처
    const lim = r.headers.get('x-ratelimit-requests-limit'), rem = r.headers.get('x-ratelimit-requests-remaining');
    if (lim != null || rem != null) {
      _asUsage = { limit: lim != null ? Number(lim) : null, remaining: rem != null ? Number(rem) : null, used: (lim != null && rem != null) ? (Number(lim) - Number(rem)) : null, at: new Date().toISOString() };
      // 🔴 하루 한도의 5% 이하만 남으면 경보 (곧 데이터 멈춤 위험) — 30분 쿨다운
      if (_asUsage.limit && _asUsage.remaining != null && _asUsage.remaining <= Math.max(1, _asUsage.limit * 0.05)) {
        opAlert('apisports-quota', `API-Sports 하루 한도 임박 — ${_asUsage.remaining}/${_asUsage.limit}건만 남음(5% 이하). 곧 스코어 갱신이 멈출 수 있습니다.`, 1800000);
      }
    }
  } catch {}
  if (!r.ok) {
    _asFailStreak++; METRICS.supplier.asFail++; if (r.status === 429) METRICS.supplier.as429++;
    if (_asFailStreak >= 5) opAlert('apisports-fail', `API-Sports 오류 연속 ${_asFailStreak}회 (HTTP ${r.status}). 쿼터 소진 또는 서버 장애 가능성.`, 600000);
    if (hit) { hit.t = now; return hit.v; }   // ⚡ 429/5xx: 이전 정상 데이터 유지 + 백오프(빈 화면·예상라인업 방지)
    throw new Error('upstream ' + r.status);
  }
  const v = await r.json();
  // ⚠️ 에러/한도초과 응답(errors 존재 + 결과 0)은 캐시하지 않음 → 한도 회복/복구 즉시 반영
  const errObj = v && v.errors;
  const hasErr = errObj && (Array.isArray(errObj) ? errObj.length > 0 : Object.keys(errObj).length > 0);
  if (hasErr && (v.results === 0 || v.results == null)) {
    _asFailStreak++;
    const emsg = Array.isArray(errObj) ? errObj.join('; ') : Object.values(errObj).join('; ');
    if (/limit|quota|subscription|plan|exceed/i.test(emsg)) opAlert('apisports-quota', `API-Sports 한도 초과 응답: ${String(emsg).slice(0, 110)}`, 1800000);   // 한도 메시지면 즉시 경보
    else if (_asFailStreak >= 5) opAlert('apisports-fail', `API-Sports 오류 연속 ${_asFailStreak}회: ${String(emsg).slice(0, 90)}`, 600000);
    if (hit) return hit.v;   // 이전 정상 캐시가 있으면 그걸 유지(빈 화면 방지)
    return v;                 // 없으면 그대로 반환(캐시는 안 함)
  }
  _asFailStreak = 0;   // ✅ 정상 응답 → 연속 실패 리셋
  cache.set(url, { t: now, v });
  return v;
}
function asState(short, score) {
  const s = String(short || '').toUpperCase();
  if (['NS', 'TBD', 'PST', 'CANC', 'ABD', 'SUSP', 'AWD', 'WO'].includes(s)) return 'scheduled';
  if (['FT', 'AET', 'PEN', 'AOT', 'AH', 'END', 'FINISHED', 'AP', 'POST'].includes(s)) return 'finished';
  if (s === '' ) return score == null ? 'scheduled' : 'live';
  return 'live';
}
function normAS(sport, g) {
  try {
    if (sport === 'football') {
      const f = g.fixture, l = g.league, t = g.teams, go = g.goals;
      return {
        id: f.id, league: l.name, leagueId: l.id, leagueLogo: l.logo, country: l.country, round: l.round,
        home: t.home.name, homeLogo: t.home.logo, away: t.away.name, awayLogo: t.away.logo,
        homeId: t.home.id, awayId: t.away.id,
        hs: go.home, as: go.away, status: f.status.short, statusLong: f.status.long, elapsed: f.status.elapsed,
        date: (f.timestamp ? new Date(f.timestamp * 1000).toISOString() : f.date), state: asState(f.status.short, go.home)
      };
    }
    const l = g.league, t = g.teams, s = g.scores || {};
    const hs = s.home && typeof s.home === 'object' ? (s.home.total ?? s.home.points ?? null) : (s.home ?? null);
    const as = s.away && typeof s.away === 'object' ? (s.away.total ?? s.away.points ?? null) : (s.away ?? null);
    const short = (g.status && g.status.short) || '';
    const long = (g.status && g.status.long) || '';
    // 현재 세트/피리어드 실시간 점수 (배구 등): periods에서 마지막 진행 세트 추출
    let livePts = null, setScores = null;
    const pr = g.periods;
    if (pr && typeof pr === 'object') {
      const order = ['fifth', 'fourth', 'third', 'second', 'first'];
      for (const k of order) {
        const p = pr[k];
        if (p && typeof p === 'object' && (p.home != null || p.away != null)) { livePts = { home: p.home, away: p.away }; break; }
      }
      // 세트/쿼터별 점수 전체 (배구=세트, 농구=쿼터)
      const seq = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'overtime', 'extratime'];
      const arr = [];
      seq.forEach(k => { const p = pr[k]; if (p && typeof p === 'object' && (p.home != null || p.away != null)) arr.push({ home: p.home, away: p.away }); });
      if (arr.length) setScores = arr;
    }
    // 야구: 라인스코어(이닝별 득점)·안타(H)·실책(E) + 초/말 추론
    let box = null, curInning = null, inningHalf = null;
    if (sport === 'baseball') {
      const hi = (s.home && s.home.innings) || {}, ai = (s.away && s.away.innings) || {};
      const filled = (o, n) => o[n] != null && o[n] !== '';
      // ✅ 현재 이닝은 status에서 (예: "IN4" / "Inning 4"). innings 칸은 1~9가 미리 null로 차 있어 최댓값으로 계산하면 항상 9가 됨.
      const statusNum = parseInt(String(short).replace(/\D/g, ''), 10) || parseInt(String(long).replace(/\D/g, ''), 10) || 0;
      // 백업: 실제 득점이 기록된 마지막 이닝
      let lastPlayed = 0;
      for (let n = 1; n <= 15; n++) { if (filled(hi, n) || filled(ai, n)) lastPlayed = n; }
      curInning = statusNum || lastPlayed || null;
      // ⚠️ API-Sports 야구는 status에 초/말 정보가 없음("Inning 4"만). 점수 칸으로 추측하면 자주 틀림(4회말을 4회초로).
      //    → 초/말은 표시하지 않고 회차만 표시(틀린 정보 방지). MLB(StatsAPI)·KBO/NPB/CPBL(TheSports)은 실제 초/말로 나중에 덮어씀.
      inningHalf = null;
      box = {
        home: { r: (s.home && s.home.total != null ? s.home.total : hs), h: (s.home && s.home.hits != null ? s.home.hits : null), e: (s.home && s.home.errors != null ? s.home.errors : null), innings: hi },
        away: { r: (s.away && s.away.total != null ? s.away.total : as), h: (s.away && s.away.hits != null ? s.away.hits : null), e: (s.away && s.away.errors != null ? s.away.errors : null), innings: ai }
      };
    }
    return {
      id: g.id, league: l ? l.name : '', leagueId: l ? l.id : null, leagueLogo: l ? l.logo : '', country: l ? (l.country ? (l.country.name || l.country) : '') : '',
      home: t.home.name, homeLogo: t.home.logo, away: t.away.name, awayLogo: t.away.logo,
      hs, as, status: short || long, statusLong: long,
      period: g.period || g.inning || curInning || null, timer: g.timer || (g.status && g.status.timer) || null,
      livePts, setScores, box, curInning, inningHalf,
      // ⏱️ 절대시각(UTC)로 저장 — 유닉스 timestamp 우선(타임존 문자열은 애매해서 최후순위). 표시/그룹은 기기 타임존으로 변환
      date: (g.timestamp ? new Date(g.timestamp * 1000).toISOString() : (g.date || g.time || null)),
      state: asState(short || long, hs)
    };
  } catch { return null; }
}

// 진단: 팀명으로 특정 경기의 원시 API 응답(teams/scores) 확인 — 점수 뒤집힘이 API 데이터인지 우리 매핑인지 판별용
app.get('/api/asports/rawfind', async (req, res) => {
  if (!APISPORTS_KEY) return res.json({ needKey: true });
  const sport = req.query.sport || 'baseball';
  const date = req.query.date || new Date().toISOString().slice(0, 10);
  const q = String(req.query.q || '').toLowerCase();
  const cfg = AS[sport]; if (!cfg) return res.status(400).json({ error: 'bad sport' });
  try {
    const j = await asRaw(sport, `${cfg.path}?date=${date}&timezone=Asia/Seoul`, 10000);
    const arr = j.response || [];
    const hits = arr.filter(g => { const h = ((g.teams && g.teams.home && g.teams.home.name) || '').toLowerCase(); const a = ((g.teams && g.teams.away && g.teams.away.name) || '').toLowerCase(); return q && (h.includes(q) || a.includes(q)); });
    res.json({ total: arr.length, matched: hits.length, games: hits.slice(0, 4).map(g => ({ home: g.teams.home.name, away: g.teams.away.name, status: g.status, scores: g.scores })) });
  } catch (e) { res.status(502).json({ error: String(e.message || e) }); }
});
// 진단: 라이브 경기의 원시 응답 구조 확인 (초/말·히트·실책·타석 데이터 유무 파악)
app.get('/api/asports/raw', async (req, res) => {
  if (!APISPORTS_KEY) return res.json({ needKey: true });
  const sport = req.query.sport || 'baseball';
  const date = req.query.date || new Date().toISOString().slice(0, 10);
  const cfg = AS[sport]; if (!cfg) return res.status(400).json({ error: 'bad sport' });
  try {
    const j = await asRaw(sport, `${cfg.path}?date=${date}&timezone=Asia/Seoul`, 20000);
    // 진행 중(라이브) 경기 우선 1개만 원시 그대로
    const arr = j.response || [];
    const live = arr.find(g => { const s = ((g.status && (g.status.short || g.status.long)) || '').toUpperCase(); return !/(NS|FT|POST|CANC|TBD)/.test(s); }) || arr[0];
    res.json({ sample: live || null });
  } catch (e) { res.status(502).json({ error: String(e.message || e) }); }
});
// 진단: 서버가 받은 환경변수 "이름"만 표시 (값은 노출 안 함)
app.get('/api/asports/debug', (req, res) => {
  const names = Object.keys(process.env).filter(k => /(API|SPORT|KEY|FOOTBALL)/i.test(k));
  res.json({
    matchingEnvNames: names,
    apisportsKeyDetected: !!APISPORTS_KEY,
    apisportsKeyLen: APISPORTS_KEY.length
  });
});
// 키/쿼터 상태 확인 (배포 후 검증용)
// 📊 호출량 조회 — API-Sports 하루 한도/남은횟수(헤더 기준) + 서버 기동 후 우리가 보낸 호출 수
app.get('/api/asports/usage', (req, res) => {
  const upMs = Date.now() - _bootAt, upMin = Math.round(upMs / 60000);
  res.json({
    apiSports하루한도: _asUsage ? _asUsage.limit : null,
    오늘사용: _asUsage ? _asUsage.used : null,
    오늘남음: _asUsage ? _asUsage.remaining : null,
    헤더확인시각: _asUsage ? _asUsage.at : null,
    서버기동후우리호출수: _asCalls,
    서버가동시간분: upMin,
    분당평균호출: upMin > 0 ? (_asCalls / upMin).toFixed(1) : _asCalls,
    note: 'apiSports하루한도/사용/남음 = API-Sports 응답헤더 기준(축구·야구). 농구는 Goalserve(별도). 전체 공식 집계는 dashboard.api-football.com 참고.'
  });
});
app.get('/api/asports/status', async (req, res) => {
  if (!APISPORTS_KEY) return res.json({ key: false, msg: 'APISPORTS_KEY 미설정' });
  try {
    const j = await asRaw('football', '/status', 10000);
    const cov = {};
    for (const [nm, id] of [['K League 1', 292], ['K League 2', 293], ['J1 League', 98]]) {
      try {
        const lj = await asRaw('football', `/leagues?id=${id}`, 60000);
        const r = (lj.response || [])[0], s = r && (r.seasons || []).slice(-1)[0], c = s && s.coverage && s.coverage.fixtures;
        cov[nm] = s ? { season: s.year, lineups: !!(c && c.lineups), stats_fixtures: !!(c && c.statistics_fixtures), events: !!(c && c.events) } : { note: 'no season' };
      } catch (e) { cov[nm] = { error: String(e.message || e) }; }
    }
    res.json({ key: true, status: j.response || j, coverage: cov });
  }
  catch (e) { res.status(502).json({ key: true, error: String(e.message || e) }); }
});
// 종목 목록
app.get('/api/asports/sports', (req, res) => {
  res.json({ hasKey: !!APISPORTS_KEY, sports: Object.entries(AS).map(([k, v]) => ({ key: k, ko: v.ko, em: v.em })) });
});
// 진단: 특정 종목/날짜의 리그명 목록 + 배당 매핑 여부 (축구 매핑 보완용)
app.get('/api/asports/leagues', async (req, res) => {
  if (!APISPORTS_KEY) return res.json({ needKey: true });
  const sport = req.query.sport || 'football';
  const date = req.query.date || new Date().toISOString().slice(0, 10);
  const cfg = AS[sport]; if (!cfg) return res.status(400).json({ error: 'bad sport' });
  try {
    const j = await asRaw(sport, `${cfg.path}?date=${date}&timezone=Asia/Seoul`, 60000);
    const counts = {};
    (j.response || []).map(g => normAS(sport, g)).filter(Boolean).forEach(g => { counts[g.league] = (counts[g.league] || 0) + 1; });
    const leagues = Object.entries(counts).map(([name, n]) => ({ name, games: n, mapped: false })).sort((a, b) => b.games - a.games);
    res.json({ sport, date, leagues });
  } catch (e) { res.status(502).json({ error: String(e.message || e) }); }
});

// ============================================================
//  🏀 Goalserve 농구 라이브 시계 테스트 엔드포인트
//  배포 후 브라우저로 /api/gs/bsktest 열면 쿼터/시계 수신 여부 확인
//  키는 환경변수 GOALSERVE_KEY 우선, 없으면 테스트키 폴백
// ============================================================
app.get('/api/gs/bsktest', async (req, res) => {
  const KEY = (process.env.GOALSERVE_KEY || '063b89c0de9d4078431908df2595d029').trim();
  const base = `https://www.goalserve.com/getfeed/${KEY}/bsktbl`;
  const A = (o, k) => { if (!o) return undefined; if (o['@' + k] !== undefined) return o['@' + k]; if (o[k] !== undefined && typeof o[k] !== 'object') return o[k]; return undefined; };
  const arr = x => Array.isArray(x) ? x : (x ? [x] : []);
  try {
    // 1) 연결 체크 — leagues 피드(항상 데이터 있음)
    let lgCount = 0, lgErr = null;
    try { const lj = await cachedJSON(`${base}/leagues?json=1`, 60000); lgCount = arr(lj?.scores?.category || lj?.leagues?.league || lj?.scores?.league).length; } catch (e) { lgErr = String(e.message || e); }
    // 2) 라이브 스코어 피드
    const j = await cachedJSON(`${base}/home?json=1`, 8000);
    const cats = arr(j?.scores?.category);
    let total = 0; const statusCounts = {}; const live = []; const timerSamples = new Set();
    for (const c of cats) {
      const league = A(c, 'name');
      for (const m of arr(c.match)) {
        total++;
        const st = A(m, 'status') || '';
        statusCounts[st] = (statusCounts[st] || 0) + 1;
        const tm = A(m, 'timer'); if (tm) timerSamples.add(tm);
        const lt = m.localteam, at = m.visitorteam || m.awayteam;
        if (/quarter|overtime|half ?time|break/i.test(st)) {
          live.push({
            league, home: A(lt, 'name'), away: A(at, 'name'),
            score: `${A(lt, 'totalscore') || 0}:${A(at, 'totalscore') || 0}`,
            status: st, timer: tm || '(없음)',
            quarters: `${A(lt, 'q1') || '-'}/${A(lt, 'q2') || '-'}/${A(lt, 'q3') || '-'}/${A(lt, 'q4') || '-'}  vs  ${A(at, 'q1') || '-'}/${A(at, 'q2') || '-'}/${A(at, 'q3') || '-'}/${A(at, 'q4') || '-'}`
          });
        }
      }
    }
    res.json({
      ok: true,
      keyUsed: KEY.slice(0, 6) + '…',
      연결상태: (lgCount > 0 || total > 0) ? '✅ 피드 정상 (IP 통과됨)' : '❌ 빈 응답 → IP 잠금 가능성, Goalserve에 142.93.195.157 화이트리스트 요청',
      리그수: lgCount, 리그에러: lgErr,
      오늘경기수: total,
      현재라이브: live.length,
      상태별카운트: statusCounts,
      시계값샘플: [...timerSamples].slice(0, 20),
      라이브경기: live.slice(0, 30),
      설명: 'status=쿼터(1st/2nd/3rd/4th Quarter 등), timer=라이브 시계(분). 라이브 경기가 있을 때만 값이 참. 한국 오전엔 경기 적음(유럽/미국 저녁~새벽 권장).'
    });
  } catch (e) {
    res.status(502).json({ ok: false, error: String(e.message || e), hint: '빈 응답/에러면 IP 잠금 가능성 → Goalserve에 142.93.195.157(또는 Render 아웃바운드 IP) 화이트리스트 요청' });
  }
});

// 🏀 팀 로고 응답 형태 확인용 진단 (ids 미지정 시 오늘 라이브 경기 팀 ID 자동 사용)
app.get('/api/gs/logotest', async (req, res) => {
  try {
    let ids = String(req.query.ids || '').split(',').map(s => s.trim()).filter(Boolean);
    if (!ids.length) {
      const date = ymdInTz(new Date(), 'Asia/Seoul');
      const games = await gsBasketballGames(date, 'Asia/Seoul').catch(() => []);
      ids = [...new Set(games.flatMap(g => [g.homeTid, g.awayTid]).filter(Boolean).map(String))].slice(0, 6);
    }
    const url = `http://data2.goalserve.com:8084/api/v1/logotips/basketball/teams?k=${GOALSERVE_KEY}&ids=${ids.join(',')}`;
    let parsed = null, err = null, shape = null;
    try { const raw = await cachedJSON(url, 30000); parsed = gsParseLogos(raw); shape = Array.isArray(raw) ? ('array[' + raw.length + '] keys=' + Object.keys(raw[0] || {}).join(',')) : typeof raw; } catch (e) { err = String(e.message || e); }
    const summary = {}; if (parsed) for (const [id, v] of Object.entries(parsed)) summary[id] = v.b64 ? ('base64(' + v.b64.length + ')') : (v.url || '?');
    res.json({ idsTested: ids, resolved: parsed ? Object.keys(parsed).length : 0, logos: summary, imageUrls: ids.map(id => '/api/gs/logo/' + id), responseShape: shape, error: err });
  } catch (e) { res.status(502).json({ error: String(e.message || e) }); }
});

// 🏀 초 단위 시계 탐색 진단 — 여러 농구 피드에서 분:초/clock 필드가 오는 엔드포인트 찾기
app.get('/api/gs/secprobe', async (req, res) => {
  const K = GOALSERVE_KEY, B = `https://www.goalserve.com/getfeed/${K}/bsktbl`;
  const cands = [
    { name: 'inplay', url: `${B}/inplay?json=1` },
    { name: 'home_stats', url: `${B}/home_stats?json=1` },
    { name: 'nba-playbyplay', url: `${B}/nba-playbyplay?json=1` },
    { name: 'home_p2p', url: `${B}/home_p2p?json=1` }
  ];
  const out = [];
  for (const c of cands) {
    try {
      const txt = JSON.stringify(await cachedJSON(c.url, 8000));
      const hasSeconds = /"seconds?"\s*:/i.test(txt) || /"clock"\s*:/i.test(txt) || /"time_?remaining"\s*:/i.test(txt);
      const mmss = (txt.match(/"\d{1,2}:\d{2}"/g) || []).slice(0, 5);   // "7:32" 형태 샘플
      const keys = [...new Set((txt.match(/"[a-z_]+"\s*:/gi) || []).map(s => s.replace(/["\s:]/g, '')))].filter(k => /sec|clock|time|minute|period|quarter|status|timer/i.test(k)).slice(0, 25);
      out.push({ feed: c.name, bytes: txt.length, hasSecondsField: hasSeconds, mmssSamples: mmss, timeKeys: keys });
    } catch (e) { out.push({ feed: c.name, error: String(e.message || e) }); }
  }
  res.json({ note: 'hasSecondsField=true 이거나 mmssSamples에 "7:32" 같은 값이 보이는 피드가 초 단위 제공', results: out });
});

// 🏀 농구 선발/출전 라인업 — Goalserve home_stats(라이브 선수 스탯) 기반. 출전시간 상위 5명을 선발로 추정.
const _bskLineupCache = new Map();
app.get('/api/gs/bsklineup', async (req, res) => {
  const ev = String(req.query.ev || '').replace(/^gs/i, '').replace(/[^0-9]/g, '');
  if (!ev) return res.status(400).json({ error: 'need ev' });
  const toSec = m => { const t = String(m || '').split(':'); if (t.length >= 2) return (+t[0] || 0) * 60 + (+t[1] || 0); return (+t[0] || 0) * 60; };
  const parseTeam = node => {
    const players = GSARR(node && node.player).map(p => ({
      name: GSA(p, 'name'), min: GSA(p, 'minutes') || '',
      pts: numOrNull(GSA(p, 'points')), reb: numOrNull(GSA(p, 'total_rebounds')),
      ast: numOrNull(GSA(p, 'assists')), fg: GSA(p, 'field_goals_made'), fga: GSA(p, 'field_goals_attempts'),
      tp: GSA(p, 'threepoint_goals_made')
    })).filter(p => p.name);
    players.sort((a, b) => toSec(b.min) - toSec(a.min));
    players.forEach((p, i) => p.starter = i < 5);
    return players;
  };
  try {
    const data = await cachedJSON(`https://www.goalserve.com/getfeed/${GOALSERVE_KEY}/bsktbl/home_stats?json=1`, 30000);
    const cats = GSARR(data && data.scores && data.scores.category);
    let match = null;
    for (const c of cats) { for (const m of GSARR(c.match)) { if (String(GSA(m, 'id')) === ev) { match = m; break; } } if (match) break; }
    if (!match) return res.json({ ev, found: false, note: '라이브 스탯 피드에 없음(라이브 아님/미지원 리그)' });
    const lt = match.localteam, at = match.visitorteam || match.awayteam;
    const samplePlayer = GSARR(lt && lt.player)[0] || GSARR(at && at.player)[0] || null;
    res.json({
      ev, found: true, status: GSA(match, 'status'),
      home: { name: GSA(lt, 'name'), players: parseTeam(lt) },
      away: { name: GSA(at, 'name'), players: parseTeam(at) },
      _debug: { localteamKeys: lt ? Object.keys(lt) : null, samplePlayerKeys: samplePlayer ? Object.keys(samplePlayer) : null }
    });
  } catch (e) { res.status(502).json({ error: String(e.message || e) }); }
});

// 🏀 팀 로고 이미지 서빙 (base64 → PNG, 브라우저/CDN 캐시). 카드엔 이 URL만 들어가 폴링이 가벼움.
app.get('/api/gs/logo/:id', async (req, res) => {
  const id = String(req.params.id || '').replace(/[^0-9]/g, '');
  if (!id) return res.status(400).end();
  try {
    let h = _gsLogoCache.get(id);
    if (!(h && h.exp > Date.now() && (h.b64 || h.url))) { await gsTeamLogos([id]).catch(() => {}); h = _gsLogoCache.get(id); }
    if (h && h.b64) { res.set('Content-Type', 'image/png'); res.set('Cache-Control', 'public, max-age=86400'); return res.end(Buffer.from(h.b64, 'base64')); }
    if (h && h.url) { res.set('Cache-Control', 'public, max-age=86400'); return res.redirect(h.url); }
    return res.status(404).end();
  } catch { return res.status(502).end(); }
});

const _nrm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');


// ============================================================
//  ⚡ TheSports API (유료) — 축구 실시간·라인업 (테스트 단계)
//  · 인증: user + secret (쿼리) + 화이트리스트 IP (Render 아웃바운드 IP 등록 필수)
//  · 키는 환경변수 우선(THESPORTS_USER/SECRET), 없으면 테스트 키 폴백
// ============================================================
const TS_BASE = 'https://api.thesports.com/v1';
// 🔐 TheSports 공급사 인증정보는 '환경변수 전용' — 소스·ZIP에 비밀값 하드코딩 금지.
//    ⚠️ 배포 전 운영 환경변수에 THESPORTS_USER·THESPORTS_SECRET를 반드시 설정할 것. 미설정 시 전 종목 데이터 수신 불가.
//    (기존 노출된 시크릿은 공급사 측에서 로테이션 권장)
const TS_USER = (process.env.THESPORTS_USER || '').trim();
const TS_SECRET = (process.env.THESPORTS_SECRET || '').trim();
if (!TS_USER || !TS_SECRET) console.log('[thesports] THESPORTS_USER/SECRET env 미설정 → TheSports 데이터 수신 불가(환경변수 설정 필요)');
// 고정 IP VPS 프록시(중계기) 경유용 — 설정 시 모든 TheSports 호출이 VPS를 거쳐 나감(화이트리스트된 고정 IP)
const TS_PROXY = (process.env.THESPORTS_PROXY || '').trim().replace(/\/$/, '');   // 예: http://1.2.3.4:8080
const TS_RELAY_TOKEN = (process.env.THESPORTS_RELAY_TOKEN || '').trim();
// TheSports 가용성 = 직접 인증(user+secret) 또는 릴레이 프록시(프록시가 인증 주입). 프록시만 있을 때 TS_ON이 false가 되어
//   라인업·KBO/NPB 병합 등이 통째로 빈 응답을 내던 회귀(F4/B4 근본원인)를 바로잡는다. tsFetch는 이미 프록시로 동작함.
const TS_ON = !!((TS_USER && TS_SECRET) || TS_PROXY);
// 🏷️ 공급사 리그 원본명 → 사용자 표시명(원본은 leagueOrig로 보존). 명령서 #4-2·#6.
function tsLeagueDisplay(sport, name, country) {
  const n = String(name || '');
  const cc = String(country || '').toLowerCase();
  const isKorea = /korea|대한민국|한국|south\s*korea/.test(cc);
  if (sport === 'basketball') {
    if (/^National Basketball Association G League$/i.test(n)) return 'NBA G리그';
    if (/^National Basketball Association$/i.test(n)) return 'NBA';
  }
  if (sport === 'volleyball') {
    // TheSports는 한국 V리그를 'Volleyball League'(남)/'Volleyball League Women'(여)로, country는 '빈 값'으로 보냄.
    //  → 국가가 한국이거나 '비어있으면' 한국 V리그로 표기(TheSports에서 이 정확 명칭은 사실상 한국 전용). 명시적 타국이면 원명 유지.
    const notKorea = !!cc && !isKorea;
    if (/^Volleyball League Women$/i.test(n)) return notKorea ? n : 'V리그 여자부';   // 한국 KOVO 여자부
    if (/^Volleyball League$/i.test(n)) return notKorea ? n : 'V리그 남자부';          // 한국 KOVO 남자부
  }
  return n;
}
async function tsFetch(path, params, ttl = 6000, reqTimeout) {
  if (TS_PROXY) {
    // 릴레이가 user/secret 를 붙여 TheSports로 전달 → 요청 IP = VPS 고정 IP
    // 릴레이 base는 api.thesports.com(버전 없음)이므로 /v1 을 여기서 붙임
    const qs = new URLSearchParams(Object.assign({ token: TS_RELAY_TOKEN }, params || {})).toString();
    return cachedJSON(`${TS_PROXY}/ts/v1${path}?${qs}`, ttl, reqTimeout);
  }
  const qs = new URLSearchParams(Object.assign({ user: TS_USER, secret: TS_SECRET }, params || {})).toString();
  return cachedJSON(`${TS_BASE}${path}?${qs}`, ttl, reqTimeout);
}

// ====== 🎥 TheSports Live Match Tracker 위젯 ======
// 대시보드에서 생성한 Online URL(profile 포함)을 종목별로 보관. 비어있으면 '설정 전'으로 정직 처리.
// 환경변수 TRACKER_FOOTBALL/BASKETBALL/VOLLEYBALL/BASEBALL 로도 주입 가능.
// 대시보드 생성 Online URL(종목별 profile). {language}·{버전/version}·{match_uuid} 치환. 야구는 버전 세그먼트 없음.
// v695: 대시보드에서 교체되어 더 이상 쓰지 않는 profile(이 값이 남아 있으면 위젯이 '평가판 종료' 표시)
const TRACKER_RETIRED_PROFILES = ['3nhwvkzvj0adhkkoly8x', 'jztx9nz9w6tphkkldw3d', 'kdhek83k67a6hnn0jej8', 'odbv1y21d7uwh77wx327'];   // 축구·농구·배구·하키 이전 profile
let TRACKER_URLS = {
  // v695: 대시보드 현재 축구 profile(운영자 화면 2026-12-01). 종전 3nhwvkzvj0adhkkoly8x(이전 profile)가 '평가판 종료' 화면을 띄우던 원인
  football: process.env.TRACKER_FOOTBALL || 'https://widgets.thesports01.com/{language}/{version}/football?profile=rn4h46yd6k8a9u0&uuid={match_uuid}',
  basketball: process.env.TRACKER_BASKETBALL || 'https://widgets.thesports01.com/{language}/{version}/basketball?profile=rgyte4kv49oalux&uuid={match_uuid}',   // v695: 대시보드 현재 profile
  volleyball: process.env.TRACKER_VOLLEYBALL || 'https://widgets.thesports01.com/{language}/{version}/volleyball?profile=rwjhyn4jnvwcxu7&uuid={match_uuid}',   // v695: 대시보드 현재 profile
  baseball: process.env.TRACKER_BASEBALL || 'https://widgets.thesports01.com/{language}/baseball?profile=j7sx9nz9w6tphkkldg24&uuid={match_uuid}',
  // 🆕 체험 활성화 종목 — 대시보드 발급 Online URL(profile 포함). env 로 재정의 가능.
  hockey: process.env.TRACKER_HOCKEY || 'https://widgets.thesports01.com/{language}/{version}/ice-hockey?profile=q3vbwvkzvj0a1u8&uuid={match_uuid}',   // v695: 대시보드 현재 profile
  lol: process.env.TRACKER_LOL || 'https://widgets.thesports01.com/{language}/lol?profile=g5efe4kv49oa4hx&uuid={match_uuid}',
  dota2: process.env.TRACKER_DOTA2 || 'https://widgets.thesports01.com/{language}/dota2?profile=d9xh0gj4g5ncjh5&uuid={match_uuid}',
  csgo: process.env.TRACKER_CSGO || 'https://widgets.thesports01.com/{language}/csgo?profile=086hjk5xkolb6he&uuid={match_uuid}'
};
/* v690 H03: 공급사 위젯 상품이 종료된 종목은 경기장 그래픽 iframe 을 넣지 않고 짧은 안내만(점수·이벤트·팀 정보는 그대로).
   운영 실측 12/1 07:39Z: liveup.fans 안 iframe 에서 하키 위젯 '평가판이 종료되었습니다!', 같은 시각 축구 위젯은 정상 재생.
   교차 출처 iframe 내용은 앱이 읽을 수 없으므로 자동 판정하지 않고 운영자 설정(TRACKER_OFF 환경변수 또는 관리자 저장)으로만 끔/켬. 기본값: hockey. */
let TRACKER_OFF = new Set(String(process.env.TRACKER_OFF != null ? process.env.TRACKER_OFF : '')   /* v695: 하키 '평가판 종료'는 상품 종료가 아니라 이전 profile 사용이 원인 → 기본 끔 해제 */.split(',').map(x => x.trim().toLowerCase()).filter(Boolean));
// v693 (5차): 공급사 위젯 안 배당 슬라이드 노출 방지. 운영 관찰(2026-12-01): 농구 위젯(UBA·NBA) 2번째 슬라이드에 머니라인·오버언더·스프레드 표시.
//   위젯 URL 옵션으로 배당을 끄는 공식 방법은 확인되지 않음 → 기본 정책: 배당이 관찰된 종목은 위젯을 표시하지 않음(점수·사건·통계는 자체 화면으로 계속 제공).
//   대시보드 profile 에서 배당 모듈을 끈 뒤 운영자가 '배당 없음 확인' 처리한 종목만 다시 표시(관리자 POST /api/admin/tracker {oddsOk:[...]}).
/* v697: 운영자(CEO) 직접 지시 — 농구 위젯도 종료 경기 포함 항상 표시. 기본 차단 종목 없음(필요 시 env TRACKER_OFF/관리자 설정으로만 끔) */
let TRACKER_ODDS_BLOCK = new Set(String(process.env.TRACKER_ODDS_BLOCK == null ? '' : process.env.TRACKER_ODDS_BLOCK).split(',').map(x => x.trim().toLowerCase()).filter(Boolean));
let TRACKER_ODDS_OK = new Set();   // 운영자가 대시보드에서 배당 모듈 해제를 확인한 종목
// e스포츠 트래커는 종목(게임)별 템플릿 사용 — req.query.game 으로 선택
function esTrackerKey(game) { return ES_GAMES && ES_GAMES[game] ? game : ''; }
const TRACKER_LANGS = { en: 1, ko: 1, ja: 1, zh: 1, es: 1, ru: 1, de: 1, fr: 1, it: 1, th: 1, vi: 1 };  // 위젯 지원 추정 언어(미지원은 en)
function trackerTemplate(sport) {
  if (TRACKER_URLS[sport]) return TRACKER_URLS[sport];
  // 한 종목만 입력된 경우 경로의 /view/{sport} 만 바꿔 파생(프로필 공유 가정)
  const base = TRACKER_URLS.football || TRACKER_URLS.basketball || TRACKER_URLS.volleyball || TRACKER_URLS.baseball;
  if (base && /\/view\/[a-z]+/i.test(base)) return base.replace(/(\/view\/)[a-z]+/i, '$1' + sport);
  return '';
}
function buildTrackerUrl(tmpl, uuid, lang, version) {
  if (!tmpl || !uuid) return '';
  let url = tmpl;
  if (/^\/\//.test(url)) url = 'https:' + url;                 // 프로토콜 상대 → https
  url = url.replace(/\{\s*language\s*\}/ig, TRACKER_LANGS[lang] ? lang : 'en');
  url = url.replace(/\{\s*(버전|버젼|version|ver)\s*\}/ig, version || '3d');
  if (/\{\s*(match_uuid|match_id|uuid)\s*\}/i.test(url)) url = url.replace(/\{\s*(match_uuid|match_id|uuid)\s*\}/ig, encodeURIComponent(uuid));
  else if (/([?&]uuid=)[^&]*/i.test(url)) url = url.replace(/([?&]uuid=)[^&]*/i, '$1' + encodeURIComponent(uuid));
  else url += (url.indexOf('?') >= 0 ? '&' : '?') + 'uuid=' + encodeURIComponent(uuid);
  return url;
}
// 야구(API-Sports 숫자 id)는 TheSports match_id가 없으므로 diary에서 팀명·날짜로 best-effort 해석
function _nrmTeam(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9가-힣]/g, ''); }
async function resolveBaseballTsid(home, away, date) {
  if (!TS_ON) return '';
  const ymd = String(date || new Date().toISOString().slice(0, 10)).replace(/-/g, '');
  try {
    const d = await tsFetch('/baseball/match/diary', { date: ymd }, 300000).catch(() => null);
    const ex = (d && d.results_extra) || {};
    const teams = (ex.team) || {};
    const idByName = {};
    Object.keys(teams).forEach(tid => { const nm = _nrmTeam(teams[tid] && (teams[tid].name || teams[tid])); if (nm) idByName[nm] = tid; });
    const h = _nrmTeam(home), a = _nrmTeam(away);
    const findId = n => { if (idByName[n]) return idByName[n]; const k = Object.keys(idByName).find(x => x.indexOf(n) >= 0 || n.indexOf(x) >= 0); return k ? idByName[k] : null; };
    const hid = findId(h), aid = findId(a);
    const arr = (d && d.results) || [];
    const m = arr.find(x => (x.home_team_id === hid && x.away_team_id === aid) || (x.home_team_id === aid && x.away_team_id === hid));
    return m ? String(m.id) : '';
  } catch (e) { return ''; }
}
// 🏀 농구(API-Sports 숫자 id로 연 경기)는 TheSports 경기·팀 uuid가 없어 H2H/박스가 안 열림 →
//    diary에서 날짜(±1)·팀명으로 best-effort 해석해 {matchId, homeTid, awayTid} 반환(이름만으로 ID 생성 금지: 실제 diary 매칭만).
async function resolveBasketballMatch(home, away, date) {
  if (!TS_ON) return null;
  const base = String(date || new Date().toISOString().slice(0, 10)).slice(0, 10);
  const h = _nrmTeam(home), a = _nrmTeam(away);
  if (!h || !a) return null;
  // 🎯 명령서: 날짜 ±1일 매칭은 '대회·양팀·홈원정까지 일치하는 유일한 경기'만 연결(모호하면 연결 안 함).
  //    → 창 전체(오늘·전날·다음날)에서 '홈=홈, 원정=원정'으로 정확히 일치하는 경기를 모아 중복 제거 후 1건일 때만 반환.
  const cands = new Map();   // matchId -> {matchId, homeTid, awayTid, leagueId}
  for (const shift of [0, -1, 1]) {
    const ymd = new Date(Date.parse(base + 'T12:00:00Z') + shift * 864e5).toISOString().slice(0, 10).replace(/-/g, '');
    const d = await tsFetch('/basketball/match/diary', { date: ymd }, 300000).catch(() => null);
    if (!d) continue;
    const ex = (d && d.results_extra) || {};
    const teamArr = Array.isArray(ex.team) ? ex.team : Object.values(ex.team || {});
    const idByName = {};
    teamArr.forEach(t => { if (t && t.id) { const nm = _nrmTeam(t.name); if (nm) idByName[nm] = t.id; } });
    const findId = n => { if (idByName[n]) return idByName[n]; const k = Object.keys(idByName).find(x => x.indexOf(n) >= 0 || n.indexOf(x) >= 0); return k ? idByName[k] : null; };
    const hid = findId(h), aid = findId(a);
    if (!hid || !aid) continue;
    const arr = (d && d.results) || [];
    // 홈/원정 방향까지 정확히 일치하는 경기만(스왑 불가). 이름만으로 ID 생성 금지 — 실제 diary 매칭만.
    arr.forEach(x => { if (x.home_team_id === hid && x.away_team_id === aid) cands.set(String(x.id), { matchId: String(x.id), homeTid: x.home_team_id, awayTid: x.away_team_id, leagueId: x.unique_tournament_id || x.tournament_id || '' }); });
  }
  if (cands.size === 1) return [...cands.values()][0];   // 유일 매칭일 때만 연결
  return null;   // 0건 또는 2건 이상(모호) → 연결하지 않음(잘못된 경기 연결 방지)
}
app.get('/api/basketball/fixmap', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const r = await resolveBasketballMatch(req.query.home, req.query.away, req.query.date);
    if (r) res.json({ found: true, matchId: r.matchId, homeTid: r.homeTid, awayTid: r.awayTid, leagueId: r.leagueId });
    else res.json({ found: false });
  } catch (e) { res.json({ found: false, error: String((e && e.message) || e) }); }
});
/* v697: 농구 고급 데이터(TheSports ADVANCED DATA) 권한·응답 확인용(관리자 전용). 공식 문서 경로 그대로 1회씩 조회, 값은 요약만(키·토큰 미포함).
   이미 적용: 팀 부상(team/injury/list)·팀 선수단(team/squad/list)·시즌 선수/팀 통계(season/recent/*, season/*_stats/list).
   미적용 확인 대상: 대진표(bracket/season)·선수 능력치(player/ability/list)·감독 경력(coach/history/list)·이적(player/transfer/list)·FIBA 랭킹(ranking/fiba/men|women). */
app.get('/api/admin/ts-probe/basketball', async (req, res) => {
  if (!adminOK(req)) return res.status(401).json({ ok: false, error: 'unauthorized' });
  res.set('Cache-Control', 'no-store');
  const season = String(req.query.season || '');
  const list = [
    ['bracket', '/basketball/bracket/season', season ? { uuid: season } : null],
    ['playerAbility', '/basketball/player/ability/list', { page: 1 }],
    ['coachHistory', '/basketball/coach/history/list', { page: 1 }],
    ['playerTransfer', '/basketball/player/transfer/list', { page: 1 }],
    ['fibaMen', '/basketball/ranking/fiba/men', {}],
    ['fibaWomen', '/basketball/ranking/fiba/women', {}],
    ['teamInjury', '/basketball/team/injury/list', { page: 1 }],
    ['teamSquad', '/basketball/team/squad/list', { page: 1 }]
  ];
  const out = {};
  for (const [k, path, q] of list) {
    if (!q) { out[k] = { skipped: 'need ?season=<시즌ID>' }; continue; }
    try {
      const r = await tsFetch(path, q, 60000, 12000);
      const res0 = r && r.results; const arr = Array.isArray(res0) ? res0 : (res0 && typeof res0 === 'object' ? [res0] : []);
      out[k] = { code: r && r.code, msg: r && r.msg ? String(r.msg).slice(0, 120) : undefined, total: r && r.query ? r.query.total : arr.length, keys: arr[0] && typeof arr[0] === 'object' ? Object.keys(arr[0]).slice(0, 15) : [] };
    } catch (e) { out[k] = { error: String((e && e.message) || e).slice(0, 160) }; }
  }
  res.json({ ok: true, at: new Date().toISOString(), probe: out });
});
app.get('/api/tracker', async (req, res) => {
  const sport = String(req.query.sport || 'football').toLowerCase();
  // 🎮 e스포츠는 종목(게임)별 트래커 템플릿 사용(lol/dota2/csgo)
  const tmplKey = (sport === 'esports') ? esTrackerKey(String(req.query.game || '').toLowerCase()) : sport;
  if (tmplKey && TRACKER_OFF.has(tmplKey)) return res.json({ url: '', note: 'provider-unavailable', sport });
  if (tmplKey && TRACKER_ODDS_BLOCK.has(tmplKey) && !TRACKER_ODDS_OK.has(tmplKey)) return res.json({ url: '', note: 'policy-hidden', reason: 'widget-odds', sport });   // v693: 배당 포함 위젯 비노출
  const tmpl = tmplKey ? trackerTemplate(tmplKey) : '';
  if (!tmpl) return res.json({ url: '', note: 'not-configured' });
  let uuid = String(req.query.uuid || '');
  if (!uuid && sport === 'baseball') uuid = await resolveBaseballTsid(req.query.home, req.query.away, req.query.date);
  if (!uuid) return res.json({ url: '', note: 'no-id' });
  const lang = String(req.query.lang || 'en').toLowerCase();
  const version = String(req.query.version || '3d').toLowerCase();   // 야구 템플릿엔 버전 세그먼트 없음(치환 무시됨)
  res.json({ url: buildTrackerUrl(tmpl, uuid, lang, version), sport, uuid });
});
// 관리자: 트래커 URL 설정(비밀번호). 72시간마다 갱신한 URL을 붙여넣으면 즉시 적용·DB 영속(재배포 불필요).
app.post('/api/admin/tracker', express.json(), async (req, res) => {
  if (!adminOK(req)) return res.status(403).json({ error: 'auth' });
  if (!cfgGuard(res)) return;   // v700: 기존 설정 미로딩 시 저장 금지
  const u = (req.body && req.body.urls) || {};
  const TRK_EDIT = ['football', 'basketball', 'volleyball', 'baseball', 'hockey', 'lol', 'dota2', 'csgo'];
  const _clear = new Set(Array.isArray(req.body && req.body.clear) ? req.body.clear.map(x => String(x).toLowerCase()) : []);
  // v700: 빈 칸은 '변경 없음'(기존 URL 보존). 지우기는 clear:[종목] 으로 명시한 경우에만.
  TRK_EDIT.forEach(s => { if (typeof u[s] === 'string' && u[s].trim()) TRACKER_URLS[s] = u[s].trim(); else if (_clear.has(s)) TRACKER_URLS[s] = ''; });
  if (req.body && Array.isArray(req.body.oddsOk)) TRACKER_ODDS_OK = new Set(req.body.oddsOk.map(x => String(x).trim().toLowerCase()).filter(x => TRK_EDIT.includes(x)));   // v693: 대시보드 배당 해제 확인 종목
  if (req.body && Array.isArray(req.body.off)) TRACKER_OFF = new Set(req.body.off.map(x => String(x).trim().toLowerCase()).filter(x => TRK_EDIT.includes(x)));   // v690: 위젯 상품 종료 종목 끔/켬
  // DB 영속 저장(서버 재시작 후에도 유지). Mongo 없으면 메모리만.
  const trk = {}; TRK_EDIT.forEach(s => trk[s] = TRACKER_URLS[s]); const _sv = await cfgSave({ tracker: trk, trackerOff: [...TRACKER_OFF], trackerOffV695: true, trackerOddsOk: [...TRACKER_ODDS_OK], trackerUpdatedAt: Date.now() });
  res.json({ ok: true, saved: _sv.saved, saveError: _sv.error, mismatch: _sv.mismatch, configured: Object.keys(TRACKER_URLS).filter(k => TRACKER_URLS[k]), off: [...TRACKER_OFF], oddsBlock: [...TRACKER_ODDS_BLOCK], oddsOk: [...TRACKER_ODDS_OK] });
});
app.get('/api/admin/tracker', (req, res) => {
  // 관리자 페이지 프리필용. 현재 저장된 URL 그대로 반환(비밀 아님 — 위젯 iframe src로 공개됨).
  const auth = ADMIN_KEY && String(req.query.key || '') === ADMIN_KEY;
  res.json({ off: [...TRACKER_OFF], oddsBlock: [...TRACKER_ODDS_BLOCK], oddsOk: [...TRACKER_ODDS_OK], configured: Object.keys(TRACKER_URLS).filter(k => TRACKER_URLS[k]), sports: ['football', 'basketball', 'volleyball', 'baseball', 'hockey', 'lol', 'dota2', 'csgo'], urls: auth ? TRACKER_URLS : undefined });
});
// 🏐 진단: TheSports 배구 커버리지 확인 (현재 플랜에 배구 스케줄/라이브가 포함되는지)
app.get('/api/ts/volley', async (req, res) => {
  if (!TS_ON) return res.json({ on: false, msg: 'TheSports 키 미설정' });
  const ymd = String(req.query.date || new Date().toISOString().slice(0, 10)).replace(/-/g, '');
  try {
    const d = await tsFetch('/volleyball/match/diary', { date: ymd }, 5000).catch(e => ({ err: String((e && e.message) || e) }));
    let lv = {};
    try { lv = await tsFetch('/volleyball/match/detail_live', {}, 5000); } catch (e) { lv = { err: String((e && e.message) || e) }; }
    const ex = (d && d.results_extra) || {};
    res.json({
      on: true, date: ymd,
      diaryErr: (d && d.err) || null,
      diaryCount: ((d && d.results) || []).length,
      comps: ((ex.competition) || []).slice(0, 25).map(c => c.name),
      teamsSample: ((ex.team) || []).slice(0, 12).map(t => t.name),
      diarySample: ((d && d.results) || []).slice(0, 3),
      liveErr: (lv && lv.err) || null,
      liveCount: ((lv && lv.results) || []).length,
      liveSample: ((lv && lv.results) || []).slice(0, 3)
    });
  } catch (e) { res.json({ on: true, error: String((e && e.message) || e) }); }
});
// 🏐 진단(D01): 더스포츠 배구 통계·순위·맞대결·일정 후보 엔드포인트 가용성 탐색(구조 확인용)
app.get('/api/ts/vbdiag', async (req, res) => {
  if (!TS_ON) return res.json({ on: false });
  const out = { on: true, ids: {}, probes: {} };
  try {
    const ymd = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const d = await tsFetch('/volleyball/match/diary', { date: ymd }, 6000).catch(() => null);
    const results = (d && d.results) || [];
    // 종료/진행 경기 우선(통계 있을 확률 높음)
    const m = results.find(x => String(x.status_id) === '8' || String(x.status_id) === '4') || results[0] || {};
    const matchId = m.id, teamId = m.home_team_id, awayTid = m.away_team_id, compId = m.unique_tournament_id || m.tournament_id, seasonId = m.season_id;
    out.ids = { matchId, teamId, awayTid, compId, seasonId, status: m.status_id };
    const probe = async (name, path, params) => {
      try { const r = await tsFetch(path, params, 5000); const res0 = r && r.results;
        let sk = null;
        if (Array.isArray(res0)) sk = (res0[0] && typeof res0[0] === 'object') ? Object.keys(res0[0]).slice(0, 18) : (res0.length ? typeof res0[0] : null);
        else if (res0 && typeof res0 === 'object') sk = Object.keys(res0).slice(0, 18);
        else if (r && typeof r === 'object') sk = Object.keys(r).slice(0, 10);
        out.probes[name] = { path, ok: !!(res0 && (Array.isArray(res0) ? res0.length : Object.keys(res0).length)), type: Array.isArray(res0) ? ('array ' + res0.length) : typeof res0, sampleKeys: sk }; }
      catch (e) { out.probes[name] = { path, err: String((e && e.message) || e).slice(0, 70) }; }
    };
    // 현재 경기 통계(detail_live 전체에서 해당 경기 추출: 서브/리시브/에이스/타임아웃 필드 확인)
    try { const lv = await tsFetch('/volleyball/match/detail_live', {}, 6000); const arr = (lv && lv.results) || []; const mine = arr.find(x => String(x && (x.id || (x[0]))) === String(matchId)) || arr[0];
      out.probes['detail_live.self'] = { count: arr.length, keys: mine ? (Array.isArray(mine) ? ('arr' + mine.length) : Object.keys(mine).slice(0, 20)) : null, statsRaw: mine ? JSON.stringify(mine.stats || mine.score || mine).slice(0, 900) : null }; } catch (e) { out.probes['detail_live.self'] = { err: String(e).slice(0, 60) }; }
    // API-Sports 배구 보완 가용성(순위는 이미 /api/rank 사용) — H2H·팀일정 확인
    const asProbe = async (name, path) => { try { const j = await asRaw('volleyball', path, 60000); const r = (j && j.response); out.probes[name] = { path, results: j && j.results, ok: Array.isArray(r) ? r.length : typeof r, sampleKeys: Array.isArray(r) && r[0] ? Object.keys(r[0]).slice(0, 16) : null, errors: j && j.errors }; } catch (e) { out.probes[name] = { path, err: String((e && e.message) || e).slice(0, 70) }; } };
    await asProbe('AS.status', '/status');
    await asProbe('AS.games.today', '/games?date=' + new Date().toISOString().slice(0, 10));
    // h2h/팀일정은 API-Sports 팀ID 필요 → today 게임에서 추출 후 2차 프로브
    try { const g = await asRaw('volleyball', '/games?date=' + new Date().toISOString().slice(0, 10), 60000); const gm = (g && g.response || [])[0]; const th = gm && gm.teams && gm.teams.home && gm.teams.home.id, ta = gm && gm.teams && gm.teams.away && gm.teams.away.id, lg = gm && gm.league && gm.league.id, se = gm && gm.league && gm.league.season;
      out.ids.asSample = { th, ta, lg, se };
      if (th && ta) await asProbe('AS.h2h', '/games?h2h=' + th + '-' + ta);
      if (th && se) await asProbe('AS.team_games', '/games?team=' + th + '&season=' + se);
    } catch (e) { out.probes['AS.derive'] = { err: String(e).slice(0, 60) }; }
    if (seasonId) { await probe('standing.detail', '/volleyball/standing/detail', { uuid: seasonId }); await probe('standing.table', '/volleyball/standing/table', { uuid: seasonId }); await probe('season.team_stats', '/volleyball/season/team_stats/list', { uuid: seasonId }); }
    if (compId) { await probe('season.list', '/volleyball/season/list', { uuid: compId }); await probe('competition.list', '/volleyball/competition/list', { uuid: compId }); }
    if (teamId) { await probe('team.list', '/volleyball/team/list', { uuid: teamId }); await probe('team.additional', '/volleyball/team/additional/list', { uuid: teamId }); await probe('match.recent_byteam', '/volleyball/match/recent/list', { team_id: teamId }); }
    if (matchId) { await probe('head2head', '/volleyball/head2head', { uuid: matchId }); await probe('match.trend', '/volleyball/match/trend/detail', { uuid: matchId }); await probe('match.analysis', '/volleyball/match/analysis', { uuid: matchId }); await probe('match.recent_bymatch', '/volleyball/match/recent/list', { uuid: matchId }); }
  } catch (e) { out.error = String((e && e.message) || e); }
  res.json(out);
});
// ============ 🏐 배구 상세 보완: 팀일정·맞대결(유도)·라이브통계 — API-Sports 보완 + TheSports 라이브 ============
const _vbResolveCache = new Map();
function _nrmVbTeam(s){ return String(s||'').toLowerCase().replace(/\b(women|woman|men|man|ladies|female|male|w|m|vc|bc|volley(ball)?|club)\b/g,'').replace(/[^a-z0-9가-힣]/g,'').trim(); }
function vbNormGame(g){
  const H=(g.teams&&g.teams.home)||{}, A=(g.teams&&g.teams.away)||{};
  const sc=g.scores||{}; const stObj=g.status||{};
  const stShort=String((typeof stObj==='object'?(stObj.short||stObj.long):stObj)||'');
  const fin=/FT|AOT|AW|WO|fin/i.test(stShort)||/finish/i.test(String(stObj&&stObj.long||''));
  const sched=/NS|TBD|POST/i.test(stShort)||/not started|scheduled/i.test(String(stObj&&stObj.long||''));
  return { id:g.id, date:g.date||(g.timestamp?new Date(g.timestamp*1000).toISOString():null), ts:g.timestamp||null,
    league:(g.league&&g.league.name)||'', leagueId:(g.league&&g.league.id)||null, season:(g.league&&g.league.season)||null,
    homeId:H.id, awayId:A.id, home:H.name||'', away:A.name||'', homeLogo:H.logo||'', awayLogo:A.logo||'',
    setsH:(sc.home!=null?sc.home:null), setsA:(sc.away!=null?sc.away:null), periods:g.periods||null,
    status:stShort, finished:fin, scheduled:sched };
}
async function vbTeamGamesRaw(teamId, season){
  const j=await asRaw('volleyball', `/games?team=${encodeURIComponent(teamId)}&season=${encodeURIComponent(season)}`, 300000).catch(()=>null);
  return ((j&&j.response)||[]);
}
// 🏐 한국 V리그 팀 정규화 별칭(제공사 간 명칭 상이: TheSports↔API-Sports). 각 팀 고유키 → 영문 키워드(정규화 후 포함검사). 오매칭 방지용 '구분되는' 키워드만.
const VB_KR_TEAM = [
  // 남자부
  ['m_hyundaicap', ['skywalker', 'hyundaicapital']],                 // Cheonan Hyundai Capital Skywalkers / Hyundai Skywalkers
  ['m_kepco', ['kepco', 'vixtorm']],                                 // Suwon KEPCO Vixtorm / Kepco
  ['m_samsung', ['bluefang', 'samsungfire', 'samsungblue']],         // Samsung Blue Fangs
  ['m_woori', ['wooricard', 'woorikumi']],                           // Woori Card
  ['m_kal', ['jumbo', 'koreanair']],                                 // Korean Air Jumbos (KAL)
  ['m_ok', ['busanok', 'okman', 'okfinancial', 'oksavings', 'rushcash', 'okbank']], // Busan OK / Rush & Cash
  ['m_kb', ['kbstar', 'kbinsurance']],                               // KB Insurance Stars
  // 여자부
  ['w_expressway', ['expressway', 'hiway']],                         // Expressway Co (도로공사)
  ['w_hillstate', ['hillstate', 'hyundaienc', 'hyundaiengineering']],// Hyundai E&C Hillstate
  ['w_gscaltex', ['gscaltex', 'caltex']],                            // GS Caltex
  ['w_heungkuk', ['heungkuk', 'hungkuk', 'pinkspider']],             // Heungkuk Life Pink Spiders
  ['w_ibk', ['ibk', 'altos']],                                       // IBK Altos
  ['w_pepper', ['pepper']],                                          // AI Peppers / Pepper Savings Bank
  ['w_daejeonkgc', ['daejeon', 'kgc', 'jkj', 'ginseng']]             // Daejeon KGC / Daejeon JKJ (정관장)
];
function vbKrCanon(name) {
  const n = _nrmVbTeam(name);
  if (!n) return null;
  for (const [k, kws] of VB_KR_TEAM) { for (const kw of kws) { const w = _nrmVbTeam(kw); if (w && n.includes(w)) return k; } }
  return null;
}
// 성별 판별: 이름/대회명에서 남/여 추출(미상=null). 이름만으로 남↔여 팀을 섞지 않도록 매칭 가드에 사용.
function _vbGender(s) {
  const t = String(s || '').toLowerCase();
  if (/\bwomen\b|\bwoman\b|\bladies\b|\bfemale\b|여자|여성|\(w\)|women'?s|\bw\b|여$/.test(t)) return 'w';
  if (/\bmen\b|\bman\b|\bmale\b|남자|남성|\(m\)|men'?s|\bm\b|남$/.test(t)) return 'm';
  return null;
}
// canon 키(m_/w_ 접두)에서 성별 추출
function _vbGenderOfCanon(c) { return c && /^m_/.test(c) ? 'm' : c && /^w_/.test(c) ? 'w' : null; }
// TheSports 경기 → API-Sports 팀/리그/시즌 ID 해석: 한국(국가·성별) 리그 순위표의 팀을 '정규화 별칭'으로 매칭(제공사 간 명칭 차이 흡수, 오매칭 방지).
async function vbResolve(home, away, leagueName, season){
  const key='std2|'+_nrmVbTeam(home)+'|'+_nrmVbTeam(away)+'|'+_nrmVbTeam(leagueName);
  const c=_vbResolveCache.get(key); if(c&&Date.now()-c.t<6*3600e3) return c.v;
  let out=null;
  try{
    const alias=vbLeagueAlias(leagueName);
    // 한국 V리그는 국가=한국 필터로(남자부 '카타르' 오매칭 방지), 그 외는 일반 검색.
    const lid = /^Volleyball League( Women)?$/i.test(alias) ? await asVolleyKRLeagueId(alias) : await asLeagueId('volleyball', alias);
    if(lid){
      const m=String(season||'').match(/\d{4}/); const y=m?+m[0]:new Date().getFullYear();
      const h=_nrmVbTeam(home), a=_nrmVbTeam(away); const ch=vbKrCanon(home), ca=vbKrCanon(away);
      // 성별(남/여): 팀 canon 접두 → 팀 이름 → 대회명 순으로 추정. 이름만으로 남↔여 팀이 섞이지 않게 매칭 가드.
      const gH=_vbGenderOfCanon(ch)||_vbGender(home)||_vbGender(leagueName);
      const gA=_vbGenderOfCanon(ca)||_vbGender(away)||_vbGender(leagueName);
      for(const sy of [`${y}-${y+1}`, String(y), `${y-1}-${y}`, String(y-1)]){
        const j=await asRaw('volleyball', `/standings?league=${lid}&season=${encodeURIComponent(sy)}`, 3600e3).catch(()=>null);
        const table=parseHoopStandings(j); if(!table.length) continue;
        // 성별 불일치 후보 배제: canon 접두(m_/w_) 또는 팀명 성별이 쿼리 성별과 반대면 제외(여↔남 오연결 방지).
        const genderOk=(t,want)=>{ if(!want)return true; const tg=_vbGenderOfCanon(vbKrCanon(t.team))||_vbGender(t.team); return !tg||tg===want; };
        // 1) 정규화 별칭(고유키·성별 포함) 매칭  2) 정확 일치  3) 부분 포함 — 모두 성별 가드 통과분만. 같은 리그 내에서만.
        const find=(canon,norm,want)=>{ if(canon){ const r=table.find(t=>vbKrCanon(t.team)===canon); if(r)return r; } let r=table.find(t=>_nrmVbTeam(t.team)===norm&&genderOk(t,want)); if(r)return r; return table.find(t=>{ const tn=_nrmVbTeam(t.team); return tn&&tn.length>=3&&(tn.includes(norm)||norm.includes(tn))&&genderOk(t,want); }); };
        const rh=find(ch,h,gH), ra=find(ca,a,gA);
        if(rh&&ra&&String(rh.teamId)!==String(ra.teamId)){ out={ leagueId:lid, leagueName, season:sy, homeId:rh.teamId, awayId:ra.teamId, homeName:rh.team, awayName:ra.team }; break; }
      }
    }
  }catch(e){}
  _vbResolveCache.set(key,{t:Date.now(),v:out});
  return out;
}
app.get('/api/volleyball/resolve', async (req,res)=>{ res.set('Cache-Control','no-store');
  try{ const r=await vbResolve(req.query.home,req.query.away,req.query.league,req.query.season); res.json(Object.assign({found:!!r}, r||{})); }
  catch(e){ res.json({found:false, error:String(e.message||e)}); } });
// 🔎 맞대결 진단(배포 후 검증): 이름→팀ID 해석 + 맞대결 전적을 한 번에 확인.
app.get('/api/volleyball/h2hdebug', async (req,res)=>{ res.set('Cache-Control','no-store');
  try{
    const r=await vbResolve(req.query.home,req.query.away,req.query.league,req.query.season||'2026-2027');
    if(!r) return res.json({ resolved:false, home:req.query.home, away:req.query.away, canonHome:vbKrCanon(req.query.home), canonAway:vbKrCanon(req.query.away) });
    let season=+String(r.season||'2026').slice(0,4); let all=[];
    for(const s of [season, season-1, season-2]){ const rows=await vbTeamGamesRaw(r.homeId,s).catch(()=>[]);
      rows.forEach(g=>{ const h=g.teams&&g.teams.home&&g.teams.home.id, a=g.teams&&g.teams.away&&g.teams.away.id;
        if((String(h)===String(r.homeId)&&String(a)===String(r.awayId))||(String(h)===String(r.awayId)&&String(a)===String(r.homeId))) all.push(vbNormGame(g)); }); }
    const seen=new Set(); all=all.filter(g=>{ if(seen.has(g.id))return false; seen.add(g.id); return true; }).sort((x,y)=>(y.ts||0)-(x.ts||0));
    res.json({ resolved:true, leagueId:r.leagueId, season:r.season, homeId:r.homeId, awayId:r.awayId, homeName:r.homeName, awayName:r.awayName,
      h2hCount:all.length, games:all.slice(0,8).map(g=>({ date:(g.date||'').slice(0,10), home:g.home, away:g.away, sets:(g.setsH!=null?g.setsH:'-')+':'+(g.setsA!=null?g.setsA:'-'), finished:g.finished })) });
  }catch(e){ res.json({ error:String(e.message||e) }); } });
app.get('/api/volleyball/teamgames', async (req,res)=>{ res.set('Cache-Control','no-store');
  /* v725 (3차 03): TheSports 팀 ID(운영 목록·순위표의 ID)면 TheSports diary(맞대결과 같은 경로)로 최근·예정 경기.
     원인(12/4 운영 실측): 삼성화재 gpxwrxdh4zlmyk0 → 다른 공급사 경로(API-Sports, 구독 해지)에 TheSports ID를 넣어 0건 → '표시할 기록이 없습니다'. */
  { const tq=String(req.query.team||''); if(/^[a-z0-9]{12,}$/i.test(tq)){ try{
    const tg=await tsTeamDiaryGames('volleyball', tq, new Date().toISOString().slice(0,10)).catch(()=>null);
    const past=((tg&&tg.events)||[]).map(e=>({ id:'ts'+e.id, date:e.date, ts:e.date?Math.floor(Date.parse(e.date)/1000):null, league:e.league||'', homeId:e.homeId, awayId:e.awayId, home:e.home, away:e.away, homeLogo:e.hLogo||'', awayLogo:e.aLogo||'',
      setsH:(e.hs!=null?e.hs:null), setsA:(e.as!=null?e.as:null), periods:null, status:'FT', finished:true, scheduled:false }));
    const next=((tg&&tg.next)||[]).map(e=>({ id:'ts'+e.id, date:e.date, ts:e.date?Math.floor(Date.parse(e.date)/1000):null, league:e.league||'', homeId:null, awayId:null, home:e.home, away:e.away, homeLogo:'', awayLogo:'',
      setsH:null, setsA:null, periods:null, status:'NS', finished:false, scheduled:true }));
    const games=past.concat(next).sort((x,y)=>(x.ts||0)-(y.ts||0));
    return res.json({ games, src:'thesports', note: games.length?'':'no-games-in-window' }); }catch(e){ return res.json({ games:[], src:'thesports', error:String(e.message||e) }); } } }
  if(!APISPORTS_KEY) return res.json({needKey:true, games:[]});
  const team=req.query.team, season=req.query.season||new Date().getFullYear();
  if(!team) return res.status(400).json({error:'team required', games:[]});
  try{ let gs=(await vbTeamGamesRaw(team,season)).map(vbNormGame);
    if(!gs.length){ gs=(await vbTeamGamesRaw(team, (+String(season).slice(0,4))-1)).map(vbNormGame); }
    gs.sort((x,y)=>(x.ts||0)-(y.ts||0));
    res.json({ games:gs, raw:(req.query.debug?gs.slice(0,1):undefined) }); }
  catch(e){ res.status(502).json({error:String(e.message||e), games:[]}); } });
app.get('/api/volleyball/h2h', async (req,res)=>{ res.set('Cache-Control','no-store');
  // v680: TheSports 팀 ID(운영 목록의 ID)면 TheSports diary 경로로 맞대결 계산 — 종전엔 다른 공급사 경로에 TheSports ID를 넣어 0건(운영 실측: 흥국생명-GS칼텍스 0건)
  { const hq=String(req.query.home||''), aq=String(req.query.away||''); if(/^[a-z0-9]{12,}$/i.test(hq)&&/^[a-z0-9]{12,}$/i.test(aq)){ try{
    const tg=await tsTeamDiaryGames('volleyball', hq, new Date().toISOString().slice(0,10)).catch(()=>null);
    /* v726 (3차 통합 1단계): 경기 상세 맞대결 = '이 경기 전' 기록만. before(경기 시작 시각)·exclude(이 경기 ID)가 오면
       해당 경기·이후 결과를 집계하지 않음(예정 경기는 원래 미포함). 팀 화면 등 기존 호출(파라미터 없음)은 종전과 같음.
       공급사 조회 가능 범위: 12/4 운영 실측 — /volleyball/match/diary 가 11/04 이전 날짜에 'Beyond the scope of account permissions' →
       11/1 정규리그·10/15 컵 맞대결은 원본에서 받을 수 없음. 0건이면 조회 가능 시작일(windowFrom)을 함께 전달해 화면이 '기간 안 0건'으로 구분. */
    const _bf=Date.parse(String(req.query.before||''))||0, _ex=String(req.query.exclude||'').replace(/^ts/,'');
    const games=((tg&&(tg.allFinished||tg.events))||[]).filter(e=>(String(e.homeId)===hq&&String(e.awayId)===aq)||(String(e.homeId)===aq&&String(e.awayId)===hq))
      .filter(e=>!(_ex&&String(e.id)===_ex)&&!(_bf&&e.date&&Date.parse(e.date)>=_bf))
      .map(e=>({ id:'ts'+e.id, date:e.date, ts:e.date?Math.floor(Date.parse(e.date)/1000):null, league:e.league||'', homeId:e.homeId, awayId:e.awayId, home:e.home, away:e.away, homeLogo:e.hLogo||'', awayLogo:e.aLogo||'', setsH:e.hs, setsA:e.as, finished:true, scheduled:false, status:'FT' }));
    /* v727: 조회 제한과 기록 0건을 구분. 날짜 고정 없이 '이번 조회에서 권한 밖 날짜가 있었는지'(limited)로 판정.
       - 0건 + limited → 'restricted'(이전 맞대결 기록은 현재 조회할 수 없음)
       - 0건 + 제한 없음 → 'no-meeting'(조회한 기간 windowDays 안에 맞대결 없음)
       맞대결이 있으면 그대로 표시(탭·기록 유지). */
    const limited=!!(tg&&tg.limited);
    /* v728 (1차 보완 02): '기간 내 0건'은 조회 범위 전체가 성공했을 때만. 일부 날짜 실패 → 'fetch-failed'(재시도), 기록이 있으면 그대로 두고 누락 날짜 전달('partial').
       권한 제한(limited·availableFrom)과 조회 실패(failedDays)는 별개 필드. 현재·미래 경기 제외는 기존 규칙 유지(종료 판정 = 시작 3시간 경과+점수, 이 경기 ID 제외, 이 경기 시작 전만). 컵·리그는 kind 로 구분. */
    const failedDays=(tg&&tg.failedDays)||(tg?[]:['scan-error']);
    const _gk={}; ((tg&&(tg.allFinished||tg.events))||[]).forEach(e=>{ _gk['ts'+e.id]=e.kind||(/cup|컵|copa|coupe|pokal|coppa|кубок|杯/i.test(e.league||'')?'cup':'league'); });
    const games2=games; games2.forEach(g=>{ g.kind=_gk[g.id]||'league'; });
    const note=games2.length?(failedDays.length?'partial':''):(failedDays.length?'fetch-failed':(limited?'restricted':'no-meeting'));
    /* v736: 과거 기록 조회가 제한·실패해도 '확인된 예정 맞대결'은 별도로 전달(과거 집계·승패에는 넣지 않음).
       확인된 = 공급사 상태가 '시작 전'(배구 1)이고 시작 시각이 지금 이후 — 연기·미정·취소·진행 중은 제외. 이 경기 자신도 제외. 과거 경기 추가 수집 없음. */
    const _nowS=Math.floor(Date.now()/1000);
    const upcoming=((tg&&tg.allUpcoming)||[]).filter(e=>(String(e.homeId)===hq&&String(e.awayId)===aq)||(String(e.homeId)===aq&&String(e.awayId)===hq))
      .filter(e=>!(_ex&&String(e.id)===_ex)&&e.mt&&e.mt>_nowS&&Number(e.stId)===1)
      .map(e=>({ id:'ts'+e.id, date:e.date, ts:e.mt, league:e.league||'', homeId:e.homeId, awayId:e.awayId, home:e.home, away:e.away, homeLogo:e.hLogo||'', awayLogo:e.aLogo||'', setsH:null, setsA:null, finished:false, scheduled:true, status:'NS', kind:e.kind||'league' }));
    return res.json({ games:games2, upcoming, src:'thesports', window:'diary-recent', windowDays:(tg&&tg.windowDays)||90, scanFrom:(tg&&tg.scanFrom)||'', scanTo:(tg&&tg.scanTo)||'', limited, availableFrom:(tg&&tg.availableFrom)||'', failedDays, note }); }catch(e){ return res.json({ games:[], src:'thesports', note:'fetch-failed', failedDays:['scan-error'], error:String(e.message||e) }); } } }
  if(!APISPORTS_KEY) return res.json({needKey:true, games:[]});
  const homeId=req.query.home, awayId=req.query.away; let season=+String(req.query.season||new Date().getFullYear()).slice(0,4);
  if(!homeId||!awayId) return res.status(400).json({error:'home/away required', games:[]});
  try{ let all=[];
    for(const s of [season, season-1, season-2]){ const rows=await vbTeamGamesRaw(homeId,s).catch(()=>[]);
      rows.forEach(g=>{ const h=g.teams&&g.teams.home&&g.teams.home.id, a=g.teams&&g.teams.away&&g.teams.away.id;
        if((String(h)===String(homeId)&&String(a)===String(awayId))||(String(h)===String(awayId)&&String(a)===String(homeId))) all.push(vbNormGame(g)); }); }
    const seen=new Set(); all=all.filter(g=>{ if(seen.has(g.id))return false; seen.add(g.id); return true; }).sort((x,y)=>(y.ts||0)-(x.ts||0));
    res.json({ games:all }); }
  catch(e){ res.status(502).json({error:String(e.message||e), games:[]}); } });
// 🏐 배구 라이브 통계(현재 경기) — TheSports detail_live. stats=[[scope,[[statId,home,away]...]]].
app.get('/api/volleyball/live', async (req,res)=>{ res.set('Cache-Control','no-store');
  const raw=String(req.query.id||''); if(!/^ts/.test(raw)) return res.json({found:false, note:'not-thesports'});
  const id=raw.replace(/^ts/,'');
  try{ const lv=await tsFetch('/volleyball/match/detail_live', {}, 5000).catch(()=>null);
    const arr=(lv&&lv.results)||[]; let mine=arr.find(x=>String(x&&x.id)===String(id)), src='detail_live';
    // v680: detail_live는 진행 중 경기만 담음 → 종료 경기 통계가 비던 원인. 같은 경기 ID로 live/history(종료 경기 원본, 실측 11/27 흥국생명-GS칼텍스 통계 수신) 폴백.
    if(!mine){ const hv=await tsFetch('/volleyball/match/live/history', { uuid:id }, 1800000).catch(()=>null); const it=hv&&hv.results; if(it&&String(it.id)===String(id)&&Array.isArray(it.stats)&&it.stats.length){ mine=it; src='history'; } }
    if(!mine) return res.json({ found:false, note:'no-stats-in-live-or-history' });
    const scopes=[]; (mine.stats||[]).forEach(sc=>{ if(Array.isArray(sc)&&Array.isArray(sc[1])){ scopes.push({ scope:sc[0], rows:sc[1].map(r=>({id:r[0], home:r[1], away:r[2]})) }); } });
    res.json({ found:true, src, score:mine.score||null, scopes, rawStats:(req.query.debug?mine.stats:undefined), rawScore:(req.query.debug?mine.score:undefined) });
  }catch(e){ res.status(502).json({error:String(e.message||e)}); } });
// 🔎 진단(R011~R014): API-Sports 리그 검색 — 정확한 리그 id/국가 확인(KBL·WKBL·KBO·NPB·EuroLeague 등)
app.get('/api/diag/leagues', async (req, res) => {
  const sport = req.query.sport || 'basketball'; const q = req.query.q || '';
  try {
    const j = await asRaw(sport, `/leagues?search=${encodeURIComponent(q)}`, 86400000);
    const arr = (j && j.response) || [];
    const out = arr.slice(0, 20).map(l => { const lg = l.league || l; const co = l.country || {}; return { id: lg.id, name: lg.name, type: lg.type, country: co.name || l.country, code: co.code }; });
    res.json({ sport, q, results: arr.length, leagues: out, errors: j && j.errors });
  } catch (e) { res.json({ error: String(e.message || e) }); }
});
// 🔎 진단: API-Sports(api-basketball)가 종료 경기 팀/선수 통계를 제공하는지 실응답 확인(비밀키 비노출).
//   예: /api/diag/bskstats?date=2026-11-10&league=12&home=Golden&away=New%20Orleans
app.get('/api/diag/bskstats', async (req, res) => {
  if (!APISPORTS_KEY) return res.json({ note: 'needKey' });
  const date = String(req.query.date || new Date().toISOString().slice(0, 10));
  const league = String(req.query.league || '12');   // 12 = NBA
  const home = String(req.query.home || '').toLowerCase(), away = String(req.query.away || '').toLowerCase();
  const out = { date, league, tried: [] };
  try {
    const yr = +date.slice(0, 4); const seasons = [String(yr), `${yr}-${yr + 1}`, String(yr - 1), `${yr - 1}-${yr}`];
    let games = [], usedSeason = null;
    for (const s of seasons) {
      const j = await asRaw('basketball', `/games?league=${league}&season=${encodeURIComponent(s)}&date=${date}&timezone=Asia/Seoul`, 600000).catch(() => null);
      out.tried.push({ season: s, results: j && j.results, errors: j && j.errors });
      const arr = (j && j.response) || [];
      if (arr.length) { games = arr; usedSeason = s; break; }
    }
    out.usedSeason = usedSeason; out.gameCount = games.length;
    const match = games.find(g => { const h = ((g.teams && g.teams.home && g.teams.home.name) || '').toLowerCase(), a = ((g.teams && g.teams.away && g.teams.away.name) || '').toLowerCase(); return (!home || h.includes(home) || home.includes(h.split(' ')[0])) && (!away || a.includes(away) || away.includes(a.split(' ')[0])); }) || games[0] || null;
    if (!match) { out.note = 'no-game-matched'; out.sampleTeams = games.slice(0, 6).map(g => ({ id: g.id, h: g.teams && g.teams.home && g.teams.home.name, a: g.teams && g.teams.away && g.teams.away.name, st: g.status && g.status.short })); return res.json(out); }
    out.game = { id: match.id, home: match.teams.home.name, away: match.teams.away.name, status: match.status && match.status.short, scores: match.scores };
    const st = await asRaw('basketball', `/games/statistics/teams?id=${match.id}`, 600000).catch(e => ({ _err: String(e.message || e) }));
    const sr = (st && st.response) || [];
    out.teamStats = { results: st && st.results, errors: st && st.errors, teams: sr.length, sample: sr.slice(0, 2).map(x => ({ team: x.team && x.team.name, keys: x.statistics ? (Array.isArray(x.statistics) ? x.statistics.map(s => s.type).slice(0, 30) : Object.keys(x.statistics).slice(0, 30)) : Object.keys(x).slice(0, 20), raw: JSON.stringify(x.statistics || x).slice(0, 700) })) };
    const sp = await asRaw('basketball', `/games/statistics/players?id=${match.id}`, 600000).catch(e => ({ _err: String(e.message || e) }));
    const spr = (sp && sp.response) || [];
    out.playerStats = { results: sp && sp.results, errors: sp && sp.errors, rows: spr.length };
  } catch (e) { out.error = String(e.message || e); }
  res.json(out);
});
// 🏐 진단: 농구 활성화/커버리지 + 초단위 timer + 라인업 확인
app.get('/api/ts/bskdiag', async (req, res) => {
  if (!TS_ON) return res.json({ on: false });
  const out = { on: true, ids: {}, probes: {} };
  try {
    // 샘플 id 확보: 오늘 diary에서 경기/팀/대회, detail_live에서 선수
    const ymd = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const d = await tsFetch('/basketball/match/diary', { date: ymd }, 5000).catch(() => null);
    const m = ((d && d.results) || [])[0] || {};
    const matchId = m.id, teamId = m.home_team_id, compId = m.competition_id, seasonId = m.season_id;
    out.ids = { matchId, teamId, compId, seasonId };
    let playerId = null;
    try { const lu = await tsFetch('/basketball/match/lineup_live', {}, 4000); const it = ((lu && lu.results) || [])[0]; const pl = it && it.players && it.players[0] && it.players[0][0]; playerId = pl && pl[0]; out.ids.playerId = playerId; } catch (e) {}
    const probe = async (name, path, params) => {
      try { const r = await tsFetch(path, params, 4000); const res0 = r && r.results; out.probes[name] = { ok: !!(res0 && (Array.isArray(res0) ? res0.length : Object.keys(res0).length)), type: Array.isArray(res0) ? ('array ' + res0.length) : typeof res0, sampleKeys: res0 ? (Array.isArray(res0) ? (res0[0] && typeof res0[0] === 'object' ? Object.keys(res0[0]).slice(0, 14) : typeof res0[0]) : Object.keys(res0).slice(0, 14)) : null }; }
      catch (e) { out.probes[name] = { err: String((e && e.message) || e).slice(0, 60) }; }
    };
    if (teamId) { await probe('team.list', '/basketball/team/list', { uuid: teamId }); await probe('team.additional', '/basketball/team/additional/list', { uuid: teamId }); }
    if (playerId) { await probe('player.list', '/basketball/player/list', { uuid: playerId }); }
    if (compId) { await probe('season.list', '/basketball/season/list', { uuid: compId }); await probe('competition.list', '/basketball/competition/list', { uuid: compId }); }
    if (seasonId) { await probe('standing.detail', '/basketball/standing/detail', { uuid: seasonId }); await probe('season.player_stats', '/basketball/season/player_stats/list', { uuid: seasonId }); await probe('season.team_stats', '/basketball/season/team_stats/list', { uuid: seasonId }); }
    if (teamId && seasonId) { await probe('player.list_byteam', '/basketball/player/list', { team_id: teamId, season_id: seasonId }); }
    if (matchId) { await probe('match.live_history', '/basketball/match/live/history', { uuid: matchId }); await probe('match.trend', '/basketball/match/trend/detail', { uuid: matchId }); await probe('match.recent_byteam', '/basketball/match/recent/list', { team_id: teamId }); }
  } catch (e) { out.error = String((e && e.message) || e); }
  res.json(out);
});
app.get('/api/ts/bsktest', async (req, res) => {
  if (!TS_ON) return res.json({ on: false, msg: 'TheSports 키 미설정' });
  const ymd = String(req.query.date || new Date().toISOString().slice(0, 10)).replace(/-/g, '');
  var out = { on: true, date: ymd };
  try {
    const d = await tsFetch('/basketball/match/diary', { date: ymd }, 5000).catch(e => ({ err: String((e && e.message) || e) }));
    out.diaryErr = (d && d.err) || null;
    out.diaryCount = ((d && d.results) || []).length;
    const ex = (d && d.results_extra) || {};
    out.comps = ((ex.competition) || []).slice(0, 30).map(c => c.name);
    out.diarySample = ((d && d.results) || []).slice(0, 2);
  } catch (e) { out.diaryErr = String((e && e.message) || e); }
  try {
    const lv = await tsFetch('/basketball/match/detail_live', {}, 4000);
    const list = (lv && lv.results) || [];
    out.liveCount = list.length;
    out.liveSample = list.slice(0, 3);   // score/timer/stats 실제 구조 확인용
    // timer 있는(진행중) 경기 하나로 라인업도 호출
    const firstId = (list[0] && (list[0].id || (list[0].score && list[0].score[0]))) || null;
    out.firstId = firstId;
    if (firstId) {
      try { const lu = await tsFetch('/basketball/match/lineup_live', { uuid: firstId }, 4000); out.lineupSample = (lu && lu.results) || lu; }
      catch (e) { out.lineupErr = String((e && e.message) || e); }
    }
  } catch (e) { out.liveErr = String((e && e.message) || e); }
  res.json(out);
});
// 🔬 진단(읽기전용): 특정 종료경기 uuid 로 TheSports 미사용 엔드포인트가 완전한 데이터를 주는지 확인.
//   live/history(PBP)·trend/detail(흐름·슛)·lineup_live(선발/박스) 구조만 보고, 비밀키는 노출 안 함.
//   예: /api/ts/bskmatch?uuid=vjxm8xt51361q6o   (골스-뉴올리언스 ts id 에서 ts 접두 제거)
app.get('/api/ts/bskmatch', async (req, res) => {
  if (!TS_ON) return res.json({ on: false });
  const uuid = String(req.query.uuid || '').replace(/^ts/, '');
  if (!uuid) return res.json({ error: 'need uuid' });
  const out = { uuid, probes: {} };
  const dig = (obj, depth = 0) => {
    if (obj == null) return null;
    if (Array.isArray(obj)) return { _arr: obj.length, _first: depth < 3 ? dig(obj[0], depth + 1) : '…' };
    if (typeof obj === 'object') { const o = {}; for (const k of Object.keys(obj).slice(0, 25)) o[k] = depth < 3 ? dig(obj[k], depth + 1) : '…'; return o; }
    return (typeof obj === 'string' && obj.length > 40) ? obj.slice(0, 40) + '…' : obj;
  };
  const probe = async (name, path, params) => {
    try { const r = await tsFetch(path, params, 5000); const results = (r && r.results); out.probes[name] = { ok: results != null, count: Array.isArray(results) ? results.length : (results ? 1 : 0), shape: dig(results), rawSample: JSON.stringify(results).slice(0, 1200) }; }
    catch (e) { out.probes[name] = { err: String((e && e.message) || e).slice(0, 80) }; }
  };
  await probe('live_history', '/basketball/match/live/history', { uuid });
  await probe('trend_detail', '/basketball/match/trend/detail', { uuid });
  await probe('lineup_live', '/basketball/match/lineup_live', { uuid });
  if (String(req.query.raw) === '1') {
    try {
      const lh = await tsFetch('/basketball/match/live/history', { uuid }, 5000);
      const m = ((lh && lh.results) || lh && lh.results === undefined ? lh.results : null);
      const item = lh && lh.results;
      out.rawFull = {
        score: item && item.score,
        stats: item && item.stats,
        players_g0_first2: item && item.players && item.players[0] && item.players[0].slice(0, 2),
        players_groups: item && item.players && item.players.map(g => (g || []).length),
        tlive_q1_first6: item && item.tlive && item.tlive[0] && item.tlive[0].slice(0, 6)
      };
      const tr = await tsFetch('/basketball/match/trend/detail', { uuid }, 5000);
      out.trendFull = tr && tr.results;
    } catch (e) { out.rawErr = String((e && e.message) || e).slice(0, 80); }
  }
  res.json(out);
});
// 🔬 진단: TheSports diary를 '캐시 없이 직접' 호출해 실제 소요시간·응답을 측정(느림 vs 무응답 vs 빈응답 구분).
//   ?sport=basketball&date=2026-11-06&to=15000  (to = 요청 타임아웃 ms, 최대 25000)
//   비밀키(user/secret/token)는 응답에 절대 노출하지 않음. 경로 연결 방식만 via로 표기.
app.get('/api/ts/raw', async (req, res) => {
  if (!TS_ON) return res.json({ on: false, msg: 'TheSports 키 미설정' });
  const sport = String(req.query.sport || 'basketball').toLowerCase().replace(/[^a-z]/g, '');
  const ymd = String(req.query.date || new Date().toISOString().slice(0, 10)).replace(/-/g, '');
  const toMs = Math.min(25000, Math.max(1000, +req.query.to || 15000));
  const path = '/' + sport + '/match/diary';
  const force = String(req.query.via || '').toLowerCase();   // 'direct' | 'proxy' 강제(호환 진단용)
  const useProxy = force === 'proxy' ? true : force === 'direct' ? false : !!TS_PROXY;
  let url, via;
  if (useProxy && TS_PROXY) { via = 'proxy'; url = `${TS_PROXY}/ts/v1${path}?` + new URLSearchParams({ token: TS_RELAY_TOKEN, date: ymd }).toString(); }
  else { via = 'direct'; url = `${TS_BASE}${path}?` + new URLSearchParams({ user: TS_USER, secret: TS_SECRET, date: ymd }).toString(); }
  const t0 = Date.now(); const ctrl = new AbortController(); const timer = setTimeout(() => { try { ctrl.abort(); } catch (_) {} }, toMs);
  try {
    const r = await fetch(url, { headers: { 'User-Agent': 'livescore-ai/1.0' }, signal: ctrl.signal });
    const ms = Date.now() - t0; let body = null; try { body = await r.json(); } catch (e) {}
    clearTimeout(timer);
    const results = (body && body.results) || [];
    const full = String(req.query.full || '') === '1';
    res.json({ on: true, sport, date: ymd, via, httpStatus: r.status, ms, toMs,
      resultCount: Array.isArray(results) ? results.length : null,
      errField: (body && (body.err || body.msg || body.error)) || null,
      compCount: ((body && body.results_extra && body.results_extra.competition) || []).length,
      extraKeys: (body && body.results_extra) ? Object.keys(body.results_extra) : null,
      matchKeys: (full && Array.isArray(results) && results[0]) ? Object.keys(results[0]) : null,
      rawFirst: (full && Array.isArray(results)) ? results[0] : null,
      sample: (Array.isArray(results) ? results.slice(0, 2).map(m => ({ id: m.id, home: m.home_team_id, away: m.away_team_id, comp: m.competition_id, status: m.status_id, match_time: m.match_time })) : null) });
  } catch (e) { clearTimeout(timer); res.json({ on: true, sport, date: ymd, via, ms: Date.now() - t0, toMs, aborted: String((e && e.message) || e) }); }
});
// 🔬 진단(read-only): TheSports 임의 GET 리소스 구조 프로브 — 고급 화면(모멘텀/분석/순위/팀/선수) 필드 디코드용.
//    키/시크릿은 tsFetch 내부에서만 붙으며 응답에 노출하지 않는다. 허용 경로만 통과.
// 🔬 유연 프로브(read-only, 비밀키 비노출) — 번역/사전 등 임의 경로 1회 배포로 여러 후보 탐색용.
//    경로는 /a/b 형태만, 파라미터는 화이트리스트만 전달. 응답은 8KB로 절단.
app.get('/api/ts/anyprobe', async (req, res) => {
  if (!TS_ON) return res.json({ on: false });
  let path = String(req.query.path || '');
  if (!/^\/[a-z0-9_]+(\/[a-z0-9_]+)*$/i.test(path)) return res.json({ err: 'bad path', got: path });
  const params = {};
  ['uuid', 'id', 'ids', 'team_id', 'player_id', 'competition_id', 'season_id', 'match_id', 'coach_id', 'date', 'lang', 'language', 'time', 'page', 'type', 'sport_id', 'category_id'].forEach(k => { if (req.query[k] != null) params[k] = String(req.query[k]); });
  try {
    const r = await tsFetch(path, params, 4000, 9000).catch(e => ({ err: String((e && e.message) || e) }));
    const results = (r && r.results);
    const rawStr = JSON.stringify(results != null ? results : r);
    res.json({ on: true, path, params, topKeys: (r && typeof r === 'object') ? Object.keys(r) : null, err: r && (r.err || r.msg || r.error) || null, resultsType: Array.isArray(results) ? ('array(' + results.length + ')') : typeof results, sample: Array.isArray(results) ? results.slice(0, 3) : results, rawTruncated: rawStr && rawStr.length > 8000 ? (rawStr.slice(0, 8000) + '…[' + rawStr.length + ']') : rawStr });
  } catch (e) { res.json({ on: true, path, err: String((e && e.message) || e) }); }
});
app.get('/api/ts/probe', async (req, res) => {
  if (!TS_ON) return res.json({ on: false, msg: 'TheSports 키 미설정' });
  let path = String(req.query.path || '');
  if (!/^\/[a-z]+\/(match|team|player|season|competition|standing|coach)\/[a-z/_]*$/i.test(path)) {
    return res.json({ err: 'path not allowed', got: path });
  }
  // 통과 허용 파라미터만 전달(토큰류 금지)
  const params = {};
  ['uuid', 'id', 'team_id', 'player_id', 'competition_id', 'season_id', 'match_id', 'coach_id', 'date', 'lang', 'language'].forEach(k => { if (req.query[k] != null) params[k] = String(req.query[k]); });
  try {
    const r = await tsFetch(path, params, 4000, 9000).catch(e => ({ err: String((e && e.message) || e) }));
    const results = (r && r.results);
    function shape(v, d) {
      if (d > 3 || v == null) return typeof v;
      if (Array.isArray(v)) return ['array(' + v.length + ')', v.length ? shape(v[0], d + 1) : null];
      if (typeof v === 'object') { const o = {}; Object.keys(v).slice(0, 40).forEach(k => { o[k] = shape(v[k], d + 1); }); return o; }
      return typeof v + (typeof v === 'string' && v.length < 24 ? '=' + v : '');
    }
    const rawStr = JSON.stringify(results != null ? results : r);
    res.json({ on: true, path, params,
      topKeys: (r && typeof r === 'object') ? Object.keys(r) : null,
      err: r && (r.err || r.msg || r.error) || null,
      resultsType: Array.isArray(results) ? ('array(' + results.length + ')') : typeof results,
      shape: shape(results != null ? results : r, 0),
      sample: Array.isArray(results) ? results.slice(0, 2) : results,
      rawTruncated: rawStr && rawStr.length > 8000 ? (rawStr.slice(0, 8000) + '…[truncated ' + rawStr.length + ']') : rawStr });
  } catch (e) { res.json({ on: true, path, err: String((e && e.message) || e) }); }
});
// 🔬 진단: TheSports 팀 최근경기(recent/list) 응답 구조 확인 — 인사이트/팀상세 실데이터 연결용
app.get('/api/ts/recentprobe', async (req, res) => {
  if (!TS_ON) return res.json({ on: false });
  const sport = String(req.query.sport || 'football').toLowerCase().replace(/[^a-z]/g, '');
  const tid = String(req.query.tid || '');
  if (!tid) return res.json({ err: 'no tid' });
  try {
    const r = await tsFetch('/' + sport + '/match/recent/list', { team_id: tid }, 5000, 9000).catch(e => ({ err: String((e && e.message) || e) }));
    const results = (r && r.results) || [];
    res.json({ on: true, sport, tid, count: Array.isArray(results) ? results.length : null,
      resultsType: Array.isArray(results) ? 'array' : typeof results,
      firstKeys: (results[0] && typeof results[0] === 'object' && !Array.isArray(results[0])) ? Object.keys(results[0]) : (Array.isArray(results[0]) ? ('array len ' + results[0].length) : typeof results[0]),
      first: results[0] || null, extraKeys: (r && r.results_extra) ? Object.keys(r.results_extra) : null, err: r && r.err });
  } catch (e) { res.json({ err: String((e && e.message) || e) }); }
});
// 🏟️ 진단: TheSports 야구가 아시안게임을 갖고 있는지 + 점수가 올바른지 확인
app.get('/api/ts/baseball', async (req, res) => {
  if (!TS_ON) return res.json({ on: false });
  const date = req.query.date || new Date().toISOString().slice(0, 10);
  const q = String(req.query.q || '').toLowerCase();
  try {
    const ts = await tsBaseballGames(date).catch(() => []);
    const leagues = [...new Set(ts.map(g => g.league))];
    const hit = q ? ts.filter(g => ((g.home || '') + (g.away || '') + (g.league || '')).toLowerCase().includes(q)) : [];
    res.json({ count: ts.length, leagues, q, matched: hit.slice(0, 6).map(g => ({ h: g.home, a: g.away, hs: g.hs, as: g.as, league: g.league, state: g.state, inning: g.curInning, half: g.inningHalf })) });
  } catch (e) { res.json({ err: String((e && e.message) || e) }); }
});
// 축구 status_id → 상태/표기 (TheSports enum)
function tsFootState(s) { s = Number(s); if (s === 8) return 'finished'; if ([2, 3, 4, 5, 7].includes(s)) return 'live'; return 'scheduled'; }
function tsFootStatus(s) { return ({ 1: 'NS', 2: '1H', 3: 'HT', 4: '2H', 5: 'ET', 7: 'PEN', 8: 'FT' })[Number(s)] || 'NS'; }
// 축구 경기목록(diary) + 실시간(detail_live) 오버레이 → 우리 표준 형태로
async function tsFootballGames(date) {
  const ymd = String(date).replace(/-/g, '');
  const d = await tsFetch('/football/match/diary', { date: ymd }, 6000);
  const ex = d.results_extra || {};
  const teams = {}, comps = {}, countries = {};
  (ex.country || []).forEach(c => countries[c.id] = c.name);
  (ex.team || []).forEach(t => teams[t.id] = { name: t.name, logo: t.logo });
  (ex.competition || []).forEach(c => comps[c.id] = { name: c.name, logo: c.logo, country: countries[c.country_id] || '' });
  // v661: 단계명(준결승·결승 등) — 공급사가 results_extra.stage를 줄 때만 사용(없으면 빈값, 추정 금지)
  const stages = {}; (ex.stage || []).forEach(st => { if (st && st.id) stages[st.id] = st.name || ''; });
  // 실시간 오버레이 (진행 경기)
  const live = {};
  try {
    const lv = await tsFetch('/football/match/detail_live', {}, 6000);
    // TheSports 축구 detail_live score 배열: [matchId, status_id, home_scores[], away_scores[], 현재하프_킥오프_timestamp(초)]
    (lv.results || []).forEach(m => { const s = m.score || m; if (Array.isArray(s)) live[s[0]] = { st: s[1], h: (s[2] || [])[0], a: (s[3] || [])[0], ts: s[4] }; });
  } catch (e) {}
  // status_id → 하프 시작까지 누적초(base). 2=1H시작, 3=HT(45:00 고정), 4=2H시작(+45분), 5=연장(+90분)
  const FT_BASE = { 2: 0, 3: 45 * 60, 4: 45 * 60, 5: 90 * 60 };
  const FT_RUN = { 2: 1, 4: 1, 5: 1 };   // 실제로 시계가 흐르는 하프(HT·PEN 제외)
  const nowSec = Math.floor(Date.now() / 1000);
  return (d.results || []).map(m => {
    const ht = teams[m.home_team_id] || {}, at = teams[m.away_team_id] || {}, cp = comps[m.competition_id] || {};
    const lvm = live[m.id];
    const sid = lvm ? lvm.st : m.status_id;
    let hs = m.home_scores ? m.home_scores[0] : null, as = m.away_scores ? m.away_scores[0] : null;
    if (lvm) { if (lvm.h != null) hs = lvm.h; if (lvm.a != null) as = lvm.a; }
    // ⏱️ #6 경기시계: 현재 하프 킥오프 timestamp가 '검증 가능'할 때만 초 단위 제공.
    //    교차검증: (지금 - ts)가 0~70분 범위여야 '현재 하프의 시작'으로 인정(1H킥오프가 2H에 그대로 오는 등 오탐 차단).
    //    범위 밖이면 초 미제공(ftTs=null) → 프론트는 분/하프 라벨만 정직하게 표시.
    let ftTs = null, ftBase = 0, ftRun = 0, ftCap = 0, elapsed = null;
    const sidN = Number(sid);
    if (lvm && lvm.ts && tsFootState(sid) === 'live' && FT_BASE[sidN] != null) {
      const within = nowSec - Number(lvm.ts);
      if (within >= 0 && within <= 70 * 60) {
        ftTs = Number(lvm.ts); ftBase = FT_BASE[sidN]; ftRun = FT_RUN[sidN] ? 1 : 0;
        // cap = 서버가 확인한 현재 경과초(공식 입력) + 신선도 여유(150초). 공식 추가시간(45+13 등)은 그대로 반영하고,
        //   수신 지연(폴링 중단)일 때만 확인값 +150초에서 자동 증가를 멈춘다. 클라이언트는 폴링(15초)마다 cap을 갱신.
        ftCap = ftBase + (ftRun ? within : 0) + 150;
        elapsed = Math.floor((ftBase + (ftRun ? within : 0)) / 60);
      }
    }
    // 🏁 상태 정규화. TheSports status_id: 1=NS,2=1H,3=HT,4=2H,5=ET,7=PEN,8=FT, 9=연기,10=중단,11=몰수/중단,12=취소,13=미정,0=비정상.
    //   ① 취소·연기·중단(9~12·0)은 '정상 종료'와 구분 — ended(종료시각)가 찍혀도 FT로 승격하지 않고 해당 상태(취소/연기/중단)로 표기.
    //   ② 그 외(예: NS로 남았지만) ended(유닉스초 타임스탬프)가 찍힌 '지연 반영' 경기만 '종료'로 정규화(시간만으로 추정 금지, 공급사 ended 신호 사용).
    let _state = tsFootState(sid), _status = tsFootStatus(sid), _statusLong = '';
    const _endedTs = Number(m.ended) || 0;
    const _ABN = { 9: 'Postponed', 10: 'Interrupted', 11: 'Abandoned', 12: 'Cancelled', 0: 'Abnormal' };
    const _abn = _ABN[Number(sid)];
    if (_abn) { _statusLong = _abn; _status = _abn; }                                   // 취소·연기·중단 → 종료로 승격 안 함
    else if (_state !== 'live' && _endedTs > 1e9) { _state = 'finished'; _status = 'FT'; }
    return {
      id: m.id, sport: 'football', tsid: m.id,
      home: ht.name || m.home_team_id, away: at.name || m.away_team_id,
      homeLogo: ht.logo || '', awayLogo: at.logo || '',
      homeTid: m.home_team_id, awayTid: m.away_team_id,
      league: cp.name || '', leagueLogo: cp.logo || '', leagueId: m.competition_id || '', country: cp.country || '',
      hs, as, state: _state, status: _status, statusLong: _statusLong,
      abnStatus: ({ 9: 'postponed', 10: 'interrupted', 11: 'interrupted', 12: 'canceled', 13: 'tbd', 0: 'unknown' })[Number(sid)] || null,   // v752: 13='미정(To be determined)' — 이전엔 빠져서 'NS(예정)'로만 전달(루포포–블레싱·심바–탕가니카·돈 보스코–루붐바시 원문 status_id 13)   // v712: 축구도 공급사 공식 비정상 상태를 다른 종목과 같은 필드로 전달(화면이 '결과 미수신' 대신 '연기' 등 표시)
      date: m.match_time ? new Date(m.match_time * 1000).toISOString() : null,
      elapsed, ftTs, ftBase, ftRun, ftCap,
      stage: (m.round && m.round.stage_id && stages[m.round.stage_id]) || '', roundNum: (m.round && m.round.round_num) || null,
      cov: m.coverage ? { lineup: m.coverage.lineup ? 1 : 0, mlive: m.coverage.mlive ? 1 : 0 } : null   // 탭 노출 판단용(라인업/라이브)
    };
  });
}
// ⚾ TheSports 야구 경기목록(diary)+실시간(detail_live) → 우리 표준 형태
//    scores: ft=득점(R) / h=안타(H) / e=실책(E) / p1~p9=이닝별 득점  [모두 [home, away]]
//    실시간 extra: base="1루2루3루"(0/1) / out=아웃 / good=스트라이크 / bad=볼
const tsNum = v => { const n = Number(v); return (v === '' || v == null || isNaN(n)) ? null : n; };
// ⚾ TheSports 경기별 박스스코어(match/live/history) — 팀 R/H/E/BB + 선수별 기록
const TS_TSTAT = { 601: 'h', 602: 'e', 605: 'hr', 606: 'rbi', 608: 'bb', 609: 'k', 611: 'ab', 612: 'avg', 677: 'r' };
const TS_PSTAT = { 613: 'pos', 614: 'ab', 615: 'r', 616: 'h', 617: 'rbi', 618: 'avg', 619: 'd2', 620: 't3', 621: 'hr', 627: 'tb', 628: 'sb', 650: 'k', 651: 'bb', 634: 'ip', 635: 'ph', 636: 'er', 637: 'pbb', 638: 'pk', 639: 'era', 640: 'np', 644: 'bf', 648: 'phr', 649: 'ra', 696: 'w', 697: 'l', 703: 'sv' };
const POS_NAME = { '1': 'DH', '2': 'C', '3': '1B', '4': '2B', '5': '3B', '6': 'CF', '7': 'LF', '8': 'RF', '9': 'SS', '10': 'PH', '11': 'PR', '12': 'SP', '13': 'RP', '14': 'P' };
const TS_PNAME = new Map(); // player_id -> {name, logo, pos}
let KBO_KO = {};            // player_id -> 한글 이름 (KBO 선수 현지화)
let KBO_KO_NAME = {};       // 정규화 영문명 -> 한글 (id 안 맞을 때 이름으로 폴백)
try { KBO_KO = JSON.parse(fs.readFileSync(path.join(__dirname, 'kbo_names.json'), 'utf8')); } catch (e) { KBO_KO = {}; }
try { KBO_KO_NAME = JSON.parse(fs.readFileSync(path.join(__dirname, 'kbo_names_byname.json'), 'utf8')); } catch (e) { KBO_KO_NAME = {}; }
const koNorm = s => String(s || '').toLowerCase().replace(/[^a-z]/g, '');
function koName(pid, engName) { return KBO_KO[pid] || KBO_KO_NAME[koNorm(engName)] || null; }
const tsDecode = (arr, map) => { const o = {}; (arr || []).forEach(p => { const k = map[p[0]]; if (k != null) o[k] = p[1]; }); return o; };
// ⚾ 경기상태 코드 → {inning, half}  (top=초·원정공격 / bottom=말·홈공격)
const TS_STATUS = {
  432: [1, 'top'], 433: [1, 'bottom'], 434: [2, 'top'], 435: [2, 'bottom'], 436: [3, 'top'], 437: [3, 'bottom'],
  438: [4, 'top'], 439: [4, 'bottom'], 440: [5, 'top'], 411: [5, 'bottom'], 412: [6, 'top'], 413: [6, 'bottom'],
  414: [7, 'top'], 415: [7, 'bottom'], 416: [8, 'top'], 417: [8, 'bottom'], 418: [9, 'top'], 419: [9, 'bottom'],
  420: [10, 'top'], 421: [10, 'bottom']
};
// 비정상 상태 코드 → 라벨 키 (우천취소·연기·중단 등)
const TS_ABN = { 0: 'abnormal', 14: 'postponed', 15: 'delayed', 16: 'canceled', 17: 'suspended', 19: 'halved', 99: 'tbd' };
const TS_WANT = /KBO|NPB|CPBL|Korea|Nippon|Japan|일본|한국|대만|Taiwan|Chinese Professional/i;
async function tsBox(matchId, ttl = 60000) {
  const h = await tsFetch('/baseball/match/live/history', { uuid: matchId }, ttl).catch(() => null);
  const r = h && h.results; if (!r) return null;
  return tsDecodeBox(r);
}
async function tsName(pid) {
  if (TS_PNAME.has(pid)) return TS_PNAME.get(pid);
  let v = { name: null, logo: '', pos: '' };
  try { const r = await tsFetch('/baseball/player/list', { uuid: pid }, 86400000); const p = (r.results || [])[0]; if (p) v = { name: p.name || null, logo: p.logo || '', pos: p.position || '' }; } catch (e) {}
  TS_PNAME.set(pid, v); return v;
}
// stats/players 배열 → 표준 박스 형태로 디코드 (실시간·완료 공용)
function tsDecodeBox(m) {
  const full = (m.stats || []).find(s => s[0] === 0);
  const team = { home: {}, away: {} };
  if (full) (full[1] || []).forEach(c => { const k = TS_TSTAT[c[0]]; if (k) { team.home[k] = c[1]; team.away[k] = c[2]; } });
  const side = list => (list || []).map(p => Object.assign({ id: p.id }, tsDecode(p.stats, TS_PSTAT)));
  return { team, players: { home: side(m.players && m.players.home), away: side(m.players && m.players.away) }, battingTeam: Array.isArray(m.score) ? m.score[2] : null };
}
// ⚡ 진행중 경기 실시간 박스(detail_live 에서 stats+players 추출)
async function tsLiveBox(matchId, ttl = 2500) {
  const lv = await tsFetch('/baseball/match/detail_live', {}, ttl).catch(() => null);
  const m = lv && (lv.results || []).find(x => (Array.isArray(x.score) && x.score[0] === matchId) || x.id === matchId);
  if (!m) return null;
  const b = tsDecodeBox(m);
  if (!b.players.home.length && !b.players.away.length && !Object.keys(b.team.home).length) return null;
  return b;
}
async function tsBaseballGames(date) {
  const ymd = String(date).replace(/-/g, '');
  const d = await tsFetch('/baseball/match/diary', { date: ymd }, 6000);
  const ex = d.results_extra || {};
  const teams = {}, leagues = {};
  (ex.team || []).forEach(t => teams[t.id] = { name: t.name, logo: t.logo });
  (ex.unique_tournament || []).forEach(u => leagues[u.id] = { name: u.name, logo: u.logo });
  // 실시간(진행 경기): score[3]=scores객체, extra=볼카운트/주자/아웃
  const live = {};
  try {
    const lv = await tsFetch('/baseball/match/detail_live', {}, 3000);
    (lv.results || []).forEach(m => { const s = m.score || []; live[(s[0]) || m.id] = { status: s[1], batTeam: s[2], sc: s[3] || {}, extra: m.extra || {}, stats: m.stats || [], players: m.players || {} }; });
  } catch (e) {}
  const now = Date.now();
  const games = (d.results || []).map(m => {
    const ht = teams[m.home_team_id] || {}, at = teams[m.away_team_id] || {}, lg = leagues[m.unique_tournament_id] || {};
    const lvm = live[m.id];
    const sc = (lvm && lvm.sc && Object.keys(lvm.sc).length) ? lvm.sc : (m.scores || {});
    const ft = sc.ft || [], H = sc.h || [], E = sc.e || [];
    const hs = tsNum(ft[0]), as = tsNum(ft[1]);
    const hInn = {}, aInn = {}; let maxInn = 0;
    for (let i = 1; i <= 12; i++) { const p = sc['p' + i]; if (p && (p[0] !== '' || p[1] !== '')) { const a = tsNum(p[0]), b = tsNum(p[1]); if (a != null) hInn[i] = a; if (b != null) aInn[i] = b; maxInn = i; } }
    const t = m.match_time ? m.match_time * 1000 : 0;
    // 상태: detail_live에 있어도 "경기상태 코드"로 정확히 판정 (시작 120분 전이면 detail_live에 잡히지만 아직 예정)
    const stCode = lvm ? lvm.status : m.status_id;
    const abn = TS_ABN[stCode] || null;   // 우천취소·연기·중단 등
    let state;
    if (lvm) {
      const st = lvm.status;
      if (TS_STATUS[st]) state = 'live';
      else if (st === 100) state = 'finished';
      else if (st === 1) state = 'scheduled';
      else if (abn) state = (abn === 'delayed' || abn === 'suspended') ? 'live' : 'finished';
      else state = (t > now ? 'scheduled' : 'live');
    } else {
      state = abn ? (abn === 'postponed' || abn === 'tbd' ? 'scheduled' : 'finished') : (t > now ? 'scheduled' : 'finished');
    }
    const isLive = state === 'live';
    const g = {
      id: m.id, sport: 'baseball', home: ht.name || m.home_team_id, away: at.name || m.away_team_id,
      homeLogo: ht.logo || '', awayLogo: at.logo || '', league: lg.name || '', leagueLogo: lg.logo || '',
      hs, as, state, status: state === 'finished' ? 'FT' : state === 'live' ? 'IN' : 'NS', abnStatus: abn,
      date: t ? new Date(t).toISOString() : null,
      box: {
        home: { r: hs, h: tsNum(H[0]), e: tsNum(E[0]), bb: null, innings: hInn },
        away: { r: as, h: tsNum(H[1]), e: tsNum(E[1]), bb: null, innings: aInn }
      }
    };
    if (lvm && isLive) {
      // 이닝·초말·공격팀 = 경기상태 코드 우선(정확), 없으면 점수 들어간 마지막 회
      const sd = TS_STATUS[lvm.status];
      if (sd) { g.curInning = sd[0]; g.period = sd[0]; g.inningHalf = sd[1]; }
      else if (maxInn) { g.curInning = maxInn; g.period = maxInn; }
      // 공격팀/초말: 상태코드(sd=이닝+초말 직접 인코딩)가 가장 정확 → sd가 있으면 그 초말을 신뢰(덮어쓰지 않음).
      //   ⚠️ 예전엔 batTeam으로 초말을 무조건 덮어써서, batTeam이 틀리면 8회초를 8회말로 뒤집는 버그가 있었음.
      //   → sd 있으면 sd 초말 고정, 공격팀은 거기서 유도. batTeam은 sd가 없을 때만 초말 결정에 사용.
      if (sd) {
        g.batting = g.inningHalf === 'top' ? 'away' : 'home';
      } else if (lvm.batTeam === 1) { g.batting = 'home'; g.inningHalf = 'bottom'; }
      else if (lvm.batTeam === 2) { g.batting = 'away'; g.inningHalf = 'top'; }
      else if (g.inningHalf) { g.batting = g.inningHalf === 'top' ? 'away' : 'home'; }
      // 🛡️ 라인스코어 폴백(신뢰 신호가 전혀 없을 때만): 현재 회에 홈팀이 '실제 득점(>0)'했으면 홈이 그 회 공격 → '말'.
      //    ⚠️ 예전엔 "현재 회 양팀 칸이 둘 다 null이 아니면 무조건 말"로 판정해, 0:0으로 채워진 3회초를 3회말로 뒤집는 버그가 있었음.
      //    → 상태코드(sd)·공격팀(batTeam)이 있으면 그걸 신뢰하고, 둘 다 없을 때만 '홈 실득점(>0)' 조건으로 보정.
      if (!sd && lvm.batTeam == null && g.curInning && (tsNum(hInn[g.curInning]) || 0) > 0) {
        g.inningHalf = 'bottom'; g.batting = 'home';
      }
      const x = lvm.extra || {};
      if (x.base != null || x.out != null || x.good != null || x.bad != null) {
        const base = String(x.base || '000');
        g.bso = { balls: tsNum(x.bad), strikes: tsNum(x.good), outs: tsNum(x.out), bases: { first: base[0] === '1', second: base[1] === '1', third: base[2] === '1' } };
      }
      // ⚡ 진행중 경기: 실시간 팀 통계에서 BB(및 누락 H/E) 바로 병합 (detail_live 에 이미 포함)
      if (lvm.stats && lvm.stats.length) {
        const tb = tsDecodeBox({ stats: lvm.stats }).team;
        ['home', 'away'].forEach(s => {
          if (tb[s].bb != null) g.box[s].bb = tb[s].bb;
          if ((g.box[s].h == null) && tb[s].h != null) g.box[s].h = tb[s].h;
          if ((g.box[s].e == null) && tb[s].e != null) g.box[s].e = tb[s].e;
        });
      }
      // 🏏 안타(H)·볼넷(BB) 팀 합계 보정: 라인스코어/팀스탯에 안 실려도(NPB 라이브 등) 타자 개인기록 합계로 채움
      ['home', 'away'].forEach(s => {
        const pl = (lvm.players && lvm.players[s]) || [];
        if (!pl.length) return;
        let hh = 0, bb = 0, hasH = false, hasBB = false;
        pl.forEach(p => {
          const d = tsDecode(p.stats, TS_PSTAT); if (!d || d.ip != null) return;   // 타자만(투수 제외)
          if (d.h != null) { hh += (tsNum(d.h) || 0); hasH = true; }
          if (d.bb != null) { bb += (tsNum(d.bb) || 0); hasBB = true; }
        });
        if (hasH && !(g.box[s].h > 0)) g.box[s].h = hh;
        if (hasBB && !(g.box[s].bb > 0)) g.box[s].bb = bb;
      });
      // 🏏 타격팀 타자 3명(카드 좌측 표시용) — 이름/사진은 map 이후 일괄 조회
      const bside = g.batting || (g.inningHalf === 'top' ? 'away' : 'home');
      const rawP = (lvm.players && lvm.players[bside]) || [];
      if (rawP.length) {
        const dec = rawP.map(p => Object.assign({ id: p.id }, tsDecode(p.stats, TS_PSTAT))).filter(p => p.ip == null).slice(0, 3);
        if (dec.length) g._atbatRaw = { side: bside, players: dec.map(p => ({ id: p.id, ab: p.ab, h: p.h, pos: p.pos })) };
      }
    }
    return g;
  });
  // 🧮 KBO/NPB 완료 경기 → 경기별 통계(history)에서 팀 BB(및 누락 H/E) 병합
  const bbTargets = games.filter(g => TS_WANT.test(g.league) && g.state === 'finished');
  await Promise.all(bbTargets.map(async g => {
    const b = await tsBox(g.id, 3600000).catch(() => null);
    if (!b || !b.team) return;
    ['home', 'away'].forEach(s => {
      if (b.team[s].bb != null) g.box[s].bb = b.team[s].bb;
      if (g.box[s].h == null && b.team[s].h != null) g.box[s].h = b.team[s].h;
      if (g.box[s].e == null && b.team[s].e != null) g.box[s].e = b.team[s].e;
    });
  }));
  // 🏏 타격 중 타자 이름/사진 일괄 조회 후 부착 (카드 좌측용)
  const abIds = [];
  games.forEach(g => { if (g._atbatRaw) g._atbatRaw.players.forEach(p => abIds.push(p.id)); });
  if (abIds.length) {
    await Promise.all([...new Set(abIds)].map(id => tsName(id).catch(() => {})));
    games.forEach(g => {
      if (!g._atbatRaw) return;
      g.atbat = { side: g._atbatRaw.side, players: g._atbatRaw.players.map(p => { const n = TS_PNAME.get(p.id) || {}; return { name: n.name || '', name_ko: koName(p.id, n.name), photo: n.logo || '', ab: p.ab, h: p.h, pos: POS_NAME[p.pos != null ? String(p.pos) : ''] || '' }; }) };
      delete g._atbatRaw;
    });
  }
  return games;
}
// ⚾ 경기별 박스스코어(선수 라인업+기록, 이름/사진 포함) — KBO/NPB 상세용
app.get('/api/baseball/box', async (req, res) => {
  const id = req.query.id; if (!id) return res.json({ error: 'no id' });
  const live = req.query.live === '1';
  try {
    // ⚾ 항상 실시간(detail_live) 먼저 — 경기 전 "확정 라인업"·진행중 데이터가 여기 들어옴
    //    없으면 완료경기 history 폴백
    let b = await tsLiveBox(id).catch(() => null);
    let src = b ? 'live' : '';
    if (!b) { b = await tsBox(id, live ? 20000 : 3600000); src = b ? 'history' : ''; }
    if (!b) return res.json({ available: false });
    const pids = [...new Set([...b.players.home, ...b.players.away].map(p => p.id))];
    await Promise.all(pids.map(tsName));
    const attach = arr => arr.map(p => {
      const n = TS_PNAME.get(p.id) || {};
      const posCode = p.pos != null ? String(p.pos) : '';
      return Object.assign({}, p, { name: n.name || null, name_ko: koName(p.id, n.name), photo: n.logo || '', position: POS_NAME[posCode] || n.pos || '', pitcher: p.ip != null });
    });
    res.json({ available: true, src, team: b.team, battingTeam: b.battingTeam, players: { home: attach(b.players.home), away: attach(b.players.away) } });
  } catch (e) { res.json({ error: String(e.message || e) }); }
});
// ⚾ KBO/NPB 예상 라인업 — 각 팀 직전 완료경기의 라인업(타순·수비위치·선수사진)을 예측으로 사용
app.get('/api/baseball/predlineup', async (req, res) => {
  const mid = req.query.match, date = req.query.date;
  if (!mid || !date) return res.json({ available: false });
  try {
    const dcur = await tsFetch('/baseball/match/diary', { date: String(date).replace(/-/g, '') }, 60000).catch(() => null);
    const m0 = dcur && (dcur.results || []).find(x => x.id === mid);
    if (!m0) return res.json({ available: false });
    const now = Date.now();
    // 특정 팀의 "직전 완료경기"에서 그 팀 라인업(선수배열) 찾기
    const findLast = async (teamId) => {
      for (let i = 0; i < 21; i++) {
        const ymd = new Date(Date.parse(date + 'T12:00:00Z') - i * 864e5).toISOString().slice(0, 10).replace(/-/g, '');
        const d = await tsFetch('/baseball/match/diary', { date: ymd }, 3600000).catch(() => null);
        if (!d) continue;
        const cand = (d.results || [])
          .filter(x => (x.home_team_id === teamId || x.away_team_id === teamId) && x.id !== mid)
          .filter(x => { const t = x.match_time ? x.match_time * 1000 : 0; return x.status_id === 100 || (t && t < now - 3 * 3600e3); })
          .sort((a, b) => (b.match_time || 0) - (a.match_time || 0));
        for (const x of cand) {
          const b = await tsBox(x.id, 86400000).catch(() => null);
          if (!b) continue;
          const isHome = x.home_team_id === teamId;
          const arr = isHome ? b.players.home : b.players.away;
          if (arr && arr.length) return { arr, gameId: x.id, date: x.match_time ? x.match_time * 1000 : null };
        }
      }
      return null;
    };
    const [hL, aL] = await Promise.all([findLast(m0.home_team_id), findLast(m0.away_team_id)]);
    const homeArr = hL ? hL.arr : [], awayArr = aL ? aL.arr : [];
    const pids = [...new Set([...homeArr, ...awayArr].map(p => p.id))];
    await Promise.all(pids.map(tsName));
    const attach = arr => arr.map(p => {
      const n = TS_PNAME.get(p.id) || {};
      const posCode = p.pos != null ? String(p.pos) : '';
      return Object.assign({}, p, { name: n.name || null, name_ko: koName(p.id, n.name), photo: n.logo || '', position: POS_NAME[posCode] || n.pos || '', pitcher: p.ip != null });
    });
    res.json({
      available: !!(homeArr.length || awayArr.length), predicted: true,
      players: { home: attach(homeArr), away: attach(awayArr) },
      fromDate: { home: hL && hL.date ? new Date(hL.date).toISOString() : null, away: aL && aL.date ? new Date(aL.date).toISOString() : null }
    });
  } catch (e) { res.json({ available: false, error: String(e.message || e) }); }
});
// ⚾ KBO/NPB 선수 최근 경기 기록 — 그 선수 팀의 최근 완료경기들에서 개인 기록 추출
app.get('/api/baseball/playerlog', async (req, res) => {
  const pid = req.query.pid, mid = req.query.match, side = req.query.side, date = req.query.date;
  if (!pid || !mid || !date) return res.json({ error: 'missing params' });
  try {
    const dcur = await tsFetch('/baseball/match/diary', { date: String(date).replace(/-/g, '') }, 60000).catch(() => null);
    const m0 = dcur && (dcur.results || []).find(x => x.id === mid);
    if (!m0) return res.json({ found: false });
    const teamId = side === 'away' ? m0.away_team_id : m0.home_team_id;
    const now = Date.now(); const matches = [];
    for (let i = 0; i < 21 && matches.length < 12; i++) {
      const ymd = new Date(Date.parse(date + 'T12:00:00Z') - i * 864e5).toISOString().slice(0, 10).replace(/-/g, '');
      const d = await tsFetch('/baseball/match/diary', { date: ymd }, 3600000).catch(() => null);
      if (!d) continue;
      const tm = {}; ((d.results_extra || {}).team || []).forEach(t => tm[t.id] = t.name);
      (d.results || []).forEach(x => {
        if (x.home_team_id !== teamId && x.away_team_id !== teamId) return;
        if (x.id === mid) return; // 현재 경기 제외
        const t = x.match_time ? x.match_time * 1000 : 0;
        const finished = x.status_id === 100 || (t && t < now - 3 * 3600e3);
        if (!finished) return;
        const isHome = x.home_team_id === teamId;
        matches.push({ id: x.id, date: t, opp: tm[isHome ? x.away_team_id : x.home_team_id] || '', isHome });
      });
    }
    matches.sort((a, b) => b.date - a.date);
    const games = [];
    for (const mm of matches.slice(0, 10)) {
      const b = await tsBox(mm.id, 86400000).catch(() => null);
      if (!b) continue;
      const arr = mm.isHome ? b.players.home : b.players.away;
      const p = (arr || []).find(x => x.id === pid);
      if (p) games.push({ date: new Date(mm.date).toISOString(), opp: mm.opp, isHome: mm.isHome, stat: p });
    }
    await tsName(pid); const nm = TS_PNAME.get(pid) || {};
    const role = games.some(g => g.stat.ip != null) ? 'pitcher' : 'batter';
    res.json({ found: games.length > 0, name: nm.name || null, name_ko: koName(pid, nm.name), photo: nm.logo || '', role, games });
  } catch (e) { res.json({ error: String(e.message || e) }); }
});
// ⚾ KBO/NPB 양팀 최근 10경기 (승패·상대·스코어) — diary 최종스코어로 계산
app.get('/api/baseball/teamrecent', async (req, res) => {
  const mid = req.query.match, date = req.query.date;
  if (!mid || !date) return res.json({ error: 'missing params' });
  try {
    const dcur = await tsFetch('/baseball/match/diary', { date: String(date).replace(/-/g, '') }, 60000).catch(() => null);
    const m0 = dcur && (dcur.results || []).find(x => x.id === mid);
    if (!m0) return res.json({ found: false });
    const tmCur = {}; ((dcur.results_extra || {}).team || []).forEach(t => tmCur[t.id] = t.name);
    const homeId = m0.home_team_id, awayId = m0.away_team_id;
    const now = Date.now(); const buckets = { [homeId]: [], [awayId]: [] }; const h2h = [];
    for (let i = 0; i < 160; i++) {   // 이전 시즌까지(최소 5경기 보장). 두 팀 충분하면 조기 종료.
      if (buckets[homeId].length >= 10 && buckets[awayId].length >= 10) break;
      const ymd = new Date(Date.parse(date + 'T12:00:00Z') - i * 864e5).toISOString().slice(0, 10).replace(/-/g, '');
      const d = await tsFetch('/baseball/match/diary', { date: ymd }, 3600000).catch(() => null);
      if (!d) continue;
      const tm = {}; ((d.results_extra || {}).team || []).forEach(t => tm[t.id] = t.name);
      (d.results || []).forEach(x => {
        if (x.id === mid) return;
        const t = x.match_time ? x.match_time * 1000 : 0;
        const finished = x.status_id === 100 || (t && t < now - 3 * 3600e3);
        if (!finished) return;
        const ft = (x.scores || {}).ft; if (!ft) return;
        [homeId, awayId].forEach(teamId => {
          if (x.home_team_id !== teamId && x.away_team_id !== teamId) return;
          if (buckets[teamId].length >= 10) return;
          const isHome = x.home_team_id === teamId;
          const my = tsNum(ft[isHome ? 0 : 1]), op = tsNum(ft[isHome ? 1 : 0]);
          if (my == null || op == null) return;
          buckets[teamId].push({ date: t, opp: tm[isHome ? x.away_team_id : x.home_team_id] || '', ts: my, os: op, win: my > op, draw: my === op, isHome });
        });
        // 🆚 두 팀 맞대결(H2H)
        const ids = [x.home_team_id, x.away_team_id];
        if (h2h.length < 10 && ids.includes(homeId) && ids.includes(awayId)) {
          const hs = tsNum(ft[0]), as = tsNum(ft[1]);
          if (hs != null && as != null) h2h.push({ date: t, homeId: x.home_team_id, awayId: x.away_team_id, hName: tm[x.home_team_id] || '', aName: tm[x.away_team_id] || '', hs, as });
        }
      });
    }
    const sortTake = arr => arr.sort((a, b) => b.date - a.date).slice(0, 10);
    res.json({ found: true, home: { name: tmCur[homeId] || '', games: sortTake(buckets[homeId]) }, away: { name: tmCur[awayId] || '', games: sortTake(buckets[awayId]) }, h2h: sortTake(h2h) });
  } catch (e) { res.json({ error: String(e.message || e) }); }
});
// 연결 확인용 (원본 응답 전체 노출 — 에러 메시지 확인)
app.get('/api/thesports/status', async (req, res) => {
  const sport = req.query.sport || 'baseball';
  const date = (req.query.date || new Date().toISOString().slice(0, 10)).replace(/-/g, '');
  try {
    const d = await tsFetch(`/${sport}/match/diary`, { date }, 3000);
    res.json({ on: TS_ON, sport, code: d && d.code, count: (d && d.results || []).length, resp: d });
  } catch (e) { res.json({ on: TS_ON, sport, error: String(e.message || e) }); }
});
// 라인업 구축 타당성 종합 프로브 — 팀id 매칭 + 선수이름 소스 확인
app.get('/api/thesports/histprobe', async (req, res) => {
  try {
    const ymd = (req.query.date || new Date(Date.now() - 864e5).toISOString().slice(0, 10)).replace(/-/g, '');
    const d = await tsFetch('/baseball/match/diary', { date: ymd }, 3000);
    const ex = d.results_extra || {}; const lg = {}, tm = {};
    (ex.unique_tournament || []).forEach(u => lg[u.id] = u.name);
    (ex.team || []).forEach(t => tm[t.id] = t.name);
    const TSTAT = { 601: 'H', 602: 'E', 605: 'HR', 606: 'RBI', 608: 'BB', 609: 'K', 611: 'AB', 612: 'AVG', 677: 'R' };
    const PSTAT = { 613: 'pos', 614: 'AB', 615: 'R', 616: 'H', 617: 'RBI', 618: 'AVG', 621: 'HR', 650: 'K', 651: 'BB', 634: 'IP', 635: 'pH', 636: 'ER', 637: 'pBB', 638: 'pK', 639: 'ERA' };
    const dec = (arr, map) => { const o = {}; (arr || []).forEach(p => { if (map[p[0]] != null) o[map[p[0]]] = p[1]; }); return o; };
    const kn = (d.results || []).filter(m => /KBO|NPB|CPBL|Korea|Nippon|Japan|일본|한국|대만|Taiwan|Chinese Professional/i.test(lg[m.unique_tournament_id] || ''));
    const out = { date: ymd, knGames: kn.length, matches: [], nameLookup: {} };
    let firstPids = [];
    for (const m of kn.slice(0, 3)) {
      const row = { id: m.id, league: lg[m.unique_tournament_id], home: tm[m.home_team_id], away: tm[m.away_team_id], status: m.status_id };
      try {
        const h = await tsFetch('/baseball/match/live/history', { uuid: m.id }, 4000);
        const r = h.results || {};
        // 팀 통계 decode: stats = [[type, [[code,home,away],...]]]
        const full = (r.stats || []).find(s => s[0] === 0);
        if (full) { const ts = { home: {}, away: {} }; (full[1] || []).forEach(c => { const k = TSTAT[c[0]]; if (k) { ts.home[k] = c[1]; ts.away[k] = c[2]; } }); row.teamStats = ts; }
        row.playersHome = (r.players && r.players.home || []).length;
        row.playersAway = (r.players && r.players.away || []).length;
        const ph = (r.players && r.players.home) || [];
        row.playerSample = ph.slice(0, 3).map(p => ({ id: p.id, stat: dec(p.stats, PSTAT) }));
        firstPids.push(...ph.slice(0, 4).map(p => p.id));
      } catch (e) { row.histErr = String(e.message || e); }
      out.matches.push(row);
    }
    // 선수 이름/사진 resolve
    for (const pid of [...new Set(firstPids)].slice(0, 4)) {
      try { const r = await tsFetch('/baseball/player/list', { uuid: pid }, 4000); const p = (r.results || [])[0]; out.nameLookup[pid] = p ? { name: p.name, logo: p.logo, position: p.position } : { empty: true, code: r.code }; }
      catch (e) { out.nameLookup[pid] = { error: String(e.message || e) }; }
    }
    res.json(out);
  } catch (e) { res.json({ error: String(e.message || e) }); }
});
app.get('/api/thesports/lineupbuild', async (req, res) => {
  try {
    const ymd = (req.query.date || new Date().toISOString().slice(0, 10)).replace(/-/g, '');
    const d = await tsFetch('/baseball/match/diary', { date: ymd }, 3000);
    const ex = d.results_extra || {}; const lg = {}, tm = {};
    (ex.unique_tournament || []).forEach(u => lg[u.id] = u.name);
    (ex.team || []).forEach(t => tm[t.id] = t.name);
    // KBO·NPB 경기만 골라 홈/원정 팀 전수 스캔
    const kn = (d.results || []).filter(m => /KBO|NPB|CPBL|Korea|Nippon|Japan|일본|한국|대만|Taiwan|Chinese Professional/i.test(lg[m.unique_tournament_id] || ''));
    const seen = new Set(); const teamRows = [];
    for (const m of kn) {
      for (const side of ['home_team_id', 'away_team_id']) {
        const tid = m[side]; if (!tid || seen.has(tid)) continue; seen.add(tid);
        const row = { league: lg[m.unique_tournament_id], team_uuid: tid, diaryName: tm[tid] || null };
        // 팀 로스터
        try { const r = await tsFetch('/baseball/team/squad/list', { uuid: tid }, 4000); const sq = (r.results || [])[0]; row.squadCount = sq && sq.squad ? sq.squad.length : 0; row.squadSample = sq && sq.squad ? sq.squad.slice(0, 2) : null; }
        catch (e) { row.squadErr = String(e.message || e); }
        // 팀 이름
        try { const r = await tsFetch('/baseball/team/list', { uuid: tid }, 4000); const t = (r.results || [])[0]; row.teamListName = t ? (t.name || t.short_name) : null; row.teamListErr = t ? null : (r.code === 0 ? 'empty' : r.code); }
        catch (e) { row.teamListErr = String(e.message || e); }
        teamRows.push(row);
        if (teamRows.length >= 12) break;
      }
      if (teamRows.length >= 12) break;
    }
    // 시즌 통계(BB) — 각 리그 대표 season_id 로 확인
    const stats = {}; const seasons = [...new Set(kn.map(m => m.season_id).filter(Boolean))].slice(0, 3);
    for (const sid of seasons) {
      for (const p of ['/baseball/season/team/stats/detail', '/baseball/season/player/stats/detail']) {
        try { const r = await tsFetch(p, { uuid: sid }, 4000); stats[p + ' @' + sid] = { code: r.code, total: r.query && r.query.total, count: (r.results || []).length, sample: (r.results || [])[0] || null }; }
        catch (e) { stats[p + ' @' + sid] = { error: String(e.message || e) }; }
      }
    }
    // 선수 이름 소스 확인 (roster 에서 첫 player_id 뽑아)
    let playerSample = null; const firstPid = teamRows.map(r => r.squadSample && r.squadSample[0] && r.squadSample[0].player_id).find(Boolean);
    if (firstPid) { try { const r = await tsFetch('/baseball/player/list', { uuid: firstPid }, 4000); playerSample = (r.results || [])[0] || null; } catch (e) { playerSample = { error: String(e.message || e) }; } }
    res.json({ date: ymd, knGames: kn.length, teamRows, stats, playerSample });
  } catch (e) { res.json({ error: String(e.message || e) }); }
});
// KBO 선수 전수 수집 (id + 영문명) — 한글 매핑 구축용. 최근 N일 경기 스캔
app.get('/api/thesports/kboplayers', async (req, res) => {
  try {
    const days = Math.min(parseInt(req.query.days || '7', 10), 14);
    const pids = new Set(); const teamOf = {};
    for (let i = 0; i < days; i++) {
      const ymd = new Date(Date.now() - i * 864e5).toISOString().slice(0, 10).replace(/-/g, '');
      const d = await tsFetch('/baseball/match/diary', { date: ymd }, 3600000).catch(() => null);
      if (!d) continue;
      const ex = d.results_extra || {}; const lg = {}, tm = {};
      (ex.unique_tournament || []).forEach(u => lg[u.id] = u.name);
      (ex.team || []).forEach(t => tm[t.id] = t.name);
      const kbo = (d.results || []).filter(m => /KBO|Korea/i.test(lg[m.unique_tournament_id] || ''));
      for (const m of kbo) {
        const b = await tsBox(m.id, 3600000).catch(() => null);
        if (!b) continue;
        b.players.home.forEach(p => { pids.add(p.id); teamOf[p.id] = tm[m.home_team_id] || ''; });
        b.players.away.forEach(p => { pids.add(p.id); teamOf[p.id] = tm[m.away_team_id] || ''; });
      }
    }
    const ids = [...pids];
    await Promise.all(ids.map(tsName));
    const out = ids.map(id => { const n = TS_PNAME.get(id) || {}; return { id, name: n.name || null, team: teamOf[id] || '' }; }).filter(x => x.name);
    out.sort((a, b) => (a.team + a.name).localeCompare(b.team + b.name));
    res.json({ count: out.length, players: out });
  } catch (e) { res.json({ error: String(e.message || e) }); }
});
// 진행중 경기 실시간 선수/통계 유무 확인 — detail_live 검사
app.get('/api/thesports/liveprobe', async (req, res) => {
  try {
    const lv = await tsFetch('/baseball/match/detail_live', {}, 3000);
    const rows = (lv.results || []).slice(0, 8).map(m => {
      const b = tsDecodeBox(m);
      return { id: Array.isArray(m.score) ? m.score[0] : m.id, status: Array.isArray(m.score) ? m.score[1] : null, teamBB: { home: b.team.home.bb, away: b.team.away.bb }, playersHome: b.players.home.length, playersAway: b.players.away.length, sample: b.players.home[0] || null };
    });
    res.json({ total: (lv.results || []).length, rows });
  } catch (e) { res.json({ error: String(e.message || e) }); }
});
// 원시 응답 확인용 (필드 매핑 점검) — /api/thesports/raw?sport=baseball
app.get('/api/thesports/raw', async (req, res) => {
  const sport = req.query.sport || 'baseball';
  const ymd = (req.query.date || new Date().toISOString().slice(0, 10)).replace(/-/g, '');
  const langParam = req.query.lang ? { lang: String(req.query.lang) } : {};   // 🔎 한글 등 다국어 이름 지원 여부 테스트용
  try {
    const d = await tsFetch(`/${sport}/match/diary`, Object.assign({ date: ymd }, langParam), 3000);
    const lv = await tsFetch(`/${sport}/match/detail_live`, {}, 3000).catch(() => ({}));
    const ex = d.results_extra || {};
    res.json({
      code: d.code, total: d.query && d.query.total,
      allLeagues: (ex.unique_tournament || []).map(u => u.name),
      teamNames: (ex.team || []).slice(0, 8).map(t => t.name),
      diarySample: (d.results || []).slice(0, 1),
      liveSample: (lv.results || []).slice(0, 2)
    });
  } catch (e) { res.json({ error: String(e.message || e) }); }
});

// 경기 목록 생성 (정규화 + MLB 실시간 덮어쓰기) — 라우트/푸시 스케줄러 공용
// ⚽ 축구=API-Sports(유료) · ⚾ MLB계열=StatsAPI · ⚾ KBO/NPB=TheSports(유료)
// ISO 시각 → 특정 타임존의 YYYY-MM-DD (뷰어 로컬 날짜 판정용)
function ymdInTz(iso, tz) {
  try { return new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso)); }
  catch { return String(iso || '').slice(0, 10); }
}
// 팀 닉네임(마지막 유의미 단어) 추출 — 소스별 팀명 표기 차이 흡수용 (예: "Rakuten Gold. Eagles"→"eagles")
function nkLast(name) {
  const toks = String(name || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
  return toks.length ? toks[toks.length - 1] : '';
}
const _lastGoodBB = new Map();   // 야구 간헐적 사라짐 방지용 직전 정상빌드 캐시
const _lastGoodMinor = new Map();   // 배구·농구·하키 등 간헐적 사라짐 방지용 직전 정상빌드 캐시
// 🔌 TheSports 서킷브레이커: 특정 종목이 2회 연속 빈응답이면 TS_CB_COOLDOWN 동안 TheSports 시도를 건너뛰고
//   바로 폴백(API-Sports/Goalserve)로 → "빈응답인데도 매번 6초 시도"하던 지연 제거. 복구되면 자동 재시도.
const _tsFail = new Map(), _tsOpenUntil = new Map();
const TS_CB_FAILS = 2, TS_CB_COOLDOWN = 180000;   // 2회 연속 빈응답 → 3분 차단
function tsCircuitOpen(sport) { const u = _tsOpenUntil.get(sport); return !!(u && Date.now() < u); }
function tsCircuitNote(sport, gotGames) {
  if (gotGames) { _tsFail.set(sport, 0); _tsOpenUntil.delete(sport); return; }
  const n = (_tsFail.get(sport) || 0) + 1; _tsFail.set(sport, n);
  if (n >= TS_CB_FAILS) { _tsOpenUntil.set(sport, Date.now() + TS_CB_COOLDOWN); METRICS.supplier.tsFail++; }
}

// ============================================================
//  🏀 Goalserve 농구 — 라이브 쿼터 + 시계(timer) 제공 (API-Sports 대체)
//  · getfeed 키 기반(IP 잠금 아님). home/d-1/d1 3일치 받아 기기 타임존으로 필터
//  · game 객체 shape를 normAS 농구와 동일하게 맞춤(status/period/timer/setScores/hs/as)
// ============================================================
const GOALSERVE_KEY = (process.env.GOALSERVE_KEY || '063b89c0de9d4078431908df2595d029').trim();
const GSA = (o, k) => { if (!o) return undefined; if (o['@' + k] !== undefined) return o['@' + k]; if (o[k] !== undefined && typeof o[k] !== 'object') return o[k]; return undefined; };
const GSARR = x => Array.isArray(x) ? x : (x ? [x] : []);
function gsBskShort(st) {
  const s = String(st || '').toLowerCase();
  if (/1st q/.test(s)) return 'Q1';
  if (/2nd q/.test(s)) return 'Q2';
  if (/3rd q/.test(s)) return 'Q3';
  if (/4th q/.test(s)) return 'Q4';
  if (/after over time/.test(s)) return 'FT';
  if (/overtime/.test(s)) return 'OT';
  if (/half ?time/.test(s)) return 'HT';
  if (/break/.test(s)) return 'BT';
  if (/not started/.test(s)) return 'NS';
  if (/finished|\bend\b|\bft\b/.test(s)) return 'FT';
  if (/postponed/.test(s)) return 'PST';
  if (/cancel/.test(s)) return 'CANC';
  if (/abandon/.test(s)) return 'ABD';
  if (/suspend|interrupt|delay/.test(s)) return 'SUSP';
  if (/awarded|walk ?over/.test(s)) return 'AWD';
  return (st || '').trim();
}
const GS_LG_ACRONYMS = ['NBA', 'WNBA', 'NBL', 'KBL', 'WKBL', 'NCAA', 'CBA', 'BBL', 'PBA', 'MPBL', 'NBDL', 'ABA', 'KBSL', 'BSL', 'VTB', 'ACB', 'LNB', 'BNXT', 'FIBA', 'EASL', 'U18', 'U19', 'U16', 'W'];
function gsPrettyLeague(name) {
  let s = String(name || '').trim();
  if (!s) return s;
  // 각 단어가 약어면 대문자로 (예: "Nba"→"NBA", "Nbl"→"NBL", "Kbl Basket League"→"KBL Basket League")
  s = s.split(/\s+/).map(w => {
    const up = w.toUpperCase().replace(/[^A-Z0-9]/g, '');
    return GS_LG_ACRONYMS.includes(up) ? w.toUpperCase() : w;
  }).join(' ');
  return s;
}
function gsIso(d, tm) {   // d="22.11.2023"(UTC) tm="01:00" → ISO UTC
  if (!d) return null;
  const p = String(d).split('.'); if (p.length < 3) return null;
  const dd = p[0].padStart(2, '0'), mo = p[1].padStart(2, '0'), yy = p[2];
  let hh = '00', mi = '00'; const tp = String(tm || '').split(':');
  if (tp.length >= 2 && /^\d/.test(tp[0])) { hh = tp[0].padStart(2, '0'); mi = tp[1].padStart(2, '0'); }
  return `${yy}-${mo}-${dd}T${hh}:${mi}:00Z`;
}
async function gsBasketballGames(date, tz) {
  tz = canonTz(tz);
  const base = `https://www.goalserve.com/getfeed/${GOALSERVE_KEY}/bsktbl`;
  const feeds = ['d-1', 'home', 'd1'];   // 전날/오늘/다음날(UTC) → 기기 타임존 날짜로 필터
  const out = []; const seen = new Set();
  const numOrNull = v => (v === '' || v == null) ? null : (isNaN(+v) ? null : +v);
  for (const f of feeds) {
    let j; try { j = await cachedJSON(`${base}/${f}?json=1`, 9000); } catch { continue; }
    const cats = GSARR(j && j.scores && j.scores.category);
    for (const c of cats) {
      const rawName = GSA(c, 'name') || '';
      // 🚫 e스포츠/시뮬레이션 농구(Ebasketball, GG League, 4x5mins, Cyber 등) 제외 — 실제 경기만
      if (/e-?basketball|\bgg league\b|\b4x5\b|cyber|simulated|esports/i.test(rawName)) continue;
      const country = rawName.includes(':') ? rawName.split(':')[0].trim() : '';
      let league = rawName.includes(':') ? rawName.split(':').slice(1).join(':').trim() : rawName;
      league = gsPrettyLeague(league);
      for (const m of GSARR(c.match)) {
        const id = 'gs' + (GSA(m, 'id') || '');
        if (seen.has(id)) continue;
        const stRaw = GSA(m, 'status') || '';
        const short = gsBskShort(stRaw);
        const lt = m.localteam, at = m.visitorteam || m.awayteam;
        const hsN = numOrNull(GSA(lt, 'totalscore')), asN = numOrNull(GSA(at, 'totalscore'));
        const iso = gsIso(GSA(m, 'date'), GSA(m, 'time'));
        const qn = { Q1: 1, Q2: 2, Q3: 3, Q4: 4, OT: 5 }[short] || null;
        // §3: 미진행 쿼터·OT의 0:0 자동생성 방지 — TheSports 분기와 동일하게 '시작된 기간까지만' 표시.
        //   예정/확인중(비live·비finished)은 쿼터 미표시. 실제 득점이 있는 기간 또는 진행 중 현재 기간까지만.
        const _stNow = asState(short, hsN);
        const _hq = ['q1', 'q2', 'q3', 'q4', 'ot'].map(k => GSA(lt, k));
        const _aq = ['q1', 'q2', 'q3', 'q4', 'ot'].map(k => GSA(at, k));
        let _lastPlayed = 0;
        for (let i = 0; i < _hq.length; i++) { if ((numOrNull(_hq[i]) || 0) > 0 || (numOrNull(_aq[i]) || 0) > 0) _lastPlayed = i + 1; }
        const _showN = (_stNow === 'live' || _stNow === 'finished') ? Math.max(_lastPlayed, (_stNow === 'live' && qn) ? qn : 0) : 0;
        const setScores = [];
        for (let i = 0; i < _showN; i++) { const h = _hq[i], a = _aq[i]; setScores.push({ home: (h != null && h !== '') ? numOrNull(h) : null, away: (a != null && a !== '') ? numOrNull(a) : null }); }
        const tmr = GSA(m, 'timer');
        const htid = GSA(lt, 'id'), atid = GSA(at, 'id');
        const g = {
          id, league, leagueLogo: '', country,
          home: GSA(lt, 'name') || '', homeLogo: '', away: GSA(at, 'name') || '', awayLogo: '',
          homeTid: htid, awayTid: atid,
          hs: hsN, as: asN, status: short, statusLong: stRaw,
          period: qn, timer: (tmr != null && tmr !== '') ? String(tmr) : null,
          livePts: null, setScores: setScores.length ? setScores : null, box: null, curInning: null, inningHalf: null,
          date: iso, state: asState(short, hsN), _src: 'goalserve'
        };
        if (iso && ymdInTz(iso, tz) !== date) continue;   // 기기 타임존 날짜만
        seen.add(id); out.push(g);
      }
    }
  }
  // 🏀 팀 로고 붙이기 — 캐시에 있으면 바로 URL, 없으면 백그라운드로 받아둠(경기 응답은 안 막힘).
  //    로고 API가 '초당 1회' 제한이라 한 번에 많이 부르면 일부가 막힘 → gsTeamLogos가 묶음마다 간격을 둠.
  try {
    const now = Date.now();
    out.forEach(g => {
      const h = g.homeTid && _gsLogoCache.get(String(g.homeTid)); if (h && h.exp > now && (h.b64 || h.url)) g.homeLogo = '/api/gs/logo/' + g.homeTid;
      const a = g.awayTid && _gsLogoCache.get(String(g.awayTid)); if (a && a.exp > now && (a.b64 || a.url)) g.awayLogo = '/api/gs/logo/' + g.awayTid;
    });
    const uncached = [...new Set(out.flatMap(g => [g.homeTid, g.awayTid]).filter(Boolean).map(String))]
      .filter(id => { const h = _gsLogoCache.get(id); return !(h && h.exp > now); });
    if (uncached.length && !_gsLogoFetching) { _gsLogoFetching = true; gsTeamLogos(uncached).catch(() => {}).finally(() => { _gsLogoFetching = false; }); }
  } catch {}
  return out;
}
let _gsLogoFetching = false;

// 🏀 Goalserve 팀 로고 — 팀 ID로 조회. 응답은 [{id, base64}] 형태(PNG base64). URL 형태도 대비해 수용. 장기 캐시.
const _gsLogoCache = new Map();   // id → { b64, url, exp }
const GS_LOGO_TTL = 24 * 3600 * 1000;      // 로고 있으면 24시간 캐시
const GS_LOGO_RETRY = 10 * 60 * 1000;      // 못 찾음/실패는 10분 뒤 재시도
function gsParseLogos(data) {
  const map = {};
  const pid = o => o && (o.id ?? o['@id'] ?? o.team_id ?? o.teamId ?? o.entity_id);
  const pb64 = o => o && (o.base64 ?? o['@base64'] ?? o.img64 ?? o.logo64);
  const purl = o => o && (o.url || o.logo || o.image || o.src || o.path || o['@url']);
  const add = o => { const id = pid(o); if (id == null) return; const b = pb64(o), u = purl(o); if (b) map[String(id)] = { b64: String(b) }; else if (u && typeof u === 'string') map[String(id)] = { url: u }; };
  if (Array.isArray(data)) data.forEach(add);
  else if (data && typeof data === 'object') {
    const arr = data.teams || data.data || data.logos || data.result || data.logotips || (data.scores && data.scores.team);
    if (Array.isArray(arr)) arr.forEach(add);
    else Object.values(data).forEach(v => { if (v && typeof v === 'object') add(v); });
  }
  return map;
}
async function gsTeamLogos(ids) {
  const now = Date.now(); const have = new Set(); const need = [];
  for (const id of ids) { const h = _gsLogoCache.get(id); if (h && h.exp > now) { if (h.b64 || h.url) have.add(String(id)); } else need.push(id); }
  for (let i = 0; i < need.length; i += 50) {
    if (i > 0) await new Promise(r => setTimeout(r, 1200));   // 로고 API '초당 1회' 제한 준수 (묶음 간 간격)
    const chunk = need.slice(i, i + 50);
    try {
      const url = `http://data2.goalserve.com:8084/api/v1/logotips/basketball/teams?k=${GOALSERVE_KEY}&ids=${chunk.join(',')}`;
      const data = await cachedJSON(url, GS_LOGO_TTL);
      const m = gsParseLogos(data);
      chunk.forEach(id => { const e = m[String(id)]; if (e && (e.b64 || e.url)) { _gsLogoCache.set(String(id), { b64: e.b64 || '', url: e.url || '', exp: now + GS_LOGO_TTL }); have.add(String(id)); } else { _gsLogoCache.set(String(id), { b64: '', url: '', exp: now + GS_LOGO_RETRY }); } });
    } catch { chunk.forEach(id => _gsLogoCache.set(String(id), { b64: '', url: '', exp: now + GS_LOGO_RETRY })); }
  }
  return have;
}

// 🏀 TheSports 농구 — 초단위 시계(detail_live) + 쿼터별 점수 + 라인업. (KBL/NBA/NCAA 등 커버)
//   상태코드: 1=예정, 2/4/6/8=1~4쿼터 진행, 3/5/7=쿼터 종료(휴식), 9=연장, 10=종료, 12=취소
const TS_BSK_PER = { 2: 1, 3: 1, 4: 2, 5: 2, 6: 3, 7: 3, 8: 4, 9: 5, 13: 5 };
/* v745: 공급사 일정 오류 ID별 정정(코드 15 전체 규칙 아님). 독일 2.Basketball Bundesliga ProA — 쾰른 구단이 홈구장 일정 충돌로 홈·원정 교환(구단 공지).
   실제: 12/5(독일 현지) 키르히하임 홈 87–65 종료(ts x7lm73t3lxeyr2w, 그대로 둠), 쾰른 홈은 2027-03-15.
   공급사에는 옛 쾰른 홈 항목(n54ql7tp0opyrvy, 12/6 16:00Z, 상태 15)이 남아 한국 12/7 목록에 '예정'으로 보였음.
   → 이 ID가 '옛 시각 그대로·미시작 상태'일 때만 '일정 변경'(abnStatus moved)으로 표시. 원본 시각·상태 코드는 그대로 보존(statusLong 15).
   3월 경기는 만들지 않음(공급사가 새 ID나 같은 ID의 새 시각으로 올리면 그 항목만 표시 → 중복 없음). 공급사가 이 ID의 시각을 바꾸면 정정은 자동 해제. */
const TS_SCHED_FIX = { basketball: { n54ql7tp0opyrvy: { at: Date.parse('2026-12-06T16:00:00Z') / 1000, movedTo: '2027-03-15', realId: 'x7lm73t3lxeyr2w', why: 'home-away-swap' } } };
function tsSchedFix(sport, id, matchTime, st) {
  const f = TS_SCHED_FIX[sport] && TS_SCHED_FIX[sport][id]; if (!f) return null;
  if (Number(matchTime) !== f.at) return null;                                    // 공급사가 시각을 고치면 해제
  if (!(Number(st) === 1 || Number(st) === 15 || Number(st) === 0)) return null;   // 진행·종료 코드가 오면 공급사 값 우선
  return f;
}
function tsBskState(st) { if (st === 1 || st === 15 || st === 0) return 'scheduled'; if (st === 10 || st === 12) return 'finished'; return 'live'; }
function fmtClockSec(sec) { sec = Math.max(0, Math.round(+sec || 0)); const m = Math.floor(sec / 60), s = sec % 60; return m + ':' + (s < 10 ? '0' : '') + s; }
// detail_live.tlive(플레이바이플레이) 파싱 → 이벤트 배열 + 현재기간 팀파울 + 전후반/쿼터 판별
//  이벤트 라인 형식(^ 구분): [기간(0-base), "MM:SS", 팀(1=홈·2=원정), ?, "원정-홈 점수", 설명, ...]
// 이벤트 문자열 1개 파싱. period 는 호출측(바깥 쿼터 인덱스)에서 넘김.
function _tsBskEv(L, period) {
  const s = String(L).split('^');
  const text = s[5] || ''; if (!text) return null;
  const sc = String(s[4] || '').split('-');   // "원정-홈"
  // 시계: "MM:SS"(1분 이상) 또는 "SS.t"(1분 미만 남은 초). MM:SS 로 정규화.
  let raw = String(s[1] || '').trim(), clk = raw;
  if (/^\d{1,2}:\d{2}$/.test(raw)) { clk = raw; }
  else if (/^\d+(\.\d+)?$/.test(raw)) { const sec = Math.min(59, Math.round(parseFloat(raw))); clk = '0:' + (sec < 10 ? '0' : '') + sec; }
  return { period, clock: clk, rawClock: raw, team: +s[2] || 0, away: (sc[0] !== undefined ? +sc[0] : null), home: (sc[1] !== undefined ? +sc[1] : null), text, pids: s[6] || '' };
}
// "End of the Nth Quarter/Half/Period" 경계로 쿼터 번호 산출(평탄 배열 폴백용)
function _tsBskDerivePeriods(evs) {
  let cur = 1;
  for (const e of evs) { e.period = cur; const m = e.text.match(/end of (?:the )?(\d+)(?:st|nd|rd|th)?\s+(quarter|period|half)/i); if (m) cur = parseInt(m[1], 10) + 1; else if (/end of (?:overtime|ot)\b/i.test(e.text)) cur = cur + 1; }
  return evs;
}
function tsBskParseEvents(lv) {
  // ✅ tlive 는 [[1쿼터...],[2쿼터...],...] 중첩 구조 → 바깥 인덱스를 쿼터 번호로 사용(s[0]은 period가 아님).
  const tl = lv && lv.tlive; const evs = [];
  if (Array.isArray(tl) && tl.length && Array.isArray(tl[0])) {
    tl.forEach((q, qi) => { if (Array.isArray(q)) q.forEach(L => { const e = _tsBskEv(L, qi + 1); if (e) evs.push(e); }); });
    return evs;
  }
  // 평탄 배열이면 경계 텍스트로 쿼터 산출
  (Array.isArray(tl) ? tl : []).forEach(L => { const e = _tsBskEv(L, 1); if (e) evs.push(e); });
  return _tsBskDerivePeriods(evs);   // 오래된→최신 순
}
function tsBskLiveInfo(lv) {
  const evs = tsBskParseEvents(lv);
  if (!evs.length) return null;
  // 쿼터/하프 판별: play-by-play 경계 텍스트 기준(임의 시간 해석 금지)
  let sawQuarter = false, sawHalf = false;
  evs.forEach(e => { if (/quarter/i.test(e.text)) sawQuarter = true; if (/\bhalf\b/i.test(e.text) && /(end|start|of the|time)/i.test(e.text)) sawHalf = true; });
  const isHalves = sawHalf && !sawQuarter;
  // 현재 기간 번호: 마지막 "End of the Nth Quarter/Half" → N+1, 연장은 그 뒤로
  const boundRe = /end of the (\d+)(?:st|nd|rd|th)?\s+(quarter|half|period)/i;
  const reg = isHalves ? 2 : 4;
  let curP = null, otCount = 0;
  evs.forEach(e => { const m = e.text.match(boundRe); if (m) curP = parseInt(m[1], 10) + 1; if (/end of (?:overtime|ot)/i.test(e.text)) { otCount++; curP = reg + otCount + 1; } });
  // 현재 기간 팀파울: 기간 경계에서 리셋 후, 팀파울에 포함되는 파울만 팀 필드(1=홈/2=원정)로 집계
  const foulRe = /\b(personal|shooting|loose ball|offensive)\s+foul\b|\bfoul\s+(?:on|by)\b/i;
  const resetRe = /end of the .*\b(quarter|half|period)\b|end of (?:overtime|ot)/i;
  let hf = 0, af = 0;
  evs.forEach(e => { if (resetRe.test(e.text)) { hf = 0; af = 0; return; } if (foulRe.test(e.text)) { if (e.team === 1) hf++; else if (e.team === 2) af++; } });
  return { curP, isHalves, hf, af, events: evs };
}
async function tsBasketballGames(date, tz) {
  tz = canonTz(tz);
  const toYmd = d => String(d).replace(/-/g, '');
  const prev = new Date(Date.parse(date + 'T12:00:00Z') - 864e5).toISOString().slice(0, 10);
  const next = new Date(Date.parse(date + 'T12:00:00Z') + 864e5).toISOString().slice(0, 10);
  const comp = {}, team = {}, out = [], seen = new Set();
  let liveMap = {};
  try { const lv = await tsFetch('/basketball/match/detail_live', {}, 3000); ((lv && lv.results) || []).forEach(r => { const id = r.id || (r.score && r.score[0]); if (id) liveMap[id] = r; }); } catch (e) {}
  // 🚑 3일치 diary를 병렬 조회(순차 시 느린 공급사에서 3배 지연 → 멈춤). 각 호출은 cachedJSON 요청 타임아웃(6s)으로 상한.
  const _diaries = await Promise.all([prev, date, next].map(dt => tsFetch('/basketball/match/diary', { date: toYmd(dt) }, 8000).catch(() => null)));
  for (const d of _diaries) {
    if (!d) continue;
    const ex = (d && d.results_extra) || {};
    (ex.competition || []).forEach(c => { comp[c.id] = { name: c.name, logo: c.logo || '' }; });
    (ex.team || []).forEach(t => { team[t.id] = { name: t.name, logo: t.logo || '' }; });
    for (const m of (d && d.results) || []) {
      const id = m.id; if (!id || seen.has(id)) continue;
      const iso = m.match_time ? new Date(m.match_time * 1000).toISOString() : null;
      if (iso && ymdInTz(iso, tz) !== date) continue;
      seen.add(id);
      const hc = comp[m.competition_id] || {}, ht = team[m.home_team_id] || {}, at = team[m.away_team_id] || {};
      let st = m.status_id;
      let hsArr = m.home_scores || [], asArr = m.away_scores || [];
      // 총점 = 쿼터별 합. 쿼터 점수 배열이 '아예 없으면' 미수신(null) — 빈 배열 reduce가 0을 만들어 '실제 0:0'처럼 보이던 문제 방지.
      const _sumArr = arr => (arr && arr.length) ? arr.reduce((a, b) => a + (+b || 0), 0) : null;
      let hs = _sumArr(hsArr), as = _sumArr(asArr);
      let timerSec = null, timerRun = 0, timerUpd = 0;
      const lv = liveMap[id];
      if (lv) {
        if (lv.score) { if (lv.score[1] != null) st = lv.score[1]; const hq = lv.score[3] || [], aq = lv.score[4] || []; if (hq.length) { hsArr = hq; asArr = aq; hs = _sumArr(hq); as = _sumArr(aq); } }
        if (lv.timer) { timerRun = lv.timer[0]; timerUpd = lv.timer[2]; timerSec = lv.timer[3]; }
      }
      /* v725 (3차 03): 공식 농구 상태표(docs.thesports.com/basketball/status-code/match-status, 12/4 확인)에서 9=Overtime, 13=Extension(延期·연기)으로 서로 다른 코드.
         종전 TS_BSK_PER[13]=5(연장)·tsBskState(13)='live' → 볼리비아 3경기가 진행 중·OT1로 남음(같은 ID의 TheSports 트래커는 '연기' 표시, 12/4 운영 확인).
         코드 13만으로 단정하지 않고, 같은 ID의 최신 응답에 득점(쿼터 점수 합)과 시계 진행이 모두 없을 때만 '연기'로 판정 → 진행 중 목록·집계 제외, 상세·전체·관심은 연기 표시.
         이후 응답이 진행 코드(2~9)로 바뀌면 그 갱신부터 원래대로 진행 중 표시(복원). 득점·시계가 있는 13은 기존 처리 그대로(판정 보류). */
      const _pst13 = Number(st) === 13 && !((+hs || 0) > 0 || (+as || 0) > 0) && !timerRun;
      const _bst = _pst13 ? 'scheduled' : tsBskState(st);
      const _mv = (typeof tsSchedFix === 'function') ? tsSchedFix('basketball', id, m.match_time, st) : null;   // v745: 쾰른 홈·원정 교환 정정
      // 진행 경기: detail_live 의 tlive(플레이바이플레이)로 현재기간·전후반/쿼터·현재기간 팀파울을 산출(추가 호출 없음)
      const info = (lv && _bst === 'live') ? tsBskLiveInfo(lv) : null;
      const statePer = _pst13 ? null : (TS_BSK_PER[st] || null);            // status_id → 현재 기간(가장 신뢰, 쿼터제 기준)
      const isHalves = info ? info.isHalves : false;
      // 기간 번호: 쿼터제는 status_id 우선, 하프제(대학 등)는 play-by-play 경계 우선
      const curPeriod = isHalves ? (info && info.curP != null ? info.curP : statePer) : (statePer || (info && info.curP != null ? info.curP : null));
      // 시작된 기간까지만 쿼터표시(미시작 기간의 0:0 제거). curPeriod 모르면 '득점 있는 마지막 기간'까지.
      let lastPlayed = 0;
      for (let i = 0; i < Math.max(hsArr.length, asArr.length); i++) { if ((+hsArr[i] || 0) > 0 || (+asArr[i] || 0) > 0) lastPlayed = i + 1; }
      const showN = Math.max(lastPlayed, (_bst === 'live' && curPeriod) ? curPeriod : 0);
      const setScores = [];
      // 쿼터 점수: 값이 명시돼 있으면(0 포함) 그대로, 누락(undefined/빈칸)은 null(대시). 0으로 날조하지 않음.
      for (let i = 0; i < showN; i++) { const h = hsArr[i], a = asArr[i]; setScores.push({ home: (h != null && h !== '') ? +h : null, away: (a != null && a !== '') ? +a : null }); }
      // 🏀 총점은 '필드 존재 여부'로만 판별: 쿼터 배열이 아예 없으면(빈 배열/null) 미수신(null→대시), 있으면 합(명시된 실제 0 보존).
      //   ⚠️ 쿼터·연장·0:0이라는 '이유만으로' 미수신 처리하지 않음(실제 0 훼손 금지). 공식 총점 필드가 별도로 있으면 그 값을 우선 유지.
      const periodLabel = curPeriod ? (isHalves ? (curPeriod <= 2 ? 'H' + curPeriod : 'OT' + (curPeriod - 2)) : (curPeriod <= 4 ? 'Q' + curPeriod : 'OT' + (curPeriod - 4))) : '';
      // 팀파울: play-by-play가 '현재 기간'까지 도달했을 때만 신뢰(더스포츠 NBA tlive가 점수보다 지연될 수 있어, 지연 시 0으로 단정하지 않고 null)
      let foulsOk = false;
      if (info) { if (isHalves) foulsOk = info.curP != null; else foulsOk = (info.curP != null && (statePer ? info.curP >= statePer : true)); }
      out.push({
        id: 'ts' + id, tsid: id, league: tsLeagueDisplay('basketball', hc.name) || 'Basketball', leagueOrig: hc.name || '', leagueLogo: hc.logo || '', country: '', leagueId: m.competition_id || '', seasonId: m.season_id || '',
        home: ht.name || '', homeLogo: ht.logo || '', away: at.name || '', awayLogo: at.logo || '',
        homeTid: m.home_team_id, awayTid: m.away_team_id,
        hs, as, status: periodLabel, statusLong: String(st),
        period: curPeriod, periodLabel, isHalves,
        homeFouls: foulsOk ? info.hf : null, awayFouls: foulsOk ? info.af : null,   // 현재 기간 팀파울(확인 가능할 때만, 아니면 null=미표시)
        timer: (timerSec != null && _bst === 'live') ? fmtClockSec(timerSec) : null,
        timerSec: (_bst === 'live') ? timerSec : null, timerRun, timerUpd,
        livePts: null, setScores: setScores.length ? setScores : null, box: null, curInning: null, inningHalf: null,
        date: iso, state: _bst, abnStatus: _mv ? 'moved' : (_pst13 ? 'postponed' : null), _src: 'thesports',
        ...(_mv ? { movedTo: _mv.movedTo, movedWhy: _mv.why, movedRealId: 'ts' + _mv.realId } : {})
      });
    }
  }
  return out;
}
// ============================================================================
// 🏒 아이스하키 (TheSports ice_hockey) — 리스트/라이브/상세
//   status_id 스킴 불확실성 회피: detail_live 진행여부 + status_id + 경기시각으로 상태 판정.
//   scores: {ft:[h,a], p1,p2,p3,(ot)}  / detail_live: score[3]=scores, timer=[run,period,upd_ts,cap]
// ============================================================================
// v672: 운영 7일 실측 — 100(정규 종료 903건)·105(연장 종료 115건, 연장 줄 있음)·110(승부치기 종료 81건)만 '결과 있는 종료'.
//   14·16은 점수·피리어드 없이 내려옴(공급사 정의 문서 미확보) → 종료(0:0)로 보이지 않게 '경기 미진행(연기·취소 계열)'로 분리.
const TS_HKY_FIN = new Set([100, 105, 110]);
const TS_HKY_LIVE = new Set([30, 31, 32, 331, 332, 6, 10, 8, 13]);   // v684 공식: 피리어드·휴식·연장 대기/진행·승부샷 대기/진행
// v680b: 공식 문서 확인(docs.thesports.com/ice-hockey/status-code/match-status): 0 ABNORMAL(숨김 권장)·14 POSTPONED·15 DELAYED·16 CANCELED·17 INTERRUPTED·19 Cut in half·99 TBD.
//   종전 집합 {11..16}은 추정치였고 13=PENALTY_SHOOTING(진행 중)·11·12(미정의)가 섞여 있었음 → 공식 코드로 교체.
const TS_HKY_NOPLAY = new Set([0, 14, 15, 16, 17, 19, 99]);   // 결과 없는(전적 제외) 상태
/* v740 (12/7 하키 몰수승): 공식 문서 표에 없는 상태 27 — 운영 실측 2경기(12/4 Cracovia–STS Sanok 1:0, 12/6 MMKS Podhale–STS Sanok 1:0) 모두
   피리어드 점수·사건 없이 1:0, 공급사 트래커 안내 '选手2违约，选手1获胜'(원정 기권, 홈 승). 실시간 피드(detail_live)에 남아 있어 '1P 19:48' 진행 중으로 보였음.
   → 상태 27 + 승패가 갈린 점수 + 피리어드 점수 없음일 때만 '몰수승 종료'(endNote 'FF')로 확정. 그 외 27은 기존 판정 그대로. */
const TS_HKY_FORFEIT = new Set([27]);
const TS_HKY_STLBL = { 0: 'ABN', 14: 'PST', 15: 'DELAYED', 16: 'CANC', 17: 'INT', 19: 'ABD', 99: 'TBD' };
function tsHkyState(st, inLive, m) {
  const now = Math.floor(Date.now() / 1000);
  st = (st == null ? st : Number(st));
  /* v684: 공식 종료 코드는 100·105·110뿐. 종전 '100 이상이면 종료' 판정은 331·332(피리어드 휴식)를 종료로 오판 → 진행 중 경기가 '종료 1:0' 표시 */
  if (st != null && TS_HKY_FIN.has(st)) return 'finished';
  if (inLive || (st != null && TS_HKY_LIVE.has(st))) return 'live';
  /* v694 (6차 R09): 공식 14=POSTPONED·15=DELAYED·99=TBD 는 경기 미진행 — 지난 시각·ft[0,0] 이 있어도 '종료'로 분류하지 않음(종전: hasFt 로 종료 승격 → 점수 없는 종료) */
  if (st === 14 || st === 15 || st === 99) return 'scheduled';
  if (st === 1 || st === 0 || st == null) {
    if (m && m.match_time && m.match_time > now - 3600) return 'scheduled';
  }
  if (m && m.match_time && m.match_time > now) return 'scheduled';
  const hasFt = m && m.scores && m.scores.ft && m.scores.ft[0] != null;
  if (hasFt && m && m.match_time && m.match_time < now - 2 * 3600) return 'finished';
  return hasFt ? 'finished' : 'scheduled';
}
function hkySetScores(scores) {
  if (!scores) return null;
  const out = [];
  for (let i = 1; i <= 7; i++) { const k = 'p' + i; if (scores[k]) out.push({ home: (+scores[k][0] || 0), away: (+scores[k][1] || 0) }); }
  // v668: TheSports scores.ot = '연장 포함 누적 점수'(정규 2-2 → ot 2-3). 연장 줄에는 연장 득점만(= ot - ft) 표시.
  if (scores.ot) { const ft = scores.ft || [0, 0]; out.push({ home: Math.max(0, (+scores.ot[0] || 0) - (+ft[0] || 0)), away: Math.max(0, (+scores.ot[1] || 0) - (+ft[1] || 0)), ot: true }); }
  return out.length ? out : null;
}
// v668: 하키 최종 점수 = 연장 누적(ot) 우선, 승부치기(ap)는 승자 +1(NHL 표기). endNote 'OT'/'SO'.
function hkyFinal(scores) {
  if (!scores) return { hs: null, as: null, endNote: '' };
  const base = (scores.ot && scores.ot[0] != null) ? scores.ot : scores.ft;
  if (!base) return { hs: null, as: null, endNote: '' };
  let hs = +base[0] || 0, as = +base[1] || 0, note = (scores.ot && scores.ot[0] != null && (+scores.ot[0] !== +(scores.ft || [])[0] || +scores.ot[1] !== +(scores.ft || [])[1] || hs === as)) ? 'OT' : '';
  if (scores.ap && (+scores.ap[0] || +scores.ap[1]) && +scores.ap[0] !== +scores.ap[1] && hs === as) { if (+scores.ap[0] > +scores.ap[1]) hs++; else as++; note = 'SO'; }
  return { hs, as, endNote: note };
}
async function tsHockeyGames(date, tz) {
  tz = canonTz(tz);
  const toYmd = d => String(d).replace(/-/g, '');
  const prev = new Date(Date.parse(date + 'T12:00:00Z') - 864e5).toISOString().slice(0, 10);
  const next = new Date(Date.parse(date + 'T12:00:00Z') + 864e5).toISOString().slice(0, 10);
  const comp = {}, team = {}, out = [], seen = new Set();
  let liveMap = {};
  try { const lv = await tsFetch('/ice_hockey/match/detail_live', {}, 3000); ((lv && lv.results) || []).forEach(r => { const id = r.id || (r.score && r.score[0]); if (id) liveMap[id] = r; }); } catch (e) {}
  const _diaries = await Promise.all([prev, date, next].map(dt => tsFetch('/ice_hockey/match/diary', { date: toYmd(dt) }, 8000).catch(() => null)));
  for (const d of _diaries) {
    if (!d) continue;
    const ex = (d && d.results_extra) || {};
    (ex.competition || []).forEach(c => { comp[c.id] = { name: c.name, logo: c.logo || '', country: (c.country || '') }; });
    (ex.unique_tournament || []).forEach(c => { if (!comp[c.id]) comp[c.id] = { name: c.name, logo: c.logo || '', country: (c.country || '') }; });
    (ex.team || []).forEach(t => { team[t.id] = { name: t.name, logo: t.logo || '' }; });
    for (const m of (d && d.results) || []) {
      const id = m.id; if (!id || seen.has(id)) continue;
      const iso = m.match_time ? new Date(m.match_time * 1000).toISOString() : null;
      if (iso && ymdInTz(iso, tz) !== date) continue;
      seen.add(id);
      const cid = m.competition_id || m.unique_tournament_id;
      const hc = comp[cid] || {}, ht = team[m.home_team_id] || {}, at = team[m.away_team_id] || {};
      const lv = liveMap[id];
      const inLive = !!lv;
      const _stL = (lv && lv.score && lv.score[1] != null) ? +lv.score[1] : null;   // v668: 실시간 응답의 종료 상태가 일정표보다 최신이면 우선
      if (Number(m.status_id) === 0 && !inLive) continue;   // v680b: 공식 0=ABNORMAL(Suggest Hiding) → 목록에서 숨김
      let state = tsHkyState((_stL != null && TS_HKY_FIN.has(_stL)) ? _stL : m.status_id, inLive, m);
      if (!inLive && (Number(m.status_id) === 15 || Number(m.status_id) === 99)) state = 'scheduled';   // v680b: 15 DELAYED·99 TBD는 미종료(예정 취급)
      let scores = m.scores || null;
      let period = null, timerSec = null, timerRun = 0, timerUpd = 0;
      if (lv) {
        if (lv.score && lv.score[3]) scores = lv.score[3];
        if (lv.timer) { timerRun = lv.timer[0] || 0; timerUpd = lv.timer[2] || 0; const cap = (lv.timer[3] != null ? +lv.timer[3] : 1200); const el = (timerRun && timerUpd) ? Math.max(0, Math.floor(Date.now() / 1000) - timerUpd) : 0; timerSec = Math.max(0, cap - el); }
        /* v740 (공식 문서 ice-hockey real-time-data LiveTimer 재확인): timer = [초 진행 여부(1/0), 카운트다운 여부(1/0), 갱신 시각, 현재 피리어드 남은 초].
           종전엔 ① timer[1](카운트다운 여부, 늘 1)을 피리어드로 써서 상태코드 미매핑 경기가 '1P'로, ② 시계가 멈춘(0) 경기도 경과시간을 빼서 서버 응답마다 줄어듦
           → 몰수승 경기(상태 27, 시계 정지)가 '1P 19:48→18:57→17:31'로 흐르는 것처럼 보였음. 멈춘 시계는 남은 초 그대로, 피리어드는 공식 상태코드로만. */
      }
      const _fin = hkyFinal(scores); let hs = _fin.hs, as = _fin.as;
      const setScores = hkySetScores(scores);
      const _stN = (_stL != null && !isNaN(_stL)) ? _stL : Number(m.status_id);   /* v685: 실시간 피드 상태(score[1])가 일정표보다 최신 */
      { const _PER = { 30: 1, 31: 2, 32: 3, 331: 1, 332: 2, 6: 4, 10: 4, 8: 5, 13: 5 }; if (_PER[_stN]) period = _PER[_stN]; }   /* v685: 피리어드는 공식 상태코드로 — 종전 timer[1](피리어드 아님)을 써서 2P 경기가 '1P'로 표시 */
      const _noPlay = !setScores || setScores.every(p => !p.home && !p.away);
      /* v742 (12/7 최종 ① 하키 종료·몰수 판정): 결과는 공급사가 명시한 값으로만 확정.
         - 종료: 공식 종료 코드(100·105·110) 또는 실시간 기록의 공식 종료 표지(사건 type 1, extra 100 정규·105 연장·110 승부치기).
         - 몰수승: 공급사 경기 설명(description)에 기권·몰수가 적혀 있을 때만(코드 27·무득점·시각 경과·피리어드 점수로 추정하지 않음 — v740·v741 추정 규칙 제거).
         - 실시간 목록(detail_live)에 남아 있어도 공식 진행 코드(피리어드·휴식·연장·승부치기)가 아니면 '진행 중'으로 두지 않음.
           원인 — 운영 12/7 11:49Z 수라함마르–윙스 알란다(ts318q6wb1l85omo9): 공급사 상태 19(중단, 공급사 트래커도 '중단됨'), 3:1·피리어드 1-0/1-0/1-1,
           실시간 목록에 남아 있어 서버가 진행 중(시계 20:00)으로 판정 → 라이브·상세에 진행 중. 공식 종료 표지는 이 응답에서 확인되지 않음. */
      const _endMk = (lv && Array.isArray(lv.incidents)) ? (lv.incidents.filter(ic => ic && Number(ic.type) === 1 && [100, 105, 110].indexOf(Number(ic.extra)) >= 0).map(ic => Number(ic.extra)).pop() || null) : null;
      const _desc = String(m.description || '').trim();
      const _ffTxt = /违约|弃权|walk\s*-?\s*over|forfeit|不战|기권|몰수|awarded/i.test(_desc);
      let _abn = null;
      if (_endMk) { state = 'finished'; }
      else if (inLive && !TS_HKY_LIVE.has(_stN) && !TS_HKY_FIN.has(_stN)) {
        if (_stN === 1 || _stN === 15 || _stN === 99) state = 'scheduled';
        else { state = (hs != null) ? 'finished' : 'scheduled'; _abn = TS_HKY_NOPLAY.has(_stN) ? ({ 0: 'unknown', 14: 'postponed', 16: 'canceled', 17: 'interrupted', 19: 'halved' })[_stN] : 'unknown'; }
      }
      if (!_endMk && state === 'finished' && !TS_HKY_FIN.has(_stN) && !TS_HKY_NOPLAY.has(_stN) && !TS_HKY_LIVE.has(_stN) && _stN !== 1) _abn = _abn || 'unknown';   // 문서에 없는 코드(예: 27)로 끝난 경기 → '경기 상태 확인 중'(점수만 표시, 결과 확정 안 함)
      const _ff = _ffTxt && hs != null && as != null && hs !== as;
      /* v744: 공급사 경기 설명이 '협회 결정'(Decision by association)이면 그 설명대로 '협회 결정' 결과로 확정(몰수로 바꾸지 않음).
         운영 12/7 포드할레–사노크(ts2y8m43be1npzrl0): 상태 27, 1:0, 설명 "Decision by association" → v743 '경기 상태 확인 중'. */
      const _ad = !_ff && /decision (by|of) (the )?(association|federation|league|union)|association('s)? decision|협회 결정|协会(决定|裁定)|联合会(决定|裁定)/i.test(_desc) && hs != null && as != null;
      if (_ad) { state = 'finished'; _abn = null; }
      const _ffWin = !_ff ? undefined : (/选手2违约|选手1获胜|away (team )?forfeit/i.test(_desc) ? 'home' : (/选手1违约|选手2获胜|home (team )?forfeit/i.test(_desc) ? 'away' : (hs > as ? 'home' : 'away')));
      if (_ff) { state = 'finished'; _abn = null; }
      if (state !== 'live') { period = null; timerSec = null; timerRun = 0; }
      const deadNoPlay = !inLive && _noPlay && ((TS_HKY_NOPLAY.has(_stN) && _stN !== 15 && _stN !== 99) || (_stN === 1 && state === 'finished'));
      if (deadNoPlay) { hs = null; as = null; }   // 미진행 경기에 0:0 '종료' 표기 금지
      const _HKY_STP = { 30: 'P1', 31: 'P2', 32: 'P3', 331: 'BRK1', 332: 'BRK2', 6: 'OT', 10: 'OT', 8: 'SO', 13: 'SO' };   /* v684: 실시간 피드에 없을 때 공식 상태코드로 라벨 */
      const periodLabel = state !== 'live' ? '' : (_HKY_STP[_stN] && (!period || _stN === 331 || _stN === 332) ? _HKY_STP[_stN] : (period ? (period <= 3 ? 'P' + period : (period === 4 ? 'OT' : 'SO')) : ''));
      out.push({
        id: 'ts' + id, tsid: id, sport: 'hockey',
        league: hc.name || 'Ice Hockey', leagueOrig: hc.name || '', leagueLogo: hc.logo || '', country: hc.country || '',
        home: ht.name || '', homeLogo: ht.logo || '', away: at.name || '', awayLogo: at.logo || '',
        homeTid: m.home_team_id, awayTid: m.away_team_id,
        hs, as, status: deadNoPlay ? (TS_HKY_STLBL[_stN] || 'PST') : periodLabel, statusLong: String(m.status_id), noPlay: deadNoPlay || undefined, period, periodLabel,
        abnStatus: _abn ? _abn : (!inLive && TS_HKY_NOPLAY.has(_stN) && _stN !== 0) ? ({ 14: 'postponed', 15: 'delayed', 16: 'canceled', 17: 'interrupted', 19: 'halved', 99: 'tbd' })[_stN] : null,   // v694: 공식 비정상 상태를 화면 라벨용으로 전달
        timer: (timerSec != null && state === 'live') ? fmtClockSec(timerSec) : null,
        // v692 (4차 D-2): timerSec 는 이미 '서버 계산 시각' 기준 남은 초 → 클라이언트 보간 기준시각도 같은 시각이어야 함(원 timer[2] 기준이면 경과가 두 번 빠짐).
        timerSec: state === 'live' ? timerSec : null, timerRun, timerUpd: (timerSec != null && timerUpd) ? Math.floor(Date.now() / 1000) : timerUpd, timerSrcUpd: timerUpd,
        setScores, endNote: state === 'finished' ? (_ff ? 'FF' : _ad ? 'AD' : (_endMk === 105 ? 'OT' : (_endMk === 110 ? 'SO' : _fin.endNote))) : '', forfeitWinner: _ff ? _ffWin : undefined, note: _desc ? _desc.slice(0, 120) : undefined, endMarker: _endMk || undefined, date: iso, state, cov: m.coverage ? { mlive: m.coverage.mlive ? 1 : 0 } : null, _src: 'thesports'
      });
    }
  }
  return out;
}
// 🏒 하키 라이브 상세 — detail_live: 득점/페널티 타임라인 + 피리어드 점수(통계 id 매핑 불명은 생략)
/* v690 H01: 하키 선수 엔터티(ice_hockey/player/list) — 팀·농구·축구 캐시와 분리. 응답 id 가 요청 id 와 같을 때만 채택.
   캐시: 성공 6시간 / 실패(null) 10분 후 재조회, 프로세스 메모리, 키 'hockey:player:<id>'. */
const _hkyPlayerInfo = new Map();
async function hkyPlayerInfo(id) {
  id = String(id || ''); if (!/^[a-z0-9]{8,}$/i.test(id)) return null;
  const k = 'hockey:player:' + id; const c = _hkyPlayerInfo.get(k);
  if (c && Date.now() - c.t < (c.v ? 6 * 3600e3 : 600e3)) return c.v;
  let v = null;
  try {
    const r = await tsFetch('/ice_hockey/player/list', { uuid: id }, 6 * 3600e3, 8000);
    const q = r && Array.isArray(r.results) ? r.results[0] : null;
    if (q && String(q.id) === id && q.name) v = { id, name: String(q.name), shortName: String(q.short_name || ''), photo: (typeof q.logo === 'string' && /^https?:\/\//.test(q.logo)) ? q.logo : '', teamId: String(q.team_id || ''), position: String(q.position || '') };
  } catch (e) { v = null; }
  _hkyPlayerInfo.set(k, { t: Date.now(), v }); if (_hkyPlayerInfo.size > 5000) _hkyPlayerInfo.delete(_hkyPlayerInfo.keys().next().value);
  return v;
}
/* v690 H01: 사건 시각 — 공급 incident.second = 경기 시작부터 '누적 경과 초'(20분 피리어드).
   근거: 11/29~11/30 종료 14경기(NHL·Liiga·SHL)에서 득점마다 ① 경계표지(type 1 extra 1/2/3 = 각 피리어드 종료, 100 정규 종료, 105 연장 종료, 110 승부샷 종료) 순서로 본 피리어드와
   ② second/1200 로 본 피리어드가 전부 일치, 피리어드별 득점 수 = 공급 p1/p2/p3 점수.
   두 판정이 다르면(피리어드 길이가 다른 리그 등) 피리어드만 표시하고 MM:SS 는 만들지 않음. 종전엔 누적초/60 을 'N분'으로 표시(OT 3:52 골이 63') */
function hkyEventTime(markerP, second, kind) {
  if (kind === 'shootout') return { period: 'SO', clock: null };
  const label = p => p >= 4 ? 'OT' : ('P' + p);
  const s = Number(second); if (!isFinite(s) || s < 0) return { period: label(markerP), clock: null };
  const secP = s < 1200 ? 1 : s < 2400 ? 2 : s < 3600 ? 3 : 4;
  if (secP !== markerP) return { period: label(markerP), clock: null, mismatch: true };
  const within = secP >= 4 ? s - 3600 : s - (secP - 1) * 1200;
  return { period: label(secP), clock: Math.floor(within / 60) + ':' + String(within % 60).padStart(2, '0'), elapsedSec: within };
}
app.get('/api/hockey/live', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const raw = String(req.query.id || ''); if (!/^ts/.test(raw)) return res.json({ found: false, note: 'not-thesports' });
  const id = raw.replace(/^ts/, '');
  const homeTid = String(req.query.h || ''), awayTid = String(req.query.a || '');
  try {
    const lv = await tsFetch('/ice_hockey/match/detail_live', {}, 5000).catch(() => null);
    const arr = (lv && lv.results) || []; let mine = arr.find(x => String(x && x.id) === String(id)); let src = 'detail_live';
    /* v684: 종료 경기는 detail_live 에서 빠짐 → 허용된 live/history(종료 경기 기록)로 폴백 */
    if (!mine) { const h = await tsFetch('/ice_hockey/match/live/history', { uuid: id }, 600000, 9000).catch(() => null); const R = h && h.results; const hr = Array.isArray(R) ? R[0] : R; if (hr && (hr.incidents || hr.score)) { mine = hr; src = 'live/history'; } }
    if (!mine) return res.json({ found: false });
    const scores = (mine.score && mine.score[3]) || null;
    /* 공식 Incident Type(ice-hockey): 1 End(경계), 2 Goal, 3 Card(페널티), 7 Start, 8 Penalty Missed(승부샷 실패), 9 Penalty Shootout(승부샷 성공), 13 Goal disallowed */
    const tm = ic => ic.position === 1 ? 'home' : (ic.position === 2 ? 'away' : '');
    const evRaw = []; let mp = 1;
    (mine.incidents || []).forEach(ic => {
      if (ic.type === 1) { const x = Number(ic.extra); if (x >= 1 && x <= 3) mp = x + 1; else if (x === 100) mp = 4; return; }
      let kind = null;
      if (ic.type === 2) kind = 'goal'; else if (ic.type === 3) kind = 'penalty'; else if (ic.type === 13) kind = 'disallowed'; else if (ic.type === 9 || ic.type === 8) kind = 'shootout';
      if (kind) evRaw.push({ kind, ic, markerP: Math.min(mp, 4) });
    });
    // 선수 신원: 사건 선수 ID만 모아 하키 선수 엔터티 일괄 조회(동시 6개). 실패는 행 유지 + unresolved.
    const ids = [...new Set(evRaw.flatMap(e => [e.ic.player_id, e.ic.assists1_id, e.ic.assists2_id]).filter(x => x))].slice(0, 60);
    const info = {};
    for (let i = 0; i < ids.length; i += 6) { const chunk = ids.slice(i, i + 6); const got = await Promise.all(chunk.map(x => hkyPlayerInfo(x).catch(() => null))); chunk.forEach((x, j) => { info[x] = got[j]; }); }
    const sideTid = side => side === 'home' ? homeTid : (side === 'away' ? awayTid : '');
    const who = (pid, side) => { if (!pid) return null; const p = info[pid]; if (!p) return { id: pid, name: '', photo: '', identity: 'unresolved' }; const st = sideTid(side); return { id: pid, name: p.name, photo: p.photo, identity: 'ok', teamMatch: st ? (p.teamId === st) : null }; };
    const events = evRaw.map(e => {
      const ic = e.ic, side = tm(ic), t = hkyEventTime(e.markerP, ic.second, e.kind);
      const o = { kind: e.kind, second: ic.second || 0, period: t.period, clock: t.clock, team: side };
      if (t.mismatch) o.timeNote = 'period-length-unverified';
      if (e.kind === 'goal') { o.hs = ic.home_score; o.as = ic.away_score; o.scorer = who(ic.player_id, side); o.assists = [ic.assists1_id, ic.assists2_id].filter(x => x).map(x => who(x, side)); }
      else if (e.kind === 'penalty') { o.minute = ic.card_minute || 0; o.player = who(ic.player_id, side); }
      else if (e.kind === 'disallowed') { o.player = who(ic.player_id, side); }
      else if (e.kind === 'shootout') { o.scored = (ic.type === 9 && Number(ic.extra) === 2) ? true : ((ic.type === 9 && Number(ic.extra) === 3) || ic.type === 8) ? false : null; o.player = who(ic.player_id, side); }   /* v690b: type 9 = 승부샷 '시도', extra 2 성공 / 3 실패(운영 20경기 검증). 종전엔 시도 전부를 성공으로 표시 */
      return o;
    });
    // 점수 정합(진단): 득점 사건 수(취소골·승부샷 제외) = 연장 포함 누적 점수. 승부샷은 최종 승자에만 +1(hkyFinal).
    const fin = hkyFinal(scores); const base = scores && ((scores.ot && scores.ot[0] != null) ? scores.ot : scores.ft);
    const gh = events.filter(e => e.kind === 'goal' && e.team === 'home').length, ga = events.filter(e => e.kind === 'goal' && e.team === 'away').length;
    const scoreCheck = base ? { goalEvents: [gh, ga], regPlusOt: [+base[0] || 0, +base[1] || 0], ok: gh === (+base[0] || 0) && ga === (+base[1] || 0), final: [fin.hs, fin.as], endNote: fin.endNote } : null;
    /* v690b: 승부샷은 ① 사건별 성공 수 ② 공식 최종 점수(score.ap = 정규·연장 + 승부샷 승자 1점) ③ 승자를 따로 보존. 득점 합계에는 넣지 않지만 공식 결과·승패는 ap/hkyFinal 그대로. */
    const soEv = events.filter(e => e.kind === 'shootout');
    const apOk = scores && Array.isArray(scores.ap) && (+scores.ap[0] !== +scores.ap[1]);
    const shootout = (soEv.length || apOk) ? {
      attempts: { home: soEv.filter(e => e.team === 'home').length, away: soEv.filter(e => e.team === 'away').length },
      made: soEv.length ? { home: soEv.filter(e => e.team === 'home' && e.scored === true).length, away: soEv.filter(e => e.team === 'away' && e.scored === true).length } : null,
      officialFinal: apOk ? [+scores.ap[0], +scores.ap[1]] : null,
      winner: apOk ? (+scores.ap[0] > +scores.ap[1] ? 'home' : 'away') : null
    } : null;
    if (shootout && shootout.made && shootout.winner) { const mw = shootout.made.home > shootout.made.away ? 'home' : (shootout.made.away > shootout.made.home ? 'away' : ''); shootout.eventsAgree = mw === shootout.winner; }
    if (shootout && shootout.officialFinal && fin.hs != null) shootout.finalAgree = (shootout.officialFinal[0] === fin.hs && shootout.officialFinal[1] === fin.as);
    const unresolved = events.reduce((n, e) => n + [e.scorer, e.player].concat(e.assists || []).filter(p => p && p.identity !== 'ok').length, 0);
    const endMarkers = (mine.incidents || []).filter(ic => ic && Number(ic.type) === 1).map(ic => Number(ic.extra));   // v742: 공식 구간·종료 표지(1·2·3 피리어드 끝, 100 정규 종료, 105 연장 종료, 110 승부치기 종료)
    res.json({ found: true, src, statusCode: (mine.score && mine.score[1] != null) ? Number(mine.score[1]) : null, endMarkers, scores, periods: hkySetScores(scores), events, scoreCheck, shootout, unresolved, rawStats: (req.query.debug ? mine.stats : undefined) });
  } catch (e) { res.status(502).json({ error: String(e.message || e) }); }
});
/* v690 H02: 하키 맞대결(H2H) — 공급사 계정의 diary 조회 허용 기간 안에서만(운영 실측 12/1: 2026-11-01 이전은 'Beyond the scope of account permissions').
   H2H 전용·순위표 경로는 계정 권한 없음(실측: /ice_hockey/match/analysis·/ice_hockey/season/recent/table/detail·/ice_hockey/table/live → 'URL is not authorized'). 타 공급사로 우회하지 않음.
   팀 판정은 TheSports 팀 ID(이름 매칭 없음). 공식 종료코드 경기만 승패 집계(예정·연기·취소 제외). 피리어드 점수는 공급 값만(없으면 만들지 않음). */
const _hkyH2HCache = new Map();
app.get('/api/hockey/h2h', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const hid = String(req.query.home || ''), aid = String(req.query.away || ''), mid = String(req.query.id || '').replace(/^ts/, '');
  if (!/^[a-z0-9]{8,}$/i.test(hid) || !/^[a-z0-9]{8,}$/i.test(aid)) return res.json({ found: false, note: 'need-team-ids' });
  const ck = hid + '|' + aid + '|' + mid; const c = _hkyH2HCache.get(ck); if (c && Date.now() - c.t < 600e3) return res.json(c.v);
  try {
    const now = Date.now(); const ymd = off => new Date(now - off * 864e5).toISOString().slice(0, 10).replace(/-/g, '');
    let earliest = null, denied = null; const meet = [], seen = new Set();
    for (let off = 0; off <= 45; off += 5) {
      const offs = [0, 1, 2, 3, 4].map(k => off + k);
      const ds = await Promise.all(offs.map(o => tsFetch('/ice_hockey/match/diary', { date: ymd(o) }, 3600e3, 8000).catch(e => ({ err: String((e && e.message) || e) }))));
      let stop = false;
      ds.forEach((d, i) => {
        // v692 (4차 A): 권한 밖 응답은 {code:405,msg:'Beyond the scope…'} 형태(운영 원문) — v691 은 d.err 만 봐서 '권한 경계'를 놓치고 45일을 계속 조회, 기간 사유를 'scan-range'로 잘못 표기.
        const _denMsg = d ? String(d.msg || d.err || '') : '';
        if (!d || d.err || !Array.isArray(d.results)) { if (d && (Number(d.code) === 405 || /scope|permission|not authorized/i.test(_denMsg))) { stop = true; if (!denied || offs[i] < denied.off) denied = { off: offs[i], date: ymd(offs[i]), body: _denMsg.slice(0, 120) }; } return; }
        if (!earliest || ymd(offs[i]) < earliest) earliest = ymd(offs[i]);
        const ex = d.results_extra || {}; const tn = {}; (ex.team || []).forEach(t => { tn[t.id] = { name: t.name, logo: t.logo || '' }; });
        d.results.forEach(m => {
          const H = String(m.home_team_id), A = String(m.away_team_id);
          if (!((H === hid && A === aid) || (H === aid && A === hid))) return;
          if (seen.has(m.id) || String(m.id) === mid) return; seen.add(m.id);
          const st = Number(m.status_id); const finished = TS_HKY_FIN.has(st);
          const f = hkyFinal(m.scores || null);
          const per = {}; ['p1', 'p2', 'p3'].forEach(k => { if (m.scores && Array.isArray(m.scores[k])) per[k] = m.scores[k]; });
          if (m.scores && Array.isArray(m.scores.ot) && Array.isArray(m.scores.ft)) per.ot = [(+m.scores.ot[0] || 0) - (+m.scores.ft[0] || 0), (+m.scores.ot[1] || 0) - (+m.scores.ft[1] || 0)];
          /* v690b: score.ap 는 승부샷 '성공 수'가 아니라 공식 최종 점수(운영 20경기 검증) → 피리어드 줄에 'SO x-y'로 넣지 않음. 최종 점수·SO 표기는 hkyFinal 로. */
          meet.push({ id: 'ts' + m.id, tsid: String(m.id), date: m.match_time ? new Date(m.match_time * 1000).toISOString() : '', homeId: H, awayId: A, home: (tn[H] || {}).name || '', away: (tn[A] || {}).name || '', homeLogo: (tn[H] || {}).logo || '', awayLogo: (tn[A] || {}).logo || '', status: st, finished, noPlay: TS_HKY_NOPLAY.has(st), hs: finished ? f.hs : null, as: finished ? f.as : null, endNote: finished ? f.endNote : '', periods: finished ? per : {} });
        });
      });
      if (stop) break;
    }
    if (!earliest) return res.json({ found: false, note: 'diary-unavailable', denied });   // 조회 성공한 날짜가 하나도 없으면 '맞대결 없음'이 아니라 조회 실패
    meet.sort((x, y) => String(y.date).localeCompare(String(x.date)));
    const fin = meet.filter(m => m.finished && m.hs != null);
    const sum = { played: fin.length, wins: { [hid]: 0, [aid]: 0 }, homeWins: 0, awayWins: 0, ot: 0, so: 0 };
    fin.forEach(m => { const homeWon = m.hs > m.as; const w = homeWon ? m.homeId : m.awayId; sum.wins[w] = (sum.wins[w] || 0) + 1; if (homeWon) sum.homeWins++; else sum.awayWins++; if (m.endNote === 'OT') sum.ot++; if (m.endNote === 'SO') sum.so++; });
    const today = new Date().toISOString().slice(0, 10);
    const [rh, ra] = await Promise.all([tsTeamDiaryGames('hockey', hid, today).catch(() => null), tsTeamDiaryGames('hockey', aid, today).catch(() => null)]);
    if (denied) delete denied.off;
    const v = { found: true, src: 'thesports-diary', window: { from: earliest, to: ymd(0), tz: 'UTC', inclusive: true, limitedBy: denied ? 'account-permission' : 'scan-range', denied }, games: meet, summary: sum,
      recent: { home: ((rh && rh.events) || []).slice(0, 5), away: ((ra && ra.events) || []).slice(0, 5) },
      standings: { available: false, reason: 'provider-unauthorized', paths: ['/ice_hockey/season/recent/table/detail', '/ice_hockey/table/live'], body: 'URL is not authorized to access, please contact our business staff.' } };
    _hkyH2HCache.set(ck, { t: Date.now(), v }); if (_hkyH2HCache.size > 500) _hkyH2HCache.delete(_hkyH2HCache.keys().next().value);
    res.json(v);
  } catch (e) { res.json({ found: false, error: String((e && e.message) || e) }); }
});
// ============================================================================
// 🎮 e스포츠 (TheSports lol / dota2 / csgo=CS2) — 리스트/라이브
//   diary: {id,tournament_id,home_team_id,away_team_id,box(=Bo),home_score,away_score(=맵승),status_id,bp_data}
//   status_id: 1=예정, 2=진행, 3=종료
// ============================================================================
const ES_GAMES = { lol: { slug: 'lol', name: 'LoL' }, dota2: { slug: 'dota2', name: 'DOTA2' }, csgo: { slug: 'csgo', name: 'CS2' } };
function tsEsState(st, m) {
  const now = Math.floor(Date.now() / 1000);
  if (st === 2) return 'live';
  if (st === 3) return 'finished';
  if (st === 1 || st === 0 || st == null) { if (m && m.match_time && m.match_time > now - 7200) return 'scheduled'; }
  if (m && m.match_time && m.match_time > now) return 'scheduled';
  if (st != null && st > 3) return 'finished';
  const played = m && (m.home_score || m.away_score);
  return played ? 'finished' : 'scheduled';
}
async function tsEsportsGamesOne(gameKey, date, tz) {
  const g = ES_GAMES[gameKey]; if (!g) return [];
  tz = canonTz(tz);
  const toYmd = d => String(d).replace(/-/g, '');
  const prev = new Date(Date.parse(date + 'T12:00:00Z') - 864e5).toISOString().slice(0, 10);
  const next = new Date(Date.parse(date + 'T12:00:00Z') + 864e5).toISOString().slice(0, 10);
  const team = {}, tour = {}, out = [], seen = new Set();
  let liveSet = new Set();
  try { const lv = await tsFetch('/' + g.slug + '/match/detail_live', {}, 3000); ((lv && lv.results) || []).forEach(r => { const mid = r.match_id || r.id; if (mid) liveSet.add(String(mid)); }); } catch (e) {}
  const _diaries = await Promise.all([prev, date, next].map(dt => tsFetch('/' + g.slug + '/match/diary', { date: toYmd(dt) }, 8000).catch(() => null)));
  for (const d of _diaries) {
    if (!d) continue;
    const ex = (d && d.results_extra) || {};
    (ex.team || []).forEach(t => { team[t.id] = { name: t.name, logo: t.logo || '' }; });
    (ex.tournament || []).forEach(t => { tour[t.id] = { name: t.name, logo: t.logo || '' }; });
    (ex.unique_tournament || []).forEach(t => { if (!tour[t.id]) tour[t.id] = { name: t.name, logo: t.logo || '' }; });
    for (const m of (d && d.results) || []) {
      const id = m.id; if (!id || seen.has(id)) continue;
      const iso = m.match_time ? new Date(m.match_time * 1000).toISOString() : null;
      if (iso && ymdInTz(iso, tz) !== date) continue;
      seen.add(id);
      const ht = team[m.home_team_id] || {}, at = team[m.away_team_id] || {}, tt = tour[m.tournament_id] || {};
      let state = tsEsState(m.status_id, m);
      if (state !== 'finished' && liveSet.has(String(id))) state = 'live';
      out.push({
        id: 'ts' + id, tsid: id, game: gameKey, sport: 'esports',
        league: tt.name || g.name, leagueOrig: tt.name || '', leagueLogo: tt.logo || '', country: g.name, gameName: g.name,
        home: ht.name || '', homeLogo: ht.logo || '', away: at.name || '', awayLogo: at.logo || '',
        homeTid: m.home_team_id, awayTid: m.away_team_id,
        hs: (m.home_score != null ? m.home_score : null), as: (m.away_score != null ? m.away_score : null),
        box: m.box || 0, bestOf: m.box || 0,
        status: '', statusLong: String(m.status_id), date: iso, state, _src: 'thesports'
      });
    }
  }
  return out;
}
async function tsEsportsGames(date, tz) {
  const all = await Promise.all(Object.keys(ES_GAMES).map(k => tsEsportsGamesOne(k, date, tz).catch(() => [])));
  return [].concat.apply([], all);
}
// 🎮 e스포츠 라이브 상세 — 현재 맵/라운드 + (CS2) 선수 K/D/A
app.get('/api/esports/live', async (req, res) => {
  if (!sportOn('esports')) return res.json({ off: true, note: 'sport-paused' });   // v679
  res.set('Cache-Control', 'no-store');
  const game = String(req.query.game || '').toLowerCase(); const g = ES_GAMES[game];
  const raw = String(req.query.id || ''); if (!g || !/^ts/.test(raw)) return res.json({ found: false });
  const id = raw.replace(/^ts/, '');
  try {
    const lv = await tsFetch('/' + g.slug + '/match/detail_live', {}, 5000).catch(() => null);
    const arr = (lv && lv.results) || []; const mine = arr.filter(x => String(x.match_id || x.id) === String(id));
    if (!mine.length) return res.json({ found: false });
    const maps = mine.map(mp => {
      const home = mp.home || {}, away = mp.away || {};
      const mkP = p => ({ id: p.id, name: p.name || '', stats: p.stats || [] });
      return {
        box_num: mp.box_num, status: mp.single_status_id || mp.status_id, round: mp.round_num,
        homeScore: home.score, awayScore: away.score,
        homePlayers: (home.players || []).map(mkP), awayPlayers: (away.players || []).map(mkP),
        timer: mp.timer || null
      };
    });
    res.json({ found: true, game, maps });
  } catch (e) { res.status(502).json({ error: String(e.message || e) }); }
});
// TheSports 농구 선수 기록 디코드. stat 문자열(^ 구분) 인덱스는 실데이터로 검증:
//  0=출전분, 1=야투(성공-시도), 2=3점, 3=자유투, 4=공격리바, 5=수비리바, 6=리바운드,
//  7=어시스트, 8=스틸, 9=블록, 10=턴오버, 11=개인파울, 13=득점  (득점 합 = 팀 점수로 검증 완료)
function tsBskPlayer(p) {
  const s = String(p[4] || '').split('^');
  const pair = x => { const v = String(x || '0-0').split('-'); return (+v[0] || 0) + '-' + (+v[1] || 0); };
  const n = i => +s[i] || 0;
  return { id: p[0], name: String(p[1] || '').trim(), photo: p[2] || '', number: p[3] || '',
    min: n(0), fg: pair(s[1]), p3: pair(s[2]), ft: pair(s[3]),
    oreb: n(4), dreb: n(5), reb: n(6), ast: n(7), stl: n(8), blk: n(9), to: n(10), pf: n(11),
    pm: (s.length > 12 ? n(12) : null),   // s[12] = +/- (득실 마진). 실데이터 검증(LeBron +14, Barlow -4).
    pts: n(13),
    // s[16]: 선발 구분(0=선발, 1=벤치) — 실데이터 검증. 필드 없으면 null.
    starter: (s.length > 16 ? (String(s[16]) === '0') : null) };
}
// 🏀 종료(및 진행) 경기 완전 데이터 — TheSports /basketball/match/live/history (종료 후에도 지속).
//   box(선발/BLK/STL/사진) + tlive(플레이바이플레이·슛좌표) + 쿼터점수. 라이브 전용 lineup_live/detail_live 와 별개.
async function tsBskHistory(tsid, ttl) {
  const r = await tsFetch('/basketball/match/live/history', { uuid: tsid }, ttl != null ? ttl : 1800000).catch(() => null); // 종료경기 1회→30분 캐시(라이브 병합 시 짧게)
  const item = r && r.results; if (!item || !item.players) return null;
  const pl = item.players;
  const mk = arr => (arr || []).filter(x => Array.isArray(x)).map(tsBskPlayer);
  const home = mk(pl[0]), away = mk(pl[1]);
  if (!home.length && !away.length) return null;
  // tlive: [[q1events...],[q2...],...]. 이벤트 문자열 "period^clock^team^?^away-home^text^pids^isShot^made^pts^x,y"
  const flow = [], shots = [];
  const tl = item.tlive || [];
  // ✅ 바깥 인덱스(qi)를 쿼터 번호로 사용(f[0]은 period가 아니라 시퀀스 번호라 엉뚱한 OT### 그룹이 생겼었음).
  tl.forEach((q, qi) => {
    for (const s of (q || [])) {
      const f = String(s).split('^');
      const sc = String(f[4] || '0-0').split('-'); const away2 = +sc[0] || 0, home2 = +sc[1] || 0;
      const xy = String(f[10] || '').split(','); const x = xy[0] !== '' ? +xy[0] : null, y = xy[1] != null && xy[1] !== '' ? +xy[1] : null;
      const ev = { period: qi + 1, clock: f[1] || '', team: (f[2] === '1' ? 'home' : 'away'),
        home: home2, away: away2, text: f[5] || '', pids: f[6] || '', isShot: (f[7] === '1'), made: (f[8] === '1'), pts: +f[9] || 0, x, y };
      flow.push(ev);
      if (ev.isShot && x != null && y != null) shots.push({ period: ev.period, team: ev.team, made: ev.made, x, y, pt: /3pt|3-pt/i.test(ev.text) ? 3 : 2, text: ev.text, pid: (ev.pids.split(',')[0] || '') });
    }
  });
  const sc = item.score || []; const hq = sc[3] || [], aq = sc[4] || [];
  const byPts = (a, b) => (b.pts - a.pts) || (b.min - a.min);
  const stH = home.filter(p => p.starter).length, stA = away.filter(p => p.starter).length;
  return { id: tsid, home: home.sort(byPts), away: away.sort(byPts),
    homePts: home.reduce((a, b) => a + b.pts, 0), awayPts: away.reduce((a, b) => a + b.pts, 0),
    hasStarters: (stH === 5 && stA === 5), source: 'history',
    flow: flow.reverse().slice(0, 900), shots, quarters: { home: hq, away: aq } };   // 전체 경기(1쿼터 포함) 유지 — 900개 상한
}
async function tsBasketballLineup(tsid) {
  // lineup_live 는 (uuid 를 줘도) 여러 경기를 배열로 반환 → 반드시 요청한 경기 id 와 일치하는 항목만 사용.
  //  일치 항목이 없으면 null(= 이 경기 라인업 미제공). 절대 res[0](다른 경기)로 대체하지 않음.
  const r = await tsFetch('/basketball/match/lineup_live', { uuid: tsid }, 8000).catch(() => null);
  const res = r && r.results; if (!res) return null;
  const list = Array.isArray(res) ? res : [res];
  const item = list.find(x => x && String(x.id) === String(tsid));
  if (!item) return null;
  const pl = item.players; if (!pl || !pl.length) return null;
  const mk = arr => (arr || []).filter(x => Array.isArray(x)).map(tsBskPlayer);
  const home = mk(pl[0]), away = mk(pl[1]);
  if (!home.length && !away.length) return null;
  const byPts = (a, b) => (b.pts - a.pts) || (b.min - a.min);   // 득점순(공급사 선발 플래그 미제공 → 임의 선발분류 안 함)
  return { id: item.id, home: home.sort(byPts), away: away.sort(byPts),
    homePts: home.reduce((a, b) => a + b.pts, 0), awayPts: away.reduce((a, b) => a + b.pts, 0) };
}
// 🗄️ 박스/흐름 스냅샷: TheSports detail_live/lineup_live 는 라이브 중에만 제공 → 라이브 때 받아두고,
//   종료 후 비면 마지막 정상 스냅샷을 반환(명령서 ②-8 '종료 후 박스·이벤트 유지'). fromSnapshot 플래그로 구분.
const _bskSnap = new Map();
function _snapSet(k, v) {
  _bskSnap.set(k, { v, t: Date.now() });
  if (_bskSnap.size > 400) { const now = Date.now(); for (const [kk, vv] of _bskSnap) { if (now - vv.t > 21600000) _bskSnap.delete(kk); } }
  // 영속: 종료 후/재시작 후에도 유지. 실패해도 메모리 스냅샷은 유효.
  if (bskSnapCol) bskSnapCol.updateOne({ _id: k }, { $set: { v, at: new Date() } }, { upsert: true }).catch(() => {});
}
// 메모리 우선, 없으면 Mongo에서 복원(재시작 직후 등). 반환형은 { v, t } 또는 null.
async function _snapGet(k) {
  const m = _bskSnap.get(k); if (m) return m;
  if (!bskSnapCol) return null;
  try { const d = await bskSnapCol.findOne({ _id: k }); if (d && d.v) { const rec = { v: d.v, t: (d.at ? +new Date(d.at) : Date.now()) }; _bskSnap.set(k, rec); return rec; } } catch (e) {}
  return null;
}
// 🏀 농구 팀명 캐시(개별 uuid만 허용) — recent/list 상대팀 이름 해결용. 24h 캐시 + 메모리.
const _bskTeamName = new Map();   // id -> { name, logo }
async function bskTeamInfo(id) {
  if (!id) return null;
  if (_bskTeamName.has(id)) return _bskTeamName.get(id);
  try {
    const r = await tsFetch('/basketball/team/list', { uuid: id }, 24 * 3600 * 1000, 8000).catch(() => null);
    const t = r && r.results && r.results[0];
    const v = t ? { name: t.name || '', logo: t.logo || '', short: t.short_name || '' } : null;
    _bskTeamName.set(id, v);
    return v;
  } catch (e) { return null; }
}
async function bskResolveNames(ids) {
  const uniq = [...new Set(ids.filter(Boolean))];
  const miss = uniq.filter(id => !_bskTeamName.has(id));
  // 과도한 동시호출 방지: 최대 48개까지만 해결(그 이상은 이름없이 표시)
  await Promise.all(miss.slice(0, 48).map(id => bskTeamInfo(id)));
  const out = {}; uniq.forEach(id => { const v = _bskTeamName.get(id); if (v) out[id] = v; });
  return out;
}
// 🏀 농구 대회명 캐시(개별 uuid) — 전적 리그 그룹 라벨용. 24h 캐시.
const _bskCompName = new Map();
async function bskCompInfo(id) {
  if (!id) return null;
  if (_bskCompName.has(id)) return _bskCompName.get(id);
  try {
    const r = await tsFetch('/basketball/competition/list', { uuid: id }, 24 * 3600 * 1000, 8000).catch(() => null);
    const c = r && r.results && r.results[0];
    const v = c ? { name: c.name || '', logo: c.logo || '' } : null;
    _bskCompName.set(id, v);
    return v;
  } catch (e) { return null; }
}
async function bskResolveComps(ids) {
  const uniq = [...new Set(ids.filter(Boolean))];
  const miss = uniq.filter(id => !_bskCompName.has(id));
  await Promise.all(miss.slice(0, 24).map(id => bskCompInfo(id)));
  const out = {}; uniq.forEach(id => { const v = _bskCompName.get(id); if (v) out[id] = v; });
  return out;
}
// 🏀 농구 전적(H2H) — 두 팀 최근경기 + 맞대결 + 평균득실.
//   ⚠️ recent/list 는 '팀 필터' 미지원(전역 목록 반환) → 엉뚱한 리그가 섞임.
//   따라서 diary(날짜별)를 거슬러 순회하며 '해당 두 팀이 실제로 뛴 경기'만 수집(이름·리그도 diary에서 확보).
const _bskRecentCache = new Map();
// v692 (4차 C): 농구 match/analysis 행(튜플) → diary 형식 객체. 운영 원문 확인(UBA pxwrx5tx653dqyk):
//   [matchId, ?, competitionId, statusId, matchTime, ?, [homeTeamId, rank, q1..q4, ot], [awayTeamId, rank, q1..q4, ot], odds, ...]
//   점수 = 쿼터+OT 합(검증: 2025-12-05 93:81, 2025-10-07 71:73 — AiScore 맞대결 2건과 일치).
function bskAnalysisRow(row) {
  if (!Array.isArray(row) || !row[0] || !Array.isArray(row[6]) || !Array.isArray(row[7])) return null;
  const sc = a => a.slice(2).map(v => +v || 0);
  return { id: String(row[0]), competition_id: row[2] || '', status_id: +row[3], match_time: +row[4] || 0,
    home_team_id: row[6][0] || '', away_team_id: row[7][0] || '', home_scores: sc(row[6]), away_scores: sc(row[7]), _src: 'analysis' };
}
// 공급사 권한 밖 응답(code 405 'Beyond the scope of account permissions') 판별 — 실패(null)·빈 결과와 구분.
function tsDenied(d) { return !!(d && (d.code === 405 || /permission|not authorized/i.test(String(d.msg || d.err || '')))); }
/* ===== v698: 농구 고급 데이터(ADVANCED DATA) — 운영 권한 확인(12/1 관리자 조회: 모두 code 0) =====
   선수 능력치 /basketball/player/ability/list · 선수 이적 /basketball/player/transfer/list · 감독 /basketball/coach/list(team_id) + 경력 /basketball/coach/history/list
   FIBA 랭킹 /basketball/ranking/fiba/men|women · 플레이오프 대진 /basketball/bracket/season(시즌 ID). 공급사 값만 표시(추정·0 채우기 없음). */
const _bskAdv = new Map();
async function _bskAdvGet(key, ttl, fn) {
  const h = _bskAdv.get(key); if (h && Date.now() - h.t < ttl) return h.v;
  const v = await fn(); if (v && v.st !== 'failed') { _bskAdv.set(key, { t: Date.now(), v }); if (_bskAdv.size > 4000) _bskAdv.delete(_bskAdv.keys().next().value); }
  return v;
}
function _advSt(r) { return !r ? 'failed' : (tsDenied(r) ? 'denied' : (r.code && r.code !== 0 ? 'failed' : 'ok')); }
function _abilityParse(x) {
  if (!x) return null;
  const ab = (x.ability || []).filter(a => Array.isArray(a)).map(a => ({ type: +a[0], val: a[1] != null ? +a[1] : null })).filter(a => a.type && a.val != null);
  const det = (x.ability_detail || []).filter(a => Array.isArray(a)).map(a => ({ type: +a[0], items: a.slice(1).filter(b => Array.isArray(b)).map(b => ({ sub: +b[0], val: b[1] != null ? +b[1] : null })).filter(b => b.sub && b.val != null) }));
  if (!ab.length && x.comprehensive == null) return null;
  return { comprehensive: x.comprehensive != null ? +x.comprehensive : null, ability: ab, detail: det, updatedAt: x.updated_at || null };
}
app.get('/api/basketball/player/adv', async (req, res) => {
  const id = String(req.query.id || '').replace(/^ts/, '');
  if (!/^[a-z0-9]{6,}$/i.test(id)) return res.json({ found: false, error: 'bad id' });
  res.set('Cache-Control', 'public, max-age=600');
  const [ab, tr] = await Promise.all([
    _bskAdvGet('ab|' + id, 12 * 3600e3, async () => { const r = await tsFetch('/basketball/player/ability/list', { uuid: id }, 12 * 3600e3, 9000).catch(() => null); const st = _advSt(r); const x = st === 'ok' ? ((r.results || []).find(y => String(y.id) === id) || null) : null; return { st: st === 'ok' && !x ? 'empty' : st, v: _abilityParse(x) }; }),
    _bskAdvGet('tr|' + id, 12 * 3600e3, async () => { const r = await tsFetch('/basketball/player/transfer/list', { uuid: id }, 12 * 3600e3, 9000).catch(() => null); const st = _advSt(r); const x = st === 'ok' ? ((r.results || []).find(y => String(y.id) === id) || null) : null;
      const list = ((x && x.transfer) || []).map(t => ({ fromId: t.from_team_id || '', from: t.from_team_name || '', toId: t.to_team_id || '', to: t.to_team_name || '', type: +t.transfer_type || 0, time: t.transfer_time || null, fee: t.transfer_fee || null })).sort((a, b) => (b.time || 0) - (a.time || 0));
      return { st: st === 'ok' && !list.length ? 'empty' : st, v: list }; })
  ]);
  // 이적 팀 로고(이름은 공급사 원문 사용)
  try { const ids = []; (tr.v || []).forEach(t => { if (t.fromId) ids.push(t.fromId); if (t.toId) ids.push(t.toId); }); const nm = ids.length ? await bskResolveNames(ids.slice(0, 24)).catch(() => ({})) : {}; (tr.v || []).forEach(t => { t.fromLogo = (nm[t.fromId] && nm[t.fromId].logo) || ''; t.toLogo = (nm[t.toId] && nm[t.toId].logo) || ''; if (!t.from && nm[t.fromId]) t.from = nm[t.fromId].name; if (!t.to && nm[t.toId]) t.to = nm[t.toId].name; }); } catch (e) {}
  res.json({ found: !!(ab.v || (tr.v && tr.v.length)), ability: ab.v, transfers: tr.v || [], status: { ability: ab.st, transfer: tr.st } });
});
// 감독 색인: coach/list 전체(페이지, 24h) → team_id → 감독(1=감독 우선)
let _bskCoachIdx = { t: 0, map: null, loading: null };
async function bskCoachIndex() {
  if (_bskCoachIdx.map && Date.now() - _bskCoachIdx.t < 24 * 3600e3) return _bskCoachIdx.map;
  if (_bskCoachIdx.loading) return _bskCoachIdx.loading;
  _bskCoachIdx.loading = (async () => {
    const map = new Map(); let ok = false;
    for (let page = 1; page <= 15; page++) {
      const r = await tsFetch('/basketball/coach/list', { page }, 24 * 3600e3, 15000).catch(() => null);
      if (!r || tsDenied(r)) break; ok = true;
      const arr = r.results || []; if (!arr.length) break;
      arr.forEach(c => { if (!c || !c.team_id) return; const cur = map.get(c.team_id); const rank = c.type === 1 ? 0 : (c.type === 3 ? 2 : 1); if (!cur || rank < cur._r) map.set(c.team_id, { id: c.id, name: c.name || '', logo: c.logo || '', type: c.type || 0, countryId: c.country_id || '', birthday: c.birthday || null, _r: rank }); });
    }
    if (ok) { _bskCoachIdx = { t: Date.now(), map, loading: null }; return map; }
    _bskCoachIdx.loading = null; return null;
  })();
  return _bskCoachIdx.loading;
}
const _fibaRank = {};
async function bskFiba(g) {
  return _bskAdvGet('fiba|' + g, 24 * 3600e3, async () => { const r = await tsFetch('/basketball/ranking/fiba/' + g, {}, 24 * 3600e3, 12000).catch(() => null); const st = _advSt(r); const items = (st === 'ok' && r.results && r.results.items) || []; return { st, v: { pubTime: (r && r.results && r.results.pub_time) || null, items } }; });
}
app.get('/api/basketball/team/adv', async (req, res) => {
  const id = String(req.query.id || '').replace(/^ts/, '');
  if (!/^[a-z0-9]{6,}$/i.test(id)) return res.json({ found: false, error: 'bad id' });
  res.set('Cache-Control', 'public, max-age=600');
  let coach = null, coachSt = 'empty';
  try {
    const idx = await bskCoachIndex(); if (!idx) coachSt = 'failed';
    const c = idx && idx.get(id);
    if (c) {
      coach = { id: c.id, name: c.name, logo: c.logo, type: c.type, birthday: c.birthday, history: [] }; coachSt = 'ok';
      const h = await _bskAdvGet('ch|' + c.id, 12 * 3600e3, async () => { const r = await tsFetch('/basketball/coach/history/list', { uuid: c.id }, 12 * 3600e3, 9000).catch(() => null); const st = _advSt(r); const x = st === 'ok' ? ((r.results || []).find(y => String(y.id) === String(c.id)) || null) : null; return { st, v: (x && x.history) || [] }; });
      const hist = (h.v || []).map(e => ({ teamId: e.team_id || '', position: e.position || 0, joined: e.joined || null, until: e.contract_until || null, matches: e.matches != null ? +e.matches : null, win: e.win != null ? +e.win : null, lose: e.lose != null ? +e.lose : null })).sort((a, b) => (b.joined || 0) - (a.joined || 0));
      const nm = hist.length ? await bskResolveNames(hist.map(e => e.teamId).slice(0, 20)).catch(() => ({})) : {};
      hist.forEach(e => { e.team = (nm[e.teamId] && nm[e.teamId].name) || ''; e.logo = (nm[e.teamId] && nm[e.teamId].logo) || ''; });
      coach.history = hist;
    }
  } catch (e) { coachSt = 'failed'; }
  let fiba = null;
  try { for (const g of ['men', 'women']) { const f = await bskFiba(g); const it = ((f.v && f.v.items) || []).find(x => String(x.team_id) === id); if (it) { fiba = { gender: g, ranking: it.ranking, regionId: it.region_id, regionRanking: it.region_ranking, points: it.points, change: it.position_changed, pubTime: f.v.pubTime }; break; } } } catch (e) {}
  res.json({ found: !!(coach || fiba), coach, fiba, status: { coach: coachSt } });
});
app.get('/api/basketball/fiba', async (req, res) => {
  const g = String(req.query.g || 'men') === 'women' ? 'women' : 'men';
  res.set('Cache-Control', 'public, max-age=3600');
  const f = await bskFiba(g); const items = ((f.v && f.v.items) || []).slice().sort((a, b) => (a.ranking || 999) - (b.ranking || 999)).slice(0, 100);
  const nm = await bskResolveNames(items.slice(0, 48).map(x => x.team_id)).catch(() => ({}));
  res.json({ found: items.length > 0, status: f.st, gender: g, pubTime: f.v && f.v.pubTime, rows: items.map(x => ({ teamId: x.team_id, team: (nm[x.team_id] && nm[x.team_id].name) || '', logo: (nm[x.team_id] && nm[x.team_id].logo) || '', ranking: x.ranking, regionId: x.region_id, regionRanking: x.region_ranking, points: x.points, change: x.position_changed })) });
});
// 플레이오프 대진: 대회 → 현재 시즌(season/list 또는 일정표 season_id) → bracket/season
app.get('/api/basketball/bracket', async (req, res) => {
  const comp = String(req.query.comp || ''); let season = String(req.query.season || '');
  if (!comp && !season) return res.json({ found: false, error: 'need comp' });
  res.set('Cache-Control', 'public, max-age=900');
  try {
    if (!season) { const sl = await tsFetch('/basketball/season/list', { uuid: comp }, 6 * 3600e3, 9000).catch(() => null); const ss = (sl && sl.results) || []; const cur = ss.find(x => x && x.is_current == 1) || ss.slice().sort((a, b) => (+b.start_time || 0) - (+a.start_time || 0))[0]; season = (cur && cur.id) || (await _bskSeasonFromDiary(comp).catch(() => '')) || ''; }
    if (!season) return res.json({ found: false, reason: 'no-season' });
    const b = await _bskAdvGet('br|' + season, 30 * 60e3, async () => { const r = await tsFetch('/basketball/bracket/season', { uuid: season }, 30 * 60e3, 12000).catch(() => null); const st = _advSt(r); return { st, v: (st === 'ok' && r.results) || null }; });
    const R = b.v || {}; const mus = R.match_ups || [];
    if (!mus.length) return res.json({ found: false, season, status: b.st, reason: b.st === 'ok' ? 'empty' : b.st });
    const ids = []; mus.forEach(m => { if (m.home_team_id) ids.push(m.home_team_id); if (m.away_team_id) ids.push(m.away_team_id); });
    const nm = await bskResolveNames(ids).catch(() => ({}));
    const T = id => ({ id: id || '', name: (nm[id] && nm[id].name) || '', logo: (nm[id] && nm[id].logo) || '' });
    const rounds = (R.rounds || []).slice().sort((a, b) => (a.number || 0) - (b.number || 0)).map(rd => ({ id: rd.id, name: rd.name || '', abbr: rd.abbr || '', number: rd.number || 0, bracketId: rd.bracket_id || '',
      matchups: mus.filter(m => m.round_id === rd.id).sort((a, b) => (a.number || 0) - (b.number || 0)).map(m => ({ id: m.id, number: m.number || 0, bestOf: ({ 1: 1, 8: 3, 9: 5, 10: 7 })[m.type_id] || null, state: m.state_id || 0, home: T(m.home_team_id), away: T(m.away_team_id), hs: m.home_score != null ? +m.home_score : null, as: m.away_score != null ? +m.away_score : null, winner: m.winner_team_id || '', matchIds: m.match_ids || [], note: m.note || '' })) })).filter(rd => rd.matchups.length);
    res.json({ found: rounds.length > 0, season, brackets: (R.brackets || []).map(x => ({ id: x.id, name: x.name || '' })), rounds });
  } catch (e) { res.json({ found: false, error: String((e && e.message) || e).slice(0, 120) }); }
});
app.get('/api/basketball/teamrecent', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const homeId = String(req.query.home || ''), awayId = String(req.query.away || ''), mid = String(req.query.mid || '').replace(/^ts/, '');
  if (!homeId || !awayId) return res.json({ found: false, error: 'missing team ids' });
  const baseDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || '')) ? req.query.date : new Date().toISOString().slice(0, 10);
  const _ck = homeId + '|' + awayId + '|' + baseDate + '|' + mid;
  const _hit = _bskRecentCache.get(_ck);
  if (_hit && Date.now() - _hit.t < 1800000) return res.json(_hit.v);   // 30분 캐시(깊은 diary 순회 비용 상각)
  const now = Date.now();
  const sumSc = arr => (arr || []).reduce((a, b) => a + (+b || 0), 0);
  const WANT = 12, MAX_DAYS = 200, BATCH = 10;   // 이전 시즌까지(최소 5경기+맞대결 확보). 캐시로 비용 상각.
  const teamMap = {}, compMap = {};
  const bucket = { [homeId]: [], [awayId]: [] }; const h2h = [];
  const seen = { [homeId]: new Set(), [awayId]: new Set() }; const h2hSeen = new Set();
  const enough = () => bucket[homeId].length >= WANT && bucket[awayId].length >= WANT && h2h.length >= 5;
  const ymdOf = i => new Date(Date.parse(baseDate + 'T12:00:00Z') - i * 864e5).toISOString().slice(0, 10).replace(/-/g, '');
  function ingestRow(x) {
    if (!x || x.id === mid) return;
    const t = x.match_time ? x.match_time * 1000 : 0;
    const played = x._src === 'analysis' ? (x.status_id === 10) : ((x.status_id === 10 || x.status_id === 12 || x.status_id === 100) || (t && t < now - 3 * 3600e3));
    const hs = sumSc(x.home_scores), as = sumSc(x.away_scores);
    if (!played || (hs + as) === 0) return;
    [homeId, awayId].forEach(tid => {
      if (x.home_team_id !== tid && x.away_team_id !== tid) return;
      if (seen[tid].has(x.id)) return;   // v692: 수집 단계는 상한 없이 → 날짜순 정렬 후 WANT개(오래된 analysis 행이 최신 diary 행을 밀어내지 않게)
      seen[tid].add(x.id);
      const isHome = x.home_team_id === tid;
      bucket[tid].push({ id: x.id, date: t, compId: x.competition_id || '', homeId: x.home_team_id, awayId: x.away_team_id, hs, as, win: isHome ? hs > as : as > hs, isHome });
    });
    const ids = [x.home_team_id, x.away_team_id];
    if (ids.includes(homeId) && ids.includes(awayId) && !h2hSeen.has(x.id)) {
      h2hSeen.add(x.id);
      h2h.push({ id: x.id, date: t, compId: x.competition_id || '', homeId: x.home_team_id, awayId: x.away_team_id, hs, as, win: hs > as, isHome: x.home_team_id === homeId });
    }
  }
  function ingest(d) {
    if (!d) return;
    ((d.results_extra || {}).team || []).forEach(t => { if (t && t.id) teamMap[t.id] = { name: t.name || '', logo: t.logo || '' }; });
    ((d.results_extra || {}).competition || []).forEach(c => { if (c && c.id) compMap[c.id] = { name: c.name || '', logo: c.logo || '' }; });
    (d.results || []).forEach(ingestRow);
  }
  // 조회 근거(진단): analysis 성공 여부, diary 성공/권한밖/실패 일수, 확인된 diary 최조일
  const src = { analysis: 'none', diaryOk: 0, diaryDenied: 0, diaryFail: 0, diaryFrom: '', diaryTo: '' };
  try {
    // ① 경기 분석(match/analysis): 양 팀 최근 경기 + 맞대결(diary 권한 기간 밖 과거 경기 포함). 이 경기 팀과 일치할 때만 사용.
    if (mid) {
      const a = await tsFetch('/basketball/match/analysis', { uuid: mid }, 600000, 9000).catch(() => null);
      const r = a && a.results;
      if (tsDenied(a)) src.analysis = 'denied';
      else if (!a) src.analysis = 'failed';
      else if (r && r.history && typeof r.history === 'object') {
        const inf = Array.isArray(r.info) ? r.info : [];
        const ih = Array.isArray(inf[6]) ? inf[6][0] : '', ia = Array.isArray(inf[7]) ? inf[7][0] : '';
        const same = (ih === homeId && ia === awayId) || (ih === awayId && ia === homeId);
        if (!same) src.analysis = 'team-mismatch';
        else {
          src.analysis = 'ok';
          ['vs', 'home', 'away'].forEach(k => (Array.isArray(r.history[k]) ? r.history[k] : []).forEach(row => ingestRow(bskAnalysisRow(row))));
        }
      } else src.analysis = 'empty';
    }
    // ② diary: 최근(권한 기간 안) 경기·팀명. 최소 1배치는 항상(팀명 확보). 한 배치 전체가 권한 밖이면 더 과거는 조회 중단(헛호출 방지).
    for (let start = 0; start < MAX_DAYS && (start === 0 || !enough()); start += BATCH) {
      const days = [];
      for (let i = start; i < Math.min(start + BATCH, MAX_DAYS); i++) days.push(ymdOf(i));
      const ds = await Promise.all(days.map(ymd => tsFetch('/basketball/match/diary', { date: ymd }, 3600000, 8000).catch(() => null)));
      let deniedHere = 0, failHere = 0;
      ds.forEach((d, k) => {
        if (!d) { src.diaryFail++; failHere++; return; }
        if (tsDenied(d)) { src.diaryDenied++; deniedHere++; return; }
        src.diaryOk++; if (!src.diaryTo || days[k] > src.diaryTo) src.diaryTo = days[k]; if (!src.diaryFrom || days[k] < src.diaryFrom) src.diaryFrom = days[k];
        ingest(d);
      });
      if (deniedHere === days.length) break;
      if (failHere === days.length) break;   // 한 배치 전부 실패(공급사·중계 장애) → 더 과거 반복 호출 중단(재시도는 사용자 재시도로)
    }
    // 이름 미해결(analysis 전용 행) 팀·대회 보완
    const allG = bucket[homeId].concat(bucket[awayId], h2h);
    const needT = []; const needC = [];
    allG.forEach(m => { [m.homeId, m.awayId].forEach(id => { if (id && !teamMap[id]) needT.push(id); }); if (m.compId && !compMap[m.compId]) needC.push(m.compId); });
    if (needT.length) { const nm = await bskResolveNames(needT).catch(() => ({})); Object.keys(nm).forEach(id => { teamMap[id] = nm[id]; }); }
    if (needC.length) { const cm = await bskResolveComps(needC).catch(() => ({})); Object.keys(cm).forEach(id => { compMap[id] = cm[id]; }); }
    const nm = id => (teamMap[id] && teamMap[id].name) || '';
    const lg = id => (teamMap[id] && teamMap[id].logo) || '';
    const cn = id => (compMap[id] && compMap[id].name) || '';
    const cl = id => (compMap[id] && compMap[id].logo) || '';
    const sortD = arr => arr.sort((a, b) => b.date - a.date);
    const summ = (list, tid) => { const g = list.slice(0, 10); let w = 0, l = 0, pf = 0, pa = 0; g.forEach(m => { const isHome = m.homeId === tid; const my = isHome ? m.hs : m.as, op = isHome ? m.as : m.hs; if (my > op) w++; else l++; pf += my; pa += op; }); const n = g.length; return { w, l, n, pf: n ? +(pf / n).toFixed(1) : 0, pa: n ? +(pa / n).toFixed(1) : 0 }; };
    const KL = TS_LANG['basketball'] || { team: {}, comp: {} };
    const mapGame = m => ({ id: m.id, date: m.date, league: cn(m.compId), leagueLogo: cl(m.compId),
      homeId: m.homeId, awayId: m.awayId, hName: nm(m.homeId), aName: nm(m.awayId),
      hKo: (KL.team && KL.team[m.homeId]) || '', aKo: (KL.team && KL.team[m.awayId]) || '', leagueKo: (KL.comp && KL.comp[m.compId]) || '',
      hLogo: lg(m.homeId), aLogo: lg(m.awayId), hs: m.hs, as: m.as, win: m.win, isHome: m.isHome });
    const hG = sortD(bucket[homeId]).slice(0, WANT), aG = sortD(bucket[awayId]).slice(0, WANT);
    // confirmed: 공급사가 '정상 응답'으로 비었음을 확인(analysis 성공, 또는 실패·권한밖 없는 diary 전체 성공). 실패/권한밖만 있으면 false(=숨김 금지).
    const confirmed = src.analysis === 'ok' || (src.diaryFail === 0 && src.diaryDenied === 0 && src.diaryOk > 0);
    const out = { found: true, confirmed, source: src,
      home: { summary: summ(hG, homeId), games: hG.map(mapGame) },
      away: { summary: summ(aG, awayId), games: aG.map(mapGame) },
      h2h: sortD(h2h).map(mapGame) };
    if (src.analysis === 'ok' || src.diaryOk > 0) _bskRecentCache.set(_ck, { t: Date.now(), v: out });   // 전부 실패한 결과는 캐시하지 않음
    if (_bskRecentCache.size > 200) { for (const [k, val] of _bskRecentCache) { if (Date.now() - val.t > 1800000) _bskRecentCache.delete(k); } }
    res.json(out);
  } catch (e) { res.json({ found: false, error: String((e && e.message) || e) }); }
});
// 🏀 농구 팀 상세용 — 한 팀의 최근경기(diary 집계). H2H/순위표에서 팀 클릭 시 사용.
app.get('/api/basketball/teamgames', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const tid0 = String(req.query.tid || '');
  if (!tid0) return res.json({ found: false });
  const nameQ = String(req.query.name || '').trim();   // R01: 공급사 숫자 ID → TheSports ID 복원용(팀명)
  const baseDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || '')) ? req.query.date : new Date().toISOString().slice(0, 10);
  const now = Date.now();
  const sumSc = arr => (arr || []).reduce((a, b) => a + (+b || 0), 0);
  const WANT = 15, MAX_DAYS = 150, BATCH = 12;   // 이전 시즌까지(최소 5경기 보장). 충분히 모이면 조기 종료.
  const ymdOf = i => new Date(Date.parse(baseDate + 'T12:00:00Z') - i * 864e5).toISOString().slice(0, 10).replace(/-/g, '');
  // 특정 tid로 diary를 훑어 경기/팀맵을 모으는 1회 수집(복원 후 재조회를 위해 함수화).
  async function collect(tid) {
    const teamMap = {}, compMap = {}; const games = []; const seen = new Set();
    const ingest = d => {
      if (!d) return;
      ((d.results_extra || {}).team || []).forEach(t => { if (t && t.id) teamMap[t.id] = { name: t.name || '', logo: t.logo || '' }; });
      ((d.results_extra || {}).competition || []).forEach(c => { if (c && c.id) compMap[c.id] = { name: c.name || '', logo: c.logo || '' }; });
      (d.results || []).forEach(x => {
        if (!x || (x.home_team_id !== tid && x.away_team_id !== tid) || seen.has(x.id) || games.length >= WANT) return;
        const t = x.match_time ? x.match_time * 1000 : 0;
        const played = (x.status_id === 10 || x.status_id === 12 || x.status_id === 100) || (t && t < now - 3 * 3600e3);
        const hs = sumSc(x.home_scores), as = sumSc(x.away_scores);
        if (!played || (hs + as) === 0) return;
        seen.add(x.id);
        const isHome = x.home_team_id === tid;
        games.push({ id: x.id, date: t, compId: x.competition_id || '', homeId: x.home_team_id, awayId: x.away_team_id, hs, as, win: isHome ? hs > as : as > hs, isHome });
      });
    };
    for (let start = 0; start < MAX_DAYS && games.length < WANT; start += BATCH) {
      const days = []; for (let i = start; i < Math.min(start + BATCH, MAX_DAYS); i++) days.push(ymdOf(i));
      const ds = await Promise.all(days.map(ymd => tsFetch('/basketball/match/diary', { date: ymd }, 3600000, 8000).catch(() => null)));
      ds.forEach(ingest);
    }
    return { teamMap, compMap, games };
  }
  try {
    let tid = tid0;
    let r0 = await collect(tid);
    // R01: 숫자(API-Sports) ID로 0건이면 팀명으로 실제 TheSports ID 복원 후 재조회(diary의 실제 team 목록만 사용).
    let resolvedId;
    if (!r0.games.length && nameQ && /^\d+$/.test(tid)) {
      const rid = await tsResolveTeamIdByName('basketball', nameQ, baseDate).catch(() => null);
      if (rid && rid !== tid) { tid = rid; resolvedId = rid; r0 = await collect(tid); }
    }
    const teamMap = r0.teamMap, compMap = r0.compMap, games = r0.games;
    games.sort((a, b) => b.date - a.date);
    const KL = TS_LANG['basketball'] || { team: {}, comp: {} };
    const nm = id => (teamMap[id] && teamMap[id].name) || '';
    const lg = id => (teamMap[id] && teamMap[id].logo) || '';
    const cn = id => (compMap[id] && compMap[id].name) || '';
    let w = 0, l = 0, pf = 0, pa = 0; games.slice(0, 10).forEach(m => { const my = m.isHome ? m.hs : m.as, op = m.isHome ? m.as : m.hs; if (my > op) w++; else l++; pf += my; pa += op; });
    const n = Math.min(10, games.length) || 1;
    res.json({ found: games.length > 0, tid, resolvedId: (tid !== tid0) ? tid : undefined, name: nm(tid) || nameQ, nameKo: (KL.team && KL.team[tid]) || '', logo: lg(tid),
      summary: { w, l, n: Math.min(10, games.length), pf: +(pf / n).toFixed(1), pa: +(pa / n).toFixed(1) },
      games: games.map(m => ({ id: m.id, mid: m.id, date: m.date, league: cn(m.compId), leagueKo: (KL.comp && KL.comp[m.compId]) || '',
        homeId: m.homeId, awayId: m.awayId, hName: nm(m.homeId), aName: nm(m.awayId),
        hKo: (KL.team && KL.team[m.homeId]) || '', aKo: (KL.team && KL.team[m.awayId]) || '',
        hLogo: lg(m.homeId), aLogo: lg(m.awayId), hs: m.hs, as: m.as, win: m.win, isHome: m.isHome })) });
  } catch (e) { res.json({ found: false, error: String((e && e.message) || e) }); }
});
// 🏀 농구 선수 '최근 5경기' — 팀 최근 종료 경기들의 박스(lineup_live/스냅샷)에서 해당 선수 ID의 실제 기록만 모은다.
//   추정 금지: 확인된 출전 기록만. 라이브 때 받은 박스가 남아있는 경기만 집계되므로 '확보한 경기만 최대 5건'.
const _bskPlayerRecentCache = new Map();
app.get('/api/basketball/playerrecent', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const pid = String(req.query.pid || '');
  if (!pid) return res.json({ found: false, games: [] });
  const nameQ = String(req.query.name || '').trim();   // 선수 소속팀명(팀 ID 복원용)
  let tid = String(req.query.tid || '');
  const baseDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || '')) ? req.query.date : new Date().toISOString().slice(0, 10);
  const ck = 'bpr|' + pid + '|' + tid + '|' + baseDate;
  const hit = _bskPlayerRecentCache.get(ck); if (hit && Date.now() - hit.t < 900e3) return res.json(hit.v);
  const now = Date.now();
  const sumSc = arr => (arr || []).reduce((a, b) => a + (+b || 0), 0);
  try {
    if ((!tid || /^\d+$/.test(tid)) && nameQ) { const rid = await tsResolveTeamIdByName('basketball', nameQ, baseDate).catch(() => null); if (rid) tid = rid; }
    // 팀의 최근 종료 경기 수집(최근 70일, 최대 12경기 후보)
    const ymdOf = i => new Date(Date.parse(baseDate + 'T12:00:00Z') - i * 864e5).toISOString().slice(0, 10).replace(/-/g, '');
    const teamMap = {}; const cand = []; const seen = new Set();
    for (let start = 0; start < 70 && cand.length < 12; start += 10) {
      const days = []; for (let i = start; i < Math.min(start + 10, 70); i++) days.push(ymdOf(i));
      const ds = await Promise.all(days.map(ymd => tsFetch('/basketball/match/diary', { date: ymd }, 3600000, 8000).catch(() => null)));
      ds.forEach(d => {
        if (!d) return;
        ((d.results_extra || {}).team || []).forEach(t => { if (t && t.id) teamMap[t.id] = { name: t.name || '', logo: t.logo || '' }; });
        (d.results || []).forEach(x => {
          if (!x || (tid && x.home_team_id !== tid && x.away_team_id !== tid) || seen.has(x.id) || cand.length >= 12) return;
          const t = x.match_time ? x.match_time * 1000 : 0;
          const played = (x.status_id === 10 || x.status_id === 12 || x.status_id === 100) || (t && t < now - 3 * 3600e3);
          const hs = sumSc(x.home_scores), as = sumSc(x.away_scores);
          if (!played || (hs + as) === 0) return;
          seen.add(x.id); cand.push({ id: x.id, date: t, homeId: x.home_team_id, awayId: x.away_team_id, compId: x.competition_id || '', hs, as });
        });
      });
    }
    cand.sort((a, b) => b.date - a.date);
    const nm = id => (teamMap[id] && teamMap[id].name) || '';
    const lg = id => (teamMap[id] && teamMap[id].logo) || '';
    const games = []; const diag = [];   // v676: 후보 경기별 제외 사유(팀 최근 경기 ≠ 선수 확인 출전)
    for (const m of cand) {
      if (games.length >= 5) break;
      let lu = await tsBasketballLineup(m.id).catch(() => null), src = lu ? 'lineup_live' : '';
      // v677 W02: 경기 상세(/api/basketball/lineup)와 같은 순서 — lineup_live → live/history(종료 경기 공식 박스) → 스냅샷.
      //   최근 집계만 history를 건너뛰어 인디애나전(318q6nt6e2w9mo9) 맥시 29분 14점을 'no-boxscore'로 빼던 원인.
      let histErr = false;
      if (!lu) { const h = await tsBskHistory(m.id).catch(() => { histErr = true; return null; }); if (h && ((h.home && h.home.length) || (h.away && h.away.length))) { lu = { home: h.home, away: h.away }; src = 'history'; _snapSet('box|' + m.id, { id: h.id, home: h.home, away: h.away, homePts: h.homePts, awayPts: h.awayPts, hasStarters: h.hasStarters, source: 'history' }); } }
      if (!lu) { const snap = await _snapGet('box|' + m.id).catch(() => null); if (snap && snap.v && (snap.v.home || snap.v.away)) { lu = snap.v; src = 'snapshot'; } }
      if (!lu) { diag.push({ mid: m.id, date: m.date, reason: histErr ? 'lookup-failed' : 'no-boxscore' }); continue; }   // 조회 실패와 원본 미제공을 구분
      const row = [].concat(lu.home || [], lu.away || []).find(p => p && String(p.id) === pid);
      if (!row) { diag.push({ mid: m.id, date: m.date, reason: 'not-in-boxscore', src }); continue; }
      if (row.min === 0 && row.pts === 0 && row.reb === 0 && row.ast === 0 && row.starter !== true) { diag.push({ mid: m.id, date: m.date, reason: 'dnp', src }); continue; }   // 미출전/빈 기록 제외(실제 0 선발은 포함)
      diag.push({ mid: m.id, date: m.date, reason: 'ok', src });
      const isHome = String(m.homeId) === String(tid) || (lu.home || []).some(p => String(p.id) === pid);
      const oppId = isHome ? m.awayId : m.homeId;
      const myPts = isHome ? m.hs : m.as, opPts = isHome ? m.as : m.hs;
      games.push({ id: m.id, mid: m.id, date: m.date, league: '', oppId, oppName: nm(oppId), oppLogo: lg(oppId),
        homeId: m.homeId, awayId: m.awayId, hs: m.hs, as: m.as, isHome, win: myPts > opPts,
        min: row.min, pts: row.pts, reb: row.reb, ast: row.ast });
    }
    const v = { found: games.length > 0, pid, tid, games, teamGames: cand.length, diag };
    _bskPlayerRecentCache.set(ck, { t: Date.now(), v });
    res.json(v);
  } catch (e) { res.json({ found: false, games: [], error: String((e && e.message) || e) }); }
});
// 🏀 농구 순위표 — TheSports 순위 엔드포인트 미인가 → diary(날짜별)에서 '해당 대회' 경기를 모아 승패 집계.
//   대회 ID 기준이라 '엉뚱한 리그' 섞임 없음. 대회별 30분 캐시.
const _bskStandCache = new Map();
// 시즌 표기 일치 판정: 명시 시즌이 응답 시즌과 같은 시즌인지(과거 시즌 요청을 현재 시즌으로 대체 금지).
//   둘 다 4자리 연도가 있으면 연도 일치, 아니면 정규화 문자열 일치. 어느 한쪽이라도 비면 '불일치'로 간주(안전).
function _bskSeasonMatch(a, b) {
  a = String(a || ''); b = String(b || '');
  if (!a || !b) return false;
  const ya = (a.match(/\d{4}/) || [])[0], yb = (b.match(/\d{4}/) || [])[0];
  if (ya && yb) return ya === yb;
  return _nrm(a) === _nrm(b);
}
// v676: TheSports season/list가 빈 대회(WKBL·KBL·NBA 운영 실측 array(0))는 실제 경기(diary)의 season_id로 현재 시즌 확인.
const _bskCompSeasonCache = new Map();
async function _bskSeasonFromDiary(comp) {
  if (!comp) return '';
  const c = _bskCompSeasonCache.get(comp); if (c && Date.now() - c.t < 3 * 3600e3) return c.v;
  let v = '', best = 0, okDays = 0;
  for (let i = 0; i < 28 && !v; i += 7) {
    const days = []; for (let k = i; k < i + 7; k++) days.push(new Date(Date.now() - k * 864e5).toISOString().slice(0, 10).replace(/-/g, ''));
    const ds = await Promise.all(days.map(ymd => tsFetch('/basketball/match/diary', { date: ymd }, 3600000, 8000).catch(() => null)));
    ds.forEach(d => { if (d && Array.isArray(d.results)) okDays++; ((d && d.results) || []).forEach(x => { if (x && x.competition_id === comp && x.season_id && (x.match_time || 0) > best) { best = x.match_time || 0; v = String(x.season_id); } }); });
  }
  if (!v && !okDays) return null;   // v692: 일정표 조회 자체가 전부 실패 → '시즌 없음'으로 단정하지 않음(캐시도 안 함)
  _bskCompSeasonCache.set(comp, { t: Date.now(), v });
  return v;
}
const _bskStandingHandler = async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const comp = String(req.query.comp || '');
  if (!comp) return res.json({ found: false, error: 'no comp' });
  const reqSeason = String(req.query.season || '');   // 비어 있으면 현재 시즌 요청으로 간주
  // 공식 '정상(good)' 결과만 30분 즉시 재사용 — 단, 명시 시즌이 있으면 캐시 시즌이 일치할 때만.
  const hitc = _bskStandCache.get(comp);
  if (hitc && hitc.good && hitc.v && Date.now() - hitc.t < 1800000
      && (!reqSeason || _bskSeasonMatch(reqSeason, hitc.v.season))) return res.json(hitc.v);
  const nv = v => (v == null || v === '') ? null : (isNaN(+v) ? null : +v);
  let _slState = 'none', _noSeason = false;   // v692: 시즌 목록 응답 상태(공급사 '시즌 없음' 확인 vs 실패 구분)
  // ✅ 우선2: 공식 공급사 순위만 '정상 순위'로 사용(일부 diary 집계는 순위로 쓰지 않음).
  //   원문 스키마(docs.thesports.com 확인): 대회의 현재 시즌(season/list: is_current·has_table) →
  //   /basketball/season/recent/table/detail → results=[{scope,rows:[{team_id,position,won,lost,won_rate,points_avg,points_against_avg}]}]
  try {
    const sl = await tsFetch('/basketball/season/list', { uuid: comp }, 6 * 3600e3, 9000).catch(() => null);
    const seasons = (sl && sl.results) || [];
    _slState = !sl ? 'failed' : (tsDenied(sl) ? 'denied' : (Array.isArray(sl.results) ? (sl.results.length ? 'ok' : 'empty') : 'bad'));
    const withTable = seasons.filter(s => s && (s.has_table == 1));
    let season = withTable.find(s => s.is_current == 1)
      || withTable.slice().sort((a, b) => (+b.start_time || 0) - (+a.start_time || 0))[0]
      || seasons.find(s => s.is_current == 1) || seasons[0];
    if (!season || !season.id) { const dsid = await _bskSeasonFromDiary(comp).catch(() => null); if (dsid) season = { id: dsid, year: '' }; else if (dsid === '') _noSeason = true; }
    if (season && season.id) {
      const sd = await tsFetch('/basketball/season/recent/table/detail', { uuid: season.id }, 1800e3, 9000).catch(() => null);
      const tbls = (sd && sd.results) || [];
      const KL = TS_LANG['basketball'] || { team: {}, comp: {} };
      const cinfo = await bskCompInfo(comp).catch(() => null);
      // 행→테이블 변환(공통). team_id 이름/로고는 아래에서 일괄 해석 후 주입.
      const mkTable = (rows, nm) => rows.map(r => {
        const won = nv(r.won), lost = nv(r.lost);
        const played = (won != null && lost != null) ? (won + lost) : null;
        return { teamId: r.team_id, team: (nm[r.team_id] && nm[r.team_id].name) || '', teamKo: (KL.team && KL.team[r.team_id]) || '',
          logo: (nm[r.team_id] && nm[r.team_id].logo) || '', played, win: won, loss: lost,
          pct: (r.won_rate != null ? +(+r.won_rate).toFixed(3) : (played ? +(won / played).toFixed(3) : 0)),
          pf: (r.points_avg != null ? +(+r.points_avg).toFixed(1) : null), pa: (r.points_against_avg != null ? +(+r.points_against_avg).toFixed(1) : null),
          rank: nv(r.position) };
      }).filter(r => r.played != null);
      const sortTable = table => { table.sort((a, b) => (a.rank != null && b.rank != null) ? (a.rank - b.rank) : ((b.pct - a.pct) || (b.win - a.win))); table.forEach((r, i) => { if (r.rank == null) r.rank = i + 1; }); return table; };
      // 1) 단일 '정규/시즌' 순위표 우선 (일반 리그: NBA 등)
      const _s5 = tbls.filter(t => t && t.scope === 5 && (t.rows || []).length);
      const pickT = (_s5.length === 1 ? _s5[0] : null)   // 5=Regular season (단일). NBA처럼 동·서부 2개면 아래 그룹 처리
        || (_s5.length > 1 ? null : null)
        || (_s5.length ? null : tbls.find(t => t && t.scope === 1 && (t.rows || []).length))            // 1=Season
        || ((tbls.length === 1 && (tbls[0].rows || []).length) ? tbls[0] : null);
      if (pickT && (pickT.rows || []).length >= 2) {
        const rrows = pickT.rows;
        const nm = await bskResolveNames(rrows.map(r => r.team_id)).catch(() => ({}));
        const table = sortTable(mkTable(rrows, nm));
        if (table.length >= 2) {
          const v = { found: true, league: (cinfo && cinfo.name) || '', leagueKo: (KL.comp && KL.comp[comp]) || '', leagueLogo: (cinfo && cinfo.logo) || '', season: (season.year || ''), seasonId: season.id, table, src: 'official' };
          _bskStandCache.set(comp, { t: Date.now(), v, good: true });   // 검증된 정상 캐시
          return res.json(v);
        }
      }
      // 2) 조별 예선(FIBA 등): 여러 개의 그룹 테이블을 모두 묶어서 반환(AiScore처럼 그룹별 순위 표시).
      const grpTbls = _s5.length > 1 ? _s5 : tbls.filter(t => t && (t.rows || []).length);   // v676: NBA 동·서부(정규) 우선, 컵 대회 조(scope 3) 제외
      if (grpTbls.length >= 1) {
        const allIds = []; grpTbls.forEach(t => (t.rows || []).forEach(r => { if (r.team_id) allIds.push(r.team_id); }));
        const nm = await bskResolveNames(allIds).catch(() => ({}));
        const groups = grpTbls.map((t, gi) => {
          const table = sortTable(mkTable(t.rows, nm));
          const gname = (t.group && String(t.group)) || (t.name && String(t.name)) || (t.conference && String(t.conference)) || '';
          return { name: gname || ('Group ' + String.fromCharCode(65 + gi)), table };
        }).filter(gp => gp.table.length >= 1);
        if (groups.length) {
          // 단일 그룹이면 평면 table로도 제공(기존 렌더 호환), 복수면 groups로.
          const v = { found: true, league: (cinfo && cinfo.name) || '', leagueKo: (KL.comp && KL.comp[comp]) || '', leagueLogo: (cinfo && cinfo.logo) || '', season: (season.year || ''), seasonId: season.id,
            groups, table: (groups.length === 1 ? groups[0].table : []), src: 'official-groups' };
          _bskStandCache.set(comp, { t: Date.now(), v, good: true });
          return res.json(v);
        }
      }
    }
  } catch (e) { /* 아래: API-Sports 공식 → 검증된 정상 캐시 → 조회 실패 */ }
  // TheSports가 해당 대회 순위표를 제공하지 않을 때(원인 미확정: has_table=0 여부는 운영 원문으로 확인 필요)
  //   → 별도 순위 화면과 '동일 소스'인 API-Sports 공식 순위(정규시즌)로 폴백.
  //   (diary 집계가 아니라 공급사 공식 순위.) ⚠️ 과거 시즌 요청을 현재 시즌으로 대체하지 않는다:
  //   명시 시즌(reqSeason)이 있으면 API-Sports 응답 시즌이 '같은 시즌'일 때만 사용. API-Sports 순위는 정규시즌 기준.
  try {
    const leagueName = String(req.query.league || '');
    if (leagueName) {
      const ab = await rankBasketball(leagueName, reqSeason).catch(() => null);
      if (ab && ab.table && ab.table.length >= 2) {
        const abSeason = ab.season || '';
        const seasonOk = !reqSeason || _bskSeasonMatch(reqSeason, abSeason);   // 시즌 불일치 시 폴백 금지
        if (seasonOk) {
          const KL = TS_LANG['basketball'] || { team: {}, comp: {} };
          const table = ab.table.map(r => ({ teamId: r.teamId, team: r.team, teamKo: (KL.team && KL.team[r.teamId]) || '', logo: r.logo, played: r.played, win: r.win, loss: r.loss, pct: (r.pct != null ? parseFloat(r.pct) : (r.played ? +(r.win / r.played).toFixed(3) : 0)), pf: null, pa: null, rank: r.rank }));
          const v = { found: true, league: leagueName, leagueKo: (KL.comp && KL.comp[comp]) || '', leagueLogo: '', season: abSeason, scope: 'regular', table, src: 'apisports' };
          _bskStandCache.set(comp, { t: Date.now(), v, good: true });
          return res.json(v);
        }
      }
    }
  } catch (e) { /* 폴백 실패 → 캐시/조회실패 */ }
  // 공식 조회 실패 → 같은 대회의 '검증된 정상 캐시'(과거 공식 성공분) 우선 사용(나이 무관).
  //   단, 명시 시즌이 있으면 캐시 시즌이 '같은 시즌'일 때만(과거↔현재 혼동 방지).
  const cg = _bskStandCache.get(comp);
  if (cg && cg.good && cg.v && cg.v.table && cg.v.table.length
      && (!reqSeason || _bskSeasonMatch(reqSeason, cg.v.season))) return res.json(Object.assign({}, cg.v, { cached: true }));
  // v692 (4차): 공급사가 이 대회의 시즌을 '정상 응답으로' 0건 반환(season/list=[])하고 일정표에도 시즌 ID가 없으면 = 순위 미제공 확인(숨김 대상).
  //   (운영 원문: UBA p3glrwytoexqdyj → season/list results=[] · 경기 season_id 없음.) 실패·권한밖은 아래 재시도 유지.
  if (_slState === 'empty' && _noSeason) return res.json({ found: false, unavailable: true, reason: 'provider-no-season', evidence: { seasonList: 'empty', diarySeason: 'none' } });
  // 캐시도 없으면 '공식 순위 조회 실패' + 재시도. diary 집계를 정상 순위로 표시하지 않음.
  return res.json({ found: false, error: 'official-standing-failed', retry: true, evidence: { seasonList: _slState } });
};
app.get('/api/basketball/standing', _bskStandingHandler);
// v676: 내부 호출용(순위 메뉴) — API-Sports 폴백 없이 TheSports 공식표만.
function bskStandingTS(comp) { return new Promise(resolve => { _bskStandingHandler({ query: { comp } }, { set() {}, json(v) { resolve(v); } }).catch(() => resolve(null)); }); }
// ⚽ 팀 과거 경기 — 팀 정보 API가 비어도 diary 집계로 '그 전 기록'을 보여준다(이전 시즌까지). 30분 캐시.
const _fbTeamGamesCache = new Map();
app.get('/api/football/teamgames', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const tid = String(req.query.tid || '');
  if (!tid) return res.json({ found: false });
  const hit = _fbTeamGamesCache.get(tid);
  if (hit && Date.now() - hit.t < 1800000) return res.json(hit.v);
  const baseDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || '')) ? req.query.date : new Date().toISOString().slice(0, 10);
  const now = Date.now();
  const WANT = 15, MAX_DAYS = 220, BATCH = 12;
  const teamMap = {}, compMap = {}; const games = []; const seen = new Set();
  const ymdOf = i => new Date(Date.parse(baseDate + 'T12:00:00Z') - i * 864e5).toISOString().slice(0, 10).replace(/-/g, '');
  function ingest(d) {
    if (!d) return;
    ((d.results_extra || {}).team || []).forEach(t => { if (t && t.id) teamMap[t.id] = { name: t.name || '', logo: t.logo || '' }; });
    ((d.results_extra || {}).competition || []).forEach(c => { if (c && c.id) compMap[c.id] = { name: c.name || '', logo: c.logo || '' }; });
    (d.results || []).forEach(x => {
      if (!x || (x.home_team_id !== tid && x.away_team_id !== tid) || seen.has(x.id) || games.length >= WANT) return;
      const t = x.match_time ? x.match_time * 1000 : 0;
      const played = (Number(x.status_id) === 8) || (t && t < now - 3 * 3600e3);
      const hs = x.home_scores ? +x.home_scores[0] : null, as = x.away_scores ? +x.away_scores[0] : null;
      if (!played || hs == null || as == null || isNaN(hs) || isNaN(as)) return;
      seen.add(x.id);
      const isHome = x.home_team_id === tid; const my = isHome ? hs : as, op = isHome ? as : hs;
      games.push({ id: x.id, date: t, compId: x.competition_id || '', homeId: x.home_team_id, awayId: x.away_team_id, hs, as, res: my > op ? 'w' : (my < op ? 'l' : 'd'), isHome });
    });
  }
  try {
    for (let start = 0; start < MAX_DAYS && games.length < WANT; start += BATCH) {
      const days = []; for (let i = start; i < Math.min(start + BATCH, MAX_DAYS); i++) days.push(ymdOf(i));
      const ds = await Promise.all(days.map(ymd => tsFetch('/football/match/diary', { date: ymd }, 3600000, 8000).catch(() => null)));
      ds.forEach(ingest);
    }
    games.sort((a, b) => b.date - a.date);
    const KL = (TS_LANG['football'] || { team: {}, comp: {} });
    const nm = id => (teamMap[id] && teamMap[id].name) || '';
    const lgo = id => (teamMap[id] && teamMap[id].logo) || '';
    const cn = id => (compMap[id] && compMap[id].name) || '';
    let w = 0, d = 0, l = 0, gf = 0, ga = 0; games.slice(0, 10).forEach(m => { const my = m.isHome ? m.hs : m.as, op = m.isHome ? m.as : m.hs; if (m.res === 'w') w++; else if (m.res === 'l') l++; else d++; gf += my; ga += op; });
    const nn = Math.min(10, games.length) || 1;
    const v = { found: games.length > 0, tid, name: nm(tid), nameKo: (KL.team && KL.team[tid]) || '', logo: lgo(tid),
      summary: { w, d, l, n: Math.min(10, games.length), gf: +(gf / nn).toFixed(1), ga: +(ga / nn).toFixed(1) },
      games: games.map(m => ({ id: m.id, mid: m.id, date: m.date, league: cn(m.compId), leagueKo: (KL.comp && KL.comp[m.compId]) || '',
        homeId: m.homeId, awayId: m.awayId, hName: nm(m.homeId), aName: nm(m.awayId),
        hKo: (KL.team && KL.team[m.homeId]) || '', aKo: (KL.team && KL.team[m.awayId]) || '',
        hLogo: lgo(m.homeId), aLogo: lgo(m.awayId), hs: m.hs, as: m.as, res: m.res, isHome: m.isHome })) };
    if (games.length) _fbTeamGamesCache.set(tid, { t: Date.now(), v });
    res.json(v);
  } catch (e) { res.json({ found: false, error: String((e && e.message) || e) }); }
});
// ⚽ 리그명 → TheSports 대회 ID 해석(국가 힌트로 동명 구분). diary 스캔 + 캐시.
const FB_LEAGUE_HINT = {
  'premier league': { names: ['premierleague'], country: ['england'], notName: ['premierleague2', 'u21', 'u19', 'u18', 'u23', 'women', 'reserve'] },
  'la liga': { names: ['laliga', 'primeradivision', 'ligaespanola', 'laligaea'], country: ['spain'], notName: ['laliga2', 'segunda', 'women', 'femenina'] },
  'serie a': { names: ['seriea'], country: ['italy'], notName: ['serieb', 'women', 'femminile'] },
  'bundesliga': { names: ['bundesliga'], country: ['germany'], notName: ['2bundesliga', 'bundesliga2', '3liga', 'women', 'frauen', 'u19', 'u17'] },
  'ligue 1': { names: ['ligue1'], country: ['france'], notName: ['ligue2', 'women', 'feminine'] },
  'k league 1': { names: ['kleague1', 'kleague'], country: ['southkorea', 'korea', 'korearepublic'], notName: ['kleague2', 'women', 'wk'] },
  'j1 league': { names: ['j1league', 'j1'], country: ['japan'], notName: ['j2', 'j3', 'women', 'we'] },
  'saudi pro league': { names: ['saudiproleague', 'prolearue', 'saudileague'], country: ['saudiarabia', 'saudi'], notName: ['division1', 'women'], exact: ['saudiprofessionalleague'] },   // v728: TheSports 공식명 'Saudi Professional League'(운영 실측 id j1l4rjnh66nm7vx, 국가 필드 비어 있음) 정확 일치 허용
  'major league soccer': { names: ['majorleaguesoccer', 'mls'], country: ['usa', 'unitedstates', 'america'], notName: ['nextpro', 'usl', 'women'] },
  'uefa champions league': { names: ['uefachampionsleague', 'championsleague', 'ucleague'], country: [], notName: ['women', 'youth', 'u19', 'qualification', 'qualifying', 'conference', 'europa', 'futsal'] }
};
const _fbCompResolveCache = new Map();
async function _fbResolveCompByName(leagueName, baseDate) {
  const key = _nrm(leagueName);
  const hit = _fbCompResolveCache.get(key);
  if (hit && Date.now() - hit.t < 6 * 3600e3) return hit.v;
  const hint = FB_LEAGUE_HINT[String(leagueName || '').toLowerCase().trim()];
  const ymdOf = i => new Date(Date.parse(baseDate + 'T12:00:00Z') - i * 864e5).toISOString().slice(0, 10).replace(/-/g, '');
  const tally = {}; // compId -> {count, name}
  const nameOk = (cn) => {
    const n = _nrm(cn);
    if (hint) {
      if ((hint.notName || []).some(x => n.includes(x))) return false;
      return (hint.names || []).some(x => n.includes(x) || x.includes(n));
    }
    const target = _nrm(leagueName);
    return n && (n.includes(target) || target.includes(n));
  };
  try {
    for (let start = 0; start < 28; start += 14) {
      const days = []; for (let i = start; i < start + 14; i++) days.push(ymdOf(i));
      const ds = await Promise.all(days.map(ymd => tsFetch('/football/match/diary', { date: ymd }, 3600000, 8000).catch(() => null)));
      ds.forEach(d => {
        if (!d) return;
        const countries = {}; ((d.results_extra || {}).country || []).forEach(c => { if (c && c.id) countries[c.id] = _nrm(c.name); });
        ((d.results_extra || {}).competition || []).forEach(c => {
          if (!c || !c.id) return;
          if (!nameOk(c.name)) return;
          // 🌍 국가 힌트가 있으면 '정확히 그 국가'만 인정. 국가 미해석(빈 값)이면 제외 — 빈 문자열이 includes로 전부 통과되던 오매칭(예: 잉글랜드 EPL → 시에라리온 프리미어 리그) 방지.
          if (hint && hint.country && hint.country.length) { const cc = countries[c.country_id] || ''; const okc = !!cc && hint.country.some(x => cc === x || cc.includes(x) || (x.length > 3 && x.includes(cc))); if (!okc) return; }
          tally[c.id] = tally[c.id] || { count: 0, name: c.name }; tally[c.id].count++;
        });
      });
      if (Object.keys(tally).length) break;   // 찾았으면 더 넓히지 않음
    }
  } catch (e) {}
  const best = Object.keys(tally).sort((a, b) => tally[b].count - tally[a].count)[0] || '';
  _fbCompResolveCache.set(key, { t: Date.now(), v: best });
  return best;
}
// ===== ⚽ 축구 공식 순위표(TheSports) =====
//  배경: API-Football "Free" 플랜은 현재(2026~) 시즌 standings를 주지 않아 EPL 등 순위가 빈값이었음.
//  이미 구독 중인 TheSports로 라우팅: competition_id(경기 leagueId) → cur_season_id → season/recent/table/detail(공식표).
//  리그명만 있을 때는 대회목록(이름+국가)로 매핑. 국가 힌트(FB_LEAGUE_HINT)로 동명 리그(시에라리온 등) 오매칭 방지.
const _fbCompIdx = { t: 0, byId: new Map(), nameIdx: [] };
async function _fbLoadCompIdx() {
  if (_fbCompIdx.byId.size && Date.now() - _fbCompIdx.t < 6 * 3600e3) return _fbCompIdx;
  try {
    const [cl, co] = await Promise.all([
      tsFetch('/football/competition/additional/list', {}, 6 * 3600e3, 15000).catch(() => null),
      tsFetch('/football/country/list', {}, 24 * 3600e3, 12000).catch(() => null)
    ]);
    const comps = (cl && cl.results) || [];
    const ctrys = (co && co.results) || [];
    if (comps.length) {
      const ccName = new Map(), ccDisp = new Map(); ctrys.forEach(c => { if (c && c.id) { ccName.set(c.id, _nrm(c.name)); ccDisp.set(c.id, c.name || ''); } });
      const byId = new Map(), nameIdx = [];
      comps.forEach(c => {
        if (!c || !c.id) return;
        byId.set(c.id, c);
        nameIdx.push({ id: c.id, n: _nrm(c.name), sn: _nrm(c.short_name), cc: ccName.get(c.country_id) || '', ccd: ccDisp.get(c.country_id) || '', gender: c.gender || 1 });
      });
      _fbCompIdx.byId = byId; _fbCompIdx.nameIdx = nameIdx; _fbCompIdx.t = Date.now();
    }
  } catch (e) {}
  return _fbCompIdx;
}
function _fbMatchCompByName(idx, leagueName) {
  const hint = FB_LEAGUE_HINT[String(leagueName || '').toLowerCase().trim()];
  const target = _nrm(leagueName);
  if (!target) return '';
  for (const it of idx.nameIdx) {
    if (it.gender && it.gender !== 1) continue;                 // 남자부만(여자부 제외)
    const n = it.n, sn = it.sn;
    let nameOk;
    if (hint && (hint.exact || []).some(x => n === x)) return it.id;   // v728: 공식명 정확 일치(국가 필드 없음)
    if (hint) {
      if ((hint.notName || []).some(x => n.includes(x))) continue;
      nameOk = (hint.names || []).some(x => n.includes(x) || (sn && sn.includes(x)));
      if (nameOk && hint.country && hint.country.length) {
        const okc = it.cc && hint.country.some(x => it.cc === x || it.cc.includes(x) || (x.length > 3 && x.includes(it.cc)));
        if (!okc) continue;
      }
    } else {
      nameOk = n && (n === target || n.includes(target) || target.includes(n));
    }
    if (nameOk) return it.id;
  }
  return '';
}
// 유럽 톱리그(8~5월) 현시즌 라벨. 11월 → "2026-2027".
function _fbSeasonLabel() {
  const d = new Date(), y = d.getUTCFullYear(), m = d.getUTCMonth() + 1;
  const sy = (m >= 7) ? y : y - 1;
  return sy + '-' + (sy + 1);
}
function _fbCurYear() { const d = new Date(); return (d.getUTCMonth() + 1 >= 7) ? d.getUTCFullYear() : d.getUTCFullYear() - 1; }
// 과거 시즌 매핑: /football/season/list(대회ID+연도+순위표유무). 전역 목록(페이지네이션)이라 여러 페이지를 모아 compId로 필터.
//  byId: 시즌ID→{competition_id,...} 역색인(현재 시즌ID로 대회연결을 보정 — comp/additional id ↔ season/list id 불일치 대비).
const _fbSeasonList = { t: 0, byComp: new Map(), byId: new Map() };
async function _fbLoadSeasonList() {
  if (_fbSeasonList.byComp.size && Date.now() - _fbSeasonList.t < 12 * 3600e3) return _fbSeasonList;
  try {
    const m = new Map(), byId = new Map();
    // 최신 시즌은 뒤쪽 페이지에 있을 수 있어 여러 페이지 수집(마지막 페이지까지, 최대 20쪽). 12h 캐시.
    for (let page = 1; page <= 20; page++) {
      const r = await tsFetch('/football/season/list', { page: String(page) }, 12 * 3600e3, 15000).catch(() => null);
      const arr = (r && r.results) || [];
      if (!arr.length) break;
      arr.forEach(s => {
        if (!s || !s.competition_id) return;
        const rec = { id: s.id, competition_id: s.competition_id, year: String(s.year || ''), hasTable: !!s.has_table, isCur: !!s.is_current };
        const a = m.get(s.competition_id) || []; a.push(rec); m.set(s.competition_id, a);
        if (s.id) byId.set(s.id, rec);
      });
      if (arr.length < 1000) break;   // 마지막 페이지
    }
    if (m.size) { _fbSeasonList.byComp = m; _fbSeasonList.byId = byId; _fbSeasonList.t = Date.now(); }
  } catch (e) {}
  return _fbSeasonList;
}
// compId(및 현재시즌ID로 보정한 대회ID)에서 연도 매칭 시즌 탐색. 순위표 있는 시즌 우선.
async function _fbSeasonForYear(compId, year, curSeasonId) {
  const L = await _fbLoadSeasonList();
  const y = String(year);
  const pick = arr => { const c = (arr || []).filter(s => s.year === y || s.year.startsWith(y + '-') || s.year.startsWith(y)); return c.find(s => s.hasTable) || c[0] || null; };
  let hit = pick(L.byComp.get(compId));
  if (hit) return hit;
  // comp/additional의 대회ID와 season/list의 competition_id가 다를 수 있어, 현재시즌ID로 올바른 대회ID를 역추적해 재시도.
  if (curSeasonId && L.byId.has(curSeasonId)) {
    const realComp = L.byId.get(curSeasonId).competition_id;
    if (realComp && realComp !== compId) { hit = pick(L.byComp.get(realComp)); if (hit) return hit; }
  }
  return null;
}
// league: 리그명 또는 TheSports 대회 uuid. season: 선택 연도("2026"). 과거 시즌은 실데이터 있으면 연결, 없으면 'season-na'(현재로 대체 금지).
const _tsFetchedAt = new WeakMap();
async function rankFootballTS(league, season) {
  if (!TS_ON) return null;
  const s = String(league || '').trim();
  if (!s) return null;
  const idx = await _fbLoadCompIdx();
  if (!idx.byId.size) return null;
  let compId = idx.byId.has(s) ? s : _fbMatchCompByName(idx, s);   // leagueId(uuid) 직결 또는 리그명 매핑
  if (!compId) return null;
  const comp = idx.byId.get(compId);
  const curSeasonId = comp && comp.cur_season_id;
  let seasonId = curSeasonId;
  let seasonLabel = _fbSeasonLabel();
  // v729: 현재 시즌 표기를 공급사 시즌 목록의 실제 연도로(사우디 "2026-2027", K리그1·J1·MLS "2026"). 목록을 4초 안에 못 받으면 종전 표기 유지.
  try { const _L = await Promise.race([_fbLoadSeasonList(), new Promise(r => setTimeout(() => r(null), 4000))]); const _cs = _L && _L.byId && _L.byId.get(curSeasonId); if (_cs && _cs.year) seasonLabel = _cs.year; } catch (e) { }
  const reqY = String(season || '').match(/\d{4}/);
  if (reqY && +reqY[0] !== _fbCurYear()) {
    // 과거 시즌 요청: season/list에서 해당 연도 시즌 탐색(현재시즌ID로 대회ID 보정). 없거나 순위표 없으면 미제공(현재 시즌으로 대체하지 않음).
    const sInfo = await _fbSeasonForYear(compId, reqY[0], curSeasonId);
    if (!sInfo || !sInfo.id || !sInfo.hasTable) return { table: [], note: 'season-na', kind: 'football', season: reqY[0] };
    seasonId = sInfo.id; seasonLabel = sInfo.year || reqY[0];
  }
  if (!seasonId) return null;
  const r = await tsFetch('/football/season/recent/table/detail', { uuid: seasonId }, 600000, 9000).catch(() => null);
  const tables = (r && r.results && r.results.tables) || [];
  if (!tables.length) return (reqY && +reqY[0] !== _fbCurYear()) ? { table: [], note: 'season-na', kind: 'football', season: reqY[0] } : null;
  /* v726 (3차 통합 2단계): 한 시즌에 공식 단계 표가 여러 개(K리그1 = League 33R 12팀 + Championship/Relegation Playoffs 각 6팀)면
     종전엔 한 표로 합쳐 순위 번호로 정렬 → 정규·파이널 혼합(12/4 운영: 24행·12팀). 표마다 공식 단계명(/football/stage/list?uuid=stage_id)·그룹 번호를 붙여 분리.
     행은 삭제하지 않음(같은 팀이 정규·파이널 표에 각각 나옴). 표가 1개면 종전과 같음. */
  if (tables.length > 1) {
    const _stCache = (globalThis.__fbStageName = globalThis.__fbStageName || new Map());
    const sids = [...new Set(tables.map(t => t.stage_id).filter(Boolean))];
    await Promise.all(sids.map(async sid => { if (_stCache.has(sid)) return; const sl = await tsFetch('/football/stage/list', { uuid: sid }, 6 * 3600e3, 8000).catch(() => null);
      const st = ((sl && sl.results) || []).find(x => x && String(x.id) === String(sid)); if (st) _stCache.set(sid, { name: st.name || '', order: +st.order || 0 }); }));
    tables.forEach((t, ti) => { const st = _stCache.get(t.stage_id) || null; const gname = (st && st.name) || ('Stage ' + (ti + 1)); const gl = (+t.group > 0) ? (gname + ' · Group ' + t.group) : gname;
      (t.rows || []).forEach(rw => { rw.__grp = gl; rw.__go = (st ? st.order : 50) * 100 + (+t.group || 0); rw.__ti = ti; }); });
  }
  const rows0 = (tables.length === 1) ? (tables[0].rows || []) : [].concat(...tables.map(t => t.rows || []));
  const _srcUpd = rows0.reduce((m, rw) => Math.max(m, +rw.updated_at || 0), 0);
  if (r && !_tsFetchedAt.has(r)) _tsFetchedAt.set(r, Date.now());   // v680b: 우리 서버가 이 원본을 실제로 받아온 시각(캐시 객체 기준) — 공급사 updated_at과 구분   // v680: 공급사 순위표 갱신 시각(원본 그대로 전달 — 최신성 판단은 화면에서 '공급사 기준'으로만 표기)
  if (!rows0.length) return null;
  // 진출·강등 범례(색상) — promotion_id → {name,color}
  const promos = (r.results.promotions || []).reduce((o, p) => { if (p && p.id) o[p.id] = { name: p.name || '', color: p.color || '' }; return o; }, {});
  const nm = await tsNames(rows0.map(rw => rw.team_id));
  const num = v => (v == null ? null : +v);
  const table = rows0.slice().sort((a, b) => ((a.__go || 0) - (b.__go || 0)) || ((a.__ti || 0) - (b.__ti || 0)) || ((a.position || 99) - (b.position || 99))).map(rw => ({
    rank: rw.position, teamId: rw.team_id, group: rw.__grp || '',
    team: (nm[rw.team_id] && nm[rw.team_id].name) || '',
    logo: (nm[rw.team_id] && nm[rw.team_id].logo) || '',
    // 전체(all)
    played: num(rw.total), win: num(rw.won), draw: num(rw.draw), loss: num(rw.loss),
    points: num(rw.points), gd: num(rw.goal_diff), gf: num(rw.goals), ga: num(rw.goals_against),
    // 홈(home)
    hPlayed: num(rw.home_total), hWin: num(rw.home_won), hDraw: num(rw.home_draw), hLoss: num(rw.home_loss),
    hPoints: num(rw.home_points), hGd: num(rw.home_goal_diff), hGf: num(rw.home_goals), hGa: num(rw.home_goals_against), hRank: num(rw.home_position),
    // 원정(away)
    aPlayed: num(rw.away_total), aWin: num(rw.away_won), aDraw: num(rw.away_draw), aLoss: num(rw.away_loss),
    aPoints: num(rw.away_points), aGd: num(rw.away_goal_diff), aGf: num(rw.away_goals), aGa: num(rw.away_goals_against), aRank: num(rw.away_position),
    deduct: num(rw.deduct_points) || 0, note: rw.note || '',
    promo: (rw.promotion_id && promos[rw.promotion_id]) ? promos[rw.promotion_id] : null,
    form: ''   // ⚠️ 최근5: 현 TheSports 플랜은 팀별 최근경기 엔드포인트 미인증 → 미제공(임의 생성 금지)
  }));
  /* v684: 공급사 순위표가 최근 종료 경기를 아직 반영하지 않았는지 확인(계산·보정 금지 — 건수만 알림).
     같은 대회(competition_id)에서 status 8(종료)이고 킥오프+2h 가 공급사 순위 최종 갱신(updated_at max) 이후인 경기 수. */
  let pendingFinished = null, pendingSample = [];
  try {
    if (_srcUpd) {
      const days = []; for (let k = 0; k < 4; k++) { const d = new Date(Date.now() - k * 864e5); days.push(d.toISOString().slice(0, 10).replace(/-/g, '')); }
      const ds = await Promise.all(days.map(ymd => tsFetch('/football/match/diary', { date: ymd }, 900000, 8000).catch(() => null)));
      const seen = new Set(); let cnt = 0;
      ds.forEach(d => { ((d && d.results) || []).forEach(m => { if (!m || seen.has(m.id)) return; seen.add(m.id);
        if (String(m.competition_id) !== String(compId) || Number(m.status_id) !== 8) return;
        if ((+m.match_time || 0) > _srcUpd) {   /* v685: 킥오프가 공급사 최종 갱신 이후인 종료 경기만(갱신 시점에 진행 중이던 경기는 반영 여부 불명 → 제외). v684 '킥오프+2h' 기준은 아스널–맨시티 오탐 */ cnt++; if (pendingSample.length < 12) pendingSample.push({ id: m.id, t: new Date(m.match_time * 1000).toISOString(), home: m.home_team_id, away: m.away_team_id }); } }); });
      pendingFinished = cnt;
    }
  } catch (e) { pendingFinished = null; }
  return { table, pendingFinished, pendingSample, kind: 'football', season: seasonLabel, seasonId, compId, compName: (comp && comp.name) || '', source: 'thesports', srcUpdatedAt: _srcUpd ? new Date(_srcUpd * 1000).toISOString() : '', srcUpdatedField: 'rows[].updated_at (max)', serverFetchedAt: new Date(_tsFetchedAt.get(r) || Date.now()).toISOString(), promotions: Object.values(promos), splits: true, formNa: true };
}
// ========================================================================
// 🔎 탐색(리그·팀·선수 찾기) — TheSports 전용. 라이브 피드와 캐시·호출 분리.
//   축구: comp 카탈로그(실제 compId) + season table 로 팀 enumerate(순위표 보유 리그).
//   농구: AB_RANK_ID(실제 compId: NBA=12·KBL=91·WKBL=92·EuroLeague=120) + season/list + table.
//   야구: /baseball/competition/list + season table (대칭 엔드포인트 — 플랜 미인증. 미수신 시 '준비 중').
//   ⚠️ 원칙: 확인된 ID/엔드포인트만 사용. 추정 생성 금지. 오늘 경기 유무와 무관하게 동작(카탈로그/최근시즌 기준).
// ========================================================================
// 주요 리그 우선순위(종목별). 축구는 comp 카탈로그에서 이름+국가힌트로 실제 compId 를 런타임 해석(캐시).
const DISCOVER_FB = [
  { key: 'epl',     label: 'English Premier League', ko: '프리미어리그',  flag: '🏴',  match: 'premier league' },
  { key: 'laliga',  label: 'Spanish La Liga',        ko: '라리가',        flag: '🇪🇸', match: 'la liga' },
  { key: 'bundes',  label: 'German Bundesliga',      ko: '분데스리가',    flag: '🇩🇪', match: 'bundesliga' },
  { key: 'seriea',  label: 'Italian Serie A',        ko: '세리에 A',      flag: '🇮🇹', match: 'serie a' },
  { key: 'ligue1',  label: 'French Ligue 1',         ko: '리그 1',        flag: '🇫🇷', match: 'ligue 1' },
  { key: 'ucl',     label: 'UEFA Champions League',  ko: '챔피언스리그',  flag: '🇪🇺', match: 'uefa champions league' },
  { key: 'k1',      label: 'K League 1',             ko: 'K리그1',        flag: '🇰🇷', match: 'k league 1' },
  { key: 'j1',      label: 'J1 League',              ko: 'J1리그',        flag: '🇯🇵', match: 'j1 league' }   // v676: 가시와 등 J1 팀이 검색 색인(123팀)에 없던 원인
];
//  ⚠️ 농구 대회 UUID 는 하드코딩하지 않는다(숫자 12/91/… 는 API-Sports ID라 TheSports엔 무효).
//     diary(results_extra.competition)의 실제 TheSports comp id를 bskLeagueAlias로 식별해 해석(검증된 엔드포인트).
const DISCOVER_BK = [
  { key: 'nba',  alias: 'NBA',        label: 'NBA',        ko: 'NBA',        flag: '🇺🇸' },
  { key: 'kbl',  alias: 'KBL',        label: 'KBL',        ko: 'KBL',        flag: '🇰🇷' },
  { key: 'wkbl', alias: 'WKBL',       label: 'WKBL',       ko: 'WKBL (여)',  flag: '🇰🇷', gender: 'W' },
  { key: 'el',   alias: 'EuroLeague', label: 'EuroLeague', ko: '유로리그',   flag: '🇪🇺' }
];
// 농구 주요 대회 → 실제 TheSports comp uuid 해석. 최근 날짜 diary 를 훑어 results_extra.competition 에서 식별. 12h 캐시.
async function _bskResolveMajorComps() {
  const cached = _discGet('bk:compids', 12 * 3600e3); if (cached) return cached;
  const want = {}; DISCOVER_BK.forEach(x => { want[x.alias] = null; });
  const offs = [0, -1, -2, -3, -5, -7, -10, -14, -21];
  for (const off of offs) {
    if (Object.values(want).every(Boolean)) break;
    const ymd = new Date(Date.now() + off * 864e5).toISOString().slice(0, 10).replace(/-/g, '');
    const d = await tsFetch('/basketball/match/diary', { date: ymd }, 6 * 3600e3, 9000).catch(() => null);
    const comps = (d && d.results_extra && d.results_extra.competition) || [];
    comps.forEach(c => {
      if (!c || !c.id) return;
      const alias = bskLeagueAlias(c.name || c.short_name || '');
      if (want.hasOwnProperty(alias) && !want[alias]) want[alias] = { id: c.id, name: c.name || c.short_name || '', logo: c.logo || '' };
    });
  }
  return _discSet('bk:compids', want);
}
const _discCache = new Map();   // key -> { t, v }
function _discGet(k, maxAge) { const h = _discCache.get(k); return (h && Date.now() - h.t < maxAge) ? h.v : null; }
function _discSet(k, v) { _discCache.set(k, { t: Date.now(), v }); return v; }

// 축구 주요 리그 → 실제 compId 해석(카탈로그 기반, 6h 캐시).
async function discoverFootballLeagues() {
  const cached = _discGet('fb:major', 6 * 3600e3); if (cached) return cached;
  const idx = await _fbLoadCompIdx();
  if (!idx.byId.size) return [];
  const out = [];
  for (const L of DISCOVER_FB) {
    const compId = _fbMatchCompByName(idx, L.match);
    if (!compId) continue;
    const c = idx.byId.get(compId) || {};
    out.push({ id: compId, key: L.key, name: L.label, nameKo: L.ko, flag: L.flag, logo: c.logo || '', country: c.ccd || '', sport: 'football', tier: 'major', gender: 'M' });
  }
  return _discSet('fb:major', out);
}
// 축구 국가별 전체 리그(남자부, 카탈로그). 국가명 표시 + 리그 수. 24h 캐시.
async function discoverFootballCountries() {
  const cached = _discGet('fb:ctry', 12 * 3600e3); if (cached) return cached;
  const idx = await _fbLoadCompIdx();
  if (!idx.byId.size) return [];
  const majorIds = new Set((await discoverFootballLeagues()).map(x => x.id));
  const byC = new Map();
  for (const it of idx.nameIdx) {
    if (it.gender && it.gender !== 1) continue;        // 남자부만(여자부 뒤쪽 라운드)
    const c = idx.byId.get(it.id); if (!c) continue;
    const cname = it.ccd || '(기타)';
    const a = byC.get(cname) || []; a.push({ id: c.id, name: c.name || '', logo: c.logo || '', major: majorIds.has(c.id) }); byC.set(cname, a);
  }
  const arr = [...byC.entries()].map(([country, leagues]) => ({ country, count: leagues.length, leagues: leagues.sort((a, b) => a.name.localeCompare(b.name)) }))
    .sort((a, b) => b.count - a.count);
  return _discSet('fb:ctry', arr);
}
// 농구 주요 리그 — 실제 compId 로 대회명/로고 보강.
async function discoverBasketballLeagues() {
  const cached = _discGet('bk:major', 6 * 3600e3); if (cached) return cached;
  const resolved = await _bskResolveMajorComps().catch(() => ({}));
  const out = [];
  for (const L of DISCOVER_BK) {
    const r = resolved[L.alias];
    if (!r || !r.id) continue;                 // 미해석(최근 경기 없음) → 노출 안 함(추정 금지)
    let logo = r.logo;
    if (!logo) { const ci = await bskCompInfo(r.id).catch(() => null); if (ci) logo = ci.logo || ''; }
    out.push({ id: r.id, key: L.key, name: r.name || L.label, nameKo: L.ko, flag: L.flag, logo: logo || '', sport: 'basketball', tier: 'major', gender: L.gender || 'M' });
  }
  return _discSet('bk:major', out);
}

// 야구 주요 대회(MLB·KBO·NPB) → 실제 comp uuid. 야구는 비시즌 대비 넓은 창으로 diary 스캔. 12h 캐시.
const DISCOVER_BB = [
  { key: 'mlb', re: /mlb|major league/i, label: 'MLB', ko: 'MLB', flag: '🇺🇸' },
  { key: 'kbo', re: /\bkbo\b|korea/i,    label: 'KBO', ko: 'KBO', flag: '🇰🇷' },
  { key: 'npb', re: /npb|nippon|japan/i, label: 'NPB', ko: 'NPB', flag: '🇯🇵' }
];
async function _bbResolveMajorComps() {
  const cached = _discGet('bb:compids', 12 * 3600e3); if (cached) return cached;
  const found = {};
  const offs = [0, -3, -7, -14, -21, -30, -45, -60, -90, -120];
  for (const off of offs) {
    if (DISCOVER_BB.every(x => found[x.key])) break;
    const ymd = new Date(Date.now() + off * 864e5).toISOString().slice(0, 10).replace(/-/g, '');
    const d = await tsFetch('/baseball/match/diary', { date: ymd }, 6 * 3600e3, 9000).catch(() => null);
    const comps = (d && d.results_extra && d.results_extra.competition) || [];
    DISCOVER_BB.forEach(T => { if (found[T.key]) return; const c = comps.find(x => x && x.id && T.re.test(String(x.name || x.short_name || ''))); if (c) found[T.key] = { id: c.id, name: c.name || c.short_name || '', logo: c.logo || '' }; });
  }
  return _discSet('bb:compids', found);
}
// 팀 enumerate(순위표 미제공 대회용) — 해당 대회 diary(시즌 창)에서 team_id 수집 → 팀 이름/로고 해석.
//  야구·농구 공통. 검증된 diary 엔드포인트만 사용(가짜 생성 없음, 시즌 표기).
async function _diaryTeamsOfComp(sport, compId) {
  const ck = 'dteams:' + sport + ':' + compId; const cached = _discGet(ck, 6 * 3600e3); if (cached) return cached;
  const path = sport === 'hockey' ? 'ice_hockey' : sport;   // v693: 하키 공급사 경로는 ice_hockey
  const ids = new Set(); let season = ''; const nameMap = {}; let deniedRun = 0;
  for (let i = 0; i <= 200; i += (i < 60 ? 1 : 10)) {   // v677 W03: 최근 60일은 매일(10일 간격 표본은 리그 일부 팀만 잡힘)
    const dt = new Date(Date.now() - i * 864e5); const ymd = dt.toISOString().slice(0, 10).replace(/-/g, '');
    const d = await tsFetch('/' + path + '/match/diary', { date: ymd }, 6 * 3600e3, 8000).catch(() => null);
    if (d && (d.code === 405 || /scope|permission/i.test(String(d.msg || d.err || '')))) { if (++deniedRun >= 3) break; continue; }   // v693: 권한 밖 연속 → 과거 조회 중단
    deniedRun = 0;
    ((d && d.results_extra && d.results_extra.team) || []).forEach(t => { if (t && t.id && t.name) nameMap[t.id] = { name: t.name, logo: t.logo || '' }; });
    const rows = (d && d.results) || [];
    rows.forEach(m => { if (m && (String(m.competition_id || '') === String(compId) || String(m.unique_tournament_id || '') === String(compId))) { if (m.home_team_id) ids.add(m.home_team_id); if (m.away_team_id) ids.add(m.away_team_id); if (!season) season = String(dt.getUTCFullYear()); } });
    if (ids.size >= 40) break;
  }
  const idArr = [...ids];
  let teams = [];
  if (sport === 'basketball') {
    const nm = await bskResolveNames(idArr).catch(() => ({}));
    teams = idArr.map(id => ({ id, name: (nm[id] && nm[id].name) || '', logo: (nm[id] && nm[id].logo) || '' }));
  } else {
    const miss = idArr.filter(id => !nameMap[id]);
    for (let i = 0; i < miss.length; i += 8) {
      const chunk = miss.slice(i, i + 8);
      const got = await Promise.all(chunk.map(id => tsFetch('/' + path + '/team/list', { uuid: id }, 24 * 3600e3, 8000).then(r => (r && r.results && r.results[0]) || null).catch(() => null)));
      got.forEach((tdat, k) => { if (tdat) nameMap[chunk[k]] = { name: tdat.name || tdat.short_name || '', logo: tdat.logo || '' }; });
    }
    teams = idArr.map(id => ({ id, name: (nameMap[id] && nameMap[id].name) || '', logo: (nameMap[id] && nameMap[id].logo) || '' }));
  }
  const out = { teams: teams.filter(t => t.name), seasonUsed: season };
  return _discSet(ck, out);
}

// v693 (5차): 배구·하키 '찾기' — 일정표(diary)에 실제로 등장한 대회(unique_tournament)만 공급사 ID로 수집(이름 추정·가상 생성 없음).
//   주요 리그는 이름/ID 규칙으로 상단 배치, 나머지는 국가별. 하키 diary 권한(2026-11-01~) 밖 날짜는 조회 중단.
const DISCOVER_VH = {
  volleyball: { path: 'volleyball', major: [
    { key: 'kr-m', ids: ['kn54qldhe9nrvy9'], ko: 'V리그 남자부', flag: '🇰🇷' }, { key: 'kr-w', ids: ['d23xmvzhowyqg8n'], ko: 'V리그 여자부', flag: '🇰🇷' },
    { key: 'tr-m', re: /efeler/i, ko: '튀르키예 남자 리그', flag: '🇹🇷' }, { key: 'tr-w', re: /sultanlar/i, ko: '튀르키예 여자 리그', flag: '🇹🇷' },
    { key: 'it-m', re: /^superlega/i, ko: '이탈리아 슈퍼레가', flag: '🇮🇹' }, { key: 'pl-m', re: /plusliga/i, ko: '폴란드 플러스리가', flag: '🇵🇱' },
    { key: 'cev', re: /cev champions league/i, ko: 'CEV 챔피언스리그', flag: '🇪🇺' } ] },
  hockey: { path: 'ice_hockey', major: [
    { key: 'nhl', re: /^nhl$|national hockey league/i, ko: 'NHL', flag: '🇺🇸' }, { key: 'khl', re: /^khl$|kontinental/i, ko: 'KHL', flag: '🇷🇺' },
    { key: 'shl', re: /^shl$|swedish hockey league/i, ko: 'SHL', flag: '🇸🇪' }, { key: 'ahl', re: /^ahl$|american hockey league/i, ko: 'AHL', flag: '🇺🇸' },
    { key: 'liiga', re: /^liiga$/i, ko: '리가(핀란드)', flag: '🇫🇮' }, { key: 'del', re: /^del$|deutsche eishockey/i, ko: 'DEL(독일)', flag: '🇩🇪' },
    { key: 'nl', re: /^national league$/i, ko: '내셔널리그(스위스)', flag: '🇨🇭' } ] }
};
async function discoverDiaryLeagues(sport) {
  const cfg = DISCOVER_VH[sport]; if (!cfg) return null;
  const cached = _discGet('vh:' + sport, 6 * 3600e3); if (cached) return cached;
  const comps = {}; let ok = 0, denied = 0, failed = 0;
  for (const off of [0, -1, -2, -3, -4, -5, -6, -7, -10, -14, -21, -28]) {
    const ymd = new Date(Date.now() + off * 864e5).toISOString().slice(0, 10).replace(/-/g, '');
    const d = await tsFetch('/' + cfg.path + '/match/diary', { date: ymd }, 6 * 3600e3, 8000).catch(() => null);
    if (!d) { failed++; if (failed >= 3 && !ok) break; continue; }   // 공급사 장애 → 반복 호출 중단
    if (d.code === 405 || /scope|permission/i.test(String(d.msg || d.err || ''))) { denied++; if (denied >= 2) break; continue; }
    ok++;
    const ex = d.results_extra || {}; const ctry = {};
    (ex.country || []).forEach(c => { if (c && c.id) ctry[c.id] = c.name || ''; });
    (ex.unique_tournament || ex.competition || []).forEach(c => { if (c && c.id && !comps[c.id]) comps[c.id] = { id: c.id, name: c.name || '', logo: c.logo || '', country: ctry[c.country_id] || c.country || '', n: 0 }; });
    (d.results || []).forEach(m => { const id = m.unique_tournament_id || m.competition_id; if (comps[id]) comps[id].n++; });
  }
  const all = Object.values(comps).filter(c => c.name && c.n > 0);
  const used = new Set(); const major = [];
  cfg.major.forEach(M => { const c = all.find(x => !used.has(x.id) && ((M.ids && M.ids.includes(x.id)) || (M.re && M.re.test(x.name)))); if (c) { used.add(c.id); let disp = c.name; if (sport === 'volleyball') { const d0 = tsLeagueDisplay('volleyball', c.name, c.country) || c.name; disp = (/^Volleyball League( Women)?$/i.test(c.name) && !c.country && !TS_VB_KR_TOURN.has(c.id)) ? c.name : d0; } major.push({ id: c.id, key: M.key, name: c.name, disp, nameKo: M.ko, flag: M.flag, logo: c.logo, sport, tier: 'major', gender: /women|여자|female/i.test(c.name) || /-w$/.test(M.key) ? 'W' : 'M' }); } });
  const byC = {};
  all.filter(c => !used.has(c.id)).sort((a, b) => b.n - a.n).forEach(c => { const k = c.country || '기타'; (byC[k] = byC[k] || []).push({ id: c.id, name: c.name, logo: c.logo, country: c.country, sport, tier: 'other', gender: /women|female/i.test(c.name) ? 'W' : 'M' }); });
  const countries = Object.keys(byC).sort().map(k => ({ country: k, leagues: byC[k] }));
  const out = { major, countries, scan: { ok, denied, failed } };
  if (ok > 0) _discSet('vh:' + sport, out);
  return out;
}
// GET /api/discover/leagues?sport=football|basketball|baseball
app.get('/api/discover/leagues', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const sport = String(req.query.sport || 'football').toLowerCase();
  try {
    if (sport === 'football') {
      const [major, countries] = await Promise.all([discoverFootballLeagues(), discoverFootballCountries()]);
      return res.json({ sport, major, countries, src: 'thesports' });
    }
    if (sport === 'basketball') {
      const major = await discoverBasketballLeagues();
      return res.json({ sport, major, countries: [], note: 'bk-countries-na', src: 'thesports' });
    }
    if (sport === 'baseball') {
      const cached = _discGet('bb:major', 6 * 3600e3);
      if (cached) return res.json({ sport, major: cached, countries: [], src: 'thesports' });
      const resolved = await _bbResolveMajorComps().catch(() => ({}));
      const major = [];
      DISCOVER_BB.forEach(T => { const r = resolved[T.key]; if (r && r.id) major.push({ id: r.id, name: r.name || T.label, nameKo: T.ko, flag: T.flag, logo: r.logo || '', sport: 'baseball', tier: 'major', gender: 'M' }); });
      if (major.length) _discSet('bb:major', major);
      return res.json({ sport, major, countries: [], note: major.length ? undefined : 'bb-catalog-unverified', src: 'thesports' });
    }
    if (sport === 'volleyball' || sport === 'hockey') {   // v693
      const r = await discoverDiaryLeagues(sport);
      if (!r || !r.scan || !r.scan.ok) return res.json({ sport, major: [], countries: [], note: 'diary-unavailable', retry: true, scan: r && r.scan, src: 'thesports' });
      return res.json({ sport, major: r.major, countries: r.countries, scan: r.scan, src: 'thesports' });
    }
    return res.json({ sport, major: [], countries: [], note: 'sport-na' });
  } catch (e) { return res.json({ error: String((e && e.message) || e), major: [], countries: [] }); }
});

// GET /api/discover/teams?sport=&league=<compId>&season=
//  축구/농구: season table rows → 팀(id·name·logo). 순위표 보유 리그 기준. seasonUsed 명시.
app.get('/api/discover/teams', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const sport = String(req.query.sport || 'football').toLowerCase();
  const league = String(req.query.league || '');
  const season = String(req.query.season || '');
  if (!league) return res.json({ teams: [], error: 'no league' });
  const ck = sport + ':' + league + ':' + season;
  const cached = _discGet('teams:' + ck, 30 * 60e3); if (cached) return res.json(cached);
  try {
    if (sport === 'football') {
      const r = await rankFootballTS(league, season).catch(() => null);
      if (!r) return res.json(_discSet('teams:' + ck, { teams: [], note: 'no-table', sport, league }));
      const teams = (r.table || []).filter(x => x.teamId).map(x => ({ id: x.teamId, name: x.team || '', logo: x.logo || '' }));
      // 중복 팀(그룹/조별 중복) 제거 — teamId 기준.
      const seen = new Set(), uniq = [];
      teams.forEach(t => { if (!seen.has(t.id)) { seen.add(t.id); uniq.push(t); } });
      return res.json(_discSet('teams:' + ck, { teams: uniq, seasonUsed: r.season || '', note: (r.note || (uniq.length ? '' : 'no-table')), compName: r.compName || '', sport, league, src: 'thesports' }));
    }
    if (sport === 'basketball') {
      const sl = await tsFetch('/basketball/season/list', { uuid: league }, 6 * 3600e3, 9000).catch(() => null);
      const seasons = (sl && sl.results) || [];
      let pick = null;
      if (season) pick = seasons.find(s => String(s.year || '').indexOf(season) === 0) || null;
      if (!pick) pick = seasons.find(s => s.is_current) || seasons.find(s => s.has_table) || seasons[0] || null;
      // v677 W03: season/list가 빈 대회(WKBL 실측 array(0)) → 실제 경기의 season_id로 현재 시즌 확인(순위 메뉴와 같은 출처)
      if (!pick && !season) { const dsid = await _bskSeasonFromDiary(league).catch(() => ''); if (dsid) pick = { id: dsid, year: '' }; }
      let teams = [], seasonUsed = '';
      if (pick && pick.id) {
        const td = await tsFetch('/basketball/season/recent/table/detail', { uuid: pick.id }, 30 * 60e3, 9000).catch(() => null);
        // v677 W03: 응답 results는 '표 배열'(운영 실측) — results.tables로만 읽어 항상 0팀 → 10일 간격 diary 표본(4팀)으로 떨어지던 원인
        const _res = td && td.results;
        const tablesAll = Array.isArray(_res) ? _res : ((_res && _res.tables) || []);
        const _s5 = tablesAll.filter(t => t && t.scope === 5);
        const tables = _s5.length ? _s5 : tablesAll;
        const rows = [].concat(...tables.map(t => t.rows || []));
        const ids = [...new Set(rows.map(r => r.team_id).filter(Boolean))];
        const nm = await bskResolveNames(ids).catch(() => ({}));
        teams = ids.map(id => ({ id, name: (nm[id] && nm[id].name) || '', logo: (nm[id] && nm[id].logo) || '' })).filter(x => x.name);
        seasonUsed = String(pick.year || '');
      }
      // 순위표가 없거나(예: NBA) 비면 diary에서 팀 enumerate(검증된 엔드포인트).
      if (!teams.length) { const dt = await _diaryTeamsOfComp('basketball', league).catch(() => ({ teams: [] })); teams = (dt.teams || []).slice().sort((a, b) => String(a.name).localeCompare(String(b.name))); seasonUsed = seasonUsed || dt.seasonUsed || ''; }
      return res.json(_discSet('teams:' + ck, { teams, seasonUsed, note: teams.length ? '' : 'no-table', sport, league, src: 'thesports' }));
    }
    if (sport === 'baseball') {
      // 야구 팀 enumerate: 순위표 엔드포인트 미인증 → 해당 대회 diary(시즌 창)에서 팀 수집(team/list로 이름 해석).
      const bt = await _diaryTeamsOfComp('baseball', league).catch(() => ({ teams: [] }));
      const teams = (bt.teams || []).slice().sort((a, b) => String(a.name).localeCompare(String(b.name)));
      return res.json(_discSet('teams:' + ck, { teams, seasonUsed: bt.seasonUsed || '', note: teams.length ? '' : 'bb-teams-unverified', sport, league, src: 'thesports' }));
    }
    if (sport === 'volleyball' || sport === 'hockey') {   // v693: 일정표 기반 팀 목록(공급사 팀 ID·이름)
      const vt = await _diaryTeamsOfComp(sport, league).catch(() => ({ teams: [] }));
      const teams = (vt.teams || []).slice().sort((a, b) => String(a.name).localeCompare(String(b.name)));
      return res.json(_discSet('teams:' + ck, { teams, seasonUsed: vt.seasonUsed || '', note: teams.length ? '' : 'no-recent-matches', sport, league, src: 'thesports-diary' }));
    }
    return res.json({ teams: [], note: 'sport-na' });
  } catch (e) { return res.json({ teams: [], error: String((e && e.message) || e) }); }
});

// 🔎 통합 검색 — 한글 별칭 사전(검증된 주요 클럽). 정규화 키(소문자·공백제거) → 검색 토큰(한글/약칭 포함).
//   ⚠️ 확인된 별칭만. 유사 이름으로 서로 다른 팀 병합 금지. 성인/유스 구분(이 사전은 성인 1군만).
const DISC_TEAM_ALIAS = {
  'arsenal': ['아스널', '아스날', '거너스'],
  'manchesterunited': ['맨유', '맨체스터유나이티드', '맨체스터 유나이티드', 'man utd', 'manutd'],
  'manchestercity': ['맨시티', '맨체스터시티', '맨체스터 시티', 'man city', 'mancity'],
  'liverpool': ['리버풀'],
  'chelsea': ['첼시'],
  'tottenhamhotspur': ['토트넘', '토트넘홋스퍼', '토트넘 홋스퍼', '스퍼스', 'spurs'],
  'newcastleunited': ['뉴캐슬', '뉴캐슬유나이티드'],
  'astonvilla': ['아스톤빌라', '아스톤 빌라', '애스턴빌라'],
  'westhamunited': ['웨스트햄', '웨스트햄유나이티드'],
  'evertonfc': ['에버튼'], 'everton': ['에버튼'],
  'realmadrid': ['레알마드리드', '레알 마드리드', '레알'],
  'barcelona': ['바르셀로나', '바르샤', 'fc바르셀로나', 'fcbarcelona'],
  'atleticomadrid': ['아틀레티코마드리드', '아틀레티코', '아틀레티코 마드리드'],
  'sevillafc': ['세비야'], 'sevilla': ['세비야'],
  'valenciacf': ['발렌시아'], 'valencia': ['발렌시아'],
  'bayernmunich': ['바이에른뮌헨', '바이에른 뮌헨', '뮌헨', 'fc바이에른'], 'bayernmunchen': ['바이에른뮌헨', '뮌헨'],
  'borussiadortmund': ['도르트문트', '보루시아도르트문트', 'bvb'],
  'bayerleverkusen': ['레버쿠젠', '바이어레버쿠젠'],
  'rbleipzig': ['라이프치히', 'rb라이프치히'],
  'juventus': ['유벤투스', '유베'],
  'intermilan': ['인터밀란', '인터', 'fc인테르', 'internazionale'], 'internazionale': ['인터밀란', '인터'],
  'acmilan': ['ac밀란', '밀란', 'acmilan'], 'milan': ['밀란'],
  'napoli': ['나폴리'],
  'asroma': ['as로마', '로마'], 'roma': ['로마'],
  'parissaintgermain': ['파리생제르맹', '파리', 'psg', '생제르맹'],
  'olympiquemarseille': ['마르세유', '올림피크마르세유'],
  'olympiquelyonnais': ['리옹', '올림피크리옹'], 'lyon': ['리옹'],
  'asmonaco': ['모나코'], 'monaco': ['모나코']
};
// v678: WKBL 팀 한글 별칭(TheSports 팀 ID 기준 — 이름 추정 연결 아님)
const DISC_BSK_ALIAS = {
  'gpxwrx5tongqyk0': ['저장 광사', '광사', '절강동양의약', 'Zhejiang Guangsha', 'Zhejiang Lions'], 'p3glrwyt591qdyj': ['심천 마르코 폴로', '선전'], 'e4wyrn1tny1q86p': ['지우타이 농촌상업은행', '지린'], 'e4wyrn1tn11q86p': ['나진 토우파이수지우', '난징'], 'vjxm8xtg055q6od': ['닝보 틴고', '닝보'], 'vl7oqd4tkjpq510': ['신장 일라이트', '신장'], 'e4wyrn1tpv0q86p': ['베이징 콩구'], 'v2y8m4pt9v2ml07': ['베이징 베이치', '베이징 덕스', '서우강'],   // v748: 옛 공급사 표기는 검색 별칭
  '23xmv1to37ymg8n': ['허페이', '푸젠 푸톈싱파', 'Hefei'],   // v747 (④): 옛 표기는 검색 별칭으로 유지 · v750: v748에서 같은 줄 주석 뒤로 밀려 빠졌던 항목 복구
  'y39mp4t5lxpmojx': ['산둥 예비팀', '산둥 고속', 'Shandong Reserves', '山东英雄队预备队'], 'l7oqd4t6y4pq510': ['제강 라이온즈 예비팀'], 'y0or5gt4gnwqwzv': ['심천 레오파드 예비팀'],
  'gpxwrx5t49wqyk0': ['BNK 썸', 'BNK썸', '부산 BNK', 'BNK'], '56ypq3ktyg9md7o': ['삼성생명', '용인 삼성생명', '삼성생명 블루밍스'],
  'jednm9kty6dryox': ['KB스타즈', 'KB 스타즈', '청주 KB'], 'gpxwrx5t87kqyk0': ['우리은행', '아산 우리은행', '우리은행 우리WON'],
  '9k82re8t7z8repz': ['하나은행', '부천 하나은행', '하나은행 하나원큐'], '4zp5rzktv0pr82w': ['신한은행', '인천 신한은행', '신한은행 에스버드', '신한']
};
function _discAliasFor(name) { return DISC_TEAM_ALIAS[_nrm(name)] || []; }

// v737: 대회 약칭(실제 TheSports 대회 ID 기준) — 'EPL'·'NBA'·'KBL' 등 약칭으로 정확한 대회가 먼저 나오게.
const _DISC_LG_ALIAS = {
  'jednm9whz0ryox8': ['EPL', 'Premier League', 'PL', '프리미어리그', 'EPL리그', '프리미어 리그'], 'vl7oqdehlyr510j': ['LaLiga', 'La Liga', '라리가'],
  'gy0or5jhg6qwzv3': ['Bundesliga', '분데스리가'], '4zp5rzghp5q82w1': ['Serie A', '세리에A', '세리에 A'], 'yl5ergphnzr8k0o': ['Ligue 1', '리그앙', '리그1'],
  'z8yomo4h7wq0j6l': ['UCL', 'Champions League', '챔피언스리그', '챔스'], 'gy0or5jhlxgqwzv': ['K리그', 'K League', 'K리그1'], 'z318q66hl1qo9jd': ['J리그', 'J1', 'J1리그'],
  'kn54qllhg2qvy9d': ['MLS', '메이저리그사커'], 'j1l4rjnh66nm7vx': ['사우디 프로리그', 'Saudi Pro League', 'SPL']
};
/* v747 (③): V리그 14팀 — TheSports 팀 ID·대회 ID 기준(12/8 운영 배구 목록에서 팀 ID↔대회 확인). 한글명·별칭은 표시·검색어 인식용.
   배구 선수단·선수 목록은 현재 계약에서 'URL is not authorized'(12/8 확인)라 팀만 색인. */
const DISC_VB_TEAMS = [
  ['56ypq3xh9lvqd7o', 'Suwon KEPCO Vixtorm', '수원 한국전력 빅스톰', 'm', ['한국전력', '한전', 'KEPCO', '빅스톰']],
  ['z318q67h9k3ro9j', 'Cheonan Hyundai Capital Skywalkers', '천안 현대캐피탈 스카이워커스', 'm', ['현대캐피탈', '스카이워커스']],
  ['gpxwrxdh4zlmyk0', 'Samsung Blue Fangs', '대전 삼성화재 블루팡스', 'm', ['삼성화재', '블루팡스']],
  ['gy0or58hyyerwzv', 'KAL Jumbos', '인천 대한항공 점보스', 'm', ['대한항공', '점보스', 'Korean Air']],
  ['j1l4rjdhw6vr7vx', 'KB Stars', '의정부 KB손해보험 스타즈', 'm', ['KB손해보험', 'KB손보', 'KB Insurance']],
  ['l965mkdhjzkr1ge', 'Woori', '서울 우리카드 우리WON', 'm', ['우리카드', 'Woori Card']],
  ['l965mkdhv5zr1ge', 'Rush & Cash', '안산 OK저축은행 읏맨', 'm', ['OK저축은행', 'OK금융그룹', '읏맨']],
  ['8y39mpwhx9dqojx', 'Hyundai E&C Hillstate Women', '수원 현대건설 힐스테이트', 'w', ['현대건설', '힐스테이트']],
  ['9k82redh51eqepz', 'IBK Women', '화성 IBK기업은행 알토스', 'w', ['IBK기업은행', 'IBK', '기업은행', '알토스']],
  ['e4wyrn3hj9nm86p', 'Expressway Co Women', '김천 한국도로공사 하이패스', 'w', ['한국도로공사', '도로공사', '하이패스', 'Hi-pass']],
  ['kn54qldhgg8rvy9', 'GS Caltex Women', '서울 GS칼텍스 KIXX', 'w', ['GS칼텍스', '지에스칼텍스']],
  ['n54qldh3k5orvy9', 'AI Peppers Women', '광주 페퍼저축은행 AI페퍼스', 'w', ['페퍼저축은행', '페퍼스']],
  ['p3glrwjh808qdyj', 'Incheon Heungkuk Pink Spiders Women', '인천 흥국생명 핑크스파이더스', 'w', ['흥국생명', '핑크스파이더스']],
  ['p3glrwjh8z9qdyj', 'Daejeon KGC Women', '대전 정관장 레드스파크스', 'w', ['정관장 레드스파크스', '레드스파크스', '정관장 배구']]
].map(([id, name, nameKo, g, aliases]) => ({ type: 'team', id, name, nameKo, logo: '', sport: 'volleyball', league: g === 'm' ? 'V리그 남자부' : 'V리그 여자부', leagueId: g === 'm' ? 'kn54qldhe9nrvy9' : 'd23xmvzhowyqg8n', aliases }));
/* v750 (② 중국 농구 검색): 운영 v748 검색 색인(indexedTeams 223)에 중국 농구 팀이 0건 — 색인은 축구 주요 리그·농구 주요 대회(NBA·KBL·WKBL 등)·V리그만 수집.
   → 수집 경로에 중국 대회(CBA·CNBL·CBDL·WCBA) 순위표를 추가하고, 순위표가 없는 대회도 찾을 수 있게 팀 ID로 확인한 28팀(운영 농구 목록 12/1~12/11 팀 ID↔영문명·대회)을 직접 색인.
   한글명은 TS_KO_FIX(팀 ID 기준), 옛 공급사 표기는 DISC_BSK_ALIAS(검색 별칭) — 한글명·영문명·옛 이름 모두 같은 팀 ID로 연결. */
const DISC_CN_BSK_COMPS = { ngy0or5gteqwzv3: 'CBA', kz8yomovtdq0j6l: 'CNBL', z8yomovt092q0j6: 'CBDL', '1v2y8m4ptoml074': 'WCBA' };
const DISC_CN_BSK_EN = { gpxwrx5tongqyk0: ['Zhejiang Guangsha Lions', 'ngy0or5gteqwzv3'], '23xmv1to37ymg8n': ['Hefei Kuangfeng', 'kz8yomovtdq0j6l'], v2y8m4pt9v2ml07: ['Beijing Shougang Ducks', 'ngy0or5gteqwzv3'], e4wyrn1tpv0q86p: ['Beijing Royal Fighters', 'ngy0or5gteqwzv3'],
  p3glrwyt591qdyj: ['Shenzhen Leopards', 'ngy0or5gteqwzv3'], e4wyrn1tn11q86p: ['Nanjing Monkey Kings', 'ngy0or5gteqwzv3'], e4wyrn1tny1q86p: ['Jilin Northeast Tigers', 'ngy0or5gteqwzv3'], vjxm8xtg055q6od: ['Ningbo Rockets', 'ngy0or5gteqwzv3'], vl7oqd4tkjpq510: ['Xinjiang Flying Tigers', 'ngy0or5gteqwzv3'],
  '2y8m4ptj082ml07': ['Shanghai Sharks Reserves', 'z8yomovt092q0j6'], dj2ry7tyvgzr1zp: ['Nanjing Monkey Kings Reserves', 'z8yomovt092q0j6'], '2y8m4ptj0g2ml07': ['Jiangsu Kendiya Reserves', 'z8yomovt092q0j6'], l7oqd4t6y4pq510: ['Zhejiang Lions Reserves', 'z8yomovt092q0j6'],
  zp5rzkt7yp0r82w: ['Zhejiang Chouzhou Reserves', 'z8yomovt092q0j6'], n54ql7te58drvy9: ['Beijing Beiqi Reserves', 'z8yomovt092q0j6'], y39mp4t5lxpmojx: ['Shandong Hi-Speed Reserves', 'z8yomovt092q0j6'], '23xmv1tovkgmg8n': ['Sichuan Blue Whales Reserves', 'z8yomovt092q0j6'],
  '3glrwytw9pgqdyj': ['Guangdong Southern Tigers Reserves', 'z8yomovt092q0j6'], y0or5gt4gnwqwzv: ['Shenzhen Leopards Reserves', 'z8yomovt092q0j6'], jw2r02tn52oqz84: ['Chongqing Suke', 'kz8yomovtdq0j6l'], n54ql7teo1prvy9: ['Hong Kong Bulls', 'kz8yomovtdq0j6l'], '23xmv1ton98mg8n': ['Jiangxi Daqian', 'kz8yomovtdq0j6l'],
  d23xmv1tz1xmg8n: ['Zhejiang Chouzhou Bank Women', '1v2y8m4ptoml074'], x7lm73tk504r2wd: ['Fujian Xiamen Women', '1v2y8m4ptoml074'], kn54ql7ty35rvy9: ['Guangdong Vermilion Birds (W)', '1v2y8m4ptoml074'], '56ypq3ktj8vmd7o': ["Sichuan Jinqiang Women's", '1v2y8m4ptoml074'],
  gpxwrx5tw08qyk0: ['Dalian Women', '1v2y8m4ptoml074'], '9vjxm8xtoogq6od': ['Jiangsu Nangang Women', '1v2y8m4ptoml074'] };
function _discCnBskTeams() { const ko = (TS_KO_FIX.basketball && TS_KO_FIX.basketball.team) || {};
  return Object.keys(DISC_CN_BSK_EN).map(id => ({ type: 'team', id, name: DISC_CN_BSK_EN[id][0], nameKo: ko[id] || '', logo: '', sport: 'basketball', league: DISC_CN_BSK_COMPS[DISC_CN_BSK_EN[id][1]] || '', leagueId: DISC_CN_BSK_EN[id][1], aliases: (DISC_BSK_ALIAS[id] || []).concat([DISC_CN_BSK_EN[id][0]]) })); }
// 검색 인덱스 — 리그는 즉시(카탈로그 캐시), 팀은 백그라운드 빌드(검색이 매번 무거운 호출 안 하도록).
let _discLeagues = null, _discTeams = null, _discTeamsBuilding = false;
async function _discLeaguesIndex() {
  if (_discLeagues && Date.now() - _discLeagues.t < 3600e3) return _discLeagues.v;
  const leagues = [];
  try {
    const fbMajor = await discoverFootballLeagues();
    const fbCtry = await discoverFootballCountries();
    fbMajor.forEach(l => leagues.push({ type: 'league', id: l.id, name: l.name, nameKo: l.nameKo || '', flag: l.flag || '', sport: 'football', tier: 'major' }));
    fbCtry.forEach(c => (c.leagues || []).forEach(l => leagues.push({ type: 'league', id: l.id, name: l.name, nameKo: '', flag: '', sport: 'football', country: c.country })));
    const bk = await discoverBasketballLeagues().catch(() => []);
    bk.forEach(l => leagues.push({ type: 'league', id: l.id, name: l.name, nameKo: l.nameKo || '', flag: l.flag || '', sport: 'basketball', tier: 'major' }));
  } catch (e) {}
  _discLeagues = { t: Date.now(), v: leagues };
  return leagues;
}
// 팀 인덱스: 캐시 있으면 반환, 없으면 백그라운드 빌드 시작하고 현재값(또는 [])을 즉시 반환. 축구 주요리그 참가팀.
function _discTeamsIndex() {
  if (_discTeams && Date.now() - _discTeams.t < 3600e3) return _discTeams.v;
  if (!_discTeamsBuilding) {
    _discTeamsBuilding = true;
    (async () => {
      try {
        const fbMajor = await discoverFootballLeagues();
        const results = await Promise.all(fbMajor.map(lg => rankFootballTS(lg.id, '').catch(() => null)));
        const seen = new Set(), teams = [];
        results.forEach((r, i) => { const lg = fbMajor[i]; (r && r.table || []).forEach(row => { if (!row.teamId || seen.has(row.teamId)) return; seen.add(row.teamId); teams.push({ type: 'team', id: row.teamId, name: row.team || '', logo: row.logo || '', sport: 'football', league: (r && r.compName) || lg.name, aliases: _discAliasFor(row.team) }); }); });
        // v678: 농구 주요 대회(NBA·KBL·WKBL 등) 팀도 검색 인덱스에 포함 — 종전엔 축구 팀만 색인돼 'BNK'·'신한' 검색 0건(운영 실측 indexedTeams 143)
        try {
          const bkL = await discoverBasketballLeagues().catch(() => []);
          const bkT = await Promise.all(bkL.map(l => bskStandingTS(l.id).catch(() => null)));
          bkT.forEach((v, i) => {
            const rows = v && v.found ? (v.groups && v.groups.length ? v.groups.flatMap(g => g.table) : (v.table || [])) : [];
            rows.forEach(row => { if (!row.teamId || seen.has(row.teamId)) return; seen.add(row.teamId);
              teams.push({ type: 'team', id: row.teamId, name: row.team || '', nameKo: row.teamKo || '', logo: row.logo || '', sport: 'basketball', league: bkL[i].name, leagueId: bkL[i].id, aliases: (DISC_BSK_ALIAS[row.teamId] || []) }); });
          });
        } catch (e) {}
        try {   // v750 (②): 중국 대회 순위표 팀(수집 경로 추가) + 팀 ID 확인 28팀(순위표 없는 대회 포함). 한글명은 팀 ID 기준 정정값 우선, 중국어뿐인 번역값은 버림.
          const _ko = (TS_KO_FIX.basketball && TS_KO_FIX.basketball.team) || {};
          _discCnBskTeams().forEach(t => { if (!seen.has(t.id)) { seen.add(t.id); teams.push(t); } });
          const cIds = Object.keys(DISC_CN_BSK_COMPS); const cT = await Promise.all(cIds.map(id => bskStandingTS(id).catch(() => null)));
          cT.forEach((v, i) => { const rows = v && v.found ? (v.groups && v.groups.length ? v.groups.flatMap(g => g.table) : (v.table || [])) : [];
            rows.forEach(row => { if (!row.teamId || seen.has(row.teamId)) return; seen.add(row.teamId); const k0 = row.teamKo || ''; const nk = _ko[row.teamId] || (_koNameOk(k0) ? k0 : '');
              teams.push({ type: 'team', id: row.teamId, name: row.team || '', nameKo: nk, logo: row.logo || '', sport: 'basketball', league: DISC_CN_BSK_COMPS[cIds[i]], leagueId: cIds[i], aliases: (DISC_BSK_ALIAS[row.teamId] || []) }); }); });
        } catch (e) {}
        (typeof DISC_VB_TEAMS !== 'undefined' ? DISC_VB_TEAMS : []).forEach(t => { if (!seen.has(t.id)) { seen.add(t.id); teams.push(Object.assign({}, t)); } });   // v747 (③)
        _discTeams = { t: Date.now(), v: teams };
      } catch (e) {} finally { _discTeamsBuilding = false; }
    })();
  }
  return (_discTeams && _discTeams.v) || [];
}
// 부팅 후 워밍(사용자 첫 검색 전에 인덱스 준비).
setTimeout(() => { _discLeaguesIndex().catch(() => {}); _discTeamsIndex(); }, 9000);

// GET /api/discover/search?q=&sport=
app.get('/api/discover/search', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const q = String(req.query.q || '').trim();
  const spf = String(req.query.sport || '').toLowerCase();
  if (q.length < 1) return res.json({ q, leagues: [], teams: [], players: [], note: 'empty-q' });
  try {
    const idx = { leagues: await _discLeaguesIndex(), teams: _discTeamsIndex() };
    const warming = !_discTeams;   // 팀 인덱스 준비 중 표시
    // ⚠️ 한글 보존 정규화(_nrm은 한글을 제거해 빈 문자열이 되어 전부 매칭되는 버그) — 공백·구두점만 제거, 글자/숫자(유니코드) 유지.
    const _nrmS = s => String(s || '').toLowerCase().replace(/\s+/g, '').replace(/[.\-_'’·]/g, '');
    const qn = _nrmS(q);
    if (!qn) return res.json({ q, leagues: [], teams: [], players: [], note: 'empty-q' });
    const hay = o => [o.name, o.nameKo || '', ...(o.aliases || []), ...(_DISC_LG_ALIAS[o.id] || [])].map(_nrmS).filter(Boolean);
    /* v737 (1차 ②): 정확한 대회·구단 먼저. 종전엔 공백을 지운 문자열 부분일치라 'EPL'이 'Youth League Play-offs'(leagueplay)에,
       'NBA'가 'Sinhan Bank'(sinhanbank)에 걸리고, 정확한 대회는 순서 보장이 없었음.
       점수: 완전일치·약칭 100 > 이름 시작 80 > 낱말 시작 60 > 한 낱말 안 부분일치 30(라틴 3자↑·한글 2자↑). 낱말을 건너뛰는 일치는 버림.
       유스·아카데미·리저브·여자·2군·플레이오프 등은 검색어에 그 말이 없으면 -40. 주요 대회·색인 팀 +10. */
    const _qWords = q.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC').split(/[\s\-_.·]+/).filter(Boolean);
    const _subRe = /\bU-?\s?(1[0-9]|2[0-3])\b|youth|academy|reserve|\bII\b|\bB\b|women|\bwomen's|girls|junior|juvenil|primavera|amateur|play-?offs?|qualif|여자|유스|2군|리저브/i;
    const _qSub = _subRe.test(q);
    const score = o => {
      const nm = String(o.name || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC');
      const h = hay(o); let sc = 0;
      if (h.some(x => x === qn)) sc = 100;
      else if (h.some(x => x.indexOf(qn) === 0)) sc = 80;
      else {
        const words = nm.split(/[\s\-_.·/()]+/).filter(Boolean);
        if (_qWords.length && words.some((w, i) => _qWords.every((qw, k) => words[i + k] && words[i + k].indexOf(qw) === 0))) sc = 60;
        else if (/[\uac00-\ud7a3\u3040-\u30ff\u4e00-\u9fff]/.test(qn) ? h.some(x => x.includes(qn)) : (qn.length >= 3 && words.some(w => w.includes(qn)) || [o.nameKo || '', ...(o.aliases || [])].map(_nrmS).some(x => x && x.includes(qn)))) sc = 30;
      }
      if (!sc) return 0;
      if (!_qSub && _subRe.test(String(o.name || ''))) sc -= 40;
      if (o.tier === 'major' || o.type === 'team') sc += 10;
      return sc;
    };
    const rank = arr => arr.filter(o => !spf || o.sport === spf).map(o => ({ o, s: score(o) })).filter(x => x.s > 0).sort((a, b) => b.s - a.s).map(x => Object.assign({ match: x.s }, x.o));
    const leagues = rank(idx.leagues).slice(0, 20);
    const teams = rank(idx.teams).slice(0, 30);
    // 선수 전역 검색: TheSports 전역 선수검색 엔드포인트 미인증 → 미지원(선수단에서 접근). 정직 표기.
    res.json({ q, leagues, teams, players: [], playersNote: 'player-search-na', warming: warming && !teams.length, src: 'thesports', indexedTeams: idx.teams.length });
  } catch (e) { res.json({ q, leagues: [], teams: [], players: [], error: String((e && e.message) || e) }); }
});

/* v737 (1차 통합 검색): 선수 이름 → TheSports 공식 선수단(team/squad/list)의 실제 선수로 연결.
   - 이름표(12개 언어 표기)는 '검색어 인식'에만 씀. 선수 ID·소속팀·번호·포지션은 매번 실제 선수단에서 찾은 값만 씀(고정 입력 없음).
   - leagues: 선수단을 찾아볼 대회(TheSports 대회 ID) 순서. 그 뒤 검색 색인(주요 리그) 팀도 확인. 끝내 없으면 '선수단에서 찾지 못함'.
   - 배구·하키는 공급사 선수단 경로가 없어 '미제공'. */
// v737: 대회 순위표가 비면(독일·이탈리아·프랑스 'no-table' 운영 실측) UEFA 챔피언스리그(z8yomo4h7wq0j6l) 참가 팀 선수단도 확인
const PLAYER_DIR = [
  { k: 'ronaldo', pid: 'j1l4rjnhpgxm7vx', sport: 'football', sq: ['cristiano ronaldo'], leagues: ['j1l4rjnh66nm7vx'], names: ['호날두', '크리스티아누 호날두', 'Cristiano Ronaldo', 'Ronaldo', 'CR7', 'クリスティアーノ・ロナウド', 'ロナウド', 'C罗', '克里斯蒂亚诺·罗纳尔多', '罗纳尔多', '羅納度', 'क्रिस्टियानो रोनाल्डो', 'रोनाल्डो', 'คริสเตียโน โรนัลโด', 'โรนัลโด', 'Криштиану Роналду', 'Роналду'] },
  { k: 'messi', pid: 'p3glrw7hv73qdyj', sport: 'football', sq: ['lionel messi'], leagues: ['kn54qllhg2qvy9d'], names: ['메시', '리오넬 메시', 'Lionel Messi', 'Messi', 'Leo Messi', 'リオネル・メッシ', 'メッシ', '梅西', '利昂内尔·梅西', '美斯', 'लियोनेल मेसी', 'मेसी', 'ลิโอเนล เมสซี', 'เมสซี', 'Лионель Месси', 'Месси'] },
  { k: 'son', pid: 'y39mp1h5yjwmojx', sport: 'football', sq: ['son heung-min', 'heung-min son'], leagues: ['kn54qllhg2qvy9d'], names: ['손흥민', 'Son Heung-min', 'Heung-min Son', 'Son Heungmin', 'ソン・フンミン', '孫興慜', '孙兴慜', 'सोन ह्युंग-मिन', 'सोन ह्यूंग-मिन', 'ซน ฮึง-มิน', 'ซน ฮึงมิน', 'Сон Хын Мин', 'Сон Хынмин'] },
  { k: 'mbappe', pid: 'pxwrxlhze0dryk0', sport: 'football', sq: ['kylian mbappe'], leagues: ['vl7oqdehlyr510j'], names: ['음바페', '킬리안 음바페', 'Kylian Mbappé', 'Mbappé', 'Mbappe', 'キリアン・エムバペ', 'エムバペ', 'ムバッペ', '姆巴佩', '基利安·姆巴佩', 'किलियन एम्बाप्पे', 'एम्बाप्पे', 'คีลียาน เอ็มบัปเป', 'เอ็มบัปเป', 'Килиан Мбаппе', 'Мбаппе'] },
  { k: 'haaland', pid: '2y8m4zhzd27ql07', sport: 'football', sq: ['erling haaland'], leagues: ['jednm9whz0ryox8'], names: ['홀란드', '엘링 홀란드', '홀란', 'Erling Haaland', 'Haaland', 'Håland', 'アーリング・ハーランド', 'ハーランド', '哈兰德', '埃尔林·哈兰德', 'एर्लिंग हालैंड', 'हालैंड', 'เออร์ลิง ฮาลันด์', 'ฮาลันด์', 'Эрлинг Холанд', 'Холанд'] },
  { k: 'salah', pid: 'pxwrxlh1o1yryk0', sport: 'football', sq: ['mohamed salah'], leagues: ['jednm9whz0ryox8', 'j1l4rjnh66nm7vx', 'z8yomo4h7wq0j6l'], names: ['살라', '모하메드 살라', 'Mohamed Salah', 'Salah', 'Mo Salah', 'モハメド・サラー', 'サラー', '萨拉赫', '穆罕默德·萨拉赫', 'मोहम्मद सलाह', 'सलाह', 'โมฮาเหม็ด ซาลาห์', 'ซาลาห์', 'Мохамед Салах', 'Салах'] },
  { k: 'kane', pid: 'ednm9wh9z22ryox', sport: 'football', sq: ['harry kane'], leagues: ['gy0or5jhg6qwzv3', 'jednm9whz0ryox8', 'z8yomo4h7wq0j6l'], names: ['케인', '해리 케인', 'Harry Kane', 'Kane', 'ハリー・ケイン', 'ケイン', '凯恩', '哈里·凯恩', 'हैरी केन', 'केन', 'แฮร์รี เคน', 'เคน', 'Гарри Кейн', 'Кейн'] },
  { k: 'neymar', sport: 'football', sq: ['neymar', 'neymar jr', 'neymar junior'], leagues: ['4zp5rzgh9zq82w1', 'j1l4rjnh66nm7vx'], names: ['네이마르', 'Neymar', 'Neymar Jr', 'ネイマール', '内马尔', 'नेमार', 'เนย์มาร์', 'Неймар'] },
  { k: 'yamal', pid: '4jwq2ghxjzkvm0v', sport: 'football', sq: ['lamine yamal'], leagues: ['vl7oqdehlyr510j'], names: ['야말', '라민 야말', 'Lamine Yamal', 'Yamal', 'ラミン・ヤマル', 'ヤマル', '亚马尔', '拉明·亚马尔', 'लामिन यामल', 'यामल', 'ลามีน ยามาล', 'ยามาล', 'Ламин Ямаль', 'Ямаль'] },
  { k: 'bellingham', pid: '3glrw7hj71ldqdy', sport: 'football', sq: ['jude bellingham'], leagues: ['vl7oqdehlyr510j'], names: ['벨링엄', '주드 벨링엄', 'Jude Bellingham', 'Bellingham', 'ジュード・ベリンガム', 'ベリンガム', '贝林厄姆', '裘德·贝林厄姆', 'जूड बेलिंगहैम', 'बेलिंगहैम', 'จูด เบลลิงแฮม', 'เบลลิงแฮม', 'Джуд Беллингем', 'Беллингем'] },
  { k: 'vinicius', pid: '1l4rjnhe42vm7vx', sport: 'football', sq: ['vinicius', 'vinicius junior', 'vinicius jr'], leagues: ['vl7oqdehlyr510j'], names: ['비니시우스', '비니시우스 주니오르', 'Vinícius Júnior', 'Vinicius Junior', 'Vinícius', 'Vini Jr', 'ヴィニシウス', 'ヴィニシウス・ジュニオール', '维尼修斯', '维尼修斯·儒尼奥尔', 'विनीसियस जूनियर', 'विनीसियस', 'วินิซิอุส', 'วินิซิอุส จูเนียร์', 'Винисиус', 'Винисиус Жуниор'] },
  { k: 'lewandowski', pid: '2y8m4zh3x11ql07', sport: 'football', sq: ['robert lewandowski'], leagues: ['vl7oqdehlyr510j', 'j1l4rjnh66nm7vx', 'kn54qllhg2qvy9d', 'z8yomo4h7wq0j6l'], names: ['레반도프스키', '로베르트 레반도프스키', 'Robert Lewandowski', 'Lewandowski', 'ロベルト・レヴァンドフスキ', 'レヴァンドフスキ', '莱万多夫斯基', '莱万', 'रॉबर्ट लेवांडोव्स्की', 'लेवांडोव्स्की', 'โรเบิร์ต เลวานดอฟสกี', 'เลวานดอฟสกี', 'Роберт Левандовски', 'Левандовски'] },
  { k: 'leekangin', pid: 'l7oqdehed20r510', sport: 'football', sq: ['lee kang-in', 'kang-in lee'], leagues: ['vl7oqdehlyr510j', 'yl5ergphnzr8k0o', 'z8yomo4h7wq0j6l'], names: ['이강인', 'Lee Kang-in', 'Kang-in Lee', 'Lee Kangin', 'イ・ガンイン', '李刚仁', '李康仁', 'ली कांग-इन', 'อี คัง-อิน', 'Ли Кан Ин'] },
  { k: 'kimminjae', pid: '4wyrn4h7evnq86p', sport: 'football', sq: ['kim min-jae', 'min-jae kim'], leagues: ['gy0or5jhg6qwzv3', 'z8yomo4h7wq0j6l'], names: ['김민재', 'Kim Min-jae', 'Min-jae Kim', 'Kim Minjae', 'キム・ミンジェ', '金玟哉', '金敏载', 'किम मिन-जे', 'คิม มิน-แจ', 'Ким Мин Чжэ', 'Ким Минджэ'] },
  { k: 'kubo', pid: '23xmvkhxn9zqg8n', sport: 'football', sq: ['takefusa kubo'], leagues: ['vl7oqdehlyr510j'], names: ['쿠보', '구보 다케후사', '쿠보 타케후사', 'Takefusa Kubo', 'Kubo', '久保建英', '久保', 'ताकेफुसा कुबो', 'कुबो', 'ทาเกฟูซะ คูโบะ', 'คูโบะ', 'Такэфуса Кубо', 'Кубо'] },
  { k: 'morant', pid: 'z8yomovtnpeq0j6', sport: 'basketball', sq: ['ja morant'], leagues: ['nba'], names: ['모랜트', '자 모랜트', 'Ja Morant', 'Morant', 'ジャ・モラント', 'モラント', '莫兰特', '贾·莫兰特', 'जा मोरेंट', 'จา มอแรนต์', 'Джа Морант', 'Морант'] },
  { k: 'doncic', pid: 'jednm9kt365ryox', sport: 'basketball', sq: ['luka doncic'], leagues: ['nba'], names: ['돈치치', '루카 돈치치', 'Luka Dončić', 'Luka Doncic', 'Doncic', 'ルカ・ドンチッチ', 'ドンチッチ', '东契奇', '卢卡·东契奇', 'लुका डोनसिक', 'ลูกา ดอนชิช', 'Лука Дончич', 'Дончич'] },
  { k: 'lebron', pid: 'z318q6ntpkjmo9j', sport: 'basketball', sq: ['lebron james'], leagues: ['nba'], names: ['르브론', '르브론 제임스', 'LeBron James', 'LeBron', 'レブロン・ジェームズ', 'レブロン', '勒布朗·詹姆斯', '勒布朗', 'लेब्रोन जेम्स', 'เลอบรอน เจมส์', 'Леброн Джеймс', 'Леброн'] },
  { k: 'curry', pid: 'p4jwq25ty01q0ve', sport: 'basketball', sq: ['stephen curry'], leagues: ['nba'], names: ['커리', '스테판 커리', '스테픈 커리', 'Stephen Curry', 'Steph Curry', 'Curry', 'ステフィン・カリー', 'カリー', '库里', '斯蒂芬·库里', 'स्टीफन करी', 'สเตฟเฟน เคอร์รี', 'Стефен Карри', 'Карри'] },
  { k: 'parkjeonga', sport: 'volleyball', sq: [], leagues: [], names: ['박정아', 'Park Jeong-ah', 'Park Jeong-a', 'Park Jung-ah', 'Jeong-ah Park', 'パク・チョンア', '朴贞娥'] },   // v747 (③): 검색어 인식만 — 선수 ID 미확보(배구 선수 경로 미인증)
  { k: 'choijeongmin', sport: 'volleyball', sq: [], leagues: [], names: ['최정민', 'Choi Jeong-min', 'Choi Jung-min', 'Jeong-min Choi', 'チェ・ジョンミン', '崔贞珉'] },
  { k: 'kangsohwi', sport: 'volleyball', sq: [], leagues: [], names: ['강소휘', 'Kang So-hwi', 'Kang Sohwi', 'カン・ソフィ', '姜素辉'] },
  { k: 'mcdavid', sport: 'hockey', sq: [], leagues: [], names: ['맥데이비드', '코너 맥데이비드', 'Connor McDavid', 'McDavid', 'コナー・マクデビッド', '麦克戴维', 'कॉनर मैकडेविड', 'คอนเนอร์ แม็คเดวิด', 'Коннор Макдэвид', 'Макдэвид'] }
];
/* v747 (③): 배구 선수 자료 확인 범위 — 12/8 운영 프로브(anyprobe) 결과. 모두 'URL is not authorized to access'. */
const VB_PLAYER_SCOPE = { date: '2026-12-08', endpoints: ['/volleyball/team/squad/list', '/volleyball/player/list', '/volleyball/player/with_stat/list', '/volleyball/match/lineup/detail', '/volleyball/match/player_stats/list'], result: 'not-authorized' };
const _plNorm = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').normalize('NFC').toLowerCase().replace(/[\s·・\-‐\.​'’]/g, '');
// 검색어 → 이름표 항목. 표기 ⊃ 입력(2글자↑) 또는 입력 ⊃ 표기(표기 3글자↑ — '리'처럼 짧은 표기가 아무 입력에나 걸리지 않게).
function plDirMatch(q) {
  const qn = _plNorm(q); if (qn.length < 2) return [];
  return PLAYER_DIR.filter(d => d.names.some(n => { const nn = _plNorm(n); return nn && (nn.indexOf(qn) >= 0 || (nn.length >= 3 && qn.indexOf(nn) >= 0)); }));
}
const _plSquadCache = new Map();   // sport|teamId → { t, players }
async function _plSquad(sport, tid) {
  const ck = sport + '|' + tid; const hit = _plSquadCache.get(ck); if (hit && Date.now() - hit.t < 6 * 3600e3) return hit.players;
  const r = await tsFetch('/' + sport + '/team/squad/list', { uuid: tid }, 6 * 3600e3, 9000).catch(() => null);
  const players = _parseTsSquad(r);
  if (r) _plSquadCache.set(ck, { t: Date.now(), players });   // 실패는 저장하지 않음(다음 검색 때 다시)
  return players;
}
async function _plLeagueTeams(sport, lid) {
  if (sport === 'football') { const r = await rankFootballTS(lid, '').catch(() => null); const seen = new Set(); return ((r && r.table) || []).filter(x => x.teamId && !seen.has(x.teamId) && seen.add(x.teamId)).map(x => ({ id: x.teamId, name: x.team || '', league: (r && r.compName) || '', leagueId: lid })); }
  // 농구: 검색 색인에 이미 있는 같은 대회 팀(NBA 등)
  const idx = (typeof _discTeamsIndex === 'function' ? _discTeamsIndex() : []) || [];
  const want = lid === 'nba' ? /national basketball association/i : null;
  return idx.filter(t => t.sport === sport && (!want || want.test(t.league || ''))).map(t => ({ id: t.id, name: t.name, league: t.league || '', leagueId: t.leagueId || '' }));
}
// v738: 선수 번호 → 선수 기록(team_id) → 소속팀 선수단 대조. 축구는 with_stat/list(인증 경로), 농구는 player/list.
async function plRecord(sport, pid) {
  const paths = sport === 'football' ? ['/football/player/with_stat/list', '/football/player/list'] : ['/' + sport + '/player/list'];
  for (const path of paths) { const r = await tsFetch(path, { uuid: pid }, 6 * 3600e3, 9000).catch(() => null); const p = r && Array.isArray(r.results) ? r.results[0] : null; if (p && String(p.id) === String(pid)) return p; }
  return null;
}
async function plByPid(d) {
  const rec = await plRecord(d.sport, d.pid); if (!rec || !rec.team_id) return null;
  const tid = String(rec.team_id); const sq = await _plSquad(d.sport, tid).catch(() => []);
  const p = (sq || []).find(x => String(x.id) === String(d.pid)); if (!p) return null;   // 선수단에 같은 번호가 없으면 연결하지 않음
  const team = await _tsPlayerTeamName(d.sport, tid).catch(() => '') || '';
  let league = '', leagueId = '';
  if (d.sport === 'basketball') { const ix = ((typeof _discTeamsIndex === 'function' ? _discTeamsIndex() : []) || []).find(t => t.id === tid); if (ix) { league = ix.league || ''; leagueId = ix.leagueId || ''; } }
  else { const ix = ((typeof _discTeamsIndex === 'function' ? _discTeamsIndex() : []) || []).find(t => t.id === tid); if (ix) league = ix.league || ''; }
  const photo = p.photo || rec.logo || await tsPlayerPhoto(d.sport, d.pid).catch(() => '') || '';
  return { id: String(d.pid), name: p.name || rec.name || '', number: p.number || (rec.shirt_number != null ? String(rec.shirt_number) : ''), pos: p.pos || rec.position || '', teamId: tid, team, league, leagueId, sport: d.sport, key: d.k, photo, via: 'pid' };
}
const _plLoc = new Map();   // k → { t, v:{...} | null }
async function plLocate(d, budgetMs) {
  const c = _plLoc.get(d.k); if (c && Date.now() - c.t < (c.v ? 6 : 1) * 3600e3) return c.v;
  if (d.sport !== 'football' && d.sport !== 'basketball') return null;
  // v738 (2차 ①): 선수 번호(TheSports player id)가 확인된 선수는 선수 기록의 현재 팀 → 그 팀 공식 선수단에 같은 번호가 있을 때만 연결(이름만 같은 선수 연결 안 함)
  if (d.pid) { const v0 = await plByPid(d).catch(() => undefined); if (v0) { _plLoc.set(d.k, { t: Date.now(), v: v0 }); return v0; } }
  const want = d.sq.map(_plNorm), until = Date.now() + (budgetMs || 15000);
  const lists = []; for (const lid of d.leagues) lists.push(await _plLeagueTeams(d.sport, lid).catch(() => []));
  const idx = ((typeof _discTeamsIndex === 'function' ? _discTeamsIndex() : []) || []).filter(t => t.sport === d.sport).map(t => ({ id: t.id, name: t.name, league: t.league || '', leagueId: t.leagueId || '' }));
  const seen = new Set(), teams = []; lists.concat([idx]).forEach(L => L.forEach(t => { if (t.id && !seen.has(t.id)) { seen.add(t.id); teams.push(t); } }));
  for (let i = 0; i < teams.length; i += 4) {
    if (Date.now() > until) return undefined;   // 시간 안에 다 못 봄 → 다음 검색 때 이어서(결과 저장 안 함)
    const batch = teams.slice(i, i + 4); const sqs = await Promise.all(batch.map(t => _plSquad(d.sport, t.id).catch(() => [])));
    for (let j = 0; j < batch.length; j++) {
      const p = sqs[j].find(x => want.indexOf(_plNorm(x.name)) >= 0);
      if (p) { const v = { id: p.id, name: p.name, number: p.number || '', pos: p.pos || '', teamId: batch[j].id, team: batch[j].name, league: batch[j].league, leagueId: batch[j].leagueId, sport: d.sport, key: d.k };
        v.photo = await tsPlayerPhoto(d.sport, p.id).catch(() => '') || ''; _plLoc.set(d.k, { t: Date.now(), v }); return v; }
    }
  }
  _plLoc.set(d.k, { t: Date.now(), v: null }); return null;
}
app.get('/api/discover/players', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const q = String(req.query.q || '').trim(); const spf = String(req.query.sport || '').toLowerCase(); const hits = plDirMatch(q).slice(0, 3);
  const players = [], notFound = [];
  for (const d of hits) {
    if (d.sport === 'volleyball') { notFound.push({ key: d.k, name: d.names[0], sport: d.sport, reason: 'sport-na', detail: 'vb-contract-na', checked: VB_PLAYER_SCOPE }); continue; }   // v747 (③): reason은 기존 값 유지, 확인 범위는 detail·checked
    if (d.sport !== 'football' && d.sport !== 'basketball') { notFound.push({ key: d.k, name: d.names[0], sport: d.sport, reason: 'sport-na' }); continue; }
    const v = await plLocate(d, 15000).catch(() => undefined);
    if (v) players.push(Object.assign({ label: d.names }, v)); else notFound.push({ key: d.k, name: d.names[0], sport: d.sport, reason: v === undefined ? 'searching' : 'not-in-squads' });
  }
  // v747 (③): 배구 탭에서 이름 사전에 없는 선수명을 찾으면 빈 결과 대신 확인한 범위를 알림(선수단으로 유도하지 않음)
  /* v750 (②): 검색어가 배구 팀 이름·별칭(예: '한국도로공사')이면 선수 권한 안내에 그 이름을 선수처럼 넣지 않고, 팀으로 표시(teamMatch). */
  const _qn = _plNorm(q); const _vbTeam = (typeof DISC_VB_TEAMS !== 'undefined' ? DISC_VB_TEAMS : []).find(t => [t.name, t.nameKo].concat(t.aliases || []).some(x => { const xn = _plNorm(x); return xn && (xn === _qn || (_qn.length >= 2 && xn.indexOf(_qn) >= 0) || (xn.length >= 3 && _qn.indexOf(xn) >= 0)); }));
  if (_vbTeam) { res.json({ q, players, notFound, teamMatch: { id: _vbTeam.id, name: _vbTeam.name, nameKo: _vbTeam.nameKo, sport: 'volleyball', league: _vbTeam.league }, src: 'thesports-squad' }); return; }
  if (spf === 'volleyball' && !hits.length && _plNorm(q).length >= 2) notFound.push({ key: '', name: q, sport: 'volleyball', reason: 'sport-na', detail: 'vb-contract-na', checked: VB_PLAYER_SCOPE });
  res.json({ q, players, notFound, src: 'thesports-squad' });
});
// 검색 표본 선수는 서버 시작 뒤 천천히 미리 찾아 둠(첫 검색 지연 줄이기). 한 번에 1명, 선수단 6시간 캐시 재사용.
{ const _plWarm = setTimeout(() => { (async () => { for (const d of PLAYER_DIR) { if (d.sport === 'football' || d.sport === 'basketball') { await plLocate(d, 120000).catch(() => {}); await new Promise(r => setTimeout(r, 3000)); } } })(); }, 90000); if (_plWarm.unref) _plWarm.unref(); }

// 🔬 축구 고급 데이터 가용성 프로브 — 시안의 선수데이터/팀데이터/토너먼트/우승 패널용 후보 엔드포인트 실응답 확인.
//    (plan 권한·경로 확인용 진단. 결과를 보고 되는 패널만 다음 라운드에 구현.)
app.get('/api/football/probe', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const season = String(req.query.season || ''), team = String(req.query.team || ''), comp = String(req.query.comp || '');
  const tries = [];
  // 문서 확인 경로(thesports-docs). advanced/database-data 티어 권한 여부 확인용.
  if (season) {
    tries.push(['season.player.stats', '/football/season/player/stats/list', { uuid: season }]);
    tries.push(['season.player.statistics', '/football/season/player/statistics/list', { uuid: season }]);
    tries.push(['season.team.stats', '/football/season/team/stats/list', { uuid: season }]);
    tries.push(['season.team.statistics', '/football/season/team/statistics/list', { uuid: season }]);
    tries.push(['season.topscorer', '/football/season/topscorer/list', { uuid: season }]);
    tries.push(['season.top_scorer', '/football/season/top_scorer/list', { uuid: season }]);
  }
  if (team) {
    tries.push(['team.ability', '/football/team/ability/list', { uuid: team }]);      // 확인됨: 팀 특성 레이더
    tries.push(['team.honor', '/football/team/honor/list', { uuid: team }]);
    tries.push(['team.record', '/football/team/record/list', { uuid: team }]);
    tries.push(['player.transfer', '/football/player/transfer/list', { uuid: team }]);
  }
  if (comp) {
    tries.push(['bracket', '/football/bracket/list', { uuid: comp }]);
    tries.push(['comp.bracket', '/football/competition/bracket/list', { uuid: comp }]);
  }
  const out = {};
  for (const [key, path, params] of tries) {
    try {
      const r = await tsFetch(path, params, 0, 8000).catch(e => ({ _err: String((e && e.message) || e) }));
      if (r && r._err) { out[key] = { err: r._err }; continue; }
      const results = r && r.results;
      const n = Array.isArray(results) ? results.length : (results && typeof results === 'object' ? Object.keys(results).length : 0);
      out[key] = { code: (r && r.code), n, sample: Array.isArray(results) ? Object.keys(results[0] || {}).slice(0, 14) : (results && typeof results === 'object' ? Object.keys(results).slice(0, 14) : null) };
    } catch (e) { out[key] = { err: String((e && e.message) || e) }; }
  }
  res.json({ season, team, comp, probe: out });
});

// ⚽ 팀 특성(레이더) — TheSports advanced-data `/football/team/ability/list?uuid=`.
//    ability: [[31,94,..],[32,..],...] 31-공격 32-조직력 33-수비 34-전환 35-세트피스 36-시스템. 강함/약함(상세 level).
app.get('/api/team/ability', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const id = String(req.query.id || ''); if (!id) return res.json({ found: false });
  const ck = 'tability:' + id; const c = _discGet(ck, 12 * 3600e3); if (c) return res.json(c);
  try {
    const r = await tsFetch('/football/team/ability/list', { uuid: id }, 12 * 3600e3, 9000).catch(() => null);
    const a = r && r.results && r.results[0];
    if (!a || !Array.isArray(a.ability) || !a.ability.length) return res.json(_discSet(ck, { found: false, src: 'thesports' }));
    const LBL = { 31: 'attack', 32: 'organization', 33: 'defend', 34: 'transition', 35: 'setpiece', 36: 'system' };
    const radar = a.ability.filter(x => Array.isArray(x) && LBL[x[0]]).map(x => ({ key: LBL[x[0]], type: x[0], value: Number(x[1]) || 0 }));
    // 강함(level 1)·약함(level 3) 상세 추출(ability_detail)
    const DET = { 31: { 1: 'Finishing', 2: 'Individual attacking', 3: 'Attacking variety', 4: 'Sustained pressure', 5: 'Long shots', 6: 'Chance conversion' }, 32: { 1: 'Game control', 2: 'Center penetration', 3: 'Settled play creativity', 4: 'Width utilization', 5: 'Playmaking', 6: 'Build-up play' }, 33: { 1: 'Defensive efficiency', 2: 'Chance prevention', 3: 'High press', 4: 'Defensive shape', 5: 'Individual defending', 6: 'Aerial dominance' }, 34: { 1: 'Defensive transition', 2: 'Offensive transition', 3: 'Transition decisions', 4: 'Transition hub' }, 35: { 1: 'Set piece attack', 2: 'Set piece defense', 3: 'Penalty', 4: 'Set piece routines' }, 36: { 1: 'Squad robustness', 2: 'Coaching adaptation', 3: 'Mentality discipline', 4: 'Endurance consistency' } };
    const strong = [], weak = [];
    (a.ability_detail || []).forEach(grp => { if (!Array.isArray(grp)) return; const typ = grp[0]; for (let i = 1; i < grp.length; i++) { const d = grp[i]; if (!Array.isArray(d)) continue; const nm = (DET[typ] || {})[d[0]]; if (!nm) continue; if (d[3] === 1 && strong.length < 4) strong.push(nm); else if (d[3] === 3 && weak.length < 4) weak.push(nm); } });
    return res.json(_discSet(ck, { found: true, comprehensive: a.comprehensive || null, radar, strong, weak, src: 'thesports' }));
  } catch (e) { return res.json({ found: false, error: String((e && e.message) || e) }); }
});

// ⚽ 팀 역대 순위 — 대회의 과거 시즌 순위표에서 팀의 최종 순위 추출(검증된 season/list + table/detail). 추정 없음.
app.get('/api/football/teamhistory', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const team = String(req.query.team || ''), league = String(req.query.league || ''), compQ = String(req.query.comp || '');
  if (!team) return res.json({ seasons: [] });
  try {
    const idx = await _fbLoadCompIdx();
    let compId = (compQ && idx.byId.has(compQ)) ? compQ : (league ? _fbMatchCompByName(idx, league) : '');
    if (!compId) return res.json({ seasons: [], note: 'no-comp' });
    const ck = 'teamhist:' + team + ':' + compId;
    const cached = _discGet(ck, 12 * 3600e3); if (cached) return res.json(cached);
    const comp = idx.byId.get(compId), cur = comp && comp.cur_season_id;
    const L = await _fbLoadSeasonList();
    let seasons = (L.byComp.get(compId) || []).slice();
    // comp/additional의 대회ID와 season/list의 competition_id가 다를 수 있어, 현재시즌ID로 보정한 대회ID의 시즌도 병합(과거 시즌 누락 방지).
    if (cur && L.byId.has(cur)) { const rc = L.byId.get(cur).competition_id; if (rc && rc !== compId) seasons = seasons.concat(L.byComp.get(rc) || []); }
    const _sn = new Set(); seasons = seasons.filter(s => { if (!s.id || _sn.has(s.id)) return false; _sn.add(s.id); return true; });
    seasons = seasons.filter(s => s.hasTable).sort((a, b) => (a.year < b.year ? 1 : -1)).slice(0, 10);
    const out = [];
    for (const s of seasons) {
      const r = await tsFetch('/football/season/recent/table/detail', { uuid: s.id }, 6 * 3600e3, 9000).catch(() => null);
      const tables = (r && r.results && r.results.tables) || [];
      const rows = tables.length === 1 ? (tables[0].rows || []) : [].concat(...tables.map(t => t.rows || []));
      const row = rows.find(x => String(x.team_id) === String(team));
      if (row && row.position) out.push({ year: s.year, rank: +row.position, teams: rows.length });
    }
    out.sort((a, b) => (a.year < b.year ? -1 : 1));
    const resp = { seasons: out, compName: (comp && comp.name) || '', src: 'thesports' };
    return res.json(_discSet(ck, resp));
  } catch (e) { return res.json({ seasons: [], error: String((e && e.message) || e) }); }
});

// ⚽ 축구 순위표 — TheSports 대회 ID 기준 diary 집계(순위 전용 엔드포인트 미인증 폴백). 승점=3승+1무.
const _fbStandCache = new Map();
const DSTAND_SKIP = new Set(['jednm9whk0ryox8']);   // v753: 공식 순위 없는 국제 친선경기 — diary 자체 합산 생략
app.get('/api/football/dstanding', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  let comp = String(req.query.comp || '');
  const baseDate0 = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || '')) ? req.query.date : new Date().toISOString().slice(0, 10);
  if (!comp && req.query.league) { comp = await _fbResolveCompByName(req.query.league, baseDate0); }
  if (!comp) return res.json({ found: false, error: 'no comp' });
  // v753: 국제 친선경기(jednm9whk0ryox8)는 공식 순위가 없을 때 자체 합산 금지 — 성인·여자·연령별 대표팀이 한 표에 섞임(페루–파나마 실측 292팀)
  if (DSTAND_SKIP.has(comp)) return res.json({ found: false, skipped: 'no-official-standing', comp });
  const hitc = _fbStandCache.get(comp);
  if (hitc && Date.now() - hitc.t < 1800000) return res.json(hitc.v);
  const baseDate = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || '')) ? req.query.date : new Date().toISOString().slice(0, 10);
  const now = Date.now();
  const MAX_DAYS = 220, BATCH = 12;
  const teamMap = {}, rec = {}; let compName = '', compLogo = '';
  const ymdOf = i => new Date(Date.parse(baseDate + 'T12:00:00Z') - i * 864e5).toISOString().slice(0, 10).replace(/-/g, '');
  function ingest(d) {
    if (!d) return;
    ((d.results_extra || {}).team || []).forEach(t => { if (t && t.id) teamMap[t.id] = { name: t.name || '', logo: t.logo || '' }; });
    ((d.results_extra || {}).competition || []).forEach(c => { if (c && c.id === comp) { compName = c.name || compName; compLogo = c.logo || compLogo; } });
    (d.results || []).forEach(x => {
      if (!x || x.competition_id !== comp) return;
      const t = x.match_time ? x.match_time * 1000 : 0;
      const played = (Number(x.status_id) === 8) || (t && t < now - 3 * 3600e3);
      const hs = x.home_scores ? +x.home_scores[0] : null, as = x.away_scores ? +x.away_scores[0] : null;
      if (!played || hs == null || as == null || isNaN(hs) || isNaN(as)) return;
      const H = x.home_team_id, A = x.away_team_id; if (!H || !A) return;
      rec[H] = rec[H] || { w: 0, d: 0, l: 0, gf: 0, ga: 0 }; rec[A] = rec[A] || { w: 0, d: 0, l: 0, gf: 0, ga: 0 };
      if (hs > as) { rec[H].w++; rec[A].l++; } else if (hs < as) { rec[A].w++; rec[H].l++; } else { rec[H].d++; rec[A].d++; }
      rec[H].gf += hs; rec[H].ga += as; rec[A].gf += as; rec[A].ga += hs;
    });
  }
  try {
    for (let start = 0; start < MAX_DAYS; start += BATCH) {
      const days = []; for (let i = start; i < Math.min(start + BATCH, MAX_DAYS); i++) days.push(ymdOf(i));
      const ds = await Promise.all(days.map(ymd => tsFetch('/football/match/diary', { date: ymd }, 3600000, 8000).catch(() => null)));
      ds.forEach(ingest);
    }
    const KL = TS_LANG['football'] || { team: {}, comp: {} };
    const table = Object.keys(rec).map(tid => {
      const r = rec[tid], g = r.w + r.d + r.l;
      return { teamId: tid, team: (teamMap[tid] && teamMap[tid].name) || '', teamKo: (KL.team && KL.team[tid]) || '',
        logo: (teamMap[tid] && teamMap[tid].logo) || '', played: g, w: r.w, d: r.d, l: r.l,
        gf: r.gf, ga: r.ga, gd: r.gf - r.ga, pts: r.w * 3 + r.d };
    }).filter(r => r.played > 0).sort((a, b) => (b.pts - a.pts) || (b.gd - a.gd) || (b.gf - a.gf));
    table.forEach((r, i) => r.pos = i + 1);
    const v = { found: table.length > 0, league: compName, leagueKo: (KL.comp && KL.comp[comp]) || '', leagueLogo: compLogo, groups: [{ group: 0, rows: table }] };
    if (table.length) _fbStandCache.set(comp, { t: Date.now(), v });
    res.json(v);
  } catch (e) { res.json({ found: false, error: String((e && e.message) || e) }); }
});
// v692 (4차): 농구 박스 빈 응답 근거 — 운영 원문(UBA pxwrx5tx653dqyk): lineup_live results=[] · live/history players=[] · tlive=[] · stats=[[1,7,8],[2,26,32],[3,18,15],...]
//   score=[id, 10(종료), 0, [25,23,19,24,0], [20,20,32,31,0]] → 홈 3×7+2×26+18=91=25+23+19+24, 원정 3×8+2×32+15=103=20+20+32+31(검산 일치).
function bskStatsFromHistory(item) {
  if (!item || !Array.isArray(item.stats) || !Array.isArray(item.score)) return null;
  const st = {}; item.stats.forEach(r => { if (Array.isArray(r) && r.length >= 3) st[+r[0]] = [r[1], r[2]]; });
  if (!st[1] || !st[2] || !st[3]) return null;
  const sum = a => (Array.isArray(a) ? a.reduce((x, y) => x + (+y || 0), 0) : null);
  const hq = sum(item.score[3]), aq = sum(item.score[4]);
  /* v743: 공식 기술통계 코드(docs basketball technical-statistics) 1 3점 성공·2 2점 성공·3 자유투 성공·4 남은 작전타임(구간)·5 파울(구간)·6 자유투%·7 작전타임(전체).
     종전엔 1·2·3·6만 쓰고 5·7을 버림 → 받은 팀 파울·작전타임이 화면에서 빠졌음. 값이 있을 때만 전달(없으면 null, 0으로 채우지 않음). */
  const _v = (c, k) => (st[c] && st[c][k] != null && st[c][k] !== '') ? +st[c][k] : null;
  const side = k => ({ tpm: +st[1][k], twopm: +st[2][k], ftm: +st[3][k], ftPct: _v(6, k), foulsSec: _v(5, k), toTotal: _v(7, k) });
  const H = side(0), A = side(1);
  const ph = 3 * H.tpm + 2 * H.twopm + H.ftm, pa = 3 * A.tpm + 2 * A.twopm + A.ftm;
  if (hq == null || aq == null || ph !== hq || pa !== aq) return null;   // 검산 불일치 → 의미 미확정 → 미제공
  H.pts = ph; A.pts = pa;
  return { home: H, away: A, src: 'history-stats', pointsCheck: true, foulsSeg: bskFoulsSeg(item) };
}
/* v745: 팀 파울(기술통계 5)은 '구간' 값 — 어느 구간인지 응답의 상태·쿼터 배열로 알려 줌(수치·집계는 그대로).
   진행 중(상태 2~8) → cur, 연장 중(9) → cur+ot. 종료(10) → 쿼터 배열이 가리키는 마지막 구간:
   연장 칸(5번째)에 득점 → ot / 정규 4칸 모두 진행 → q4 / 앞 2칸만 진행(하프 리그) → h2 / 그 밖·판단 불가 → last. */
function bskFoulsSeg(item) {
  const sc = item && Array.isArray(item.score) ? item.score : null; if (!sc) return { seg: 'last' };
  const st = +sc[1], hq = Array.isArray(sc[3]) ? sc[3] : [], aq = Array.isArray(sc[4]) ? sc[4] : [];
  if (st >= 2 && st <= 8) return { seg: 'cur', ot: false };
  if (st === 9) return { seg: 'cur', ot: true };
  if (st !== 10) return { seg: 'last' };
  const p = i => (+hq[i] || 0) + (+aq[i] || 0);
  if (p(4) > 0) return { seg: 'ot' };
  let n = 0; for (let i = 0; i < 4; i++) if (p(i) > 0) n = i + 1;
  if (n === 4) return { seg: 'q', n: 4 };
  if (n === 2) return { seg: 'h', n: 2 };
  return { seg: 'last' };
}
async function bskBoxEvidence(id) {
  const [lr, hr] = await Promise.all([
    tsFetch('/basketball/match/lineup_live', { uuid: id }, 8000).catch(() => null),
    tsFetch('/basketball/match/live/history', { uuid: id }, 1800000).catch(() => null)]);
  const lineupOk = !!(lr && !tsDenied(lr) && Array.isArray(lr.results));
  const item = hr && !tsDenied(hr) && hr.results && typeof hr.results === 'object' && !Array.isArray(hr.results) ? hr.results : null;
  const status = item && Array.isArray(item.score) ? +item.score[1] : null;
  const ended = status === 10;
  /* v743 (농구 빈 탭): 진행 중 경기도 '공급사 정상 응답이 비었음'을 판정 — lineup_live 정상 응답에 이 경기가 없고, live/history 정상 응답의 선수·플레이 기록이 비어 있을 때.
     종전엔 종료 경기만 판정 → 진행 중 올라 로지스틱스–마닐라에서 선수 기록·라인업·팀 통계·경기 흐름 탭이 모두 '자료가 없습니다'로 남았음.
     history 결과가 빈 객체({})이면 선수·플레이 기록 없음으로 봄(종전엔 필드가 없어 'some'으로 잘못 기록). 화면은 30초마다 다시 확인해 자료가 오면 탭을 되살림. */
  const plEmpty = !!(item && (!Array.isArray(item.players) || item.players.every(a => !Array.isArray(a) || !a.length)));
  const tlEmpty = !!(item && (!Array.isArray(item.tlive) || item.tlive.every(a => !Array.isArray(a) || !a.length)));
  const fs = await _snapGet('flow|' + id).catch(() => null);
  const snapFlow = !!(fs && fs.v && Array.isArray(fs.v.events) && fs.v.events.length);
  const inLineupLive = !!(lineupOk && lr.results.some(x => x && String(x.id) === String(id) && Array.isArray(x.players) && x.players.some(a => Array.isArray(a) && a.length)));
  let dl = null; if (!ended) { try { const lv = await bskDetailLiveShared(); dl = lv && Array.isArray(lv.results) ? (lv.results.find(x => x && String(x.id || (x.score && x.score[0])) === String(id)) || null) : null; } catch (e) { dl = null; } }
  const dlNoFlow = !!(dl && !tsBskParseEvents(dl).length);
  const liveEmpty = !ended && !!dl && lineupOk && !inLineupLive && !!item && plEmpty;   // 진행 중은 공급사 실시간 목록에 경기가 있을 때만(실시간 응답이 정상인 경우)
  let teamStats = item ? bskStatsFromHistory(item) : null;
  if (!teamStats && dl) teamStats = bskStatsFromHistory(dl);   // v743: 진행 중엔 detail_live 의 같은 형식 기술통계(검산 통과 시만)
  return { status: status != null ? status : (dl && dl.score ? +dl.score[1] : null), ended, live: !ended && !!dl, confirmedEmpty: !!((ended && lineupOk && plEmpty) || liveEmpty), flowConfirmedEmpty: !!((ended && tlEmpty && !snapFlow) || (!ended && dl && dlNoFlow && (!item || tlEmpty) && !snapFlow)),
    teamStats,
    evidence: { lineupLive: lr ? (tsDenied(lr) ? 'denied' : (lineupOk ? 'ok' : 'bad')) : 'failed', history: hr ? (tsDenied(hr) ? 'denied' : (item ? 'ok' : 'bad')) : 'failed', players: item ? (plEmpty ? 0 : 'some') : null, tlive: item ? (tlEmpty ? 0 : 'some') : null, flowSnapshot: snapFlow } };
}
app.get('/api/basketball/lineup', async (req, res) => {
  const raw = String(req.query.id || '');
  if (!raw) return res.status(400).json({ error: 'need id' });
  // 박스스코어/라인업은 더스포츠(초단위) 경기(id 가 'ts' 접두)만 제공. 타 공급사 경기에 다른 경기 데이터를 대신 표시하지 않음.
  if (!/^ts/.test(raw)) return res.json({ home: [], away: [], note: 'not-thesports' });
  const id = raw.replace(/^ts/, '');
  try {
    const lu = await tsBasketballLineup(id);
    const has = lu && ((lu.home && lu.home.length) || (lu.away && lu.away.length));
    if (has) { _snapSet('box|' + id, lu); return res.json(lu); }
    // 🏀 라이브 lineup_live 비면(= 종료 경기) → live/history 로 완전 박스(선발/BLK/STL) 복원
    const hist = await tsBskHistory(id).catch(() => null);
    if (hist && ((hist.home && hist.home.length) || (hist.away && hist.away.length))) {
      const box = { id: hist.id, home: hist.home, away: hist.away, homePts: hist.homePts, awayPts: hist.awayPts, hasStarters: hist.hasStarters, source: 'history' };
      _snapSet('box|' + id, box); return res.json(box);
    }
    const s = await _snapGet('box|' + id);
    if (s) return res.json(Object.assign({}, s.v, { fromSnapshot: true, snapAgeSec: Math.round((Date.now() - s.t) / 1000) }));
    // v692 (4차): '공급사 확인 빈 응답'과 '조회 실패'를 구분 — 종료 경기에서 lineup_live·live/history 모두 정상 응답인데 선수 0명이면 confirmedEmpty.
    //   history.stats 의 득점 구성(1=3점 성공, 2=2점 성공, 3=자유투 성공)은 3×t1+2×t2+t3 = 쿼터 합계일 때만 팀 기록으로 제공(검산 실패 시 미표시).
    const ev = await bskBoxEvidence(id).catch(() => null);
    res.json(Object.assign({ home: [], away: [], note: 'no-lineup' }, ev || { confirmedEmpty: false, flowConfirmedEmpty: false }));
  } catch (e) { const s = await _snapGet('box|' + id); if (s) return res.json(Object.assign({}, s.v, { fromSnapshot: true })); res.json({ home: [], away: [], error: String(e.message || e) }); }
});
// 🏀 농구 경기 흐름(플레이바이플레이) + 현재기간 팀파울 — detail_live 1회(전 경기 공용 캐시)에서 해당 경기만 추출
// v693 (5차): 농구 detail_live 공유 조회 — 동시 요청 1건 병합(single-flight) + 실패 시 15초 공유 대기(공급사 장애 때 사용자 수만큼 재호출 폭증 방지).
let _bskDlInflight = null, _bskDlFailUntil = 0;
async function bskDetailLiveShared() {
  if (Date.now() < _bskDlFailUntil) return null;
  if (_bskDlInflight) return _bskDlInflight;
  _bskDlInflight = tsFetch('/basketball/match/detail_live', {}, 4000).catch(() => null).then(v => { if (!v || !Array.isArray(v.results)) { _bskDlFailUntil = Date.now() + 15000; return null; } return v; }).finally(() => { _bskDlInflight = null; });
  return _bskDlInflight;
}
app.get('/api/basketball/live', async (req, res) => {
  res.set('Cache-Control', 'no-store');   // 라이브 경기흐름: 중간 캐시 재사용 금지
  const raw = String(req.query.id || '');
  if (!/^ts/.test(raw)) return res.json({ note: 'not-thesports', events: [] });
  const id = raw.replace(/^ts/, '');
  try {
    const _clk = String(req.query.clock || '') === '1';
    const lv = await bskDetailLiveShared();
    if (_clk && !lv) return res.json({ found: false, error: 'detail-live-unavailable', retryAfterSec: Math.ceil(Math.max(0, _bskDlFailUntil - Date.now()) / 1000) || 15 });   // v693: 장애 중 시계 조회는 공급사 재호출 없이 즉시 실패+대기 안내
    const list = (lv && lv.results) || [];
    const item = list.find(x => x && String(x.id || (x.score && x.score[0])) === String(id));
    if (!item) {   // 종료 후 detail_live에서 빠짐 → ① live/history(공식 지속 PBP) ② 라이브 중 저장 스냅샷
      const hist = await tsBskHistory(id).catch(() => null);
      if (hist && hist.flow && hist.flow.length) {
        const payload = { found: true, fromHistory: true, period: null, isHalves: false, homeFouls: null, awayFouls: null,
          quarters: hist.quarters, events: hist.flow.map(e => ({ period: e.period, clock: e.clock, team: e.team, home: e.home, away: e.away, text: e.text, pids: e.pids || '' })) };
        _snapSet('flow|' + id, payload);
        return res.json(payload);
      }
      const s = await _snapGet('flow|' + id);
      if (s) return res.json(Object.assign({}, s.v, { found: true, fromSnapshot: true, snapAgeSec: Math.round((Date.now() - s.t) / 1000) }));
      return res.json({ found: false, events: [] });
    }
    // v692 (4차 D): 상세 헤더 시계 — 목록 피드(최대 8~30초 캐시 + 12초 폴링)와 별도로 detail_live(4초 캐시) 공식 timer 원값만 전달.
    //   timer=[run, period, updatedAt(unix), remainingSec@updatedAt]. 벽시계 보간은 하지 않음(run 플래그가 타임아웃에도 1로 남는 문제, QA 12·13).
    const _tm = Array.isArray(item.timer) ? item.timer : null;
    const clock = _tm ? { sec: (_tm[3] != null ? +_tm[3] : null), upd: +_tm[2] || 0, run: +_tm[0] || 0, statusId: (item.score && item.score[1] != null) ? +item.score[1] : null } : null;
    /* v717: 상세 헤더 총점 = 목록과 같은 규칙(공급사 쿼터 점수 배열 합)을 시계와 '같은 detail_live 스냅샷'에서 전달.
       실측(12/3 10:50:34Z 창원LG–정관장): 목록 응답은 공급사 갱신 10:49:48 스냅샷 43-40, 상세 흐름은 10:50:27 스냅샷 46-40 → 목록 캐시 나이 차이로 헤더·흐름이 어긋남.
       쿼터 배열이 아예 없으면 score=null(0으로 채우지 않음). 쿼터·이벤트 값은 가공하지 않음. */
    const _sc = Array.isArray(item.score) ? item.score : null, _hq = (_sc && Array.isArray(_sc[3])) ? _sc[3] : [], _aq = (_sc && Array.isArray(_sc[4])) ? _sc[4] : [];
    const _sum = a => a.reduce((x, y) => x + (+y || 0), 0);
    const score = (_hq.length || _aq.length) ? { home: _sum(_hq), away: _sum(_aq), hq: _hq.map(v => (v === '' || v == null) ? null : +v), aq: _aq.map(v => (v === '' || v == null) ? null : +v) } : null;
    if (String(req.query.clock || '') === '1') return res.json({ found: true, clock, score });
    const info = tsBskLiveInfo(item);
    const sc = item.score || [];
    const statePer = TS_BSK_PER[sc[1]] || null;
    let foulsOk = false;
    if (info) { if (info.isHalves) foulsOk = info.curP != null; else foulsOk = (info.curP != null && (statePer ? info.curP >= statePer : true)); }
    // 🔑 라이브 경기도 '전 쿼터'가 나오도록: detail_live(현재 쿼터만)보다 history(1~현재 쿼터 누적)가 많으면 history 사용.
    //    history는 라이브 중엔 1분 캐시로 신선하게. period/팀파울은 detail_live(실시간) 유지.
    let liveEvents = (info ? info.events : []) || [];
    // 🔑 전 쿼터 보장: detail_live(현재만 올 수 있음)보다 '쿼터 수'가 더 많은 소스를 사용.
    const distinctPeriods = arr => { const s = new Set(); (arr || []).forEach(e => { if (e && e.period) s.add(e.period); }); return s.size; };
    try {
      const hist = await tsBskHistory(id, 45000).catch(() => null);
      if (hist && hist.flow && hist.flow.length) {
        const hp = distinctPeriods(hist.flow), lp = distinctPeriods(liveEvents);
        if (hp > lp || (hp === lp && hist.flow.length > liveEvents.length)) liveEvents = hist.flow;
      }
    } catch (e) {}
    const payload = {
      found: true, clock,
      /* v743 (농구 빈 탭): 실시간 기록(tlive)이 없는 경기는 info=null → 종전 'info.isHalves' 에서 오류 → catch 로 빠져 비어 있는 예전 스냅샷을 반환(쿼터·현재 기간·시계 누락).
         운영 12/7 12:44Z 올라 로지스틱스–마닐라(ts2y8m4ptw2d01ml0): detail_live 에 경기 있음(상태 8, 쿼터 21-20-26-4/32-21-12-4)인데 응답은 fromSnapshot·events 0·period null. */
      period: (statePer && !(info && info.isHalves)) ? statePer : (info ? info.curP : null), isHalves: info ? info.isHalves : false,
      homeFouls: foulsOk ? info.hf : null, awayFouls: foulsOk ? info.af : null,
      quarters: { home: sc[3] || [], away: sc[4] || [] },
      // 최신순, 최대 900개(1쿼터부터 포함). 점수는 "홈-원정"으로 정렬해 전달. pids=선수ID(사진 매핑용)
      events: liveEvents.slice(-900).reverse().map(e => ({ period: e.period, clock: e.clock, team: e.team, home: e.home, away: e.away, text: e.text, pids: e.pids || '' }))
    };
    payload.flowEmptyLive = !payload.events.length;   // v743: 공급사 실시간 응답은 정상인데 플레이 기록이 비어 있음(탭 숨김 판단용 — 자료가 오면 false)
    if (payload.events.length || (payload.quarters.home && payload.quarters.home.length)) _snapSet('flow|' + id, payload);
    res.json(payload);
  } catch (e) { const s = await _snapGet('flow|' + id); if (s) return res.json(Object.assign({}, s.v, { found: true, fromSnapshot: true })); res.json({ error: String(e.message || e), events: [] }); }
});
// 🏀 농구 슛차트 — live/history tlive 의 슛 이벤트(좌표·성공여부·쿼터) 반환. 종료 경기도 지속.
app.get('/api/basketball/shotchart', async (req, res) => {
  const raw = String(req.query.id || '');
  if (!/^ts/.test(raw)) return res.json({ note: 'not-thesports', shots: [] });
  const id = raw.replace(/^ts/, '');
  try {
    const hist = await tsBskHistory(id).catch(() => null);
    if (hist && hist.shots && hist.shots.length) {
      // 쿼터 정보는 flow 에서 매칭(선택). 여기선 좌표·팀·성공·종류만.
      return res.json({ found: true, shots: hist.shots });
    }
    res.json({ found: false, shots: [] });
  } catch (e) { res.json({ error: String(e.message || e), shots: [] }); }
});
// 🤖 백그라운드 농구 스냅샷 캡처: 아무도 상세를 열지 않아도 라이브 중 흐름/박스를 저장해 둔다.
//    detail_live 1회(전 경기 공용)로 모든 라이브 경기 흐름을 스냅샷 → 종료 후에도 /live 가 유지 반환.
//    박스(라인업)는 라이브 경기당 1회 호출이라 동시성 상한(6)으로 과호출 방지(§14 호출량 보호).
let _bgSnapRunning = false;
async function bskSnapshotTick() {
  if (_bgSnapRunning) return; _bgSnapRunning = true;
  try {
    const lv = await tsFetch('/basketball/match/detail_live', {}, 5000).catch(() => null);
    const list = (lv && lv.results) || [];
    const liveIds = [];
    for (const item of list) {
      const id = item && (item.id || (item.score && item.score[0])); if (!id) continue;
      const info = tsBskLiveInfo(item); const sc = item.score || [];
      const statePer = TS_BSK_PER[sc[1]] || null;
      let foulsOk = false;
      if (info) { if (info.isHalves) foulsOk = info.curP != null; else foulsOk = (info.curP != null && (statePer ? info.curP >= statePer : true)); }
      const payload = {
        found: true,
        period: (statePer && info && !info.isHalves) ? statePer : (info ? info.curP : null), isHalves: info ? info.isHalves : false,
        homeFouls: foulsOk ? info.hf : null, awayFouls: foulsOk ? info.af : null,
        quarters: { home: sc[3] || [], away: sc[4] || [] },
        events: (info ? info.events : []).slice(-150).reverse().map(e => ({ period: e.period, clock: e.clock, team: e.team, home: e.home, away: e.away, text: e.text }))
      };
      if (payload.events.length || (payload.quarters.home && payload.quarters.home.length)) { _snapSet('flow|' + id, payload); liveIds.push(id); }
    }
    // 박스(라인업)도 라이브 동안 저장 — 동시성 6으로 제한, 한 틱에 최대 18경기.
    const todo = liveIds.slice(0, 18); let i = 0;
    async function worker() { while (i < todo.length) { const id = todo[i++]; try { const lu = await tsBasketballLineup(id); if (lu && ((lu.home && lu.home.length) || (lu.away && lu.away.length))) _snapSet('box|' + id, lu); } catch (e) {} } }
    await Promise.all(Array.from({ length: Math.min(6, todo.length) }, worker));
  } catch (e) { } finally { _bgSnapRunning = false; }
}
setTimeout(() => { bskSnapshotTick().catch(() => {}); }, 8000);
setInterval(() => { bskSnapshotTick().catch(() => {}); }, 60000);
// 🔁 종료 경기 팀 통계 폴백: TheSports 라이브 박스가 종료 후 사라진 경기를, API-Sports(종료 통계 보관)에서 보완.
//   매칭: 리그명→API-Sports 리그ID, 날짜+팀명으로 경기 탐색 → /games/statistics/teams. 실데이터만 반환(없으면 null).
function _abTok(s){ return String(s||'').toLowerCase().replace(/[^a-z0-9 ]/g,'').split(/\s+/).filter(w=>w.length>3); }
function _abTeamMatch(gn, want){ const g=String(gn||'').toLowerCase(), w=String(want||'').toLowerCase(); if(!g||!w) return false; if(g===w||g.includes(w)||w.includes(g)) return true; const gt=_abTok(g), wt=_abTok(w); return gt.some(x=>wt.includes(x)); }
// 공용: 리그명+날짜+팀명으로 API-Sports 농구 경기 1건 탐색(여러 시즌 표기 폴백).
async function asFindBskGame(home, away, date, leagueName){
  const lid = AB_RANK_ID[bskLeagueAlias(leagueName)] || AB_RANK_ID[leagueName] || null;
  if(!lid) return { err:'no-league-map' };
  const ymd = String(date).slice(0,10); const yr = +ymd.slice(0,4);
  const seasons = [`${yr}-${yr+1}`, String(yr), `${yr-1}-${yr}`, String(yr-1)];
  let games=[];
  for(const s of seasons){
    const j = await asRaw('basketball', `/games?league=${lid}&season=${encodeURIComponent(s)}&date=${ymd}&timezone=Asia/Seoul`, 3600000).catch(()=>null);
    const arr=(j&&j.response)||[]; if(arr.length){ games=arr; break; }
  }
  if(!games.length) return { err:'no-apisports-game' };
  const match = games.find(g=>_abTeamMatch(g.teams&&g.teams.home&&g.teams.home.name, home) && _abTeamMatch(g.teams&&g.teams.away&&g.teams.away.name, away));
  if(!match) return { err:'no-match' };
  return { match };
}
// ⚾/🏀 "MM:SS" 또는 "MM" → 정수 분
function _abMinutes(m){ if(m==null) return 0; const s=String(m); const mm=s.split(':')[0]; const n=parseInt(mm,10); return isNaN(n)?0:n; }
// API-Sports 이름에 섞인 HTML 엔티티(&apos; &amp; 등) 디코딩 → 이름 깨짐 방지
function _deHtml(s){ if(s==null) return s; return String(s).replace(/&apos;/g,"'").replace(/&#0*39;/g,"'").replace(/&quot;/g,'"').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&'); }
// 🔁 종료 경기 선수 박스 폴백(§08 라인업): API-Sports 선수 기록 → 우리 박스 형태. 확정 선발(type=starters) 구분.
async function asBasketballPlayerBox(home, away, date, leagueName){
  const f = await asFindBskGame(home, away, date, leagueName);
  if(f.err) return { note:f.err };
  const match = f.match;
  const sp = await asRaw('basketball', `/games/statistics/players?id=${match.id}`, 3600000).catch(()=>null);
  const rows=(sp&&sp.response)||[]; if(!rows.length) return { note:'no-players' };
  const nz=v=>(v==null?null:+v);
  const conv=r=>{ const fg=r.field_goals||{}, tp=r.threepoint_goals||{}, ft=r.freethrows_goals||{}, rb=r.rebounds||{};
    const p2m=+fg.total||0, p2a=+fg.attempts||0, t3m=+tp.total||0, t3a=+tp.attempts||0;
    return { id:(r.player&&r.player.id)||'', name:_deHtml((r.player&&r.player.name))||'-', number:'',
      min:_abMinutes(r.minutes), pts:nz(r.points), reb:nz(rb.total), ast:nz(r.assists),
      fg:(p2m+t3m)+'-'+(p2a+t3a), p3:t3m+'-'+t3a, ft:(ft.total==null?'-':ft.total)+'-'+(ft.attempts==null?'-':ft.attempts),
      oreb:null, dreb:null, stl:null, blk:null, to:null, pf:null,
      starter:/start/i.test(String(r.type||'')) };
  };
  const hid=match.teams.home.id, aid=match.teams.away.id;
  const home2=[], away2=[];
  rows.forEach(r=>{ const tid=r.team&&r.team.id; const p=conv(r); if(tid===hid) home2.push(p); else if(tid===aid) away2.push(p); });
  if(!home2.length&&!away2.length) return { note:'no-players' };
  const stH=home2.filter(p=>p.starter).length, stA=away2.filter(p=>p.starter).length;
  return { home:home2, away:away2, source:'apisports', hasStarters:(stH===5&&stA===5) };
}
app.get('/api/basketball/playerbox', async (req, res) => {
  const home=req.query.home, away=req.query.away, date=req.query.date, league=req.query.league||'';
  if(!home||!away||!date) return res.json({ note:'need-params' });
  if(!APISPORTS_KEY) return res.json({ note:'needKey' });
  try{ const r=await asBasketballPlayerBox(home, away, date, league); res.json(r||{ note:'no-data' }); }
  catch(e){ res.json({ error:String(e.message||e) }); }
});
async function asBasketballTeamStats(home, away, date, leagueName){
  const lid = AB_RANK_ID[bskLeagueAlias(leagueName)] || AB_RANK_ID[leagueName] || null;
  if(!lid) return { note:'no-league-map' };
  const ymd = String(date).slice(0,10); const yr = +ymd.slice(0,4);
  const seasons = [`${yr}-${yr+1}`, String(yr), `${yr-1}-${yr}`, String(yr-1)];
  let games=[];
  for(const s of seasons){
    const j = await asRaw('basketball', `/games?league=${lid}&season=${encodeURIComponent(s)}&date=${ymd}&timezone=Asia/Seoul`, 3600000).catch(()=>null);
    const arr=(j&&j.response)||[]; if(arr.length){ games=arr; break; }
  }
  if(!games.length) return { note:'no-apisports-game' };
  const match = games.find(g=>_abTeamMatch(g.teams&&g.teams.home&&g.teams.home.name, home) && _abTeamMatch(g.teams&&g.teams.away&&g.teams.away.name, away));
  if(!match) return { note:'no-match' };
  const st = await asRaw('basketball', `/games/statistics/teams?id=${match.id}`, 3600000).catch(()=>null);
  const rows=(st&&st.response)||[]; if(rows.length<2) return { note:'no-stats' };
  // ⚠️ API-Sports 규약: field_goals = 2점 전용(3점 미포함). 우리 프론트는 fg=전체FG(2P+3P) 기준(TheSports와 동일) →
  //    여기서 2P(field_goals) + 3P(threepoint)를 합산해 전체 FG로 변환. (검증: 2P·2 + 3P·3 + FT = 최종점수)
  const conv=r=>{ const S=r.statistics||r, fg=S.field_goals||{}, tp=S.threepoint_goals||{}, ft=S.freethrows_goals||{}, rb=S.rebounds||{}; const nz=v=>(v==null?null:+v);
    const p2m=nz(fg.total), p2a=nz(fg.attempts), t3m=nz(tp.total), t3a=nz(tp.attempts);
    const add=(a,b)=>(a==null&&b==null)?null:((a||0)+(b||0));
    return { fgm:add(p2m,t3m), fga:add(p2a,t3a), tpm:t3m, tpa:t3a, ftm:nz(ft.total), fta:nz(ft.attempts),
      reb:nz(rb.total), oreb:nz(rb.offence), dreb:nz(rb.defense), ast:nz(S.assists), stl:nz(S.steals), blk:nz(S.blocks), to:nz(S.turnovers), pf:nz(S.personal_fouls) }; };
  const byId={}; rows.forEach(r=>{ const tid=r.team&&r.team.id; if(tid!=null) byId[tid]=conv(r); });
  const H=byId[match.teams.home.id], A=byId[match.teams.away.id];
  if(!H||!A) return { note:'no-stats' };
  return { home:H, away:A, source:'apisports', gameId:match.id };
}
app.get('/api/basketball/teamstats', async (req, res) => {
  const home=req.query.home, away=req.query.away, date=req.query.date, league=req.query.league||'';
  if(!home||!away||!date) return res.json({ note:'need-params' });
  if(!APISPORTS_KEY) return res.json({ note:'needKey' });
  try{ const r=await asBasketballTeamStats(home, away, date, league); res.json(r||{ note:'no-apisports-stats' }); }
  catch(e){ res.json({ error:String(e.message||e) }); }
});
// 🏐 TheSports 배구 경기목록(diary) → 세트 승수(ft) + 세트별 점수(p1~p5)
function tsVolState(s) { return tsVolStatus(s).state; }
// v694 (6차 R08/R10): 공식 배구 상태 코드표(docs.thesports.com/volleyball/status-code/match-status, 2026-12-01 확인)
//   0 ABNORMAL · 1 NOT_STARTED · 432/434/436/438/440 1~5세트 · 100 ENDED · 14 POSTPONED · 15 DELAYED · 16 CANCELED · 17 INTERRUPTED · 19 Cut in half · 99 TBD.
//   종전: 0·1·100 외 모든 코드를 'live'로 분류 → 99(미정)·14(연기)가 라이브로 보이던 원인. 표에 없는 코드는 라이브로 추정하지 않고 'unknown'(확인 중).
function tsVolStatus(st) {
  const s = Number(st);
  if (s === 1 || s === 0) return { state: 'scheduled', abn: null };          // 0=ABNORMAL(숨김 권장)은 기존 '예정' 동작 보존
  if (s === 100) return { state: 'finished', abn: null };
  if ([432, 434, 436, 438, 440].indexOf(s) >= 0) return { state: 'live', abn: null };   // 1~5세트 진행
  const abn = ({ 14: 'postponed', 15: 'delayed', 16: 'canceled', 17: 'interrupted', 19: 'halved', 99: 'tbd' })[s];
  if (abn === 'canceled') return { state: 'finished', abn };                  // 취소: 결과 없음(점수 표시 안 함)
  if (abn === 'interrupted' || abn === 'halved') return { state: 'live', abn }; // 진행 중 중단: 라이브 영역 유지, 라벨로 구분(가짜 세트 진행 금지)
  if (abn) return { state: 'scheduled', abn };                                // 연기·지연·미정: 시작 전 상태로 두고 라벨 표시
  return { state: 'scheduled', abn: 'unknown' };                             // 정의 없는 코드: 라이브/종료로 추정 금지
}
// 🏐 TheSports 배구 비정상 상태 코드(표준 스킴 9~13). 1=미시작, 2~7=세트 진행, 100=종료.
//   9=지연, 10=중단, 11=중단(腰斩), 12=취소, 13=미정. (0=abnormal은 기존 '예정' 동작 보존 위해 제외)
// 🇰🇷 한국 V리그 대회(unique_tournament_id) — 동명 'Volleyball League'(카타르 등)와 구분용 allow-list. 팀명 판별과 병행(시즌 ID 교체 대비).
const TS_VB_KR_TOURN = new Set(['kn54qldhe9nrvy9', 'd23xmvzhowyqg8n']);
// 🏐 종료결과 보정용 캐시/고정맵.
//   _vbFin: 한 번 '종료'로 확인된 경기(matchId→결과) — 이후 응답/캐시가 '예정'으로 되돌려도 유지(역전 방지).
//   _vbHistCache: live/history 조회 결과 캐시(종료결과 immutable=장기, 빈결과=단기).
const _vbFin = new Map();
const _vbHistCache = new Map();
// 인증 경로(/volleyball/match/live/history)로 '그 경기 ID'의 실제 종료 결과 조회. 종료(status 100)+세트점수만 반환, 없으면 null.
//   diary 상태가 늦게 갱신되는 경기를 공급사 경기 ID 기준으로 보정하기 위한 '종료 결과 조회' 인증 경로.
async function tsVolleyHistory(id) {
  if (!id) return null;
  const c = _vbHistCache.get(id);
  if (c && Date.now() - c.t < (c.v ? 6 * 3600e3 : 90000)) return c.v;   // 종료결과 6h, 빈결과 90s
  let v = null;
  try {
    const r = await tsFetch('/volleyball/match/live/history', { uuid: id }, 5000, 6000).catch(() => null);
    const res = r && r.results;
    const item = Array.isArray(res) ? (res.find(x => x && String(x.id) === String(id)) || res[0]) : res;
    const sc = item && item.score;   // [matchId, status_id, ?, {ft,p1..p5}]
    if (Array.isArray(sc)) {
      const status = Number(sc[1]); const obj = sc[3] || {};
      if (status === 100 && Array.isArray(obj.ft)) {
        const ft = [obj.ft[0] != null ? +obj.ft[0] : null, obj.ft[1] != null ? +obj.ft[1] : null];
        const sets = [];
        ['p1', 'p2', 'p3', 'p4', 'p5'].forEach(k => { const p = obj[k]; if (Array.isArray(p) && (p[0] || p[1])) sets.push({ home: p[0] != null ? +p[0] : null, away: p[1] != null ? +p[1] : null }); });
        v = { ft, sets };
      }
    }
  } catch (e) {}
  _vbHistCache.set(id, { t: Date.now(), v });
  return v;
}
function _applyVbFin(g, h) {
  if (!g || !h) return;
  g.state = 'finished'; g.statusLong = '100'; g.abnStatus = null; g.livePts = null;   // v694: 공식 종료 결과(status 100)가 확인되면 이전 비정상 표시 해제
  if (h.ft) { if (h.ft[0] != null) g.hs = h.ft[0]; if (h.ft[1] != null) g.as = h.ft[1]; }
  if (h.sets && h.sets.length) { g.setScores = h.sets; g.period = h.sets.length; }
}
async function tsVolleyballGames(date, tz) {
  tz = canonTz(tz);
  const toYmd = d => String(d).replace(/-/g, '');
  const prev = new Date(Date.parse(date + 'T12:00:00Z') - 864e5).toISOString().slice(0, 10);
  const next = new Date(Date.parse(date + 'T12:00:00Z') + 864e5).toISOString().slice(0, 10);
  const team = {}, comp = {}, countries = {}, out = [], seen = new Set();
  // 🚑 3일치 diary 병렬 조회(순차 시 느린 공급사에서 지연 누적 → 멈춤). 각 호출은 요청 타임아웃(6s)으로 상한.
  const _diaries = await Promise.all([prev, date, next].map(dt => tsFetch('/volleyball/match/diary', { date: toYmd(dt) }, 8000).catch(() => null)));
  for (const d of _diaries) {
    if (!d) continue;
    const ex = (d && d.results_extra) || {};
    (ex.country || []).forEach(c => countries[c.id] = c.name);
    // 🏐 배구는 대회 정보가 results_extra.unique_tournament 에 있음(농구의 competition 과 키가 다름) → 리그명이 비던 버그 수정
    (ex.unique_tournament || ex.competition || []).forEach(c => comp[c.id] = { name: c.name, logo: c.logo || '', country: countries[c.country_id] || '' });
    (ex.team || []).forEach(t => team[t.id] = { name: t.name, logo: t.logo || '' });
    for (const m of (d && d.results) || []) {
      const id = m.id; if (!id || seen.has(id)) continue;
      const iso = m.match_time ? new Date(m.match_time * 1000).toISOString() : null;
      if (iso && ymdInTz(iso, tz) !== date) continue;
      seen.add(id);
      const ht = team[m.home_team_id] || {}, at = team[m.away_team_id] || {}, cp = comp[m.unique_tournament_id] || comp[m.tournament_id] || {};
      const sc = m.scores || {}; const ft = sc.ft || [];
      const st = m.status_id;
      // 🏐 비정상 상태(지연·중단·연기·취소 등) 분리 — '라이브/현재세트'로 단정하지 않는다(QA: 트래커 지연 vs 앱 live/period1 충돌).
      const _vst = tsVolStatus(st), _abn = _vst.abn;
      let state = _vst.state;
      let _abnTxt = '';
      if (_abn) _abnTxt = ({ postponed: 'Postponed', tbd: 'TBD', canceled: 'Cancelled', delayed: 'Delayed', interrupted: 'Interrupted', halved: 'Suspended', unknown: '' })[_abn] || '';
      // 🏐 공식 현재 세트 번호 = 결정된 세트수(세트 승수 합)+1(진행 중). 현재 세트까지만 포함(현재 세트 0:0 보존), 이후 미시작 세트 제외. 임의 0 생성 금지.
      //    ⚠️ 비정상 상태면 '현재 진행 세트'를 더하지 않는다(지연 중인데 1세트 진행처럼 보이던 문제 방지).
      const _decided = (+ft[0] || 0) + (+ft[1] || 0);
      const _curSet = (state === 'live' && !_abn) ? _decided + 1 : _decided;
      const setScores = [];
      ['p1', 'p2', 'p3', 'p4', 'p5'].forEach((k, idx) => { const p = sc[k]; if (!Array.isArray(p)) return; if (_curSet > 0 && (idx + 1) > _curSet) return; setScores.push({ home: (p[0] != null ? +p[0] : null), away: (p[1] != null ? +p[1] : null) }); });
      // 🏐 'Volleyball League'(남/여)는 한국·카타르 등 여러 나라가 동명(국가 빈값)으로 들어옴 →
      //   ① 알려진 한국 V리그 대회 ID 또는 ② 팀명이 실제 한국 V리그 팀일 때만 'V리그 남/여자부'로 표기.
      //   아니면 원명 유지(카타르 Al Sadd 등 오표기 방지). 이름만/국가빈값만으로 한국 단정 금지.
      let _leagueDisp = tsLeagueDisplay('volleyball', cp.name, cp.country) || '';
      if (/^Volleyball League( Women)?$/i.test(cp.name || '') && !cp.country) {
        const _tid = m.unique_tournament_id || m.tournament_id || '';
        const _isKr = TS_VB_KR_TOURN.has(_tid) || !!vbKrCanon(ht.name) || !!vbKrCanon(at.name);
        if (!_isKr) _leagueDisp = cp.name;   // 한국 아님 → 원명 유지
      }
      out.push({
        id: 'ts' + id, tsid: id, sport: 'volleyball',
        league: _leagueDisp, leagueOrig: cp.name || '', leagueLogo: cp.logo || '', leagueId: m.unique_tournament_id || m.tournament_id || '', country: cp.country || '',
        home: ht.name || '', homeLogo: ht.logo || '', away: at.name || '', awayLogo: at.logo || '',
        homeTid: m.home_team_id, awayTid: m.away_team_id,
        hs: (ft[0] != null ? +ft[0] : null), as: (ft[1] != null ? +ft[1] : null),   // 세트 승수
        status: '', statusLong: _abnTxt || String(st), abnStatus: _abn, period: (_curSet > 0 ? _curSet : setScores.length),
        setScores: setScores.length ? setScores : null,
        livePts: (state === 'live' && _curSet > 0 && setScores.length >= _curSet) ? setScores[_curSet - 1] : null,
        box: null, curInning: null, inningHalf: null,
        date: iso, state: state, _src: 'thesports'
      });
    }
  }
  // 🏐 종료결과 보정 + 역전 방지 —
  //   (1) diary가 종료로 확정한 경기는 _vbFin에 고정(이후 응답/캐시가 예정으로 돌아와도 유지).
  //   (2) 시작이 지났는데 아직 종료 아님 → 인증 경로 live/history로 '그 경기 ID'의 실제 종료결과 조회해 반영.
  //       (시간만으로 종료 추정 금지 — status 100 + 세트점수가 실제로 올 때만 반영)
  const nowMs = Date.now();
  out.forEach(g => { if (g.state === 'finished' && !g.abnStatus) _vbFin.set(g.tsid, { ft: [g.hs, g.as], sets: g.setScores || [], at: Date.now() }); });   // v694: 취소(결과 없음)는 종료 결과로 고정하지 않음
  // 시작 경과 + 미종료 경기만, 비용 상한: 최근 시작 순 최대 25건(캐시로 반복 조회 비용 최소화).
  const pend = out.filter(g => g.state !== 'finished' && g.date && Date.parse(g.date) < nowMs && (nowMs - Date.parse(g.date)) < 12 * 3600e3);
  pend.sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
  await Promise.all(pend.slice(0, 15).map(async g => {
    const h = await tsVolleyHistory(g.tsid);
    if (h) { _applyVbFin(g, h); _vbFin.set(g.tsid, { ft: h.ft, sets: h.sets, at: Date.now() }); }
  }));
  // 고정맵 반영(늦은 응답·오래된 캐시가 종료→예정으로 되돌리지 못하게). 18시간 경과분은 만료.
  out.forEach(g => { if (g.state !== 'finished') { const f = _vbFin.get(g.tsid); if (f && Date.now() - f.at < 18 * 3600e3) _applyVbFin(g, f); } });
  for (const [k, f] of _vbFin) { if (Date.now() - f.at > 24 * 3600e3) _vbFin.delete(k); }
  return out;
}
/* v716: 공급사 한글 번역값 검사 — 실측 12/1~3 Kansai University(팀 dj2ryohk7leq1zp) name_ko = "한국어로 번역하면 다음과 같습니다:"
   (번역 도구의 안내 문구가 이름으로 저장된 공급사 데이터 오류). 이런 값은 버리고 영문 원명을 그대로 표시(임의 번역 생성 안 함). */
function _koNameOk(v) { const t = String(v || '').trim(); if (!t) return false; if (!/[\uac00-\ud7a3]/.test(t) && /[\u3040-\u30ff\u3400-\u9fff]/.test(t)) return false;   /* v748: 한국어 번역값이 한글 없이 중국어·일본어 글자뿐이면(예: '山东英雄队预备队') 버리고 원명 표시 */ if (/번역|다음과\s*같습니다|translat/i.test(t)) return false; if (/[:：]\s*$/.test(t)) return false; return true; }
function _koMapClean(m) { const o = {}; let drop = 0; for (const k of Object.keys(m || {})) { if (_koNameOk(m[k])) o[k] = m[k]; else drop++; } return { map: o, drop }; }
// 🌐 TheSports 한국어 번역 로더 — type=4(팀)·type=3(리그) 페이지 순회. 하루 1회, 백그라운드.
async function tsLangFetchType(slug, type) {
  const out = {};
  for (let page = 1; page <= 80; page++) {
    const r = await tsFetch('/' + slug + '/language/list', { type, page }, 24 * 3600 * 1000, 15000).catch(() => null);
    const arr = (r && r.results) || [];
    if (!Array.isArray(arr) || !arr.length) break;
    for (const e of arr) { if (e && e.id && e.name_ko && _koNameOk(e.name_ko)) out[e.id] = e.name_ko; }
    if (arr.length < 1000) break;
  }
  return out;
}
let _tsLangInflight = {};
async function tsLoadLang(sport) {
  const slug = TS_LANG_SPORTS[sport]; if (!slug) return;
  const cur = TS_LANG[sport];
  if (cur && cur.at && (Date.now() - cur.at < 24 * 3600 * 1000) && Object.keys(cur.team || {}).length) return;
  if (_tsLangInflight[sport]) return _tsLangInflight[sport];
  _tsLangInflight[sport] = (async () => {
    try {
      const [team, comp] = await Promise.all([tsLangFetchType(slug, 4), tsLangFetchType(slug, 3)]);
      if (Object.keys(team).length) {
        TS_LANG[sport] = tsKoFix(sport, { team, comp: Object.assign({}, comp), at: Date.now() });   // v745: 저장(DB)은 공급사 원본 그대로, 메모리만 정정
        if (langCol) await langCol.updateOne({ _id: sport }, { $set: { team, comp, at: Date.now() } }, { upsert: true }).catch(() => {});
        console.log(`[lang] ${sport} 한글 번역 로드: 팀 ${Object.keys(team).length} · 리그 ${Object.keys(comp).length}`);
      }
    } catch (e) { console.error('[lang]', sport, e.message); }
    finally { delete _tsLangInflight[sport]; }
  })();
  return _tsLangInflight[sport];
}
// 게임 배열에 한글명(homeKo/awayKo/leagueKo) 부착 — id 기준(한국어 설정일 때 프론트에서 사용)
function attachKo(sport, games) {
  if (!games || !games.length) return;
  if (TS_LANG_SPORTS[sport]) tsLoadLang(sport).catch(() => {});   // 백그라운드 적재/갱신
  for (const g of games) { if (g && g.homeKo && !_koNameOk(g.homeKo)) delete g.homeKo; if (g && g.awayKo && !_koNameOk(g.awayKo)) delete g.awayKo; if (g && g.leagueKo && !_koNameOk(g.leagueKo)) delete g.leagueKo; }   // v716: 캐시에 남은 잘못된 번역 제거
  const L = TS_LANG[sport]; if (!L || !L.team) return;
  for (const g of games) {
    if (g.homeTid && L.team[g.homeTid]) g.homeKo = L.team[g.homeTid];
    if (g.awayTid && L.team[g.awayTid]) g.awayKo = L.team[g.awayTid];
    const lid = g.leagueId || g.compId || g.competition_id || '';
    if (lid && L.comp && L.comp[lid]) g.leagueKo = L.comp[lid];
  }
}
async function buildGamesCore(sport, date, tz) {
  // 🎮 e스포츠(LOL/DOTA2/CS2) = 더스포츠 전용(세 게임 병합). API-Sports 폴백 없음.
  if (sport === 'esports') {
    let games = []; try { games = await tsEsportsGames(date, tz); } catch (e) {}
    const gk = 'TS|esports|' + date + '|' + (canonTz(tz) || '');
    if (games.length) { _lastGoodMinor.set(gk, { t: Date.now(), list: games.slice() }); return { games, j: { results: games.length, src: 'thesports' } }; }
    const prev = _lastGoodMinor.get(gk);
    if (prev && prev.list && prev.list.length && Date.now() - prev.t < 120000) return { games: prev.list.slice(), j: { results: prev.list.length, src: 'thesports-cache' } };
    return { games: [], j: { results: 0, src: 'thesports' } };
  }
  const cfg = AS[sport]; if (!cfg) return { games: [], j: {} };
  tz = canonTz(tz);
  // 🏒 하키 = 더스포츠(ice_hockey) 우선 — NHL·KHL 등 풀커버리지+경기장. 비면 아래 API-Sports 폴백.
  if (sport === 'hockey' && !tsCircuitOpen('hockey')) {
    let games = []; try { games = await tsHockeyGames(date, tz); } catch (e) {}
    tsCircuitNote('hockey', games.length > 0);
    const gk = 'TS|hockey|' + date + '|' + (tz || '');
    if (games.length) { _lastGoodMinor.set(gk, { t: Date.now(), list: games.slice() }); return { games, j: { results: games.length, src: 'thesports' } }; }
    const prev = _lastGoodMinor.get(gk);
    if (prev && prev.list && prev.list.length && Date.now() - prev.t < 90000) return { games: prev.list.slice(), j: { results: prev.list.length, src: 'thesports-cache' } };
    // 폴백: 아래 API-Sports 하키
  }
  // ⚽ 축구 = 더스포츠 (CFG.ftbSrc). 비면 아래 API-Sports 폴백.
  if (sport === 'football' && CFG.ftbSrc === 'thesports' && !tsCircuitOpen('football')) {
    let games = [];
    try {
      const prev = new Date(Date.parse(date + 'T12:00:00Z') - 864e5).toISOString().slice(0, 10);
      const next = new Date(Date.parse(date + 'T12:00:00Z') + 864e5).toISOString().slice(0, 10);
      // 🚑 3일치 병렬 조회(순차 시 느린 공급사에서 콜드 빌드가 3배 지연 → 멈춤)
      const _fb = await Promise.all([prev, date, next].map(dt => tsFootballGames(dt).catch(() => [])));
      let all = [].concat.apply([], _fb);
      const seen = new Set();
      games = all.filter(g => { if (!g.date || ymdInTz(g.date, tz) !== date) return false; if (seen.has(g.tsid)) return false; seen.add(g.tsid); return true; })
        .map(g => Object.assign({}, g, { id: 'ts' + g.tsid }));
    } catch (e) {}
    tsCircuitNote('football', games.length > 0);
    const gk = 'TS|football|' + date + '|' + (tz || '');
    if (games.length) { _lastGoodMinor.set(gk, { t: Date.now(), list: games.slice() }); return { games, j: { results: games.length, src: 'thesports' } }; }
    const prev = _lastGoodMinor.get(gk);
    if (prev && prev.list && prev.list.length && Date.now() - prev.t < 90000) return { games: prev.list.slice(), j: { results: prev.list.length, src: 'thesports-cache' } };
    // 폴백: 아래 API-Sports 축구
  }
  // 🏐 배구 = 더스포츠 (CFG.volSrc). 비면 아래 API-Sports 폴백.
  if (sport === 'volleyball' && CFG.volSrc === 'thesports' && !tsCircuitOpen('volleyball')) {
    let games = []; try { games = await tsVolleyballGames(date, tz); } catch (e) {}
    tsCircuitNote('volleyball', games.length > 0);
    const gk = 'TS|volleyball|' + date + '|' + (tz || '');
    if (games.length) { _lastGoodMinor.set(gk, { t: Date.now(), list: games.slice() }); return { games, j: { results: games.length, src: 'thesports' } }; }
    const prev = _lastGoodMinor.get(gk);
    if (prev && prev.list && prev.list.length && Date.now() - prev.t < 90000) return { games: prev.list.slice(), j: { results: prev.list.length, src: 'thesports-cache' } };
    // 폴백: 아래 API-Sports 배구
  }
  // 🏀 농구 = 더스포츠(초단위 시계+라인업) 강제 옵션
  if (sport === 'basketball' && CFG.bskSrc === 'thesports' && !tsCircuitOpen('basketball')) {
    let games = []; try { games = await tsBasketballGames(date, tz); } catch (e) {}
    tsCircuitNote('basketball', games.length > 0);
    const gk = 'TS|basketball|' + date + '|' + (tz || '');
    if (games.length) { _lastGoodMinor.set(gk, { t: Date.now(), list: games.slice() }); return { games, j: { results: games.length, src: 'thesports' } }; }
    const prev = _lastGoodMinor.get(gk);
    if (prev && prev.list && prev.list.length && Date.now() - prev.t < 90000) return { games: prev.list.slice(), j: { results: prev.list.length, src: 'thesports-cache' } };
    // ⚠️ TheSports 농구가 비어있으면(플랜 미커버/장애) 하드 리턴하지 않고 아래 Goalserve→API-Sports로 폴백한다.
    //    (축구·배구와 동일한 폴백 정책. 하드 리턴 시 농구 탭 전체가 빈 화면이 되던 버그 수정)
  }
  // 🏀 농구 = Goalserve 우선(라이브 쿼터+시계). 비어있으면(테스트키 만료/장애) API-Sports로 자동 폴백.
  //    관리자 설정(CFG.bskSrc): 'auto'(기본) / 'goalserve'(강제) / 'apisports'(강제 폴백) / 'thesports'(초단위)
  if (sport === 'basketball' && CFG.bskSrc !== 'apisports') {
    let games = [];
    try { games = await gsBasketballGames(date, tz); } catch {}
    const gk = 'GS|basketball|' + date + '|' + (tz || '');
    if (!games.length && CFG.bskSrc === 'goalserve') return { games: [], j: { results: 0, src: 'goalserve-forced' } };
    if (games.length) {   // Goalserve 정상
      _lastGoodMinor.set(gk, { t: Date.now(), list: games.slice() });
      for (const [k, v] of _lastGoodMinor) { if (Date.now() - v.t > 1800000) _lastGoodMinor.delete(k); }
      return { games, j: { results: games.length, src: 'goalserve' } };
    }
    // Goalserve 빈 응답 — 최근 90초 내 정상빌드 있으면 잠깐 버팀(일시 장애 깜빡임 방지)
    const prev = _lastGoodMinor.get(gk);
    if (prev && prev.list && prev.list.length && Date.now() - prev.t < 90000) {
      return { games: prev.list.slice(), j: { results: prev.list.length, src: 'goalserve-cache' } };
    }
    // 장기 비어있음(테스트키 만료 등) → 아래 API-Sports 일반 경로로 폴백(early-return 안 함)
  }
  // 옛 타임존 별칭(Asia/Saigon 등) 표준화 → 날짜 필터 안정화
  // 🏐 배구·농구·하키 등 v1 종목: API가 기기 타임존별 날짜버킷을 불안정하게 반환(라이브 경기 누락) →
  //    안정적인 Asia/Seoul로 조회한 뒤, 화면 표시는 기기 타임존 날짜로 필터한다.
  const MINOR = ['volleyball', 'basketball', 'hockey', 'handball', 'rugby'];
  const isMinor = MINOR.includes(sport);
  // 🌐 모든 종목을 단일 타임존 버킷(Asia/Seoul)으로 조회 → 사용자 타임존(베트남 Asia/Saigon·태국·인니 등)마다
  //    API를 따로 호출해 하루 요청한도(쿼터)를 소진하던 문제 해결. 전 지역이 같은 캐시를 공유한다.
  //    표시용 날짜 그룹은 아래에서 기기 타임존으로 필터한다.
  const apiTz = 'Asia/Seoul';
  // 🗓️ 날짜 그룹 — KBO/NPB=한국시간, MLB=미국(동부) 날짜 기준. 미국 저녁 경기는 한국시간 다음날 새벽이라 전날·다음날치도 받아 필터
  const prevDate = new Date(Date.parse(date + 'T12:00:00Z') - 864e5).toISOString().slice(0, 10);
  const nextDate = new Date(Date.parse(date + 'T12:00:00Z') + 864e5).toISOString().slice(0, 10);
  // 단일 버킷(Seoul)으로 받으므로 축구도 전날·당일·다음날 3일치를 받아 기기 타임존 날짜로 거른다(경계 경기 누락 방지).
  const apiDates = [prevDate, date, nextDate];
  let j = {}; let games = []; const _seen = new Set();
  for (const dt of apiDates) {
    const jj = await asRaw(sport, `${cfg.path}?date=${dt}&timezone=${tzq(apiTz)}`, 8000).catch(() => ({ response: [] }));
    if (dt === date) j = jj;
    (jj.response || []).map(g => normAS(sport, g)).filter(Boolean).forEach(g => { if (!_seen.has(g.id)) { _seen.add(g.id); g._apiDate = dt; games.push(g); } });
  }
  // 🚫 고교야구(고시엔 등) 제외 — 로고·데이터 빈약해 제외
  games = games.filter(g => !/koshien|senbatsu|high\s*school|甲子園|고교|highschool/i.test(String(g.league || '')));
  const STATS_LG = { 'MLB': 1, 'LMB': 23, 'IL': 11, 'PCL': 11 };
  if (sport === 'baseball' && games.some(g => STATS_LG[g.league])) {
    const smByDate = {};
    for (const dt of apiDates) {
      const need = [...new Set(games.filter(g => g._apiDate === dt && STATS_LG[g.league]).map(g => STATS_LG[g.league]))];
      if (!need.length) continue;
      const sm = {}; for (const sid of need) { const m = await mlbScoreMap(dt, sid, tz).catch(() => ({})); for (const k in m) { if (k.indexOf('P|') === 0) sm[k] = (sm[k] || []).concat(m[k]); else sm[k] = m[k]; } } smByDate[dt] = sm;
    }
    games.forEach(g => {
      if (!STATS_LG[g.league]) return;
      const sm = smByDate[g._apiDate] || {};
      const hN = mlbNick(g.home), aN = mlbNick(g.away);
      // 🔑 B2: 팀쌍 배열에서 경기 확정 — 팀쌍 경기가 하나면 그대로, 여러 개(시리즈·더블헤더)면 시작시각 ±90분 유일 매칭만. 확정 못하면 덮어쓰지 않음(API-Sports 원래 값 유지).
      const arr = sm['P|' + [hN, aN].sort().join('|')] || [];
      const _seen = new Set(); const uarr = []; for (const x of arr) { if (!_seen.has(x.gamePk)) { _seen.add(x.gamePk); uarr.push(x); } }
      let e = null;
      if (uarr.length === 1) e = uarr[0];
      else if (uarr.length > 1) { const gStart = g.date ? Date.parse(g.date) : NaN; if (!isNaN(gStart)) { const near = uarr.filter(x => x.gameDate && Math.abs(Date.parse(x.gameDate) - gStart) <= 90 * 60e3); if (near.length === 1) e = near[0]; } }
      if (!e) return;
      const H = e.byNick[hN] || {}, A = e.byNick[aN] || {};
      if (H.pitcher || A.pitcher) g.pitchers = {   // 예상 선발투수(+사진용 ID·시즌 성적)
        home: { name: H.pitcher || null, id: H.pitcherId || null, era: H.era || null, w: H.w != null ? H.w : null, l: H.l != null ? H.l : null },
        away: { name: A.pitcher || null, id: A.pitcherId || null, era: A.era || null, w: A.w != null ? A.w : null, l: A.l != null ? A.l : null }
      };
      if (H.r != null) g.hs = H.r;
      if (A.r != null) g.as = A.r;
      g.state = e.state;
      g.status = e.state === 'finished' ? 'FT' : e.state === 'live' ? 'IN' : 'NS';
      if (e.inning != null) { g.curInning = e.inning; g.period = e.inning; }
      if (e.half) g.inningHalf = e.half === 'Top' ? 'top' : e.half === 'Bottom' ? 'bottom' : g.inningHalf;
      if (e.bso) g.bso = e.bso;
      const prevH = g.box && g.box.home ? g.box.home : {}, prevA = g.box && g.box.away ? g.box.away : {};
      // 이닝별 득점: MLB StatsAPI(H.innings, 연장 포함)이 있으면 그걸 우선 사용(연장 회차가 이닝표에 표시됨). 없으면 기존 값 유지.
      const _hInn = (H.innings && Object.keys(H.innings).length) ? H.innings : (prevH.innings || {});
      const _aInn = (A.innings && Object.keys(A.innings).length) ? A.innings : (prevA.innings || {});
      g.box = {
        home: { r: H.r != null ? H.r : g.hs, h: H.h != null ? H.h : (prevH.h ?? null), e: H.e != null ? H.e : (prevH.e ?? null), bb: H.bb != null ? H.bb : null, innings: _hInn },
        away: { r: A.r != null ? A.r : g.as, h: A.h != null ? A.h : (prevA.h ?? null), e: A.e != null ? A.e : (prevA.e ?? null), bb: A.bb != null ? A.bb : null, innings: _aInn }
      };
    });
  }
  // ⚾ 야구 = TheSports 1순위(계약 메인). MLB만 MLB 공식 무료 StatsAPI 유지(API-Sports 아님·최고품질), 그 외 전 리그는 TheSports로 교체.
  if (sport === 'baseball' && TS_ON && CFG.bsbSrc !== 'apisports') {
    try {
      const keepApi = /\bMLB\b|major\s*league\s*baseball/i;   // MLB는 공식 StatsAPI 유지(TheSports보다 피치·박스 상세)
      const hsRe = /koshien|senbatsu|high\s*school|甲子園|고교|amateur|university|college/i;
      const ts = await tsBaseballGames(date).catch(() => []);
      // MLB·고교 제외한 모든 TheSports 야구 경기를 메인으로 사용(KBO·NPB·CPBL·멕시칸·기타 포함)
      const kn = ts.filter(g => !hsRe.test(g.league || '') && !keepApi.test(g.league || ''));
      if (kn.length) {
        // 🔑 닉네임(마지막 단어) 쌍으로 매칭. TheSports 커버 경기는 API-Sports 버전 제거 후 TheSports로 교체, 없는 경기는 추가.
        const key = g => [nkLast(g.home), nkLast(g.away)].sort().join('|');
        const knKeys = new Set(kn.map(key));
        games = games.filter(g => keepApi.test(g.league || '') || !knKeys.has(key(g)));  // MLB는 항상 유지, 그 외 TheSports가 커버하면 제거
        games = games.concat(kn);
      }
    } catch (e) { /* TheSports 실패 시 API-Sports 유지 */ }
  }
  // 🗓️ 야구만 날짜 필터: 경기 시작(UTC)을 기기 타임존으로 변환한 날짜가 선택 날짜와 같은 경기만 (MLB KST 시차 정확 처리)
  //    그 외 종목은 API가 timezone 파라미터로 이미 그날 경기만 반환 → 추가 필터 없음(경기 누락 방지)
  if (sport === 'baseball') games = games.filter(g => !g.date || ymdInTz(g.date, tz) === date);
  // ⚽ 축구도 이제 단일 버킷(Seoul)으로 3일치 받으므로 기기 타임존 날짜로 필터 (타임존별 중복 API호출 제거 → 쿼터 보호)
  if (sport === 'football') games = games.filter(g => !g.date || ymdInTz(g.date, tz) === date);
  // 🏐 마이너 종목: 서울tz로 3일치 받아왔으니, 기기 타임존 날짜와 같은 경기만 남긴다(라이브는 오늘 버킷에 들어와 유지됨)
  if (isMinor) games = games.filter(g => !g.date || ymdInTz(g.date, tz) === date);
  // 🛡️ 마이너 종목 + 축구 간헐적 사라짐 방지: API가 잠깐 빈 응답(쿼터/타임아웃)을 줘도 직전 정상빌드의 같은-날짜 경기는 유지
  if (isMinor || sport === 'football') {
    try {
      const mk = 'MN|' + sport + '|' + date + '|' + (tz || '');
      const prev = _lastGoodMinor.get(mk);
      if (prev && prev.list && prev.list.length) {
        const ids = new Set(games.map(g => String(g.id)));
        prev.list.forEach(pg => { if (!ids.has(String(pg.id))) games.push(pg); });
      }
      if (games.length) _lastGoodMinor.set(mk, { t: Date.now(), list: games.slice() });
      for (const [k, v] of _lastGoodMinor) { if (Date.now() - v.t > 1800000) _lastGoodMinor.delete(k); }
    } catch {}
  }
  // 🛡️ MLB/야구 간헐적 사라짐 방지: 이번 빌드에 없는데 직전 정상빌드에 있던 같은-날짜 경기는 유지(업스트림 일시 빈응답 대응)
  if (sport === 'baseball') {
    try {
      const kk = 'BB|' + date + '|' + (tz || '');
      const prev = _lastGoodBB.get(kk);
      if (prev && prev.list && prev.list.length) {
        const ids = new Set(games.map(g => String(g.id)));
        prev.list.forEach(pg => { if (!ids.has(String(pg.id))) games.push(pg); });
      }
      if (games.length) _lastGoodBB.set(kk, { t: Date.now(), list: games.slice() });
      for (const [k, v] of _lastGoodBB) { if (Date.now() - v.t > 1800000) _lastGoodBB.delete(k); }
    } catch {}
  }
  // ⚾ 최종 중복 제거: 같은 경기가 두 소스(API-Sports·TheSports)에서 팀명만 다르게 두 번 뜨는 것 방지.
  //    공급사 공식 id는 네임스페이스가 달라 교차 비교 불가 → '날짜 + 양 팀 토큰 겹침 + 시작시각 근접'으로 동일 경기 판정.
  //    ⚾ 더블헤더 보존: 같은 팀·같은 날이라도 시작시각이 3시간 넘게 벌어지면 별개 경기로 둘 다 유지.
  if (sport === 'baseball') {
    const bestScore = g => {
      let s = 0;
      const st = String(g.status || g.state || '').toUpperCase();
      if (g.state === 'live' || /IN|TOP|BOT/.test(st)) s += 1000; else if (g.state === 'finished') s += 100;
      if (g.inningHalf) s += 40;              // 초/말 정보 = TheSports
      if (g.bso) s += 40;                     // B/S/O 카운트 = TheSports
      if (g.box && (g.box.home && (g.box.home.h != null))) s += 10;
      s += String(g.home || '').length + String(g.away || '').length; // 긴 정식 팀명 우선
      return s;
    };
    // 팀명 → 비교 토큰(도시/약칭/언어 차이에 강인). 2글자 이상, 공통 불용어 제거.
    const _tok = n => String(n || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
      .replace(/[^a-z0-9가-힣\s]/g, ' ').split(/\s+/)
      .filter(w => w.length >= 2 && !/^(fc|bc|sc|club|baseball|team|the)$/.test(w));
    const _ov = (a, b) => { const A = new Set(_tok(a)); return _tok(b).some(w => A.has(w)); };   // 한 토큰이라도 겹치면 같은 팀
    const _hour = g => { const t = g.date ? Date.parse(g.date) : NaN; return isNaN(t) ? null : t / 3600000; };
    const _same = (a, b) => {
      if ((a.date ? ymdInTz(a.date, tz) : '') !== (b.date ? ymdInTz(b.date, tz) : '')) return false;
      const direct = _ov(a.home, b.home) && _ov(a.away, b.away);
      const swap = _ov(a.home, b.away) && _ov(a.away, b.home);   // 공급사 간 홈/원정 뒤바뀜 대비
      if (!direct && !swap) return false;
      const ha = _hour(a), hb = _hour(b);
      if (ha != null && hb != null && Math.abs(ha - hb) > 3) return false;   // 더블헤더: 시작 3h↑ 차이면 별개 경기
      return true;
    };
    const kept = [];
    for (const g of games) {
      const i = kept.findIndex(k => _same(k, g));
      if (i < 0) { kept.push(g); continue; }
      if (bestScore(g) > bestScore(kept[i])) kept[i] = g;   // 더 풍부한 쪽만 남김
    }
    games = kept;
  }
  // ⚾ 선발투수 시즌성적(ERA·승·패) 채우기 — 화면에 보이는 경기 투수만, 선수별 1시간 캐시로 호출 최소화
  if (sport === 'baseball') {
    const need = new Set();
    games.forEach(g => { if (g.pitchers) ['home', 'away'].forEach(s => { const p = g.pitchers[s]; if (p && p.id && p.era == null) need.add(p.id); }); });
    if (need.size) {
      const stats = {};
      await Promise.all([...need].map(async id => { stats[id] = await mlbPitcherSeason(id).catch(() => null); }));
      games.forEach(g => { if (g.pitchers) ['home', 'away'].forEach(s => {
        const p = g.pitchers[s], st = p && p.id ? stats[p.id] : null;
        if (p && st) { if (p.era == null && st.era && st.era !== '-') p.era = String(st.era); if (p.w == null) p.w = st.w; if (p.l == null) p.l = st.l; }
      }); });
    }
  }
  // ⚽ 축구 팀별 통계(점유율·슈팅·유효슈팅·카드) — 라이브 + 종료 경기(최종 카드 표시). 종료는 길게 캐시.
  if (sport === 'football') {
    const liveG = games.filter(g => g.state === 'live');
    const finG = games.filter(g => g.state === 'finished');
    const targets = liveG.concat(finG).slice(0, 200);   // 라이브 우선 + 종료, 최대 200경기(사실상 전 경기)
    // 캐시 히트는 즉시 처리, 미스만 API 호출 — 미스는 배치(20개씩)로 나눠 rate-limit 버스트 방지
    const fetchOne = async g => {
      try {
        const ck = 'FBS:' + g.id, hit = cache.get(ck);
        const ttl = g.state === 'finished' ? 3600000 : 30000;   // 종료=1시간(안 변함), 라이브=30초
        let stats;
        // 통계가 비어있으면(경기 직후 API 지연·일시 실패 등) 25초만 캐시 → 점유율 나올 때까지 빨리 재시도
        if (hit && Date.now() - hit.t < (hit.v ? ttl : 25000)) stats = hit.v;
        else {
          const st = await asRaw('football', `/fixtures/statistics?fixture=${g.id}`, 15000);
          const val = (arr, type) => { const it = (arr || []).find(x => x.type === type); return it ? it.value : null; };
          const s = {};
          (st.response || []).forEach(row => {
            const tid = row.team ? row.team.id : null, tn = row.team ? row.team.name : '';
            let side = (tid != null && tid === g.homeId) ? 'home' : (tid != null && tid === g.awayId) ? 'away' : null;
            if (!side) side = tn === g.home ? 'home' : tn === g.away ? 'away' : null;
            if (!side) return;
            const a = row.statistics || [];
            s[side] = {
              poss: val(a, 'Ball Possession'),                          // "66%"
              shots: val(a, 'Total Shots'),
              sot: val(a, 'Shots on Goal'),
              y: val(a, 'Yellow Cards') || 0,
              r: val(a, 'Red Cards') || 0
            };
          });
          stats = (s.home || s.away) ? { home: s.home || {}, away: s.away || {} } : null;
          cache.set(ck, { t: Date.now(), v: stats });
        }
        if (stats) {
          g.stats = stats;
          const hy = (stats.home || {}).y || 0, hr = (stats.home || {}).r || 0, ay = (stats.away || {}).y || 0, ar = (stats.away || {}).r || 0;
          if (hy || hr || ay || ar) g.cards = { home: { y: hy, r: hr }, away: { y: ay, r: ar } };
        }
      } catch {}
    };
    // 캐시된 것 먼저 즉시 반영, 미완료(API 호출 필요)만 6개씩 배치로 순차 처리(버스트 rate-limit 회피 → 누락 방지)
    for (let i = 0; i < targets.length; i += 6) {
      await Promise.all(targets.slice(i, i + 6).map(fetchOne));
      if (i + 6 < targets.length) await new Promise(r => setTimeout(r, 150));
    }
  }
  // ⚡ 지난 킥오프인데 아직 '예정'인 축구 경기는 fixture id 직접조회로 최신 상태 보정 (api-football 날짜목록이 NS로 안 바뀌는 문제 대응)
  if (sport === 'football') {
    try {
      const now = Date.now();
      if (now - (globalThis._staleRefetchAt || 0) > 40000) {
      globalThis._staleRefetchAt = now;
      const stale = games.filter(g => g.state === 'scheduled' && g.date && (now - Date.parse(g.date) > 6 * 60000)).slice(0, 20);
      for (let bi = 0; bi < stale.length; bi += 20) {
        const ids = stale.slice(bi, bi + 20).map(g => g.id).join('-');
        const jj = await asRaw('football', `/fixtures?ids=${ids}&timezone=${tzq(tz)}`, 3000).catch(() => ({ response: [] }));
        const fresh = {};
        (jj.response || []).forEach(x => { const n = normAS('football', x); if (n) fresh[n.id] = n; });
        games = games.map(g => fresh[g.id] || g);
      }
      }
    } catch (e) {}
  }
  // ⏱️ 종료됐는데 stale 상태(HT/1H/2H 등 live)로 남는 축구 경기 보정: 킥오프 후 170분 지나면 무조건 종료(FT) 처리
  if (sport === 'football') {
    const now2 = Date.now();
    games.forEach(g => {
      if (g.state === 'live' && g.date) {
        const mins = (now2 - Date.parse(g.date)) / 60000;
        if (mins > 170) {
          g.state = 'finished';
          const st = String(g.status || '').toUpperCase();
          if (!st || ['HT', '1H', '2H', 'ET', 'BT', 'P', 'LIVE', 'INT', 'SUSP'].includes(st)) g.status = 'FT';
        }
      }
    });
  }
  // 🛡️ [전종목] 시작 시각이 아직 미래인데 '종료/라이브'로 온 경기 → '예정'으로 보정.
  //     (API-Sports가 경기 시작 전 KBO 등에 FT·0:0을 주는 결함 방어. 미래 경기는 종료·진행일 수 없음)
  {
    const nowMs = Date.now();
    games.forEach(g => {
      if (g.state && g.state !== 'scheduled' && g.date) {
        const st = Date.parse(g.date);
        if (st && st - nowMs > 5 * 60000) { g.state = 'scheduled'; g.status = 'NS'; }
      }
    });
  }
  if (j && !j.src) j.src = 'apisports';   // 계측용 출처 표기(원본/캐시 구분)
  try { attachKo(sport, games); } catch (e) {}   // 🌐 한글명(id 기준) 부착 — 한국어 설정 시 프론트에서 사용
  return { games, j };
}

// ⚡ 경기목록 전체 결과를 짧게 캐시 (피드 7초·중계봇 10초·픽제공·푸시가 공유 → 외부호출/CPU 절감)
// ⚡ 종목별 캐시/갱신 주기: 축구=Mega(15만/일) 빠르게, 야구=Ultra 중간, 그 외=보수적(Pro 한도 보호)
// 단일 타임존 버킷(전 지역 공유)이라 TTL을 당겨도 API 호출이 적음 → 업데이트 체감 속도 개선
function sportTtl(sport){ return sport==='football' ? 7000 : sport==='baseball' ? 8000 : 8000; }
const gamesCoreCache = new Map();
// 🔗 single-flight: 같은 키의 동시 빌드를 1건으로 병합(콜드·30초초과·오류복구 경로 모두)
const _coreInflight = new Map();
function coreBuildOnce(k, sport, date, tz) {
  const ex = _coreInflight.get(k);
  if (ex) { METRICS.cache.merge++; return ex; }   // 진행 중 빌드에 합류 → 원본 API 중복 호출 방지
  const p = buildGamesCore(sport, date, tz)
    .finally(() => { _coreInflight.delete(k); });   // 성공·실패·타임아웃 모두 정리
  _coreInflight.set(k, p);
  return p;
}
async function buildGamesCoreCached(sport, date, tz, ttl = sportTtl(sport)) {
  const v = await _buildGamesCoreCachedRaw(sport, date, tz, ttl);
  try { if (v && v.games) attachKo(sport, v.games); } catch (e) {}   // 🌐 모든 경로 공통: 한글명 부착(캐시 적중 시에도 매번)
  return v;
}
async function _buildGamesCoreCachedRaw(sport, date, tz, ttl = sportTtl(sport)) {
  const k = sport + '|' + date + '|' + (tz || '');
  const hit = gamesCoreCache.get(k), now = Date.now();
  if (hit) {
    const age = now - hit.t;
    // 🕒 아주 오래된 캐시(복귀 유저 등, 30초 초과)면 새로 받아서 반환 — single-flight로 동시요청 1건만 원본 호출
    if (age > 30000) {
      METRICS.cache.miss++;
      try { const v = await coreBuildOnce(k, sport, date, tz); gamesCoreCache.set(k, { t: Date.now(), v }); return v; }
      catch { return hit.v; }   // 실패 시 마지막 정상값 유지
    }
    // ⚡ stale-while-revalidate: 보통의 만료는 이전 값 즉시 반환 + 뒤에서 1건만 갱신
    if (age >= ttl && !_coreInflight.has(k)) {
      METRICS.cache.refresh++;
      coreBuildOnce(k, sport, date, tz).then(v => gamesCoreCache.set(k, { t: Date.now(), v })).catch(() => {});
    }
    METRICS.cache.hit++;
    return hit.v;
  }
  METRICS.cache.miss++;
  const v = await coreBuildOnce(k, sport, date, tz);   // 콜드: 동시 요청 전부 이 1건을 공유
  gamesCoreCache.set(k, { t: now, v });
  if (gamesCoreCache.size > 40) { for (const [key, val] of gamesCoreCache) { if (now - val.t > 120000) gamesCoreCache.delete(key); } }
  return v;
}
// 날짜별 경기 (정규화 + 해외배당 매칭)
const fullGamesCache = new Map();
async function buildFullGames(sport, date, tz) {
  const { games, j } = await buildGamesCoreCached(sport, date, tz);
    games.sort((a, b) => (b.state === 'live') - (a.state === 'live'));
  const src = (j && j.src) || null;
  return { sport, date, count: games.length, apiErrors: j.errors || null, results: j.results, games,
    src, origin: src ? !/cache/.test(src) : null, builtAt: Date.now() };   // 계측: 출처·원본여부·생성시각
}
const _fullInflight = new Map();
function fullBuildOnce(k, sport, date, tz) {
  const ex = _fullInflight.get(k);
  if (ex) { METRICS.cache.merge++; return ex; }
  const p = buildFullGames(sport, date, tz).finally(() => { _fullInflight.delete(k); });
  _fullInflight.set(k, p);
  return p;
}
async function fullGamesCached(sport, date, tz, ttl = sportTtl(sport)) {
  const k = sport + '|' + date + '|' + (tz || ''); const hit = fullGamesCache.get(k), now = Date.now();
  if (hit) {
    const age = now - hit.t;
    // 🕒 아주 오래된 캐시(복귀 유저, 30초 초과)면 새로 받아서 반환 — single-flight로 동시요청 1건만
    if (age > 30000) {
      METRICS.cache.miss++;
      try { const v = await fullBuildOnce(k, sport, date, tz); const keepPrev = v && v.apiErrors && (!v.games || v.games.length === 0) && hit.v && hit.v.games && hit.v.games.length > 0; if (!keepPrev) fullGamesCache.set(k, { t: Date.now(), v }); else hit.t = Date.now(); return keepPrev ? hit.v : v; }
      catch { return hit.v; }
    }
    if (age >= ttl && !_fullInflight.has(k)) { METRICS.cache.refresh++; fullBuildOnce(k, sport, date, tz).then(v => { const cur = fullGamesCache.get(k); const keepPrev = v && v.apiErrors && (!v.games || v.games.length === 0) && cur && cur.v && cur.v.games && cur.v.games.length > 0; if (keepPrev) { cur.t = Date.now(); } else { fullGamesCache.set(k, { t: Date.now(), v }); } }).catch(() => {}); }
    METRICS.cache.hit++;
    return hit.v;
  }
  METRICS.cache.miss++;
  const v = await fullBuildOnce(k, sport, date, tz); fullGamesCache.set(k, { t: Date.now(), v }); return v;
}
// 🔥 기본 피드 백그라운드 워머 (항상 캐시를 데워둬 첫 로드 즉시 응답)
let _warmN = 0;
function warmFeeds() {
  try {
    const tz = 'Asia/Seoul';
    const d = (typeof ymdInTz === 'function') ? ymdInTz(new Date(), tz) : new Date().toISOString().slice(0, 10);
    fullGamesCached('basketball', d, tz).catch(() => {});         // 🏀 농구(Goalserve) 워밍 — API-Sports 키 불필요
    // 🏐🏒 배구·하키도 워밍(더스포츠) — 캐시가 식어 콜드 요청이 타임아웃되는 현상 방지(배구 빈화면 수정)
    if (TS_ON) {
      fullGamesCached('volleyball', d, tz).catch(() => {});   // 🏐 매 사이클(20초) 워밍 — 콜드 6초 지연 윈도 제거
      fullGamesCached('hockey', d, tz).catch(() => {});       // 🏒 매 사이클 워밍
    }
    if (APISPORTS_KEY) {
      fullGamesCached('football', d, tz).catch(() => {});         // 축구는 매 사이클 워밍 → 항상 뜨겁게
      if (_warmN % 2 === 0 && sportOn('baseball')) fullGamesCached('baseball', d, tz).catch(() => {}); // 야구는 40초마다(v679: 운영 중단 시 워밍 안 함)
    }
    _warmN++;
  } catch (e) {}
}
setTimeout(warmFeeds, 1500); setInterval(warmFeeds, 20000);
app.get('/api/asports/games', async (req, res) => {
  if (!sportOn(req.query.sport)) { res.set('Cache-Control', 'no-store'); return res.json({ games: [], off: true, sport: req.query.sport, note: 'sport-paused' }); }   // v679: 운영 중단 종목은 공급사 조회 안 함
  // 🏀 농구는 Goalserve 사용(API-Sports 키 불필요) → 키 없어도 통과
  if (!APISPORTS_KEY && !['basketball', 'esports', 'hockey'].includes(req.query.sport)) return res.json({ needKey: true, games: [] });
  const sport = req.query.sport || 'football';
  const date = req.query.date || new Date().toISOString().slice(0, 10);
  const cfg = AS[sport]; if (!cfg) return res.status(400).json({ error: 'bad sport' });
  res.set('Cache-Control', 'no-store');   // 라이브 점수: 중간 캐시(브라우저·CDN)가 과거 응답 재사용 금지 — 항상 origin 최신
  try { const v = await fullGamesCached(sport, date, req.query.tz); const ageMs = v && v.builtAt ? (Date.now() - v.builtAt) : null; res.json(Object.assign({}, v, { ageMs, ageSec: ageMs != null ? Math.round(ageMs / 1000) : null })); }
  catch (e) { res.status(502).json({ error: String(e.message || e) }); }
});
// 🔎 피드 진단(공개·비밀정보 없음): 종목별 출처(원본/캐시)·데이터 나이·마지막 정상수신 시각.
//    30분 안정성 관찰·'원본조회 성공 vs 타임아웃 후 캐시반환' 구분용. 캐시만 읽고 원본 호출 안 함.
// /diag/feeds(접두사 /api 없이)도 동일 응답 — 외부 진단 스크립트가 /diag/feeds로 조회해 404 나던 문제 해결(별칭).
app.get(['/api/diag/feeds', '/diag/feeds'], (req, res) => {
  const tz = 'Asia/Seoul';
  const d = (typeof ymdInTz === 'function') ? ymdInTz(new Date(), tz) : new Date().toISOString().slice(0, 10);
  const out = {}; const now = Date.now();
  for (const sp of ['football', 'basketball', 'volleyball', 'baseball', 'hockey']) {
    const k = sp + '|' + d + '|' + tz;
    const hit = fullGamesCache.get(k);
    const gk1 = 'TS|' + sp + '|' + d + '|' + tz, gk2 = 'GS|' + sp + '|' + d + '|' + tz;
    const lg = _lastGoodMinor.get(gk1) || _lastGoodMinor.get(gk2);
    out[sp] = {
      cached: !!hit,
      src: hit && hit.v ? hit.v.src : null,
      origin: hit && hit.v ? hit.v.origin : null,
      count: hit && hit.v ? hit.v.count : null,
      ageSec: hit ? Math.round((now - hit.t) / 1000) : null,
      lastGoodAgeSec: lg ? Math.round((now - lg.t) / 1000) : null,
      building: _fullInflight.has(k),
      tsCircuitOpen: tsCircuitOpen(sp)
    };
  }
  res.json({ at: new Date().toISOString(), uptimeSec: Math.round((Date.now() - METRICS.startAt) / 1000), version: APP_VERSION, out });
});// 축구 실시간 이벤트 (골·퇴장·경고·교체) — 선수 이름 포함 (API-Sports 축구만 제공)
app.get('/api/asports/events', async (req, res) => {
  if (!APISPORTS_KEY) return res.json({ needKey: true, events: [] });
  const fixture = req.query.fixture;
  if (!fixture) return res.status(400).json({ error: 'need fixture' });
  try {
    const j = await asRaw('football', `/fixtures/events?fixture=${encodeURIComponent(fixture)}`, 12000);
    const events = (j.response || []).map(ev => ({
      minute: ev.time ? ev.time.elapsed : null,
      extra: ev.time ? ev.time.extra : null,
      team: ev.team ? ev.team.name : '',
      teamId: ev.team ? ev.team.id : null,
      type: ev.type || '',
      detail: ev.detail || '',
      player: ev.player ? ev.player.name : '',
      pid: ev.player ? ev.player.id : null,
      assist: ev.assist ? ev.assist.name : ''
    }));
    res.json({ events });
  } catch (e) { res.status(502).json({ error: String(e.message || e), events: [] }); }
});

// 축구 선발 라인업 (선발11·포메이션·grid 좌표·교체·감독) — API-Sports 축구
app.get('/api/asports/lineups', async (req, res) => {
  if (!APISPORTS_KEY) return res.json({ needKey: true, teams: [] });
  const fixture = req.query.fixture;
  if (!fixture) return res.status(400).json({ error: 'need fixture' });
  try {
    // ✅ 확정 라인업(startXI≥11)이 한 번 잡히면 6시간 고정(안 바뀜) → 재호출 없이 즉시 응답
    const OKK = 'LUOK:' + fixture, okHit = cache.get(OKK);
    if (okHit && Date.now() - okHit.t < 6 * 3600 * 1000) return res.json(okHit.v);
    // 확정 전(빈 응답)은 45초만 캐시 → 경기 시작 후 확정 명단 뜨면 최대 45초 내 전환
    const j = await asRaw('football', `/fixtures/lineups?fixture=${encodeURIComponent(fixture)}`, 45000);
    const teams = (j.response || []).map(t => ({
      team: t.team ? t.team.name : '', logo: t.team ? t.team.logo : '',
      formation: t.formation || '',
      coach: t.coach ? t.coach.name : '',
      startXI: (t.startXI || []).map(x => ({ id: x.player.id, name: x.player.name, number: x.player.number, pos: x.player.pos, grid: x.player.grid, photo: x.player.id ? ('https://media.api-sports.io/football/players/' + x.player.id + '.png') : '' })),
      subs: (t.substitutes || []).map(x => ({ id: x.player.id, name: x.player.name, number: x.player.number, pos: x.player.pos, photo: x.player.id ? ('https://media.api-sports.io/football/players/' + x.player.id + '.png') : '' }))
    }));
    const out = { teams };
    if (teams.length >= 2 && (teams[0].startXI || []).length >= 11) cache.set(OKK, { t: Date.now(), v: out });
    res.json(out);
  } catch (e) { res.status(502).json({ error: String(e.message || e), teams: [] }); }
});

// ⚽ 예상 라인업 — 각 팀의 "직전 종료 경기 선발 XI"를 예측으로 사용 (확정 라인업 나오기 전 표시용)
async function fbLastLineup(teamId) {
  try {
    const j = await asRaw('football', `/fixtures?team=${teamId}&last=6&timezone=Asia/Seoul`, 3 * 3600 * 1000);
    const fins = (j.response || []).filter(fx => ['FT', 'AET', 'PEN'].includes(fx.fixture && fx.fixture.status && fx.fixture.status.short));
    for (const fx of fins) {
      const lu = await asRaw('football', `/fixtures/lineups?fixture=${fx.fixture.id}`, 24 * 3600 * 1000).catch(() => ({}));
      const mine = (lu.response || []).find(t => t.team && t.team.id === teamId);
      if (mine && (mine.startXI || []).length >= 11) {
        return {
          team: mine.team.name, logo: mine.team.logo, formation: mine.formation || '',
          coach: mine.coach ? mine.coach.name : '',
          startXI: (mine.startXI || []).map(x => ({ id: x.player.id, name: x.player.name, number: x.player.number, pos: x.player.pos, grid: x.player.grid, photo: x.player.id ? ('https://media.api-sports.io/football/players/' + x.player.id + '.png') : '' })),
          subs: (mine.substitutes || []).map(x => ({ id: x.player.id, name: x.player.name, number: x.player.number, pos: x.player.pos, photo: x.player.id ? ('https://media.api-sports.io/football/players/' + x.player.id + '.png') : '' })),
          fromDate: fx.fixture.date
        };
      }
    }
  } catch { }
  return null;
}
app.get('/api/football/predlineup', async (req, res) => {
  const homeId = parseInt(req.query.home, 10), awayId = parseInt(req.query.away, 10);
  if (!homeId || !awayId) return res.json({ found: false });
  try {
    const [h, a] = await Promise.all([fbLastLineup(homeId), fbLastLineup(awayId)]);
    const teams = [];
    if (h) teams.push(h); if (a) teams.push(a);
    res.json({ found: teams.length === 2, predicted: true, teams });
  } catch (e) { res.json({ found: false, error: String(e.message || e) }); }
});

// ⚾ MLB 예상 라인업 — 각 팀 직전 경기 타순(선발 야수) + 이 경기 예상 선발투수
async function mlbLastLineup(teamId, sportId, date) {
  const recent = await mlbRecent(teamId, sportId, date).catch(() => []);
  for (const g of recent) {
    if (!g.gamePk) continue;
    try {
      const box = await mlbFetch(`/api/v1/game/${g.gamePk}/boxscore`, 6 * 3600 * 1000);
      for (const side of ['home', 'away']) {
        const T = box.teams[side]; if (!T || !T.team || T.team.id !== teamId) continue;
        const players = T.players || {};
        const arr = Object.values(players).filter(p => p.battingOrder).map(p => ({
          bo: parseInt(p.battingOrder, 10), id: p.person.id, name: p.person.fullName,
          pos: p.position ? p.position.abbreviation : '', number: p.jerseyNumber || ''
        }));
        const lineup = arr.filter(p => p.bo % 100 === 0).sort((a, b) => a.bo - b.bo).map((p, i) => ({ order: i + 1, id: p.id, name: p.name, pos: p.pos, number: p.number }));
        if (lineup.length) return { lineup, fromDate: g.date || null };
      }
    } catch { }
  }
  return { lineup: [] };
}
app.get('/api/mlb/predlineup', async (req, res) => {
  const { home, away } = req.query, date = req.query.date || new Date().toISOString().slice(0, 10);
  try {
    const f = await mlbFindGame(home, away, date);
    if (!f) return res.json({ found: false });
    const hId = f.swap ? f.awayId : f.homeId, aId = f.swap ? f.homeId : f.awayId;
    // 이 경기 예상 선발투수 (schedule hydrate)
    let hp = null, ap = null;
    try {
      const sg = await mlbFetch(`/api/v1/schedule?sportId=${f.sportId}&gamePk=${f.gamePk}&hydrate=probablePitcher`, 3600000);
      const gg = ((sg.dates || [])[0] || {}).games || [];
      const g0 = gg[0];
      if (g0) {
        const hpp = g0.teams.home.probablePitcher, app_ = g0.teams.away.probablePitcher;
        const mk = pp => pp ? { id: pp.id, name: pp.fullName, pos: 'P' } : null;
        hp = f.swap ? mk(app_) : mk(hpp); ap = f.swap ? mk(hpp) : mk(app_);
      }
    } catch { }
    const [hL, aL] = await Promise.all([mlbLastLineup(hId, f.sportId, date), mlbLastLineup(aId, f.sportId, date)]);
    res.json({ found: true, predicted: true, home: { lineup: hL.lineup, pitcher: hp, fromDate: hL.fromDate }, away: { lineup: aL.lineup, pitcher: ap, fromDate: aL.fromDate } });
  } catch (e) { res.json({ found: false, error: String(e.message || e) }); }
});

// ⚽ TheSports 축구 라인업 폴백 (API-Sports가 K/J리그 라인업을 안 줄 때) — 팀명+날짜로 매칭 후 라인업+선수사진
const FB_PLAYER = new Map();   // TheSports 축구 선수 id -> {name, logo}
async function tsFbPlayer(pid) {
  if (!pid) return {};
  if (FB_PLAYER.has(pid)) return FB_PLAYER.get(pid);
  let v = {};
  // v674: /football/player/list 는 권한 거부(운영 실측) → 선수단·라인업 사진이 전부 비던 원인. 인증된 with_stat/list 우선.
  for (const path of ['/football/player/with_stat/list', '/football/player/list']) {
    try { const r = await tsFetch(path, { uuid: pid }, 24 * 3600e3, 8000); const p = (r && r.results || [])[0]; if (p && (p.name || p.logo)) { v = { name: p.name || '', logo: p.logo || '' }; break; } } catch (e) {}
  }
  FB_PLAYER.set(pid, v); return v;
}
const tsFbIsStarter = p => p.first === 1 || p.first === true || p.first === '1' || p.type === 1 || p.on_bench === 0;
/* v683: 축구 라인업 좌표 유효성 — 원본 x/y는 그대로 전달하고 판정만 첨부. 0,0·중복·범위밖·누락·7명 미만이면 false(화면은 목록 표시) */
function tsFbXYValid(xi) { if (!Array.isArray(xi) || xi.length < 7) return false; const seen = {}; for (const p of xi) { if (!p || p.x == null || p.y == null || p.x === '' || p.y === '') return false; const x = +p.x, y = +p.y; if (!isFinite(x) || !isFinite(y) || x < 0 || x > 100 || y < 0 || y > 100 || (x === 0 && y === 0)) return false; const k = Math.round(x) + ':' + Math.round(y); if (seen[k]) return false; seen[k] = 1; } return true; }
/* v683: 라인업 선수별 사건(공급사 incidents 원문 type 기준). 골·PK골·자책골·도움·경고·퇴장·교체 IN/OUT(분)·PK실축.
   취소골은 공급사가 VAR(28) 결과를 선수 incidents에 별도 표기하지 않는 한 표시하지 않음(추정 금지). */
function tsFbPlayerEv(p, pid) {
  const inc = Array.isArray(p && p.incidents) ? p.incidents : []; const me = String(pid); const out = [];
  inc.forEach(ev => { const t = +ev.type; const m = ev.time != null ? String(ev.time) : (ev.minute != null ? String(ev.minute) : '');
    const isP = ev.player && String(ev.player.id) === me, isA = ev.assist1 && String(ev.assist1.id) === me;
    if ((t === 1 || t === 8) && isP) out.push({ k: t === 8 ? 'pen' : 'goal', m });
    if ((t === 1 || t === 8) && isA) out.push({ k: 'ast', m });
    if (t === 17 && isP) out.push({ k: 'og', m });
    if (t === 16 && isP) out.push({ k: 'penmiss', m });
    if (t === 3 && isP) out.push({ k: 'yc', m });
    if ((t === 4 || t === 15) && isP) out.push({ k: t === 15 ? 'y2r' : 'rc', m });
    if (t === 9) { if (ev.out_player && String(ev.out_player.id) === me) out.push({ k: 'out', m }); if (ev.in_player && String(ev.in_player.id) === me) out.push({ k: 'in', m }); }
  });
  return out;
}
async function tsFbBuildSide(arr) {
  if (!Array.isArray(arr)) return { xi: [], subs: [] };
  const mk = async p => { const pid = p.id || p.player_id || p.uuid; const info = await tsFbPlayer(pid); return { id: pid, name: p.name || info.name || '', number: (p.shirt_number != null ? p.shirt_number : (p.number != null ? p.number : '')), pos: p.position || p.pos || '', grid: '', photo: p.logo || info.logo || '', rating: (p.rating != null && p.rating !== '') ? String(p.rating) : null, x: (p.x != null ? p.x : null), y: (p.y != null ? p.y : null), captain: p.captain ? 1 : 0, ev: tsFbPlayerEv(p, pid) }; };
  const st = arr.filter(tsFbIsStarter), sb = arr.filter(p => !tsFbIsStarter(p));
  return { xi: await Promise.all(st.slice(0, 11).map(mk)), subs: await Promise.all(sb.slice(0, 12).map(mk)) };
}
// ⭐ TheSports 축구 라인업 파서(재사용) — uuid로 조회 → 표준 teams 반환. raw=true면 원본 구조도 함께.
async function tsFootLineup(tsid, wantRaw) {
  // TheSports 라인업 — 올바른 경로는 /lineup/detail (plan 포함). /lineup·/lineup/list는 권한 미인증이라 폴백용.
  const paths = ['/football/match/lineup/detail', '/football/match/lineup'];
  let lu = null, usedPath = null, tries = [];
  for (const p of paths) {
    const resp = await tsFetch(p, { uuid: tsid }, 8000).catch(e => ({ err: String((e && e.message) || e) }));
    const rr = (resp && resp.results) ? resp.results : (resp || {});
    const ha = (rr.lineup && rr.lineup.home) || rr.home || rr.home_players || (Array.isArray(rr.lineup) ? rr.lineup[0] : null) || [];
    tries.push({ path: p, err: resp && resp.err, hasData: (ha || []).length > 0, topKeys: rr && typeof rr === 'object' ? Object.keys(rr).slice(0, 6) : null });
    if ((ha || []).length) { lu = resp; usedPath = p; break; }
    if (!lu) lu = resp; // 첫 응답 보관(에러 메시지 표시용)
  }
  const r = (lu && lu.results) ? lu.results : (lu || {});
  // TheSports 응답 변형 모두 수용: results.lineup.{home,away} / results.{home,away} / results.lineup[0..1]
  let homeArr = (r.lineup && r.lineup.home) || r.home || r.home_players || (Array.isArray(r.lineup) ? r.lineup[0] : null) || [];
  let awayArr = (r.lineup && r.lineup.away) || r.away || r.away_players || (Array.isArray(r.lineup) ? r.lineup[1] : null) || [];
  const dbg = wantRaw ? { usedPath, tries, topKeys: r && typeof r === 'object' ? Object.keys(r) : null, lineupKeys: r.lineup && typeof r.lineup === 'object' ? Object.keys(r.lineup) : null, confirmed: r.confirmed, homeLen: (homeArr || []).length, awayLen: (awayArr || []).length, sampleHome: (homeArr || [])[0] || null } : null;
  if (!(homeArr || []).length && !(awayArr || []).length) return { teams: null, debug: dbg };
  const H = await tsFbBuildSide(homeArr), A = await tsFbBuildSide(awayArr);
  // v752: 공급 원문 lineup/detail 은 감독을 이름 대신 coach_id{home,away}로만 줌(세비야–말라가 실측) → 기존 tsCoach(coach/list)로 이름 확인. 원문에 ID·이름이 없으면 빈칸 유지.
  const _cid = (r.coach_id && typeof r.coach_id === 'object') ? r.coach_id : {};
  const [_hc, _ac] = await Promise.all([
    (r.home_coach && r.home_coach.name) ? null : (_cid.home ? tsCoach(String(_cid.home)).catch(() => null) : null),
    (r.away_coach && r.away_coach.name) ? null : (_cid.away ? tsCoach(String(_cid.away)).catch(() => null) : null)]);
  const _hcN = (r.home_coach && r.home_coach.name) || (_hc && _hc.name) || '', _acN = (r.away_coach && r.away_coach.name) || (_ac && _ac.name) || '';
  const teams = [
    { team: '', logo: '', formation: r.home_formation || (r.home && r.home.formation) || '', coach: _hcN, startXI: H.xi, subs: H.subs, xyValid: tsFbXYValid(H.xi) },
    { team: '', logo: '', formation: r.away_formation || (r.away && r.away.formation) || '', coach: _acN, startXI: A.xi, subs: A.subs, xyValid: tsFbXYValid(A.xi) }
  ];
  return { teams, debug: dbg, confirmed: r.confirmed };
}
// 🩹 TheSports 축구 부상·결장 정보 — lineup/detail 응답의 injury 필드(실데이터만, 미제공 시 빈 배열).
//    형태 변형 수용: results.injury = [[home...],[away...]] 또는 {home,away}. 각 항목에서 선수명/사유/포지션 추출.
function _tsInjSide(arr) {
  return (arr || []).filter(x => x && typeof x === 'object').map(p => ({
    id: p.player_id || p.id || '',
    name: String(p.player_name || p.name || '').trim(),
    logo: p.logo || p.photo || '',
    position: p.position || p.pos || '',
    reason: String(p.reason || p.type_name || p.describe || p.type || '').trim(),
    missed: p.missed != null ? p.missed : (p.will_miss != null ? p.will_miss : null)
  })).filter(p => p.name);
}
async function tsFootInjuries(tsid) {
  const resp = await tsFetch('/football/match/lineup/detail', { uuid: tsid }, 3600e3, 8000).catch(() => null);
  const r = (resp && resp.results) ? resp.results : (resp || {});
  let inj = r.injury || r.injuries || r.absent || null;
  let home = [], away = [];
  if (Array.isArray(inj)) { home = _tsInjSide(inj[0]); away = _tsInjSide(inj[1]); }
  else if (inj && typeof inj === 'object') { home = _tsInjSide(inj.home); away = _tsInjSide(inj.away); }
  return { home, away, found: !!(home.length || away.length) };
}
app.get('/api/football/injuries', async (req, res) => {
  const raw = String(req.query.id || ''); const tsid = raw.replace(/^ts/, '');
  if (!tsid) return res.json({ found: false, home: [], away: [] });
  try { const r = await tsFootInjuries(tsid); res.json(r); }
  catch (e) { res.json({ found: false, home: [], away: [], error: String(e.message || e) }); }
});
// ⚽ 경기 내 선수 기록(AiScore 동일) — lineup/detail 응답의 선수별 스탯/사건을 그대로 전달.
//    바이오 API가 비어도 이 경기에서의 평점·출전·득점·세이브·패스 등을 보여준다(임의 수치 금지, 제공값만).
const _FB_MP_LABEL = {
  // key(소문자) → 표시 라벨(다국어는 프론트가 아닌 공통 영어/약어, 프론트에서 그대로 표시)
  rating: 'Rating', minutes_played: 'Minutes', minutes: 'Minutes', goals: 'Goals', assists: 'Assists',
  yellow_cards: 'Yellow', red_cards: 'Red', shots_total: 'Shots', shots: 'Shots', shots_on_goal: 'Shots on target', shots_on_target: 'Shots on target',
  touches: 'Touches', passes: 'Passes', total_passes: 'Passes', passes_accuracy: 'Pass %', pass_accuracy: 'Pass %', key_passes: 'Key passes',
  saves: 'Saves', tackles: 'Tackles', interceptions: 'Interceptions', clearances: 'Clearances', blocks: 'Blocks', blocked_shots: 'Blocked shots',
  dribble_succ: 'Dribbles', dribbles: 'Dribbles', dribbles_success: 'Dribbles', crosses: 'Crosses', duels_won: 'Duels won', duels_total: 'Duels',
  fouls_drawn: 'Fouls drawn', fouls_committed: 'Fouls', offsides: 'Offsides', big_chances_created: 'Big chances', long_balls: 'Long balls'
};
const _FB_MP_SKIP = new Set(['id','player_id','uuid','name','player_name','logo','photo','position','pos','first','captain','on_bench','type','shirt_number','number','x','y','incidents','team_id','sub']);
// ⚽ player_stats/list 폴러 — 최근 120초 변경된 경기들의 선수 스탯을 받아 경기별로 누적 저장(메모리+Mongo).
let _fbPSInflight = null, _fbPSLast = 0;
async function fbPlayerStatsTick() {
  if (_fbPSInflight) return _fbPSInflight;           // 동시 중복 호출 방지
  if (Date.now() - _fbPSLast < 8000) return;         // 과도 호출 방지(8초)
  _fbPSLast = Date.now();
  _fbPSInflight = (async () => {
    try {
      const r = await tsFetch('/football/match/player_stats/list', {}, 3000, 9000).catch(() => null);
      const arr = (r && r.results) || [];
      const now = Date.now();
      for (const m of arr) {
        if (!m || !m.id || !Array.isArray(m.player_stats) || !m.player_stats.length) continue;
        _fbPStats.set(m.id, { ps: m.player_stats, t: now });
        if (fbPStatsCol) fbPStatsCol.updateOne({ _id: m.id }, { $set: { ps: m.player_stats, at: new Date() } }, { upsert: true }).catch(() => {});
      }
      // 메모리 상한(최근 2000경기)
      if (_fbPStats.size > 2000) { const ks = [..._fbPStats.entries()].sort((a, b) => a[1].t - b[1].t); for (let i = 0; i < ks.length - 2000; i++) _fbPStats.delete(ks[i][0]); }
    } catch (e) {} finally { _fbPSInflight = null; }
  })();
  return _fbPSInflight;
}
setInterval(() => { fbPlayerStatsTick().catch(() => {}); }, 60000);
setTimeout(() => { fbPlayerStatsTick().catch(() => {}); }, 4000);
async function tsFootMatchPlayer(tsid, pid, wantDebug, isFin) {
  const resp = await tsFetch('/football/match/lineup/detail', { uuid: tsid }, 60e3, 9000).catch(() => null);
  const r = (resp && resp.results) ? resp.results : (resp || {});
  const homeArr = (r.lineup && r.lineup.home) || r.home || r.home_players || (Array.isArray(r.lineup) ? r.lineup[0] : null) || [];
  const awayArr = (r.lineup && r.lineup.away) || r.away || r.away_players || (Array.isArray(r.lineup) ? r.lineup[1] : null) || [];
  const all = [].concat(homeArr || [], awayArr || []);
  const pstr = String(pid);
  const p = all.find(x => x && String(x.id || x.player_id || x.uuid) === pstr);
  if (!p) return { found: false };
  const info = await tsFbPlayer(pstr).catch(() => ({}));
  // ⚠️ TheSports 우리 플랜: 상세 선수 매치스탯 엔드포인트는 미인가('URL is not authorized').
  //    → lineup/detail의 선수별 rating + incidents(골·카드·교체)만 제공. 그 안에서 뽑아낼 수 있는 값만 계산(임의 수치 금지).
  //    incidents type(공식 docs.thesports.com Technical Statistics): 1=골, 3=옐로, 4=레드, 8=페널티(득점), 9=교체(in/out), 15=카드 상향 확정(경고누적 퇴장),
  //    16=페널티 실축, 17=자책골, 28=VAR. assist1=도움. v683: 종전 4/11/17을 레드로 본 오류 수정(11=Midfield, 17=자책골).
  const stats = [];
  const pushStat = (label, val) => { if (val == null || val === '') return; stats.push({ label, value: String(val) }); };
  const inc = Array.isArray(p.incidents) ? p.incidents : [];
  const MATCH_END = 90;   // 정규시간 기준(추가시간 별도 미제공) — 교체 분으로 출전시간 근사
  let goals = 0, assists = 0, yellow = 0, red = 0, pens = 0, ownGoals = 0, penMiss = 0, subOff = null, subOn = null;
  inc.forEach(ev => {
    const t = +ev.type;
    const isScorer = ev.player && String(ev.player.id) === pstr;
    const isAssist = ev.assist1 && String(ev.assist1.id) === pstr;
    const minv = (ev.minute != null ? +ev.minute : (parseInt(ev.time, 10) || null));
    if (t === 1) { if (isScorer) goals++; if (isAssist) assists++; }
    else if (t === 8) { if (isScorer) { goals++; pens++; } if (isAssist) assists++; }   /* 페널티 득점도 득점에 포함, 별도 표기 */
    else if (t === 3 && isScorer) yellow++;
    else if ((t === 4 || t === 15) && isScorer) red++;
    else if (t === 17 && isScorer) ownGoals++;   /* 자책골 — 득점에 넣지 않음 */
    else if (t === 16 && isScorer) penMiss++;
    else if (t === 9) {
      if (ev.out_player && String(ev.out_player.id) === pstr) subOff = minv;
      if (ev.in_player && String(ev.in_player.id) === pstr) subOn = minv;
    }
  });
  const started = tsFbIsStarter(p);
  const didPlay = started || subOn != null;
  // 🔒 P0-02: 라이브(미종료) 중에는 '90분' 같은 종료용 기본값을 선수 출전시간에 넣지 않는다.
  //   - 종료 경기(isFin)만 subOff 없는 선발을 90분으로 근사. 라이브면 교체로 '확정된 분'만 표시(선발 미교체는 Minutes 생략).
  let minutes = null;
  if (started) { if (subOff != null) minutes = subOff; else if (isFin) minutes = MATCH_END; else minutes = null; }
  else if (subOn != null) { minutes = isFin ? Math.max(0, MATCH_END - subOn) : null; }
  else minutes = 0;
  // 표시 순서: 출전시간 → 득점 → 어시스트 → (옐로/레드/페널티는 발생 시만)
  if (didPlay) {
    if (minutes != null) pushStat('Minutes', minutes);
    pushStat('Goals', goals);
    pushStat('Assists', assists);
    if (yellow) pushStat('Yellow', yellow);
    if (red) pushStat('Red', red);
    if (pens) pushStat('Penalty', pens);
    if (ownGoals) pushStat('Own goal', ownGoals);
    if (penMiss) pushStat('Penalty missed', penMiss);
  }
  // ✅ 정식 상세 선수 매치스탯 — player_stats/list는 '최근 120초 변경분' 증분 피드라 uuid 단건 조회가 안 됨.
  //    서버가 1분마다 폴링해 쌓아둔 캐시(_fbPStats)에서 이 경기의 선수 스탯을 읽는다(라이브 중 쌓이고 종료 후 유지).
  let rich = null, rawStats = null;
  try {
    // ⭐ v661: 고급데이터 player_stats/detail(경기 단건)을 우선 — 지난 경기도 조회 가능. 실패 시 기존 증분 캐시.
    let hit = null;
    const _pd = await tsFetch('/football/match/player_stats/detail', { uuid: tsid }, isFin ? 3600e3 : 60000, 9000).catch(() => null);
    if (_pd && Array.isArray(_pd.results) && _pd.results.length) { hit = { ps: _pd.results, t: Date.now() }; _fbPStats.set(tsid, hit); }
    if (!hit) hit = _fbPStats.get(tsid);
    if (!hit) { await fbPlayerStatsTick().catch(() => {}); hit = _fbPStats.get(tsid); }   // 캐시에 없으면 즉시 1회 폴링 시도
    const list = (hit && hit.ps) || [];
    rich = list.find(x => String(x.player_id) === pstr) || null;
    if (wantDebug) rawStats = { cached: !!hit, playerStatsLen: list.length, sampleKeys: list[0] ? Object.keys(list[0]) : null };
  } catch (e) {}
  if (rich) {
    const s2 = [];
    const p2 = (label, val) => { if (val == null || val === '') return; s2.push({ label, value: String(val) }); };
    const pair = (succ, total, pct) => { if (total == null && succ == null) return null; if (total == null) return String(succ); if (succ == null) return String(total); const pc = (pct && total > 0) ? ' (' + (succ / total * 100).toFixed(1) + '%)' : ''; return succ + '/' + total + pc; };
    p2('Minutes', rich.minutes_played); p2('Goals', rich.goals); p2('Assists', rich.assists);
    if (rich.saves != null) p2('Saves', rich.saves);
    if (rich.shots != null || rich.shots_on_target != null) p2('Shots', pair(rich.shots_on_target, rich.shots, false));
    if (rich.passes != null || rich.passes_accuracy != null) p2('Passes', rich.passes_accuracy != null ? (rich.passes_accuracy + (rich.passes > 0 ? ' (' + (rich.passes_accuracy / rich.passes * 100).toFixed(1) + '%)' : '')) : String(rich.passes));
    p2('Key passes', rich.key_passes);
    if (rich.crosses != null) p2('Crosses', pair(rich.crosses_accuracy, rich.crosses, false));
    if (rich.long_balls != null) p2('Long balls', pair(rich.long_balls_accuracy, rich.long_balls, false));
    if (rich.dribble != null) p2('Dribbles', pair(rich.dribble_succ, rich.dribble, false));
    p2('Tackles', rich.tackles); p2('Interceptions', rich.interceptions); p2('Clearances', rich.clearances);
    if (rich.blocked_shots != null) p2('Blocked shots', rich.blocked_shots);
    if (rich.duels != null || rich.duels_won != null) p2('Duels won', pair(rich.duels_won, rich.duels, false));
    p2('Fouls', rich.fouls); p2('Offsides', rich.offsides);
    if (rich.big_chance_created) p2('Big chances', rich.big_chance_created);
    if (rich.yellow_cards) p2('Yellow', rich.yellow_cards);
    if (rich.red_cards) p2('Red', rich.red_cards);
    if (s2.length) { stats.length = 0; Array.prototype.push.apply(stats, s2); }
  }
  // 📑 카테고리별 그룹(명령서 02 요구) — 값 없으면 숨김(null 행 제거), 전부 null 그룹 제거. GK는 포지션 G만.
  let groups = null;
  if (rich) {
    const nvv = v => (v == null || v === '') ? null : String(v);
    const pr = (s, t, pc) => { if (s == null && t == null) return null; if (t == null) return String(s); if (s == null) return String(t); return s + '/' + t + ((pc && t > 0) ? ' (' + (s / t * 100).toFixed(1) + '%)' : ''); };
    const row = (k, v) => ({ k, v: (v === undefined ? null : v) });
    const isGK = /^g/i.test(p.position || p.pos || '');
    const sum = (a, b) => (a != null && b != null) ? (a + b) : null;
    groups = [
      { t: 'basic', rows: [row('Minutes', nvv(rich.minutes_played)), row('Goals', nvv(rich.goals)), row('Assists', nvv(rich.assists))] },
      { t: 'attack', rows: [row('Shots', nvv(rich.shots)), row('Shots on target', nvv(rich.shots_on_target)), row('Dribbles', pr(rich.dribble_succ, rich.dribble, false)), row('Offsides', nvv(rich.offsides)), row('Big chance missed', nvv(rich.big_chance_missed))] },
      { t: 'pass', rows: [row('Touches', null), row('Passes', pr(rich.passes_accuracy, rich.passes, true)), row('Key passes', nvv(rich.key_passes)), row('Big chances', nvv(rich.big_chance_created)), row('Long balls', pr(rich.long_balls_accuracy, rich.long_balls, false)), row('Crosses', pr(rich.crosses_accuracy, rich.crosses, false)), row('Poss lost', nvv(rich.poss_losts))] },
      { t: 'defense', rows: [row('Tackles', pr(rich.tackles_succ, rich.tackles, false) || nvv(rich.tackles)), row('Interceptions', nvv(rich.interceptions)), row('Clearances', nvv(rich.clearances)), row('Blocked shots', nvv(rich.blocked_shots)), row('Ground duels', pr(rich.ground_won, sum(rich.ground_won, rich.ground_lost), false) || pr(rich.duel_won, sum(rich.duel_won, rich.duel_lost), false)), row('Aerial duels', pr(rich.aerial_won, sum(rich.aerial_won, rich.aerial_lost), false))] },
      { t: 'foul', rows: [row('Fouls', nvv(rich.fouls)), row('Fouls drawn', nvv(rich.was_fouled)), row('Yellow', nvv(rich.yellow_cards)), row('Red', nvv(rich.red_cards))] }
    ];
    if (isGK) groups.push({ t: 'gk', rows: [row('Saves', nvv(rich.saves)), row('Punches', nvv(rich.punches)), row('Keeper sweeper', pr(rich.runs_out_succ, rich.runs_out, false)), row('High claim', nvv(rich.good_high_claim))] });
    groups = groups.map(gp => ({ t: gp.t, rows: gp.rows.filter(r => r.v != null) })).filter(gp => gp.rows.length);
  }
  const playedNow = didPlay || !!(rich && (rich.minutes_played || (rich.first === 1)));
  const out = {
    found: true,
    id: pstr,
    name: p.name || info.name || '',
    logo: p.logo || info.logo || '',
    number: (p.shirt_number != null ? p.shirt_number : (p.number != null ? p.number : '')),
    position: p.position || p.pos || '',
    captain: p.captain ? 1 : 0,
    first: started ? 1 : 0,
    played: playedNow ? 1 : 0,            // 출전 안 한 선수는 프런트에서 '미출전' 안내
    rating: ((rich && rich.rating != null && String(rich.rating) !== '0' && String(rich.rating) !== '0.0') ? String(rich.rating)
      : ((p.rating != null && p.rating !== '' && String(p.rating) !== '0.0' && playedNow) ? String(p.rating) : null)),
    statsLimited: rich ? 0 : 1,            // 상세 피드가 오면 '제한 없음'
    stats, groups
  };
  if (wantDebug) out.debug = { lineupPlayerKeys: Object.keys(p), incidents: inc.length, richFound: !!rich, rawStats };
  return out;
}
// TheSports 선수 매치스탯 type 코드(추정·베스트에포트) — {type,value} 배열 포맷일 때 라벨링.
const _FB_PSTAT_TYPE = { 1:'Minutes',2:'Goals',3:'Assists',4:'Shots',5:'Shots on target',6:'Touches',7:'Passes',8:'Pass %',9:'Key passes',10:'Crosses',11:'Long balls',12:'Dribbles',13:'Tackles',14:'Interceptions',15:'Clearances',16:'Blocks',17:'Saves',18:'Fouls',19:'Fouls drawn',20:'Offsides',21:'Yellow',22:'Red',23:'Duels won',24:'Big chances' };
// 임의 JSON에서 player id를 가진 스탯 객체를 재귀로 찾음(여러 포맷 수용).
function _fbFindPlayerStat(node, pid, depth) {
  if (node == null || depth > 6) return null;
  if (Array.isArray(node)) { for (const x of node) { const r = _fbFindPlayerStat(x, pid, (depth || 0) + 1); if (r) return r; } return null; }
  if (typeof node === 'object') {
    const idv = node.player_id || node.id || node.uuid || node.pid;
    if (idv != null && String(idv) === String(pid)) {
      // 스탯이 들어있을 법한 자식(배열/객체) 또는 자기 자신 반환
      if (Array.isArray(node.stats) || Array.isArray(node.data) || Array.isArray(node.incidents)) return node;
      // 숫자형 필드가 여럿이면 자신이 스탯 객체
      const numK = Object.keys(node).filter(k => { const v = node[k]; return (typeof v === 'number') || (typeof v === 'string' && v !== '' && !isNaN(+v)); });
      if (numK.length >= 3) return node;
    }
    for (const k of Object.keys(node)) { const r = _fbFindPlayerStat(node[k], pid, (depth || 0) + 1); if (r) return r; }
  }
  return null;
}
// 찾은 스탯 컨테이너에서 라벨/값을 뽑아 합침(키워드 키 또는 {type,value} 배열 모두 수용).
function _fbMergeStatContainer(c, pushStat, seen) {
  const arr = Array.isArray(c.stats) ? c.stats : (Array.isArray(c.data) ? c.data : null);
  if (arr) {
    arr.forEach(it => {
      if (!it || typeof it !== 'object') return;
      const type = it.type != null ? +it.type : null;
      const val = (it.value != null ? it.value : (it.count != null ? it.count : it.num));
      const label = (type != null && _FB_PSTAT_TYPE[type]) || it.name || (type != null ? ('Stat ' + type) : null);
      if (label && val != null && val !== '' && !seen.has(label)) { seen.add(label); pushStat(label, val); }
    });
    return;
  }
  // 키워드 키 객체
  Object.keys(c).forEach(k => {
    if (_FB_MP_SKIP.has(k)) return;
    const lbl = _FB_MP_LABEL[k.toLowerCase()];
    const v = c[k];
    if (typeof v === 'number' || (typeof v === 'string' && v !== '' && !isNaN(+v))) {
      const L = lbl || k.replace(/_/g, ' ').replace(/\b\w/g, ch => ch.toUpperCase());
      if (!seen.has(L)) { seen.add(L); pushStat(L, v); }
    }
  });
}
// 🏀 농구 결장/부상 — TheSports 팀 부상 엔드포인트(/basketball/team/injury/list, uuid=팀). type: 1-부상,2-출전정지,3-불확실.
/* Phase1(v686) 원인: 부상 원문 필드는 player_id(선수 ID)인데 종전엔 팀 이름 해석(bskResolveNames → /basketball/team/list?uuid=<선수ID>)으로 조회.
   팀·선수 ID는 별개 테이블이라 같은 문자열이 다른 팀으로 존재 → 'Zimbabwe Women·Toyota Antelopes Women·Jordan U16' + 팀 로고, 없으면 빈 이름.
   수정: 농구 '선수' 테이블(/basketball/player/list)로만 신원 조회, 캐시 키 = basketball:player:<id>(팀 캐시와 분리), 응답 id·이미지 경로 검증. */
const _bskPlayerInfo = new Map();   // key 'basketball:player:<id>' -> { v:{name,photo,teamId}|null, t }  캐시 정책: 성공 6시간, 실패(null) 10분 후 재조회, 프로세스 메모리(재시작 시 비움), 팀 캐시(_bskTeamName)와 키·저장소 분리
const _bskInjDiag = [];             // 신원 해석 실패 기록(최근 50건)
async function bskPlayerInfo(id) {
  if (!id) return null;
  const key = 'basketball:player:' + id; const hit = _bskPlayerInfo.get(key);
  if (hit && Date.now() - hit.t < (hit.v ? 6 * 3600e3 : 10 * 60e3)) return hit.v;   // 실패는 10분만 기억(재시도)
  let v = null;
  try {
    const r = await tsFetch('/basketball/player/list', { uuid: id }, 6 * 3600e3, 8000);
    const q = r && Array.isArray(r.results) ? r.results[0] : null;
    if (q && String(q.id) === String(id) && q.name) {   // 엔터티 검증: 요청한 선수 ID와 응답 ID가 같아야 채택
      const photo = (typeof q.logo === 'string' && /^https?:\/\//.test(q.logo)) ? q.logo : '';   /* v687: 출처 기준 — 이 값은 /basketball/player/list(선수 엔터티, id 일치) 응답에서만 옴. URL 경로·CDN 형식으로 선수 여부를 판정하지 않음 */
      v = { name: q.name, photo, teamId: q.team_id ? String(q.team_id) : '' };
    }
  } catch (e) { v = null; }
  _bskPlayerInfo.set(key, { v, t: Date.now() });
  return v;
}
async function bskResolvePlayers(ids) {
  const uniq = [...new Set(ids.filter(Boolean).map(String))];
  const out = {}; await Promise.all(uniq.slice(0, 48).map(async id => { const v = await bskPlayerInfo(id); if (v) out[id] = v; }));
  return out;
}
async function tsBskTeamInjury(teamId) {
  if (!teamId) return { list: [] };
  let r;
  try { r = await tsFetch('/basketball/team/injury/list', { uuid: teamId }, 30 * 60e3, 9000); }
  catch (e) { return { list: [], error: 'provider: ' + String((e && e.message) || e).slice(0, 80) }; }   // 공급사 오류를 '부상자 0명'으로 오판하지 않음
  if (!r || r.err) return { list: [], error: 'provider: ' + String((r && r.err) || 'no response').slice(0, 80) };
  const row = (r.results && r.results[0]) || null;
  const arr = (row && row.injury) || [];
  const TYPE = { 1: 'Injured', 2: 'Suspended', 3: 'Questionable' };
  const info = await bskResolvePlayers(arr.map(x => x.player_id)).catch(() => ({}));
  const unresolved = [];
  const list = arr.map(x => {
    const pid = String(x.player_id || ''); const pi = info[pid];
    if (!pi) { unresolved.push(pid); _bskInjDiag.push({ at: new Date().toISOString(), teamId, playerId: pid }); if (_bskInjDiag.length > 50) _bskInjDiag.shift(); }
    return { id: pid, name: pi ? pi.name : '', photo: pi ? pi.photo : '', identity: pi ? 'ok' : 'unresolved',
      teamMatch: pi ? (pi.teamId ? pi.teamId === String(teamId) : null) : null,   // 현재 소속 불일치여도 삭제하지 않음(명단 시점 보존) — 표시만
      type: TYPE[x.type] || '', typeCode: x.type != null ? x.type : null, status: x.status != null ? x.status : null,
      reason: x.reason || '', start_time: x.start_time || null, end_time: x.end_time || null,
      missed: x.missed_matches != null ? x.missed_matches : null };
  }).filter(x => x.id || x.reason);
  return { list, unresolved };
}
app.get('/api/basketball/injuries', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const home = String(req.query.home || ''), away = String(req.query.away || '');
  if (!home && !away) return res.json({ found: false, home: [], away: [] });
  try {
    const [h, a] = await Promise.all([tsBskTeamInjury(home), tsBskTeamInjury(away)]);
    const error = (home && h.error) || (away && a.error) ? { home: h.error || null, away: a.error || null } : undefined;
    res.json({ found: !!(h.list.length || a.list.length), home: h.list, away: a.list, homeTid: home, awayTid: away,
      unresolved: [].concat(h.unresolved || [], a.unresolved || []), error, fetchedAt: new Date().toISOString(), src: 'thesports:team/injury/list+player/list' });
  } catch (e) { res.json({ found: false, home: [], away: [], error: String(e.message || e) }); }
});
app.get('/api/basketball/injuries/diag', (req, res) => { res.set('Cache-Control', 'no-store'); res.json({ ok: true, unresolved: _bskInjDiag.slice(-50), playerCacheSize: _bskPlayerInfo.size }); });
app.get('/api/football/matchplayer', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const tsid = String(req.query.mid || '').replace(/^ts/, '');
  const pid = String(req.query.pid || '');
  const dbg = req.query.debug === '1';
  const isFin = req.query.fin === '1';   // P0-02: 종료 경기만 90분 근사 허용(라이브 중 90분 오표시 방지)
  if (!tsid || !pid) return res.json({ found: false });
  try { res.json(await tsFootMatchPlayer(tsid, pid, dbg, isFin)); }
  catch (e) { res.json({ found: false, error: String(e.message || e) }); }
});
// 🔧 디버그: 축구 경기의 TheSports 원본 JSON(라인업/선수스탯 후보)을 그대로 덤프.
//    사용법: /api/debug/fbmatch?home=팀명&away=팀명  (오늘 경기 기준, 다른 날이면 &date=YYYY-MM-DD)
//    또는 경기 id를 알면 /api/debug/fbmatch?mid=ts12345
//    → 브라우저에서 열어 전체 복사. 선수별 스탯이 어느 필드/코드로 오는지 확인용(운영에서만 TheSports 접속 가능).
app.get('/api/debug/fbmatch', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const home = String(req.query.home || ''), away = String(req.query.away || '');
  let tsid = String(req.query.mid || '').replace(/^ts/, '');
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || '')) ? req.query.date : new Date().toISOString().slice(0, 10);
  const out = { note: 'TheSports raw dump. Copy ALL and send back.', query: { home, away, date, mid: tsid || null }, tsid: null, matched: null, raw: {} };
  try {
    if (!tsid && (home || away)) {
      const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      const nh = norm(home), na = norm(away);
      const fit = (a, b) => a && b && (a.includes(b) || b.includes(a));
      const prev = new Date(Date.parse(date + 'T12:00:00Z') - 864e5).toISOString().slice(0, 10);
      const next = new Date(Date.parse(date + 'T12:00:00Z') + 864e5).toISOString().slice(0, 10);
      for (const dt of [date, prev, next]) {
        const games = await tsFootballGames(dt).catch(() => []);
        const m = games.find(g => fit(norm(g.home), nh) && fit(norm(g.away), na))
          || games.find(g => (nh && fit(norm(g.home), nh)) || (na && fit(norm(g.away), na)));
        if (m) { tsid = String(m.id).replace(/^ts/, ''); out.matched = { home: m.home, away: m.away, league: m.league, date: dt }; break; }
      }
    }
    out.tsid = tsid || null;
    if (tsid) {
      for (const path of ['/football/match/lineup/detail', '/football/match/player_stats/list', '/football/team/injury/list', '/football/match/detail_live', '/football/match/live/history']) {   // v706: 이벤트 탭 원본(live/history incidents) 대조용 — 읽기 전용
        out.raw[path] = await tsFetch(path, { uuid: tsid }, 5e3, 9000).catch(e => ({ err: String((e && e.message) || e) }));
      }
    } else {
      out.hint = 'No match found. Check team names (use the names shown on the card) or pass &mid=tsXXXX.';
    }
  } catch (e) { out.error = String(e.message || e); }
  res.set('Content-Type', 'application/json; charset=utf-8');
  res.send(JSON.stringify(out, null, 2));
});
// 🔧 디버그: 농구 경기의 TheSports 원본 JSON(라인업/기록/결장 후보)을 그대로 덤프.
//    사용법: /api/debug/bskmatch?home=76ers&away=Heat  (오늘 경기, 다른 날이면 &date=YYYY-MM-DD) 또는 ?mid=ts12345
app.get('/api/debug/bskmatch', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const home = String(req.query.home || ''), away = String(req.query.away || '');
  let tsid = String(req.query.mid || '').replace(/^ts/, '');
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || '')) ? req.query.date : new Date().toISOString().slice(0, 10);
  const out = { note: 'TheSports basketball raw dump. Copy ALL and send back.', query: { home, away, date, mid: tsid || null }, tsid: null, matched: null, raw: {} };
  try {
    if (!tsid && (home || away)) {
      const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      const nh = norm(home), na = norm(away);
      const fit = (a, b) => a && b && (a.includes(b) || b.includes(a));
      const prev = new Date(Date.parse(date + 'T12:00:00Z') - 864e5).toISOString().slice(0, 10);
      const next = new Date(Date.parse(date + 'T12:00:00Z') + 864e5).toISOString().slice(0, 10);
      for (const dt of [date, prev, next]) {
        const d = await tsFetch('/basketball/match/diary', { date: dt.replace(/-/g, '') }, 8000).catch(() => null);
        if (!d) continue;
        const team = {}; (((d.results_extra || {}).team) || []).forEach(t => { team[t.id] = t.name; });
        const m = (d.results || []).find(x => { const hn = norm(team[x.home_team_id]), an = norm(team[x.away_team_id]); return (fit(hn, nh) && fit(an, na)) || (nh && fit(hn, nh)) || (na && fit(an, na)); });
        if (m) { tsid = String(m.id); out.matched = { home: team[m.home_team_id], away: team[m.away_team_id], date: dt }; break; }
      }
    }
    out.tsid = tsid || null;
    if (tsid) {
      for (const path of ['/basketball/match/live/history', '/basketball/match/lineup_live', '/basketball/team/injury/list', '/basketball/team/injury/list']) {
        out.raw[path] = await tsFetch(path, { uuid: tsid }, 5e3, 9000).catch(e => ({ err: String((e && e.message) || e) }));
      }
    } else { out.hint = 'No match found. Check team names or pass &mid=tsXXXX.'; }
  } catch (e) { out.error = String(e.message || e); }
  res.set('Content-Type', 'application/json; charset=utf-8');
  res.send(JSON.stringify(out, null, 2));
});
// 🔧 디버그: 농구 선수/팀의 '시즌 통계 + 공식 선수단' 원본 덤프(운영에서만 TheSports 접속 가능).
//   사용법(리그 지정 권장):
//     /api/debug/bskstats?league=nba&team=Phoenix%20Suns&player=Booker
//     /api/debug/bskstats?league=nba&team=Philadelphia&player=Maxey
//     /api/debug/bskstats?league=kbl&team=Suwon%20KT&player=Bass
//   ID를 알면 직접 지정(이름 복원 생략): &teamId=... &compId=... &seasonId=...
//   정책: ① 팀은 '실제 경기 home/away ID'에서 복원하고 team/list로 대조. 이름만으로 단일 확정/오매칭 금지(후보 여럿이면 미매칭으로 남기고 후보 목록 제공).
//         ② player 입력에 URL 조각이 섞이면 이름으로 처리하지 않고 입력 오류로 남긴다.
//         ③ 각 원본은 상태를 분류: ok / 권한확인대기(접근거부) / 해당대상미제공(정상 응답·대상 없음) / 조회실패(타임아웃·오류). 비밀키 미노출.
app.get('/api/debug/bskstats', async (req, res) => {
  res.set('Cache-Control', 'no-store'); res.set('Content-Type', 'application/json; charset=utf-8');
  const nowIso = () => new Date().toISOString();
  const teamQ = String(req.query.team || '').trim();
  const playerRaw = String(req.query.player || '').trim();
  const leagueQ = String(req.query.league || '').trim().toLowerCase();   // nba | kbl (선택)
  const teamIdQ = String(req.query.teamId || '').trim();
  const compIdQ = String(req.query.compId || '').trim();
  const seasonIdQ = String(req.query.seasonId || '').trim();
  const matchIdQ = String(req.query.matchId || '').trim();               // 확정 경기 지정(예: 부커 피닉스-댈러스 109-113)
  const playerIdQ = String(req.query.playerId || '').trim();             // (b) 확정 player_id 직접 지정 → 최근경기 전수 대조(recentScan)
  const compFilter = compIdQ || BSK_LEAGUE_COMP[leagueQ] || null;        // 리그→대회 ID 필터
  const today = new Date().toISOString().slice(0, 10);
  const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const out = {
    note: 'TheSports basketball season-stats + squad raw dump. Copy ALL and send back. (키/토큰 미포함)',
    at: nowIso(), query: { league: leagueQ || null, team: teamQ || null, player: playerRaw || null, teamId: teamIdQ || null, compId: compIdQ || null, seasonId: seasonIdQ || null, matchId: matchIdQ || null },
    inputCheck: {}, resolved: {}, raw: {}
  };
  // §2.2 선수 입력 검증: URL/쿼리 조각이 섞인 값은 이름으로 처리하지 않는다.
  const playerBad = /(https?:|:\/\/|\/api\/|[?&=])/i.test(playerRaw) || /\s/.test(playerRaw) && /[\/?&=]/.test(playerRaw);
  const playerQ = playerBad ? '' : playerRaw.toLowerCase();
  out.inputCheck.player = playerBad ? { ok: false, reason: 'URL/쿼리 조각이 섞인 입력 — 정상 이름이 아님(입력 오류로 처리, 이름 복원 안 함).', given: playerRaw } : { ok: true };
  // 응답 상태 분류기
  const classify = r => {
    if (!r || typeof r !== 'object') return '조회실패';
    const msg = String(r.err || r.msg || (r.response && (r.response.err || r.response.msg)) || '').toLowerCase();
    if (/not authorized|contact our business|permission|unauthorized/.test(msg)) return '권한확인대기';
    const body = r.response || r;
    const hasResults = Array.isArray(body.results) ? body.results.length > 0 : (body.result != null && (!Array.isArray(body.result) || body.result.length > 0));
    if (body && body.code === 0 && !hasResults) return '해당대상미제공';
    if (r.err && !body.code) return '조회실패';
    return 'ok';
  };
  try {
    // 1) 팀 복원: ID 직접 지정 우선 → 아니면 (리그 필터 적용) 후보 전체에서 '단일'일 때만 확정
    let teamId = teamIdQ || null, teamName = null, teamCandidates = [];
    if (!teamId && teamQ) {
      teamCandidates = await tsResolveTeamCandidates('basketball', teamQ, today, compFilter).catch(() => []);
      // 리그 필터가 있으면 그 안에서, 없으면 전체에서 — 정확일치 1건이면 확정, 아니면 미매칭
      const exacts = teamCandidates.filter(c => c.exact);
      if (exacts.length === 1) { teamId = exacts[0].id; teamName = exacts[0].name; }
      else if (exacts.length === 0 && teamCandidates.length === 1) { teamId = teamCandidates[0].id; teamName = teamCandidates[0].name; }
    }
    // 2) compId·seasonId·경기: 직접 지정 우선 → 아니면 팀의 '최근 종료경기'들을 수집(리그 필터로 엉뚱한 대회 배제).
    //    종료판정은 운영 최근경기 경로와 동일: status_id 10/12/100 또는 3시간 경과 + 점수>0.
    let compId = compIdQ || null, seasonId = seasonIdQ || null, matchId = matchIdQ || null, matchSide = null, playerId = null, playerName = null;
    let recentMatches = [];   // [{id, compId, seasonId, homeId, awayId, date, hs, as}] 최신순
    const teamMap = {};       // id→{name,logo} (recentScan 상대팀명 표시용)
    if (teamId) {
      const nowMs = Date.now();
      const ymdOf = i => new Date(Date.parse(today + 'T12:00:00Z') - i * 864e5).toISOString().slice(0, 10).replace(/-/g, '');
      const seenM = new Set();
      for (let s = 0; s < 70 && recentMatches.length < 12; s += 10) {
        const days = []; for (let i = s; i < Math.min(s + 10, 70); i++) days.push(ymdOf(i));
        const ds = await Promise.all(days.map(ymd => tsFetch('/basketball/match/diary', { date: ymd }, 3600000, 8000).catch(() => null)));
        ds.forEach(d => {
          if (!d) return;
          (((d.results_extra || {}).team) || []).forEach(t => { if (t && t.id) teamMap[t.id] = { name: t.name || '', logo: t.logo || '' }; });
          (d.results || []).forEach(x => {
            if (!x || seenM.has(x.id)) return;
            const mine = x.home_team_id === teamId || x.away_team_id === teamId;
            if (!mine) return;
            if (compFilter && x.competition_id !== compFilter) return;   // 리그 필터: 엉뚱한 대회의 동명 경기 배제
            const t = x.match_time ? x.match_time * 1000 : 0;
            const played = (x.status_id === 10 || x.status_id === 12 || x.status_id === 100) || (t && t < nowMs - 3 * 3600e3);
            const hs = (x.home_scores || []).reduce((a, b) => a + (+b || 0), 0), as = (x.away_scores || []).reduce((a, b) => a + (+b || 0), 0);
            if (!played || (hs + as) === 0) return;
            seenM.add(x.id);
            recentMatches.push({ id: x.id, compId: x.competition_id || '', seasonId: x.season_id || '', homeId: x.home_team_id, awayId: x.away_team_id, date: t, hs, as });
          });
        });
      }
      recentMatches.sort((a, b) => b.date - a.date);
      // 대표 경기(comp/season 확보용): 지정 matchId가 있으면 그걸, 없으면 최신 종료경기.
      const rep = matchIdQ ? (recentMatches.find(m => m.id === matchIdQ) || { id: matchIdQ }) : recentMatches[0];
      if (rep) {
        matchId = matchId || rep.id;
        if (rep.homeId) matchSide = rep.homeId === teamId ? 'home' : 'away';
        compId = compId || rep.compId || null;
        seasonId = seasonId || rep.seasonId || null;
      }
    }
    // 3) 선수 ID: 최근 종료경기 박스에서 추출. lineup_live가 비면 box|<id> 스냅샷 폴백(운영 최근경기 경로와 동일).
    //    지정 matchId가 있으면 그 경기만, 없으면 최신 경기부터 순회해 '실제 출전'한 첫 경기에서 확정.
    //    playerScan으로 경기별 박스 소스(lineup_live/snapshot/none)와 매칭 결과를 남겨 null 발생 지점을 드러낸다.
    const playerScan = []; let playerAmbiguous = null;   // 로컬 보관 → step4의 out.resolved 재대입에서 유실 방지
    if (playerQ && (matchId || recentMatches.length)) {
      const scanIds = matchIdQ ? [matchIdQ]
        : (recentMatches.length ? recentMatches.map(m => m.id) : (matchId ? [matchId] : []));
      for (const mid of scanIds.slice(0, 8)) {
        let lu = await tsBasketballLineup(mid).catch(() => null);
        let src = (lu && ((lu.home || []).length || (lu.away || []).length)) ? 'lineup_live' : null;
        if (!src) { const snap = await _snapGet('box|' + mid).catch(() => null); if (snap && snap.v && ((snap.v.home || []).length || (snap.v.away || []).length)) { lu = snap.v; src = 'snapshot'; } }
        const all = lu ? [].concat(lu.home || [], lu.away || []) : [];
        const hits = all.filter(p => p && norm(p.name).includes(norm(playerQ)));
        playerScan.push({ matchId: mid, boxSource: src || 'none', boxCount: all.length, hits: hits.map(h => ({ id: h.id, name: h.name })) });
        if (hits.length === 1) {
          playerId = hits[0].id; playerName = hits[0].name; matchId = mid;
          const mm = recentMatches.find(m => m.id === mid); if (mm && mm.homeId) matchSide = mm.homeId === teamId ? 'home' : 'away';
          break;
        }
        if (hits.length > 1) { playerAmbiguous = hits.map(h => ({ id: h.id, name: h.name })); break; }
      }
    }
    // 4) team/list로 팀 교차검증(이름·대회·국가)
    let teamCheck = null;
    if (teamId) {
      const tl = await tsFetch('/basketball/team/list', { uuid: teamId }, 5e3, 9000).catch(e => ({ err: String((e && e.message) || e) }));
      const t = tl && Array.isArray(tl.results) ? tl.results[0] : null;
      teamCheck = t ? { name: t.name, competition_id: t.competition_id, country_id: t.country_id, logo: t.logo } : { raw: tl };
      if (!teamName && t) teamName = t.name;
      // 리그 필터가 있는데 team/list의 대회가 다르면 경고
      if (compFilter && t && t.competition_id && t.competition_id !== compFilter) teamCheck.warn = `team/list 대회(${t.competition_id}) ≠ 요청 리그 대회(${compFilter}) — 팀 매칭 재확인 필요`;
    }
    // 4.5) (b) recentScan: 확정 player_id 로 최근 종료경기 전수 대조.
    //   운영 /api/basketball/playerrecent 와 동일 박스 판독(lineup_live → box|<id> 스냅샷 폴백, 동일 출전 기준).
    //   경기별: 박스소스·선수로우·출전시간/득점/리바운드/어시스트·매치링크 + 누락원인 분류(수집/저장/ID연결).
    //   displayCount(운영 표시=참여로우 상위5) vs verifiedCount(참여로우 전체, 미캡) 비교. 미수신을 0으로 채우지 않음.
    let recentScan = null;
    const scanPid = playerIdQ || playerId;
    if (scanPid && recentMatches.length) {
      const games = [];
      for (const m of recentMatches) {   // 최신순, 최대 12경기(운영 후보 창과 동일)
        let lu = await tsBasketballLineup(m.id).catch(() => null);
        let src = (lu && ((lu.home || []).length || (lu.away || []).length)) ? 'lineup_live' : null;
        if (!src) { const snap = await _snapGet('box|' + m.id).catch(() => null); if (snap && snap.v && ((snap.v.home || []).length || (snap.v.away || []).length)) { lu = snap.v; src = 'snapshot'; } }
        const box = src ? [].concat(lu.home || [], lu.away || []) : [];
        const row = box.find(p => p && String(p.id) === String(scanPid)) || null;
        const zero = !!row && (row.min === 0 && row.pts === 0 && row.reb === 0 && row.ast === 0 && row.starter !== true);
        const participated = !!row && !zero;   // 운영 표시 기준(실제 0분 '선발'은 포함, 빈 비선발은 제외)
        let cls, cause;
        if (!src) { cls = '원본없음'; cause = '수집·저장: 라이브 중 앱 미기동으로 박스 스냅샷 없음(lineup_live 종료 후 공란 + box|<id> 스냅샷 부재)'; }
        else if (!row) { cls = '박스에선수없음'; cause = 'ID연결/미출전: 박스는 있으나 해당 player_id 로우 없음(결장 또는 ID 불일치)'; }
        else if (zero) { cls = '기록0'; cause = '운영 표시 제외 규칙: 비선발 0분·0기록(실제 0은 보존, 미출전 아님)'; }
        else { cls = '출전확인'; cause = null; }
        const isHome = row ? (lu.home || []).some(p => String(p.id) === String(scanPid)) : (String(m.homeId) === String(teamId));
        const oppId = isHome ? m.awayId : m.homeId;
        const myPts = isHome ? m.hs : m.as, opPts = isHome ? m.as : m.hs;
        games.push({
          matchId: m.id, matchLink: '/#match=' + m.id, date: new Date(m.date).toISOString(),
          oppId, oppName: (teamMap[oppId] && teamMap[oppId].name) || '', score: m.hs + '-' + m.as, isHome,
          win: (participated || row) ? (myPts > opPts) : null,
          boxSource: src || 'none', boxCount: box.length,
          playerRow: row ? { min: row.min, pts: row.pts, reb: row.reb, ast: row.ast, starter: row.starter === true } : null,
          participation: cls, missingCause: cause
        });
      }
      const verifiedCount = games.filter(g => g.participation === '출전확인').length;   // 실제 참여 로우(미캡)
      const displayCount = Math.min(verifiedCount, 5);                                   // 운영 playerrecent 표시(상위 5)
      recentScan = {
        playerId: scanPid, source: playerIdQ ? 'playerId(직접지정)' : 'playerScan(복원)',
        scanned: games.length,
        verifiedCount, displayCount,
        note: verifiedCount < 5 ? `확인된 출전 ${verifiedCount}건 — 5건 미만이라 확보된 건수만 표시(미수신 0 채움 없음).` : '확인된 출전 5건 이상 — 운영은 상위 5건 표시.',
        counts: {
          출전확인: verifiedCount,
          기록0: games.filter(g => g.participation === '기록0').length,
          박스에선수없음_ID연결또는미출전: games.filter(g => g.participation === '박스에선수없음').length,
          원본없음_수집저장갭: games.filter(g => g.participation === '원본없음').length
        },
        games
      };
    }
    out.resolved = {
      league: leagueQ || null, compFilter: compFilter || null,
      teamId: teamId || null, teamName: teamName || null, teamCheck,
      compId: compId || null, seasonId: seasonId || null,
      matchId: matchId || null, matchSide: matchSide || null,
      playerId: playerId || null, playerName: playerName || null,
      playerScan: playerScan.length ? playerScan : undefined,
      playerAmbiguous: playerAmbiguous || undefined,
      recentScan: recentScan || undefined,
      teamCandidates: teamCandidates.length ? teamCandidates : undefined
    };
    // 5) 원본 덤프 + 상태 분류(각각 code/msg/시각 보존)
    const dump = (name, path, params) => tsFetch(path, params, 5e3, 9000)
      .then(r => { const rec = { path, params, at: nowIso(), response: r }; rec.status = classify(rec); out.raw[name] = rec; })
      .catch(e => { out.raw[name] = { path, params, at: nowIso(), err: String((e && e.message) || e), status: '조회실패' }; });
    const jobs = [];
    if (seasonId) { jobs.push(dump('season.player_stats', '/basketball/season/player_stats/list', { uuid: seasonId })); jobs.push(dump('season.team_stats', '/basketball/season/team_stats/list', { uuid: seasonId })); jobs.push(dump('standing.detail', '/basketball/standing/detail', { uuid: seasonId })); }
    if (teamId) { jobs.push(dump('team.squad(공식)', '/basketball/team/squad/list', { uuid: teamId })); jobs.push(dump('team.additional', '/basketball/team/additional/list', { uuid: teamId })); }
    if (teamId && seasonId) jobs.push(dump('player.list(byteam+season)', '/basketball/player/list', { team_id: teamId, season_id: seasonId }));
    if (playerId) { jobs.push(dump('player.detail(uuid)', '/basketball/player/list', { uuid: playerId })); jobs.push(dump('player.additional', '/basketball/player/additional/list', { uuid: playerId })); }
    await Promise.all(jobs);
    // 6) 상태 요약 + 다음 행동 힌트
    out.statusSummary = Object.fromEntries(Object.entries(out.raw).map(([k, v]) => [k, v.status || '?']));
    if (teamQ && !teamId) {
      out.hint = teamCandidates.length
        ? `팀 미매칭(동명/후보 여럿) — teamCandidates에서 맞는 id를 골라 &teamId=로 재요청. 리그 지정(&league=nba|kbl)으로 좁히세요.`
        : `팀 미복원 — 리그를 지정(&league=nba|kbl)하고 정확한 팀명으로. 예: league=nba&team=Phoenix Suns.`;
    } else if (playerBad) {
      out.hint = 'player 입력이 URL 조각입니다. 선수 이름만 넣으세요(예: Booker). 팀 원본은 그대로 덤프됨.';
    } else if (playerQ && !playerId) {
      const scan = out.resolved.playerScan || [];
      const anyBox = scan.some(s => s.boxSource !== 'none');
      out.hint = scan.length === 0
        ? '선수 스캔 대상 경기 없음 — 팀의 최근 종료경기를 못 찾음(리그/시즌/기간 확인).'
        : (anyBox
          ? '선수 ID 미매칭 — 스캔한 경기 박스에 해당 이름 없음(미출전/표기차이). playerScan의 hits 확인, &matchId=로 확정경기 지정 가능.'
          : '박스 소스 전부 none — lineup_live 비어있고 box|<id> 스냅샷도 없음. 운영 최근경기 화면을 먼저 열어 박스 스냅샷을 생성한 뒤 재시도(진단은 그 스냅샷을 폴백으로 읽음).');
    } else if (out.resolved.recentScan) {
      const rs = out.resolved.recentScan;
      out.hint = `recentScan: 확인출전 ${rs.verifiedCount}건(운영표시 ${rs.displayCount}) · 원본없음(수집·저장) ${rs.counts.원본없음_수집저장갭}건 · 박스에선수없음(ID연결/미출전) ${rs.counts.박스에선수없음_ID연결또는미출전}건. games[]의 boxSource·playerRow·missingCause 확인. 전체 복사해 전달.`;
    } else {
      out.hint = '완료. raw/statusSummary 전체를 복사해 전달. 권한확인대기가 있으면 TheSports 권한 문의 필요.';
    }
  } catch (e) { out.error = String((e && e.message) || e); }
  res.send(JSON.stringify(out, null, 2));
});
// 🏟️ TheSports 전용: 팀의 최근(종료)·다음(예정) 경기 + 팀명/로고 — 종목별 diary 스캔(API-Sports 미사용).
//    window: 과거 ~90일, 미래 ~21일. 결과: {name, logo, events:[최근 종료 최대8], next:[예정 최대6]}.
const _tsTeamGamesCache = new Map();
function _tsScoreOf(v) { if (v == null) return null; if (Array.isArray(v)) return v[0] != null ? v[0] : null; return v; }
// v677 W01: 종목별 최종 점수 규칙(공급사 배열 구조가 종목마다 다름) — 공통 팀 경기 목록이 축구 규칙(index 0)을 모든 종목에 적용해
//   농구는 1쿼터 점수(29:16)를 최종(74:64)으로, 하키·야구·배구는 home_scores 부재로 null → '최근 전적 없음'이 되던 원인.
//   football: home_scores[0]=정규시간 / basketball: 쿼터·연장 합계(live/history 등 농구 전용 경로와 동일) /
//   ice_hockey: scores.ot(연장 포함 누적)→없으면 ft, 승부치기 반영(hkyFinal) / baseball·volleyball: scores.ft=[홈,원정]
function _tsFinalScore(m, sport) {
  if (!m) return [null, null];
  if (sport === 'basketball') { const sum = a => (Array.isArray(a) && a.length) ? a.reduce((x, y) => x + (+y || 0), 0) : null; return [sum(m.home_scores), sum(m.away_scores)]; }
  if (sport === 'hockey' || sport === 'ice_hockey') { const f = hkyFinal(m.scores || null); return [f.hs, f.as]; }
  if (sport === 'baseball' || sport === 'volleyball') { const ft = (m.scores && m.scores.ft) || []; const n = v => (v == null || v === '' || isNaN(+v)) ? null : +v; return [n(ft[0]), n(ft[1])]; }
  return [_tsScoreOf(m.home_scores), _tsScoreOf(m.away_scores)];
}
// v677: LIVE UP 종목 키 → TheSports 경로 키(하키는 ice_hockey). '/hockey/match/diary'로 조회해 하키 팀 경기가 항상 비던 원인.
function _tsSportPath(sport) { return sport === 'hockey' ? 'ice_hockey' : sport; }
async function tsTeamDiaryGames(sport, teamId, baseDate) {
  teamId = String(teamId);
  const ck = sport + '|' + teamId + '|' + baseDate;
  const hit = _tsTeamGamesCache.get(ck); if (hit && Date.now() - hit.t < 1800e3) return hit.v;
  const path = '/' + _tsSportPath(sport) + '/match/diary';
  const now = Math.floor(Date.now() / 1000);
  const base = Date.parse(baseDate + 'T12:00:00Z');
  const ymdOf = off => new Date(base - off * 864e5).toISOString().slice(0, 10).replace(/-/g, '');
  const offsets = []; for (let o = -21; o <= 90; o++) offsets.push(o);   // 미래 21일 + 과거 90일
  let name = '', logo = '', teamNames = {}, teamLogos = {}, recent = [], upcoming = [];
  let _limited = false;   // v727: 조회 범위 안 날짜 중 공급사 권한 밖(405 'Beyond the scope of account permissions')이 있었는지
  const _failed = [];     // v728 (1차 보완 02): 네트워크 오류·5xx·시간 초과·형식 이상으로 받지 못한 날짜(YYYYMMDD). 권한 제한과 별도.
  try {
    const BATCH = 14;
    for (let s = 0; s < offsets.length; s += BATCH) {
      const chunk = offsets.slice(s, s + BATCH);
      const _tsDiaryFloor = (globalThis.__tsDiaryFloor = globalThis.__tsDiaryFloor || new Map());   // v690: diary 경로별 '조회 허용 최소 날짜(YYYYMMDD)' 학습값(프로세스 메모리)
      const floor = _tsDiaryFloor.get(path); const live = chunk.filter(o => !(floor && ymdOf(o) < floor));
      if (live.length < chunk.length) _limited = true;   // v727: 이미 확인된 권한 밖 날짜는 건너뜀 = 조회 제한
      const ds = await Promise.all(live.map(o => tsFetch(path, { date: ymdOf(o) }, 3600e3, 8000).catch(() => null)));
      ds.forEach((d, di) => {
        // v727: 공급사 권한 밖 응답은 {code:405,msg:'Beyond the scope of account permissions.'} (err 아님 — 12/4 운영 실측). err·msg·error 모두 확인.
        const _em = d && (d.err || d.msg || d.error);
        if (_em && /scope|permission/i.test(String(_em))) { _limited = true; const y = ymdOf(live[di]); const f0 = _tsDiaryFloor.get(path); if (!f0 || y >= f0) _tsDiaryFloor.set(path, String(+y + 1)); return; }   // v690: 계정 허용 기간 밖 날짜 — 이후 이보다 이전 날짜는 호출하지 않음
        if (!d || !Array.isArray(d.results)) { _failed.push(ymdOf(live[di])); return; }   // v728: 실패 날짜를 0건으로 취급하지 않음
        const ex = d.results_extra || {};
        (ex.team || []).forEach(t => { teamNames[t.id] = t.name; teamLogos[t.id] = t.logo; });
        (d.results || []).forEach(m => {
          const isH = String(m.home_team_id) === teamId, isA = String(m.away_team_id) === teamId;
          if (!isH && !isA) return;
          if (!name) { name = teamNames[teamId] || ''; logo = teamLogos[teamId] || ''; }
          const mt = Number(m.match_time) || 0;
          const [hs, as] = _tsFinalScore(m, sport);
          const row = { id: m.id, date: mt ? new Date(mt * 1000).toISOString() : '', mt, home: teamNames[m.home_team_id] || String(m.home_team_id), away: teamNames[m.away_team_id] || String(m.away_team_id), hs, as, league: (((m.competition_id || m.unique_tournament_id) && (ex.competition || ex.unique_tournament || []).find(c => c.id === (m.competition_id || m.unique_tournament_id))) || {}).name || '', homeId: m.home_team_id, awayId: m.away_team_id, stId: Number(m.status_id) };   /* v736: 예정 경기 확정 여부(연기·미정 제외) 판정용 */
          row.kind = /cup|컵|copa|coupe|pokal|coppa|кубок|杯/i.test(row.league) ? 'cup' : 'league';   // v728: 컵대회·리그 구분(대회명 기준)
          const _hkDead = (sport === 'hockey' && typeof TS_HKY_NOPLAY !== 'undefined' && TS_HKY_NOPLAY.has(Number(m.status_id)));   // 하키 미진행(연기·취소 등)은 전적 제외
          const finished = !_hkDead && ((Number(m.status_id) === 8 && sport === 'football') || (mt && mt < now - 3 * 3600 && hs != null && as != null));
          if (finished) recent.push(row); else if (mt && mt > now - 3 * 3600) upcoming.push(row);
        });
      });
    }
  } catch (e) { _failed.push('scan-error'); }
  // 중복 제거 + 정렬
  const uniq = arr => { const seen = {}; return arr.filter(x => { if (seen[x.id]) return false; seen[x.id] = 1; return true; }); };
  // v680: 같은 diary 원본의 팀 로고(팀 ID 기준)를 함께 전달 — 팀 화면→경기 상세 헤더가 기본 방패로 나오던 원인(로고 미전달)
  // v727: 맞대결 판정용 — 조회 가능 기간 전체의 종료 경기(최근 8경기 제한 없이). 화면용 events 는 종전대로 8경기.
  const allFinished = uniq(recent).sort((a, b) => b.mt - a.mt).map(x => ({ id: x.id, date: x.date, home: x.home, away: x.away, hs: x.hs, as: x.as, league: x.league, homeId: x.homeId, awayId: x.awayId, kind: x.kind, mt: x.mt, hLogo: teamLogos[x.homeId] || '', aLogo: teamLogos[x.awayId] || '' }));
  recent = uniq(recent).sort((a, b) => b.mt - a.mt).slice(0, 8).map(x => ({ id: x.id, date: x.date, home: x.home, away: x.away, hs: x.hs, as: x.as, league: x.league, homeId: x.homeId, awayId: x.awayId, hLogo: teamLogos[x.homeId] || '', aLogo: teamLogos[x.awayId] || '' }));
  // v736: 맞대결 탭용 — 조회한 미래 기간(21일)의 예정 경기 전체(팀 ID·상태 포함). 화면용 next 는 종전대로 6경기.
  const allUpcoming = uniq(upcoming).sort((a, b) => a.mt - b.mt).map(x => ({ id: x.id, date: x.date, mt: x.mt, home: x.home, away: x.away, league: x.league, homeId: x.homeId, awayId: x.awayId, kind: x.kind, stId: x.stId, hLogo: teamLogos[x.homeId] || '', aLogo: teamLogos[x.awayId] || '' }));
  upcoming = uniq(upcoming).sort((a, b) => a.mt - b.mt).slice(0, 6).map(x => ({ id: x.id, date: x.date, home: x.home, away: x.away, league: x.league }));
  const _fl = (globalThis.__tsDiaryFloor && globalThis.__tsDiaryFloor.get(path)) || '';
  const _days = offsets.filter(o => o >= 0).map(ymdOf).sort();   // 과거 조회 범위(오늘 포함)
  const failedPast = _failed.filter(y => y === 'scan-error' || _days.indexOf(y) >= 0).sort();
  // v728: 조회 범위·권한 제한 시작일·실패 날짜를 함께 전달('기간 내 0건'은 전체 성공일 때만)
  const v = { name, logo, events: recent, next: upcoming, allFinished, allUpcoming, limited: _limited, windowDays: 90, scanFrom: _days[0], scanTo: _days[_days.length - 1], availableFrom: _limited ? _fl : '', failedDays: failedPast, failedCount: _failed.length };
  // 실패가 있으면 30분 대신 60초만 보관(재시도가 실제로 다시 조회되도록)
  _tsTeamGamesCache.set(ck, { t: _failed.length ? Date.now() - 1800e3 + 60e3 : Date.now(), v });
  return v;
}
// 🔑 R01: 종목 diary에서 '팀명 → TheSports 팀 ID' 복원. 순위표가 공급사 숫자 ID(API-Sports, 예: 154)를 넘겨
//    TheSports 조회가 비는 경우, 같은 팀의 실제 TheSports ID로 연결하기 위함(이름만으로 ID 생성 금지: diary의 실제 team 목록만 사용).
const _tsTeamIdByNameCache = new Map();
async function tsResolveTeamIdByName(sport, wantName, baseDate) {
  const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  // v676: 다른 공급사 여자부 표기(…W) → TheSports 표기. 'Busan BNK Sum W'가 부분일치로 'USA'(국가대표)에 연결되던 원인 차단.
  const ALIAS = { sbirdsw: 'sinhanbanksbirds', wooriwonw: 'wooribankwibee', samsungblueminxw: 'samsunglifeblueminx', busanbnksumw: 'bnksumwomen', kbstarsw: 'kbstars', hanabankw: 'bucheonkebhanabank' };
  let want = norm(wantName); if (!want) return null; if (ALIAS[want]) want = ALIAS[want];
  const key = sport + '|' + want + '|' + baseDate;
  const hit = _tsTeamIdByNameCache.get(key); if (hit && Date.now() - hit.t < 6 * 3600e3) return hit.v;
  const path = '/' + _tsSportPath(sport) + '/match/diary';
  const base = Date.parse(baseDate + 'T12:00:00Z');
  const ymdOf = off => new Date(base - off * 864e5).toISOString().slice(0, 10).replace(/-/g, '');
  const offsets = []; for (let o = -14; o <= 7; o++) offsets.push(o);   // NBA/KBL은 자주 경기 → 3주 창이면 전 팀 등장
  const names = {};
  const scan = async offs => { try {
    const BATCH = 11;
    for (let s = 0; s < offs.length; s += BATCH) {
      const chunk = offs.slice(s, s + BATCH);
      const ds = await Promise.all(chunk.map(o => tsFetch(path, { date: ymdOf(o) }, 3600e3, 8000).catch(() => null)));
      ds.forEach(d => { const ex = (d && d.results_extra) || {}; (ex.team || []).forEach(t => { if (t && t.id && t.name) names[t.id] = t.name; }); });
    }
  } catch (e) { } };
  await scan(offsets);
  // v677: 시즌 종료 팀(MLB 다저스 등)은 최근 3주 일정에 없음 → 과거 120일까지(3일 간격) 확장 조회. 정확일치가 없을 때만.
  if (!Object.values(names).some(n => norm(n) === want)) { const more = []; for (let o = 8; o <= 120; o += 3) more.push(o); await scan(more); }
  let best = null, bestExact = false;
  // 부분일치는 짧은 쪽이 5자 이상 + 길이비 0.35 이상일 때만, 그리고 후보가 1개일 때만(애매하면 연결하지 않음).
  const loose = [];
  for (const id in names) { const n = norm(names[id]); if (!n) continue; if (n === want) { best = id; bestExact = true; break; }
    const sh = n.length < want.length ? n : want, lo = n.length < want.length ? want : n;
    if (sh.length >= 5 && sh.length / lo.length >= 0.35 && lo.indexOf(sh) >= 0) loose.push(id); }
  if (!bestExact) best = (loose.length === 1 ? loose[0] : null);
  _tsTeamIdByNameCache.set(key, { t: Date.now(), v: best });
  return best;
}
// 🔑 ID-QA: 농구 리그별 대회(TheSports competition_id) — 실제 운영 응답에서 확인된 값(이름으로 추정 금지).
//   NBA = Philadelphia 76ers 응답의 competition_id, KBL = Suwon KT 응답의 competition_id.
const BSK_LEAGUE_COMP = { nba: '49vjxm8xt4q6odg', kbl: '9d23xmv1t4mg8ny' };
// 🔑 ID-QA: 팀명 → TheSports 팀 '후보 전체'를 실제 경기(diary results)의 home/away ID에서 복원.
//   이름만으로 단일 확정하지 않는다. 각 후보에 등장한 competition_id 집합과 '그 팀이 실제 출전한 경기 ID(side)'를 함께 반환.
//   compFilter(대회 ID)를 주면 그 리그에서 실제로 뛴 팀만 남긴다 → 'Phoenix'가 NBA 필터에서 San-en NeoPhoenix로 오매칭되지 않음.
async function tsResolveTeamCandidates(sport, wantName, baseDate, compFilter) {
  const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const want = norm(wantName); if (!want) return [];
  const path = '/' + _tsSportPath(sport) + '/match/diary';
  const base = Date.parse(baseDate + 'T12:00:00Z');
  const ymdOf = off => new Date(base - off * 864e5).toISOString().slice(0, 10).replace(/-/g, '');
  const offsets = []; for (let o = -14; o <= 7; o++) offsets.push(o);
  const names = {}, teamComps = {}, teamMatch = {};
  try {
    const BATCH = 11;
    for (let s = 0; s < offsets.length; s += BATCH) {
      const chunk = offsets.slice(s, s + BATCH);
      const ds = await Promise.all(chunk.map(o => tsFetch(path, { date: ymdOf(o) }, 3600e3, 8000).catch(() => null)));
      ds.forEach(d => {
        if (!d) return;
        const ex = d.results_extra || {};
        (ex.team || []).forEach(t => { if (t && t.id && t.name) names[t.id] = t.name; });
        (d.results || []).forEach(m => {
          const cid = m.competition_id || '', sid = m.season_id || '';
          [[m.home_team_id, 'home'], [m.away_team_id, 'away']].forEach(([tid, side]) => {
            if (!tid) return;
            (teamComps[tid] = teamComps[tid] || new Set()).add(cid);
            // 가장 최근(=offset 작은, 먼저 만나는) 경기를 그 팀의 대표 경기로 보존
            if (!teamMatch[tid]) teamMatch[tid] = { matchId: m.id, side, compId: cid, seasonId: sid };
          });
        });
      });
    }
  } catch (e) { }
  const cand = [];
  for (const id in names) {
    const n = norm(names[id]); if (!n) continue;
    const exact = n === want;
    const partial = exact || n.indexOf(want) >= 0 || want.indexOf(n) >= 0;
    if (!partial) continue;
    const comps = Array.from(teamComps[id] || []);
    if (compFilter && !comps.includes(compFilter)) continue;   // 요청 리그에서 실제 출전한 팀만
    const tm = teamMatch[id] || {};
    cand.push({ id, name: names[id], exact, comps, matchId: tm.matchId || null, side: tm.side || null, compId: tm.compId || null, seasonId: tm.seasonId || null });
  }
  cand.sort((a, b) => (b.exact ? 1 : 0) - (a.exact ? 1 : 0));   // 정확 일치 우선
  return cand;
}
// ⚽ TheSports 전용: 팀의 '직전 종료 경기 라인업(선발+벤치)' — diary로 최근 종료 경기 tsid를 찾아 tsFootLineup으로 라인업 추출.
//    API-Sports 미사용. 선수단 패키지 권한이 없을 때 선수단 탭 폴백에 사용(실제 출전 선수).
const _tsSquadCache = new Map();
async function tsFbTeamLastLineup(teamId, baseDate) {
  teamId = String(teamId);
  const ck = teamId + '|' + baseDate;
  const hit = _tsSquadCache.get(ck); if (hit && Date.now() - hit.t < 6 * 3600e3) return hit.v;
  const ymdOf = i => new Date(Date.parse(baseDate + 'T12:00:00Z') - i * 864e5).toISOString().slice(0, 10).replace(/-/g, '');
  const MAX_DAYS = 160, BATCH = 12;
  let found = null, teamNames = {};
  try {
    for (let start = 0; start < MAX_DAYS && !found; start += BATCH) {
      const days = []; for (let i = start; i < Math.min(start + BATCH, MAX_DAYS); i++) days.push(ymdOf(i));
      const ds = await Promise.all(days.map(ymd => tsFetch('/football/match/diary', { date: ymd }, 6 * 3600e3, 8000).catch(() => null)));
      ds.forEach(d => {
        if (!d) return;
        ((d.results_extra && d.results_extra.team) || []).forEach(t => { teamNames[t.id] = t.name; });
        (d.results || []).forEach(m => {
          if (!(String(m.home_team_id) === teamId || String(m.away_team_id) === teamId)) return;
          if (Number(m.status_id) !== 8) return;   // 8=FT(정상 종료)만
          const mt = Number(m.match_time) || 0;
          if (!found || mt > found.mt) found = { id: m.id, mt, isHome: String(m.home_team_id) === teamId, homeTid: m.home_team_id, awayTid: m.away_team_id };
        });
      });
    }
  } catch (e) { }
  if (!found) { _tsSquadCache.set(ck, { t: Date.now(), v: null }); return null; }
  const lu = await tsFootLineup(found.id).catch(() => null);
  const side = lu && lu.teams ? (found.isHome ? lu.teams[0] : lu.teams[1]) : null;
  if (!side || !(side.startXI || []).length) { _tsSquadCache.set(ck, { t: Date.now(), v: null }); return null; }
  const oppTid = found.isHome ? found.awayTid : found.homeTid;
  const v = {
    formation: side.formation || '', coach: side.coach || '',
    startXI: side.startXI || [], subs: side.subs || [],
    lastDate: found.mt ? new Date(found.mt * 1000).toISOString() : '',
    lastOpp: teamNames[oppTid] || ''
  };
  _tsSquadCache.set(ck, { t: Date.now(), v });
  return v;
}
// ③ 직전 경기 선발(참고용) — 팀의 가장 최근 종료 경기에서 그 팀의 선발을 가져온다. 당시 날짜·상대 포함.
async function lastMatchLineup(teamId) {
  try {
    const fj = await asRaw('football', `/fixtures?team=${teamId}&last=1&timezone=Asia/Seoul`, 2 * 3600e3);
    const fx = (fj.response || [])[0]; if (!fx) return null;
    const fid = fx.fixture.id;
    const iAmHome = fx.teams.home && fx.teams.home.id === teamId;
    const opp = iAmHome ? (fx.teams.away && fx.teams.away.name) : (fx.teams.home && fx.teams.home.name);
    const lj = await asRaw('football', `/fixtures/lineups?fixture=${fid}`, 24 * 3600e3);
    const block = (lj.response || []).find(b => b.team && b.team.id === teamId);
    if (!block || !(block.startXI || []).length) return null;
    const mkP = x => ({ id: x.player && x.player.id, name: (x.player && x.player.name) || '', number: (x.player && x.player.number != null) ? x.player.number : '', pos: (x.player && x.player.pos) || '', grid: (x.player && x.player.grid) || '', photo: (x.player && x.player.id) ? ('https://media.api-sports.io/football/players/' + x.player.id + '.png') : '' });
    return {
      team: (block.team && block.team.name) || '', logo: (block.team && block.team.logo) || '',
      formation: block.formation || '', coach: (block.coach && block.coach.name) || '',
      startXI: (block.startXI || []).map(mkP), subs: (block.substitutes || []).map(mkP),
      lastDate: (fx.fixture && fx.fixture.date) || null, lastOpp: opp || ''
    };
  } catch (e) { return null; }
}
app.get('/api/football/lineup', async (req, res) => {
  const home = req.query.home, away = req.query.away, debug = req.query.debug;
  const date = req.query.date || new Date().toISOString().slice(0, 10);
  const fixtureId = req.query.fixture;
  const wantRaw = req.query.raw === '1';
  // ⭐ 더스포츠 경기(id 'ts' 접두): 경기 id로 라인업 직접 조회
  if (/^ts/.test(String(fixtureId || ''))) {
    if (!TS_ON) return res.json({ teams: [] });
    try {
      const tsid = String(fixtureId).replace(/^ts/, '');
      const lr = await tsFootLineup(tsid, wantRaw);
      if (!lr.teams) return res.json({ teams: [], note: 'no-lineup', src: 'thesports-id', kind: 'confirmed', debug: wantRaw ? lr.debug : undefined });
      lr.teams[0].team = home || lr.teams[0].team; lr.teams[1].team = away || lr.teams[1].team;
      return res.json({ teams: lr.teams, src: 'thesports-id', kind: 'confirmed', debug: wantRaw ? lr.debug : undefined });
    } catch (e) { return res.json({ teams: [], error: String(e.message || e) }); }
  }
  // 1) ⭐ 라인업 우선순위: ① TheSports(계약 메인·중상급 커버) → ② API-Football 확정 → ③ 직전 경기(참고용)
  if (fixtureId && APISPORTS_KEY) {
    // ① TheSports 라인업 — ts 경기면 tsid 전달받아 메인 소스로 먼저 시도
    const tsid2 = req.query.tsid ? String(req.query.tsid).replace(/^ts/, '') : '';
    if (tsid2 && TS_ON) {
      try {
        const lr = await tsFootLineup(tsid2, wantRaw);
        if (lr.teams && ((lr.teams[0].startXI || []).length || (lr.teams[1].startXI || []).length)) {
          lr.teams[0].team = home || lr.teams[0].team; lr.teams[1].team = away || lr.teams[1].team;
          return res.json({ teams: lr.teams, src: 'thesports', kind: 'confirmed', debug: wantRaw ? lr.debug : undefined });
        }
        if (wantRaw) return res.json({ teams: [], note: 'ts-no-lineup', debug: lr.debug });
      } catch (e) {}
    }
    // ② API-Football 확정 라인업 (TheSports가 해당 경기를 커버 안 할 때 보완)
    try {
      const j = await asRaw('football', `/fixtures/lineups?fixture=${encodeURIComponent(fixtureId)}`, 45000);
      const arr = j.response || [];
      if (arr.length >= 2 && (arr[0].startXI || []).length) {
        const mkP = x => ({ id: x.player && x.player.id, name: (x.player && x.player.name) || '', number: (x.player && x.player.number != null) ? x.player.number : '', pos: (x.player && x.player.pos) || '', grid: (x.player && x.player.grid) || '', photo: (x.player && x.player.id) ? ('https://media.api-sports.io/football/players/' + x.player.id + '.png') : '' });
        const mkT = a => ({ team: (a.team && a.team.name) || '', logo: (a.team && a.team.logo) || '', formation: a.formation || '', coach: (a.coach && a.coach.name) || '', startXI: (a.startXI || []).map(mkP), subs: (a.substitutes || []).map(mkP) });
        return res.json({ teams: [mkT(arr[0]), mkT(arr[1])], src: 'apifootball', kind: 'confirmed' });
      }
    } catch (e) {}
    // ③ 확정 라인업이 아직 없을 때 — 직전 경기 선발(참고용). homeId/awayId 있을 때만. '예상'/'확정'으로 둔갑시키지 않음.
    const hId = parseInt(req.query.homeId, 10), aId = parseInt(req.query.awayId, 10);
    if (hId && aId) {
      try {
        const side = await lastMatchLineup(hId), side2 = await lastMatchLineup(aId);
        if ((side && side.startXI.length) || (side2 && side2.startXI.length)) {
          const nmH = home || (side && side.team) || '', nmA = away || (side2 && side2.team) || '';
          return res.json({ kind: 'last', src: 'apifootball-last', teams: [
            side ? Object.assign({ team: nmH }, side) : { team: nmH, startXI: [], subs: [] },
            side2 ? Object.assign({ team: nmA }, side2) : { team: nmA, startXI: [], subs: [] }
          ] });
        }
      } catch (e) {}
    }
  }
  // 2) TheSports 폴백 (구독 시)
  if (!TS_ON) return res.json({ teams: [] });
  const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const nh = norm(home), na = norm(away);
  const fit = (a, b) => a && b && (a.includes(b) || b.includes(a));
  try {
    // 1) TheSports 경기 찾기 (당일·전날·다음날)
    const prev = new Date(Date.parse(date + 'T12:00:00Z') - 864e5).toISOString().slice(0, 10);
    const next = new Date(Date.parse(date + 'T12:00:00Z') + 864e5).toISOString().slice(0, 10);
    let match = null, swap = false, diag = [];
    for (const dt of [date, prev, next]) {
      const games = await tsFootballGames(dt).catch(e => { diag.push({ dt, err: String(e.message || e) }); return []; });
      diag.push({ dt, count: games.length, sample: games.slice(0, 8).map(g => ({ home: g.home, away: g.away, league: g.league })) });
      match = games.find(g => fit(norm(g.home), nh) && fit(norm(g.away), na));
      if (match) break;
      const sw = games.find(g => fit(norm(g.home), na) && fit(norm(g.away), nh));
      if (sw) { match = sw; swap = true; break; }
    }
    if (!match) return res.json({ teams: [], reason: 'no-match', diag: debug ? diag : undefined });
    // 2) 라인업
    const lu = await tsFetch('/football/match/lineup', { uuid: match.id }, 8000).catch(() => null);
    if (debug) return res.json({ matchId: match.id, home: match.home, away: match.away, raw: lu });
    const r = (lu && lu.results) ? lu.results : (lu || {});
    const homeArr = (r.lineup && r.lineup.home) || r.home || r.home_players || [];
    const awayArr = (r.lineup && r.lineup.away) || r.away || r.away_players || [];
    const hForm = r.home_formation || r.homeFormation || (r.home && r.home.formation) || '';
    const aForm = r.away_formation || r.awayFormation || (r.away && r.away.formation) || '';
    const isStarter = p => p.first === 1 || p.first === true || p.first === '1' || p.type === 1 || p.on_bench === 0;
    const build = async arr => {
      if (!Array.isArray(arr)) return { xi: [], subs: [] };
      const mk = async p => {
        const pid = p.id || p.player_id || p.uuid;
        const info = await tsFbPlayer(pid);
        return { id: pid, name: p.name || info.name || '', number: (p.shirt_number != null ? p.shirt_number : (p.number != null ? p.number : '')), pos: p.position || p.pos || '', grid: '', photo: p.logo || info.logo || '' };
      };
      const st = arr.filter(isStarter), sb = arr.filter(p => !isStarter(p));
      return { xi: await Promise.all(st.slice(0, 11).map(mk)), subs: await Promise.all(sb.slice(0, 12).map(mk)) };
    };
    const H = await build(homeArr), A = await build(awayArr);
    const t1 = { team: match.home, logo: match.homeLogo, formation: hForm, coach: (r.home_coach && r.home_coach.name) || '', startXI: H.xi, subs: H.subs, xyValid: tsFbXYValid(H.xi) };
    const t2 = { team: match.away, logo: match.awayLogo, formation: aForm, coach: (r.away_coach && r.away_coach.name) || '', startXI: A.xi, subs: A.subs, xyValid: tsFbXYValid(A.xi) };
    res.json({ teams: [t1, t2], src: 'thesports', swap });
  } catch (e) { res.json({ teams: [], error: String(e.message || e) }); }
});
// ⚽ 축구 경기 흐름/이벤트 (더스포츠 경기) — detail_live 1회에서 해당 경기 tlive 추출
app.get('/api/football/live', async (req, res) => {
  const raw = String(req.query.id || '');
  if (!/^ts/.test(raw)) return res.json({ note: 'not-thesports', events: [] });
  const id = raw.replace(/^ts/, '');
  try {
    const lv = await tsFetch('/football/match/detail_live', {}, 5000).catch(() => null);
    const list = (lv && lv.results) || [];
    // detail_live(진행 경기)에 없으면 종료 경기 → live/history로 폴백(조기 return 금지: 종료 경기 이벤트가 안 나오던 버그 수정).
    const item = list.find(x => x && String(x.id || (x.score && x.score[0])) === String(id)) || null;
    // 🥅 구조화 이벤트 우선: TheSports incidents(선수명 포함) — 골·카드·교체. 종료 경기는 live/history(uuid) 폴백.
    let inc = item && item.incidents;
    if (!inc || !inc.length) {
      const h = await tsFetch('/football/match/live/history', { uuid: id }, 300000, 9000).catch(() => null);
      const R = h && h.results; inc = (R && (R.incidents || (R.detail && R.detail.incidents))) || inc || null;
    }
    if (inc && inc.length) {
      // TheSports 축구 incident type: 1=골, 8=페널티골, 17=자책골, 3=옐로, 4=레드, 15=경고누적퇴장, 9=교체
      const KIND = { 1: 'goal', 8: 'goal', 17: 'goal', 3: 'card', 4: 'card', 15: 'card', 9: 'sub' };
      const structured = [];
      inc.forEach(ic => {
        const k = KIND[ic.type]; if (!k) return;
        const team = ic.position === 1 ? 'home' : (ic.position === 2 ? 'away' : '');
        // ⚽ 추가시간: TheSports time은 추가시간이 포함된 총 경과분(예: 90+10 이벤트 → time=100, add_time=10).
        //   화면은 '기준분+추가'(90+10)로 표기해야 하므로 base = time - add_time. 추가 없으면 그대로. (90 고정 아님: 45+/105+/120+도 자연 처리)
        const _addT = ic.add_time ? Number(ic.add_time) : 0;
        const e = { minute: (ic.time != null ? (_addT ? Math.max(Number(ic.time) - _addT, 0) : Number(ic.time)) : null), extra: _addT, team, kind: k };
        if (k === 'goal') { e.player = ic.player_name || ''; e.assist = ic.assist1_name || ''; e.hs = (ic.home_score != null ? ic.home_score : null); e.as = (ic.away_score != null ? ic.away_score : null); e.own = (ic.type === 17); e.pen = (ic.type === 8); }
        else if (k === 'sub') { e.inName = ic.in_player_name || ''; e.outName = ic.out_player_name || ''; }
        else if (k === 'card') { e.player = ic.player_name || ''; e.card = (ic.type === 3 ? 'yellow' : (ic.type === 15 ? 'yellowred' : 'red')); }
        structured.push(e);
      });
      structured.sort((a, b) => ((a.minute || 0) + (a.extra || 0) / 100) - ((b.minute || 0) + (b.extra || 0) / 100));
      if (structured.length) return res.json({ found: true, structured: true, events: structured });
    }
    // 폴백: tlive(플레이바이플레이) 텍스트 — 진행 경기(detail_live item)에만 존재. 종료 경기(item 없음)는 이벤트 없음으로 정직 반환.
    if (!item) return res.json({ found: false, events: [] });
    let lines = []; const tl = item.tlive;
    if (Array.isArray(tl) && tl.length) lines = Array.isArray(tl[0]) ? tl[0] : tl;
    const evs = [];
    lines.forEach(L => {
      if (Array.isArray(L)) {
        const txt = L[5] || L[4] || '';
        evs.push({ minute: (typeof L[1] === 'number' ? L[1] : (String(L[1] || '').match(/\d+/) || [''])[0]), team: +L[2] || 0, text: String(txt), type: L[0] });
      } else if (L && typeof L === 'object') {
        evs.push({ minute: L.minute != null ? L.minute : (L.time || ''), team: (L.position || L.team || 0), text: L.text || L.detail || '', type: L.type });
      }
    });
    res.json({ found: true, structured: false, events: evs.slice(-120).reverse() });
  } catch (e) { res.json({ error: String(e.message || e), events: [] }); }
});

// ⚽ 축구 상대전적(H2H) + 최근 10경기 — API-Football (팀 ID 기준)
//    프론트 이벤트의 homeId/awayId 를 그대로 넘겨받아 조회한다.
function fbFixRow(fx, myId) {
  // 내 팀 관점의 승/무/패 + 상대/스코어
  const t = fx.teams || {}, g = fx.goals || {};
  const iAmHome = t.home && t.home.id === myId;
  const my = iAmHome ? g.home : g.away;
  const op = iAmHome ? g.away : g.home;
  const opName = iAmHome ? (t.away && t.away.name) : (t.home && t.home.name);
  const win = my != null && op != null && my > op;
  const draw = my != null && op != null && my === op;
  return {
    date: (fx.fixture && fx.fixture.date) || null,
    win, draw,
    opp: opName || '',
    ts: my != null ? my : '-',
    os: op != null ? op : '-',
    league: (fx.league && fx.league.name) || ''
  };
}
async function fbTeamRecent(teamId) {
  try {
    const j = await asRaw('football', `/fixtures?team=${teamId}&last=10&timezone=Asia/Seoul`, 6 * 3600 * 1000);
    const list = (j.response || []).filter(fx => {
      const s = fx.fixture && fx.fixture.status && fx.fixture.status.short;
      return ['FT', 'AET', 'PEN'].includes(s);   // 종료 경기만
    });
    return list.map(fx => fbFixRow(fx, teamId)).reverse().slice(0, 10);
  } catch { return []; }
}
async function fbH2H(homeId, awayId) {
  try {
    const j = await asRaw('football', `/fixtures/headtohead?h2h=${homeId}-${awayId}&last=10&timezone=Asia/Seoul`, 6 * 3600 * 1000);
    const list = (j.response || []).filter(fx => {
      const s = fx.fixture && fx.fixture.status && fx.fixture.status.short;
      return ['FT', 'AET', 'PEN'].includes(s);
    });
    return list.map(fx => {
      const t = fx.teams || {}, g = fx.goals || {};
      return {
        date: (fx.fixture && fx.fixture.date) || null,
        hId: (t.home && t.home.id) != null ? t.home.id : null, aId: (t.away && t.away.id) != null ? t.away.id : null,
        hName: (t.home && t.home.name) || '', aName: (t.away && t.away.name) || '',
        hs: g.home != null ? g.home : '-', as: g.away != null ? g.away : '-'
      };
    }).reverse().slice(0, 10);
  } catch { return []; }
}
app.get('/api/football/info', async (req, res) => {
  const homeId = parseInt(req.query.home, 10), awayId = parseInt(req.query.away, 10);
  if (!homeId || !awayId) return res.json({ found: false });
  try {
    const [rh, ra, h2h] = await Promise.all([
      fbTeamRecent(homeId), fbTeamRecent(awayId), fbH2H(homeId, awayId)
    ]);
    const found = rh.length || ra.length || h2h.length;
    res.json({ found: !!found, recent: { home: rh, away: ra }, h2h });
  } catch (e) { res.json({ found: false, error: String(e.message || e) }); }
});

// 🔗 TheSports 경기 → API-Football fixture/team id 매핑 (팀명+날짜).
//    TheSports에서 스코어를 받는 주요리그 경기에 대해 평점·상세통계·H2H(API-Football)를 붙이기 위한 해결자.
//    결과는 영속 캐시(경기 id는 고정). 이름만 비슷한 다른 경기를 연결하지 않도록 양 팀 모두 일치해야 함.
const _fixMapCache = new Map();  // key: home|away|date → {fixtureId, homeId, awayId, league} | {found:false}
async function resolveApiFixture(home, away, date) {
  const key = String(home).toLowerCase() + '|' + String(away).toLowerCase() + '|' + date;
  const hit = _fixMapCache.get(key);
  if (hit && (hit.found || Date.now() - hit.t < 6 * 3600e3)) return hit;
  const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const nh = norm(home), na = norm(away), fit = (a, b) => a && b && (a.includes(b) || b.includes(a));
  // 당일·전후 1일(타임존 경계) 조회
  const days = [date,
    new Date(Date.parse(date + 'T12:00:00Z') - 864e5).toISOString().slice(0, 10),
    new Date(Date.parse(date + 'T12:00:00Z') + 864e5).toISOString().slice(0, 10)];
  for (const d of days) {
    const jj = await asRaw('football', `/fixtures?date=${d}&timezone=Asia/Seoul`, 6 * 3600e3).catch(() => null);
    const list = (jj && jj.response) || [];
    let fx = list.find(f => fit(norm(f.teams.home.name), nh) && fit(norm(f.teams.away.name), na));
    let swap = false;
    if (!fx) { fx = list.find(f => fit(norm(f.teams.home.name), na) && fit(norm(f.teams.away.name), nh)); if (fx) swap = true; }
    if (fx) {
      const val = { found: true, t: Date.now(), fixtureId: fx.fixture.id,
        homeId: swap ? fx.teams.away.id : fx.teams.home.id, awayId: swap ? fx.teams.home.id : fx.teams.away.id,
        league: fx.league && fx.league.name, swap };
      _fixMapCache.set(key, val); return val;
    }
  }
  const miss = { found: false, t: Date.now() };
  _fixMapCache.set(key, miss); return miss;
}
app.get('/api/football/fixmap', async (req, res) => {
  if (!APISPORTS_KEY) return res.json({ needKey: true, found: false });
  const { home, away } = req.query, date = req.query.date || new Date().toISOString().slice(0, 10);
  if (!home || !away) return res.status(400).json({ error: 'need home & away' });
  try { res.json(await resolveApiFixture(home, away, date)); }
  catch (e) { res.json({ found: false, error: String(e.message || e) }); }
});
// 🔎 진단: 특정 경기(팀명+날짜)의 API-Sports fixture id + 라인업/통계 실제 응답 확인
app.get('/api/asports/probe', async (req, res) => {
  const { home, away } = req.query, date = req.query.date || new Date().toISOString().slice(0, 10);
  const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const nh = norm(home), na = norm(away), fit = (a, b) => a && b && (a.includes(b) || b.includes(a));
  try {
    const jj = await asRaw('football', `/fixtures?date=${date}&timezone=Asia/Seoul`, 15000);
    const list = jj.response || [];
    const fx = list.find(f => fit(norm(f.teams.home.name), nh) && fit(norm(f.teams.away.name), na))
            || list.find(f => fit(norm(f.teams.home.name), na) && fit(norm(f.teams.away.name), nh));
    if (!fx) return res.json({ found: false, dayCount: list.length, sample: list.slice(0, 6).map(f => ({ h: f.teams.home.name, a: f.teams.away.name, lg: f.league.name })) });
    const id = fx.fixture.id;
    const [lu, st] = await Promise.all([
      asRaw('football', `/fixtures/lineups?fixture=${id}`, 12000).catch(e => ({ error: String(e.message || e) })),
      asRaw('football', `/fixtures/statistics?fixture=${id}`, 12000).catch(e => ({ error: String(e.message || e) }))
    ]);
    const l0 = (lu.response || [])[0];
    res.json({
      found: true, fixtureId: id, league: fx.league.name, status: fx.fixture.status,
      lineups: { count: (lu.response || []).length, errors: lu.errors, sample: l0 ? { team: l0.team.name, formation: l0.formation, xi: (l0.startXI || []).length, subs: (l0.substitutes || []).length } : null },
      statistics: { count: (st.response || []).length, errors: st.errors, sample: (st.response || [])[0] ? (st.response[0].statistics || []).slice(0, 4) : null }
    });
  } catch (e) { res.json({ error: String(e.message || e) }); }
});
// ⚽ 축구 팀 경기 스탯 (점유율·슈팅·코너·파울 등) — API-Sports /fixtures/statistics
app.get('/api/asports/fbstats', async (req, res) => {
  if (!APISPORTS_KEY) return res.json({ needKey: true, teams: [] });
  const fixture = req.query.fixture;
  if (!fixture) return res.status(400).json({ error: 'need fixture' });
  try {
    const j = await asRaw('football', `/fixtures/statistics?fixture=${encodeURIComponent(fixture)}`, 30000);
    const teams = (j.response || []).map(t => ({
      team: t.team ? t.team.name : '', logo: t.team ? t.team.logo : '',
      stats: (t.statistics || []).map(s => ({ type: s.type, value: s.value }))
    }));
    res.json({ teams });
  } catch (e) { res.status(502).json({ error: String(e.message || e), teams: [] }); }
});

// ⚽ 경기별 선수 평점/기록 (API-Football /fixtures/players) — 01 '오늘의 주요선수' + 06 최근경기 평점용.
//    평점은 공급사 제공값만 사용(임의 계산 금지). 미제공 시 rating=null.
app.get('/api/football/fixplayers', async (req, res) => {
  if (!APISPORTS_KEY) return res.json({ needKey: true, players: [] });
  const fixture = req.query.fixture;
  if (!fixture) return res.status(400).json({ error: 'need fixture' });
  try {
    const j = await asRaw('football', `/fixtures/players?fixture=${encodeURIComponent(fixture)}`, 10 * 60 * 1000);
    const out = [];
    (j.response || []).forEach(teamBlock => {
      const teamName = (teamBlock.team && teamBlock.team.name) || '';
      const teamId = (teamBlock.team && teamBlock.team.id) || null;
      (teamBlock.players || []).forEach(p => {
        const st = (p.statistics || [])[0] || {};
        const games = st.games || {};
        const goals = st.goals || {};
        out.push({
          pid: (p.player && p.player.id) || null,
          name: (p.player && p.player.name) || '',
          photo: (p.player && p.player.photo) || ((p.player && p.player.id) ? ('https://media.api-sports.io/football/players/' + p.player.id + '.png') : ''),
          team: teamName, teamId,
          number: games.number != null ? games.number : '',
          pos: games.position || '',
          minutes: games.minutes != null ? games.minutes : null,
          rating: games.rating != null ? Number(games.rating) : null,  // 공급사 평점(없으면 null)
          goals: goals.total != null ? goals.total : 0,
          assists: goals.assists != null ? goals.assists : 0,
          captain: !!games.captain
        });
      });
    });
    res.json({ players: out });
  } catch (e) { res.status(502).json({ error: String(e.message || e), players: [] }); }
});
// ⚽ 09 팀 분석 — API-Football /teams/statistics(시간대별 득실·폼·경기수) + 다음일정 난이도(상대 순위·홈원정).
//    선제골 승률 등 per-fixture 이벤트 집계가 필요한 지표는 과도한 호출을 피하려 이 단계에선 미제공(사유 표시).
app.get('/api/football/teamanalysis', async (req, res) => {
  if (!APISPORTS_KEY) return res.json({ needKey: true });
  const teamId = req.query.team, leagueName = req.query.league || '';
  let season = req.query.season || '';
  if (!teamId) return res.status(400).json({ error: 'need team' });
  try {
    // 리그 ID 해석: ① 팀의 현재 리그에서 직접(가장 정확) → ② 이름 검색(국가 접두사 제거 폴백)
    let leagueId = null, dbg = {};
    try {
      const lj = await asRaw('football', `/leagues?team=${teamId}&current=true`, 86400e3);
      const arr = (lj && lj.response) || [];
      dbg.leaguesCount = arr.length; dbg.leaguesErr = lj && lj.errors;
      dbg.sample = arr.slice(0, 5).map(x => x.league && { id: x.league.id, name: x.league.name, type: x.league.type });
      const pick = arr.find(x => x.league && /league/i.test(x.league.type)) || arr[0];
      leagueId = pick && pick.league && pick.league.id;
    } catch (e) { dbg.ex = String(e.message || e); }
    if (!leagueId && leagueName) {
      leagueId = await asLeagueId('football', leagueName)
        || await asLeagueId('football', String(leagueName).replace(/^(english|spanish|italian|french|german|korean|japanese|portuguese|dutch|belgian|turkish|saudi|usa|american)\s+/i, ''));
      dbg.byName = leagueId;
    }
    if (!leagueId) return res.json({ found: false, note: 'league-unmapped', debug: req.query.debug ? dbg : undefined });
    if (!season) { const yr = new Date().getFullYear(); season = (new Date().getMonth() >= 6 ? yr : yr - 1); }  // 유럽 시즌: 하반기=당해
    const [stJ, nxJ, stdJ] = await Promise.all([
      asRaw('football', `/teams/statistics?team=${teamId}&league=${leagueId}&season=${season}`, 3600e3).catch(() => null),
      asRaw('football', `/fixtures?team=${teamId}&next=5&timezone=Asia/Seoul`, 1800e3).catch(() => null),
      asRaw('football', `/standings?league=${leagueId}&season=${season}`, 3600e3).catch(() => null)
    ]);
    const s = stJ && stJ.response;
    if (!s) return res.json({ found: false, note: 'no-stats', season });
    // 시간대별 득실(분 구간)
    const buckets = ['0-15', '16-30', '31-45', '46-60', '61-75', '76-90', '91-105', '106-120'];
    const gm = (s.goals && s.goals.for && s.goals.for.minute) || {};
    const ga = (s.goals && s.goals.against && s.goals.against.minute) || {};
    const byMinute = buckets.map(b => ({ b, f: (gm[b] && gm[b].total) || 0, a: (ga[b] && ga[b].total) || 0 })).filter(x => (gm[x.b] !== undefined || ga[x.b] !== undefined));
    // 순위맵(상대 난이도용)
    const stdRows = (() => {
      const g = (stdJ && stdJ.response && stdJ.response[0] && stdJ.response[0].league && stdJ.response[0].league.standings) || [];
      const flat = []; (Array.isArray(g) ? g : [g]).forEach(grp => (grp || []).forEach(r => flat.push(r)));
      return flat;
    })();
    const rankOf = id => { const r = stdRows.find(x => x.team && x.team.id === id); return r ? r.rank : null; };
    const totalTeams = stdRows.length || 20;
    const myRow = stdRows.find(x => x.team && String(x.team.id) === String(teamId));
    const next = ((nxJ && nxJ.response) || []).map(fx => {
      const home = fx.teams.home, away = fx.teams.away;
      const iAmHome = String(home.id) === String(teamId);
      const opp = iAmHome ? away : home;
      const oppRank = rankOf(opp.id);
      let diff = 'mid';
      if (oppRank != null) { const top = Math.ceil(totalTeams * 0.3), bot = Math.floor(totalTeams * 0.7); diff = oppRank <= top ? 'hard' : (oppRank > bot ? 'easy' : 'mid'); }
      if (!iAmHome && diff === 'easy') diff = 'mid'; else if (!iAmHome && diff === 'mid') diff = 'hard';  // 원정 가중
      return { date: fx.fixture.date, oppName: opp.name, oppLogo: opp.logo, oppRank, home: iAmHome, diff };
    });
    res.json({
      found: true, season, league: leagueName, teamId: Number(teamId),
      form: s.form || '', rank: myRow ? myRow.rank : null, points: myRow ? myRow.points : null,
      fixtures: s.fixtures || null, byMinute, next,
      cleanSheet: s.clean_sheet || null, failedToScore: s.failed_to_score || null,
      goalsForTotal: s.goals && s.goals.for && s.goals.for.total, goalsAgainstTotal: s.goals && s.goals.against && s.goals.against.total
    });
  } catch (e) { res.json({ found: false, error: String(e.message || e) }); }
});
// ⚽ TheSports 경기 분석(H2H·최근전적·득점분포·향후일정) — 경쟁사 H2H 화면 실데이터. match uuid 기반, 5분 캐시.
//    match 배열 포맷: [id, comp, status, time, neutral, [homeId,"",final,ht,red,corner,...], [awayId,...], odds[], [note,?,?], [seasonId,seasonName]]
app.get('/api/football/tsanalysis', async (req, res) => {
  let id = String(req.query.id || ''); if (!id) return res.status(400).json({ error: 'need id' });
  id = id.replace(/^ts(?=[a-z0-9]{10,})/, '');   // 프론트 g.id 접두사('ts') 제거 → 순수 TheSports uuid
  try {
    const r = await tsFetch('/football/match/analysis', { uuid: id }, 300000, 9000).catch(() => null);
    const R = r && r.results;
    if (!R || !R.info) return res.json({ found: false });
    const info = R.info;
    const homeId = (info[5] && info[5][0]) || '', awayId = (info[6] && info[6][0]) || '';
    function decM(a) {
      if (!a || !a.length) return null;
      const h = a[5] || [], aw = a[6] || [];
      return {
        id: a[0], comp: a[1], status: a[2], time: a[3],
        home: h[0], away: aw[0],
        hs: (h[2] != null ? h[2] : null), as: (aw[2] != null ? aw[2] : null),
        hht: (h[3] != null ? h[3] : null), aht: (aw[3] != null ? aw[3] : null),
        note: (a[8] && a[8][0]) || '', season: (a[9] && a[9][1]) || '', seasonId: (a[9] && a[9][0]) || ''
      };
    }
    const hist = R.history || {};
    const vs = (hist.vs || []).map(decM).filter(Boolean);
    const homeRec = (hist.home || []).map(decM).filter(Boolean);
    const awayRec = (hist.away || []).map(decM).filter(Boolean);
    const future = { home: ((R.future && R.future.home) || []).map(decM).filter(Boolean), away: ((R.future && R.future.away) || []).map(decM).filter(Boolean) };
    function form(list, teamId) {
      let w = 0, d = 0, l = 0, gf = 0, ga = 0, n = 0;
      // 종료 경기(status 8)만 집계 — 예정/진행(0:0 자리표시자)을 무승부로 넣지 않음.
      list.filter(m => m && (m.status == null || m.status === 8)).slice(0, 10).forEach(m => {
        const iAmHome = String(m.home) === String(teamId);
        const my = iAmHome ? m.hs : m.as, op = iAmHome ? m.as : m.hs;
        if (my == null || op == null) return; n++; gf += my; ga += op;
        if (my > op) w++; else if (my < op) l++; else d++;
      });
      return { w, d, l, gf, ga, n };
    }
    // 팀 이름/로고 해석 — vs·home·away·future 모든 경기의 상대팀 표시용
    const ids = [];
    [vs, homeRec, awayRec, future.home, future.away].forEach(a => (a || []).forEach(m => { ids.push(m.home); ids.push(m.away); }));
    const nm = await tsNames(ids);
    const attach = m => { const H = nm[m.home] || {}, A = nm[m.away] || {}; m.hName = H.name || ''; m.aName = A.name || ''; m.hLogo = H.logo || ''; m.aLogo = A.logo || ''; return m; };
    vs.forEach(attach); homeRec.forEach(attach); awayRec.forEach(attach); future.home.forEach(attach); future.away.forEach(attach);
    // 한국어 팀명(있으면)
    const KL = (TS_LANG['football'] || { team: {} }).team || {};
    const attachKo = m => { if (KL[m.home]) m.hKo = KL[m.home]; if (KL[m.away]) m.aKo = KL[m.away]; return m; };
    vs.forEach(attachKo); homeRec.forEach(attachKo); awayRec.forEach(attachKo); future.home.forEach(attachKo); future.away.forEach(attachKo);
    // 대회명 해석(있을 때만) — 경기행에 시즌 대신 대회명을 노출. comp id→name. 해석 실패 시 compNm 미설정(프론트가 시즌 폴백).
    try {
      const cidx = await _fbLoadCompIdx();
      const KLc = (TS_LANG['football'] || { comp: {} }).comp || {};
      const attachComp = m => { if (!m || !m.comp) return m; const c = cidx.byId && cidx.byId.get(m.comp); if (c && c.name) m.compNm = c.name; if (KLc[m.comp]) m.compKo = KLc[m.comp]; return m; };
      vs.forEach(attachComp); homeRec.forEach(attachComp); awayRec.forEach(attachComp); future.home.forEach(attachComp); future.away.forEach(attachComp);
    } catch (e) {}
    res.json({
      found: true, homeId, awayId, goalDist: R.goal_distribution || null,
      vs, homeRecent: homeRec, awayRecent: awayRec, future,
      homeForm: form(homeRec, homeId), awayForm: form(awayRec, awayId)
    });
  } catch (e) { res.json({ found: false, error: String((e && e.message) || e) }); }
});
// ⚽ TheSports 팀 정보 캐시(이름·로고·국가·시장가치·창단·스쿼드수) — 순위표/팀상세 이름 해석에 재사용
const _tsTeamCache = new Map();
async function tsFootTeam(id) {
  if (!id) return null;
  if (_tsTeamCache.has(id)) return _tsTeamCache.get(id);
  let out = null;
  try {
    const r = await tsFetch('/football/team/additional/list', { uuid: id }, 86400000, 9000).catch(() => null);
    const t = r && r.results && r.results[0];
    if (t) out = { id: t.id, name: t.name || t.short_name || '', logo: t.logo || '', countryLogo: t.country_logo || '', countryId: t.country_id || '', national: t.national || 0, foundation: t.foundation_time || 0, marketValue: t.market_value || 0, marketCur: t.market_value_currency || '', totalPlayers: t.total_players || 0, foreignPlayers: t.foreign_players || 0, coachId: t.coach_id || '', venueId: t.venue_id || '' };
  } catch (e) {}
  _tsTeamCache.set(id, out);
  return out;
}
// ⚽ 감독(coach/list)·경기장(venue/list) — TheSports 인증 경로. 24h 캐시. (squad/list·player/additional 는 플랜 미인증)
const _tsCoachCache = new Map(), _tsVenueCache = new Map();
async function tsCoach(id) {
  if (!id) return null; if (_tsCoachCache.has(id)) return _tsCoachCache.get(id);
  let out = null;
  try { const r = await tsFetch('/football/coach/list', { uuid: id }, 86400000, 9000).catch(() => null); const c = r && r.results && r.results[0];
    if (c) out = { id: c.id, name: c.name || c.short_name || '', logo: c.logo || '', nationality: c.nationality || '', countryId: c.country_id || '', formation: c.preferred_formation || '', age: c.age || null }; } catch (e) {}
  _tsCoachCache.set(id, out); return out;
}
async function tsVenue(id) {
  if (!id) return null; if (_tsVenueCache.has(id)) return _tsVenueCache.get(id);
  let out = null;
  try { const r = await tsFetch('/football/venue/list', { uuid: id }, 86400000, 9000).catch(() => null); const v = r && r.results && r.results[0];
    if (v) out = { id: v.id, name: v.name || '', capacity: (v.capacity != null ? v.capacity : null), city: v.city || '', country: v.country || '' }; } catch (e) {}
  _tsVenueCache.set(id, out); return out;
}
// 국가 uuid → 국가명 (TheSports country/list, 24h 캐시)
const _tsCountryMap = { t: 0, m: new Map() };
async function _tsCountryName(cid) {
  if (!cid) return '';
  if (!_tsCountryMap.m.size || Date.now() - _tsCountryMap.t > 24 * 3600e3) {
    try {
      const r = await tsFetch('/football/country/list', {}, 24 * 3600e3, 12000).catch(() => null);
      const arr = (r && r.results) || [];
      if (arr.length) { const m = new Map(); arr.forEach(c => { if (c && c.id) m.set(c.id, c.name || ''); }); _tsCountryMap.m = m; _tsCountryMap.t = Date.now(); }
    } catch (e) {}
  }
  return _tsCountryMap.m.get(cid) || '';
}
async function tsNames(ids) {
  const uniq = [...new Set(ids.filter(Boolean))];
  const map = {};
  // 과도한 동시호출 방지: 8개씩 끊어서
  for (let i = 0; i < uniq.length; i += 8) {
    const chunk = uniq.slice(i, i + 8);
    const got = await Promise.all(chunk.map(tsFootTeam));
    got.forEach((t, k) => { if (t) map[chunk[k]] = t; });
  }
  return map;
}
// ⚽ 순위표(TheSports season table) — match uuid → season → table → 팀명 해석. 10분 캐시.
// ⭐ v666 고급데이터: 시즌 누적 통계(공급사 안내 정식 경로).
//   축구: /football/season/recent/player/stat · /football/season/recent/team/stat (uuid=시즌 id)
//   농구: /basketball/season/recent/player/stats · /basketball/season/recent/team/stats (uuid=시즌 id)
//   미제공 값은 null(0으로 채우지 않음). 30분 캐시.
const _n0 = v => (v == null || v === '' || isNaN(Number(v))) ? null : Number(v);
async function _fbSeasonId(seasonQ, matchId) {
  if (seasonQ) return { id: seasonQ, name: '' };
  if (!matchId) return { id: '', name: '' };
  const a = await tsFetch('/football/match/analysis', { uuid: matchId }, 300000, 9000).catch(() => null);
  const info = a && a.results && a.results.info;
  return { id: (info && info[9] && info[9][0]) || '', name: (info && info[9] && info[9][1]) || '' };
}
function _fbSeasonPlayer(x) {
  const p = x.player || {}, t = x.team || {}; const rt = _n0(x.rating);
  return {
    id: p.id || '', name: p.name || '', photo: p.logo || '', pos: p.position || '', nat: p.nationality || '',
    teamId: t.id || '', team: t.name || '', teamLogo: t.logo || '',
    // v672: 원본 matches=명단 포함 경기, court=실제 출전, first=선발 (홀란: 12/12/12, 케파: 명단 11·출전 20분) → '출전'은 court
    matches: (x.court != null ? _n0(x.court) : _n0(x.matches)), squadMatches: _n0(x.matches), starts: _n0(x.first), minutes: _n0(x.minutes_played),
    goals: _n0(x.goals), assists: _n0(x.assists), penalty: _n0(x.penalty),
    shots: _n0(x.shots), sot: _n0(x.shots_on_target), keyPasses: _n0(x.key_passes), bigChances: _n0(x.big_chance_created),
    passes: _n0(x.passes), passesAcc: _n0(x.passes_accuracy), tackles: _n0(x.tackles), interceptions: _n0(x.interceptions),
    saves: _n0(x.saves), yc: _n0(x.yellow_cards), rc: _n0(x.red_cards),
    rating: (function () { if (!rt || rt <= 0) return null; const v = Math.round((rt > 100 ? rt / 1000 : rt) * 100) / 100; return (v >= 1 && v <= 10) ? v : null; })()   // 공급값 ×1000(9090=9.09). 10점 척도 밖(예: 케파 원본 570→0.57)은 표시하지 않음
  };
}
function _fbSeasonTeam(x) {
  const t = x.team || {};
  return {
    id: t.id || '', name: t.name || '', logo: t.logo || '', matches: _n0(x.matches),
    goals: _n0(x.goals), ga: _n0(x.goals_against), assists: _n0(x.assists), poss: _n0(x.ball_possession),
    shots: _n0(x.shots), sot: _n0(x.shots_on_target), bigChances: _n0(x.big_chance_created), corners: _n0(x.corner_kicks),
    passes: _n0(x.passes), passesAcc: _n0(x.passes_accuracy), tackles: _n0(x.tackles), interceptions: _n0(x.interceptions),
    saves: _n0(x.saves), fouls: _n0(x.fouls), yc: _n0(x.yellow_cards), rc: _n0(x.red_cards)
  };
}
app.get('/api/football/seasonstats', async (req, res) => {
  const mid = String(req.query.id || '').replace(/^ts(?=[a-z0-9]{10,})/, '');
  try {
    const sea = await _fbSeasonId(String(req.query.season || ''), mid);
    if (!sea.id) return res.json({ found: false, reason: 'no-season' });
    const [pr, tr] = await Promise.all([
      tsFetch('/football/season/recent/player/stat', { uuid: sea.id }, 1800e3, 12000).catch(() => null),
      tsFetch('/football/season/recent/team/stat', { uuid: sea.id }, 1800e3, 12000).catch(() => null)
    ]);
    const players = ((pr && Array.isArray(pr.results)) ? pr.results : []).map(_fbSeasonPlayer).filter(p => p.id && p.name);
    const teams = ((tr && Array.isArray(tr.results)) ? tr.results : []).map(_fbSeasonTeam).filter(t => t.id);
    const team = String(req.query.team || '');
    // v669: 실제 0 vs 미제공 구분 — 공급사는 미제공 항목도 0으로 보냄. '리그 전체 0'이 아니라 행(팀·선수)마다 근거로 판정.
    //   팀: 경기≥1인데 슈팅·패스·태클·인터셉트·파울·점유율이 0 = 경기를 했다면 0일 수 없음 → 미제공(null).
    //       코너·선방·결정적기회는 경기≥3에서 0이면 미제공. 도움은 득점≥3인데 0이면 미제공. 득점·실점·카드는 0이어도 실제값 유지.
    //   선수: 출전 90분 이상인데 패스 0 = 세부기록 미제공 → 세부 항목 null. 평점 0 = 미제공. 소속팀 도움이 미제공이면 선수 도움도 null.
    const _teamNoAst = new Set();
    teams.forEach(t => {
      const m = +t.matches || 0; if (!m) return;
      ['passes', 'passesAcc', 'poss'].forEach(k => { if (t[k] === 0) t[k] = null; });   // 경기를 했다면 패스·점유율 0은 성립 불가
      if (m >= 3) ['shots', 'sot', 'tackles', 'interceptions', 'fouls'].forEach(k => { if (t[k] === 0) t[k] = null; });   // 3경기 이상 누적 0은 성립 불가
      // 코너·선방·결정적 기회는 0이 실제로 가능한 값이라 근거 없이 숨기지 않음(v672)
      // v672: '득점≥3인데 도움 0 → 미제공' 규칙 제거(지시). 도움 0은 원본 값 그대로 표시 — 제공 여부 구분 근거 없음(보고서에 필드 기록).
    });
    players.forEach(p => {
      if (p.rating === 0) p.rating = null;
      if ((+p.minutes || 0) >= 90 && p.passes === 0) ['shots', 'sot', 'keyPasses', 'bigChances', 'passes', 'passesAcc', 'tackles', 'interceptions', 'saves'].forEach(k => { p[k] = null; });
    });
    res.json({ found: players.length > 0 || teams.length > 0, seasonId: sea.id, seasonName: sea.name, players: team ? players.filter(p => String(p.teamId) === team) : players, teams });
  } catch (e) { res.json({ found: false, error: String((e && e.message) || e) }); }
});
// 농구: 시즌 구분(scope) 여러 개가 섞여 옴 → 경기 수 합이 가장 큰 scope(=정규시즌 주 데이터)만 사용. 합계 → 경기당 평균 변환.
function _bkMainScope(rows) { const m = {}; rows.forEach(r => { m[r.scope] = (m[r.scope] || 0) + (_n0(r.matches) || 0); }); return Object.keys(m).sort((a, b) => m[b] - m[a])[0]; }
const _avg = (v, g) => (v == null || !g) ? null : Math.round(v / g * 10) / 10;
const _pctv = (m, a) => (m == null || !a) ? null : Math.round(m / a * 1000) / 10;
// v675: 시즌 ID 없이 선수 프로필에 들어온 경우(순위표→선수단→프로필, 오늘 농구 목록 미로딩) 팀의 최근 경기(diary)에서 시즌 ID 복원.
const _bskTeamSeasonCache = new Map();
async function _bskTeamSeason(tid) {
  if (!tid) return '';
  const c = _bskTeamSeasonCache.get(tid); if (c && Date.now() - c.t < 6 * 3600e3) return c.v;
  let v = '';
  for (let i = 0; i < 21 && !v; i += 7) {
    const days = []; for (let k = i; k < i + 7; k++) days.push(new Date(Date.now() - k * 864e5).toISOString().slice(0, 10).replace(/-/g, ''));
    const ds = await Promise.all(days.map(ymd => tsFetch('/basketball/match/diary', { date: ymd }, 3600000, 8000).catch(() => null)));
    for (const d of ds) { const m = ((d && d.results) || []).find(x => x && (x.home_team_id === tid || x.away_team_id === tid) && x.season_id); if (m) { v = String(m.season_id); break; } }
  }
  _bskTeamSeasonCache.set(tid, { t: Date.now(), v });
  return v;
}
app.get('/api/basketball/seasonstats', async (req, res) => {
  let sid = String(req.query.season || '');
  if (!sid && req.query.team && !/^\d+$/.test(String(req.query.team))) sid = await _bskTeamSeason(String(req.query.team)).catch(() => '');
  if (!sid) return res.json({ found: false, reason: 'no-season' });
  try {
    const [pr, tr] = await Promise.all([
      tsFetch('/basketball/season/recent/player/stats', { uuid: sid }, 1800e3, 12000).catch(() => null),
      tsFetch('/basketball/season/recent/team/stats', { uuid: sid }, 1800e3, 12000).catch(() => null)
    ]);
    let P = (pr && Array.isArray(pr.results)) ? pr.results : [], T = (tr && Array.isArray(tr.results)) ? tr.results : [];
    // v739 (후속 1): 공급사 시즌 선수 기록 수신 상태(행 수·코드·오류) — 0행이면 화면이 최근 경기 기록으로 대체하고, 원인 확인용으로 응답에 남김
    const playerSrc = { rows: P.length, code: pr && pr.code != null ? pr.code : null, err: pr ? String(pr.err || pr.msg || '').slice(0, 120) : 'fetch-failed' };
    const ps = _bkMainScope(P), ts = _bkMainScope(T);
    P = P.filter(r => String(r.scope) === String(ps)); T = T.filter(r => String(r.scope) === String(ts));
    const want = String(req.query.teams || '').split(',').map(x => x.trim()).filter(Boolean);
    if (want.length) P = P.filter(r => want.includes(String(r.team_id)));
    const onlyP = String(req.query.player || '');   // v671: 선수 프로필용 — 같은 시즌의 그 선수 ID 행만(이름 비슷한 선수로 대체 안 함)
    if (onlyP) P = P.filter(r => String(r.player_id) === onlyP);
    // 선수 이름: 공식 선수단(고급데이터)에서. 팀 수만큼 6h 캐시 조회.
    const tids = [...new Set(P.map(r => String(r.team_id)))].slice(0, 40);
    const nm = {};
    for (let i = 0; i < tids.length; i += 8) {
      await Promise.all(tids.slice(i, i + 8).map(async tid => { const sq = await tsOfficialSquad('basketball', tid).catch(() => []); (sq || []).forEach(p => { nm[p.id] = p; }); }));
    }
    const tnm = await bskResolveNames([...new Set(T.map(r => String(r.team_id)).concat(tids))]).catch(() => ({}));
    const tName = id => { const v = tnm && tnm[id]; return (v && (v.name || v)) || ''; };
    const tLogo = id => { const v = tnm && tnm[id]; return (v && v.logo) || ''; };
    const players = P.map(r => { const g = _n0(r.matches) || 0; const pinfo = nm[r.player_id] || {};
      return { id: r.player_id, name: pinfo.name || '', number: pinfo.number || '', pos: pinfo.pos || '', photo: pinfo.photo || '', teamId: r.team_id,   // v738 (2차 ②): 선수단 사진 주소 전달(종전 누락 → 경기 전 주요 선수 사진 공란) team: tName(String(r.team_id)), gp: g, gs: _n0(r.first),
        mpg: _avg(_n0(r.minutes_played), g), ppg: _avg(_n0(r.points), g), rpg: _avg(_n0(r.rebounds), g), apg: _avg(_n0(r.assists), g), spg: _avg(_n0(r.steals), g), bpg: _avg(_n0(r.blocks), g), tpg: _avg(_n0(r.turnovers), g),
        fgp: _pctv(_n0(r.field_goals_scored), _n0(r.field_goals_total)), tpp: _pctv(_n0(r.three_points_scored), _n0(r.three_points_total)), ftp: _pctv(_n0(r.free_throws_scored), _n0(r.free_throws_total)),
        tpmpg: _avg(_n0(r.three_points_scored), g), dd: _n0(r.double_doubles), td: _n0(r.triple_doubles), ts: _n0(r.true_shooting_percentage), per: _n0(r.player_impact_estimate) };
    }).filter(p => p.gp > 0);
    const teams = T.map(r => { const g = _n0(r.matches) || 0;
      return { id: r.team_id, name: tName(String(r.team_id)), logo: tLogo(String(r.team_id)), gp: g,
        ppg: _avg(_n0(r.points), g), oppg: _avg(_n0(r.points_against), g), rpg: _avg(_n0(r.rebounds), g), apg: _avg(_n0(r.assists), g), spg: _avg(_n0(r.steals), g), bpg: _avg(_n0(r.blocks), g), tpg: _avg(_n0(r.turnovers), g),
        fgp: _pctv(_n0(r.field_goals_scored), _n0(r.field_goals_total)), tpp: _pctv(_n0(r.three_pointers_scored), _n0(r.three_pointers_total)), ftp: _pctv(_n0(r.free_throws_scored), _n0(r.free_throws_total)),
        ortg: _n0(r.offensive_rating), drtg: _n0(r.defensive_rating), net: _n0(r.net_rating), paint: _n0(r.points_in_the_paint), fastbreak: _n0(r.fast_break_points) };
    }).filter(t => t.gp > 0);
    res.json({ found: players.length > 0 || teams.length > 0, seasonId: sid, scope: ps, players, teams, playerSrc });
  } catch (e) { res.json({ found: false, error: String((e && e.message) || e) }); }
});
app.get('/api/football/tsstanding', async (req, res) => {
  let id = String(req.query.id || ''); const seasonQ = String(req.query.season || '');
  id = id.replace(/^ts(?=[a-z0-9]{10,})/, '');
  if (!id && !seasonQ) return res.status(400).json({ error: 'need id or season' });
  try {
    let seasonId = seasonQ, seasonName = '';
    if (!seasonId) {
      const a = await tsFetch('/football/match/analysis', { uuid: id }, 300000, 9000).catch(() => null);
      const info = a && a.results && a.results.info;
      seasonId = (info && info[9] && info[9][0]) || '';
      seasonName = (info && info[9] && info[9][1]) || '';
    }
    if (!seasonId) return res.json({ found: false });
    const r = await tsFetch('/football/season/recent/table/detail', { uuid: seasonId }, 600000, 9000).catch(() => null);
    const tables = (r && r.results && r.results.tables) || [];
    if (!tables.length) return res.json({ found: false, seasonId });
    const allIds = [];
    tables.forEach(tb => (tb.rows || []).forEach(rw => allIds.push(rw.team_id)));
    const nm = await tsNames(allIds);
    const promos = (r.results.promotions || []).reduce((o, p) => { if (p && p.id) o[p.id] = { name: p.name || '', color: p.color || '' }; return o; }, {});
    const num = v => (v == null ? null : +v);
    const groups = tables.map(tb => ({
      group: tb.group || 0,
      rows: (tb.rows || []).sort((a, b) => a.position - b.position).map(rw => ({
        pos: rw.position, rank: rw.position, teamId: rw.team_id, team: (nm[rw.team_id] && nm[rw.team_id].name) || '', logo: (nm[rw.team_id] && nm[rw.team_id].logo) || '',
        played: num(rw.total), w: num(rw.won), d: num(rw.draw), l: num(rw.loss), win: num(rw.won), draw: num(rw.draw), loss: num(rw.loss), gf: num(rw.goals), ga: num(rw.goals_against), gd: num(rw.goal_diff), pts: num(rw.points), points: num(rw.points), note: rw.note || '',
        hPlayed: num(rw.home_total), hWin: num(rw.home_won), hDraw: num(rw.home_draw), hLoss: num(rw.home_loss), hPoints: num(rw.home_points), hGd: num(rw.home_goal_diff), hGf: num(rw.home_goals), hGa: num(rw.home_goals_against), hRank: num(rw.home_position),
        aPlayed: num(rw.away_total), aWin: num(rw.away_won), aDraw: num(rw.away_draw), aLoss: num(rw.away_loss), aPoints: num(rw.away_points), aGd: num(rw.away_goal_diff), aGf: num(rw.away_goals), aGa: num(rw.away_goals_against), aRank: num(rw.away_position),
        promo: (rw.promotion_id && promos[rw.promotion_id]) ? promos[rw.promotion_id] : null, form: ''
      }))
    }));
    /* v712 (최근5 공란): 원인 — 순위표 원본(season/recent/table/detail)에 최근 경기 필드가 없고 팀별 최근경기 경로는 권한 없음 → form:'' 고정.
       조치 — 같은 시즌 전 경기 목록(/football/match/season/recent, 계약 허용·10분 캐시)에서 '종료(status 8)' 경기만 골라 팀별 최신순 최대 5경기 W/D/L 계산.
       전체·홈·원정을 따로 계산(hForm=홈 경기만, aForm=원정 경기만). 5경기 미만이면 있는 결과만. 시즌 경기 목록을 못 받으면 기존처럼 미제공 표시. */
    let formOk = false;
    try {
      const all = await _fbSeasonMatches(seasonId);
      if (all.length) {
        const fin = all.filter(m => Number(m.status_id) === 8).sort((x, y) => (Number(y.match_time) || 0) - (Number(x.match_time) || 0));
        const F = {};
        fin.forEach(m => { const hs = _fbScore(m.home_scores), as = _fbScore(m.away_scores); if (hs == null || as == null) return;
          const rh = hs > as ? 'W' : (hs < as ? 'L' : 'D'), ra = hs < as ? 'W' : (hs > as ? 'L' : 'D');
          const H = F[m.home_team_id] = F[m.home_team_id] || { all: '', home: '', away: '' }; const A = F[m.away_team_id] = F[m.away_team_id] || { all: '', home: '', away: '' };
          if (H.all.length < 5) H.all += rh; if (H.home.length < 5) H.home += rh; if (A.all.length < 5) A.all += ra; if (A.away.length < 5) A.away += ra; });
        groups.forEach(gr => gr.rows.forEach(rw => { const f = F[rw.teamId]; if (f) { rw.form = f.all; rw.hForm = f.home; rw.aForm = f.away; formOk = true; } }));
        /* v712 (다음 상대): 같은 시즌 경기 목록에서 아직 시작 전(status 1)이고 지금 이후인 가장 이른 경기의 상대 — 팀 ID로만 연결, 순위표 팀 이름·로고 사용 */
        const nowS = Date.now() / 1000; const NX = {};
        all.filter(m => Number(m.status_id) === 1 && Number(m.match_time) > nowS).sort((x, y) => Number(x.match_time) - Number(y.match_time)).forEach(m => {
          if (!NX[m.home_team_id]) NX[m.home_team_id] = { teamId: m.away_team_id, home: true, time: Number(m.match_time) };
          if (!NX[m.away_team_id]) NX[m.away_team_id] = { teamId: m.home_team_id, home: false, time: Number(m.match_time) }; });
        groups.forEach(gr => gr.rows.forEach(rw => { const n = NX[rw.teamId]; if (n && nm[n.teamId]) rw.next = { teamId: n.teamId, team: nm[n.teamId].name || '', logo: nm[n.teamId].logo || '', home: n.home, date: new Date(n.time * 1000).toISOString() }; }));
      }
    } catch (e) {}
    res.json({ found: true, seasonId, seasonName, groups, promotions: Object.values(promos), splits: true, formNa: !formOk, formOrder: 'newest-first' });
  } catch (e) { res.json({ found: false, error: String((e && e.message) || e) }); }
});
// ⚽ 팀 상세(TheSports) — 팀정보(team/additional) + 그 팀의 최근/다음 경기(match/analysis history[side]) + 폼.
//    recent/list?team_id 는 이 플랜에서 팀 필터가 안 돼 전역 목록을 주므로, 경기 분석의 history를 팀 경기 소스로 사용.
// v672: 순위표·검색처럼 경기 없이 팀으로 들어온 경로 — 같은 팀 ID의 '가장 최근 종료 경기'를 일정표(diary)에서 찾아
//   경기 경로와 동일한 match/analysis 조건으로 최근·다음 경기를 만든다(경로마다 최근 5경기가 달라지던 원인).
const _fbLastMatchCache = new Map();
async function tsFbTeamLastMatch(teamId) {
  teamId = String(teamId); const hit = _fbLastMatchCache.get(teamId);
  if (hit && Date.now() - hit.t < 3 * 3600e3) return hit.v;
  const base = Date.now(); let found = null;
  // 1순위: 다가오는 경기(그 경기의 분석 history = 지금까지의 최근 경기 전부 포함 → 경기 상세 경로와 같은 목록)
  { const days = []; for (let i = 0; i <= 14; i++) days.push(new Date(base + i * 864e5).toISOString().slice(0, 10).replace(/-/g, ''));
    const ds = await Promise.all(days.map(ymd => tsFetch('/football/match/diary', { date: ymd }, 3 * 3600e3, 8000).catch(() => null)));
    ds.forEach(d => { ((d && d.results) || []).forEach(m => {
      if (!(String(m.home_team_id) === teamId || String(m.away_team_id) === teamId)) return;
      if (Number(m.status_id) !== 1) return; const mt = Number(m.match_time) || 0; if (mt * 1000 < base - 3 * 3600e3) return;
      if (!found || mt < found.mt) found = { id: m.id, mt, side: String(m.home_team_id) === teamId ? 'home' : 'away', kind: 'next' };
    }); }); }
  for (let start = 0; start < 42 && !found; start += 14) {
    const days = []; for (let i = start; i < start + 14; i++) days.push(new Date(base - i * 864e5).toISOString().slice(0, 10).replace(/-/g, ''));
    const ds = await Promise.all(days.map(ymd => tsFetch('/football/match/diary', { date: ymd }, 6 * 3600e3, 8000).catch(() => null)));
    ds.forEach(d => { ((d && d.results) || []).forEach(m => {
      if (!(String(m.home_team_id) === teamId || String(m.away_team_id) === teamId)) return;
      if (Number(m.status_id) !== 8) return;
      const mt = Number(m.match_time) || 0;
      if (!found || mt > found.mt) found = { id: m.id, mt, side: String(m.home_team_id) === teamId ? 'home' : 'away', kind: 'last' };
    }); });
  }
  _fbLastMatchCache.set(teamId, { t: Date.now(), v: found });
  return found;
}
app.get('/api/football/tsteam', async (req, res) => {
  let id = String(req.query.id || '').replace(/^ts(?=[a-z0-9]{10,})/, '');
  let match = String(req.query.match || '').replace(/^ts(?=[a-z0-9]{10,})/, '');
  let side = (String(req.query.side || 'home') === 'away') ? 'away' : 'home';
  if (!id) return res.status(400).json({ error: 'need id' });
  let matchFrom = match ? 'request' : '';
  if (!match) { const lm = await tsFbTeamLastMatch(id).catch(() => null); if (lm) { match = lm.id; side = lm.side; matchFrom = lm.kind === 'next' ? 'next-match' : 'last-finished'; } }
  try {
    const [tj, aj] = await Promise.all([
      tsFootTeam(id),
      match ? tsFetch('/football/match/analysis', { uuid: match }, 300000, 9000).catch(() => null) : Promise.resolve(null)
    ]);
    const R = aj && aj.results;
    const hist = (R && R.history) || {}, fut = (R && R.future) || {};
    function decM(a) {
      if (!a || !a.length) return null;
      const h = a[5] || [], aw = a[6] || [];
      return { id: a[0], comp: a[1], status: a[2], time: a[3], home: h[0], away: aw[0], hs: (h[2] != null ? h[2] : null), as: (aw[2] != null ? aw[2] : null), season: (a[9] && a[9][1]) || '', seasonId: (a[9] && a[9][0]) || '' };
    }
    const recentRaw = ((side === 'home' ? hist.home : hist.away) || []).map(decM).filter(Boolean);
    // v673: 경기 상세 경로에서 '이미 끝난 그 경기'는 자기 분석 history에 없음 → 순위표 경로(다음 경기 분석)와 목록이 달라지던 원인. 종료(8)면 맨 앞에 포함.
    try { const self = R && R.info ? decM(R.info) : null;
      if (self && String(self.id) === String(match) && self.status === 8 && (String(self.home) === String(id) || String(self.away) === String(id)) && !recentRaw.some(m => String(m.id) === String(self.id))) recentRaw.unshift(self);
    } catch (e) {}
    let futureRaw = ((side === 'home' ? fut.home : fut.away) || []).map(decM).filter(Boolean);
    // v674: 분석(future) 목록에 빠진 같은 시즌 예정 경기 보강 — Arsenal 'Next 5'에 시즌 일정의 12/02 Brentford 원정이 빠져 있던 원인(운영 실측).
    try {
      const sid0 = (R && R.info && R.info[9] && R.info[9][0]) || '';
      if (sid0) {
        const nowS = Date.now() / 1000;
        const add = (await _fbSeasonMatches(sid0)).filter(m => Number(m.status_id) === 1 && m.match_time > nowS && (String(m.home_team_id) === String(id) || String(m.away_team_id) === String(id)) && !futureRaw.some(f => String(f.id) === String(m.id)))
          .map(m => ({ id: m.id, comp: m.competition_id || '', status: 1, time: m.match_time, home: m.home_team_id, away: m.away_team_id, hs: null, as: null, season: '' }));
        if (add.length) futureRaw = futureRaw.concat(add).sort((a, b) => (Number(a.time) || 0) - (Number(b.time) || 0));
      }
    } catch (e) {}
    const recent = recentRaw.slice(0, 10), next = futureRaw.slice(0, 5);
    let w = 0, d = 0, l = 0;
    // 승무패는 '종료 경기(status 8)'만 집계 — 예정/미진행 경기의 0:0 가짜 무승부 방지.
    recent.forEach(m => { if (m.status !== 8) return; const iH = String(m.home) === String(id); const my = iH ? m.hs : m.as, op = iH ? m.as : m.hs; if (my == null || op == null) return; if (my > op) w++; else if (my < op) l++; else d++; });
    const ids = []; recent.concat(next).forEach(m => { ids.push(m.home); ids.push(m.away); });
    const nm = await tsNames(ids);
    const addN = m => Object.assign({}, m, { homeName: (nm[m.home] && nm[m.home].name) || '', awayName: (nm[m.away] && nm[m.away].name) || '', homeLogo: (nm[m.home] && nm[m.home].logo) || '', awayLogo: (nm[m.away] && nm[m.away].logo) || '' });
    const seasonId = (R && R.info && R.info[9] && R.info[9][0]) || '';
    /* v690b F01: 시즌을 결정한 경기의 대회·시즌 이름을 함께 반환(문맥 없는 프로필에서 '어느 대회·시즌 기준'인지 표시) */
    const seasonName = (R && R.info && R.info[9] && R.info[9][1]) || ''; const seasonCompId = (R && R.info && R.info[1]) || ''; let seasonCompName = '';
    if (seasonCompId) { try { const ci = await _fbLoadCompIdx(); const cc = ci.byId.get(seasonCompId); if (cc) seasonCompName = cc.name || ''; } catch (e) {} }
    // 팀 정보 보강: 감독·경기장·국가명(모두 TheSports 인증 경로). 창단·시장가치·선수수는 tsFootTeam 에 이미 포함.
    let info = null;
    if (tj) {
      const [coach, venue, cName] = await Promise.all([
        tj.coachId ? tsCoach(tj.coachId).catch(() => null) : Promise.resolve(null),
        tj.venueId ? tsVenue(tj.venueId).catch(() => null) : Promise.resolve(null),
        tj.countryId ? _tsCountryName(tj.countryId).catch(() => '') : Promise.resolve('')
      ]);
      info = {
        country: cName || '', foundation: tj.foundation || null,
        marketValue: tj.marketValue || 0, marketCur: tj.marketCur || '',
        totalPlayers: tj.totalPlayers || null, foreignPlayers: tj.foreignPlayers || null,
        coachName: coach ? coach.name : '', coachNat: coach ? coach.nationality : '', formation: coach ? coach.formation : '',
        venueName: venue ? venue.name : '', venueCap: venue ? venue.capacity : null, venueCity: venue ? venue.city : '', venueCountry: venue ? venue.country : ''
      };
    }
    /* v737 (1차 ① 손흥민 MLS 기록): 문맥 없이 연 선수 프로필은 '가장 최근 경기'의 대회·시즌을 썼음 — LAFC는 12/5 Campeche전(멕시코 TDP 2026-2027,
       선수 시즌 기록 0명)이 마지막이라 MLS 2026 기록이 '이 대회·시즌 기록에 이 선수가 없습니다'로 나왔음(운영 실측).
       → 최근 종료 경기 중 가장 많이 치른 대회(=소속 리그)의 최신 시즌을 mainSeason*으로 함께 반환. 기존 seasonId 등은 그대로(다른 화면 영향 없음). */
    let mainSeasonId = '', mainSeasonName = '', mainCompId = '', mainCompName = '';
    try {
      const cnt = {}; recentRaw.forEach(m => { if (m.status === 8 && m.comp) cnt[m.comp] = (cnt[m.comp] || 0) + 1; });
      const top = Object.keys(cnt).sort((x, y) => cnt[y] - cnt[x])[0];
      if (top && cnt[top] >= 2) { const lm = recentRaw.filter(m => m.comp === top && m.seasonId).sort((x, y) => (Number(y.time) || 0) - (Number(x.time) || 0))[0];
        if (lm) { mainSeasonId = lm.seasonId; mainSeasonName = lm.season || ''; mainCompId = top; try { const ci = await _fbLoadCompIdx(); const cc = ci.byId.get(top); if (cc) mainCompName = cc.name || ''; } catch (e) {} } }
    } catch (e) {}
    res.json({ found: !!tj, team: tj, info, form: { w, d, l, n: recent.length }, recent: recent.map(addN), next: next.map(addN), seasonId, seasonName, seasonCompId, seasonCompName, mainSeasonId, mainSeasonName, mainCompId, mainCompName, matchUsed: match || '', matchFrom });
  } catch (e) { res.json({ found: false, error: String((e && e.message) || e) }); }
});
// ⚽ 경기 통계(TheSports detail_live stats) — 공격·위험공격·점유율·유효슈팅·빗나간·코너·카드.
//    stat type: 2=코너,3=옐로,4=레드,5=오프사이드,7=프리킥,8=골킥,9=PK,21=유효슈팅,22=빗나간,23=공격,24=위험공격,25=점유율
const _FB_STAT_TYPE = { 2: 'corners', 3: 'yc', 4: 'rc', 5: 'offsides', 7: 'freeKicks', 8: 'goalKicks', 9: 'penalty', 21: 'sot', 22: 'shotsOff', 23: 'attacks', 24: 'dangerAttacks', 25: 'poss' };
app.get('/api/football/tsstats', async (req, res) => {
  let id = String(req.query.id || ''); id = id.replace(/^ts(?=[a-z0-9]{10,})/, '');
  if (!id) return res.status(400).json({ error: 'need id' });
  try {
    const lv = await tsFetch('/football/match/detail_live', {}, 5000, 9000).catch(() => null);
    const list = (lv && lv.results) || [];
    const item = list.find(x => x && String(x.id) === String(id));
    let stats = item && item.stats;
    if (!stats || !stats.length) {   // 오래된 종료 경기 → live/history 폴백
      const h = await tsFetch('/football/match/live/history', { uuid: id }, 300000, 9000).catch(() => null);
      const R = h && h.results; stats = (R && (R.stats || (R.detail && R.detail.stats))) || null;
    }
    const home = {}, away = {};
    (stats || []).forEach(s => { const k = _FB_STAT_TYPE[s.type]; if (k) { home[k] = s.home; away[k] = s.away; } });
    if (home.sot != null || home.shotsOff != null) home.shots = (home.sot || 0) + (home.shotsOff || 0);
    if (away.sot != null || away.shotsOff != null) away.shots = (away.sot || 0) + (away.shotsOff || 0);
    // ⭐ 고급데이터(v661): 경기별 팀 통계(team_stats/detail) — 총 슈팅·패스·태클·인터셉트·클리어·크로스·드리블·경합·파울·선방.
    let ext = false;
    try {
      const ts = await _fbMatchTeamStats(id, String(req.query.h || ''));
      if (ts) { Object.assign(home, ts.home); Object.assign(away, ts.away); ext = true; }
    } catch (e) {}
    if (!(stats && stats.length) && !ext) return res.json({ found: false });
    res.json({ found: true, ext, home, away });
  } catch (e) { res.json({ found: false, error: String((e && e.message) || e) }); }
});
// ⚽ v732: 축구 탭 경기 목록용 진행 중 요약(TheSports 전용) — 슈팅·유효슈팅·점유율·옐로·레드.
//   detail_live 1회(전 진행 경기) + 팀통계(team_stats/detail, 총 슈팅) 경기당 1회(60초 캐시, 최대 30경기).
//   총 슈팅은 team_stats 값만 사용(유효+빗나감 합산은 막힌 슈팅이 빠져 실제보다 작으므로 쓰지 않음). 없는 값은 null(0 주입 금지).
//   기존 /api/asports/livestats(API-Sports, 구독 해지)는 건드리지 않음.
const _tsLiveStatsCache = new Map();
app.get('/api/football/tslivestats', async (req, res) => {
  const date = String(req.query.date || new Date().toISOString().slice(0, 10));
  const tz = String(req.query.tz || 'Asia/Seoul');
  const ck = date + '|' + tz, now = Date.now();
  const hit = _tsLiveStatsCache.get(ck);
  if (hit && now - hit.t < 45000) return res.json(hit.v);
  try {
    const { games } = await buildGamesCoreCached('football', date, tz).catch(() => ({ games: [] }));
    // v739 (후속 2): 화면은 '어제 시작해 아직 진행 중'인 경기도 오늘 목록에 합쳐 보여줌(전날 목록 carry). 통계도 전날 날짜 목록의 진행 중 경기를 함께 조회 — 시작일과 무관하게 경기 번호로 연결.
    const _pd = (() => { const p = date.split('-'); const d = new Date(Date.UTC(+p[0], +p[1] - 1, +p[2])); d.setUTCDate(d.getUTCDate() - 1); return d.toISOString().slice(0, 10); })();
    const prevG = /^\d{4}-\d{2}-\d{2}$/.test(date) ? ((await buildGamesCoreCached('football', _pd, tz).catch(() => ({ games: [] }))).games || []) : [];
    const live = (games || []).concat(prevG).filter(g => g.state === 'live');
    const byRaw = {}; live.forEach(g => { byRaw[String(g.id).replace(/^ts(?=[a-z0-9]{10,})/, '')] = g; });
    const lv = await tsFetch('/football/match/detail_live', {}, 5000, 9000).catch(() => null);
    const out = {}; const need = [];
    ((lv && lv.results) || []).forEach(m => {
      const g = m && byRaw[String(m.id)]; if (!g || !Array.isArray(m.stats) || !m.stats.length) return;
      const home = {}, away = {};
      m.stats.forEach(x => { const k = _FB_STAT_TYPE[x.type]; if (k === 'sot' || k === 'poss' || k === 'yc' || k === 'rc') { const h = Number(x.home), a = Number(x.away); home[k] = isNaN(h) ? null : h; away[k] = isNaN(a) ? null : a; } });
      out['' + g.id] = { home, away }; need.push([String(m.id), g]);
    });
    const list = need.slice(0, 30);
    for (let i = 0; i < list.length; i += 10) {
      await Promise.all(list.slice(i, i + 10).map(async ([raw, g]) => {
        try { const ts = await _fbMatchTeamStats(raw, String(g.homeTid || '')); if (ts && ts.home && ts.away && ts.home.shotsTotal != null && ts.away.shotsTotal != null) { out['' + g.id].home.shots = ts.home.shotsTotal; out['' + g.id].away.shots = ts.away.shotsTotal; } } catch (e) {}
      }));
    }
    const payload = { stats: out, at: now, src: 'thesports' };
    _tsLiveStatsCache.set(ck, { t: now, v: payload });
    if (_tsLiveStatsCache.size > 20) _tsLiveStatsCache.delete(_tsLiveStatsCache.keys().next().value);
    res.json(payload);
  } catch (e) { res.json({ stats: {}, error: String((e && e.message) || e) }); }
});
// ⚽ 경기 팀통계 원본 → 표시용 키. 미제공 필드는 null(0으로 채우지 않음).
function _fbTeamStatMap(o) {
  const n = v => (v == null || v === '' || isNaN(Number(v))) ? null : Number(v);
  return {
    shotsTotal: n(o.shots), sotTs: n(o.shots_on_target), blockedShots: n(o.blocked_shots),
    passes: n(o.passes), passesAcc: n(o.passes_accuracy), keyPasses: n(o.key_passes),
    crosses: n(o.crosses), crossesAcc: n(o.crosses_accuracy), longBalls: n(o.long_balls), longBallsAcc: n(o.long_balls_accuracy),
    tackles: n(o.tackles), interceptions: n(o.interceptions), clearances: n(o.clearances),
    dribbles: n(o.dribble), dribblesSucc: n(o.dribble_succ), duels: n(o.duels), duelsWon: n(o.duels_won),
    fouls: n(o.fouls), saves: n(o.saves)
  };
}
// 홈팀 TheSports 팀 id 확정: 프론트가 준 h 우선 → 없으면 라인업(home 배열 선수) ↔ player_stats team_id 대조.
async function _fbHomeTid(id, hint, psList) {
  if (hint) return hint;
  try {
    const lu = await tsFetch('/football/match/lineup/detail', { uuid: id }, 600000, 9000).catch(() => null);
    const r = (lu && lu.results) || {};
    const homeArr = (r.lineup && r.lineup.home) || r.home || [];
    const homeIds = new Set((homeArr || []).map(p => String(p.id || p.player_id || '')));
    let list = psList;
    if (!list) { const d = await tsFetch('/football/match/player_stats/detail', { uuid: id }, 120000, 9000).catch(() => null); list = (d && Array.isArray(d.results)) ? d.results : []; }
    const cnt = {};
    (list || []).forEach(x => { if (homeIds.has(String(x.player_id))) cnt[x.team_id] = (cnt[x.team_id] || 0) + 1; });
    return Object.keys(cnt).sort((a, b) => cnt[b] - cnt[a])[0] || '';
  } catch (e) { return ''; }
}
async function _fbMatchTeamStats(id, hint) {
  const r = await tsFetch('/football/match/team_stats/detail', { uuid: id }, 60000, 9000).catch(() => null);
  const arr = (r && Array.isArray(r.results)) ? r.results : [];
  if (arr.length < 2) return null;
  const htid = await _fbHomeTid(id, hint);
  if (!htid) return null;   // 홈/원정 판별 불가면 뒤바뀐 수치를 보이느니 생략
  const H = arr.find(x => String(x.team_id) === String(htid)), A = arr.find(x => String(x.team_id) !== String(htid));
  if (!H || !A) return null;
  return { home: _fbTeamStatMap(H), away: _fbTeamStatMap(A) };
}
// ⚽ 경기 선수 기록(고급데이터 player_stats/detail) — 평점·출전시간·득점·도움·슈팅·패스·태클 등. 이름/사진/등번호는 라인업에서.
// ⭐ v673 과거 경기·경기별 출전 기록 — 계약에서 실제 열린 경로만 사용:
//   /football/match/season/recent(uuid=시즌) = 시즌 전 경기(ID·점수·상태) ✔, /football/match/player_stats/detail(경기별 선수 기록) ✔
//   선수 커리어/이적/수상(/football/player/list·honor·transfer)은 권한 거부 또는 빈 응답 → 사용하지 않음(화면에 '공급 범위 밖' 안내).
async function _fbSeasonMatches(season) {
  const r = await tsFetch('/football/match/season/recent', { uuid: season }, 600e3, 12000).catch(() => null);
  return (r && Array.isArray(r.results)) ? r.results : [];
}
function _fbScore(arr) { if (!Array.isArray(arr)) return null; const reg = Number(arr[0]); const ot = Number(arr[5]); return (ot > 0) ? ot : (isNaN(reg) ? null : reg); }
app.get('/api/football/teamseason', async (req, res) => {
  const team = String(req.query.team || ''), season = String(req.query.season || '');
  if (!team || !season) return res.json({ found: false, reason: 'need team & season' });
  try {
    const all = await _fbSeasonMatches(season);
    const mine = all.filter(m => String(m.home_team_id) === team || String(m.away_team_id) === team);
    const nm = await tsNames(mine.flatMap(m => [m.home_team_id, m.away_team_id])).catch(() => ({}));
    const rows = mine.map(m => { const st = Number(m.status_id); const fin = st === 8; const live = st >= 2 && st <= 7;
      return { id: 'ts' + m.id, tsid: m.id, date: m.match_time ? new Date(m.match_time * 1000).toISOString() : '', round: (m.round && m.round.round_num) || null,
        homeTid: m.home_team_id, awayTid: m.away_team_id, home: (nm[m.home_team_id] && nm[m.home_team_id].name) || '', away: (nm[m.away_team_id] && nm[m.away_team_id].name) || '',
        homeLogo: (nm[m.home_team_id] && nm[m.home_team_id].logo) || '', awayLogo: (nm[m.away_team_id] && nm[m.away_team_id].logo) || '',
        hs: (fin || live) ? _fbScore(m.home_scores) : null, as: (fin || live) ? _fbScore(m.away_scores) : null,
        state: fin ? 'finished' : (live ? 'live' : (st === 1 ? 'scheduled' : 'other')), statusId: st };
    });
    const finished = rows.filter(r => r.state === 'finished').sort((a, b) => (b.date || '').localeCompare(a.date || ''));
    const upcoming = rows.filter(r => r.state === 'scheduled' || r.state === 'live').sort((a, b) => (a.date || '').localeCompare(b.date || ''));
    res.set('Cache-Control', 'public, max-age=120');
    res.json({ found: rows.length > 0, team, season, finished, upcoming, total: rows.length });
  } catch (e) { res.json({ found: false, error: String((e && e.message) || e) }); }
});
// 선수 경기별 기록 — 그 선수 팀의 시즌 종료 경기에서 경기별 선수 기록을 조회해 '확인된 경기'만 반환(최근 limit경기 범위).
app.get('/api/football/playerhistory', async (req, res) => {
  const pid = String(req.query.player || ''), team = String(req.query.team || ''), season = String(req.query.season || '');
  const limit = Math.min(20, Math.max(1, Number(req.query.limit) || 10));
  if (!pid || !team || !season) return res.json({ found: false, reason: 'need player, team, season' });
  try {
    const all = await _fbSeasonMatches(season);
    const fin = all.filter(m => Number(m.status_id) === 8 && (String(m.home_team_id) === team || String(m.away_team_id) === team)).sort((a, b) => (b.match_time || 0) - (a.match_time || 0));
    const scope = fin.slice(0, limit);
    const n = v => (v == null || v === '' || isNaN(Number(v))) ? null : Number(v);
    const got = await Promise.all(scope.map(async m => {
      const d = await tsFetch('/football/match/player_stats/detail', { uuid: m.id }, 6 * 3600e3, 9000).catch(() => null);
      const list = (d && Array.isArray(d.results)) ? d.results : null;
      // v705 (3차 §2): 미확인 사유 구분 — d 없음=조회 실패(네트워크·시간초과), d 있으나 결과 배열 없음=공급사 미제공(권한·기간·코드≠0)
      if (!list) return { m, status: 'na', why: d ? 'denied' : 'failed', code: d && d.code != null ? d.code : null };
      const x = list.find(r => String(r.player_id) === pid);
      return { m, status: x ? 'played' : 'absent', x };
    }));
    const oppIds = scope.map(m => String(m.home_team_id) === team ? m.away_team_id : m.home_team_id);
    const nm = await tsNames(oppIds).catch(() => ({}));
    const rows = got.filter(g => g.status === 'played').map(g => { const m = g.m, x = g.x; const home = String(m.home_team_id) === team; const opp = home ? m.away_team_id : m.home_team_id; const rt = n(x.rating);
      return { id: 'ts' + m.id, tsid: m.id, date: m.match_time ? new Date(m.match_time * 1000).toISOString() : '', home, oppTid: opp, opp: (nm[opp] && nm[opp].name) || '', oppLogo: (nm[opp] && nm[opp].logo) || '',
        hs: _fbScore(m.home_scores), as: _fbScore(m.away_scores), homeTid: m.home_team_id, awayTid: m.away_team_id,
        starter: x.first === 1 || x.first === true, minutes: n(x.minutes_played), goals: n(x.goals), assists: n(x.assists), rating: (rt && rt > 0 && rt <= 10) ? rt : null, yc: n(x.yellow_cards), rc: n(x.red_cards) }; });
    const _na = got.filter(g => g.status === 'na');
    res.json({ found: true, season, team, teamFinished: fin.length, checked: scope.length, played: rows.length, notAvailable: _na.length,
      denied: _na.filter(g => g.why === 'denied').length, failed: _na.filter(g => g.why === 'failed').length, absent: got.filter(g => g.status === 'absent').length,
      deniedCodes: [...new Set(_na.filter(g => g.why === 'denied').map(g => g.code))], rows });
  } catch (e) { res.json({ found: false, error: String((e && e.message) || e) }); }
});
app.get('/api/football/tsplayers', async (req, res) => {
  let id = String(req.query.id || ''); id = id.replace(/^ts(?=[a-z0-9]{10,})/, '');
  if (!id) return res.json({ found: false, players: [] });
  try {
    const d = await tsFetch('/football/match/player_stats/detail', { uuid: id }, 60000, 9000).catch(() => null);
    let list = (d && Array.isArray(d.results)) ? d.results : [];
    if (!list.length) { const hit = _fbPStats.get(id); if (hit) list = hit.ps || []; }
    if (!list.length) return res.json({ found: false, players: [] });
    _fbPStats.set(id, { ps: list, t: Date.now() });
    const info = {};
    const lu = await tsFootLineup(id).catch(() => null);
    if (lu && lu.teams) lu.teams.forEach((tm, i) => [].concat(tm.startXI || [], tm.subs || []).forEach(p => {
      info[String(p.id)] = { name: p.name || '', number: p.number != null ? p.number : '', pos: p.pos || '', photo: p.photo || p.logo || '', side: i ? 'away' : 'home' };
    }));
    const homeTid = await _fbHomeTid(id, String(req.query.h || ''), list);
    const miss = list.filter(x => !info[String(x.player_id)] || !info[String(x.player_id)].name).slice(0, 40);
    await Promise.all(miss.map(async x => { const p = await tsFbPlayer(x.player_id).catch(() => ({})); info[String(x.player_id)] = Object.assign({ number: '', pos: '', side: '' }, info[String(x.player_id)] || {}, { name: p.name || '', photo: p.logo || '' }); }));
    const n = v => (v == null || v === '' || isNaN(Number(v))) ? null : Number(v);
    const players = list.map(x => {
      const f = info[String(x.player_id)] || {};
      const side = homeTid ? (String(x.team_id) === String(homeTid) ? 'home' : 'away') : (f.side || '');
      const rt = n(x.rating);
      return {
        pid: x.player_id, teamId: x.team_id, side, name: f.name || '', number: f.number != null ? f.number : '', pos: f.pos || '', photo: f.photo || '',
        starter: x.first === 1 || x.first === true, rating: (rt && rt > 0) ? rt : null, minutes: n(x.minutes_played),
        goals: n(x.goals), assists: n(x.assists), shots: n(x.shots), sot: n(x.shots_on_target),
        passes: n(x.passes), passesAcc: n(x.passes_accuracy), keyPasses: n(x.key_passes),
        tackles: n(x.tackles), interceptions: n(x.interceptions), clearances: n(x.clearances), saves: n(x.saves),
        duels: n(x.duels), duelsWon: n(x.duels_won), dribbles: n(x.dribble), dribblesSucc: n(x.dribble_succ),
        yc: n(x.yellow_cards), rc: n(x.red_cards), fouls: n(x.fouls)
      };
    }).filter(p => p.name);
    res.json({ found: players.length > 0, homeTid, players });
  } catch (e) { res.json({ found: false, players: [], error: String((e && e.message) || e) }); }
});
// ⚽ 경기 흐름(모멘텀) — TheSports trend/detail. 반별 분당 모멘텀(-100~100, +홈/−원정). 라이브 20초 캐시.
app.get('/api/football/trend', async (req, res) => {
  let id = String(req.query.id || ''); if (!id) return res.status(400).json({ error: 'need id' });
  id = id.replace(/^ts(?=[a-z0-9]{10,})/, '');
  try {
    const r = await tsFetch('/football/match/trend/detail', { uuid: id }, 20000, 9000).catch(() => null);
    const R = r && r.results;
    if (!R || !R.data || !R.data.length) return res.json({ found: false });
    res.json({ found: true, count: R.count || R.data.length, per: R.per || 45, data: R.data });
  } catch (e) { res.json({ found: false, error: String((e && e.message) || e) }); }
});
// ⚽ 메인카드용 라이브 요약 통계 — 진행 중 경기만 서버에서 묶어서 1회 응답(개별 호출 금지 규칙 준수)
//    각 경기 stats 는 asRaw 캐시(60s) + 전체 응답 45s 캐시로 호출 제한을 지킴. 미제공은 null(0으로 채우지 않음).
const _liveStatsCache = new Map();
function _pickStat(arr, re) { for (const s of (arr || [])) { if (re.test(String(s.type))) { const v = s.value; return (v == null || v === '') ? null : v; } } return null; }
function _numOrNull(v) { if (v == null || v === '') return null; const n = parseInt(String(v).replace(/[^\d-]/g, ''), 10); return isNaN(n) ? null : n; }
async function _fbStatSide(fixture) {
  const j = await asRaw('football', `/fixtures/statistics?fixture=${encodeURIComponent(fixture)}`, 60000).catch(() => null);
  const resp = (j && j.response) || [];
  if (resp.length < 2) return null;
  const side = t => {
    const st = t.statistics || [];
    return {
      poss: _pickStat(st, /possession/i),                 // "55%" 형태 유지
      shots: _numOrNull(_pickStat(st, /total shots/i)),
      sot: _numOrNull(_pickStat(st, /shots on goal|on target/i)),
      yc: _numOrNull(_pickStat(st, /yellow/i)),
      rc: _numOrNull(_pickStat(st, /red/i))
    };
  };
  return { team0: resp[0].team ? resp[0].team.name : '', team0Id: resp[0].team ? resp[0].team.id : null, a: side(resp[0]),
           team1: resp[1].team ? resp[1].team.name : '', team1Id: resp[1].team ? resp[1].team.id : null, b: side(resp[1]) };
}
app.get('/api/asports/livestats', async (req, res) => {
  if (!APISPORTS_KEY) return res.json({ needKey: true, stats: {} });
  if (CFG.liveStatsOff) return res.json({ stats: {}, off: true });   // 쿼터 절약용 관리자 스위치
  const sport = req.query.sport || 'football';
  if (sport !== 'football') return res.json({ stats: {} });   // 현재 축구만 집계(타 종목은 상세에서 제공)
  const date = req.query.date || new Date().toISOString().slice(0, 10);
  const tz = req.query.tz || 'Asia/Seoul';
  const ck = 'ls|' + sport + '|' + date + '|' + tz;
  const hit = _liveStatsCache.get(ck), now = Date.now();
  if (hit && now - hit.t < 45000) return res.json(hit.v);
  try {
    const { games } = await buildGamesCoreCached(sport, date, tz).catch(() => ({ games: [] }));
    const live = (games || []).filter(g => g.state === 'live').slice(0, 40);   // 진행 중만, 최대 40경기
    const out = {};
    // 순차가 아니라 병렬이되 캐시로 대부분 즉시 반환
    await Promise.all(live.map(async g => {
      try {
        // 🔗 더스포츠 소스 경기(ts 접두)는 API-Sports fixture id 가 없어 통계 조회 실패 → 팀명+날짜로 fixture 해석 후 조회.
        //    resolveApiFixture 는 6h 캐시(일자별 fixtures 1회 공용) → 카드마다 중복 호출 없음(§08 호출량 보호).
        let fixtureId = g.id, resolvedHomeId = null, resolvedAwayId = null;
        if (!/^\d+$/.test(String(g.id))) {
          const rf = await resolveApiFixture(g.home, g.away, date).catch(() => null);
          if (!rf || !rf.found) return;
          fixtureId = rf.fixtureId; resolvedHomeId = rf.homeId; resolvedAwayId = rf.awayId;
        }
        const s = await _fbStatSide(fixtureId);
        if (!s) return;
        // §08 홈/원정 매핑: 가능하면 팀 ID 기준, 없으면 이름 매칭(실패 시 0=홈 가정)
        let home = s.a, away = s.b;
        if (resolvedHomeId != null && (s.team0Id != null || s.team1Id != null)) {
          if (String(s.team1Id) === String(resolvedHomeId)) { home = s.b; away = s.a; }
        } else {
          const norm = x => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, '');
          if (norm(s.team1) === norm(g.home) || norm(s.team0) === norm(g.away)) { home = s.b; away = s.a; }
        }
        // 전부 null 이면 수록하지 않음(미제공)
        const any = o => o && (o.poss != null || o.shots != null || o.sot != null || o.yc != null || o.rc != null);
        if (any(home) || any(away)) out['' + g.id] = { home, away };
      } catch (_) { }
    }));
    const payload = { stats: out, at: now };
    _liveStatsCache.set(ck, { t: now, v: payload });
    res.json(payload);
  } catch (e) { res.status(502).json({ error: String(e.message || e), stats: {} }); }
});

// ⚽ 축구 선수별 경기 기록·평점 — API-Sports /fixtures/players
app.get('/api/asports/fbplayers', async (req, res) => {
  if (!APISPORTS_KEY) return res.json({ needKey: true, teams: [] });
  const fixture = req.query.fixture;
  if (!fixture) return res.status(400).json({ error: 'need fixture' });
  try {
    const j = await asRaw('football', `/fixtures/players?fixture=${encodeURIComponent(fixture)}`, 30000);
    const teams = (j.response || []).map(t => ({
      team: t.team ? t.team.name : '', logo: t.team ? t.team.logo : '',
      players: (t.players || []).map(p => {
        const st = (p.statistics && p.statistics[0]) || {};
        const g = st.games || {};
        return {
          id: p.player ? p.player.id : null, name: p.player ? p.player.name : '', photo: p.player ? p.player.photo : '',
          number: g.number, pos: g.position, minutes: g.minutes, rating: g.rating,
          goals: st.goals ? st.goals.total : null, assists: st.goals ? st.goals.assists : null,
          shots: st.shots ? st.shots.total : null, shotsOn: st.shots ? st.shots.on : null,
          passes: st.passes ? st.passes.total : null, keyPasses: st.passes ? st.passes.key : null, passAcc: st.passes ? st.passes.accuracy : null,
          tackles: st.tackles ? st.tackles.total : null, duelsWon: st.duels ? st.duels.won : null,
          yellow: st.cards ? st.cards.yellow : null, red: st.cards ? st.cards.red : null
        };
      })
    }));
    res.json({ teams });
  } catch (e) { res.status(502).json({ error: String(e.message || e), teams: [] }); }
});

// ============================================================
//  MLB 무료 실데이터 (statsapi.mlb.com · API 키 불필요)
// ============================================================
async function mlbFetch(path, ttl = 30000) {
  const url = 'https://statsapi.mlb.com' + path;
  const hit = cache.get(url), now = Date.now();
  if (hit && now - hit.t < ttl) return hit.v;
  const r = await fetch(url);
  if (!r.ok) throw new Error('mlb ' + r.status);
  const v = await r.json();
  cache.set(url, { t: now, v });
  return v;
}
// 팀명 별명(마지막 단어)으로 매칭 (API-Sports ↔ MLB StatsAPI)
// 팀 별명 정규화 (약칭↔풀네임 매칭). LMB(멕시코)는 API-Sports 약칭 ↔ StatsAPI 풀네임이 달라 별칭 보정.
const MLB_NICK_ALIAS = { mexico: 'diablos', rojos: 'diablos', norte: 'acereros', monclova: 'acereros' };
function mlbNick(s) {
  const w = String(s || '').toLowerCase().replace(/[^a-z ]/g, '').trim().split(/\s+/);
  let n = w[w.length - 1] || '';
  if (n === 'sox' && w.length >= 2) n = w[w.length - 2] + n;
  return MLB_NICK_ALIAS[n] || n;
}
function mlbTeamMatch(a, b) { const na = mlbNick(a), nb = mlbNick(b); return na && nb && na === nb; }
// MLB 경기 라인업(타순) — gamePk를 스케줄에서 매칭
app.get('/api/mlb/game', async (req, res) => {
  const { home, away } = req.query;
  const date = req.query.date || new Date().toISOString().slice(0, 10);
  try {
    const f = await mlbFindGame(home, away, date);
    if (!f) return res.json({ found: false });
    const swap = f.swap;
    const box = await mlbFetch(`/api/v1/game/${f.gamePk}/boxscore`, 20000);
    const side = t => {
      const T = box.teams[t]; if (!T) return { team: '', lineup: [], pitcher: null };
      const players = T.players || {};
      const arr = Object.values(players).filter(p => p.battingOrder).map(p => ({
        bo: parseInt(p.battingOrder, 10), id: p.person.id, name: p.person.fullName, pos: p.position ? p.position.abbreviation : '', number: p.jerseyNumber || ''
      }));
      const lineup = arr.filter(p => p.bo % 100 === 0).sort((a, b) => a.bo - b.bo).map((p, i) => ({ order: i + 1, id: p.id, name: p.name, pos: p.pos, number: p.number }));
      let pitcher = null;
      const pid = (T.pitchers || [])[0];
      if (pid && players['ID' + pid]) pitcher = { id: pid, name: players['ID' + pid].person.fullName, pos: 'P', number: players['ID' + pid].jerseyNumber || '' };
      return { team: T.team.name, lineup, pitcher };
    };
    const hSide = side('home'), aSide = side('away');
    res.json({ found: true, gamePk: f.gamePk, home: swap ? aSide : hSide, away: swap ? hSide : aSide });
  } catch (e) { res.status(502).json({ found: false, error: String(e.message || e) }); }
});
// gamePk 찾기 — 한국/미국 날짜 시차 때문에 전날·당일·다음날까지 검색
function mlbAddDays(dstr, n) { const d = new Date(dstr + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
async function mlbFindGame(home, away, date, startIso) {
  const cands = [];
  const startMs = startIso ? Date.parse(startIso) : NaN;
  // startIso 있으면 그 UTC 날짜 기준 d-1..d+1, 없으면 date 기준
  const baseDate = (!isNaN(startMs)) ? new Date(startMs).toISOString().slice(0, 10) : date;
  for (const sportId of [1, 23, 11]) {   // 1=MLB, 23=LMB(멕시코), 11=Triple-A(IL·PCL 등)
    for (const d of [baseDate, mlbAddDays(baseDate, -1), mlbAddDays(baseDate, 1)]) {
      let sch;
      try { sch = await mlbFetch(`/api/v1/schedule?sportId=${sportId}&date=${d}`, 60000); } catch { continue; }
      const games = [];
      (sch.dates || []).forEach(dd => (dd.games || []).forEach(g => games.push(g)));
      for (const g of games) {
        const st = (g.status && g.status.abstractGameState) || '';
        const base = { gamePk: g.gamePk, st, sportId, homeId: g.teams.home.team.id, awayId: g.teams.away.team.id, gameDate: g.gameDate, homeScore: (g.teams.home && g.teams.home.score), awayScore: (g.teams.away && g.teams.away.score) };
        if (mlbTeamMatch(g.teams.home.team.name, home) && mlbTeamMatch(g.teams.away.team.name, away)) cands.push(Object.assign({ swap: false }, base));
        else if (mlbTeamMatch(g.teams.home.team.name, away) && mlbTeamMatch(g.teams.away.team.name, home)) cands.push(Object.assign({ swap: true }, base));
      }
    }
  }
  const uniq = []; const seen = new Set();
  for (const c of cands) { if (!seen.has(c.gamePk)) { seen.add(c.gamePk); uniq.push(c); } }
  if (!uniq.length) return null;
  // 🔑 start 시각이 오면: 시작시각 ±90분 이내 경기가 '정확히 1개'일 때만 채택(시리즈·더블헤더 오매칭 방지). 0개·2개↑ → null
  if (!isNaN(startMs)) {
    const near = uniq.filter(c => c.gameDate && Math.abs(Date.parse(c.gameDate) - startMs) <= 90 * 60e3);
    return near.length === 1 ? near[0] : null;
  }
  // start 없을 때(예: predlineup) 기존 동작: 선택 날짜(한국시간) 우선 + 진행>종료>예정
  const rank = s => s === 'Live' ? 0 : s === 'Final' ? 1 : 2;
  const onDate = uniq.filter(c => c.gameDate && ymdInTz(c.gameDate, 'Asia/Seoul') === date);
  const pool = onDate.length ? onDate : uniq;
  pool.sort((a, b) => rank(a.st) - rank(b.st));
  return pool[0];
}
// 예상 선발투수의 시즌 성적(ERA·승·패) 파싱 (schedule hydrate 안에 함께 옴 → 추가 호출 없음)
function ppStat(pp) {
  if (!pp || !pp.stats) return {};
  for (const s of pp.stats) {
    const st = s.stats || (s.splits && s.splits[0] && s.splits[0].stat);
    if (st && (st.era != null || st.wins != null || st.losses != null)) {
      return { era: st.era != null ? String(st.era) : null, w: st.wins != null ? st.wins : null, l: st.losses != null ? st.losses : null };
    }
  }
  return {};
}
// MLB 스코어/상태/이닝을 공식 StatsAPI로 덮어쓰기용 맵 (API-Sports보다 훨씬 빠름·정확)
async function mlbScoreMap(date, sportId = 1, tz = 'Asia/Seoul') {
  const map = {};
  const rank = s => s === 'live' ? 0 : s === 'finished' ? 1 : 2;
  for (const d of [date, mlbAddDays(date, -1), mlbAddDays(date, 1)]) {
    let sch;
    try { sch = await mlbFetch(`/api/v1/schedule?sportId=${sportId}&date=${d}&hydrate=linescore,probablePitcher`, 15000); } catch { continue; }
    const games = [];
    (sch.dates || []).forEach(dd => (dd.games || []).forEach(g => games.push(g)));
    await Promise.all(games.map(async g => {
      const hN = mlbNick(g.teams.home.team.name), aN = mlbNick(g.teams.away.team.name);
      if (!hN || !aN) return;
      // 🔑 같은 두 팀이 며칠 연속 붙는 시리즈 구분 위해 날짜(뷰어 타임존)까지 키에 포함
      const gYmd = g.gameDate ? ymdInTz(g.gameDate, tz) : d;
      const key = [hN, aN].sort().join('|') + '|' + gYmd;
      const st = (g.status && g.status.abstractGameState) || '';
      const dt = (g.status && g.status.detailedState) || '';
      const isLive = st === 'Live' && !/warmup|pre-?game|delayed start|scheduled|postponed/i.test(dt);
      const ls = g.linescore || {}, lt = ls.teams || {};
      // 🔢 이닝별 득점(연장 포함) — MLB StatsAPI linescore.innings 배열을 {이닝번호: 득점} 객체로. 10회 이상도 그대로 포함(추정 아님, 원문 값).
      const innObj = who => { const o = {}; (ls.innings || []).forEach(i => { if (i && i.num != null) { const v = i[who]; o[i.num] = (v && v.runs != null) ? v.runs : null; } }); return o; };
      const side = who => ({
        r: g.teams[who].score != null ? g.teams[who].score : (lt[who] && lt[who].runs != null ? lt[who].runs : null),
        h: lt[who] && lt[who].hits != null ? lt[who].hits : null,
        e: lt[who] && lt[who].errors != null ? lt[who].errors : null,
        bb: null,
        innings: innObj(who),
        pitcher: (g.teams[who].probablePitcher && g.teams[who].probablePitcher.fullName) || null,   // 예상 선발(며칠 전부터 제공)
        pitcherId: (g.teams[who].probablePitcher && g.teams[who].probablePitcher.id) || null,         // 선수 ID(얼굴 사진용)
        ...ppStat(g.teams[who].probablePitcher)                                                       // era / w / l (시즌 성적)
      });
      const hs = side('home'), as = side('away');
      // 사사구(BB)·안타 보정은 boxscore에서 (진행/종료 경기만 — 비용 절약)
      if (isLive || st === 'Final') {
        try {
          const box = await mlbFetch(`/api/v1/game/${g.gamePk}/boxscore`, 30000);
          const bt = who => (box.teams[who] && box.teams[who].teamStats && box.teams[who].teamStats.batting) || {};
          const bh = bt('home'), ba = bt('away');
          hs.bb = bh.baseOnBalls != null ? bh.baseOnBalls : null; if (hs.h == null) hs.h = bh.hits != null ? bh.hits : null;
          as.bb = ba.baseOnBalls != null ? ba.baseOnBalls : null; if (as.h == null) as.h = ba.hits != null ? ba.hits : null;
        } catch {}
      }
      // 진행 중 경기: 볼/스트라이크/아웃 + 주자(1·2·3루) — 카드(바깥)에서 바로 보이도록
      // 🔑 라이브일 땐 여기서 부른 최신 /linescore의 이닝/초말을 카드에도 사용 → 상세보기(=같은 /linescore)와 100% 일치 + 지연 없음
      let bso = null, liveInning = null, liveHalf = null;
      if (isLive) {
        try {
          const fl = await mlbFetch(`/api/v1/game/${g.gamePk}/linescore`, 8000);
          const off = fl.offense || {};
          bso = {
            balls: fl.balls != null ? fl.balls : null, strikes: fl.strikes != null ? fl.strikes : null, outs: fl.outs != null ? fl.outs : null,
            bases: { first: !!off.first, second: !!off.second, third: !!off.third },
            batter: off.batter ? off.batter.fullName : null
          };
          if (fl.currentInning != null) liveInning = fl.currentInning;
          if (fl.inningHalf) liveHalf = fl.inningHalf;
        } catch {}
      }
      const entry = {
        state: st === 'Final' ? 'finished' : isLive ? 'live' : 'scheduled',
        inning: liveInning != null ? liveInning : (ls.currentInning != null ? ls.currentInning : null),
        half: liveHalf || ls.inningHalf || null,
        byNick: { [hN]: hs, [aN]: as },
        bso,
        gameDate: g.gameDate || null, gamePk: g.gamePk,
        homeScore: (g.teams.home && g.teams.home.score), awayScore: (g.teams.away && g.teams.away.score), hN, aN
      };
      if (!map[key] || rank(entry.state) < rank(map[key].state)) map[key] = entry;
      // 🔑 B2: 팀쌍별 배열 인덱스 — 피드 보강에서 시작시각 ±90분 유일 매칭으로 '같은 날 다른 경기/시리즈' 오매칭 방지
      const pairKey = 'P|' + [hN, aN].sort().join('|');
      (map[pairKey] = map[pairKey] || []).push(entry);
    }));
  }
  return map;
}
// MLB 실시간 상태 (볼·스트라이크·아웃 · 주자 1/2/3루 · 현재 타자/투수 · R/H/E/사사구)
app.get('/api/mlb/live', async (req, res) => {
  const { home, away } = req.query;
  const date = req.query.date || new Date().toISOString().slice(0, 10);
  try {
    const f = await mlbFindGame(home, away, date);
    if (!f) return res.json({ found: false });
    const ls = await mlbFetch(`/api/v1/game/${f.gamePk}/linescore`, 8000);
    const off = ls.offense || {}, def = ls.defense || {}, tr = ls.teams || {};
    const mk = t => ({ r: (tr[t] && tr[t].runs != null) ? tr[t].runs : null, h: (tr[t] && tr[t].hits != null) ? tr[t].hits : null, e: (tr[t] && tr[t].errors != null) ? tr[t].errors : null, bb: null });
    let H = mk('home'), A = mk('away');
    let batterLine = null, pitcherLine = null;
    try {
      const box = await mlbFetch(`/api/v1/game/${f.gamePk}/boxscore`, 15000);
      const bb = t => { try { return box.teams[t].teamStats.batting.baseOnBalls; } catch { return null; } };
      H.bb = bb('home'); A.bb = bb('away');
      // 현재 타자/투수의 이 경기 성적 (0/3 0BB, 투구수 등)
      const offSide = (ls.inningHalf === 'Bottom') ? 'home' : 'away';
      const defSide = offSide === 'home' ? 'away' : 'home';
      if (off.batter && box.teams[offSide]) {
        const p = box.teams[offSide].players['ID' + off.batter.id];
        if (p && p.stats && p.stats.batting) { const s = p.stats.batting; batterLine = { ab: s.atBats ?? 0, h: s.hits ?? 0, k: s.strikeOuts ?? 0, bb: s.baseOnBalls ?? 0, hr: s.homeRuns ?? 0, rbi: s.rbi ?? 0 }; }
      }
      if (def.pitcher && box.teams[defSide]) {
        const p = box.teams[defSide].players['ID' + def.pitcher.id];
        if (p && p.stats && p.stats.pitching) { const s = p.stats.pitching; pitcherLine = { ip: s.inningsPitched ?? '0.0', k: s.strikeOuts ?? 0, er: s.earnedRuns ?? 0, np: s.numberOfPitches ?? s.pitchesThrown ?? null, h: s.hits ?? 0, bb: s.baseOnBalls ?? 0 }; }
      }
    } catch {}
    res.json({
      found: true,
      inning: ls.currentInning != null ? ls.currentInning : null,
      inningOrdinal: ls.currentInningOrdinal || null,
      half: ls.inningHalf || null,            // "Top" / "Bottom" / "Middle" / "End"
      balls: ls.balls != null ? ls.balls : null,
      strikes: ls.strikes != null ? ls.strikes : null,
      outs: ls.outs != null ? ls.outs : null,
      bases: { first: !!off.first, second: !!off.second, third: !!off.third },
      batter: off.batter ? off.batter.fullName : null,
      pitcher: def.pitcher ? def.pitcher.fullName : null,
      batterLine, pitcherLine,
      box: f.swap ? { home: A, away: H } : { home: H, away: A }
    });
  } catch (e) { res.status(502).json({ found: false, error: String(e.message || e) }); }
});
// ⚾ MLB 플레이별(투구 단위) — 이닝→타석→투구(볼/스트라이크/파울/카운트/구속)
app.get('/api/mlb/pbp', async (req, res) => {
  const { home, away } = req.query;
  const date = req.query.date || new Date().toISOString().slice(0, 10);
  try {
    const f = await mlbFindGame(home, away, date);
    if (!f) return res.json({ found: false });
    const pbp = await mlbFetch(`/api/v1/game/${f.gamePk}/playByPlay`, 10000);
    const plays = pbp.allPlays || [];
    // 선수 타순 맵(id → 타순 1~9) — boxscore battingOrder에서 (at-bat에 타순 표시용)
    const numById = {};
    try {
      const bx = await mlbFetch(`/api/v1/game/${f.gamePk}/boxscore`, 60000);
      for (const side of ['home', 'away']) {
        const players = (bx.teams && bx.teams[side] && bx.teams[side].players) || {};
        for (const k in players) {
          const p = players[k];
          if (p && p.person && p.battingOrder) { const bo = parseInt(p.battingOrder, 10); if (bo) numById[p.person.id] = Math.floor(bo / 100) || Math.round(bo / 100); }
        }
      }
    } catch (e) { /* 타순 없어도 진행 */ }
    const innMap = {};
    for (const p of plays) {
      const ab = p.about || {};
      let inn = ab.inning; if (inn == null) continue;
      let half = (ab.halfInning || '').toLowerCase() === 'bottom' ? 'bottom' : 'top';
      if (f.swap) half = half === 'top' ? 'bottom' : 'top';   // 우리 피드가 홈/원정 반대면 초·말 뒤집기
      const key = inn + '|' + half;
      const pitches = (p.playEvents || []).filter(ev => ev.isPitch).map(ev => {
        const call = (ev.details && ev.details.call && ev.details.call.code) || '';
        const c = ev.count || {};
        return { c: call, b: c.balls != null ? c.balls : null, s: c.strikes != null ? c.strikes : null, n: ev.pitchNumber || null, spd: (ev.pitchData && ev.pitchData.startSpeed) ? Math.round(ev.pitchData.startSpeed) : null };
      });
      const r = p.result || {}, mu = p.matchup || {};
      (innMap[key] = innMap[key] || []).push({
        batter: mu.batter ? mu.batter.fullName : '', pitcher: mu.pitcher ? mu.pitcher.fullName : '',
        num: (mu.batter && numById[mu.batter.id]) ? numById[mu.batter.id] : '',   // 타자 타순(1~9)
        event: r.event || '', desc: r.description || '', rbi: r.rbi || 0,
        np: pitches.length, pitches, complete: ab.isComplete !== false
      });
    }
    const innings = Object.keys(innMap).map(k => { const [inn, half] = k.split('|'); return { inn: Number(inn), half, plays: innMap[k] }; })
      .sort((a, b) => a.inn - b.inn || (a.half === 'top' ? -1 : 1));
    res.json({ found: true, innings });
  } catch (e) { res.status(502).json({ found: false, error: String(e.message || e) }); }
});
// MLB 선수 최근 경기 로그 (타자 hitting / 투수 pitching)
app.get('/api/mlb/player', async (req, res) => {
  const id = req.query.id, group = req.query.group === 'pitching' ? 'pitching' : 'hitting';
  if (!id) return res.status(400).json({ error: 'need id' });
  const season = new Date().getFullYear();
  try {
    const j = await mlbFetch(`/api/v1/people/${id}/stats?stats=gameLog&group=${group}&season=${season}`, 120000);
    const splits = (j.stats && j.stats[0] && j.stats[0].splits) || [];
    const games = splits.slice(-10).reverse().map(s => ({ date: s.date, opp: s.opponent ? s.opponent.name : '', home: s.isHome, stat: s.stat || {} }));
    res.json({ id, group, games });
  } catch (e) { res.status(502).json({ error: String(e.message || e), games: [] }); }
});
// MLB/LMB 경기 박스스코어 (투수 기록 + 타자 기록) — 경기정보방용
app.get('/api/mlb/boxscore', async (req, res) => {
  const { home, away } = req.query;
  const date = req.query.date || new Date().toISOString().slice(0, 10);
  const startIso = req.query.start || '';
  const hsQ = req.query.hs, asQ = req.query.as;
  try {
    const f = await mlbFindGame(home, away, date, startIso || undefined);
    if (!f) return res.json({ found: false });
    // 종료 경기: 채택한 StatsAPI 경기의 득점이 목록 점수(hs/as)와 다르면 다른 경기로 간주 → found:false
    if (f.st === 'Final' && hsQ != null && hsQ !== '' && asQ != null && asQ !== '') {
      const ourHome = f.swap ? f.awayScore : f.homeScore;
      const ourAway = f.swap ? f.homeScore : f.awayScore;
      if (ourHome != null && ourAway != null && (String(ourHome) !== String(hsQ) || String(ourAway) !== String(asQ))) {
        return res.json({ found: false, note: 'score-mismatch' });
      }
    }
    const box = await mlbFetch(`/api/v1/game/${f.gamePk}/boxscore`, 20000);
    // ⚾ 04: 공식 StatsAPI 원문만 전달. 미수신=null(가짜 0 금지), 실제 0은 보존. IP는 공식 문자열("5.1"=5⅓)로 그대로 전달(소수계산 금지).
    const side = t => {
      const T = box.teams[t] || {}, P = T.players || {};
      const pitchers = (T.pitchers || []).map(id => {
        const p = P['ID' + id] || {}, s = (p.stats && p.stats.pitching) || {};
        return { name: p.person ? p.person.fullName : '', ip: s.inningsPitched ?? null, np: s.numberOfPitches ?? s.pitchesThrown ?? null, strikes: s.strikes ?? null, h: s.hits ?? null, r: s.runs ?? null, er: s.earnedRuns ?? null, hr: s.homeRuns ?? null, k: s.strikeOuts ?? null, bb: s.baseOnBalls ?? null, era: s.era ?? null };
      });
      const batters = (T.batters || []).map(id => {
        const p = P['ID' + id] || {}, s = (p.stats && p.stats.batting) || {};
        return { name: p.person ? p.person.fullName : '', pos: p.position ? p.position.abbreviation : '', ab: s.atBats ?? null, r: s.runs ?? null, h: s.hits ?? null, bb: s.baseOnBalls ?? null, rbi: s.rbi ?? null, d2: s.doubles ?? null, d3: s.triples ?? null, hr: s.homeRuns ?? null, k: s.strikeOuts ?? null, sb: s.stolenBases ?? null, avg: s.avg ?? null };
      });
      const TS = T.teamStats || {}, tb = TS.batting || {}, tp = TS.pitching || {}, tf = TS.fielding || {};
      // ⚾ B3: teamStats의 avg/obp/slg/ops·era/whip은 StatsAPI 시즌 누적값 → 이 경기 값으로 재계산(IP는 아웃수 변환). 원문 미제공 필드·분모 0이면 null(채우지 않음). IP 문자열은 그대로 보존.
      const _n = v => (v == null || v === '') ? null : (isNaN(Number(v)) ? null : Number(v));
      const _outs = (ip => { const n = _n(ip); if (n == null) return null; const w = Math.floor(n); return w * 3 + Math.round((n - w) * 10); })(tp.inningsPitched);
      const _f3 = x => (x == null || isNaN(x)) ? null : (x >= 1 ? x.toFixed(3) : ('.' + Math.round(x * 1000).toString().padStart(3, '0')));
      const _f2 = x => (x == null || isNaN(x)) ? null : x.toFixed(2);
      const _ab = _n(tb.atBats), _h = _n(tb.hits), _bb = _n(tb.baseOnBalls), _tbz = _n(tb.totalBases), _hbp = _n(tb.hitByPitch), _sf = _n(tb.sacFlies);
      const gAvg = (_ab > 0 && _h != null) ? _f3(_h / _ab) : null;
      const gSlg = (_ab > 0 && _tbz != null) ? _f3(_tbz / _ab) : null;
      const _obpDen = (_ab != null && _bb != null && _hbp != null && _sf != null) ? (_ab + _bb + _hbp + _sf) : null;
      const gObp = (_obpDen && _obpDen > 0 && _h != null) ? _f3((_h + _bb + _hbp) / _obpDen) : null;
      const gOps = (gObp != null && gSlg != null) ? _f3(parseFloat(gObp) + parseFloat(gSlg)) : null;
      const _er = _n(tp.earnedRuns), _ph = _n(tp.hits), _pbb = _n(tp.baseOnBalls);
      const gEra = (_outs > 0 && _er != null) ? _f2(_er * 27 / _outs) : null;
      const gWhip = (_outs > 0 && _ph != null && _pbb != null) ? _f2((_ph + _pbb) * 3 / _outs) : null;
      const teamStats = {
        bat: { r: tb.runs ?? null, h: tb.hits ?? null, e: tf.errors ?? null, d2: tb.doubles ?? null, d3: tb.triples ?? null, hr: tb.homeRuns ?? null, ab: tb.atBats ?? null, rbi: tb.rbi ?? null, lob: tb.leftOnBase ?? null, sb: tb.stolenBases ?? null, k: tb.strikeOuts ?? null, bb: tb.baseOnBalls ?? null, avg: gAvg, obp: gObp, slg: gSlg, ops: gOps },
        pit: { ip: tp.inningsPitched ?? null, h: tp.hits ?? null, r: tp.runs ?? null, er: tp.earnedRuns ?? null, bb: tp.baseOnBalls ?? null, k: tp.strikeOuts ?? null, hr: tp.homeRuns ?? null, np: tp.numberOfPitches ?? null, strikes: tp.strikes ?? null, era: gEra, whip: gWhip }
      };
      return { team: T.team ? T.team.name : '', pitchers, batters, teamStats };
    };
    const hSide = side('home'), aSide = side('away');
    res.json({ found: true, home: f.swap ? aSide : hSide, away: f.swap ? hSide : aSide });
  } catch (e) { res.status(502).json({ found: false, error: String(e.message || e) }); }
});
// 팀 최근 10경기
async function mlbRecent(teamId, sportId, date) {
  if (!teamId) return [];
  const start = mlbAddDays(date, -30);
  let sch;
  try { sch = await mlbFetch(`/api/v1/schedule?sportId=${sportId}&teamId=${teamId}&startDate=${start}&endDate=${date}&gameType=R`, 300000); } catch { return []; }
  const games = [];
  (sch.dates || []).forEach(dd => (dd.games || []).forEach(g => games.push(g)));
  const fin = games.filter(g => (g.status && g.status.abstractGameState) === 'Final' && g.teams.home.score != null);
  fin.sort((a, b) => new Date(b.gameDate) - new Date(a.gameDate));
  return fin.slice(0, 10).map(g => {
    const isHome = g.teams.home.team.id === Number(teamId);
    const my = isHome ? g.teams.home : g.teams.away, op = isHome ? g.teams.away : g.teams.home;
    return { date: g.officialDate, opp: op.team.name, ts: my.score, os: op.score, win: my.score > op.score, gamePk: g.gamePk };
  });
}
// 특정 과거 경기의 이닝스코어 + 투수/타자 박스 (최근경기·맞대결 펼쳐보기)
app.get('/api/mlb/gamebox', async (req, res) => {
  const gp = req.query.gamePk;
  if (!gp) return res.status(400).json({ error: 'need gamePk' });
  try {
    const [ls, box] = await Promise.all([
      mlbFetch(`/api/v1/game/${gp}/linescore`, 86400000),
      mlbFetch(`/api/v1/game/${gp}/boxscore`, 86400000)
    ]);
    const innings = (ls.innings || []).map(i => ({ num: i.num, home: i.home ? i.home.runs : null, away: i.away ? i.away.runs : null }));
    const lt = ls.teams || {};
    const side = t => {
      const T = box.teams[t] || {}, P = T.players || {};
      const pitchers = (T.pitchers || []).map(id => { const p = P['ID' + id] || {}, s = (p.stats && p.stats.pitching) || {}; return { name: p.person ? p.person.fullName : '', ip: s.inningsPitched ?? '-', h: s.hits ?? 0, er: s.earnedRuns ?? 0, k: s.strikeOuts ?? 0 }; });
      const batters = (T.batters || []).map(id => { const p = P['ID' + id] || {}, s = (p.stats && p.stats.batting) || {}; return { name: p.person ? p.person.fullName : '', pos: p.position ? p.position.abbreviation : '', ab: s.atBats ?? 0, h: s.hits ?? 0, rbi: s.rbi ?? 0 }; });
      return { name: T.team ? T.team.name : '', r: lt[t] ? lt[t].runs : null, h: lt[t] ? lt[t].hits : null, e: lt[t] ? lt[t].errors : null, pitchers, batters };
    };
    res.json({ innings, home: side('home'), away: side('away') });
  } catch (e) { res.status(502).json({ error: String(e.message || e) }); }
});
// 선발(예상) 투수 시즌 성적
async function mlbPitcherSeason(id) {
  if (!id) return null;
  const season = new Date().getFullYear();
  try {
    const j = await mlbFetch(`/api/v1/people/${id}/stats?stats=season&group=pitching&season=${season}`, 3600000);
    const s = (j.stats && j.stats[0] && j.stats[0].splits && j.stats[0].splits[0] && j.stats[0].splits[0].stat) || {};
    return { w: s.wins ?? 0, l: s.losses ?? 0, era: s.era ?? '-', ip: s.inningsPitched ?? '-', k: s.strikeOuts ?? 0, bb: s.baseOnBalls ?? 0 };
  } catch { return { w: 0, l: 0, era: '-', ip: '-', k: 0, bb: 0 }; }
}
// 맞대결(H2H) — 두 팀 시즌 대결 기록
async function mlbH2H(homeId, awayId, sportId) {
  if (!homeId || !awayId) return [];
  const season = new Date().getFullYear();
  let sch;
  try { sch = await mlbFetch(`/api/v1/schedule?sportId=${sportId}&teamId=${homeId}&opponentId=${awayId}&season=${season}&gameType=R`, 600000); } catch { return []; }
  const games = [];
  (sch.dates || []).forEach(dd => (dd.games || []).forEach(g => games.push(g)));
  const fin = games.filter(g => (g.status && g.status.abstractGameState) === 'Final' && g.teams.home.score != null);
  fin.sort((a, b) => new Date(b.gameDate) - new Date(a.gameDate));
  return fin.slice(0, 8).map(g => ({ date: g.officialDate, home: g.teams.home.team.name, away: g.teams.away.team.name, hs: g.teams.home.score, as: g.teams.away.score, gamePk: g.gamePk }));
}
// 팀 순위표 (리그 순위/득실/연승)
async function mlbStandings(teamId, homeId, awayId) {
  if (!teamId) return null;
  const season = new Date().getFullYear();
  let leagueId;
  try { const t = await mlbFetch(`/api/v1/teams/${teamId}`, 3600000); leagueId = t.teams && t.teams[0] && t.teams[0].league && t.teams[0].league.id; } catch {}
  if (!leagueId) return null;
  let st;
  try { st = await mlbFetch(`/api/v1/standings?leagueId=${leagueId}&season=${season}&standingsTypes=regularSeason`, 600000); } catch { return null; }
  const rows = [];
  (st.records || []).forEach(rec => (rec.teamRecords || []).forEach(tr => {
    rows.push({ id: tr.team.id, name: tr.team.name, w: tr.wins, l: tr.losses, pct: tr.winningPercentage, rs: tr.runsScored ?? '-', ra: tr.runsAllowed ?? '-', streak: tr.streak ? tr.streak.streakCode : '' });
  }));
  rows.sort((a, b) => parseFloat(b.pct) - parseFloat(a.pct));
  rows.forEach((r, i) => { r.rank = i + 1; r.hl = (r.id === Number(homeId) || r.id === Number(awayId)); });
  return rows;
}
// 경기정보: 예상 선발투수 + 양팀 최근 10경기 + 맞대결 + 순위표
app.get('/api/mlb/info', async (req, res) => {
  const { home, away } = req.query;
  const date = req.query.date || new Date().toISOString().slice(0, 10);
  try {
    const f = await mlbFindGame(home, away, date);
    if (!f) return res.json({ found: false });
    const sportId = f.sportId || 1;
    const ourHomeId = f.swap ? f.awayId : f.homeId, ourAwayId = f.swap ? f.homeId : f.awayId;
    // 선발투수 (schedule + hydrate)
    let probable = { home: null, away: null };
    try {
      const sg = await mlbFetch(`/api/v1/schedule?sportId=${sportId}&gamePk=${f.gamePk}&hydrate=probablePitcher`, 120000);
      const g = sg.dates && sg.dates[0] && sg.dates[0].games && sg.dates[0].games[0];
      if (g) {
        const hp = g.teams.home.probablePitcher, ap = g.teams.away.probablePitcher;
        const [hs, as] = await Promise.all([
          hp ? mlbPitcherSeason(hp.id).then(s => ({ name: hp.fullName, ...s })) : null,
          ap ? mlbPitcherSeason(ap.id).then(s => ({ name: ap.fullName, ...s })) : null
        ]);
        probable = f.swap ? { home: as, away: hs } : { home: hs, away: as };
      }
    } catch {}
    const [rHome, rAway, h2h, standings] = await Promise.all([
      mlbRecent(ourHomeId, sportId, date),
      mlbRecent(ourAwayId, sportId, date),
      mlbH2H(ourHomeId, ourAwayId, sportId),
      mlbStandings(ourHomeId, ourHomeId, ourAwayId)
    ]);
    res.json({ found: true, probable, recent: { home: rHome, away: rAway }, h2h, standings });
  } catch (e) { res.status(502).json({ found: false, error: String(e.message || e) }); }
});

// ============================================================
//  YouTube 하이라이트 검색 (화면 내 재생용 · YouTube Data API v3)
//  ※ 무료 키를 환경변수 YT_API_KEY 에 넣으면 경기 하이라이트를 앱 안에서 바로 재생.
//    키 없으면 프론트가 YouTube 검색 링크로 폴백.
// ============================================================
const YT_KEY = (process.env.YT_API_KEY || process.env.YOUTUBE_API_KEY || 'AIzaSyC9Ot692beQz-Ci3V3V_LJJHZDomF7aqCU').trim();
app.get('/api/youtube', async (req, res) => {
  if (!YT_KEY) return res.json({ needKey: true });
  const q = (req.query.q || '').trim();
  if (!q) return res.status(400).json({ error: 'need q' });
  const ck = 'YT:' + q, hit = cache.get(ck);
  if (hit && Date.now() - hit.t < 3600000) return res.json(hit.v);   // 1시간 캐시(쿼터 절약)
  try {
    const url = `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&maxResults=1&order=relevance&videoEmbeddable=true&q=${encodeURIComponent(q)}&key=${YT_KEY}`;
    const r = await fetch(url); const j = await r.json();
    const it = (j.items || [])[0];
    const v = it ? { videoId: it.id.videoId, title: it.snippet.title } : { videoId: null };
    cache.set(ck, { t: Date.now(), v });
    res.json(v);
  } catch (e) { res.status(502).json({ error: String(e.message || e) }); }
});

// ============================================================
//  🎬 공식 하이라이트 자동 탐색 엔진 (YouTube Data API · 할당량 관리 · 검수 큐 · 오연결 제외)
//    원칙: 확인된 공식 채널 우선, 양 팀 제목 매칭·날짜 근접 종합. 불확실하면 자동노출 금지(검수 큐).
//    풀경기·인터뷰·예고·시뮬·라이브는 하이라이트로 취급하지 않음. 사용자 상세 조회 시 검색 반복 없음(배치만).
// ============================================================
// 공식 채널 레지스트리 = 시드(OFFICIAL_CHANNELS) + 관리자 추가(CFG.ytChannels). 확인된 채널만.
function ytChannels() { return (OFFICIAL_CHANNELS || []).concat(Array.isArray(CFG.ytChannels) ? CFG.ytChannels : []); }
function officialMatch2(channelId, authorUrl) {
  const cid = String(channelId || ''), au = String(authorUrl || '').toLowerCase();
  return ytChannels().find(o => (cid && cid === o.channelId) || (o.handle && au.indexOf(String(o.handle).toLowerCase()) >= 0)) || null;
}
// 일일 할당량(검색 1회=100 units, 무료 10000/day ≈ 100회). 안전 버짓.
const YT_DAILY_SEARCHES = Math.max(0, parseInt(process.env.YT_DAILY_SEARCHES || '80', 10));
let ytQuota = { day: '', used: 0 };
function ytDayKey() { return new Date().toISOString().slice(0, 10); }
function ytBudgetLeft() { const d = ytDayKey(); if (ytQuota.day !== d) ytQuota = { day: d, used: 0 }; return Math.max(0, YT_DAILY_SEARCHES - ytQuota.used); }
function ytUse(n) { const d = ytDayKey(); if (ytQuota.day !== d) ytQuota = { day: d, used: 0 }; ytQuota.used += n; }
function _hlNorm(s) { return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC').toLowerCase().replace(/[^a-z0-9가-힣]+/g, ' ').trim(); }   // v752: 'MÁLAGA'→'malaga'(악센트 제거 후 비교 — 이전엔 'm laga'로 갈라져 LALIGA 공식 영상이 후보에서 빠짐)
function _hlTokens(s) { return _hlNorm(s).split(' ').filter(w => w.length >= 3); }
const HL_BAD_RE = /(full\s*match|full\s*game(?!\s*highlights?)|entire\s*match|\breplay\b|다시보기|전체\s*경기|풀\s*경기|interview|인터뷰|press\s*conf|기자회견|preview|예고|pre[-\s]?match|simulation|시뮬|efootball|fifa\s*\d|pes\s*\d|live\s*stream|생중계)/i;
const HL_GOOD_RE = /(highlight|하이라이트|ハイライト|resumen|résumé|melhores momentos|集锦|全场集锦|goals?\b)/i;
function _hlExcluded(key, vid) { return HL_EXCLUDE.has('match:' + key) || (vid && HL_EXCLUDE.has('vid:' + vid)); }
// YouTube 검색(여러 후보). 할당량 차감 + 1h 캐시.
async function ytSearchList(q, maxResults) {
  if (!YT_KEY) return { items: [], needKey: true };
  const mr = Math.min(8, Math.max(1, maxResults || 5));
  const ck = 'YTL:' + mr + ':' + q, hit = cache.get(ck);
  if (hit && Date.now() - hit.t < 3600000) return hit.v;
  if (ytBudgetLeft() <= 0) return { items: [], budget: 0 };
  try {
    const url = `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&maxResults=${mr}&order=relevance&videoEmbeddable=true&q=${encodeURIComponent(q)}&key=${YT_KEY}`;
    const r = await fetch(url); const j = await r.json(); ytUse(1);
    if (j && j.error) return { items: [], apiError: (j.error.message || 'yt error') };
    const items = (j.items || []).map(it => ({ videoId: it.id && it.id.videoId, title: (it.snippet && it.snippet.title) || '', channelId: (it.snippet && it.snippet.channelId) || '', channelTitle: (it.snippet && it.snippet.channelTitle) || '', publishedAt: (it.snippet && it.snippet.publishedAt) || '' })).filter(x => x.videoId);
    const v = { items }; cache.set(ck, { t: Date.now(), v }); return v;
  } catch (e) { return { items: [], err: String((e && e.message) || e) }; }
}
// 🎬 영상 재생 가능성 확인: 임베드 허용(status.embeddable) + 국가(regionRestriction) 차단 여부. videos.list = 1 unit.
//   ⚠️ '임베드 국가 제한'(업로더가 특정 국가만 임베드 허용)은 API 미제공이라 완전히는 못 거름 → 프런트 폴백 병행.
const HL_REGION = (process.env.HL_REGION || 'KR').trim().toUpperCase();
async function ytVideoCheck(ids, region) {
  if (!YT_KEY || !ids || !ids.length) return {};
  if (ytBudgetLeft() <= 0) return {};
  region = (region || HL_REGION).toUpperCase();
  const ck = 'YTV:' + region + ':' + ids.slice(0, 50).join(','); const hit = cache.get(ck);
  if (hit && Date.now() - hit.t < 6 * 3600000) return hit.v;
  try {
    const url = `https://www.googleapis.com/youtube/v3/videos?part=contentDetails,status&id=${ids.slice(0, 50).join(',')}&key=${YT_KEY}`;
    const r = await fetch(url); const j = await r.json(); ytUse(1);
    const out = {};
    (j.items || []).forEach(v => {
      const emb = !v.status || v.status.embeddable !== false;
      const rr = (v.contentDetails && v.contentDetails.regionRestriction) || {};
      let okRegion = true;
      if (rr.blocked && rr.blocked.indexOf(region) >= 0) okRegion = false;
      if (rr.allowed && rr.allowed.indexOf(region) < 0) okRegion = false;
      out[v.id] = { embeddable: emb, okRegion, playable: emb && okRegion };
    });
    cache.set(ck, { t: Date.now(), v: out });
    return out;
  } catch (e) { return {}; }
}
// 경기↔영상 자동 매칭. status: registered|queued|none|exists|excluded|nobudget
async function hlAutoMatch(m) {
  const sport = String(m.sport || '').toLowerCase(), matchId = String(m.matchId || '');
  if (!sport || !matchId) return { status: 'none' };
  const key = hlKey(sport, matchId);
  if (HIGHLIGHTS.has(key)) return { status: 'exists' };
  if (HL_EXCLUDE.has('match:' + key)) return { status: 'excluded' };
  const home = m.home || '', away = m.away || '', league = m.league || '';
  if (!home || !away) return { status: 'none' };
  if (ytBudgetLeft() <= 0) return { status: 'nobudget' };
  const htok = _hlTokens(home), atok = _hlTokens(away);
  if (!htok.length || !atok.length) return { status: 'none' };
  const dateMs = m.dateMs || (m.date ? Date.parse(m.date) : 0);
  const sr = await ytSearchList(`${home} vs ${away} highlights ${league || ''}`.trim(), 6);
  if (sr.needKey) return { status: 'none', note: 'needKey' };
  if (sr.budget === 0) return { status: 'nobudget' };
  // 1차: 제목 매칭 통과 후보 수집(양 팀 + 하이라이트 키워드, 배제어 제외)
  const cands = [];
  for (const it of (sr.items || [])) {
    if (_hlExcluded(key, it.videoId)) continue;
    if (HL_BAD_RE.test(it.title)) continue;                     // 풀경기·인터뷰·예고·시뮬·라이브 배제
    const tn = _hlNorm(it.title);
    const hHit = htok.some(w => tn.indexOf(w) >= 0), aHit = atok.some(w => tn.indexOf(w) >= 0);
    if (!(hHit && aHit)) continue;                              // 양 팀 모두 제목에 있어야(오연결 방지)
    cands.push(it);
  }
  if (!cands.length) return { status: 'none' };
  // 2차: 재생 가능성 확인(임베드 허용 + 국가 차단 아님). 축구가 국가제한 채널로 오매칭되는 문제 방지.
  const chk = await ytVideoCheck(cands.map(c => c.videoId));
  let best = null, bestScore = 0, bestE = null, bestEScore = 0; const ranked = [];
  for (const it of cands) {
    const pc = chk[it.videoId];
    if (pc && pc.playable === false) continue;                  // 임베드 불가·국가 차단 영상은 자동 등록 후보에서 제외
    const off = officialMatch2(it.channelId, '');
    let score = 0;
    if (off) score += 5;
    if (HL_GOOD_RE.test(it.title)) score += 2;
    if (dateMs && it.publishedAt) { const dd = (Date.parse(it.publishedAt) - dateMs) / 86400000; if (dd >= -1 && dd <= 10) score += 2; else if (dd < -2 || dd > 30) score -= 3; }  // 게시일만으로 판단 금지 → 경기일 근접 가점
    if (pc && pc.playable) score += 1;                          // 재생 확인된 영상 가점
    if (score > bestScore) { bestScore = score; best = Object.assign({ off }, it); }
    if (off && score > 0) { ranked.push({ videoId: it.videoId, score }); if (score > bestEScore) { bestEScore = score; bestE = Object.assign({ off }, it); } }
  }
  // v752: 첫(최고점) 후보가 비공식이어도 탐색을 멈추지 않음 — 공식·승인 채널의 적격 영상이 있으면 그 영상을 선택.
  if (bestE) { best = bestE; bestScore = bestEScore; }
  if (!best) return { status: 'none' };
  const _isOff = !!(best.off && best.off.kind !== 'approved'), _isAppr = !!(best.off && best.off.kind === 'approved');
  const base = { key, sport, matchId, official: _isOff, approved: _isAppr, officialName: best.off ? (best.off.name || '') : '', videoId: best.videoId, url: 'https://www.youtube.com/watch?v=' + best.videoId, title: best.title, channel: best.channelTitle, channelId: best.channelId, authorUrl: '', thumb: `https://i.ytimg.com/vi/${best.videoId}/hqdefault.jpg`, official: _isOff, officialName: best.off ? best.off.name : '', home, away, league, score: bestScore, publishedAt: best.publishedAt, alts: ranked.sort((a, b) => b.score - a.score).slice(0, 4) };
  // 확신(공식 채널 + 점수 충분) → 자동 등록. 아니면 검수 큐.
  if (_isOff && bestScore >= 7) {
    const doc = Object.assign({}, base, { addedAt: Date.now(), updatedAt: Date.now(), auto: true });
    HIGHLIGHTS.set(key, doc);
    if (highlightsCol) highlightsCol.updateOne({ key }, { $set: doc }, { upsert: true }).catch(() => {});
    HL_QUEUE.delete(key); if (hlQueueCol) hlQueueCol.deleteOne({ key }).catch(() => {});
    return { status: 'registered', highlight: hlPublic(doc) };
  }
  const q = Object.assign({}, base, { queuedAt: Date.now() });
  HL_QUEUE.set(key, q); if (hlQueueCol) hlQueueCol.updateOne({ key }, { $set: q }, { upsert: true }).catch(() => {});
  return { status: 'queued', candidate: q };
}
// 🎬 사용자 상세 조회 시 1회 자동 탐색(경기당 가드). "매 조회마다 검색"을 막기 위해 경기당 6h 캐시.
//   등록분/큐/제외/할당량을 모두 존중. 확신 시 등록, 애매하면 후보 반환(프런트에서 카드 표시).
const _hlTried = new Map();   // key -> ts
async function hlLookupOnce(m) {
  const key = hlKey(m.sport, m.matchId);
  if (HIGHLIGHTS.has(key)) return { highlight: hlPublic(HIGHLIGHTS.get(key)) };
  if (HL_EXCLUDE.has('match:' + key)) return { status: 'excluded' };
  const _qc = HL_QUEUE.get(key);
  // v752: 큐에 든 후보가 공식·승인 채널이 아니면(=화면에 못 내보냄) 6시간 간격으로 다시 탐색 — 이전엔 첫 비공식 후보가 큐에 영구히 남아 재탐색이 멈춤.
  if (_qc && officialMatch2(_qc.channelId, _qc.authorUrl)) return { candidate: _qc };
  const last = _hlTried.get(key); if (last && (Date.now() - last) < 6 * 3600e3) return _qc ? { candidate: _qc } : { status: 'tried' };
  _hlTried.set(key, Date.now());
  if (_hlTried.size > 2000) { const now = Date.now(); for (const [k, t] of _hlTried) { if (now - t > 12 * 3600e3) _hlTried.delete(k); } }
  if (!YT_KEY || ytBudgetLeft() <= 0) return { status: 'nobudget' };
  const r = await hlAutoMatch(m);
  if (r.status === 'registered') return { highlight: r.highlight };
  if (r.status === 'queued') return { candidate: r.candidate };
  return r;
}
function _hlFeedFinished(g) {
  if (!g) return false;
  if (Number(g.status_id) === 8) return true;
  const s = String(g.status || g.statusLong || g.statusText || '').toUpperCase();
  if (/\b(FT|AET|PEN|AP|AOT|END|FINISHED|FINAL|FULL[-\s]?TIME)\b/.test(s) || s.indexOf('종료') >= 0) return true;
  return false;
}
function _ymdSeoul(off) { return new Date(Date.now() + (off || 0) * 86400000).toISOString().slice(0, 10); }
const HL_SPORTS = ['football', 'basketball', 'baseball', 'volleyball', 'hockey', 'esports'].filter(sportOn);   // v679: 중단 종목 하이라이트 자동 스캔 제외
let _hlScanBusy = false, _hlLastScan = 0, _hlLastResult = null;
// 배치 스캔: 종료 경기(피드) 중 미등록·미제외·미대기 건을 할당량 내에서 자동 매칭.
async function hlAutoScan(opts) {
  opts = opts || {}; const cap = opts.max || 12;
  if (_hlScanBusy) return { busy: true };
  if (!YT_KEY) return { needKey: true };
  if (ytBudgetLeft() <= 0) return { budget: 0, note: 'daily quota exhausted' };
  _hlScanBusy = true;
  let scanned = 0, registered = 0, queued = 0, skipped = 0;
  try {
    const tz = 'Asia/Seoul', dates = [_ymdSeoul(0), _ymdSeoul(-1)];
    outer:
    for (const sport of HL_SPORTS) {
      for (const date of dates) {
        let v = null; try { v = await fullGamesCached(sport, date, tz); } catch (_) {}
        for (const g of ((v && v.games) || [])) {
          if (!_hlFeedFinished(g)) continue;
          const id = String(g.id || ''); if (!id) continue;
          const key = hlKey(sport, id);
          if (HIGHLIGHTS.has(key) || HL_QUEUE.has(key) || HL_EXCLUDE.has('match:' + key)) { skipped++; continue; }
          if (ytBudgetLeft() <= 0) break outer;
          scanned++;
          const r = await hlAutoMatch({ sport, matchId: id, home: g.home, away: g.away, league: g.league, date: g.date || date });
          if (r.status === 'registered') registered++; else if (r.status === 'queued') queued++;
          if (registered + queued >= cap) break outer;
        }
      }
    }
  } catch (e) {} finally { _hlScanBusy = false; }
  _hlLastScan = Date.now(); _hlLastResult = { scanned, registered, queued, skipped, budgetLeft: ytBudgetLeft(), at: _hlLastScan };
  return _hlLastResult;
}
// 서버 스케줄러: 플래그(flags.hlAuto) ON + 키 있을 때 10분마다 소량 스캔(할당량 보호). 라이브 갱신과 분리.
setInterval(() => { try { if (CFG.flags && CFG.flags.hlAuto && YT_KEY && ytBudgetLeft() > 0) hlAutoScan({ max: 8 }).catch(() => {}); } catch (_) {} }, 10 * 60000);

// 관리자: 자동탐색 상태(할당량·큐·제외·채널·마지막 스캔)
app.get('/api/admin/highlight/status', (req, res) => {
  if (!adminOK(req)) return res.status(401).json({ ok: false });
  res.json({ ok: true, ytKey: !!YT_KEY, auto: !!(CFG.flags && CFG.flags.hlAuto), budget: { daily: YT_DAILY_SEARCHES, left: ytBudgetLeft(), used: ytQuota.used, day: ytQuota.day }, queue: HL_QUEUE.size, excluded: HL_EXCLUDE.size, highlights: HIGHLIGHTS.size, channels: ytChannels(), lastScan: _hlLastResult });
});
// 관리자: 지금 자동스캔 실행
app.post('/api/admin/highlight/autoscan', async (req, res) => {
  if (!adminOK(req)) return res.status(401).json({ ok: false });
  const r = await hlAutoScan({ max: Math.min(30, Math.max(1, +(req.body && req.body.max) || 12)) });
  res.json({ ok: true, result: r });
});
// 관리자: 검수 대기 큐 목록
app.get('/api/admin/highlight/queue', (req, res) => {
  if (!adminOK(req)) return res.status(401).json({ ok: false });
  res.json({ ok: true, count: HL_QUEUE.size, items: Array.from(HL_QUEUE.values()).sort((a, b) => (b.queuedAt || 0) - (a.queuedAt || 0)).map(hlPublic) });
});
// 관리자: 큐 승인 → 하이라이트 등록
app.post('/api/admin/highlight/queue/approve', (req, res) => {
  if (!adminOK(req)) return res.status(401).json({ ok: false });
  const key = hlKey((req.body || {}).sport, (req.body || {}).matchId);
  const c = HL_QUEUE.get(key); if (!c) return res.json({ ok: false, error: '큐에 없습니다.' });
  const doc = Object.assign({}, c, { addedAt: Date.now(), updatedAt: Date.now(), auto: true }); delete doc.queuedAt;
  HIGHLIGHTS.set(key, doc); if (highlightsCol) highlightsCol.updateOne({ key }, { $set: doc }, { upsert: true }).catch(() => {});
  HL_QUEUE.delete(key); if (hlQueueCol) hlQueueCol.deleteOne({ key }).catch(() => {});
  res.json({ ok: true, highlight: hlPublic(doc) });
});
// 관리자: 큐 반려(+옵션: 영상/경기 제외해 재등록 방지)
app.post('/api/admin/highlight/queue/reject', (req, res) => {
  if (!adminOK(req)) return res.status(401).json({ ok: false });
  const b = req.body || {}; const key = hlKey(b.sport, b.matchId);
  const c = HL_QUEUE.get(key);
  HL_QUEUE.delete(key); if (hlQueueCol) hlQueueCol.deleteOne({ key }).catch(() => {});
  if (b.exclude) { const vids = ['match:' + key]; if (c && c.videoId) vids.push('vid:' + c.videoId); vids.forEach(x => { HL_EXCLUDE.add(x); if (hlExcludeCol) hlExcludeCol.updateOne({ _id: x }, { $set: { at: Date.now() } }, { upsert: true }).catch(() => {}); }); }
  res.json({ ok: true });
});
// 관리자: 오연결 제외(등록·큐 제거 + 재등록 방지). {sport, matchId, videoId?, excludeVideo?}
app.post('/api/admin/highlight/exclude', (req, res) => {
  if (!adminOK(req)) return res.status(401).json({ ok: false });
  const b = req.body || {}; const key = hlKey(b.sport, b.matchId);
  const cur = HIGHLIGHTS.get(key) || HL_QUEUE.get(key);
  const vid = b.videoId || (cur && cur.videoId) || '';
  HIGHLIGHTS.delete(key); if (highlightsCol) highlightsCol.deleteOne({ key }).catch(() => {});
  HL_QUEUE.delete(key); if (hlQueueCol) hlQueueCol.deleteOne({ key }).catch(() => {});
  const ids = ['match:' + key]; if (vid && b.excludeVideo !== false) ids.push('vid:' + vid);
  ids.forEach(x => { HL_EXCLUDE.add(x); if (hlExcludeCol) hlExcludeCol.updateOne({ _id: x }, { $set: { at: Date.now() } }, { upsert: true }).catch(() => {}); });
  res.json({ ok: true, excluded: ids });
});
app.post('/api/admin/highlight/unexclude', (req, res) => {
  if (!adminOK(req)) return res.status(401).json({ ok: false });
  const id = String((req.body || {}).id || ''); if (!id) return res.json({ ok: false });
  HL_EXCLUDE.delete(id); if (hlExcludeCol) hlExcludeCol.deleteOne({ _id: id }).catch(() => {});
  res.json({ ok: true });
});
// 관리자: 공식 채널 레지스트리(확인된 채널만 등록). seed는 읽기전용, 관리자추가분만 수정.
app.get('/api/admin/ytchannels', (req, res) => {
  if (!adminOK(req)) return res.status(401).json({ ok: false });
  res.json({ ok: true, seed: OFFICIAL_CHANNELS, custom: CFG.ytChannels || [] });
});
app.post('/api/admin/ytchannels', async (req, res) => {
  if (!adminOK(req)) return res.status(401).json({ ok: false });
  if (!cfgGuard(res)) return;
  const b = req.body || {}; const channelId = String(b.channelId || '').trim(), name = String(b.name || '').trim(), league = String(b.league || '').trim(), handle = String(b.handle || '').trim();
  if (!/^UC[0-9A-Za-z_-]{22}$/.test(channelId)) return res.json({ ok: false, error: '유효한 YouTube 채널 ID(UC…)가 아닙니다.' });
  CFG.ytChannels = (CFG.ytChannels || []).filter(c => c.channelId !== channelId);
  const kind = ['approved', 'league', 'club'].indexOf(String(b.kind || '')) >= 0 ? String(b.kind) : 'league';   // v752: 운영자 승인 유튜버는 kind:'approved'('하이라이트'로 표시)
  CFG.ytChannels.push({ league, name: name || league || channelId, channelId, handle, kind, addedAt: Date.now() });
  CFG.updatedAt = Date.now();
  const _sv = await cfgSave({ ytChannels: CFG.ytChannels, updatedAt: CFG.updatedAt });
  res.json({ ok: true, saved: _sv.saved, saveError: _sv.error, custom: CFG.ytChannels });
});
app.delete('/api/admin/ytchannels', async (req, res) => {
  if (!adminOK(req)) return res.status(401).json({ ok: false });
  if (!cfgGuard(res)) return;
  const channelId = String((req.query && req.query.channelId) || (req.body && req.body.channelId) || '').trim();
  CFG.ytChannels = (CFG.ytChannels || []).filter(c => c.channelId !== channelId); CFG.updatedAt = Date.now();
  const _sv = await cfgSave({ ytChannels: CFG.ytChannels, updatedAt: CFG.updatedAt });
  res.json({ ok: true, saved: _sv.saved, saveError: _sv.error, custom: CFG.ytChannels });
});

// ============================================================
//  커뮤니티 게시판 (자유 / 수익인증 / 손실인증)
//  ※ 메모리 저장(서버 재시작 시 초기화). DB 붙이면 영구 저장 가능.
// ============================================================
const BOARDS = ['free', 'profit', 'loss'];
const posts = { free: [], profit: [], loss: [] };
let postSeq = 1;
// 샘플 시드 글 없음 — 언어 혼선 방지(각 언어 UI에서 하드코딩 한국어가 보이지 않도록). 첫 글은 사용자가 작성.

app.get('/api/posts', (req, res) => {
  const b = BOARDS.includes(req.query.board) ? req.query.board : 'free';
  res.json({ board: b, posts: posts[b].slice(-200).reverse() });
});
app.post('/api/posts', (req, res) => {
  const { board = 'free', name = '익명', title = '', text = '' } = req.body || {};
  if (!BOARDS.includes(board)) return res.status(400).json({ error: 'bad board' });
  const t = String(title).trim().slice(0, 80), x = String(text).trim().slice(0, 1000);
  if (!t && !x) return res.status(400).json({ error: 'empty' });
  const p = { id: postSeq++, name: String(name).slice(0, 20) || '익명', title: t || '(제목 없음)', text: x, ts: Date.now(), up: 0 };
  posts[board].push(p);
  if (posts[board].length > 1000) posts[board].shift();
  res.json({ ok: true, post: p });
});
app.post('/api/posts/like', (req, res) => {
  const { board, id } = req.body || {};
  const arr = posts[board] || [];
  const p = arr.find(x => x.id === Number(id));
  if (p) p.up++;
  res.json({ ok: true, up: p ? p.up : 0 });
});

// ============================================================
//  WebSocket · 채팅 + 접속인원(presence)
// ============================================================
const wss = new WebSocketServer({ server, path: '/ws' });
// room -> Set<ws>
const rooms = new Map();
const HISTORY = new Map(); // room -> 최근 메시지 배열(최대 30)

function roomSet(room) { if (!rooms.has(room)) rooms.set(room, new Set()); return rooms.get(room); }
function presence(room) { return roomSet(room).size; }
function totalOnline() { let n = 0; for (const s of rooms.values()) n += s.size; return n; }
// 📡 재배포 직후 숫자가 꺼지지 않게: 부팅 후 3분 동안은 '직전 접속수(바닥값)'를 선형 감쇠시키며 깔아준다.
//    실제 소켓이 재연결되며 raw가 차오르면 max로 자연스럽게 실수치로 넘어간다. 3분 지나면 순수 raw.
function livePresence() {
  const raw = totalOnline();
  if (_presenceFloor > 0) {
    const age = Date.now() - _bootAt, DECAY = 180000;
    if (age < DECAY) { const floor = Math.round(_presenceFloor * (1 - age / DECAY)); if (floor > raw) return floor; }
  }
  return raw;
}
function broadcast(room, obj) {
  const msg = JSON.stringify(obj);
  for (const c of roomSet(room)) { if (c.readyState === 1) c.send(msg); }
}
function sendPresence(room) {
  broadcast(room, { type: 'presence', room, count: presence(room), total: livePresence() });
}
// 접속수 주기 저장(재시작 시 바닥값으로 복원) + 전체방 주기 브로드캐스트(숫자가 매끄럽게 실수치로 수렴)
setInterval(() => { try { const n = totalOnline(); if (n > 0 && configCol) configCol.updateOne({ _id: 'presence' }, { $set: { n, at: Date.now() } }, { upsert: true }).catch(() => {}); } catch (_) {} }, 30000);
setInterval(() => { try { sendPresence('all'); } catch (_) {} }, 30000);

// 게스트 닉네임: 영어 단어 + 숫자 (한글 랜덤 사용 안 함)
const ADJ = ['Cool', 'Lucky', 'Sharp', 'Bold', 'Swift', 'Prime', 'Star', 'Ace', 'Mega', 'Epic', 'Pro', 'Neo'];
const NOUN = ['Fan', 'Picker', 'Scout', 'Analyst', 'Watcher', 'Bettor', 'Player', 'Fanatic', 'Supporter', 'Guru'];
function guestName() { return ADJ[Math.random()*ADJ.length|0] + NOUN[Math.random()*NOUN.length|0] + (Math.random()*9000+1000|0); }

wss.on('error', () => { METRICS.ws.fails++; });
wss.on('connection', (ws) => {
  METRICS.ws.connects++;
  ws.on('error', () => { METRICS.ws.fails++; });
  ws.room = 'all';
  ws.name = guestName();
  roomSet(ws.room).add(ws);
  ws.send(JSON.stringify({ type: 'welcome', name: ws.name, room: ws.room, history: HISTORY.get(ws.room) || [] }));
  sendPresence(ws.room);

  ws.on('message', (buf) => {
    let m; try { m = JSON.parse(buf.toString()); } catch { return; }

    if (m.type === 'join') {
      // 방 이동 (전경기대화방 'all' 또는 경기별 'event:{id}')
      roomSet(ws.room).delete(ws);
      const prev = ws.room;
      ws.room = String(m.room || 'all');
      roomSet(ws.room).add(ws);
      sendPresence(prev); sendPresence(ws.room);
      const existing = HISTORY.get(ws.room) || [];
      if (ws.room.startsWith('event:')) {
        // 경기방: 이전 회차 요약을 재구성해 히스토리 앞에 붙여 전송 (늦게 들어와도 처음부터 보임)
        const gid = ws.room.slice(6), room = ws.room;
        buildRecap(gid).then(recap => {
          if (ws.readyState === 1 && ws.room === room) ws.send(JSON.stringify({ type: 'joined', room, history: [...recap, ...existing] }));
        }).catch(() => {
          if (ws.readyState === 1 && ws.room === room) ws.send(JSON.stringify({ type: 'joined', room, history: existing }));
        });
      } else {
        ws.send(JSON.stringify({ type: 'joined', room: ws.room, history: existing }));
      }
    }

    if (m.type === 'chat') {
      const text = String(m.text || '').slice(0, 300).trim();
      if (!text) return;
      const out = { type: 'chat', room: ws.room, name: ws.name, text, ts: Date.now() };
      const h = HISTORY.get(ws.room) || []; h.push(out); if (h.length > 30) h.shift(); HISTORY.set(ws.room, h);
      broadcast(ws.room, out);
    }

    if (m.type === 'name' && m.name) {
      ws.name = String(m.name).slice(0, 20);
      ws.send(JSON.stringify({ type: 'renamed', name: ws.name }));
    }
  });

  ws.on('close', () => {
    METRICS.ws.disconnects++;
    roomSet(ws.room).delete(ws);
    sendPresence(ws.room);
  });
});

// ============================================================
//  🔔 웹 푸시 (앱을 완전히 닫아도 오는 알림) · Web Push + VAPID
//  · 관심팀 경기의 시작/득점/종료/라인업/퇴장을 서버가 감지 → 구독자에게 푸시
//  · ⚠️ 무료 Render는 15분 후 잠들어 감지가 끊김 → 상시 서버(유료) 권장
// ============================================================
// 🔐 VAPID 키는 '환경변수 전용' — 하드코딩/폴백 금지(소스·ZIP에 개인키 노출 방지).
//    VAPID_PUBLIC/VAPID_PRIVATE 미설정 시 푸시를 비활성(PUSH_ON=false)으로 두고, 임의 키를 쓰지 않는다.
//    ⚠️ 배포 전 운영 환경변수에 VAPID_PUBLIC·VAPID_PRIVATE(로테이션된 새 키)를 반드시 설정할 것. 미설정 시 알림 미동작.
const VAPID_PUBLIC = process.env.VAPID_PUBLIC || '';
const VAPID_PRIVATE = process.env.VAPID_PRIVATE || '';
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:admin@liveup.fans';
let PUSH_ON = false;
if (VAPID_PUBLIC && VAPID_PRIVATE) {
  try { webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC, VAPID_PRIVATE); PUSH_ON = true; }
  catch (e) { console.log('web-push init fail', e.message); }
} else {
  console.log('[push] VAPID env 미설정 → 웹푸시 비활성화(VAPID_PUBLIC/VAPID_PRIVATE 환경변수 설정 필요)');
}

// 구독 저장 (메모리: 재시작 시 초기화 → 클라가 다시 구독). endpoint를 키로.
const subs = new Map();   // endpoint -> { sub, fav:[teams], prefs:{}, lang }
function nick(s) { return String(s || '').toLowerCase().replace(/[.]/g, '').trim(); }
function favMatch(favArr, name) {
  const n = nick(name); return (favArr || []).some(f => { const nf = nick(f); return nf && (n === nf || n.includes(nf) || nf.includes(n)); });
}

function pushNormFavGames(arr) {   // ['football:ts123', ...] → [{sport,id}] (최대 200개, 형식 검사)
  const out = [], seen = new Set();
  (Array.isArray(arr) ? arr : []).forEach(k => { const m = /^([a-z]+):([A-Za-z0-9_-]{2,40})$/.exec(String(k || '')); if (!m) return; const key = m[1] + ':' + m[2]; if (seen.has(key)) return; seen.add(key); out.push({ sport: m[1], id: m[2] }); });
  return out.slice(0, 200);
}
function recWants(rec, sport, g) {   // 관심 팀 또는 관심 경기(같은 종목·같은 경기 ID)
  if (favMatch(rec.fav, g.home) || favMatch(rec.fav, g.away)) return true;
  return (rec.favGames || []).some(x => x.sport === sport && String(x.id) === String(g.id));
}
app.get('/api/push/key', (req, res) => res.json({ key: VAPID_PUBLIC, enabled: PUSH_ON }));
app.post('/api/push/subscribe', (req, res) => {
  const { subscription, fav, prefs, lang } = req.body || {};
  if (!subscription || !subscription.endpoint || !subscription.keys || !subscription.keys.p256dh || !subscription.keys.auth) return res.status(400).json({ ok: false, reason: 'bad-subscription' });
  if (!PUSH_ON) return res.status(503).json({ ok: false, reason: 'push-disabled' });
  /* v744 (알림 복구): 관심 '경기' 번호(종목:경기ID)와 '시작 N분 전' 설정을 함께 저장 — 관심 팀 없이 경기만 등록한 폰도 경기 알림을 받게. */
  let favGames = pushNormFavGames(req.body && req.body.favGames);
  /* v747: 기기가 관심 경기 목록을 '읽지 못함/기록 없음'(favGamesKeep)이면 빈 목록으로 덮어쓰지 않고 기존 알림 대상을 유지 → 응답 목록으로 기기 쪽 복원.
     사용자가 전부 해제한 빈 목록(favGamesKeep 없음)은 그대로 비움. */
  const _prev = subs.get(subscription.endpoint);
  const keepFav = !!(req.body && req.body.favGamesKeep) && !favGames.length && _prev && Array.isArray(_prev.favGames) && _prev.favGames.length;
  if (keepFav) favGames = _prev.favGames.slice();
  const pr = Object.assign({}, prefs || {}); pr.preMin = [5, 10, 30].includes(+pr.preMin) ? +pr.preMin : 10; pr.pre = !!pr.pre;
  const isNew = !subs.has(subscription.endpoint);
  subs.set(subscription.endpoint, { sub: subscription, fav: fav || [], favGames, prefs: pr, lang: lang || 'en' });
  if (subsCol) subsCol.updateOne({ endpoint: subscription.endpoint }, { $set: { endpoint: subscription.endpoint, sub: subscription, fav: fav || [], favGames, prefs: pr, lang: lang || 'en', at: new Date() } }, { upsert: true }).catch(e => console.error('[DB] sub 저장 실패:', e.message));
  res.json({ ok: true, registered: true, isNew, count: subs.size, favTeams: (fav || []).length, favGames: favGames.length, favGamesKept: !!keepFav, favGamesList: favGames.map(x => x.sport + ':' + x.id), preMin: pr.pre ? pr.preMin : null });
});
app.post('/api/push/unsubscribe', (req, res) => {
  const ep = req.body && req.body.endpoint; if (ep) subs.delete(ep);
  if (subsCol && ep) subsCol.deleteOne({ endpoint: ep }).catch(() => {});
  res.json({ ok: true });
});
app.get('/api/push/status', (req, res) => res.json({ enabled: PUSH_ON, subscribers: subs.size, publicKey: VAPID_PUBLIC.slice(0, 12) + '…' }));

// 🔎 알림 진단(관리자 전용) — 미수신 원인 추적용. 구독의 관심팀·알림종류·언어와 파이프라인 상태를 본다.
//    ⚠️ 구독 인증값(keys.p256dh/auth)·VAPID 키는 절대 반환하지 않는다(엔드포인트는 뒤 12자만).
app.get('/api/push/diag', (req, res) => {
  if (!ADMIN_KEY || (req.query.key || '') !== ADMIN_KEY) return res.status(403).json({ ok: false, error: 'forbidden' });
  const list = [...subs.entries()].map(([ep, r]) => ({ epTail: String(ep).slice(-12), fav: r.fav || [], favGames: (r.favGames || []).map(x => x.sport + ':' + x.id), prefs: r.prefs || {}, lang: r.lang || 'en' }));
  res.json({
    ok: true, pushOn: PUSH_ON, apisportsKeySet: !!APISPORTS_KEY, pushSports: PUSH_SPORTS,
    subscribers: subs.size, lastTickAt: _pushLastTick ? new Date(_pushLastTick).toISOString() : null,
    lastTickFav: _pushLastTickFav, sent: _pushSent, failed: _pushFail, subs: list
  });
});
// 🔔 자기 자신에게만 보내는 테스트 알림 — 이미 등록된 '그 구독 1건'에만 발송(브로드캐스트 아님).
//    대상 지정: ①body.endpoint(정확한 전체값) 또는 ②관리자키 + body.epTail/쿼리 epTail(진단에 보이는 뒤 12자).
//    실패를 성공으로 처리하지 않고 실제 상태코드를 반환. 키·인증값은 노출하지 않음.
/* v744: 화면의 '테스트 알림' 버튼이 없는 경로(/api/push/test)를 불러 항상 실패하던 문제 — 같은 처리로 연결(예전 화면 호환). 실패 단계(stage)를 함께 돌려줌. */
app.post(['/api/push/selftest', '/api/push/test'], async (req, res) => {
  if (!PUSH_ON) return res.json({ ok: false, stage: 'server', reason: 'push-disabled' });
  const body = req.body || {};
  let ep = body.endpoint;
  // epTail로 지정 시 관리자키 필요(타인 구독 탐색 방지). 뒤 12자가 일치하는 구독 1건만 대상.
  if (!ep && (body.epTail || req.query.epTail)) {
    if (!ADMIN_KEY || (body.key || req.query.key || '') !== ADMIN_KEY) return res.status(403).json({ ok: false, reason: 'forbidden' });
    const tail = String(body.epTail || req.query.epTail);
    const hits = [...subs.keys()].filter(k => k.endsWith(tail));
    if (hits.length === 1) ep = hits[0];
    else if (hits.length > 1) return res.status(409).json({ ok: false, reason: 'ambiguous-epTail' });
  }
  if (!ep || !subs.has(ep)) return res.status(404).json({ ok: false, stage: 'register', reason: 'subscription-not-found' });
  const rec = subs.get(ep);
  const nT = (rec.fav || []).length, nG = (rec.favGames || []).length;
  const tb = { ko: ['🔔 LIVE UP 테스트 알림', '이 기기에서 알림을 받을 수 있습니다' + (nT + nG ? ` · 관심 팀 ${nT} · 관심 경기 ${nG}` : ' · 관심 팀·경기를 추가하면 경기 알림이 옵니다')],
               en: ['🔔 LIVE UP test', 'Notifications work on this device' + (nT + nG ? ` · ${nT} teams · ${nG} matches` : ' · add teams or matches to get match alerts')] }[rec.lang === 'ko' ? 'ko' : 'en'];
  const payload = JSON.stringify({ title: tb[0], body: tb[1], gameId: '', sport: '', kind: 'test', tag: 'liveup-test-' + Date.now() });
  try { const r = await webpush.sendNotification(rec.sub, payload, { TTL: 300 }); res.json({ ok: true, stage: 'sent', statusCode: (r && r.statusCode) || 201 }); }
  catch (err) {
    const code = err && err.statusCode;
    if (code === 404 || code === 410) { subs.delete(ep); if (subsCol) subsCol.deleteOne({ endpoint: ep }).catch(() => {}); }
    res.json({ ok: false, stage: 'send', statusCode: code || null, reason: code === 410 || code === 404 ? 'expired-subscription' : (code === 403 || code === 401 ? 'auth-failed(key-mismatch?)' : 'send-failed') });
  }
});

// 다국어 푸시 문구 (서버측 최소 사전) — 폰 기본 알림(작은 2줄). 시안: 킥오프 / ⚽ 골! · 86′ / VAR · 득점 취소 · 33′
const PL = {
  kick:   { en: 'Kick-off', ko: '킥오프', ja: 'キックオフ', zh: '开球', es: 'Inicio', hi: 'किक-ऑफ', vi: 'Khai cuộc', th: 'คิกออฟ', ru: 'Старт', de: 'Anstoß', fr: 'Coup d’envoi', it: 'Fischio d’inizio' },
  goal:   { en: 'Goal!', ko: '골!', ja: 'ゴール！', zh: '进球！', es: '¡Gol!', hi: 'गोल!', vi: 'Bàn thắng!', th: 'ประตู!', ru: 'Гол!', de: 'Tor!', fr: 'But !', it: 'Gol!' },
  score:  { en: 'Score', ko: '득점', ja: '得点', zh: '得分', es: 'Anotación', hi: 'स्कोर', vi: 'Ghi điểm', th: 'ทำแต้ม', ru: 'Очко', de: 'Punkt', fr: 'Point', it: 'Punto' },
  cancel: { en: 'VAR · Goal disallowed', ko: 'VAR · 득점 취소', ja: 'VAR・得点取消', zh: 'VAR·进球无效', es: 'VAR · Gol anulado', hi: 'VAR · गोल रद्द', vi: 'VAR · Bàn bị hủy', th: 'VAR · ประตูถูกยกเลิก', ru: 'VAR · Гол отменён', de: 'VAR · Tor aberkannt', fr: 'VAR · But refusé', it: 'VAR · Gol annullato' },
  corrected: { en: 'Corrected score', ko: '정정 점수', ja: '訂正スコア', zh: '更正比分', es: 'Marcador corregido', hi: 'सही स्कोर', vi: 'Tỉ số đã sửa', th: 'สกอร์ที่แก้ไข', ru: 'Исправленный счёт', de: 'Korrigierter Stand', fr: 'Score corrigé', it: 'Punteggio corretto' },
  finish: { en: 'Full time', ko: '경기 종료', ja: '試合終了', zh: '比赛结束', es: 'Final', hi: 'समाप्त', vi: 'Kết thúc', th: 'จบเกม', ru: 'Матч окончен', de: 'Spielende', fr: 'Fin du match', it: 'Fine partita' },
  lineup: { en: 'Lineups announced', ko: '라인업 발표', ja: 'スタメン発表', zh: '首发公布', es: 'Alineaciones', hi: 'लाइनअप घोषित', vi: 'Đội hình ra sân', th: 'ประกาศตัวจริง', ru: 'Составы', de: 'Aufstellungen', fr: 'Compositions', it: 'Formazioni' },
  red: { en: 'Red card', ko: '퇴장', ja: '退場', zh: '罚下', es: 'Expulsión', hi: 'रेड कार्ड', vi: 'Thẻ đỏ', th: 'ใบแดง', ru: 'Удаление', de: 'Platzverweis', fr: 'Expulsion', it: 'Espulsione' }
};
function plabel(type, lang) { const m = PL[type] || {}; return m[lang] || m.en || type; }
function iconOf(type) { return type === 'kick' ? '⚽' : type === 'goal' || type === 'score' ? '⚽' : type === 'finish' ? '🏁' : type === 'lineup' ? '📋' : type === 'red' ? '🟥' : type === 'cancel' ? '🚫' : '🔴'; }

// type: kick|goal|score|cancel|finish|lineup|red|pre. opts.minute(진행 분), opts.cancel(취소=정정점수 표기)
/* v744 (알림 복구): 알림 문구 = 팀명·점수·경기 상황만 간결하게(2줄). 예) 제목 '⚽ 골! · 67′' / 본문 '수원 2–1 서울 · 후반 67′'.
   대상 = 관심 팀 또는 관심 경기(recWants). 한국어 화면이면 공급사 한글 팀명(homeKo/awayKo)이 있을 때 사용. */
const PL_PRE = { en: m => `Starts in ${m} min`, ko: m => `${m}분 후 시작` };
const PL_SIT = { ko: { HT: '하프타임', '1H': '전반', '2H': '후반', ET: '연장', PEN: '승부차기', live: '진행 중', fin: '종료' }, en: { HT: 'Half-time', '1H': '1st half', '2H': '2nd half', ET: 'Extra time', PEN: 'Penalties', live: 'Live', fin: 'FT' } };
function pushSituation(sport, g, lang) {
  const L = PL_SIT[lang === 'ko' ? 'ko' : 'en'];
  if (g.state === 'finished') return L.fin;
  if (g.state !== 'live') return '';
  if (sport === 'football') { const st = String(g.status || ''); const m = (g.elapsed != null && g.elapsed !== '') ? `${g.elapsed}′` : ''; if (st === 'HT') return L.HT; return [L[st] || '', m].filter(Boolean).join(' '); }
  const pl = g.periodLabel || g.status || ''; const tm = (g.timer && g.timer !== '0:00') ? g.timer : '';
  return [pl, tm].filter(Boolean).join(' ') || L.live;
}
/* v746: 알림 → 경기 상세 주소. 기존 경기 공유 상세 주소 형식(/?ev=<종목>:<경기ID>&d=<날짜>)을 그대로 재사용. 날짜는 한국 날짜(앱 기본 시간대),
   앱은 그 날짜 목록에서 ID를 찾고 없으면 앞뒤 하루도 찾음(전날 경기·시간대 차이). */
function pushGameDay(g) { try { const t = g && g.date ? Date.parse(g.date) : NaN; if (!isFinite(t)) return ''; return new Date(t + 9 * 3600e3).toISOString().slice(0, 10); } catch (e) { return ''; } }
function pushGameUrl(sport, id, d) { if (!sport || !id) return '/'; return '/?ev=' + encodeURIComponent(sport + ':' + id) + (d ? '&d=' + d : ''); }
function pushNames(g, lang) { return lang === 'ko' ? [g.homeKo || g.home, g.awayKo || g.away] : [g.home, g.away]; }
async function sendPushEvent(type, prefKey, sport, g, opts) {
  if (!PUSH_ON || !subs.size) return 0;
  opts = opts || {}; let n = 0;
  for (const [ep, rec] of subs) {
    if (!(rec.prefs && rec.prefs[prefKey])) continue;
    if (!recWants(rec, sport, g)) continue;
    if (opts.only && !opts.only(ep, rec)) continue;
    const [home, away] = pushNames(g, rec.lang);
    const scoreLine = `${home} ${g.hs ?? 0}–${g.as ?? 0} ${away}`;   // en dash, 시안과 동일
    const vsLine = `${home} vs ${away}`;
    const sit = pushSituation(sport, g, rec.lang);
    const minTag = (opts.minute != null && opts.minute !== '') ? ` · ${opts.minute}′` : '';
    let title, body;
    if (type === 'cancel') { title = `${iconOf(type)} ${plabel('cancel', rec.lang)}${minTag}`; body = `${plabel('corrected', rec.lang)} · ${scoreLine}${sit ? ' · ' + sit : ''}`; }
    else if (type === 'goal' || type === 'score') { title = `${iconOf(type)} ${plabel(type === 'goal' ? 'goal' : 'score', rec.lang)}${minTag}`; body = `${scoreLine}${sit ? ' · ' + sit : ''}`; }
    else if (type === 'kick') { title = `${iconOf(type)} ${plabel('kick', rec.lang)}`; body = vsLine; }
    else if (type === 'finish') { title = `${iconOf(type)} ${plabel('finish', rec.lang)}`; body = scoreLine; }
    else if (type === 'pre') { const m = +opts.preMin || 10; title = `⏰ ${(PL_PRE[rec.lang === 'ko' ? 'ko' : 'en'])(m)}`; body = vsLine + (g.league ? ` · ${rec.lang === 'ko' ? (g.leagueKo || g.league) : g.league}` : ''); }
    else { title = `${iconOf(type)} ${plabel(type, rec.lang)}`; body = vsLine; }
    const _gd = pushGameDay(g);   // v746: 경기 날짜(한국 날짜 YYYY-MM-DD) — 앱이 닫혀 있을 때 여는 주소에도 포함
    const payload = JSON.stringify({ title, body, gameId: g.id, sport, kind: type, d: _gd, gameDate: g.date || '', url: pushGameUrl(sport, g.id, _gd) });
    try { await webpush.sendNotification(rec.sub, payload, { TTL: type === 'pre' ? 900 : 600 }); n++; _pushSent++; }
    catch (err) { _pushFail++; if (err && (err.statusCode === 404 || err.statusCode === 410)) { subs.delete(ep); if (subsCol) subsCol.deleteOne({ endpoint: ep }).catch(() => {}); } }
  }
  return n;
}

// 스케줄러: 구독자가 있으면 30초마다 관심 종목 감지
const pushSnap = {};   // gameId -> {state,total,lineup,reds}
const PUSH_SPORTS = ['football', 'baseball', 'basketball'].filter(sportOn);   // v679: 중단 종목 알림 발송 안 함(구독 설정은 보존)
const _preSent = new Set();   // v744: '시작 N분 전' 발송 기록(구독·경기 1회)
let _pushLastTick = 0, _pushLastTickFav = false, _pushSent = 0, _pushFail = 0;   // 진단용
/* v744 (알림 복구): ① 감지 틱이 API-Sports 키(해지됨)가 없으면 아예 돌지 않던 문제 — 경기 목록은 TheSports/Goalserve(buildGamesCoreCached)라 키 조건 제거.
   ② 관심 '팀'이 하나도 없으면 건너뛰던 문제 — 관심 '경기'만 등록한 구독도 감지. 관심 경기 종목(배구·하키 포함, 켜진 종목만)도 함께 조회.
   ③ '시작 N분 전'(5·10·30) 알림 추가 — 예정 경기의 시작 시각 기준, 구독·경기마다 1회. */
async function pushTick() {
  if (!PUSH_ON || !subs.size) return;
  _pushLastTick = Date.now();
  const recs = [...subs.values()];
  const anyTeam = recs.some(r => (r.fav || []).length), gameSports = new Set();
  recs.forEach(r => (r.favGames || []).forEach(x => { if (sportOn(x.sport)) gameSports.add(x.sport); }));
  _pushLastTickFav = anyTeam || gameSports.size > 0;
  if (!_pushLastTickFav) return;
  const sports = new Set(anyTeam ? PUSH_SPORTS : []); gameSports.forEach(x => sports.add(x));
  const now = Date.now(), dates = [new Date(now).toISOString().slice(0, 10)];
  if (new Date(now).getUTCHours() >= 22) dates.push(new Date(now + 864e5).toISOString().slice(0, 10));   // 자정 직후 시작 경기의 '시작 전' 알림
  for (const sport of sports) {
    const games = [];
    for (const date of dates) { try { ((await buildGamesCoreCached(sport, date)).games || []).forEach(g => games.push(g)); } catch (e) {} }
    for (const g of games) {
      const wanted = recs.filter(r => recWants(r, sport, g));
      if (!wanted.length) continue;
      const id = g.id, prev = pushSnap[id] || {}, total = (Number(g.hs) || 0) + (Number(g.as) || 0);
      const minute = (sport === 'football' && g.elapsed != null && g.elapsed !== '') ? g.elapsed : null;
      // 시작 N분 전
      if (g.state === 'scheduled' && g.date) {
        const minsTo = (Date.parse(g.date) - now) / 60000;
        if (minsTo > 0 && minsTo <= 30) {
          sendPushEvent('pre', 'pre', sport, g, { preMin: 10, only: (ep, rec) => { const pm = (rec.prefs && rec.prefs.preMin) || 10; const k = ep + '|' + sport + ':' + id; if (minsTo > pm || _preSent.has(k)) return false; _preSent.add(k); return true; } }).catch(() => {});
        }
      }
      // prev.state 가 있어야(=이미 한 번 관측) 전이 알림 발송 → 최초 틱/서버 재시작 시 과거 사건 일괄 발송 방지(중복 방지).
      if (prev.state) {
        if (prev.state === 'scheduled' && g.state === 'live') sendPushEvent('kick', 'start', sport, g);
        if (prev.state !== 'finished' && g.state === 'finished') sendPushEvent('finish', 'finish', sport, g);
        if (prev.total != null && g.state === 'live') {
          if (total > prev.total) sendPushEvent(sport === 'football' ? 'goal' : 'score', 'score', sport, g, { minute });
          else if (total < prev.total) sendPushEvent('cancel', 'cancel', sport, g, { minute });   // 공식 점수 감소 = VAR 득점취소/정정 → 정정 점수 표기
        }
      }
      pushSnap[id] = Object.assign({}, prev, { state: g.state, total });
      // 라인업·퇴장은 해당 알림을 켠 구독이 있을 때만(현재 화면에서 끄는 항목 → 공급사 호출 안 함)
      if (wanted.some(r => r.prefs && r.prefs.lineup) && !prev.lineup && (g.state === 'live' || (g.date && (new Date(g.date) - now) < 3 * 3600e3 && (new Date(g.date) - now) > -6 * 3600e3))) {
        pushLineupCheck(sport, g).catch(() => {});
      }
      if (sport === 'football' && g.state === 'live' && wanted.some(r => r.prefs && r.prefs.red)) pushRedCheck(g, prev.reds || 0).catch(() => {});
    }
  }
}
async function pushLineupCheck(sport, g) {
  let has = false;
  try {
    if (sport === 'football') { const d = await asRaw('football', `/fixtures/lineups?fixture=${g.id}`, 60000); has = (d.response || []).some(t => (t.startXI || []).length >= 11); }
    else if (['MLB', 'LMB', 'IL', 'PCL'].includes(g.league)) { const f = await mlbFindGame(g.home, g.away, new Date().toISOString().slice(0, 10)); if (f && f.gamePk) { const bx = await mlbFetch(`/api/v1/game/${f.gamePk}/boxscore`, 30000); has = !!(bx && bx.teams && (Object.keys(bx.teams.home.players || {}).length || Object.keys(bx.teams.away.players || {}).length)); } }
  } catch (e) {}
  if (has && !(pushSnap[g.id] || {}).lineup) { pushSnap[g.id] = Object.assign({}, pushSnap[g.id], { lineup: true }); sendPushEvent('lineup', 'lineup', sport, g); }
}
async function pushRedCheck(g, prevReds) {
  try {
    const d = await asRaw('football', `/fixtures/events?fixture=${g.id}`, 20000);
    const reds = (d.response || []).filter(x => x.type === 'Card' && /red/i.test((x.detail || ''))).length;
    if (reds > prevReds) sendPushEvent('red', 'red', 'football', g);
    pushSnap[g.id] = Object.assign({}, pushSnap[g.id], { reds });
  } catch (e) {}
}
setInterval(() => { pushTick().catch(() => {}); }, 30000);

// ============================================================
//  🎙️ 서버 사이드 중계봇 — 시청 중인 경기방(event:{id})에 이벤트를 채팅으로 기록
//  · 사람이 남긴 채팅처럼 HISTORY에 저장 → 방 나갔다 와도 유지, 모든 시청자 공유
//  · 구조화된 이벤트(kind)로 보내고, 팀명/문구 번역은 클라이언트가 각 언어로 렌더
// ============================================================
const castSnap = {};   // gameId -> 직전 스냅샷
function pushHistory(room, obj, cap) {
  const h = HISTORY.get(room) || []; h.push(obj); while (h.length > (cap || 30)) h.shift(); HISTORY.set(room, h);
}
function castBroadcast(room, obj) { pushHistory(room, obj, 100); broadcast(room, obj); }
// 🕘 늦게 들어온 사람용: 현재 경기 데이터로 이전 회차 요약 + 사전 안내를 재구성
async function buildRecap(gameId) {
  const date = new Date().toISOString().slice(0, 10);
  for (const sport of ['baseball', 'football'].filter(sportOn)) {   // v679: 중단 종목 폴링 제외
    let games = [];
    try { games = (await buildGamesCoreCached(sport, date)).games || []; } catch (e) { continue; }
    const g = games.find(x => String(x.id) === String(gameId));
    if (g) return recapMessages(sport, g);
  }
  return [];
}
function recapMessages(sport, g) {
  const out = [];
  let ts = Date.now() - 3600000;   // 과거로 표시(라이브 메시지와 구분)
  const base = () => ({ type: 'bot', home: g.home, away: g.away, league: g.league, homeLogo: g.homeLogo, awayLogo: g.awayLogo, sport, ts: ++ts, recap: true });
  const num = v => { const n = Number(v); return (v == null || v === '' || isNaN(n)) ? null : n; };
  out.push(Object.assign(base(), { kind: 'intro' }));
  if (sport === 'baseball') {
    const bx = g.box || {}, hi = (bx.home && bx.home.innings) || {}, ai = (bx.away && bx.away.innings) || {};
    const keys = [...Object.keys(hi), ...Object.keys(ai)].map(Number).filter(n => n > 0);
    const maxInn = Math.max(g.curInning || 0, keys.length ? Math.max(...keys) : 0);
    for (let i = 1; i <= maxInn; i++) {
      const ar = num(ai[i]), hr = num(hi[i]);
      if (ar > 0) out.push(Object.assign(base(), { kind: 'innsum', inn: i, half: 'top', side: 'away', n: ar }));
      if (hr > 0) out.push(Object.assign(base(), { kind: 'innsum', inn: i, half: 'bottom', side: 'home', n: hr }));
    }
    out.push(Object.assign(base(), { kind: 'curbb', inn: g.curInning || maxInn || 1, half: g.inningHalf || null, hs: Number(g.hs) || 0, as: Number(g.as) || 0 }));
  } else if (sport === 'football') {
    out.push(Object.assign(base(), { kind: 'curfb', hs: Number(g.hs) || 0, as: Number(g.as) || 0, min: g.timer || g.period || null }));
  }
  return out;
}
function detectCast(sport, g) {
  const room = 'event:' + g.id, id = g.id, prev = castSnap[id], bx = g.box || {};
  const snap = {
    state: g.state, hs: Number(g.hs) || 0, as: Number(g.as) || 0,
    hh: bx.home ? bx.home.h : null, ah: bx.away ? bx.away.h : null,
    inn: g.curInning != null ? g.curInning : null, half: g.inningHalf || null,
    out: (g.bso && g.bso.outs != null) ? g.bso.outs : null, batTeam: g.batting || null
  };
  const base = () => ({ type: 'bot', home: g.home, away: g.away, league: g.league, homeLogo: g.homeLogo, awayLogo: g.awayLogo, sport, ts: Date.now() });
  if (prev) {
    if (sport === 'baseball') {
      if (snap.hs > prev.hs) castBroadcast(room, Object.assign(base(), { kind: 'score', side: 'home', hs: snap.hs, as: snap.as }));
      if (snap.as > prev.as) castBroadcast(room, Object.assign(base(), { kind: 'score', side: 'away', hs: snap.hs, as: snap.as }));
      if (snap.hh != null && prev.hh != null && snap.hh > prev.hh) castBroadcast(room, Object.assign(base(), { kind: 'hit', side: 'home', n: snap.hh }));
      if (snap.ah != null && prev.ah != null && snap.ah > prev.ah) castBroadcast(room, Object.assign(base(), { kind: 'hit', side: 'away', n: snap.ah }));
      if (snap.out != null && prev.out != null && snap.out > prev.out && snap.inn === prev.inn && snap.half === prev.half && snap.batTeam) castBroadcast(room, Object.assign(base(), { kind: 'out', side: snap.batTeam, n: snap.out }));
      if ((snap.inn !== prev.inn || snap.half !== prev.half) && snap.inn) castBroadcast(room, Object.assign(base(), { kind: 'inn', inn: snap.inn, half: snap.half }));
    } else if (sport === 'football') {
      if (snap.hs > prev.hs) castBroadcast(room, Object.assign(base(), { kind: 'goal', side: 'home', hs: snap.hs, as: snap.as }));
      if (snap.as > prev.as) castBroadcast(room, Object.assign(base(), { kind: 'goal', side: 'away', hs: snap.hs, as: snap.as }));
    }
  }
  castSnap[id] = snap;
}
async function castTick() {
  // 사람이 보고 있는 경기방만 폴링 (없으면 스킵 → 서버 부하/쿼리 절약)
  const watched = [...rooms.keys()].filter(r => r.startsWith('event:') && roomSet(r).size > 0);
  if (!watched.length) return;
  const ids = new Set(watched.map(r => r.slice(6)));
  const date = new Date().toISOString().slice(0, 10);
  for (const sport of ['baseball', 'football'].filter(sportOn)) {   // v679: 중단 종목 폴링 제외
    let games = [];
    try { games = (await buildGamesCoreCached(sport, date)).games || []; } catch (e) { continue; }
    for (const g of games) { if (ids.has(String(g.id)) && g.state === 'live') detectCast(sport, g); }
  }
}
setInterval(() => { castTick().catch(() => {}); }, 10000);

// 접속인원 주기적 브로드캐스트(집계 정확도)
setInterval(() => { for (const room of rooms.keys()) sendPresence(room); }, 15000);

// 🛠️ Express 전역 에러 핸들러(모든 라우트 뒤) — 라우트에서 throw돼도 서버 안 죽고 에러 로그/알림
app.use((err, req, res, next) => {
  logError('server', 'express', err, { path: req.path, stack: String((err && err.stack) || '').slice(0, 400) });
  if (!res.headersSent) res.status(500).json({ error: 'internal' });
});

server.listen(PORT, () => {
  console.log(`✅ LiveScore AI 서버 실행 · http://localhost:${PORT}  (TheSportsDB key=${TSDB_KEY})`);
});
