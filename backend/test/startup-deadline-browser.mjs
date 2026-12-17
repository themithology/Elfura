// Real-browser regression: a slow valid media stream must survive the 20s slow-connect notice.
import {createBackendServer} from '../../dist/backend/index.js';
import {chromium} from 'playwright-core';
import chromiumBinary from '@sparticuz/chromium';
import {execFileSync} from 'node:child_process';
import ffmpeg from '@ffmpeg-installer/ffmpeg';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
const tmp=mkdtempSync(path.join(tmpdir(),'elfura-slow-'));
execFileSync(ffmpeg.path,['-loglevel','error','-filter_threads','1','-threads','1','-f','lavfi','-i','color=c=blue:s=320x180:r=25','-f','lavfi','-i','sine=frequency=440:sample_rate=44100','-t','8','-c:v','libx264','-threads','1','-preset','ultrafast','-pix_fmt','yuv420p','-c:a','aac','-f','mpegts',path.join(tmp,'segment.ts')]);
const media=readFileSync(path.join(tmp,'segment.ts'));
const {server}=createBackendServer({isProd:false,requireToken:false});await new Promise(r=>server.listen(0,'127.0.0.1',r));
const base=`http://127.0.0.1:${server.address().port}`;let browser;
const stream={id:'source-3:1',sourceId:'source-3',label:'Source 3',type:'hls',url:'/fixture/slow.m3u8',quality:'auto',fingerprint:'slow-1',audioTracks:[],subtitles:[],traits:['slowManifest']};
const out=[];
try {
 for(const mode of ['slow-media','retry-late-api']) {
  browser=await chromium.launch({executablePath:await chromiumBinary.executablePath(),args:[...chromiumBinary.args,'--autoplay-policy=no-user-gesture-required']});
  const page=await browser.newPage();await page.route('**qz.eringosanfract.com/**', route => route.fulfill({ status: 200, contentType: 'application/javascript', body: '/* ad stubbed in tests */' }));const start=Date.now();let combined=0;let lateResponseScheduledAt=0;let resolveRetryCombined;
  const retryCombinedSeen=new Promise(resolve=>{resolveRetryCombined=resolve;});
  await page.route('**/api/v1/art**',async route=>{const u=new URL(route.request().url());const type=u.searchParams.get('type')||'movie';const tmdb=u.searchParams.get('tmdb')||u.searchParams.get('tmdbId')||'';const season=u.searchParams.get('s')||u.searchParams.get('season');const episode=u.searchParams.get('e')||u.searchParams.get('episode');await route.fulfill({json:{ok:true,media:{type,tmdbId:tmdb,...(season?{season:Number(season)}:{}),...(episode?{episode:Number(episode)}:{}),runtime:1}}});});
  await page.route('**/api/v1/playback**',async route=>{
   const group=new URL(route.request().url()).searchParams.get('source');if(!group){combined++;if(mode==='retry-late-api'&&combined>=2)resolveRetryCombined();}
   if(mode==='retry-late-api'&&combined===1&&!group){lateResponseScheduledAt=Date.now();setTimeout(()=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({ok:true,primary:stream,sources:[stream]})}).catch(()=>{}),25000);return;}
   if(mode==='retry-late-api')return route.fulfill({status:404,contentType:'application/json',body:'{"error":"No sources"}'});
   if(!group){setTimeout(()=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({ok:true,primary:stream,sources:[stream]})}).catch(()=>{}),8000);return;}
   return route.fulfill({status:404,contentType:'application/json',body:'{}'});
  });
  await page.route('**/fixture/**',route=>{
   if(new URL(route.request().url()).pathname.endsWith('.m3u8'))return route.fulfill({status:200,contentType:'application/vnd.apple.mpegurl',body:'#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:8\n#EXTINF:8,\nsegment.ts\n#EXT-X-ENDLIST\n'});
   setTimeout(()=>route.fulfill({status:200,contentType:'video/mp2t',body:media}).catch(()=>{}),12500);
  });
  await page.goto(`${base}/embed/movie/693134?autoplay=1&muted=1`,{waitUntil:'domcontentloaded',timeout:20000});
  try {
   await page.waitForFunction(()=>document.querySelector('.elf-unavailable-screen')?.dataset.visible==='true',null,{timeout:26000});
  } catch(error) {
   const state=await page.evaluate(()=>({loading:document.querySelector('.elf-loading-screen')?.dataset.visible,unavailable:document.querySelector('.elf-unavailable-screen')?.dataset.visible,title:document.querySelector('.elf-unavailable-title')?.textContent,source:window.__elfura?.player?.currentSource?.sourceId||null,time:window.__elfura?.player?.video?.currentTime??0,ready:window.__elfura?.player?.video?.readyState??0})).catch(()=>null);
   out.push({mode,phase:'slow-notice',state});
   throw error;
  }
  const elapsed=Date.now()-start;
  const slow=await page.evaluate(()=>({loading:document.querySelector('.elf-loading-screen')?.dataset.visible,unavailable:document.querySelector('.elf-shell')?.dataset.unavailable,screen:document.querySelector('.elf-unavailable-screen')?.dataset.visible,title:document.querySelector('.elf-unavailable-title')?.textContent,source:window.__elfura.player.currentSource?.sourceId||null}));
  if(slow.loading!=='false'||slow.screen!=='true')throw Error(`initial unavailable state missing: ${JSON.stringify({elapsed,slow})}`);
  if(mode==='slow-media'&&(elapsed<19000||elapsed>28000||slow.unavailable==='true'||!slow.title?.includes('Taking longer')))throw Error(`slow media notice incorrect: ${JSON.stringify({elapsed,slow})}`);
  if(mode==='retry-late-api'&&!lateResponseScheduledAt)throw Error('late response was not scheduled');
  let after;
  if(mode==='slow-media') {
   await page.waitForFunction(()=>window.__elfura.player.video.currentTime>0.1,null,{timeout:10000});
   after=await page.evaluate(()=>({time:window.__elfura.player.video.currentTime,source:window.__elfura.player.currentSource?.sourceId,visible:document.querySelector('.elf-unavailable-screen')?.dataset.visible}));
   if(after.source!=='source-3'||after.visible!=='false')throw Error('slow valid stream did not resume');
  } else {
   await page.click('.elf-state-retry');
   await Promise.race([retryCombinedSeen,new Promise((_,reject)=>setTimeout(()=>reject(new Error('retry playback request was not observed')),5000))]);
   await page.waitForFunction(()=>document.querySelector('.elf-shell')?.dataset.unavailable==='true'&&document.querySelector('.elf-unavailable-screen')?.dataset.visible==='true',null,{timeout:5000});
   const waitUntil=lateResponseScheduledAt+26000;
   await page.waitForTimeout(Math.max(0,waitUntil-Date.now()));
   after=await page.evaluate(()=>({unavailable:document.querySelector('.elf-shell')?.dataset.unavailable,screen:document.querySelector('.elf-unavailable-screen')?.dataset.visible,source:window.__elfura.player.currentSource?.sourceId||null}));
   if(after.unavailable!=='true'||after.screen!=='true'||after.source)throw Error(`stale result resurrected retry: ${JSON.stringify(after)}`);
  }
  out.push({mode,elapsed,slow,after});await browser.close();browser=null;
 }
 console.log('::notice title=StartupDeadline::'+JSON.stringify({ok:true,out}));
}catch(e){console.log('::notice title=StartupDeadline::'+JSON.stringify({ok:false,error:e.message,out}));process.exitCode=1;}
finally{await browser?.close();await new Promise(r=>server.close(r));rmSync(tmp,{recursive:true,force:true});}
