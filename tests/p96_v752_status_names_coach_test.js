// v752 ②③: 축구 status_id 13(미정) 전달 · 선발 팀 버튼/NBA 선수 기록 제목 한글 · 감독명(coach_id→coach/list). 인자: 배포 폴더
const fs=require('fs'); const D=process.argv[2]; const s=fs.readFileSync(D+'/server.js','utf8'), h=fs.readFileSync(D+'/public/index.html','utf8');
let P=0,F=0; const T=(c,m)=>{c?P++:F++; console.log((c?'PASS ':'FAIL ')+m);};
const grabFn=(src,name)=>{ const i=src.indexOf((src.indexOf('async function '+name+'(')>=0?'async function ':'function ')+name+'('); if(i<0)return ''; let j=src.indexOf('{',i),d=0,k=j; for(;k<src.length;k++){ if(src[k]==='{')d++; else if(src[k]==='}'){ d--; if(!d)break; } } return src.slice(i,k+1); };
(async()=>{
  // ② 실측 원문(2026-12-09 anyprobe): 3경기 status_id 13, 점수 0
  const raw=[{id:'zp5rzgh3ykz7q82',home_team_id:'4wyrn4h8xdyq86p',away_team_id:'k82rekho346repz',competition_id:'j1l4rjnhkdym7vx',status_id:13,match_time:1796734800,home_scores:[0,0,0,0,0,0,0],away_scores:[0,0,0,0,0,0,0],round:{round_num:10}},
             {id:'x7lm7phxg6klm2w',home_team_id:'318q66h0n90qo9j',away_team_id:'x7lm7phwp47m2wd',competition_id:'j1l4rjnhkdym7vx',status_id:13,match_time:1796724000,home_scores:[0,0,0,0,0,0,0],away_scores:[0,0,0,0,0,0,0]},
             {id:'okfin',home_team_id:'a',away_team_id:'b',status_id:8,match_time:1796724000,home_scores:[2],away_scores:[1]},
             {id:'okns',home_team_id:'a',away_team_id:'b',status_id:1,match_time:1796824000,home_scores:[0],away_scores:[0]},
             {id:'pst',home_team_id:'a',away_team_id:'b',status_id:9,match_time:1796724000,home_scores:[0],away_scores:[0]}];
  const tsFetch=async(p)=>p==='/football/match/diary'?{results:raw,results_extra:{team:[{id:'4wyrn4h8xdyq86p',name:'Saint Eloi Lupopo'},{id:'k82rekho346repz',name:'Blessing FC'}],competition:[{id:'j1l4rjnhkdym7vx',name:'DR Congo Vodacom Ligue 1'}]}}:{results:[]};
  const src=grabFn(s,'tsFootState')+'\n'+grabFn(s,'tsFootStatus')+'\n'+grabFn(s,'tsFootballGames')+'\nreturn tsFootballGames;';
  const G=await new Function('tsFetch',src)(tsFetch)('2026-12-08'); const by=id=>G.find(g=>g.id===id)||{};
  T(by('zp5rzgh3ykz7q82').abnStatus==='tbd'&&by('x7lm7phxg6klm2w').abnStatus==='tbd','S1 원문 status_id 13(미정) → abnStatus \'tbd\' 전달 (루포포·돈 보스코)');
  T(by('zp5rzgh3ykz7q82').hs===0&&by('zp5rzgh3ykz7q82').state==='scheduled','S2 점수·상태는 원문 그대로(점수 생성 없음, 종료로 추정 안 함)');
  T(by('okfin').state==='finished'&&by('okfin').abnStatus===null&&by('okns').abnStatus===null&&by('pst').abnStatus==='postponed','S3 다른 상태 코드(8 종료·1 예정·9 연기) 변화 없음');
  T(/if\(a==="tbd"\) return tl\(\{en:"Time TBD",ko:"일정 미정"/.test(h)&&/function fbDeadG\(g\)\{ return !!\(g&&\(g\.noPlay\|\|g\.abnStatus/.test(h),'S4 화면: tbd → 기존 라벨 \'일정 미정\', 예정 묶음 제외(기존 비정상 상태 처리)');
  // ③ 감독명: lineup/detail 원문 coach_id → coach/list
  const luRaw={results:{confirmed:1,home_formation:'4-2-3-1',away_formation:'3-5-2',coach_id:{home:'gy0or5jhj56qwzv',away:'1l4rjnhe4evm7vx'},lineup:{home:[{id:'p1',name:'A',first:1,x:50,y:10}],away:[{id:'p2',name:'B',first:1,x:50,y:10}]}}};
  const coachRaw={gy0or5jhj56qwzv:{id:'gy0or5jhj56qwzv',name:'Luis Garcia Plaza',nationality:'ESP'},'1l4rjnhe4evm7vx':{id:'1l4rjnhe4evm7vx',name:'Juan Funes',nationality:'ESP'}};
  let coachCalls=0; const tsF2=async(p,q)=>{ if(/lineup/.test(p))return luRaw; if(p==='/football/coach/list'){ coachCalls++; return {results:coachRaw[q.uuid]?[coachRaw[q.uuid]]:[]}; } return {}; };
  const src2='const _tsCoachCache=new Map();\n'+grabFn(s,'tsCoach')+'\n'+grabFn(s,'tsFootLineup')+'\nreturn tsFootLineup;';
  const fl=new Function('tsFetch','tsFbBuildSide','tsFbXYValid',src2)(tsF2,async a=>({xi:a.filter(p=>p.first),subs:[]}),()=>true);
  const r=await fl('4jwq2ghnj1z3m0v');
  T(r.teams&&r.teams[0].coach==='Luis Garcia Plaza'&&r.teams[1].coach==='Juan Funes','C1 세비야–말라가 감독: 원문 coach_id → 이름 (홈 '+(r.teams&&r.teams[0].coach)+' / 원정 '+(r.teams&&r.teams[1].coach)+')');
  luRaw.results.coach_id=null; const r2=await fl('x'); T(r2.teams[0].coach===''&&r2.teams[1].coach==='','C2 원문에 감독 ID·이름 없으면 빈칸 유지(추정 없음)');
  luRaw.results.home_coach={name:'Name In Raw'}; luRaw.results.coach_id={home:'gy0or5jhj56qwzv'}; const c0=coachCalls; const r3=await fl('y'); T(r3.teams[0].coach==='Name In Raw'&&coachCalls===c0,'C3 원문에 이름이 있으면 그대로(추가 조회 없음)');
  // ③ 한글 라벨 2곳
  T(/data-i="'\+i\+'">'\+esc\(\(function\(\)\{ var _sd=\(i===0\?g\.home:g\.away\), _nm=tt\.team\|\|_sd\|\|\("Team "\+\(i\+1\)\); return tnTeam\(_nm,"football"\)/.test(h),'K1 선발 팀 선택 버튼 = tnTeam(팀명,"football")');
  T(/'<div class="dt-sec-t">'\+esc\(tnTeam\(teamName,"basketball"\)\|\|teamName\)\+' · '\+T\.pts/.test(h),'K2 NBA 선수 기록 표 제목 = tnTeam(팀명,"basketball")');
  // 기능 검사: 버튼 식을 실제 tnTeam 대체 함수로 실행
  const _m=h.match(/esc\(\(function\(\)\{ var _sd=[\s\S]*?\}\)\(\)\)/); const expr=_m?_m[0]:'esc(tt.team)';
  const run=(lang)=>{ const tn=(n)=>lang==='ko'?({'Sevilla FC':'세비야 FC','Malaga':'말라가'}[n]||n):n; return [0,1].map(i=>new Function('esc','tnTeam','g','tt','i','return '+expr)(x=>x,tn,{home:'Sevilla FC',away:'Malaga'},{team:i?'Malaga':'Sevilla FC'},i)); };
  T(run('ko').join('|')==='세비야 FC|말라가'&&run('en').join('|')==='Sevilla FC|Malaga','K3 버튼 라벨 ko→\'세비야 FC|말라가\' / en→\'Sevilla FC|Malaga\'');
  console.log(`p96: ${P}/${P+F} PASS`); process.exit(F?1:0);
})().catch(e=>{ console.log('ERR',e.stack); process.exit(1); });
