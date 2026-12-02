// Reproduce the real deployment, using default player settings (not isolated adapters).
// Never print tokens, query strings, raw media URLs, or provider headers.
import { chromium } from 'playwright-core';
import chromiumBinary from '@sparticuz/chromium';
const base='https://embed.theogpiratebot.online';
const notice = (title, msg) => console.log(`::notice title=${title}::${String(msg).replace(/[\r\n]+/g, ' ').slice(0, 900)}`);
const errNote = (title, err) => console.log(`::error title=${title}::${String(err?.name ?? 'Error')}: ${String(err?.message ?? err).replace(/[\r\n]+/g, ' ').slice(0, 400)}`);
const cases=[{path:'movie/807'},{path:'movie/693134'},{path:'movie/872585'},{path:'tv/95479/1/1'}];
let browser;
try {
  browser=await chromium.launch({executablePath:await chromiumBinary.executablePath(),args:chromiumBinary.args});
  notice('Probe', 'phase=launched');
} catch (launchErr) {
  errNote('Probe', launchErr);
  process.exitCode = 1;
  throw launchErr;
}
for(const test of cases.filter(x=>!process.env.TEST_PATH||x.path===process.env.TEST_PATH)){ 
 const page=await browser.newPage({viewport:{width:393,height:873},isMobile:true,hasTouch:true,userAgent:'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'});const events=[];const pending=[];let step='open';
 function target(u){try {const x=new URL(u);return {host:x.hostname,path:x.pathname.startsWith('/api/v1/stream')?'/api/v1/stream':x.pathname.startsWith('/api/v1/playback')?'/api/v1/playback':x.pathname.startsWith('/assets/')?'/assets/[asset]':x.pathname};} catch{return {host:'invalid',path:'invalid'}}}
 page.on('response',r=>{const u=target(r.url());if(u.path.startsWith('/api/')||r.status()>=400){const event={kind:'response',...u,status:r.status()};events.push(event);if(r.status()>=400 && u.path==='/api/v1/stream')pending.push(r.json().then(x=>{const e=String(x.error||'');event.body=/^(stream relay interrupted|invalid upstream manifest payload|upstream returned HTML instead of media segment|upstream responded [0-9]{3})$/.test(e)?e:'other'}).catch(()=>{event.body='non-json'}));}});
 page.on('requestfailed',r=>{const u=target(r.url());events.push({kind:'failed',...u,error:r.failure()?.errorText})});
 page.on('pageerror',e=>events.push({kind:'pageerror',error:e.name,message:e.message.slice(0,150)}));
 try{
  await page.goto(`${base}/embed/${test.path}${process.env.TEST_QUERY||""}`,{waitUntil:'domcontentloaded',timeout:30000});
  notice('Probe', `phase=navigated path=${test.path}`);
  await page.waitForFunction(()=>!!window.__elfura?.player,null,{timeout:15000});
  notice('Probe', 'phase=player-up');
  await page.waitForTimeout(10000);
  const before=await page.evaluate(()=>{const p=window.__elfura.player,v=p.video;return {time:v.currentTime,ready:v.readyState,network:v.networkState,paused:v.paused,source:p.currentSource&&{id:p.currentSource.sourceId,type:p.currentSource.type,multi:p.currentSource.multiAudio},sources:p.getSources().map(s=>({id:s.sourceId,type:s.type,multi:s.multiAudio,lang:s.audioLang})),error:v.error?.code,loading:document.querySelector('.elf-loading-status')?.textContent,body:document.body.innerText.slice(0,350),buttons:[...document.querySelectorAll('button')].map(b=>b.getAttribute('aria-label')||b.title).filter(Boolean).slice(0,20)}});
  notice('Probe', `before sources=${JSON.stringify(before.sources)} source=${JSON.stringify(before.source)} time=${before.time} ready=${before.ready} err=${before.error ?? 'none'} loading=${JSON.stringify(before.loading ?? '')}`);
  step='play';
  const play=await page.evaluate(()=>{const p=window.__elfura.player;p.video.muted=true;void p.play();return 'requested'});
  const timeline=[]; for(let i=0;i<8;i++){await page.waitForTimeout(10000);const snap=await page.evaluate(()=>{const p=window.__elfura.player,v=p.video;return {time:v.currentTime,ready:v.readyState,source:p.currentSource?.id,sourceGroup:p.currentSource?.sourceId,failed:[...p.failedSourceIds],desired:p.desiredAudioLang,probe:!!p.activeProbe,searchSeq:p.audioSearchSeq,watchdog:!!p.startupWatchdogTimer,recovery:p.exhaustedRecoveryInFlight,recovered:p.exhaustedRecoveryAttempted,loading:document.querySelector('.elf-loading-screen')?.dataset.visible,unavailable:document.querySelector('.elf-unavailable-screen')?.dataset.visible}});timeline.push(snap);notice('Probe', `poll=${i} ${JSON.stringify(snap)}`);}
  const after=await page.evaluate(()=>{const p=window.__elfura.player,v=p.video;return {time:v.currentTime,ready:v.readyState,network:v.networkState,paused:v.paused,source:p.currentSource&&{id:p.currentSource.sourceId,type:p.currentSource.type,multi:p.currentSource.multiAudio},error:v.error?.code,loading:document.querySelector('.elf-loading-status')?.textContent,body:document.body.innerText.slice(0,350)}});
  await Promise.race([Promise.allSettled(pending),new Promise(r=>setTimeout(r,3000))]);
  console.log('::notice title=ProductionPlayback::'+JSON.stringify({path:test.path,query:process.env.TEST_QUERY||'',timeline,streamErrors:events.filter(e=>e.path==='/api/v1/stream' && e.status>=400).slice(0,12)}));
 }catch(e){console.log('::notice title=ProductionPlayback::'+JSON.stringify({path:test.path,step,error:e.name,events:events.slice(-35)}));}
 await page.close();
}
await browser.close();
