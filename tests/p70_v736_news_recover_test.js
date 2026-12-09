// v751 갱신: U4를 문자열 검사에서 실제 동작 검사(W1~W15·U4)로 교체. v736: 뉴스 자동 복구 — 한 검색어(경기)의 시간초과가 다른 종목 검색을 막지 않음, 연결 회복 시 다른 검색어도 즉시 재조회, 화면은 새로고침 없이 자동 재조회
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
  // U4 (v751 갱신): 문자열 대신 실제 동작으로 검사 — 아래 W 블록(영역 제거·정상 기사 시 재조회 없음)
  // DOM 동작 모의
  const {JSDOM}=require('jsdom'); const dom=new JSDOM('<div id=b><button class="fbn-retry" data-retry-at=""></button></div>',{pretendToBeVisual:true});
  const fa=h.indexOf('  function fbNewsAuto(box,fn){'), fb=h.indexOf('\n',h.indexOf('box._fbnAt=Date.now()+5000; window.addEventListener("online",box._fbnOnline); }',fa));
  let timers=[]; const st=(f,ms)=>{ timers.push({f,ms}); return timers.length; };
  const auto=new Function('window','document','setTimeout','clearTimeout',h.slice(fa,fb)+'\nreturn fbNewsAuto;')(dom.window,dom.window.document,st,()=>{});
  const box=dom.window.document.getElementById('b'); let calls=0; auto(box,()=>calls++);
  T(timers.length===1&&timers[0].ms>=59000&&timers[0].ms<=60500,'U5 재시도 시각 없음 → 60초 뒤 자동 재조회 예약 ('+(timers[0]&&timers[0].ms)+'ms)');
  timers[0].f(); T(calls===1,'U6 예약 시각에 자동 재조회 실행');
  box.innerHTML='<div>기사</div>'; timers=[]; auto(box,()=>calls++); T(timers.length===0,'U7 기사가 들어와 실패 안내가 없으면 예약 안 함');

  // ── W (v751 갱신): 실제 화면 동작 — 렌더 → 대기 → 자동 확인 요청 → 다시 503 ──
  {
    function grab(name){ const i=h.indexOf('function '+name+'('); if(i<0)return ''; let j=h.indexOf('{',i),d=0,k=j; for(;k<h.length;k++){ if(h[k]==='{')d++; else if(h[k]==='}'){ d--; if(!d)break; } } return h.slice(i,k+1); }
    const SRC=['fbNewsRender','fbNewsBindRetry','fbNewsAuto','fbnKeepMerge'].map(grab).join('\n');
    const SECS=['thisMatch','home'], T0='2026-12-08T16:32:06.000Z';
    function world(){
      const dom=new JSDOM('<div id="box"></div>',{pretendToBeVisual:true}); const w=dom.window; let now=1e12; const tm=[]; let seq=0;
      const D={now:()=>now, parse:Date.parse}; function DD(x){ return x===undefined?new Date(now):new Date(x); } DD.now=D.now; DD.parse=Date.parse;
      const setT=(f,ms)=>{ const id=++seq; tm.push({id,at:now+Math.max(0,ms),f}); return id; }, clrT=id=>{ const t=tm.find(t=>t.id===id); if(t) t.f=null; };
      const E=new Function('window','document','Date','setTimeout','clearTimeout','setInterval','clearInterval','tl','esc','fbNewsSecT','fbNewsCard','fbNewsTime','fbNewsWaitTxt','fbnKeepSave','newsZeroLog',
        'var _fbnKeep={};\n'+SRC+'\nreturn {fbNewsRender,fbNewsBindRetry,fbnKeepMerge};')(w,w.document,DD,setT,clrT,()=>0,()=>{},o=>o.ko||o.en,x=>String(x),(a,b)=>'<h4>'+b+'</h4>',it=>'<a class="fbn-row" href="'+it.link+'">'+it.title+'</a>',x=>x,()=>'대기',()=>{},()=>{});
      const box=w.document.getElementById('box'); const W={box,now:()=>now,calls:0,queue:[]};
      // 개요 뉴스 로더와 같은 순서: 응답 → 기기 보관 병합(fbnKeepMerge) → 렌더 → 재시도/자동 재조회 연결
      W.show=j=>{ j=E.fbnKeepMerge('k',j,SECS); box.innerHTML=E.fbNewsRender(j,[["thisMatch","📰","이번 경기"],["home","🏠","홈"]],W.fn); E.fbNewsBindRetry(box,W.fn); };
      W.fn=()=>{ W.calls++; const j=W.queue.shift(); W.show(j===undefined?{ok:false}:j); };
      W.adv=ms=>{ const target=now+ms; for(;;){ const due=tm.filter(t=>t.f&&t.at<=target).sort((a,b)=>a.at-b.at)[0]; if(!due)break; now=due.at; const f=due.f; due.f=null; f(); } now=target; };
      return W; }
    const RA=W=>new Date(W.now()+10*60e3).toISOString();
    const has=(W,...xs)=>xs.every(x=>W.box.innerHTML.indexOf(x)>=0);
    // ① 저장 기사가 있는 경우(서버가 이전 기사를 stale로 복원)
    { const W=world(); const st=ra=>({ok:true,status:{thisMatch:'stale',home:'stale'},fetchedAt:{thisMatch:T0,home:T0},thisMatch:[{title:'기사A',link:'https://x/a'}],home:[{title:'기사B',link:'https://x/b'}],retryAt:ra});
      W.show(st(RA(W)));
      T(!W.box.querySelector('.fbn-retry')&&has(W,'기사A','기사B',T0),'W1 저장 기사 있음: 이전 기사·수신 시각 표시(버튼 없음)');
      W.adv(10*60e3-1000); T(W.calls===0,'W2 저장 기사 있음: 대기 중 요청 0회 (실제 '+W.calls+'회)');
      W.queue.push(st(new Date(W.now()+1000+10*60e3).toISOString()));   // 확인 요청이 다시 503 → 서버가 같은 이전 기사·같은 수신 시각 복원
      W.adv(3000); T(W.calls===1,'W3 저장 기사 있음: 대기 종료 후 확인 요청 1회 (실제 '+W.calls+'회)');
      T(has(W,'기사A','기사B',T0)&&W.box.querySelectorAll('.fbn-row').length===2,'W4 다시 503(서버 복원) → 기존 기사·수신 시각('+T0+') 유지');
      W.adv(10*60e3-5000); T(W.calls===1,'W5 다시 503 뒤 새 대기 중 추가 요청 0회 (누적 '+W.calls+'회 = 직전 확인 1회뿐)');
      W.queue.push(undefined);   // 두 번째 확인 요청도 503 + 응답 본문 없음(서버 연결 실패) → 기기 보관분 유지
      W.adv(10*1000); T(W.calls===2,'W6 다음 대기 종료 후 확인 요청 1회 더 (누적 '+W.calls+'회)');
      T(has(W,'기사A','기사B',T0),'W7 응답 없이 503 → 기기 보관 기사·수신 시각('+T0+') 그대로 유지');
      W.adv(2*3600e3); T(W.calls===2,'W8 대기 시각 없는 보관분은 반복 요청 안 함 (누적 '+W.calls+'회)'); }
    // ② 저장 기사가 없는 경우(실패 안내 + 재시도 버튼)
    { const W=world(); const fl=ra=>({ok:true,status:{thisMatch:'failed',home:'failed'},fetchedAt:{},thisMatch:[],home:[],retryAt:ra});
      W.show(fl(RA(W)));
      T(!!W.box.querySelector('.fbn-retry')&&W.box.querySelectorAll('.fbn-row').length===0,'W9 저장 기사 없음: 실패 안내·재시도 버튼(대기 중 비활성)');
      W.adv(10*60e3-1000); T(W.calls===0,'W10 저장 기사 없음: 대기 중 요청 0회 (실제 '+W.calls+'회)');
      W.queue.push(fl(new Date(W.now()+1000+10*60e3).toISOString()));
      W.adv(3000); T(W.calls===1,'W11 저장 기사 없음: 대기 종료 후 확인 요청 1회 (실제 '+W.calls+'회)');
      T(!!W.box.querySelector('.fbn-retry')&&W.box.querySelectorAll('.fbn-row').length===0,'W12 다시 503 → 빈 기사 없이 실패 안내 유지');
      W.adv(10*60e3-5000); T(W.calls===1,'W13 다시 503 뒤 새 대기 중 추가 요청 0회 (누적 '+W.calls+'회 = 직전 확인 1회뿐)');
      W.queue.push({ok:true,status:{thisMatch:'ok',home:'ok'},thisMatch:[{title:'새기사',link:'https://x/n'}],home:[]});
      W.adv(10*1000); T(W.calls===2&&has(W,'새기사')&&!W.box.querySelector('.fbn-retry,.fbn-auto'),'W14 다음 확인 요청 성공 → 새 기사 표시, 대기표시 제거');
      W.adv(2*3600e3); T(W.calls===2,'W15 정상 기사 뒤에는 자동 요청 없음 (누적 '+W.calls+'회)'); }
    // ③ U4 동작: 영역이 사라지면 예약된 요청 실행 안 함
    { const W=world(); W.show({ok:true,status:{thisMatch:'stale'},fetchedAt:{thisMatch:T0},thisMatch:[{title:'기사A',link:'https://x/a'}],home:[],retryAt:RA(W)});
      W.box.remove(); W.adv(3600e3); T(W.calls===0,'U4 영역이 사라졌으면 대기 뒤에도 재조회 안 함 (실제 '+W.calls+'회)'); }
  }
  console.log(`\n${P} passed, ${F} failed`); process.exit(F?1:0);
})();
