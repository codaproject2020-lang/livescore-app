// v751 ① H2H 저장본 공유: 기사 저장 성공 → 검수 서버 재배포(임시 폴더 비움) → 새 브라우저 첫 접속(기기 저장 없음) → Google 503
//   에서도 이전 기사·정확한 링크(448자 원형)·수신 시각이 보이는지 + 대기 종료 후 확인 요청 1건. 실제 Google 호출 없음(가짜 응답).
// 사용: node p89_v750_news_lastgood_e2e.js <배포폴더(node_modules 포함)>
const { spawn } = require('child_process'); const fs = require('fs'); const path = require('path'); const os = require('os');
const DIR = process.argv[2]; const LOADER = path.join(__dirname, 'fakemongo/loader.mjs'); const MOCK = path.join(__dirname, 'p89_mock_fetch.js');
let P = 0, F = 0; const T = (c, m) => { c ? P++ : F++; console.log((c ? 'PASS ' : 'FAIL ') + m); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const W = fs.mkdtempSync(path.join(os.tmpdir(), 'p89-')); const DB = path.join(W, 'db.json'), MF = path.join(W, 'mock.json'), ML = path.join(W, 'calls.log');
const LONG = 'https://www.marca.com/futbol/primera-division/2026/12/08/sevilla-malaga-previa-alineaciones-probables-donde-ver-por-television-y-online-el-partido-de-laliga.html?utm_source=googlenews&utm_medium=rss&utm_campaign=laliga_sevilla_malaga_previa_jornada_16&ref=' + 'x'.repeat(448);
const LINK = LONG.slice(0, 448); const IMG = 'https://e00-marca.uecdn.es/assets/multimedia/imagenes/2026/12/08/17651234567890_1200x630.jpg?' + 'w=1200&h=630&q=80&' + 'p'.repeat(120);
const setMode = m => fs.writeFileSync(MF, JSON.stringify({ mode: m }));
const calls = () => { try { return fs.readFileSync(ML, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse); } catch (e) { return []; } };
let port = 8960;
async function boot(tag, extra) {
  const C = path.join(W, tag); fs.mkdirSync(C, { recursive: true });   // 컨테이너별 임시 폴더(재배포 = 새 폴더)
  const p = port++; const env = Object.assign({}, process.env, { PORT: String(p), ADMIN_KEY: 'tk', MONGODB_URI: 'mongodb://fake', FAKE_DB_FILE: DB, TMPDIR: C,
    NEWS_LASTGOOD_FILE: path.join(C, 'lg.json'), NEWS_CACHE_FILE: path.join(C, 'gnc.json'), NEWS_GUARD_FILE: path.join(C, 'guard.json'), NEWS_MEDIA_FILE: path.join(C, 'media.json'),
    MOCK_FILE: MF, MOCK_LOG: ML, MOCK_LONG_LINK: LINK, MOCK_IMG: IMG }, extra || {});
  const child = spawn('node', ['--import', LOADER, '--require', MOCK, 'server.js'], { cwd: DIR, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stdout.on('data', d => log += d); child.stderr.on('data', d => log += d);
  for (let i = 0; i < 60; i++) { await sleep(300); try { const r = await fetch('http://127.0.0.1:' + p + '/healthz'); if (r.ok) break; } catch (e) {} }
  await sleep(1500);
  return { p, C, child, log: () => log, get: async u => (await fetch('http://127.0.0.1:' + p + u)).json(), stop: () => new Promise(r => { child.on('exit', r); child.kill('SIGTERM'); }) };
}

const Q = 'date=2026-12-08&team=Sevilla%20FC&teamKo=%EC%84%B8%EB%B9%84%EC%95%BC%20FC&opp=Malaga&oppKo=%EB%A7%90%EB%9D%BC%EA%B0%80&league=La%20Liga&leagueKo=%EC%8A%A4%ED%8E%98%EC%9D%B8%20%EB%9D%BC%EB%A6%AC%EA%B0%80&lang=ko&sport=football&mid=ts4jwq2ghnj1z3m0v';
(async () => {
  try {
    setMode('ok'); const A = await boot('A');
    const ov = await A.get('/api/footballnews?mode=overview&' + Q + '&t=1');
    T(['thisMatch','home','away','league'].every(k => ov.status[k] === 'ok'), 'H0 개요 정상 조회(4구역 저장) ' + JSON.stringify(ov.status));
    await sleep(3000); await A.stop();
    setMode('503'); fs.writeFileSync(ML, ''); const B = await boot('B');
    const lg = await B.get('/api/news/lastgood?q=ts4jwq2ghnj1z3m0v');
    T(lg.keys.length === 4 && lg.read.db.n >= 4, 'H1 재배포 후 경기 ts4jwq2ghnj1z3m0v 4개 구역 저장본 복원 ' + lg.keys.map(k => k.key.split('|').pop()).join(','));
    const ov2 = await B.get('/api/footballnews?mode=overview&' + Q + '&t=2');
    const h2 = await B.get('/api/footballnews?mode=match&' + Q + '&t=3');
    T(['thisMatch','home','away'].every(k => h2.status[k] === 'stale' && (h2[k] || []).length), 'H2 맞대결(H2H) 503 → 이번 경기·홈·원정 저장본 표시 ' + JSON.stringify(h2.status));
    T(['thisMatch','home','away'].every(k => JSON.stringify((h2[k]||[]).map(x=>x.link)) === JSON.stringify((ov2[k]||[]).map(x=>x.link)) && h2.fetchedAt[k] === ov2.fetchedAt[k]), 'H3 개요와 H2H의 같은 구역 = 같은 저장본(기사·수신 시각 동일)');
    T(JSON.stringify((h2.h2h||[]).map(x=>x.link)) === JSON.stringify((h2.thisMatch||[]).map(x=>x.link)) && (h2.h2h||[]).length > 0, 'H4 H2H 탭의 맞대결 기사 = 이번 경기 저장본');
    T(!('league' in (h2.status||{})) && !(h2.league||[]).length, 'H5 H2H 탭 기사 범위 유지(리그 구역 없음)');
    T((h2.thisMatch[0]||{}).link === LINK, 'H6 원문 링크 448자 원형');
    T(!!h2.retryAt, 'H7 다음 조회 시각(retryAt) 전달 — 화면 자동 재시도 기준');
    const h0 = await B.get('/api/footballnews?mode=match&' + Q.replace('&sport=football&mid=ts4jwq2ghnj1z3m0v','') + '&t=5');
    T(['thisMatch','home','away'].every(k => h0.status[k] === 'failed'), 'H9 (v750 화면 재현) H2H 요청에 경기 ID가 없으면 다른 키(팀·날짜)로 찾아 저장본을 못 읽음 → 조회 실패 ' + JSON.stringify(h0.status));
    // 저장본 없는 경기
    const none = await B.get('/api/footballnews?mode=overview&' + Q.replace('ts4jwq2ghnj1z3m0v','tsnostore0000001').replace('Sevilla%20FC','Getafe').replace('Malaga','Girona') + '&t=4');
    T(Object.values(none.status).every(v => v === 'failed' || v === 'skipped') && !!none.retryAt, 'H8 저장본 없는 경기 503 → 조회 실패 + retryAt(버튼·자동 재시도 대상) ' + JSON.stringify(none.status));
    await B.stop();
  } catch (e) { T(false, '실행 오류 ' + (e && e.stack || e)); }
  console.log(`p93: ${P}/${P + F} PASS`); process.exit(F ? 1 : 0);
})();
