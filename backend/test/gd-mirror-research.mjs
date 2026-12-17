// The GD mirror (streams.iqsmartgames.com) serves a 70-byte JS shell for tv and a
// ~15KB template for movies; outbound player links are built client-side. Load the
// real page in headless Chromium and report the resolved outbound hosts (host+path
// only — never query strings, tokens, or bodies).
import { chromium } from 'playwright-core';
import chromiumBinary from '@sparticuz/chromium';
const clean = (v) => String(v).replace(/[\r\n]+/g, ' ');
const notice = (title, msg) => console.log(`::notice title=${clean(title)}::${clean(msg).slice(0, 900)}`);
const targets = [
  'https://streams.iqsmartgames.com/embed/tv/101352/1/1',
  'https://streams.iqsmartgames.com/embed/tv/289517/1/1',
  'https://streams.iqsmartgames.com/embed/movie/tt5311514',
];
let browser;
try {
  browser = await chromium.launch({ executablePath: await chromiumBinary.executablePath(), args: chromiumBinary.args });
} catch (e) {
  notice('GDMirror', `ERR launch ${clean(String(e?.message ?? e)).slice(0, 150)}`);
  process.exit(1);
}
for (const url of targets) {
  const path = new URL(url).pathname;
  const page = await browser.newPage();await page.route('**qz.eringosanfract.com/**', route => route.fulfill({ status: 200, contentType: 'application/javascript', body: '/* ad stubbed in tests */' }));
  const requests = new Set();
  page.on('request', (r) => {
    try {
      const u = new URL(r.url());
      if (!/iqsmartgames\.com|google|cloudflare|jsdelivr|w3\.org|gstatic/.test(u.hostname)) {
        requests.add(u.host + u.pathname);
      }
    } catch {}
  });
  try {
    await page.goto(url, { waitUntil: 'networkidle', timeout: 25000 });
    const links = await page.evaluate(() => {
      const out = new Set();
      for (const el of document.querySelectorAll('a[href], iframe[src], source[src], video[src]')) {
        const u = el.href || el.src;
        if (u && !/iqsmartgames\.com|google|cloudflare|jsdelivr|w3\.org|gstatic/.test(u)) {
          try { const p = new URL(u); out.add(p.host + p.pathname); } catch { out.add(String(u).slice(0, 60)); }
        }
      }
      return [...out];
    });
    notice('GDMirrorPage', `path=${path} status=ok domLinks=${links.slice(0, 10).join(' | ') || 'none'}`);
    notice('GDMirrorNet', `path=${path} requests=${[...requests].slice(0, 14).join(' | ') || 'none'}`);
    const html = await page.content();
    notice('GDMirrorHtml', `path=${path} bytes=${html.length} hasPlayer=${/player|video|source/i.test(html) ? 1 : 0}`);
  } catch (e) {
    notice('GDMirrorPage', `path=${path} ERR ${clean(String(e?.message ?? e)).slice(0, 150)}`);
  }
  await page.close();
}
await browser.close();
console.log('::notice title=GDMirrorDone::done');
