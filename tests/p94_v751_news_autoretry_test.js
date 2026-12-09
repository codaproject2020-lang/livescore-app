// v751 ①: 자동 재시도는 버튼 표시와 분리 — 이전 기사(stale)만 보여도 서버 대기 시각 뒤 1회 다시 조회, 저장본 없을 때도 1회. 인자: 배포 폴더
const fs=require('fs'); const {JSDOM}=require('jsdom'); const h=fs.readFileSync(process.argv[2]+'/public/index.html','utf8');
let P=0,F=0; const T=(c,m)=>{c?P++:F++; console.log((c?'PASS ':'FAIL ')+m);};
function grab(name){ const i=h.indexOf('function '+name+'('); if(i<0)return ''; let j=h.indexOf('{',i),d=0,k=j; for(;k<h.length;k++){ if(h[k]==='{')d++; else if(h[k]==='}'){ d--; if(!d)break; } } return h.slice(i,k+1); }
const src=['fbNewsRender','fbNewsBindRetry','fbNewsAuto'].map(grab).join('\n');
function run(j, advanceMs){
  const dom=new JSDOM('<div id="box"></div>',{pretendToBeVisual:true}); const w=dom.window; let now=1e12; const timers=[]; let calls=0;
  const fakeDate={now:()=>now, parse:Date.parse};
  const setT=(f,ms)=>{ timers.push({at:now+ms,f}); return timers.length; }, clrT=id=>{ if(timers[id-1]) timers[id-1].f=null; };
  const env=new Function('window','document','Date','setTimeout','clearTimeout','setInterval','clearInterval','tl','esc','fbNewsSecT','fbNewsCard','fbNewsTime','fbNewsWaitTxt', src+'\nreturn {fbNewsRender,fbNewsBindRetry};');
  const E=env(w,w.document,fakeDate,setT,clrT,()=>0,()=>{},o=>o.ko||o.en,x=>String(x),(a,b)=>'<h4>'+b+'</h4>',it=>'<a href="'+it.link+'">'+it.title+'</a>',x=>x,()=>'대기');
  const box=w.document.getElementById('box');
  const fn=()=>{ calls++; };
  box.innerHTML=E.fbNewsRender(j,[["thisMatch","📰","이번 경기"],["home","🏠","홈"]],fn); E.fbNewsBindRetry(box,fn);
  const target=now+advanceMs; timers.sort((a,b)=>a.at-b.at); for(const t of timers){ if(t.at<=target&&t.f){ now=t.at; const f=t.f; t.f=null; f(); } } now=target;
  return {calls, btn:!!box.querySelector('.fbn-retry'), html:box.innerHTML};
}
const now0=1e12, RA=new Date(now0+10*60e3).toISOString();
const stale={ok:true,status:{thisMatch:'stale',home:'stale'},fetchedAt:{thisMatch:'2026-12-08T16:32:06Z',home:'2026-12-08T16:32:06Z'},thisMatch:[{title:'A',link:'https://x/a'}],home:[{title:'B',link:'https://x/b'}],retryAt:RA};
let r=run(stale, 5*60e3); T(!r.btn && r.calls===0,'A1 이전 기사만 표시(버튼 없음) · 대기 시각 전에는 재조회 0회');
r=run(stale, 10*60e3+5000); T(!r.btn && r.calls===1,'A2 버튼이 없어도 대기 시각 뒤 자동 재조회 정확히 1회 (실제 '+r.calls+'회)');
r=run(stale, 60*60e3); T(r.calls===1,'A3 1시간이 지나도 같은 대기 구간에서 재조회는 1회 (실제 '+r.calls+'회)');
const none={ok:true,status:{thisMatch:'failed',home:'failed'},fetchedAt:{},thisMatch:[],home:[],retryAt:RA};
r=run(none, 10*60e3+5000); T(r.btn && r.calls===1,'B1 저장본 없음(실패 안내+버튼) → 대기 뒤 자동 재조회 1회 (실제 '+r.calls+'회)');
const ok={ok:true,status:{thisMatch:'ok',home:'ok'},thisMatch:[{title:'A',link:'https://x/a'}],home:[{title:'B',link:'https://x/b'}]};
r=run(ok, 60*60e3); T(r.calls===0,'C1 정상 기사(대기 없음) → 자동 재조회 없음');
const staleNoRa=Object.assign({},stale,{retryAt:''}); r=run(staleNoRa, 60*60e3); T(r.calls===0,'C2 대기 시각이 없는 이전 기사(기기 보관분)는 반복 재조회하지 않음');
console.log(`p94: ${P}/${P+F} PASS`); process.exit(F?1:0);
