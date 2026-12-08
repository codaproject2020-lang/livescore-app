// LIVE UP · 최소 서비스워커 (PWA 설치 가능 조건 충족)
const CACHE = 'liveup-v747';
const CORE = ['/', '/index.html', '/logo.png.jpg', '/manifest.json'];

self.addEventListener('install', (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(CORE).catch(() => {})));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))));
  self.clients.claim();
});
// 네트워크 우선 + 오프라인 시 캐시 폴백
//  ⚠️ 중요: 네트워크 실패 시 app.js/styles.css 같은 리소스에 index.html(HTML)을 돌려주면 JS가 깨져 "자꾸 오류"가 남.
//      → 페이지(navigate)만 index 폴백, 스크립트/스타일/이미지는 폴백 금지. API는 항상 네트워크(캐시 오염 방지).
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  let url; try { url = new URL(e.request.url); } catch (_) { return; }
  if (url.pathname.indexOf('/api/') === 0) { e.respondWith(fetch(e.request)); return; }
  e.respondWith(
    fetch(e.request).catch(() => caches.match(e.request).then(r => {
      if (r) return r;
      if (e.request.mode === 'navigate') return caches.match('/');
      return new Response('', { status: 504, statusText: 'offline' });
    }))
  );
});

// 🔔 웹 푸시 수신 (앱이 완전히 닫혀 있어도 동작)
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = { title: 'LIVE UP', body: e.data ? e.data.text() : '' }; }
  const title = d.title || 'LIVE UP';
  const opts = {
    body: d.body || '',
    icon: '/logo-t.png',
    badge: '/logo-t.png',
    tag: d.tag || (d.gameId ? 'liveup-' + d.gameId : undefined),
    renotify: true,
    data: { gameId: d.gameId || '', sport: d.sport || '', d: d.d || '', url: d.url || '' }
  };
  e.waitUntil((async () => {
    await self.registration.showNotification(title, opts);
    // 열려 있는 앱에 알림함 기록용으로 전달
    try {
      const cs = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      cs.forEach(c => c.postMessage({ type: 'push', kind: d.kind || '', title, body: opts.body, ev: (d.sport && d.gameId) ? (d.sport + ':' + d.gameId) : '' }));   // v744: kind(test 등) — 화면의 '도착 확인' 단계
    } catch (err) {}
  })());
});

// 알림 클릭 → 해당 경기의 최신 상세 (종목·경기 ID·날짜 정확히 전달. 이름 추정 금지)
/* v746: 종전엔 matchAll 의 첫 창(관리자 창 포함)에 요청만 보내고 처리 여부를 확인하지 않았음 + 앱이 닫혔을 때 주소에 날짜가 없었음.
   ① 관리자 창(/admin*)은 대상에서 제외 ② 일반 창(보이는 창 우선)에 열기 요청 → 1.5초 안에 '처리함' 응답이 오면 그 창만 앞으로
   ③ 응답이 없으면 그 창을 같은 상세 주소로 직접 이동 ④ 일반 창이 없으면 새 창. 어느 경우든 한 번 클릭에 상세 하나만 연다.
   주소 = 기존 경기 공유 상세 형식 /?ev=<종목>:<ID>&d=<날짜>. 경기 ID가 없는 알림(테스트)은 앱만 연다. */
const _ackWait = new Map();
self.addEventListener('message', (e) => { const m = e.data || {}; if (m.type === 'openAck' && m.token && _ackWait.has(m.token)) { const r = _ackWait.get(m.token); _ackWait.delete(m.token); r(true); } });
function swGameUrl(sport, gid, d) { if (!sport || !gid) return '/'; return '/?ev=' + encodeURIComponent(sport + ':' + gid) + (d ? '&d=' + encodeURIComponent(d) : ''); }
function swIsAdmin(c) { try { return /^\/admin/i.test(new URL(c.url).pathname); } catch (e) { return false; } }
function swAsk(c, msg, ms) { return new Promise((res) => { const t = setTimeout(() => { _ackWait.delete(msg.token); res(false); }, ms); _ackWait.set(msg.token, (v) => { clearTimeout(t); res(v); }); try { c.postMessage(msg); } catch (e) { clearTimeout(t); _ackWait.delete(msg.token); res(false); } }); }
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const data = e.notification.data || {};
  const gid = data.gameId || '', sport = data.sport || '', d = data.d || '';
  const ev = (sport && gid) ? (sport + ':' + gid) : '';
  const url = ev ? (data.url || swGameUrl(sport, gid, d)) : '/';
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const app = all.filter(c => !swIsAdmin(c));
    app.sort((a, b) => ((b.focused ? 2 : 0) + (b.visibilityState === 'visible' ? 1 : 0)) - ((a.focused ? 2 : 0) + (a.visibilityState === 'visible' ? 1 : 0)));
    const c = app[0];
    if (!c) { await self.clients.openWindow(url); return; }
    try { await c.focus(); } catch (err) {}
    if (!ev) return;   // 테스트 알림 등 경기 없음 → 앱만 앞으로
    const token = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    const ok = await swAsk(c, { type: 'openEvent', gameId: gid, sport, ev, d, token }, 1500);
    if (ok) return;
    try { if ('navigate' in c) { const n = await c.navigate(url); if (n) { try { await n.focus(); } catch (err) {} return; } } } catch (err) {}
    await self.clients.openWindow(url);
  })());
});
