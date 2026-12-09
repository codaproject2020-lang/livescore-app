// v750 검수용: 서버 프로세스의 외부 호출을 가로채 통제(실제 Google 호출 없음). MOCK_FILE의 mode(ok|503)를 매 호출마다 읽음.
const fs = require('fs');
const MF = process.env.MOCK_FILE, LOG = process.env.MOCK_LOG;
const LONG = process.env.MOCK_LONG_LINK, IMG = process.env.MOCK_IMG;
function mode() { try { return JSON.parse(fs.readFileSync(MF, 'utf8')).mode; } catch (e) { return 'ok'; } }
function log(o) { try { fs.appendFileSync(LOG, JSON.stringify(o) + '\n'); } catch (e) {} }
const now = Date.now();
function rss(q) {
  const items = [];
  const it = (title, link, img, ago) => '<item><title><![CDATA[' + title + ']]></title><link>' + link.replace(/&/g, '&amp;') + '</link><pubDate>' + new Date(now - ago).toUTCString() + '</pubDate><source url="https://www.marca.com">Marca</source>' + (img ? '<media:content url="' + img.replace(/&/g, '&amp;') + '" medium="image"/>' : '') + '<description><![CDATA[' + title + ']]></description></item>';
  if (/sevilla/i.test(q) && /malaga/i.test(q)) items.push(it('Sevilla FC vs Malaga: preview, lineups and how to watch the LaLiga match - Marca', LONG, IMG, 3600e3));
  else if (/sevilla/i.test(q)) items.push(it('Sevilla FC coach Pimienta confirms lineup changes - Marca', 'https://www.marca.com/futbol/sevilla/2026/12/08/sevilla-squad.html', IMG, 7200e3));
  else if (/malaga/i.test(q)) items.push(it('Malaga CF striker Roberto suffers hamstring injury, says manager - Marca', 'https://www.marca.com/futbol/malaga/2026/12/08/malaga-injury.html', IMG, 7200e3));
  else if (/liga/i.test(q)) items.push(it('La Liga football: Barcelona extend lead after Getafe draw, Real Madrid win - Marca', 'https://www.marca.com/futbol/primera-division/2026/12/08/laliga-round.html', IMG, 7200e3));
  return '<?xml version="1.0"?><rss><channel>' + items.join('') + '</channel></rss>';
}
const R = (status, body, ct) => new Response(body, { status, headers: { 'content-type': ct || 'text/xml' } });
globalThis.fetch = async (u, opt) => {
  const url = String(u && u.url || u);
  if (/news\.google\.com/.test(url)) { const m = mode(); const kind = /\/rss\/search/.test(url) ? 'search' : 'resolve'; const q = decodeURIComponent((url.match(/[?&]q=([^&]+)/) || [])[1] || '');
    log({ t: Date.now(), kind, mode: m, q: q.slice(0, 60) });
    if (m === '503') return R(503, '<html>Sorry... We\'re sorry</html>', 'text/html');
    if (kind === 'search') return R(200, rss(q)); return R(200, '<html></html>', 'text/html'); }
  if (/espn\.com/.test(url)) return R(200, '<?xml version="1.0"?><rss><channel></channel></rss>');
  if (/marca\.com/.test(url)) return R(200, '<html><head></head></html>', 'text/html');
  return R(503, '{}', 'application/json');
};
