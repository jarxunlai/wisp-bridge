const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname,'../wisp-study-bridge.user.js'),'utf8');
const split = source.indexOf("  window.addEventListener('resize'");
assert.ok(split > 0);
const body = source.slice(0,split) + `
  globalThis.api = {
    state, saveRecentPaperCtx, collectMetadata, scanCandidates, groupKey, selectMissing,
    refreshStatus, bridgePostIngest, associatePaper, runIngest, stopDownload, fetchSmartBytes, fetchItemWithFallbacks,
    contextLabelForLink, retryWaitMs, extractDoiFromText, dedupeUrlKey, estimateBytes,
    replace({getStatus,send,log,download}) {
      if (getStatus) bridgeGetStatus=getStatus;
      if (send) bridgePostIngest=send;
      if (log) bridgePostLog=log;
      if (download) downloadFile=download;
      sleep=async()=>{};
    }
  };
})();`;
const cell='https://www.cell.com';
const main = (id,url)=>({id,kind:'fulltext',roleHint:'fulltext',label:'正文 PDF',url,checked:true,fileName:'main.pdf'});
const supp = (id,url)=>({id,kind:'supplement',roleHint:'supplement',label:id,url,checked:true,fileName:id});
const title = 'A complete example paper title';
const article = {doi:'10.9999/example',title,url:cell+'/cell/fulltext/S1234-5678(20)12345-6'};
const cache = new Map();
function page(href, {pdf=false,storage=new Map(),fetch,document={},gm}={}) {
  const window = {fetch};
  const context=vm.createContext({
    window,location:new URL(href),document:{contentType:pdf?'application/pdf':'text/html',querySelector:()=>null,querySelectorAll:()=>[],...document},
    GM_getValue:(k,d)=>storage.get(k)??d,GM_setValue:(k,v)=>storage.set(k,v), GM_xmlhttpRequest:gm,
    URL,URLSearchParams,TextEncoder,TextDecoder,btoa,setInterval,clearInterval,setTimeout,clearTimeout,AbortController
  });
  vm.runInContext(body,context,{timeout:2000});
  return context.api;
}
function status(id='A',paper='p1'){
  return {defaultLibrary:id,libraries:[{id,name:'demo'}],matched:paper?{id:paper,files:[]}:null};
}
function ready(p,items){
  Object.assign(p.state,{online:true,selectedLibrary:'A',libraries:status().libraries,items,meta:{...article},matched:status().matched});
  p.replace({getStatus:async()=>status(),log:async()=>{}});
}
const saved = payload=>({libraryId:'A',paperId:'p1',saved:payload.files,skipped:[],failed:[]});

test('Cell matches exact PII across tabs, retains the selected library and never uses showPdf as title',()=>{
  const origin=page(article.url,{storage:cache});
  const id='S1234567820123456';
  origin.saveRecentPaperCtx(article,[main('m',cell+'/cell/pdf/S1234-5678(20)12345-6.pdf')],'L1',{id:'P1'});
  origin.saveRecentPaperCtx({...article,url:cell+'/cell/fulltext/S1234-5678(21)12345-6',doi:'10.9999/other'},[main('n',cell+'/action/showPdf?pii=S1234567821123456')],'L2',{id:'P2'});
  const same=page(cell+'/action/showPdf?pii='+id,{pdf:true,storage:cache}).collectMetadata();
  assert.equal(same.doi,article.doi);
  assert.equal(same.originLibrary,'L1');
  assert.equal(same.originPaper,'P1');
  const other=page(cell+'/action/showPdf?pii=S1234567822123456',{pdf:true,storage:cache}).collectMetadata();
  assert.equal(other.needsIdentity,true);
  assert.equal(other.title,'');
});

test('unidentified PDF cannot be posted until explicitly associated',async()=>{
  const p=page(cell+'/action/showPdf?pii=S1234567822123456',{pdf:true});
  ready(p,[main('m',cell+'/action/showPdf')]);
  let writes=0;
  p.replace({send:async req=>{writes++;return saved(req);}});
  p.state.meta=p.collectMetadata();
  await p.runIngest();
  assert.equal(writes,0);
  await p.associatePaper('showPdf');
  assert.equal(p.state.meta.needsIdentity,true);
  await p.associatePaper('10.9999/example');
  assert.equal(p.state.meta.doi,article.doi);
  assert.equal(p.state.matched.id,'p1');
});

test('Springer and Cell asset paths preserve parent DOI, even without a cached article',()=>{
  for(const href of ['https://static-content.springer.com/esm/art%3A10.9999%2Fexample/MediaObjects/42_MOESM1_ESM.pdf',cell+'/cms/10.9999/example/attachment/abc/mmc1.pdf']){
    const p=page(href,{pdf:true});
    const meta=p.collectMetadata();
    assert.equal(meta.doi,article.doi);
    assert.equal(p.scanCandidates(meta)[0].kind,'supplement');
    assert.equal(p.extractDoiFromText('10.9999/a/b/c'),'10.9999/a/b/c');
  }
});

test('Oxford article code works only for unique matching contexts and signed URLs are not cached',()=>{
  const storage=new Map(), url='https://academic.oup.com/journal/article/123';
  const p=page(url,{storage});
  p.saveRecentPaperCtx({url,title,doi:'10.9999/journal/kab123'},[main('m',url+'/a.pdf?token=SECRET')],'A',null);
  assert.doesNotMatch([...storage.values()].join(''),/SECRET/);
  const open=()=>page('https://watermark02.silverchair.com/kab123.pdf?token=NEW',{storage,pdf:true}).collectMetadata();
  assert.equal(open().doi,'10.9999/journal/kab123');
  p.saveRecentPaperCtx({url,title,doi:'10.9999/other/kab123'},[],'B',null);
  assert.equal(open().needsIdentity,true);
});

test('new signatures still associate an exact supplementary link with the proper role',()=>{
  const storage=new Map();
  const url='https://static.example.org/study/something.pdf';
  page(article.url,{storage}).saveRecentPaperCtx(article,[{...supp('data',url+'?Signature=old'),roleHint:'peer_review'}],'A',null);
  const p=page(url+'?Signature=new',{storage,pdf:true});
  const m=p.collectMetadata(), it=p.scanCandidates(m)[0];
  assert.equal(m.doi,article.doi);
  assert.equal(it.kind,'supplement');
  assert.equal(it.roleHint,'peer_review');
});

test('12 held tables do not crowd out the missing four PDFs. ZIP and videos respect preferences',()=>{
  const p=page(article.url);
  const data=Array.from({length:12},(_,i)=>supp('42_MOESM'+(i+6)+'_ESM.xlsx',cell+'/'+i+'.xlsx'));
  const pdfs=Array.from({length:4},(_,i)=>supp('42_MOESM'+(i+1)+'_ESM.pdf',cell+'/'+i+'.pdf'));
  const zip=supp('data.zip',cell+'/data.zip'), video=supp('mmc3.mp4',cell+'/video.mp4');
  const items=[main('m',cell+'/main.pdf'),...data,...pdfs,zip];
  const matched={hasMainPdf:true,files:data.map(f=>({title:f.fileName,kind:'supplement'}))};
  p.selectMissing(items,matched);
  assert.equal(items.filter(i=>i.alreadyStored).length,13);
  assert.deepEqual(items.filter(i=>i.checked),pdfs);
  pdfs[0].choice=false;
  p.selectMissing([...items,video],matched,{archive:true});
  assert.equal(pdfs[0].checked,false);
  assert.equal(zip.checked,true);
  assert.equal(video.checked,false);
  assert.equal(p.estimateBytes({label:'Video (3.39 MB)'}),Math.ceil(3.39*1048576));
});

test('a caption becomes a meaningful table description',()=>{
  const p=page(article.url);
  const box={querySelector:sel=>({textContent:sel.startsWith('h3')?'Table S1':'Summary of survey responses',contains:()=>false})};
  const a={getAttribute:()=>'',textContent:'Download XLSX',closest:()=>box,contains:()=>false};
  assert.equal(p.contextLabelForLink(a),'Table S1 · Summary of survey responses');
});

test('out-of-order status responses never restore the older library',async()=>{
  const p=page(article.url), resolvers={};
  ready(p,[]);
  p.replace({getStatus:(_,lib)=>new Promise(resolve=>resolvers[lib]=resolve)});
  const old=p.refreshStatus('A'), current=p.refreshStatus('B');
  resolvers.B(status('B','new'));await current;
  resolvers.A(status('A','old'));await old;
  assert.equal(p.state.selectedLibrary,'B');
  assert.equal(p.state.matched.id,'new');
});

test('a loopback failure clears stale online state; reconnect is read-only and keeps choices',async()=>{
  const calls=[];
  const p=page(article.url,{gm:req=>{
    calls.push(req);
    if (calls.length===2) return req.onerror({});
    req.onload({status:200,responseText:JSON.stringify({ok:true,bridgeVersion:'0.6.1',...status('A')})});
  }});
  const item={...main('m',cell+'/main.pdf'),choice:false,note:'kept',localBytes:Uint8Array.of(42)};
  Object.assign(p.state,{meta:article,items:[item]});
  await p.refreshStatus();
  assert.equal(p.state.online,true);
  await p.refreshStatus();
  assert.match(p.state.connectionError,/本地 Wisp Bridge.*127\.0\.0\.1:19421.*start-background\.vbs/);
  assert.equal(p.state.online,false);
  assert.equal(p.state.bridgeAlive,false);
  assert.equal(p.state.libraries.length,0);
  assert.equal(p.state.matched,null);
  assert.equal(p.state.selectedLibrary,'A');
  await p.runIngest();
  await p.refreshStatus();
  assert.equal(p.state.online,true);
  assert.equal(p.state.connectionError,'');
  assert.equal(item.checked,false);
  assert.equal(item.note,'kept');
  assert.equal(item.localBytes[0],42);
  assert.equal(calls.length,3);
  assert.ok(calls.every(req=>req.method==='GET' && new URL(req.url).pathname==='/status'));
  assert.equal(new URL(calls[2].url).searchParams.get('library'),'A');
});

test('timeout, status zero and live Wisp errors have distinct recovery messages',async()=>{
  for(const [reply,pattern,alive] of [
    [r=>r.ontimeout(),/响应超时/,false],
    [r=>r.onload({status:0}),/未连接到本地/,false],
    [r=>r.onload({status:503,responseText:JSON.stringify({bridgeOnline:true,error:'缺少 cli.json'})}),/Bridge 已连接.*缺少 cli.json/,true],
    [r=>r.onload({status:403,responseText:'{}'}),/HTTP 403/,false],
  ]){
    const p=page(article.url,{gm:reply});
    p.state.meta=article;
    await p.refreshStatus();
    assert.match(p.state.connectionError,pattern);
    assert.equal(p.state.bridgeAlive,alive);
    assert.equal(p.state.online,false);
    assert.equal(p.state.pending,false);
  }
});

test('a late connection failure cannot replace a newer status and a lost write is never replayed',async()=>{
  const calls=[];
  const p=page(article.url,{gm:req=>calls.push(req)});
  p.state.meta=article;
  const old=p.refreshStatus('A'),current=p.refreshStatus('B');
  calls[1].onload({status:200,responseText:JSON.stringify({ok:true,...status('B')})});
  await current;
  calls[0].onerror({});
  await old;
  assert.equal(p.state.online,true);
  assert.equal(p.state.connectionError,'');
  const write=p.bridgePostIngest({});
  calls[2].onerror({});
  await assert.rejects(write,/写入结果未确认/);
  assert.equal(calls.filter(r=>r.method==='POST').length,1);
});

test('files, notes, paper and library are frozen while a download is in flight',async()=>{
  const p=page(article.url), items=[{...main('m',cell+'/original.pdf'),note:'original'}];
  ready(p,items);
  const sent=[];
  p.replace({download:async(job,it)=>{
    p.state.selectedLibrary='B';p.state.meta.doi='10.9999/changed';p.state.matched.id='p2';items[0].note='other';
    return {bytes:Uint8Array.of(1),trace:{ok:true},finalUrl:it.url};
  }, send:async req=>{sent.push(req);return saved(req);}});
  await p.runIngest();
  assert.equal(sent.length,1);
  assert.equal(sent[0].paper.doi,article.doi);
  assert.equal(sent[0].paperId,'p1');
  assert.equal(sent[0].libraryId,'A');
  assert.equal(sent[0].files[0].note,'original');
});

test('batching binds subsequent files to the newly created paper and surfaces text extraction errors',async()=>{
  const p=page(article.url);
  const items=[main('m',cell+'/main.pdf'),...Array.from({length:7},(_,i)=>supp('s'+i+'.pdf',cell+'/s'+i+'.pdf'))];
  items.forEach(it=>it.localBytes=Uint8Array.of(1,2));
  ready(p,items);p.state.matched=null;
  const sent=[],events=[];
  p.replace({log:async e=>events.push(e),send:async req=>{
    sent.push(req);const res=saved(req);if(sent.length===2)res.saved[0].textError='No text';
    return res;
  }});
  await p.runIngest();
  assert.deepEqual(sent.map(t=>t.files.length),[1,6,1]);
  assert.deepEqual(sent.map(t=>t.paperId),['','p1','p1']);
  assert.equal(new Set(sent.map(t=>t.diagnostics.runId)).size,1);
  assert.equal(p.state.ocr[0],'s0.pdf');
  assert.equal(events.at(-1).missingCount,0);
});

test('a failed file can be retried individually without resending its siblings',async()=>{
  const p=page(article.url), sent=[];
  ready(p,[supp('bad.pdf',cell+'/bad.pdf'),supp('ok.pdf',cell+'/ok.pdf')]);
  let fail=true;
  p.replace({send:async r=>{sent.push(r);return saved(r);},download:async(_,it)=>{
    if(fail && it.id==='bad.pdf')throw Error('timeout');
    return {bytes:Uint8Array.of(1),trace:{ok:true},finalUrl:it.url};
  }});
  await p.runIngest();
  assert.ok(p.state.items[0].error);
  fail=false;
  await p.runIngest('bad.pdf');
  assert.deepEqual(sent.map(r=>r.files[0].fileName),['ok.pdf','bad.pdf']);
  assert.equal(p.state.items[0].error,'');
});

test('403, empty content and HTML are classified, and no access challenge is retried',async()=>{
  for(const [status,body,kind] of [[403,'denied','access'],[204,null,'empty'],[200,'<html><title>Security Verification</title></html>','challenge_html']]){
    let calls=0;
    const p=page(article.url,{fetch:async()=>{calls++;return new Response(body,{status});}});
    await assert.rejects(p.fetchItemWithFallbacks({...main('m',cell+'/dl.pdf'),fallbackUrls:[cell+'/other']},null,new Set()),err=>err._kind===kind);
    if (status!==204)assert.equal(calls,1);
    assert.equal(p.retryWaitMs('45',0),45000);
  }
});

test('cancel stops an active stream without writing or losing the original target',async()=>{
  let started;
  const active=new Promise(resolve=>{started=resolve});
  const p=page(article.url,{fetch:(_,opts)=>new Promise((resolve,reject)=>{
    started();opts.signal.addEventListener('abort',()=>reject(opts.signal.reason));
  })});
  ready(p,[main('m',cell+'/a.pdf')]);
  const events=[];let writes=0;
  p.replace({log:async e=>events.push(e),send:()=>{writes++;}});
  const work=p.runIngest();await active;
  p.stopDownload(true);await work;
  assert.equal(writes,0);
  assert.equal(events.at(-1).event,'cancelled');
  assert.equal(p.state.busy,false);
});

test('expired contexts are ignored and direct access does not borrow a different PII',()=>{
  const storage=new Map();
  const p=page(article.url,{storage});
  p.saveRecentPaperCtx(article,[main('m',cell+'/main.pdf')],'L1',{id:'P'});
  const key=[...storage.keys()][0];
  const contexts=JSON.parse(storage.get(key));
  contexts[0].ts=Date.now()-31*60*1000;
  storage.set(key,JSON.stringify(contexts));
  assert.equal(page(cell+'/main.pdf',{pdf:true,storage}).collectMetadata().needsIdentity,true);
});

test('PMC preparation pages suppress repeated requests and never log those skips as HTTP successes',async()=>{
  let attempts=0;
  const p=page(article.url,{fetch:async()=>{attempts++;return new Response('<html><title>Preparing to download</title></html>');}});
  const sites=new Set();
  await assert.rejects(p.fetchItemWithFallbacks(main('m',cell+'/first.pdf'),null,sites),e=>e._kind==='download_interstitial');
  await assert.rejects(p.fetchItemWithFallbacks(supp('s',cell+'/second.pdf'),null,sites),e=>e._shortCircuited&&e._trace.httpStatus===null);
  assert.equal(attempts,1);
});

test('rejects oversized response before reading bytes',async()=>{
  const p=page(article.url,{fetch:async()=>new Response('data',{headers:{'Content-Length':String(145*1048576)}})});
  await assert.rejects(p.fetchSmartBytes(cell+'/big.pdf',true),e=>e._kind==='too_large');
});

test('skip interrupts a GM download while the next file still commits',async()=>{
  let started,aborted=false;
  const active=new Promise(resolve=>{started=resolve});
  const p=page(article.url,{gm:opts=>{
    opts.onprogress({loaded:5,total:100});started();
    return {abort(){aborted=true;}};
  }});
  ready(p,[main('m','https://static.example.org/main.pdf'),{...supp('data.csv',cell+'/data.csv'),localBytes:Uint8Array.of(65)}]);
  const sent=[];
  p.replace({send:async req=>{sent.push(req);return saved(req);}});
  const run=p.runIngest();await active;
  assert.equal(p.state.run.loaded,5);
  p.stopDownload(false);await run;
  assert.equal(aborted,true);
  assert.equal(sent[0].files.length,1);
  assert.equal(sent[0].clientTraces[0].errorKind,'skipped');
  assert.equal(sent[0].files[0].fileName,'data.csv');
});

test('script, Cargo.toml and Cargo.lock versions agree',()=>{
  const v=source.match(/@version\s+([^\s]+)/)[1];
  assert.ok(source.includes("const SCRIPT_VERSION = '"+v+"'"));
  assert.equal(fs.readFileSync(path.join(__dirname,'../Cargo.toml'),'utf8').match(/^version = "([^"]+)"/m)[1],v);
  assert.equal(fs.readFileSync(path.join(__dirname,'../Cargo.lock'),'utf8').match(/name = "wisp_bridge"\s*version = "([^"]+)"/)[1],v);
});
