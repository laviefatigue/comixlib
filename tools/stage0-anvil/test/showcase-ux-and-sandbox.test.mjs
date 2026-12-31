import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';
import vm from 'node:vm';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../lib');
const source = name => readFile(resolve(root,name),'utf8');

function adapterWith(fixtures) {
  const calls=[];
  const origin='https://example.test/';
  const window={ __COMIX_SHOWCASE__:true,location:{href:origin,origin:'https://example.test'}, fetch:async url=>{
    calls.push(url);const file=String(url).split('/').pop().replace(/\.json$/,'');
    const value=fixtures[file];return new Response(JSON.stringify(value ?? {}),{status:value?200:404});
  }};
  return source('showcase-adapter.js').then(script=>{vm.runInNewContext(script,{window,URL,Response,JSON,Map,Object,performance,console});return {fetch:window.fetch,calls};});
}
test('read-only adapter serves manifest and never falls back to first entity for unknown ID',async()=>{
  const {fetch,calls}=await adapterWith({manifest:{tour_example_key:'ribbon:ch001:RIBBON_P0002'},'entities-web':{by_id:{cecil:{web:{hub:{entity_id:'cecil',name:'Cecil Perdium'}}}}}});
  const mutation=await fetch('/api/panel',{method:'POST'});assert.equal(mutation.status,403);assert.equal((await mutation.json()).error,'Read-only showcase');
  const manifest=await fetch('/api/manifest');assert.equal((await manifest.json()).tour_example_key,'ribbon:ch001:RIBBON_P0002');
  for (const query of ['', '?entity=', '?entity=%20%20']) {
    const empty=await fetch('/api/entities/web'+query);assert.equal(empty.status,400);
    assert.deepEqual(JSON.parse(JSON.stringify(await empty.json())),{ok:false,error:'entity required'});
  }
  const missing=await fetch('/api/entities/web?entity=not-cecil');assert.equal(missing.status,404);
  assert.deepEqual(JSON.parse(JSON.stringify(await missing.json())),{ok:false,not_found:true,entity:'not-cecil',error:'No references found for not-cecil'});
  const exact=await fetch('/api/entities/web?entity=Cecil%20Perdium');assert.equal((await exact.json()).web.hub.entity_id,'cecil');
  assert.equal(calls.some(x=>x.includes('/api/')),false);
});
test('showcase Edit remains available and persistent backend actions are selectively hidden',async()=>{
  const css=await source('studio.css'), hide=css.match(/body\.showcase-mode :is\(([^)]*)\)\s*\{\s*display:\s*none\s*!important/);
  assert.ok(hide);assert.doesNotMatch(hide[1],/#lbPaneEdit|\[data-lb-tab=edit\]/);
  for(const id of ['#lbApplySplitBtn','#lbUndoSplit'])assert.equal(hide[1].includes(id),false,`${id} must not be hidden in showcase mode`);
  for(const id of ['#lbCascadeSplit','#lbRotCCW','#lbAutoIsolate','#lbMergeNext','#lbPaneQueue'])assert.ok(hide[1].includes(id),`${id} must stay hidden in showcase mode`);
});
test('Strip subbar owns unique layout controls, tour and browser sandbox',async()=>{
  const html=await source('story-lineup.html');const bar=html.match(/<div class="strip-subbar"[\s\S]*?<div class="workspace">/)[0];
  for(const id of ['layH','layV','layG','stripVisibleCount','btnTallToggle','zoomRange'])assert.match(bar,new RegExp('id="'+id+'"'));
  const drawer=html.slice(html.indexOf('id="actionsDrawer"'),html.indexOf('<!-- Single unified panel action surface'));
  for(const id of ['layH','layV','layG'])assert.doesNotMatch(drawer,new RegExp('id="'+id+'"'));
  for(const token of ['Guided Tour','btnStartTour','storyTourCard','GUIDED_TOUR_STOPS','startGuidedTour','goToGuidedTourStop','closeGuidedTour','guidedTourRunId','storyTourTry','Try Slicing a Panel','Sandbox · resets on refresh','sandboxUndo','sandboxRedo','sandboxReset','sandboxAddCut','sandboxSplitPreview','publishedCutouts','sandboxSplitResult','sandboxViewInStrip','runSandboxSplit','rejoinSandboxSplit','detectBrowserCutLines'])assert.ok(html.includes(token),token);
  const css=await source('studio.css');
  assert.ok(css.includes('.story-tour-card[hidden]'),'.story-tour-card[hidden] rule must exist in studio.css');
  for(const removed of ['btnTryBox','sandboxModeSwitch','sandboxModeSlice','sandboxModeBox','sandboxCutouts','sandboxAddBox','sandboxBoxAdvanced'])assert.equal(html.includes(removed),false,`${removed} should be removed from showcase HTML`);
  assert.match(html,/<div class="lb-section studio-only" id="lbTraceSection">/,'#lbTraceSection carries studio-only class');
  assert.match(html,/const sandboxDrafts = new Map\(\)/);assert.match(html,/function navigateTo\(route/);assert.match(html,/history\.pushState/);
});
test('detectBrowserCutLines finds white and dark starry gutters and returns 0 cuts on continuous art',async()=>{
  const html=await source('story-lineup.html');
  const fnMatch=html.match(/function detectBrowserCutLines\(pixels,\s*w,\s*h,\s*naturalH\)\s*\{[\s\S]*?\n  \}/);
  assert.ok(fnMatch,'detectBrowserCutLines helper exists');
  const detectBrowserCutLines=vm.runInNewContext('('+fnMatch[0]+')');

  const w=64, h=600, naturalH=3000;
  const setPx=(buf,x,y,r,g,b)=>{const k=(y*w+x)*4;buf[k]=r;buf[k+1]=g;buf[k+2]=b;buf[k+3]=255;};
  const fillArt=(buf,y0,y1,x0=0,x1=w)=>{
    for(let y=y0;y<y1;y++){
      for(let x=x0;x<x1;x++){
        const hi=((x>>2)+(y>>2))%2===0;
        setPx(buf,x,y,hi?230:28,hi?70:195,hi?45:225);
      }
    }
  };
  const fillSolid=(buf,y0,y1,r,g,b,x0=0,x1=w)=>{
    for(let y=y0;y<y1;y++)for(let x=x0;x<x1;x++)setPx(buf,x,y,r,g,b);
  };

  // (a) White-gutter 3-panel strip
  const whiteBuf=new Uint8ClampedArray(w*h*4);
  fillArt(whiteBuf,0,170);
  fillSolid(whiteBuf,170,210,255,255,255);
  fillArt(whiteBuf,210,380);
  fillSolid(whiteBuf,380,420,255,255,255);
  fillArt(whiteBuf,420,600);
  const whiteCuts=detectBrowserCutLines(whiteBuf,w,h,naturalH);
  assert.equal(whiteCuts.length,2,'white-gutter strip should find 2 cuts');
  assert.ok(Math.abs(whiteCuts[0].y-950)<=25,`first white cut near 950, got ${whiteCuts[0].y}`);
  assert.ok(Math.abs(whiteCuts[1].y-2000)<=25,`second white cut near 2000, got ${whiteCuts[1].y}`);

  // (b) Dark starry-gutter 3-panel strip (outer border [40,29,87] + sparse bright stars in gutters)
  const starryBuf=new Uint8ClampedArray(w*h*4);
  fillSolid(starryBuf,0,h,40,29,87);
  fillArt(starryBuf,0,170,8,w-8);
  fillArt(starryBuf,210,380,8,w-8);
  fillArt(starryBuf,420,600,8,w-8);
  for(const [sx,sy] of [[18,176],[46,184],[28,198],[50,204],[22,386],[42,395],[31,406],[48,413]]){
    setPx(starryBuf,sx,sy,248,244,255);
  }
  const starryCuts=detectBrowserCutLines(starryBuf,w,h,naturalH);
  assert.equal(starryCuts.length,2,'dark starry-gutter strip should find 2 cuts');
  assert.ok(Math.abs(starryCuts[0].y-950)<=35,`first starry cut near 950, got ${starryCuts[0].y}`);
  assert.ok(Math.abs(starryCuts[1].y-2000)<=35,`second starry cut near 2000, got ${starryCuts[1].y}`);
  for(const c of starryCuts){
    assert.ok(c.bandStart<c.y&&c.y<c.bandEnd,`cut y=${c.y} should lie strictly inside [${c.bandStart}, ${c.bandEnd}]`);
  }

  // (c) Single continuous artwork panel (no gaps)
  const contBuf=new Uint8ClampedArray(w*h*4);
  fillArt(contBuf,0,h);
  const contCuts=detectBrowserCutLines(contBuf,w,h,naturalH);
  assert.equal(contCuts.length,0,'continuous artwork should return 0 cuts');
});
test('Dialogue Wiki People KPI uses People-only named/unresolved counts, never all-entity graph_summary totals',async()=>{
  const html=await source('story-lineup.html');
  const wikiFnStart=html.indexOf('async function openWikiPage(');
  const wikiFnEnd=html.indexOf('enhanceWikiView();',wikiFnStart);
  assert.ok(wikiFnStart>0&&wikiFnEnd>wikiFnStart);
  const openWikiSrc=html.slice(wikiFnStart,wikiFnEnd);
  assert.doesNotMatch(openWikiSrc,/graph_summary\.entities_resolved|graph_summary\.entities_unresolved/);
  const helperMatch=html.match(/function resolvePeopleBreakdown\(markdown,\s*entitiesIndex\)\s*\{[\s\S]*?\n  \}/);
  assert.ok(helperMatch,'resolvePeopleBreakdown helper exists');
  const resolvePeopleBreakdown=vm.runInNewContext('('+helperMatch[0]+')');
  assert.deepEqual(
    JSON.parse(JSON.stringify(resolvePeopleBreakdown('## Live Graph Totals\n- **People:** 13\n## People — Named (8 of 13; 5 unresolved below)',[]))),
    { named: 8, unresolved: 5 }
  );
  const mixedEntities=[
    ...Array.from({length:8},(_,i)=>({bucket:'people',status:'resolved',name:'Named '+i})),
    ...Array.from({length:4},(_,i)=>({bucket:'people',status:'unresolved',name:'Unknown '+i})),
    {bucket:'people',status:'resolved',canonical_name:'PERSON_99'},
    ...Array.from({length:6},(_,i)=>({bucket:'world',status:'resolved',name:'Place '+i})),
    ...Array.from({length:6},(_,i)=>({bucket:'objects',status:'resolved',name:'Item '+i})),
  ];
  assert.deepEqual(
    JSON.parse(JSON.stringify(resolvePeopleBreakdown('## Live Graph Totals\n- **People:** 13',mixedEntities))),
    { named: 8, unresolved: 5 }
  );
  assert.equal(resolvePeopleBreakdown('## Live Graph Totals\n- **People:** 13',[{bucket:'world',status:'resolved',name:'Castle'}]),null);
});
test('UniverseGraphEngine fitView keeps every visible node inside safe chrome insets in Core and All modes',async()=>{
  const engineSrc=await source('graph-engine.js');
  const nodes=Array.from({length:45},(_,i)=>({
    id:'N'+i,
    label:'Entity '+i,
    type:i<16?'character':i<28?'object':i<40?'location':'cutout',
    count:Math.max(1,45-i),
    chapters:['ch001'],
  }));
  const edges=[];
  for(let i=0;i<nodes.length;i++){
    for(let j=i+1;j<Math.min(nodes.length,i+4);j++){
      edges.push({id:'E'+i+'_'+j,source:nodes[i].id,target:nodes[j].id,weight:1+((i+j)%6),chapters:['ch001']});
    }
  }
  const makeEngine=(width,height,opts={},dossierOverlap=0)=>{
    const ctx={setTransform(){},createRadialGradient(){return{addColorStop(){}};},fillRect(){},beginPath(){},arc(){},fill(){},stroke(){},save(){},restore(){},clip(){},drawImage(){},roundRect(){},fillText(){},moveTo(){},quadraticCurveTo(){},measureText(t){return{width:t.length*6};}};
    const shell={querySelector(sel){if(sel==='#ugDossier'&&dossierOverlap>0)return{hidden:false,getBoundingClientRect:()=>({left:width-dossierOverlap,right:width,top:0,bottom:height,width:dossierOverlap,height})};return null;}};
    const parentElement={
      parentElement:shell,
      getBoundingClientRect:()=>({width,height,left:0,top:0,right:width,bottom:height}),
      querySelector(sel){
        if(sel==='.ug-hud-top')return{hidden:false,getBoundingClientRect:()=>({left:14,right:width-14,top:12,bottom:94,width:width-28,height:82})};
        if(sel==='.ug-hud-bottom')return{hidden:false,getBoundingClientRect:()=>({left:14,right:200,top:height-56,bottom:height-14,width:186,height:42})};
        return null;
      },
    };
    const canvas={width,height,parentElement,getContext:()=>ctx,addEventListener(){},getBoundingClientRect:()=>({width,height,left:0,top:0,right:width,bottom:height}),classList:{add(){},remove(){}},style:{}};
    const win={devicePixelRatio:1,performance:{now:()=>0}};
    vm.runInNewContext(engineSrc,{window:win,performance:win.performance,fetch:()=>Promise.reject(new Error('offline')),Math,Map,Set,Array,Number,String,Object,console});
    return new win.UniverseGraphEngine(canvas,opts);
  };
  const assertAllInside=(eng,label)=>{
    const insets=eng._getSafeInsets();
    for(const n of eng.nodes){
      const p=eng.project(n.x,n.y+(n._floatY||0),n._zLive??n.z??0);
      const r=Math.max(7,n.radius*p.scale);
      assert.ok(p.x-r>=insets.left-0.5,`${label}: ${n.id} left ${p.x-r} < ${insets.left}`);
      assert.ok(p.x+r<=eng.width-insets.right+0.5,`${label}: ${n.id} right ${p.x+r} > ${eng.width-insets.right}`);
      assert.ok(p.y-r>=insets.top-0.5,`${label}: ${n.id} top ${p.y-r} < ${insets.top}`);
      assert.ok(p.y+r<=eng.height-insets.bottom+0.5,`${label}: ${n.id} bottom ${p.y+r} > ${eng.height-insets.bottom}`);
    }
  };
  for(const [name,w,h,ov] of [['desktop',1100,740,0],['laptop',940,620,0],['compact',800,520,0],['dossier-overlay',1200,700,340]]){
    const eng=makeEngine(w,h,{},ov);
    eng.setData({nodes,edges});
    assertAllInside(eng,name+' core warm');
    for(let i=0;i<200;i++)eng._stepPhysics();
    assertAllInside(eng,name+' core settled');
    eng.fitView(true);
    assertAllInside(eng,name+' core refit');
    eng.setFilters({scope:'all'});
    assertAllInside(eng,name+' all warm');
    for(let i=0;i<200;i++)eng._stepPhysics();
    assertAllInside(eng,name+' all settled');
    eng.fitView(true);
    assertAllInside(eng,name+' all refit');
  }
});
test('Universe zoom HUD syncs rwZoomLbl + refZoomLbl, exposes __comixUgEngine, puts wiki-metrics small on its own line, and hides redundant Cutouts 0 badge in Core',async()=>{
  const html=await source('story-lineup.html');
  const css=await source('studio.css');
  assert.match(css,/\.wiki-metrics small\s*\{[^}]*display:\s*block/);
  assert.match(html,/window\.__comixUgEngine\s*=\s*ugEngine/);
  const onZoomBlock=html.slice(html.indexOf('onZoomChange:'),html.indexOf('onSelectEdge:'));
  assert.ok(onZoomBlock.includes("rwZoomLbl")&&onZoomBlock.includes("refZoomLbl"),'onZoomChange updates both rwZoomLbl and refZoomLbl');
  const fnMatch=html.match(/function updateTypeCounts\(\)\s*\{[\s\S]*?\n  \}/);
  assert.ok(fnMatch,'updateTypeCounts exists');
  const makeBtn=(ugType)=>{
    const badge={textContent:'',hidden:false};
    const label={textContent:ugType==='cutout'?'Cutouts':ugType};
    return {
      dataset:{ugType},hidden:false,title:'',
      querySelector(sel){if(sel==='b')return badge;if(sel==='.ug-type-label')return label;return null;},
      _badge:badge,_label:label,
    };
  };
  const charBtn=makeBtn('character'),cutBtn=makeBtn('cutout');
  const runCounts=(scope,visibleNodes)=>{
    const doc={
      querySelectorAll(sel){return sel==='[data-ug-type]'?[charBtn,cutBtn]:[];},
      querySelector(sel){return sel==='[data-scope].active'?{dataset:{scope}}:null;},
    };
    const ctx={
      document:doc,
      ugDataCache:{nodes:[{type:'character'},{type:'cutout'},{type:'cutout'}]},
      ugEngine:{nodes:visibleNodes},
    };
    vm.runInNewContext(fnMatch[0]+';updateTypeCounts();',ctx);
  };
  runCounts('core',[{type:'character'}]);
  assert.equal(cutBtn._label.textContent,'Cutouts · 0 in Core (2 in All)');
  assert.equal(cutBtn._badge.hidden,true,'redundant trailing 0 badge hidden in Core when 0 visible');
  assert.equal(charBtn._badge.hidden,false,'character count badge stays visible');
  runCounts('all',[{type:'character'},{type:'cutout'},{type:'cutout'}]);
  assert.equal(cutBtn._label.textContent,'Cutouts');
  assert.equal(cutBtn._badge.hidden,false,'cutout badge reappears in All mode');
  assert.equal(cutBtn._badge.textContent,2);
});
test('Universe Graph camera restore selects node without focusNode clobber and preserves exact camera',async()=>{
  const html=await source('story-lineup.html');
  const engineSrc=await source('graph-engine.js');
  const showStart=html.indexOf('async function showNavFrame(f)');
  const showEnd=html.indexOf('function navigateTo(route',showStart);
  assert.ok(showStart>0&&showEnd>showStart);
  const showSrc=html.slice(showStart,showEnd);
  assert.doesNotMatch(showSrc,/ugEngine\.focusNode\(/,'showNavFrame must not call ugEngine.focusNode after camera restore');
  assert.match(showSrc,/preserveCamera:route==='universe'&&Boolean\(f\.camera\)/,'showNavFrame passes preserveCamera to openCharacterWeb');
  assert.match(showSrc,/restoreUniverseCamera\(ugEngine,f\)/,'showNavFrame delegates universe restore to restoreUniverseCamera');
  const snapMatch=html.match(/function snapshotNav\(\)\s*\{[\s\S]*?\n  \}/);
  assert.ok(snapMatch,'snapshotNav exists');
  assert.match(snapMatch[0],/x:ugEngine\.cam\.x,y:ugEngine\.cam\.y,zoom:ugEngine\.cam\.zoom,targetX:ugEngine\.cam\.targetX,targetY:ugEngine\.cam\.targetY,targetZoom:ugEngine\.cam\.targetZoom/);
  const fnMatch=html.match(/function restoreUniverseCamera\(eng,\s*f\)\s*\{[\s\S]*?\n  \}/);
  assert.ok(fnMatch,'restoreUniverseCamera helper exists');
  const restoreUniverseCamera=vm.runInNewContext('('+fnMatch[0]+')');

  // Verify call ordering and exact camera preservation with a real UniverseGraphEngine instance
  const events=[];
  const ctx={setTransform(){},createRadialGradient(){return{addColorStop(){}};},fillRect(){},beginPath(){},arc(){},fill(){},stroke(){},save(){},restore(){},clip(){},drawImage(){},roundRect(){},fillText(){},moveTo(){},quadraticCurveTo(){},measureText(t){return{width:t.length*6};}};
  const parentElement={parentElement:null,getBoundingClientRect:()=>({width:1000,height:700,left:0,top:0,right:1000,bottom:700}),querySelector:()=>null};
  const canvas={width:1000,height:700,parentElement,getContext:()=>ctx,addEventListener(){},getBoundingClientRect:()=>({width:1000,height:700,left:0,top:0,right:1000,bottom:700}),classList:{add(){},remove(){}},style:{}};
  const win={devicePixelRatio:1,performance:{now:()=>0}};
  vm.runInNewContext(engineSrc,{window:win,performance:win.performance,fetch:()=>Promise.reject(new Error('offline')),Math,Map,Set,Array,Number,String,Object,console});
  const zoomUpdates=[];
  const selectedNodes=[];
  const eng=new win.UniverseGraphEngine(canvas,{
    onSelectNode:(n)=>{events.push('select:'+n.id);selectedNodes.push(n.id);},
    onZoomChange:(z)=>{events.push('zoom:'+Math.round(z*100));zoomUpdates.push(Math.round(z*100));},
  });
  eng.setData({
    nodes:[{id:'n1',label:'Ghislain',type:'character',count:12,chapters:['ch001']},{id:'n2',label:'Cecil',type:'character',count:9,chapters:['ch001']}],
    edges:[{id:'e1',source:'n1',target:'n2',weight:5,chapters:['ch001']}],
  });
  events.length=0;zoomUpdates.length=0;selectedNodes.length=0;
  const origFocus=eng.focusNode.bind(eng);
  eng.focusNode=()=>{throw new Error('focusNode must not be called during restore');};
  const savedCam={x:142.5,y:-88.25,zoom:1.5,targetX:142.5,targetY:-88.25,targetZoom:1.5};
  restoreUniverseCamera(eng,{camera:savedCam,selectedNodeId:'n2'});
  eng._stepCamera();
  assert.equal(eng.selectedNodeId,'n2');
  assert.deepEqual(selectedNodes,['n2'],'dossier selection callback fired without focusNode');
  assert.equal(eng.cam.x,142.5);
  assert.equal(eng.cam.y,-88.25);
  assert.equal(eng.cam.zoom,1.5);
  assert.equal(eng.cam.targetX,142.5);
  assert.equal(eng.cam.targetY,-88.25);
  assert.equal(eng.cam.targetZoom,1.5);
  assert.equal(eng.cam.flying,false);
  assert.deepEqual(zoomUpdates,[150],'HUD zoom updates to exact restored 150%');
  assert.deepEqual(events,['select:n2','zoom:150'],'selection occurs before camera zoom emit');
  eng.focusNode=origFocus;
});
test('panel cards are keyboard-focusable and restoreNavFocus restores focus across all routes without scrolling',async()=>{
  const html=await source('story-lineup.html');
  assert.match(html,/card\.setAttribute\('tabindex',\s*'0'\)/,'stage cards have tabindex="0"');
  assert.match(html,/card\.addEventListener\('keydown',\s*\(e\)\s*=>\s*\{\s*if\s*\(e\.key === 'Enter' \|\| e\.key === ' '\)/,'stage cards handle Enter/Space');
  assert.match(html,/focusId:null,focusCardKey:null/,'navRoot initializes focusId and focusCardKey');
  assert.match(html,/if\(route==='inspector'&&prev\.route==='strip'&&!prev\.focusCardKey&&props\.panelKey\)prev\.focusCardKey=props\.panelKey/,'navigateTo preserves opened panelKey as focusCardKey when coming from strip');

  const fnMatch=html.match(/function restoreNavFocus\(f\)\s*\{[\s\S]*?\n  \}/);
  assert.ok(fnMatch,'restoreNavFocus helper exists');
  const focused=[];
  const makeEl=(id,disabled=false)=>({id,disabled,focus(opts){focused.push({id,opts});}});
  const byId={
    lbClose:makeEl('lbClose'),
    rwBack:makeEl('rwBack',false),
    rwClose:makeEl('rwClose'),
    btnWikiBack:makeEl('btnWikiBack'),
    btnCharWeb:makeEl('btnCharWeb'),
  };
  const cardEl=makeEl('card:ch001:P001');
  const doc={
    querySelector(sel){if(sel==='.card[data-key="ribbon:ch001:P001"]')return cardEl;return null;},
    getElementById(id){return byId[id]||null;},
  };
  const restoreNavFocus=vm.runInNewContext('('+fnMatch[0]+')',{
    document:doc,
    CSS:{escape:(s)=>s},
    $:(id)=>byId[id]||null,
  });

  restoreNavFocus({route:'strip',focusCardKey:'ribbon:ch001:P001',focusId:'btnCharWeb'});
  restoreNavFocus({route:'strip',focusCardKey:null,focusId:'btnCharWeb'});
  restoreNavFocus({route:'inspector'});
  restoreNavFocus({route:'universe'});
  byId.rwBack.disabled=true;
  restoreNavFocus({route:'constellation'});
  restoreNavFocus({route:'sheet'});
  restoreNavFocus({route:'dialogue'});
  restoreNavFocus({route:'atlas'});

  assert.deepEqual(
    JSON.parse(JSON.stringify(focused)),
    [
      {id:'card:ch001:P001',opts:{preventScroll:true}},
      {id:'btnCharWeb',opts:{preventScroll:true}},
      {id:'lbClose',opts:{preventScroll:true}},
      {id:'rwBack',opts:{preventScroll:true}},
      {id:'rwClose',opts:{preventScroll:true}},
      {id:'rwClose',opts:{preventScroll:true}},
      {id:'btnWikiBack',opts:{preventScroll:true}},
      {id:'btnWikiBack',opts:{preventScroll:true}},
    ]
  );
});
test('sandbox slicer guards nav orderedKeys, async split races, pointer cleanup, child draft cleanup, and Studio CSS visibility',async()=>{
  const html=await source('story-lineup.html');
  const css=await source('studio.css');

  // 1. Studio CSS regression guard: showcase-only class on #sandboxSplitResult and [hidden] rule
  assert.match(html,/<div class="sandbox-split-result showcase-only" id="sandboxSplitResult" hidden>/,'#sandboxSplitResult carries sandbox-split-result showcase-only classes');
  assert.match(css,/\.sandbox-split-result\[hidden\][\s\S]*?\{\s*display:\s*none\s*!important;\s*\}/,'studio.css enforces display:none !important on .sandbox-split-result[hidden]');
  assert.match(css,/body\.showcase-mode \.sandbox-split-result\s*\{[^}]*display:\s*flex\s*!important/,'studio.css preserves flex layout for .sandbox-split-result in showcase mode');

  // 2. replaceKeysInNavFrames runtime + call-site checks
  const navHelperMatch=html.match(/function replaceKeysInNavFrames\(oldKeys,\s*newKeys\)\s*\{[\s\S]*?\n  \}/);
  assert.ok(navHelperMatch,'replaceKeysInNavFrames helper exists');
  const navStack=[
    {route:'strip',panelKey:null,focusCardKey:'#02',orderedKeys:['#01','#02','#03']},
    {route:'inspector',panelKey:'#02',focusCardKey:null,orderedKeys:['#01','#02','#03']},
  ];
  const replaceKeysInNavFrames=vm.runInNewContext('('+navHelperMatch[0]+')',{navStack,Set,Array});
  replaceKeysInNavFrames(['#02'],['#02a','#02b','#02c']);
  assert.deepEqual(Array.from(navStack[0].orderedKeys),['#01','#02a','#02b','#02c','#03'],'strip frame orderedKeys updated after split');
  assert.deepEqual(Array.from(navStack[1].orderedKeys),['#01','#02a','#02b','#02c','#03'],'inspector frame orderedKeys updated after split');
  assert.equal(navStack[0].focusCardKey,'#02a');
  assert.equal(navStack[1].panelKey,'#02a');
  replaceKeysInNavFrames(['#02a','#02b','#02c'],['#02']);
  assert.deepEqual(Array.from(navStack[0].orderedKeys),['#01','#02','#03'],'strip frame orderedKeys restored after rejoin');
  assert.deepEqual(Array.from(navStack[1].orderedKeys),['#01','#02','#03'],'inspector frame orderedKeys restored after rejoin');
  assert.equal(navStack[0].focusCardKey,'#02');
  assert.equal(navStack[1].panelKey,'#02');

  // 3. Async split race cancellation token + child re-split guard + child draft cleanup
  assert.match(html,/sandboxSplitRunId = 0/,'monotonic sandboxSplitRunId token declared');
  const runSplitStart=html.indexOf('async function runSandboxSplit()');
  const rejoinStart=html.indexOf('function rejoinSandboxSplit(parentKey)');
  const renderResultStart=html.indexOf('function renderSandboxSplitResult(item)');
  assert.ok(runSplitStart>0&&rejoinStart>runSplitStart&&renderResultStart>rejoinStart);
  const runSplitSrc=html.slice(runSplitStart,rejoinStart);
  const rejoinSrc=html.slice(rejoinStart,renderResultStart);
  assert.match(runSplitSrc,/if \(!showcase \|\| !item \|\| item\.sandbox_split\) return;/,'runSandboxSplit guards against re-splitting sandbox child panels');
  assert.match(runSplitSrc,/const runId = \+\+sandboxSplitRunId;/,'runSandboxSplit captures monotonic runId');
  assert.match(runSplitSrc,/runId !== sandboxSplitRunId \|\| state\.lightboxKey !== sourceKey \|\| !findItemByKey\(sourceKey\)/,'runSandboxSplit validates runId/key after async toBlob and revokes blobs on cancellation');
  assert.ok(runSplitSrc.indexOf('drawImage(img, 0, y0') < runSplitSrc.indexOf('await canvasToBlob('),'slices are drawn synchronously before awaiting toBlob');
  assert.match(runSplitSrc,/replaceKeysInNavFrames\(\[item\.key\],\s*children\.map\(c => c\.key\)\)/,'runSandboxSplit updates nav frames orderedKeys');
  assert.match(rejoinSrc,/sandboxSplitRunId\+\+/,'rejoinSandboxSplit invalidates in-flight splits');
  assert.match(rejoinSrc,/replaceKeysInNavFrames\(childKeys,\s*\[entry\.parent\.key\]\)/,'rejoinSandboxSplit restores nav frames orderedKeys');
  assert.match(rejoinSrc,/sandboxDrafts\.delete\(sandboxKey\(childKey\)\)/,'rejoinSandboxSplit clears child sandboxDrafts');

  // 4. Centralized cancelSandboxPointerState helper + call sites
  const cancelMatch=html.match(/function cancelSandboxPointerState\(\)\s*\{[\s\S]*?\n  \}/);
  assert.ok(cancelMatch,'cancelSandboxPointerState helper exists');
  const released=[];
  const overlay={style:{display:'block'},className:'sandbox-span'};
  const stage={hasPointerCapture:(id)=>id===7,releasePointerCapture:(id)=>released.push(id)};
  const cancelCtx={
    sandboxDrag:{start:{x:1,y:2},pointerId:7},
    highlightBBox:{x:1,y:2,w:10,h:10},
    $:(id)=>id==='lbImgStage'?stage:(id==='sandboxOverlay'?overlay:null),
  };
  vm.runInNewContext(cancelMatch[0]+';cancelSandboxPointerState();',cancelCtx);
  assert.deepEqual(released,[7],'cancelSandboxPointerState releases active pointer capture');
  assert.equal(cancelCtx.sandboxDrag,null,'cancelSandboxPointerState clears sandboxDrag');
  assert.equal(cancelCtx.highlightBBox,null,'cancelSandboxPointerState clears highlightBBox');
  assert.equal(overlay.style.display,'none','cancelSandboxPointerState hides sandboxOverlay');

  const openLbSrc=html.slice(html.indexOf('function openLightbox(key)'),html.indexOf('async function hydrateFullPanelIfSlim(key)'));
  const closeLbSrc=html.slice(html.indexOf('function closeLightbox()'),html.indexOf('function renderLightboxScene(item)'));
  assert.match(openLbSrc,/cancelSandboxPointerState\(\)/,'openLightbox calls cancelSandboxPointerState');
  assert.match(openLbSrc,/sandboxSplitRunId\+\+/,'openLightbox increments sandboxSplitRunId on panel change');
  assert.match(closeLbSrc,/cancelSandboxPointerState\(\)/,'closeLightbox calls cancelSandboxPointerState');
  assert.match(runSplitSrc,/cancelSandboxPointerState\(\)/,'runSandboxSplit calls cancelSandboxPointerState');
  assert.match(rejoinSrc,/cancelSandboxPointerState\(\)/,'rejoinSandboxSplit calls cancelSandboxPointerState');
});
test('all generated scripts compile without JavaScript syntax errors',async()=>{
  const html=await source('story-lineup.html');const inline=html.match(/<script>([\s\S]*?)<\/script>/)?.[1];assert.ok(inline);assert.doesNotThrow(()=>new vm.Script(inline));
  for(const name of ['graph-engine.js','showcase-adapter.js']) { const script=await source(name); assert.doesNotThrow(()=>new vm.Script(script)); }
});
