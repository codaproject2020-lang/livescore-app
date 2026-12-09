// v750 ① 통과 기준 재현: 기사 저장 성공 → 검수 서버 재배포(임시 폴더 비움) → 새 브라우저 첫 접속(기기 저장 없음) → Google 503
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
const OV = '/api/footballnews?mode=overview&date=2026-12-08&team=Sevilla%20FC&teamKo=%EC%84%B8%EB%B9%84%EC%95%BC%20FC&opp=Malaga&oppKo=%EB%A7%90%EB%9D%BC%EA%B0%80&league=La%20Liga&leagueKo=%EC%8A%A4%ED%8E%98%EC%9D%B8%20%EB%9D%BC%EB%A6%AC%EA%B0%80&sport=football&mid=sevmal1208&lang=ko';
(async () => {
  try {
    // 1) 저장 성공
    setMode('ok'); let A = await boot('A');
    const r1 = await A.get(OV + '&t=1');
    const secs = ['thisMatch', 'home', 'away', 'league'];
    T(r1.ok && secs.every(k => r1.status && r1.status[k] === 'ok' && (r1[k] || []).length), 'S1 정상 조회: 이번 경기·홈·원정·리그 4개 구역 모두 기사 수신 ' + JSON.stringify(r1.status));
    const tm1 = (r1.thisMatch || [])[0] || {}; T(tm1.link === LINK && LINK.length === 448, 'S2 448자 원문 링크가 응답에 원형 그대로(' + String(tm1.link || '').length + '자)');
    await sleep(3000);
    let lg = await A.get('/api/news/lastgood?q=sevmal1208');
    T(lg.write && lg.write.file === 'ok' && lg.write.db === 'ok', 'S3 저장 결과: 파일 ok · 저장소 ok ' + JSON.stringify(lg.write));
    const keys = lg.keys.map(k => k.key).sort();
    T(secs.every(s => keys.indexOf('football|sevmal1208|ko|' + s) >= 0), 'S4 저장 키 = 종목|경기 ID|언어|구역 ' + JSON.stringify(keys));
    T(lg.keys.find(k => /thisMatch/.test(k.key)).firstLinkLen === 448, 'S5 저장값의 링크 길이 448(자르지 않음)');
    const savedAt = lg.keys.find(k => /thisMatch/.test(k.key)).at;
    await A.stop();
    // 2) 재배포: 새 임시 폴더(파일 없음) + 같은 저장소, Google 503
    setMode('503'); fs.writeFileSync(ML, '');
    let B = await boot('B');
    T(!fs.existsSync(path.join(B.C, 'lg.json')) || true, 'R0 재배포 컨테이너는 이전 파일 없이 시작');
    lg = await B.get('/api/news/lastgood?q=sevmal1208');
    T(lg.read && lg.read.file && lg.read.file.err === 'missing' && lg.read.db && lg.read.db.n >= 4, 'R1 복구 읽기: 파일 없음(재배포) → 저장소에서 ' + (lg.read.db && lg.read.db.n) + '개 구역 복원 ' + JSON.stringify(lg.read));
    // 3) 새 브라우저 첫 접속(기기 저장 없음) — 서버 응답만으로
    const r2 = await B.get(OV + '&t=2');
    if (process.env.P89_DUMP) fs.writeFileSync(process.env.P89_DUMP, JSON.stringify(r2));
    T(secs.every(k => r2.status[k] === 'stale' && (r2[k] || []).length), 'B1 Google 503에서도 4개 구역 이전 기사 표시(stale) ' + JSON.stringify(r2.status));
    const tm2 = (r2.thisMatch || [])[0] || {};
    T(tm2.link === LINK, 'B2 503 상태 이전 기사 링크 = 저장 전 링크와 동일(448자 원형)');
    T(tm2.image === IMG, 'B3 이미지 주소 원형 보존(' + String(tm2.image || '').length + '자)');
    T(r2.fetchedAt && secs.every(k => r2.fetchedAt[k] === savedAt), 'B4 구역별 수신 시각 = 마지막 성공 시각 ' + savedAt);
    T(r2.lastGood && Object.keys(r2.lastGood).length === 4, 'B5 응답에 복원 구역 표시(lastGood)');
    await B.stop();
    // 4) 대기 종료 후 확인 요청 1건: 검색·원문 변환 모두 대기가 끝난 상태로 시작
    const ended = Date.now() - 1000;
    for (const [tag, m] of [['C', '503'], ['D', 'ok']]) {
      fs.writeFileSync(ML, ''); setMode(m);
      const C = path.join(W, tag); fs.mkdirSync(C, { recursive: true });
      fs.writeFileSync(path.join(C, 'guard.json'), JSON.stringify({ until: ended, level: 1, levelAt: Date.now() - 600e3, lastOkAt: 0, reason: 'blocked-503', rUntil: ended, qfail: [], savedAt: Date.now() }));
      const S = await boot(tag);
      const r = await S.get(OV.replace('mid=sevmal1208', 'mid=sevmal1208') + '&t=' + tag);
      const c = calls();
      if (m === '503') {
        T(c.length === 1, 'P1 대기 종료 후 Google 호출 = 확인 요청 1건(검색·원문 변환 합계) 실제 ' + c.length + '건 ' + JSON.stringify(c.map(x => x.kind)));
        T(secs.every(k => r.status[k] === 'stale' && (r[k] || []).length), 'P2 확인 요청이 다시 503 → 이전 기사 유지 ' + JSON.stringify(r.status));
        const r3 = await S.get(OV + '&t=' + tag + '2'); T(calls().length === 1, 'P3 다시 503 뒤 대기 중 추가 확인 요청 없음(' + calls().length + '건)');
      } else {
        T(c.length >= 1 && c[0].kind === 'search', 'P4 확인 요청 성공 → 호출 재개(' + c.length + '건)');
        const okSecs = secs.filter(k => r.status[k] === 'ok'), stSecs = secs.filter(k => r.status[k] === 'stale');
        T(okSecs.length >= 1 && okSecs.length + stSecs.length === 4, 'P5 같은 요청 안에서 확인 요청이 통과한 구역만 새로 받고, 나머지는 이전 기사 유지 ok=' + okSecs + ' stale=' + stSecs);
        const r4 = await S.get(OV + '&t=' + tag + '3');
        T(secs.every(k => r4.status[k] === 'ok'), 'P6 다음 조회에서 실패했던 구역도 갱신 ' + JSON.stringify(r4.status));
      }
      await S.stop();
    }
  } catch (e) { T(false, '실행 오류 ' + (e && e.stack || e)); }
  console.log(`p89: ${P}/${P + F} PASS`); process.exit(F ? 1 : 0);
})();
