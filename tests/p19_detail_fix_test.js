// v708 §2: 배구 서브 범실/최다 연속 매핑, 과거 배구 개요 세트 점수, 예정 축구 라인업 바로가기. 인자: public/index.html
const fs=require('fs'); const {JSDOM}=require('jsdom');
let html=fs.readFileSync(process.argv[2],'utf8');
html=html.replace('  function leagueBar(games){','  window.__D={open:function(g){return openDetail(g)},dt:function(){return _dt},rd:function(){return renderDetail()},S:function(){return S},sync:function(){return syncDetailScore(true)}};\n  function leagueBar(games){');
let P=0,F=0; const T=(c,m)=>{c?P++:F++; console.log((c?'PASS ':'FAIL ')+m);};
const OMSK={"found":true,"src":"history","score":["23xmvzhlvw4xqg8",100,0,{"ft":[0,3],"p1":[23,25],"p2":[22,25],"p3":[13,25]}],"scopes":[{"scope":0,"rows":[{"id":1,"home":3,"away":8},{"id":2,"home":4,"away":8},{"id":3,"home":58,"away":75},{"id":4,"home":2,"away":10},{"id":5,"home":6,"away":3},{"id":6,"home":18,"away":34},{"id":7,"home":59,"away":74},{"id":8,"home":0.3051,"away":0.4595},{"id":9,"home":40,"away":41},{"id":10,"home":74,"away":59},{"id":11,"home":0.5405,"away":0.6949}]},{"scope":1,"rows":[{"id":1,"home":1,"away":3},{"id":2,"home":4,"away":5},{"id":3,"home":23,"away":25},{"id":4,"home":2,"away":6},{"id":5,"home":2,"away":2}]}]};
let calls=[]; let LU={teams:[]}; let LUFAIL=false; let GAMES=[];
const fetchStub=async(u)=>{ u=String(u); calls.push(u); let b={};
 if(u.includes('/api/football/lineup')){ if(LUFAIL) return {ok:false,status:500,json:async()=>({}),text:async()=>''}; b=LU; } else if(u.includes('/api/volleyball/live')) b=OMSK; else if(u.includes('/api/asports/games')) b={games:JSON.parse(JSON.stringify(GAMES))}; else if(u.includes('/api/config')) b={build:'t',flags:{}};
 return {ok:true,status:200,json:async()=>b,text:async()=>JSON.stringify(b)}; };
const dom=new JSDOM(html,{runScripts:'dangerously',pretendToBeVisual:true,url:'https://liveup.fans/',beforeParse(w){ w.fetch=fetchStub; w.matchMedia=()=>({matches:false,addListener(){},removeListener(){},addEventListener(){},removeEventListener(){}}); w.scrollTo=()=>{}; w.Element.prototype.scrollTo=function(){}; w.Element.prototype.scrollIntoView=function(){}; try{w.localStorage.setItem('liveup_lang_user','ko');}catch(e){} }});
const w=dom.window; const sleep=ms=>new Promise(r=>setTimeout(r,ms)); const D=()=>w.__D; const body=()=>(w.document.getElementById('dtBody')||{}).textContent||'';
(async()=>{ await sleep(1500);
 // (1) 과거 배구 종료 경기(팀 최근 전적 경로처럼 setScores 없음)
 const vg={id:'ts23xmvzhlvw4xqg8',sport:'volleyball',home:'Omsk Women',away:'Dynamo Moscow Women',hs:0,as:3,state:'finished',setScores:null,period:null,league:'Russian Superleague Women',date:new Date(Date.now()-5*86400e3).toISOString(),vbHomeId:'h',vbAwayId:'a'};
 D().open(vg); await sleep(800);
 const ov=body(); console.log('  개요: '+ov.replace(/\s+/g,' ').slice(0,160));
 T(/23/.test(ov)&&/25/.test(ov)&&/13/.test(ov)&&!/미제공/.test(ov),'V1 팀 전적에서 연 종료 배구 개요에 세트별 점수(23–25·22–25·13–25) 표시, 미제공 안내 없음');
 T(calls.filter(c=>c.includes('/api/volleyball/live')).length<=2,'V2 세트 점수 보충은 같은 경기 ID 원본 1회 조회(반복 조회 없음)');
 // (2) 기록 탭 매핑
 D().dt().tab='vbstats'; D().rd(); await sleep(600);
 const rows=[...w.document.querySelectorAll('#dtBody .stbar .lab')].map(e=>e.textContent.replace(/\s+/g,' ').trim());
 console.log('  기록: '+rows.join(' | '));
 const se=rows.find(r=>/서브 범실/.test(r)), mr=rows.find(r=>/최다 연속/.test(r));
 T(se&&/^2\s*서브 범실\s*10$/.test(se),'V3 서브 범실 2–10 (AiScore와 일치)');
 T(mr&&/^4\s*최다 연속 득점\s*8$/.test(mr),'V4 최다 연속 득점 4–8 (AiScore와 일치)');
 T(rows.some(r=>/^3\s*에이스\s*8$/.test(r))&&rows.some(r=>/58/.test(r)&&/75/.test(r)),'V5 에이스 3–8·총득점 58–75 기존 행 그대로');
 // (3) 예정 축구 라인업 상태 구분 (cov.lineup 0)
 const S=D().S(); const fg={id:'tsvmqy9iv95p1hgk9',sport:'football',home:'Chelsea',away:'Crystal Palace',state:'scheduled',hs:null,as:null,league:'English Premier League',leagueId:'jednm9whz0ryox8',date:new Date(Date.now()+3*3600e3).toISOString(),cov:{lineup:0,mlive:1}};
 const pillTxt=()=>((w.document.querySelector('#ovLuState')||{}).textContent||'');
 // 3a 같은 대회 다른 경기는 라인업 수신 → 발표 전
 S.data={'football|x':{games:[fg,{id:'o1',sport:'football',leagueId:'jednm9whz0ryox8',state:'finished',cov:{lineup:1,mlive:1}}]}};
 LU={teams:[],note:'no-lineup'}; D().open(fg); await sleep(700);
 let tabs=[...w.document.querySelectorAll('.dt-tab')].map(b=>b.dataset.dt);
 T(!w.document.querySelector('#dtBody .ovj[data-go="lineup"]')&&!pillTxt().trim()&&tabs.indexOf('lineup')<0,'L1 (v734 변경) 라인업 자료 없음 → 안내 칸까지 숨김, 탭 없음 ('+pillTxt().trim()+')');
 // 3b 같은 대회 종료 경기들 모두 라인업 없음 → 공급사 미제공으로 보임
 S.data={'football|x':{games:[fg,{id:'o2',sport:'football',leagueId:'jednm9whz0ryox8',state:'finished',cov:{lineup:0,mlive:1}},{id:'o3',sport:'football',leagueId:'jednm9whz0ryox8',state:'finished',cov:{lineup:0,mlive:0}}]}};
 D().open(Object.assign({},fg)); await sleep(700);
 T(!pillTxt().trim(),'L2 (v734 변경) 공급사 미제공으로 보여도 안내 칸 숨김 ('+pillTxt().trim()+')');
 // 3c 비교할 경기 없음 → 구분 불가
 S.data={}; D().open(Object.assign({},fg)); await sleep(700);
 T(!pillTxt().trim(),'L3 (v734 변경) 비교 근거 없어도 안내 칸 숨김 ('+pillTxt().trim()+')');
 // 3d 조회 실패 → 조회 실패 + 재시도
 LUFAIL=true; D().open(Object.assign({},fg)); await sleep(700);
 T(/불러오지|실패/.test(pillTxt())&&!!w.document.querySelector('#ovLuRetry')&&!/발표 전/.test(pillTxt()),'L4 조회 실패는 "발표 전"이 아니라 실패 안내 + 재시도 ('+pillTxt().trim()+')');
 // 3e 재시도 → 실제 자료 도착 → 바로가기·탭 열림 → 클릭 시 라인업 탭
 LUFAIL=false; LU={teams:[{team:'Chelsea',startXI:[{name:'A'}],subs:[]},{team:'Crystal Palace',startXI:[{name:'B'}],subs:[]}],kind:'confirmed'};
 w.document.querySelector('#ovLuRetry').click(); await sleep(800);
 let btn=w.document.querySelector('#dtBody .ovj[data-go="lineup"]'); tabs=[...w.document.querySelectorAll('.dt-tab')].map(b=>b.dataset.dt);
 T(!!btn&&tabs.indexOf('lineup')>=0,'L5 실제 라인업 자료가 들어오면(cov 표시 0이어도) 바로가기와 라인업 탭이 열림');
 if(btn){ btn.click(); await sleep(500); } T(D().dt().tab==='lineup'&&/Chelsea|첼시/.test(body()),'L6 바로가기 → 라인업 탭 이동, 선수 표시');   // v752: 선발 팀 버튼이 한글명(tnTeam)으로 표시되므로 한글명도 인정
 // 3f 라인업 탭 자체: 서버 error 응답은 '미발표'가 아니라 실패로
 LU={teams:[],error:'timeout'}; const fg3=Object.assign({},fg,{id:'tsz',cov:{lineup:1,mlive:1}}); D().open(fg3); await sleep(500); D().dt().tab='lineup'; D().rd(); await sleep(600);
 T(!/발표/.test(body())&&/불러오지|실패/.test(body()),'L7 라인업 탭: 서버 조회 오류를 "아직 발표 전"으로 표시하지 않음 ('+body().replace(/\s+/g,' ').slice(0,40)+')');
 // 3h 상세를 열어 둔 사이 목록 갱신으로 cov.lineup 0→1 → 바로가기 열림
 LU={teams:[]}; S.data={}; const fg4=Object.assign({},fg,{id:'tsq'}); D().open(fg4); await sleep(600);
 const before=!!w.document.querySelector('#dtBody .ovj[data-go="lineup"]');
 GAMES=[Object.assign({},fg4,{cov:{lineup:1,mlive:1}})]; D().sync(); await sleep(700);
 T(!before&&!!w.document.querySelector('#dtBody .ovj[data-go="lineup"]'),'L9 열어 둔 화면에서 공급사 라인업 수신 표시가 바뀌면 바로가기·탭이 자동으로 열림');
 // 3g 라인업 수신 표시 cov.lineup=1 예정 경기는 기존처럼 버튼
 LU={teams:[]}; const fg2=Object.assign({},fg,{id:'tsx',cov:{lineup:1,mlive:1}}); D().open(fg2); await sleep(600);
 T(!!w.document.querySelector('#dtBody .ovj[data-go="lineup"]'),'L8 cov.lineup=1 예정 경기는 바로가기 버튼(기존 동작)');
 console.log('PASS '+P+' / FAIL '+F); if(F)process.exitCode=1; process.exit(process.exitCode||0);
})();
