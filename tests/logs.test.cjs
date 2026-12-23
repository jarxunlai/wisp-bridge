const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const path=require('node:path');
const html=fs.readFileSync(path.join(__dirname,'../src/logs.html'),'utf8');
const script=html.split('<script>')[1].split('</script>')[0];

function openViewer(events,fetch) {
  const nodes=new Map();
  function byId(id) {
    if(!nodes.has(id)) nodes.set(id,{
      value:'',append(){},addEventListener(){},querySelector(){return byId(id+'child');}
    });
    return nodes.get(id);
  }
  byId('events').textContent=JSON.stringify(events);
  const context=vm.createContext({document:{getElementById:byId},Option:class {},URL,URLSearchParams,AbortSignal,fetch,setTimeout,TypeError});
  vm.runInContext(script+';globalThis.view={groups,filters,stats,report,render,queryStatus};',context,{timeout:1000});
  return {...context.view,byId};
}

const entry={event:'ingest',paperTitle:'Private test article',pageUrl:'https://example.org/paper',
  libraryId:'L1',libraryName:'Private library',paperId:'P1',doi:'10.9999/secret',ts:'2026-11-01T00:00:00Z'};
const main={kind:'fulltext',format:'pdf',fileName:'Private.pdf',sizeBytes:3012};

test('one run joins scans, batches and completion by paper within the correct library',()=>{
  const e={...entry,runId:'r1'};
  const {groups,filters,report,stats,byId}=openViewer([
    {...e,event:'run_end',hasMain:true,missingCount:0},
    {...e,missingCount:1,saved:[{fileName:'ocr.pdf',kind:'supplement',textError:'OCR'}]},
    {...e,saved:[main],clientTraces:[{ok:true,httpStatus:200,via:'window.fetch',requestedUrl:'https://example.org/private'}]},
    {...e,paperId:'',event:'run_start'},
    {...e,paperId:'',event:'page_snapshot'},
    {...entry,libraryId:'L2',saved:[main]}
  ]);
  assert.equal(groups.length,2);
  assert.equal(groups[0].entries.length,5);
  assert.equal(groups.filter(filters['未完成']).length,0);
  assert.equal(groups.filter(filters['待 OCR']).length,1);
  assert.equal(groups.filter(filters['疑似重复']).length,0);
  assert.equal(stats.get('example.org')[0],1);
  const data=report(groups);
  assert.doesNotMatch(data,/private|10\.9999|L1|P1|https:/i);
  assert.match(data,/window.fetch/);
  byId('library').value='L2';
  byId('library').onchange();
  assert.match(byId('count').textContent,/1 组匹配/);
});

test('only transient read failures are retried once',async()=>{
  let attempts=0;
  const view=openViewer([],async()=>{
    if(!attempts++)throw new TypeError('connection interrupted');
    return {json:async()=>({ok:true})};
  });
  assert.equal((await view.queryStatus('')).ok,true);
  assert.equal(attempts,2);
  const unavailable=openViewer([],async()=>{attempts++;throw Error('not a network error')});
  await assert.rejects(unavailable.queryStatus(''));
  assert.equal(attempts,3);
});

test('old failures, skipped hosts and potential same-library duplicates are distinct',()=>{
  const {groups,filters,stats,byId}=openViewer([
    {...entry,saved:[main]},
    {...entry,paperId:'P2',saved:[main],paperTitle:'showPdf',doi:''},
    {...entry,paperId:'P3',paperTitle:'<b>Private</b>',clientTraces:[
      {ok:false,httpStatus:403},{ok:false,httpStatus:200,via:'short-circuit(interstitial)'}]}
  ]);
  assert.equal(groups.filter(filters['疑似重复']).length,2);
  assert.equal(groups.filter(filters['核对标题']).length,1);
  assert.equal(groups.filter(filters['缺少正文']).length,1);
  assert.deepEqual([...stats.get('example.org')],[0,1,1,0]);
  assert.doesNotMatch(byId('list').innerHTML,/<b>Private/);
  byId('search').value='showPdf';
  byId('search').oninput();
  assert.match(byId('count').textContent,/1 组匹配/);
});
