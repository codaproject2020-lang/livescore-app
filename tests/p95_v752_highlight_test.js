// v752 ① 하이라이트: 실측 검색 결과(2026-12-09 YouTube Data API, 운영 서버와 같은 검색어)로 서버 선택 로직 검사. 인자: 배포 폴더
const fs=require('fs'); const D=process.argv[2]; const s=fs.readFileSync(D+'/server.js','utf8'), h=fs.readFileSync(D+'/public/index.html','utf8');
let P=0,F=0; const T=(c,m)=>{c?P++:F++; console.log((c?'PASS ':'FAIL ')+m);};
const seg=(a,b)=>{ const i=s.indexOf(a), j=s.indexOf(b,i); if(i<0||j<0) throw new Error('seg '+a); return s.slice(i,j); };
// 실측 검색 결과(운영 검색어 그대로: `${home} vs ${away} highlights ${league}`)
const SR={
 'Sevilla FC vs Malaga highlights Spanish La Liga':[['_vy_w-CNvvg','SEVILLA FC 6 - 1 MÁLAGA CF | RESUMEN LALIGA EA SPORTS','LALIGA EA SPORTS','UCTv-XvfzLX3i4IGWAm4sbmA','2026-12-07T23:00:19Z'],['nV36e-uP6z0','SEVILLA - MALAGA | TRẬN DERBY KINH HOÀNG | LALIGA EA SPORTS 26/27','SCTV Thể Thao Official','UCiWyQp2HgKX2-WQUq11V8FA','2026-12-07T23:07:58Z'],['-YhsGnX3GkA','⚽ Sevilla vs Malaga: Intense LaLiga Match Highlights #ugtv #football','Ultimate Goal TV','UCj3_NaRRi1CyKw_7s06nqtA','2026-12-07T12:44:45Z'],['BUoGiv8IfgM','Hasil Liga Spanyol Tadi Malam ~ SEVILLA vs MALAGA ~ Laliga 2026 Pekan ke 15','Alfaith SportsTV','UC9gSC3cY0zHUT46URWY5auQ','2026-12-07T22:07:05Z'],['mD-ZklYdpDM','Resumen de Sevilla FC vs Málaga CF (4-1)','LALIGA EA SPORTS','UCTv-XvfzLX3i4IGWAm4sbmA','2016-12-17T23:00:02Z'],['yBvnnWyUjNk','Resumen de Málaga CF vs Sevilla FC (0-1)','LALIGA EA SPORTS','UCTv-XvfzLX3i4IGWAm4sbmA','2018-02-28T23:00:03Z']],
 'Toronto Raptors vs Charlotte Hornets highlights NBA':[['13sbiplG3Zo','HORNETS at RAPTORS | FULL GAME HIGHLIGHTS | December 7, 2026','NBA','UCWJ2lWNubArHWmf3FIHbfcQ','2026-12-08T03:25:58Z'],['C8qBCZ_SDSw','Charlotte Hornets vs Toronto Raptors Full Game Highlights - December 7, 2026 | NBA Season','GAMETIME HIGHLIGHTS','UC0LrZO9wORIqn_aRJtKdgfA','2026-12-08T03:38:19Z'],['NUVnotJMeCg','EXTENDED: HORNETS at RAPTORS | FULL GAME HIGHLIGHTS | December 7, 2026','NBA','UCWJ2lWNubArHWmf3FIHbfcQ','2026-12-08T06:19:12Z'],['dpuevL29pas','The Final 4:52 was ABSOLUTELY CRAZY! Hornets at Raptors ','NBA','UCWJ2lWNubArHWmf3FIHbfcQ','2026-12-08T05:13:14Z'],['wnvF0wUKvdo','Scottie Barnes MADE RAPTORS HISTORY with 54 PTS vs Hornets | December 7, 2026','NBA','UCWJ2lWNubArHWmf3FIHbfcQ','2026-12-08T04:17:03Z'],['UcYtsValMpY','Charlotte Hornets x Toronto Raptors | Melhores Momentos NBA','NBA Brasil','UCsiCOcr5SZAWlJMfcw9P__w','2026-12-08T04:32:11Z']],
 'New York Islanders vs Colorado Avalanche highlights National Hockey League':[['kHJ_kInW_KA','Avalanche vs. Islanders | NHL Highlights | Dec 7, 2026','NHL','UCqFMzb-4AUf6WAIbl132QKA','2026-12-07T21:18:28Z'],['M5pJ0TKFT10','NHL Highlights | Avalanche vs. Islanders - December 7, 2026','SPORTSNET','UCVhibwHk4WKw4leUt6JfRLg','2026-12-08T00:44:59Z'],['-xihE_GKAlI','Avalanche vs. Islanders | NHL Highlights | December 04, 2025','NHL','UCqFMzb-4AUf6WAIbl132QKA','2025-12-05T03:21:44Z'],['pyBMFOF25WQ','Islanders @ Avalanche 3/1 | NHL Highlights 2022','NHL','UCqFMzb-4AUf6WAIbl132QKA','2022-03-02T05:18:29Z'],['5NMJ3P57nCQ','Avalanche @ Islanders 3/7 | NHL Highlights 2022','NHL','UCqFMzb-4AUf6WAIbl132QKA','2022-03-08T03:37:35Z'],['Vlio6iU6Ld4','Islanders vs. Avalanche | NHL Highlights | November 16, 2025','NHL','UCqFMzb-4AUf6WAIbl132QKA','2025-11-17T05:24:53Z']],
 'Incheon Heungkuk Pink Spiders Women vs IBK Women highlights V리그 여자부':[['b7Dhb4wCjRY','[흥캠 REC.🔴] 홈경기 두 번째 셧아웃 경기! (vsIBK기업은행 하이라이트)','흥국생명배구단 PINKSPIDERS','UCf52e2rtURcDG6Z2u1RkpzQ','2022-11-10T02:00:09Z'],['X00cT_LxTKU','(충격) V-리그에서 2년 만에 나온 25득점 미들 블로커!! | 25-26시즌 2R vs 흥국생명 시마무라 득점 하이라이트','페퍼저축은행 AI PEPPERS 배구단','UCrIylx59jK4LO-0GXY4iQ4A','2025-11-15T09:00:55Z'],['tMGY4bELj-U','VLEAGUE KOREAN WOMEN VOLLEYBALL SEASON 20/21 HEUNGKUK LIFE PINK SPIDER vs GS CALTEX 260121 HOME','Jaeyeong17','UCorHSfjwLsXrgRcFN4-m3aQ','2021-01-27T02:24:07Z'],['5PTHupUNTwM','PLAYOFF ROUND 3 Korean Women Volleyball season 20/21 HK PINK SPIDERS vs IBK ALTOS 240321','Jaeyeong17','UCorHSfjwLsXrgRcFN4-m3aQ','2021-03-25T00:38:27Z'],['mMUz46XES1M',"Gyeongbuk Gimcheon Hi-pass vs. Incheon Pink Spiders - Full Match | KOVO Women's Volleyball League",'Volleyball World','UCNMg6XDhRZI2QzL4pWOvP_w','2020-08-28T13:00:11Z'],['N6B623VuD_E','한국도로공사 VS 흥국생명 챔피언결정전 3차전 하이라이트','BINGOMAN','UCwLNm-SrLTWapeedw8UgHDA','2023-04-02T14:30:06Z']]};
// 실측 재생 가능성(videos.list, KR): 13sbiplG3Zo·NUVnotJMeCg 는 KR 미허용(허용국 목록에 KR 없음)
const NOPLAY=new Set(['13sbiplG3Zo','NUVnotJMeCg']);
function build(srOverride, cfgCh){
  let calls={search:0,videos:0};
  const fakeFetch=async(url)=>{ const u=new URL(url); if(/\/search/.test(u.pathname)){ calls.search++; const q=u.searchParams.get('q'); const arr=(srOverride&&srOverride[q])||SR[q]||[]; return {json:async()=>({items:arr.map(a=>({id:{videoId:a[0]},snippet:{title:a[1],channelTitle:a[2],channelId:a[3],publishedAt:a[4]}}))})}; }
    calls.videos++; const ids=u.searchParams.get('id').split(','); return {json:async()=>({items:ids.map(id=>({id,status:{embeddable:true},contentDetails:NOPLAY.has(id)?{regionRestriction:{allowed:['US','JP']}}:{}}))})}; };
  const H={}; const app={get:(p,f)=>{H['GET '+p]=f;},post:(p,f)=>{H['POST '+p]=f;},delete:()=>{},put:()=>{}};
  const src=`const cache=new Map(); const CFG={ytChannels:${JSON.stringify(cfgCh||[])},flags:{}}; const HIGHLIGHTS=new Map(), HL_QUEUE=new Map(), HL_EXCLUDE=new Set(); const highlightsCol=null,hlQueueCol=null,hlExcludeCol=null; function sportOn(){return true} async function fullGamesCached(){return {games:[]}} function adminOK(){return false}
`+seg('const OFFICIAL_CHANNELS = [','// oEmbed로')+seg('function hlKey(sport, matchId)','// 관리자: 전체 목록')+seg('const YT_KEY =','function _hlFeedFinished')+`
return {H, HL_QUEUE, HIGHLIGHTS, _hlTried, hlAutoMatch, _hlNorm, HL_BAD_RE};`;
  const R=new Function('fetch','app','setInterval','process','H',src)(fakeFetch,app,()=>0,{env:{}},H); R.calls=()=>calls; return R;
}
async function api(X,q){ let out; await X.H['GET /api/highlight']({query:q},{json:o=>{out=o;},set(){}}); return out; }
const Q={fb:{sport:'football',id:'ts4jwq2ghnj1z3m0v',finished:'1',home:'Sevilla FC',away:'Malaga',league:'Spanish La Liga',date:'2026-12-07'},
 bk:{sport:'basketball',id:'ts2y8m4ptw2v5nml0',finished:'1',home:'Toronto Raptors',away:'Charlotte Hornets',league:'NBA',date:'2026-12-08'},
 hk:{sport:'hockey',id:'ts4jwq2lbw28gpr0v',finished:'1',home:'New York Islanders',away:'Colorado Avalanche',league:'National Hockey League',date:'2026-12-07'},
 vb:{sport:'volleyball',id:'ts965mkdh0lkkjr1g',finished:'1',home:'Incheon Heungkuk Pink Spiders Women',away:'IBK Women',league:'V리그 여자부',date:'2026-12-08'}};
(async()=>{
  let X=build();
  T(X._hlNorm('SEVILLA FC 6 - 1 MÁLAGA CF').indexOf('malaga')>=0 && X._hlNorm('흥국생명 하이라이트')==='흥국생명 하이라이트','H1 악센트 제거 비교(MÁLAGA→malaga)·한글 보존');
  let r=await api(X,Q.fb); T(r.highlight&&r.highlight.videoId==='_vy_w-CNvvg'&&r.highlight.official===true&&r.highlight.channelId==='UCTv-XvfzLX3i4IGWAm4sbmA','H2 세비야–말라가 → LALIGA EA SPORTS 공식 영상 _vy_w-CNvvg (실제 '+JSON.stringify(r.highlight&&[r.highlight.videoId,r.highlight.channel])+' '+(r.candidateHidden||'')+')');
  r=await api(X,Q.bk); T(r.highlight&&r.highlight.official&&r.highlight.videoId==='dpuevL29pas','H3 토론토–샬럿 → KR 재생 불가(13sbiplG3Zo) 탈락 후 NBA 공식 적격 영상 dpuevL29pas (실제 '+(r.highlight&&r.highlight.videoId)+')');
  r=await api(X,Q.hk); T(r.highlight&&r.highlight.official&&r.highlight.videoId==='kHJ_kInW_KA','H4 아일랜더스–콜로라도 → NHL 공식 kHJ_kInW_KA (실제 '+(r.highlight&&r.highlight.videoId)+')');
  r=await api(X,Q.vb); T(!r.highlight&&!r.candidateHidden,'H5 흥국생명–IBK → 12/8 경기 영상이 검색 결과에 없음 → 카드 없음(제외 사유 없음)');
  // 단계 기록: 흥국생명–IBK 최초 0건 단계
  { const it=SR['Incheon Heungkuk Pink Spiders Women vs IBK Women highlights V리그 여자부']; const d=Date.parse('2026-12-08'); const same=it.filter(a=>Math.abs(Date.parse(a[4])-d)<3*86400e3); T(same.length===0,'H6 흥국생명–IBK 최초 0건 단계 = 검색 결과(6건 중 경기일 ±3일 영상 0건 — 영문 팀명 검색어)'); }
  // v751 재현: 이전 버전 로직은 세비야에서 비공식 후보 → 숨김
  // 큐 고착: 비공식 후보가 큐에 있어도 재탐색으로 공식 영상 표시
  X=build(); X.HL_QUEUE.set('football:ts4jwq2ghnj1z3m0v',{key:'football:ts4jwq2ghnj1z3m0v',sport:'football',matchId:'ts4jwq2ghnj1z3m0v',videoId:'nV36e-uP6z0',channelId:'UCiWyQp2HgKX2-WQUq11V8FA',title:'SEVILLA - MALAGA'});
  r=await api(X,Q.fb); T(r.highlight&&r.highlight.videoId==='_vy_w-CNvvg','H7 큐에 남은 비공식 후보(nV36e-uP6z0) → 재탐색해 공식 영상 표시 (실제 '+(r.highlight&&r.highlight.videoId)+')');
  const c1=X.calls().search; await api(X,Q.fb); T(X.calls().search===c1,'H8 표시 후 같은 경기 재조회 시 YouTube 검색 추가 0회');
  // 첫 후보 탈락 → 다음 적격 영상
  X=build({'Sevilla FC vs Malaga highlights Spanish La Liga':[SR['Sevilla FC vs Malaga highlights Spanish La Liga'][1],SR['Sevilla FC vs Malaga highlights Spanish La Liga'][2],['PldoJDlblSk','Sevilla FC - Málaga CF (6-1) LALIGA | Resumen','Sevilla FC','UCLy9lmj_0cqffXUzbGHNmYA','2026-12-08T09:00:00Z']]});
  r=await api(X,Q.fb); T(r.highlight&&r.highlight.videoId==='PldoJDlblSk'&&r.highlight.official,'H9 앞 두 후보(비공식) 탈락 → 구단 공식(Sevilla FC) 영상 표시 = 공식 하이라이트');
  // 운영자 승인 유튜버 → '하이라이트'(official false, approved true)
  X=build({'Sevilla FC vs Malaga highlights Spanish La Liga':[SR['Sevilla FC vs Malaga highlights Spanish La Liga'][2]]},[{channelId:'UCj3_NaRRi1CyKw_7s06nqtA',name:'Ultimate Goal TV',kind:'approved'}]);
  r=await api(X,Q.fb); T(r.highlight&&r.highlight.approved===true&&r.highlight.official===false,'H10 운영자 승인 유튜버 영상 → approved=true, official=false (화면 \'하이라이트\')');
  X=build({'Sevilla FC vs Malaga highlights Spanish La Liga':[SR['Sevilla FC vs Malaga highlights Spanish La Liga'][2]]});
  r=await api(X,Q.fb); T(!r.highlight&&r.candidateHidden==='unofficial-channel','H11 승인 안 된 유튜버 영상은 계속 숨김');
  T(!X.HL_BAD_RE.test('HORNETS at RAPTORS | FULL GAME HIGHLIGHTS')&&X.HL_BAD_RE.test('Full Game Replay')&&X.HL_BAD_RE.test('FULL MATCH'),'H12 NBA "FULL GAME HIGHLIGHTS"는 하이라이트로 인정, 풀경기·다시보기는 계속 제외');
  // 화면: 라벨·임베드 제한 폴백
  T(/h\.official!==true&&h\.approved!==true&&!h\.updatedAt/.test(h)&&/ko:"공식 하이라이트"/.test(h)&&/tl\(\{en:"Highlights",ko:"하이라이트",/.test(h),'H13 화면 라벨: 공식=\'공식 하이라이트\', 승인 유튜버=\'하이라이트\'');
  T(/onError:function\(\)\{ hlFallback\(\); \}/.test(h)&&/function hlFallback\(\)[\s\S]{0,400}href="'\+esc\(h\.url\)\+'"/.test(h)&&/ko:"YouTube에서 보기"/.test(h),'H14 임베드 제한(onError) → 썸네일+\'YouTube에서 보기\' 링크로 교체');
  console.log(`p95: ${P}/${P+F} PASS`); process.exit(F?1:0);
})().catch(e=>{ console.log('ERR',e.stack); process.exit(1); });
