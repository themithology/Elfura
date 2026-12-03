#!/usr/bin/env node
// One-shot existence probe for the Source 6 manifest bucket (status codes only, no payloads).
const ORIGIN = 'https://r2.vidsync.pro';
const targets = [
  'anime/21/1_1.json','anime/21/1_2.json','anime/21/1_10.json','anime/21/1_100.json','anime/21/1_300.json','anime/21/1_500.json','anime/21/1_700.json','anime/21/1_900.json','anime/21/1_1000.json','anime/21/1_1100.json',
  'anime/113415/1_1.json','anime/113415/1_5.json','anime/113415/1_10.json','anime/113415/1_24.json',
  'anime/20/1_1.json',
  'tv/119051/1_1.json','tv/119051/1_2.json','tv/119051/1_5.json','tv/119051/1_10.json','tv/119051/1_15.json','tv/119051/2_1.json','tv/119051/3_1.json',
  'movie/693134/1_1.json',
];
const out = [];
for (const path of targets) {
  try {
    const r = await fetch(`${ORIGIN}/v5/${path}`, { signal: AbortSignal.timeout(15000), redirect: 'follow' });
    const len = r.headers.get('content-length') ?? 'n/a';
    out.push(`${path}\t${r.status}\tcl=${len}`);
    try { await r.text(); } catch {}
  } catch (err) {
    out.push(`${path}\terror\t${String(err?.name ?? err).slice(0, 40)}`);
  }
}
for (const line of out) console.log(`::notice title=manifest::${line}`);
