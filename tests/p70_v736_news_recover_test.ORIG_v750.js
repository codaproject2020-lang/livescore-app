// v736: 뉴스 자동 복구 — 한 검색어(경기)의 시간초과가 다른 종목 검색을 막지 않음, 연결 회복 시 다른 검색어도 즉시 재조회, 화면은 새로고침 없이 자동 재조회
process.env.NEWS_GOOGLE_PER_5MIN=process.env.NEWS_GOOGLE_PER_5MIN||'1000';   // v748 검사 환경: 이 검사는 복구 규칙 검사(연속 검색 10건 이상) — v748 5분 공통 예산은 p87에서 따로 검사
const fs=require('fs'); const D=process.argv[2]; const s=fs.readFileSync(D+'/server.js','utf8'), h=fs.readFileSync(D+'/public/index.html','utf8');
let P=0,F=0; const T=(c,m)=>{c?P++:F++; console.log((c?'PASS ':'FAIL ')+m);};
const a=s.indexOf('let _gnSearch429Until = 0'), b=s.indexOf('/* v684: Google News 호출 결과 진단');
const c0=s.indexOf('function _gnDiagPush(o)'), c1=s.indexOf('\n',c0);
let mode={}; // query substring -> 'timeout' | 'ok'
const fakeFetch=async(url,opt)=>{ const q=decodeURIComponent(url.split('q=')[1].split('&')[0]); const m=Object.keys(mode).find(k=>q.indexOf(k)>=0); const md=mode[m]||'ok';
  if(md==='timeout'){ const e=new Error('aborted'); e.name='AbortError'; throw e; }
  if(md==='503') return {ok:false,status:503,text:async()=>'<html>unusual traffic</html>'};
  return {ok:true,status:200,text:async()=>'<rss><channel><item><title>'+q+' 기사</title><link>https://x/'+encodeURIComponent(q)+'</link></item></channel></rss>'}; };
const src=`const fbNewsCache=new Map(); const _AlsCls=class{getStore(){return null}}; const _osMod={tmpdir:()=>'/tmp'}; const path=require('path'); const fs={readFileSync(){throw 0},writeFile(){},writeFileSync(){}};
const _dnsMod={promises:{lookup:async()=>({})}}; const MONGODB_URI=''; const configCol=null; const decodeEnt=x=>x; let _gn429Until=0;
function parseGNews(b){ const m=[...b.matchAll(/<title>([^<]*)<\\/title>/g)].map(x=>({title:x[1]})); return m; }
`+s.slice(c0,c1)+'\n'+s.slice(a,b)+`\nreturn {search:_gnewsSearch, until:()=>_gnSearch429Until, set:v=>{_gnSearch429Until=v;}, qf:_gnQFail};`;
let X; try{ X=new Function('fetch','require',src)(fakeFetch,require); }catch(e){ T(false,'R0 서버 뉴스 함수 추출 실패: '+e.message); console.log(`\n${P} passed, ${F} failed`); process.exit(1); }
(async()=>{
  // 실측 재현(12/6 08:51Z): 서로 다른 경기 검색 2건이 연달아 시간초과 → v735까지는 전체 Google 검색 10분 정지
  mode={'배구C':'timeout','하키D':'timeout'}; await X.search('배구C 경기','ko'); await X.search('하키D 경기','ko');
  T(X.until()===0,'R0 다른 경기 검색 2건 연속 시간초과 → 전체 정지 없음');
  const r0=await X.search('NBA 레이커스','ko'); T(r0._st==='ok','R0b 그 직후 다른 종목 검색 정상');
  mode={'배구A':'timeout'};
  const r1=await X.search('배구A 경기','ko');
  T(r1._st==='failed'&&X.until()===0,'R1 배구 경기 검색 시간초과 → 그 검색어만 실패, 전체 Google 대기 없음 (전체 대기 '+(X.until()?'있음':'없음')+')');
  const r2=await X.search('NBA 셀틱스','ko');
  T(r2._st==='ok'&&r2.length===1,'R2 같은 시각 다른 종목(농구) 검색은 정상 수신');
  const r3=await X.search('배구A 경기','ko');
  T(r3._st==='failed'&&X.qf.get('gn|ko|배구A 경기'),'R3 시간초과 난 검색어는 잠시 쉼(바로 반복 호출 안 함)');
  const q=X.qf.get('gn|ko|배구A 경기'); T(q&&q.until-Date.now()<=5*60e3+1000,'R4 시간초과 대기는 최대 5분');
  // 두 경기가 연속 시간초과여도 전체 차단 없음(v735까지는 2분 안 2건이면 전체 10분 차단)
  mode={'배구A':'timeout','배구B':'timeout'}; await X.search('배구B 경기','ko');
  T(X.until()===0,'R5 시간초과 2건이 겹쳐도 전체 차단 없음');
  // 연결 회복: 다른 검색어 하나가 성공하면 시간초과로 쉬던 검색어도 즉시 다시 조회
  mode={}; await X.search('축구 맨시티 신규','ko');
  T(!X.qf.get('gn|ko|배구A 경기')&&!X.qf.get('gn|ko|배구B 경기'),'R6 연결 회복(다른 검색 성공) → 시간초과로 쉬던 검색어 대기 해제');
  const r7=await X.search('배구A 경기','ko'); T(r7._st==='ok','R7 회복 후 같은 경기 검색 즉시 기사 수신');
  // 실제 차단 응답은 기존대로 전체 대기
  mode={'차단':'503'}; await X.search('차단 테스트','ko'); T(X.until()>Date.now(),'R8 실제 차단(503)은 기존처럼 전체 대기 유지');
  // 차단 대기가 끝난 뒤 첫 시험 호출이 시간초과여도 전체 대기를 다시 걸지 않음(v735: 바로 10분 재차단)
  X.set(Date.now()-1000); mode={'시험':'timeout'}; await X.search('시험 호출','ko');
  T(X.until()<=Date.now(),'R10 시험 호출 시간초과 → 전체 대기 재설정 없음');
  mode={}; const r11=await X.search('KBL 소노','ko'); T(r11._st==='ok','R11 이어서 다른 종목 검색 정상 수신(회복)');
  // 저장된 시간초과 전체 대기는 재시작 후 복원 안 함
  T(/if \(d\.until > _gnSearch429Until && !\/\^timeouts\$\|\^timeout-\|\^net-\/\.test\(String\(d\.reason/.test(s),'R9 시간초과로 저장된 전체 대기는 재시작 때 복원하지 않음');
  // 화면: 실패 안내가 뜬 영역은 새로고침 없이 자동 재조회
  T(/\}\); if\(typeof fbNewsAuto==="function"\)fbNewsAuto\(box,fn\); \}/.test(h)&&/function fbNewsAuto\(box,fn\)/.test(h),'U1 실패 안내(재시도 버튼)가 있는 모든 뉴스 영역에 자동 재조회 연결');
  T(/var at=Math\.max\(Date\.now\(\)\+60000, ra\?ra\+1000:0\);/.test(h),'U2 자동 재조회 시각 = 서버 다음 조회 시각+1초, 최소 60초 간격');
  T(/window\.addEventListener\("online",box\._fbnOnline\)/.test(h)&&/document\.hidden/.test(h),'U3 기기 연결 복귀·화면 다시 보일 때 재조회');
  T(/if\(!box\.isConnected\|\|!box\.querySelector\("\.fbn-retry"\)\)return;/.test(h),'U4 영역이 사라졌거나 이미 기사가 들어왔으면 재조회 안 함');
  // DOM 동작 모의
  const {JSDOM}=require('jsdom'); const dom=new JSDOM('<div id=b><button class="fbn-retry" data-retry-at=""></button></div>',{pretendToBeVisual:true});
  const fa=h.indexOf('  function fbNewsAuto(box,fn){'), fb=h.indexOf('\n',h.indexOf('box._fbnAt=Date.now()+5000; window.addEventListener("online",box._fbnOnline); }',fa));
  let timers=[]; const st=(f,ms)=>{ timers.push({f,ms}); return timers.length; };
  const auto=new Function('window','document','setTimeout','clearTimeout',h.slice(fa,fb)+'\nreturn fbNewsAuto;')(dom.window,dom.window.document,st,()=>{});
  const box=dom.window.document.getElementById('b'); let calls=0; auto(box,()=>calls++);
  T(timers.length===1&&timers[0].ms>=59000&&timers[0].ms<=60500,'U5 재시도 시각 없음 → 60초 뒤 자동 재조회 예약 ('+(timers[0]&&timers[0].ms)+'ms)');
  timers[0].f(); T(calls===1,'U6 예약 시각에 자동 재조회 실행');
  box.innerHTML='<div>기사</div>'; timers=[]; auto(box,()=>calls++); T(timers.length===0,'U7 기사가 들어와 실패 안내가 없으면 예약 안 함');
  console.log(`\n${P} passed, ${F} failed`); process.exit(F?1:0);
})();
