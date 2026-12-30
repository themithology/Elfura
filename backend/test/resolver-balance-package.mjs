// End-to-end deployment test: the actual ZIP, a real .env, one HTTPS proxy
// and one public HTTP proxy, and the real resolver HTTP/auth implementation. Provider work
// is replaced with deterministic registry fixtures (no external media sites).
import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {mkdtempSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import { createResolverServer } from '../../dist/backend/resolver-server.js';

const secret='test-package-secret-0123456789-abcdef';
const requestCounts=[0,0,0,0];
const servers=[];
const children=[];
const tmp=mkdtempSync(path.join(os.tmpdir(),'elfura-pool-package-'));
const keyPath=path.join(tmp,'test-key.pem'), certPath=path.join(tmp,'test-ca.pem');
execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',keyPath,'-out',certPath,'-days','1','-subj','/CN=127.0.0.1','-addext','subjectAltName=IP:127.0.0.1'],{stdio:'ignore'});
const tls={key:readFileSync(keyPath),cert:readFileSync(certPath)};
async function listen(server) { servers.push(server); await new Promise(r=>server.listen(0,'127.0.0.1',r)); return server.address().port; }
async function node(id, useHttps) {
  const registry={
    listPublicSources:()=>[{id:'source-1',label:'Source 1'}],
    health:{snapshot:()=>[{id:'source-1',label:'Source 1'}],setEnabled:()=>{}},
    resolvePlayback:async()=>({ok:true,node:id}),
  };
  const real=createResolverServer({cfg:{},registry,token:secret,log:()=>{}}).server;
  const resolverPort=await listen(real);
  const state={blocked:false,overloaded:false,hang:false,delay:0};
  const handler=(req,res)=>{
    if(req.url==='/resolver/api/playback') requestCounts[id-1]++;
    if(state.blocked && req.url !== '/resolver/api/health') {res.writeHead(403,{'content-type':'text/html'});return res.end('Access denied');}
    if(req.url==='/resolver/api/playback') {
      if(state.overloaded) {res.writeHead(503,{'content-type':'application/json'});return res.end('{"error":"fixture resolver overloaded"}');}
      if(state.hang) { req.resume(); return; }
    }
    const forward=()=>{
      if(res.destroyed) return;
      const upstream=http.request({host:'127.0.0.1',port:resolverPort,path:req.url,method:req.method,headers:req.headers},origin=>{
        res.writeHead(origin.statusCode,origin.headers);origin.pipe(res);
      });
      upstream.on('error',()=>{if(!res.headersSent)res.writeHead(502);res.end();});
      req.pipe(upstream);
    };
    if(req.url==='/resolver/api/playback' && state.delay) setTimeout(forward,state.delay);
    else forward();
  };
  const proxy=useHttps ? https.createServer(tls,handler) : http.createServer(handler);
  const proxyPort=await listen(proxy);
  // The test-only DNS hook below maps this public-classified hostname to our
  // local HTTP fixture, exercising public URL validation without external hosts.
  return {state,url:useHttps ? `https://127.0.0.1:${proxyPort}` : `http://resolver-public.test:${proxyPort}`};
}
try {
  const a=await node(1,true),b=await node(2,false),c=await node(3,true),d=await node(4,true);
  execFileSync('unzip',['-oq',path.resolve('elfura-pterodactyl.zip'),'-d',tmp]);
  const portSocket=net.createServer();await new Promise(r=>portSocket.listen(0,'127.0.0.1',r));
  const port=portSocket.address().port;await new Promise(r=>portSocket.close(r));
  writeFileSync(path.join(tmp,'.env'),[
    `ELFURA_SECRET=${secret}`,`ELFURA_RESOLVER_TOKEN=${secret}`,
    `ELFURA_RESOLVER_URL=${a.url}`,`ELFURA_RESOLVER_BACKUP_URL=${b.url}`,`ELFURA_RESOLVER_THIRD_URL=${c.url}`,`ELFURA_RESOLVER_FOURTH_URL=${d.url}`,
    'ELFURA_RESOLVER_ALLOW_PUBLIC=1','ELFURA_RESOLVER_ALLOW_LOCAL=0',
    'ELFURA_CITADEL_ENABLED=0','ELFURA_NXSHA_ENABLED=0','ELFURA_VIDLY_ENABLED=0','ELFURA_ANIMESALT_ENABLED=0','ELFURA_PROVIDER_POOL_ENABLED=0','ELFURA_ANIXO_ENABLED=0',
    'REQUIRE_PLAYBACK_TOKEN=0','ALLOWED_ORIGINS=*','ELFURA_SELF_TEST=0',
  ].join('\n')+'\n');
  const dnsHook=path.join(tmp,'test-dns.cjs');
  writeFileSync(dnsHook, `const dns=require('node:dns'); const lookup=dns.lookup; dns.lookup=function(host,...rest){return lookup.call(this,host==='resolver-public.test'?'127.0.0.1':host,...rest)};`);
  const env={...process.env,HOST:'127.0.0.1',PORT:String(port),SERVER_PORT:String(port),NODE_ENV:'test',ELFURA_SUPERVISE:'0',NODE_EXTRA_CA_CERTS:certPath,NODE_OPTIONS:`--require=${dnsHook}`};
  // The test must actually load these values from the installed .env, not a
  // convenient parent environment that hides a launcher or Pterodactyl bug.
  for(const key of ['ELFURA_SECRET','ELFURA_RESOLVER_TOKEN','ELFURA_RESOLVER_URL','ELFURA_RESOLVER_BACKUP_URL','ELFURA_RESOLVER_THIRD_URL','ELFURA_RESOLVER_FOURTH_URL','ELFURA_RESOLVER_ALLOW_PUBLIC','ELFURA_RESOLVER_ALLOW_LOCAL','ELFURA_CITADEL_ENABLED','ELFURA_NXSHA_ENABLED','ELFURA_VIDLY_ENABLED','ELFURA_ANIMESALT_ENABLED','ELFURA_PROVIDER_POOL_ENABLED','REQUIRE_PLAYBACK_TOKEN','ALLOWED_ORIGINS','ELFURA_SELF_TEST']) delete env[key];
  const child=spawn(process.execPath,['index.js'],{cwd:tmp,env,detached:true,stdio:['ignore','pipe','pipe']});children.push(child);
  let logs='';child.stdout.on('data',d=>logs+=d);child.stderr.on('data',d=>logs+=d);
  const base=`http://127.0.0.1:${port}`;
  let ready=false;for(let i=0;i<100;i++){try{if((await fetch(base+'/api/v1/health')).ok){ready=true;break;}}catch{}await new Promise(r=>setTimeout(r,100));}
  assert(ready,`packaged media failed to start: ${logs}`);
  assert.match(logs,/4 resolver URLs configured/,'startup must confirm balancing');
  assert.match(logs,/periodic health checks enabled; no speculative hedges/);
  assert.match(logs,/public HTTP backup is unencrypted/,'insecure transport must be clearly reported');
  async function playback(id,extra=''){
    const response=await fetch(`${base}/api/v1/playback?type=movie&tmdb=${id}${extra}`,{headers:{origin:base,'user-agent':'Mozilla/5.0'}});
    assert.equal(response.status,200,`playback failed: ${await response.clone().text()}\n${logs}`);return response.json();
  }
  const got=[];for(let i=1;i<=8;i++)got.push((await playback(i)).node);
  assert.deepEqual([...got].sort((a,b)=>a-b),[1,1,2,2,3,3,4,4],'eight different titles should distribute evenly across four resolver nodes');
  assert.deepEqual(requestCounts,[2,2,2,2]);
  const login=await fetch(base+'/roxy/api/login',{method:'POST',headers:{origin:base,'content-type':'application/json'},body:JSON.stringify({password:secret})});
  assert.equal(login.status,200);const cookie=login.headers.get('set-cookie').split(';')[0];
  async function panel(){return (await fetch(base+'/roxy/api/sources',{headers:{origin:base,cookie}})).json();}
  let status=await panel();
  assert.equal(status.resolver.nodes.length,4);
  assert.deepEqual(status.resolver.nodes.map(n=>n.attempts),[2,2,2,2]);
  assert.ok(status.resolver.nodes.every(n=>n.authenticated));
  // Simulate Cloudflare Access/WAF denying only the second tunnel's private API
  // while its public health URL remains up. IDs 4 and 8 hash to the second node;
  // the pool must retry a healthy peer rather than return the blocked node.
  b.state.blocked=true;
  const blockedAttemptsBefore=requestCounts[1];
  const failoverOne=await playback(4);
  const failoverTwo=await playback(8);
  assert.notEqual(failoverOne.node,2,'403 on node 2 must fail over');
  assert.notEqual(failoverTwo.node,2,'a blocked resolver must not be returned');
  assert.ok(requestCounts[1]>blockedAttemptsBefore,'the test must exercise the blocked resolver');
  status=await panel();
  assert.equal(status.resolver.nodes[1].reachable,true);
  assert.equal(status.resolver.nodes[1].authenticated,false);
  assert.match(status.resolver.nodes[1].detail,/403/);
  assert.ok(status.resolver.nodes[1].failures>=1,'the blocked resolver must record a failed playback attempt');
  assert.equal(status.resolver.nodes[1].available,false);
  assert.match(logs,/HTTP 403.*Cloudflare/);
  assert(!JSON.stringify(status.resolver.nodes).includes(secret),'diagnostics must not reveal token');
  // Verify the actual shipped package keeps source enrichment on the node
  // that performed discovery, even when another viewer is interleaved.
  const owner=(await playback(80,'&nonce=package-viewer')).node;
  await playback(81,'&nonce=other-viewer');
  assert.equal((await playback(80,'&nonce=package-viewer&source=source-4')).node,owner);
  assert.equal((await playback(80,'&nonce=package-viewer&late=1')).node,owner);

  // Exercise actual ZIP runtime behavior under a burst while every resolver
  // returns overload. Local source adapters are disabled in this media .env so
  // a hidden local fallback would surface as 404, not be mistaken for success.
  // Correct behavior is remote-only retries and then a truthful backend-offline
  // 503, even after the pool has paused every failing node.
  for(const resolver of [a,b,c,d]) { resolver.state.blocked=false; resolver.state.overloaded=true; }
  const overloadCountsBefore=[...requestCounts];
  const overloadResponses=await Promise.all(Array.from({length:24},async(_,i)=>{
    const response=await fetch(`${base}/api/v1/playback?type=movie&tmdb=${900+i}`,{headers:{origin:base,'user-agent':'Mozilla/5.0'}});
    return {status:response.status,body:await response.json()};
  }));
  assert(overloadResponses.every(result=>result.status===503&&result.body.reason==='resolver-down'),
    `overloaded remote pool must fail closed with backend-offline responses, got ${JSON.stringify(overloadResponses.map(x=>({status:x.status,reason:x.body.reason})))}`);
  assert(requestCounts.reduce((sum,count)=>sum+count,0)>overloadCountsBefore.reduce((sum,count)=>sum+count,0),
    'the overload burst must reach configured remote resolvers before failing');
  assert(!overloadResponses.some(result=>result.status===404),
    'a resolver outage must never degrade into local source discovery or a misleading no-sources response');

  // Pterodactyl startup variables can override the .env values. Confirm that the
  // package emits a useful warning instead of silently running only one node.
  const nextSocket=net.createServer();await new Promise(r=>nextSocket.listen(0,'127.0.0.1',r));
  const nextPort=nextSocket.address().port;await new Promise(r=>nextSocket.close(r));
  const overridden=spawn(process.execPath,['index.js'],{cwd:tmp,detached:true,stdio:['ignore','pipe','pipe'],env:{...env,PORT:String(nextPort),SERVER_PORT:String(nextPort),ELFURA_RESOLVER_FOURTH_URL:a.url}});
  children.push(overridden);let overrideLogs='';overridden.stdout.on('data',d=>overrideLogs+=d);overridden.stderr.on('data',d=>overrideLogs+=d);
  let secondReady=false;for(let i=0;i<100;i++){try{if((await fetch(`http://127.0.0.1:${nextPort}/api/v1/health`)).ok){secondReady=true;break;}}catch{}await new Promise(r=>setTimeout(r,100));}
  assert(secondReady,`overridden media node failed to start: ${overrideLogs}`);
  assert.match(overrideLogs,/ELFURA_RESOLVER_FOURTH_URL.*overrides \.env/);
  assert.match(overrideLogs,/3 resolver URLs configured/);
  assert(!overrideLogs.includes(secret),'override warning must not reveal secrets');
  console.log('packaged ZIP: four-node balancing, 403 failover, overloaded resolvers stay remote-only, diagnostics and override warning OK');
} catch(error) {
  const message=String(error instanceof Error?error.message:error).replaceAll(secret,'[redacted]').replace(/[\r\n]+/g,' ').replace(/%/g,'%25');
  console.log(`::error title=resolver-package-regression::${message}`);
  throw error;
} finally {
  for(const child of children){try{process.kill(-child.pid,'SIGTERM');}catch{}await new Promise(r=>{if(child.exitCode!==null||child.signalCode!==null)r();else child.once('exit',r);});}
  for(const server of servers.reverse()){server.closeAllConnections();await new Promise(r=>server.close(r));}
  rmSync(tmp,{recursive:true,force:true});
}
