import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import pug from 'pug';

class Fixture {
 static async create() {
  const dom=new JSDOM(pug.renderFile('ui/index.pug'),{url:'http://tauri.localhost',runScripts:'outside-only',pretendToBeVisual:true});
  const calls=[];const callbacks={};const pending=[];const timers=new Map();
  dom.window.setInterval=(callback,delay)=>timers.set(delay,callback);
  const style=dom.window.document.createElement('style');style.textContent=await readFile('ui/panel.css','utf8');dom.window.document.head.append(style);
  dom.window.HTMLElement.prototype.scrollIntoView=()=>{};
  dom.window.HTMLDialogElement.prototype.showModal=function(){this.open=true;};
  dom.window.HTMLDialogElement.prototype.close=function(){
   this.open=false;
   dom.window.queueMicrotask(()=>this.onclose?.());
  };
  dom.window.ResizeObserver=class {
   constructor(callback){this.callback=callback;}
   observe(node){node.resize=this.callback;}
  };
	  dom.window.Swal={fire:async()=>({isConfirmed:true})};
  dom.window.__TAURI__={core:{invoke:async(name,args)=>{calls.push({name,args});if(name==='initialize')return{config:{shortcut:'Ctrl+Shift+Semicolon',launch_at_login:false},theme:{os:'linux'},settings:false,accessibility:false,input_monitoring:false,empty:false,version:'1.2.0'};if(name==='launcher_lists')return args.value||{pins:[],lists:[]};if(name==='search'&&!args.query)return [];if(name==='search')return new Promise(resolve=>pending.push({query:args.query,resolve}));if(name==='native_ai')return{model:null,models:[{id:'small',name:'Small',bytes:1000000,publisher:'test',license:'apache-2.0',recommended:true,installed:false,downloaded:0}],download:null};if(name==='libraries'||name==='conflicts'||name==='recovery')return[];if(name==='prepare_template')return{fields:[],steps:[{kind:'text',text:'Literal'}],text:'Literal',enter_actions:0,template:{text:'Literal',variables:{}}};return null;}},event:{listen:(name,callback)=>{callbacks[name]=callback;}}};
  dom.window.eval((await readFile('ui/suggestions.js','utf8')).replace('export class Suggestions','window.Suggestions = class Suggestions'));
  dom.window.eval((await readFile('../server/public/server-region.js','utf8')).replace('export const','const').replace('export class ServerRegion','window.ServerRegion = class ServerRegion'));
  dom.window.eval((await readFile('ui/launcher-lists.js','utf8')).replace('export class LauncherLists','window.LauncherLists = class LauncherLists'));
  dom.window.eval((await readFile('ui/panel.js','utf8')).replace("import { ServerRegion } from './server-region.js';",'').replace("import { Suggestions } from './suggestions.js';",'').replace("import { LauncherLists } from './launcher-lists.js';",'').replace('new Panel();','window.panel = new Panel();'));
  await new Promise(resolve=>setTimeout(resolve,0));
  return {dom,panel:dom.window.panel,calls,pending,callbacks,timers};
 }
 static hit(id){return{id,library:'one',revision:2,library_name:'Personal',title:'Title '+id,abbreviation:id,preview:'<b>literal</b>\n\tCode'};}
 static async launcher(rows,lists=[]){
  const f=await Fixture.create();
  const invoke=f.panel.invoke;
  let saved={pins:[],lists};
  f.panel.invoke=async(name,args={})=>{
   if(name==='launcher_lists'){
    if(args.value)saved=structuredClone(args.value);
    return structuredClone(saved);
   }
   if(name!=='search')return invoke(name,args);
   const {query,members,offset,limit=50}=args;
   return rows.filter(row=>row.title.includes(query)&&(!members||members.some(([library,id])=>id===row.id&&row.library===library))).slice(offset,offset+limit);
  };
  await f.panel.open({generation:1,theme:{os:'macos'}});
  await f.panel.searchTask;
  f.document=f.dom.window.document;
  f.press=(key,options={})=>f.panel.query.dispatchEvent(new f.dom.window.KeyboardEvent('keydown',{key,bubbles:true,cancelable:true,...options}));
  return f;
 }
}

test('Space previews the entire highlighted snippet, then restores the same list, query, scroll and focus',async()=>{
 const selected={...Fixture.hit('two'),library:'other',library_name:'Sales'};
 const f=await Fixture.launcher([Fixture.hit('one'),selected],[{name:'Work',members:[['one','one'],['other','two']]}]);
 try{
  const {panel,document,press,calls,dom}=f;
  const text='x'.repeat(1200)+'\n\t<b>literal</b>';
  const invoke=panel.invoke;
  let prefix='!';
  panel.invoke=(name,args)=>name==='prepare_template'&&args.details?Promise.resolve({prefix,fields:[],steps:[{kind:'text',text}]}):invoke(name,args);
  press('[',{ctrlKey:true});await panel.searchTask;
  panel.query.value='Title';
  panel.query.dispatchEvent(new dom.window.Event('input'));await panel.searchTask;
  assert.equal(press(' '),true);
  press('ArrowDown');
  const node=panel.list.children[1];
  panel.list.scrollTop=97;
  for(const options of [{ctrlKey:true},{altKey:true},{metaKey:true},{shiftKey:true},{isComposing:true}])assert.equal(press(' ',options),true);
  assert.equal(press(' '),false);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(document.activeElement,panel.previewBody);
  assert.equal(panel.previewBody.textContent,text);
  assert.equal(panel.previewBody.children.length,0);
  assert.equal(document.querySelector('#preview-title').textContent,selected.title);
  assert.equal(document.querySelector('#preview-library').textContent,'Sales');
  assert.equal(document.querySelector('#preview-abbreviation').textContent,'!two');
  assert.equal(document.querySelector('#preview-edit').textContent,'Edit');
  press(' ',{repeat:true});press('ArrowUp');press(']',{ctrlKey:true});
  assert.equal(panel.detail.hit,selected);
  assert.equal(calls.some(call=>['copy_snippet','insert','open_tui'].includes(call.name)),false);
  document.querySelector('#preview-pin').click();await panel.groups.writeTask;
  assert.equal(document.querySelector('#preview-pin').getAttribute('aria-pressed'),'true');
  assert.equal(node.querySelector('.result-pin').getAttribute('aria-pressed'),'true');
  assert.equal(press(' '),false);
  assert.equal(document.querySelector('#preview-view').hidden,true);
  assert.equal(document.activeElement,panel.query);
  assert.equal(panel.groups.tab,2);
  assert.equal(panel.query.value,'Title');
  assert.equal(panel.list.scrollTop,97);
  assert.equal(panel.list.children[1],node);
  assert.equal(node.getAttribute('aria-selected'),'true');
  prefix=';';
  panel.query.click();
  assert.equal(press(' '),true);
  document.querySelector('#preview').click();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(document.querySelector('#preview-abbreviation').textContent,';two');
  assert.equal(press('Escape'),false);
  assert.equal(press(' '),true);
  assert.equal(calls.some(call=>call.name==='dismiss'),false);
 }finally{f.dom.window.close();}
});

test('an unchanged preview stays selected when sync moves the snippet to the next page',async()=>{
 const rows=Array.from({length:55},(_,i)=>Fixture.hit(String(i)));
 const f=await Fixture.launcher(rows);
 try{
  const {panel,callbacks,press}=f;
  panel.select(45);
  await panel.preview();
  const selected=panel.rows[45];
  rows.unshift(...Array.from({length:6},(_,i)=>Fixture.hit('new'+i)));
  await callbacks['background-sync']();
  assert.equal(panel.detail?.hit,selected);
  assert.equal(panel.index,51);
  assert.equal(panel.rows[51],selected);
  press('Escape');
  assert.equal(panel.list.children[51].getAttribute('aria-selected'),'true');
 }finally{f.dom.window.close();}
});

for(const move of [false,true])test(`leaving preview while sync is pending follows the ${move?'new':'original'} selection`,async()=>{
 const rows=Array.from({length:55},(_,i)=>Fixture.hit(String(i)));
 const f=await Fixture.launcher(rows);
 try{
  const {panel,callbacks,press}=f;
  panel.select(45);
  await panel.preview();
  const delay=Promise.withResolvers();
  const invoke=panel.invoke;
  panel.invoke=async(name,args)=>{
   if(name==='search')await delay.promise;
   return invoke(name,args);
  };
  rows.unshift(...Array.from({length:6},(_,i)=>Fixture.hit('new'+i)));
  const refresh=callbacks['background-sync']();
  press('Escape');
  if(move){press('ArrowUp');press('ArrowUp');}
  const newer=callbacks['background-sync']();
  delay.resolve();
  await Promise.all([refresh,newer]);
  assert.equal(panel.rows[panel.index]?.id,move?'43':'45');
  assert.equal(panel.rows.length,move?50:61);
  assert.equal(panel.detail,null);
 }finally{f.dom.window.close();}
});

for(const [phase,offset,limit] of [['first page',0,50],['snippet lookup',0,1],['second page',50,50]])test(`sync follows the latest preview while waiting for the ${phase}`,async()=>{
 const rows=Array.from({length:10000},(_,i)=>Fixture.hit(String(i)));
 const f=await Fixture.launcher(rows);
 try{
  const {panel,callbacks,press}=f;
  panel.select(45);
  if(phase!=='first page')await panel.preview();
  // Move the original hit off page one. Keep its neighbor on page one only in the last case.
  rows.splice(phase==='second page'?45:0,0,...Array.from({length:7},(_,i)=>Fixture.hit('new'+i)));
  const started=Promise.withResolvers();
  const delay=Promise.withResolvers();
  const invoke=panel.invoke;
  const offsets=[];
  panel.invoke=async(name,args)=>{
   if(name==='search'){
    offsets.push(args.offset);
    if(args.offset===offset&&args.limit===limit){started.resolve();await delay.promise;}
   }
   return invoke(name,args);
  };
  const refresh=callbacks['background-sync']();
  await started.promise;
  if(phase!=='first page'){press('Escape');press('ArrowUp');}
  const selected=panel.rows[panel.index];
  await panel.preview();
  if(phase==='first page')press('Escape');
  delay.resolve();
  await refresh;
  assert.equal(panel.rows[panel.index],selected);
  assert.equal(panel.detail?.hit,phase==='first page'?undefined:selected);
  assert.ok(Math.max(...offsets)<=50);
  assert.ok(panel.rows.length<=100);
 }finally{f.dom.window.close();}
});

test('Omarchy surfaces follow the supplied theme and reset when the override disappears',async()=>{
 const f=await Fixture.launcher([Fixture.hit('one')]);
 try{
  const {panel,document}=f;
  const {body}=document;
  await panel.open({theme:{os:'linux',background:'#191919',foreground:'#eeeeee',accent:'#abcdef'}});
  assert.ok(body.hasAttribute('data-custom-theme'));
  await panel.open({theme:{os:'linux'}});
  assert.equal(body.hasAttribute('data-custom-theme'),false);
  for(const key of ['background','foreground','accent','accent-foreground'])assert.equal(body.style.getPropertyValue('--'+key),'');
 }finally{f.dom.window.close();}
});

test('preview actions target the highlighted library and snippet, including duplicate IDs',async()=>{
 const selected={...Fixture.hit('same'),library:'other',fingerprint:'exact'};
 const f=await Fixture.launcher([Fixture.hit('same'),selected]);
 try{
  const {panel,document,press,calls}=f;
  press('ArrowDown');await panel.preview();
  document.querySelector('#preview-copy').click();await new Promise(resolve=>setImmediate(resolve));
  for(const modifiers of [{metaKey:true},{ctrlKey:true}]){
   press('c',modifiers);await new Promise(resolve=>setImmediate(resolve));
  }
  press('Enter');await new Promise(resolve=>setImmediate(resolve));
  document.querySelector('#preview-edit').click();await new Promise(resolve=>setImmediate(resolve));
  const actions=calls.filter(call=>['copy_snippet','insert','open_tui'].includes(call.name));
  assert.deepEqual(actions.map(call=>call.name),['copy_snippet','copy_snippet','copy_snippet','insert','open_tui']);
  assert.ok(actions.every(call=>call.args.hit===selected));
  assert.equal(calls.at(-1).name,'dismiss');
 }finally{f.dom.window.close();}
});

test('preview ignores a late reply and closes on a changed or removed selection without targeting its replacement',async()=>{
 const rows=[{...Fixture.hit('one'),can_edit:false},Fixture.hit('two')];
 const f=await Fixture.launcher(rows);
 try{
  const {panel,document,press,callbacks,calls}=f;
  const invoke=panel.invoke;
  const delayed=Promise.withResolvers();
  panel.invoke=(name,args)=>name==='prepare_template'?delayed.promise:invoke(name,args);
  const opening=panel.preview();
  assert.equal(document.querySelector('#preview-edit').disabled,true);
  assert.equal(document.querySelector('#preview-copy').disabled,true);
  press('Escape');press('ArrowDown');
  panel.invoke=invoke;
  await panel.preview();
  delayed.resolve({steps:[{kind:'text',text:'Old'}]});await opening;
  assert.equal(panel.previewBody.textContent,'Literal');
  rows.unshift(Fixture.hit('new'));await callbacks['background-sync']();
  assert.equal(panel.detail.hit.id,'two');
  rows[2]={...rows[2],fingerprint:'changed'};await callbacks['background-sync']();
  assert.equal(panel.detail,null);
  await panel.preview();
  rows.pop();await callbacks['background-sync']();
  assert.equal(panel.detail,null);
  assert.equal(panel.index,-1);
  assert.equal(document.querySelector('#preview').disabled,true);
  assert.equal(calls.some(call=>['copy_snippet','insert','open_tui'].includes(call.name)),false);
 }finally{f.dom.window.close();}
});

test('previewing a template shows fields and key actions without executing them, then Copy asks for answers',async()=>{
 const f=await Fixture.launcher([Fixture.hit('tpl')]);
 try{
  const {panel,document,press,calls}=f;
  const invoke=panel.invoke;
  panel.invoke=async(name,args)=>name==='prepare_template'?{fields:['name'],template:{variables:{name:{default:'',label:'Name'}}},steps:[{kind:'text',text:'Hi [Name]'},{kind:'tab'},{kind:'enter'}]}:invoke(name,args);
  await panel.preview();
  assert.equal(panel.previewBody.textContent,'Hi [Name]⇥ [Tab key]⏎ [Enter key]');
  assert.equal(document.querySelector('#fill-view').hidden,true);
  press('c',{metaKey:true});await new Promise(resolve=>setImmediate(resolve));
  assert.equal(document.querySelector('#preview-view').hidden,true);
  assert.equal(document.querySelector('#fill-view').hidden,false);
  assert.equal(calls.some(call=>['copy_snippet','insert'].includes(call.name)),false);
  document.querySelector('#fill-name').value='Alex Doe';
  document.querySelector('#fill-submit').click();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls.find(call=>call.name==='copy_snippet').args.values.name,'Alex Doe');
  assert.equal(document.activeElement,panel.query);
 }finally{f.dom.window.close();}
});

test('blank search browses readable snippets and pins without inserting, even with duplicate IDs in other libraries',async()=>{
 const hit=Fixture.hit('hello');
 const f=await Fixture.launcher([hit,{...hit,library:'two'}]);
 try{
  const {panel,document,press}=f;
  assert.equal(panel.rows.length,2);
  const first=panel.list.firstElementChild;
  panel.list.children[1].querySelector('.result-pin').click();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(document.querySelector('#pin-count').textContent,'1');
  assert.equal(panel.list.firstElementChild,first);
  assert.equal(first.querySelector('.result-pin').getAttribute('aria-pressed'),'false');
  assert.equal(panel.list.children[1].querySelector('.result-pin').getAttribute('aria-pressed'),'true');
  await panel.open({generation:2,theme:{os:'linux'}});
  await panel.searchTask;
  assert.equal(press(']',{ctrlKey:true}),false);
  await panel.searchTask;
  assert.deepEqual(Array.from(panel.rows,row=>row.library),['two']);
  panel.list.firstElementChild.querySelector('.result-pin').click();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(panel.rows.length,0);
  assert.equal(document.querySelector('#copy').disabled,true);
  assert.match(document.querySelector('#hint').textContent,/pin next to a snippet/);
  assert.equal(f.calls.some(call=>['insert','prepare_template','copy_snippet'].includes(call.name)),false);
 }finally{f.dom.window.close();}
});

test('overflow arrows and wheel scroll tabs without switching lists or stealing native gestures',async()=>{
 const f=await Fixture.launcher([Fixture.hit('one')],[{name:'Work',members:[]}]);
 try{
  const {document,panel,dom}=f;
  const tabs=panel.groups.tabs;
  const strip=tabs.parentElement;
  const left=document.querySelector('#list-left');
  const right=document.querySelector('#list-right');
  const wheel=options=>tabs.dispatchEvent(new dom.window.WheelEvent('wheel',{bubbles:true,cancelable:true,...options}));
  let width=300;
  Object.defineProperty(strip,'clientWidth',{get:()=>width});
  Object.defineProperties(tabs,{scrollWidth:{value:300},clientWidth:{get:()=>left.hidden?width:width-50}});
  strip.resize();
  assert.ok(left.hidden&&right.hidden);
  assert.equal(wheel({deltaY:60}),true);
  width=200;strip.resize();
  assert.ok(!left.hidden&&!right.hidden);
  assert.equal(left.getAttribute('aria-disabled'),'true');
  assert.equal(right.getAttribute('aria-disabled'),'false');
  right.click();
  assert.ok(tabs.scrollLeft>0);
  tabs.dispatchEvent(new dom.window.Event('scroll'));
  left.click();
  assert.equal(tabs.scrollLeft,0);
  for(const options of [{ctrlKey:true},{metaKey:true},{deltaX:90}])assert.equal(wheel({deltaY:60,...options}),true);
  assert.equal(wheel({deltaY:60}),false);
  assert.equal(tabs.scrollLeft,60);
  tabs.scrollLeft=150;tabs.dispatchEvent(new dom.window.Event('scroll'));
  assert.equal(left.getAttribute('aria-disabled'),'false');
  assert.equal(right.getAttribute('aria-disabled'),'true');
  right.focus();right.click();
  assert.equal(tabs.scrollLeft,150);
  tabs.firstElementChild.scrollIntoView=()=>{tabs.scrollLeft=0;};
  await panel.groups.load();
  assert.equal(tabs.scrollLeft,150);
  assert.equal(wheel({deltaY:-1,deltaMode:2}),false);
  assert.equal(tabs.scrollLeft,0);
  assert.equal(panel.groups.tab,0);
  width=300;strip.resize();
  assert.ok(left.hidden&&right.hidden);
 }finally{f.dom.window.close();}
});

test('dragging a result adds its library and ID once and never inserts or switches tabs',async()=>{
 const other={...Fixture.hit('a'),library:'other',can_edit:false};
 const f=await Fixture.launcher([Fixture.hit('a'),other],[{name:'Work',members:[['one','a']]}]);
 try{
  const {panel,document,dom,press}=f;
  const {groups}=panel;
  const tab=groups.tabs.children[2];
  const row=panel.list.children[1];
  const title=row.querySelector('.result-title');
  const click=()=>title.dispatchEvent(new dom.window.MouseEvent('click',{detail:1,bubbles:true}));
  const pointer=(type,x,y)=>title.dispatchEvent(new dom.window.PointerEvent(type,{isPrimary:true,pointerId:1,clientX:x,clientY:y,bubbles:true,cancelable:true}));
  row.setPointerCapture=()=>{};
  groups.strip.getBoundingClientRect=groups.tabs.getBoundingClientRect=()=>({left:0,right:300,top:0,bottom:40});
  tab.getBoundingClientRect=()=>({left:200,right:300});
  let inserted=0;
  panel.insert=()=>inserted++;
  panel.query.value='Title';
  panel.list.scrollTop=92;
  for(const [x,y,cancel] of [[50,20],[150,20],[250,90],[250,20,true]]){
   pointer('pointerdown',100,100);pointer('pointermove',x,y);
   if(cancel)press('Escape');
   pointer('pointerup',x,y);click();
  }
  pointer('pointerdown',100,100);pointer('pointermove',250,20);
  document.dispatchEvent(new dom.window.PointerEvent('lostpointercapture',{pointerId:1}));
  assert.equal(document.querySelector('[data-drop],.dragging'),null);
  await groups.writeTask;
  assert.equal(tab.querySelector('.tab-count').textContent,'1');
  for(let i=0;i<2;i++){
   pointer('pointerdown',100,100);pointer('pointermove',250,20);
   assert.equal(tab.dataset.drop,'add');
   pointer('pointerup',250,20);click();
   await groups.writeTask;
   assert.equal(document.querySelector('#list-feedback').textContent,i?'Already in Work':'Added to Work');
  }
  assert.equal(inserted,0);
  assert.equal(groups.tab,0);
  assert.equal(panel.index,0);
  assert.equal(panel.query.value,'Title');
  assert.equal(panel.list.scrollTop,92);
  assert.equal(document.querySelector('[data-drop],.dragging'),null);
  await groups.load();
  assert.equal(tab.querySelector('.tab-count').textContent,'2');
  assert.deepEqual(groups.data.lists[0].members,[['one','a'],['other','a']]);
  pointer('pointerdown',100,100);pointer('pointerup',100,100);click();
  assert.equal(inserted,1);
 }finally{f.dom.window.close();}
});

test('Space preview adds to a list, shows memberships and seeds a new list with the previewed snippet',async()=>{
 const f=await Fixture.launcher([Fixture.hit('a'),Fixture.hit('b')],[{name:'<Work>',members:[['one','a']]},{name:'Home',members:[]}]);
 try{
  const {panel,document,press}=f;
  const groups=panel.groups;
  press(' ');await new Promise(resolve=>setImmediate(resolve));
  const detail=panel.detail;
  const choices=document.querySelector('#list-choices');
  const add=document.querySelector('#preview-list');
  add.click();
  assert.ok(groups.picker.open);
  assert.equal(choices.children[0].querySelector('span').textContent,'<Work>');
  assert.equal(choices.children[0].querySelector('input').checked,true);
  choices.children[1].click();await groups.writeTask;
  assert.ok(groups.picker.open);
  groups.picker.close();await Promise.resolve();
  assert.equal(panel.detail,detail);
  assert.equal(document.activeElement,panel.previewBody);
  let inserted=false;
  panel.insert=()=>inserted=true;
  press('Enter',{repeat:true});
  assert.equal(inserted,false);
  assert.deepEqual(groups.data.lists[1].members,[['one','a']]);
  add.click();
  assert.equal(choices.children[1].querySelector('input').checked,true);
  document.querySelector('#picker-create').click();await panel.searchTask;
  assert.ok(!groups.picker.open&&!panel.detail);
  assert.equal(groups.draft.members.size,1);
  assert.ok(document.querySelector('.result-member').checked);
  groups.name.value='New';
  await groups.save();await panel.searchTask;
  assert.deepEqual(groups.data.lists[2].members,[['one','a']]);
  assert.equal(groups.tab,4);
 }finally{f.dom.window.close();}
});

test('unchecking lists from preview removes only the exact snippet and refreshes the current tab when the picker closes',async()=>{
 const a=Fixture.hit('a');
 const other={...a,library:'other'};
 const f=await Fixture.launcher([a,other],[{name:'Work',members:[['one','a'],['other','a']]},{name:'Home',members:[['one','a']]},{name:'Keep',members:[['one','a']]}]);
 try{
  const {panel,document,press}=f;
  const groups=panel.groups;
  document.querySelector('.result-pin').click();await groups.writeTask;
  groups.tabs.children[2].click();await panel.searchTask;
  panel.query.value='Title';await panel.search(++panel.sequence);
  await panel.preview();
  document.querySelector('#preview-list').click();
  const checks=document.querySelectorAll('#list-choices input');
  assert.ok(Array.from(checks).every(input=>input.checked));
  checks[0].click();await groups.writeTask;
  assert.equal(groups.tabs.children[2].querySelector('.tab-count').textContent,'1');
  await panel.refreshAfterSync();await panel.searchTask;
  assert.equal(panel.detail.hit,a);
  assert.ok(groups.picker.open);
  checks[1].click();await groups.writeTask;
  assert.equal(groups.tabs.children[3].querySelector('.tab-count').textContent,'0');
  groups.picker.close();await new Promise(resolve=>setImmediate(resolve));await panel.searchTask;
  assert.ok(!panel.detail);
  assert.equal(groups.tab,2);
  assert.equal(panel.query.value,'Title');
  assert.deepEqual(Array.from(panel.rows),[other]);
  await groups.load();
  assert.deepEqual(groups.data.lists.map(list=>list.members),[[['other','a']],[],[['one','a']]]);
  assert.deepEqual(groups.data.pins,[['one','a']]);
  press('[',{ctrlKey:true});await panel.searchTask;
  assert.equal(panel.rows[0],a);
 }finally{f.dom.window.close();}
});

test('closing during a pending recheck keeps the active snippet in preview but sync still enforces access',async()=>{
 const rows=[Fixture.hit('a')];
 const f=await Fixture.launcher(rows,[{name:'Work',members:[['one','a']]}]);
 try{
  const {panel,document}=f;
  const groups=panel.groups;
  groups.tabs.children[2].click();await panel.searchTask;
  await panel.preview();document.querySelector('#preview-list').click();
  const input=document.querySelector('#list-choices input');
  input.click();await groups.writeTask;
  const invoke=panel.invoke;
  const delayed=Promise.withResolvers();
  panel.invoke=async(name,args)=>{
   if(name==='launcher_lists'&&args.value)await delayed.promise;
   return invoke(name,args);
  };
  input.click();groups.picker.close();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(panel.detail.hit,rows[0]);
  delayed.resolve();await groups.writeTask;await panel.searchTask;
  assert.equal(panel.detail.hit,rows[0]);
  document.querySelector('#preview-list').click();
  document.querySelector('#list-choices input').click();await groups.writeTask;
  rows.length=0;
  await panel.refreshAfterSync();await panel.searchTask;
  assert.ok(!panel.detail&&!groups.picker.open);
 }finally{f.dom.window.close();}
});

test('opening a destination tab before a preview check saves refreshes its results',async()=>{
 const f=await Fixture.launcher([Fixture.hit('a')],[{name:'Work',members:[]}]);
 try{
  const {panel,document}=f;
  const groups=panel.groups;
  const delayed=Promise.withResolvers();
  const invoke=panel.invoke;
  panel.invoke=async(name,args)=>{
   if(name==='launcher_lists'&&args.value)await delayed.promise;
   return invoke(name,args);
  };
  await panel.preview();document.querySelector('#preview-list').click();
  document.querySelector('#list-choices input').click();
  groups.picker.close();await Promise.resolve();
  panel.back();groups.tabs.children[2].click();await panel.searchTask;
  assert.equal(panel.rows.length,0);
  delayed.resolve();await groups.writeTask;await panel.searchTask;
  assert.equal(panel.rows[0].id,'a');
  assert.equal(groups.tabs.children[2].querySelector('.tab-count').textContent,'1');
 }finally{f.dom.window.close();}
});

test('failed unchecks restore saved membership and rapid checks keep the latest intent',async()=>{
 const f=await Fixture.launcher([Fixture.hit('a')],[{name:'Work',members:[['one','a']]}]);
 try{
  const {panel,document}=f;
  const groups=panel.groups;
  await panel.preview();document.querySelector('#preview-list').click();
  const input=document.querySelector('#list-choices input');
  const invoke=panel.invoke;
  let failures=2;
  panel.invoke=async(name,args)=>{
   if(name==='launcher_lists'&&args.value&&failures>0){failures--;throw Error('Disk full');}
   return invoke(name,args);
  };
  input.click();await groups.writeTask;
  assert.equal(panel.lastStatus,'Disk full');
  assert.ok(input.checked&&groups.picker.open);
  assert.equal(groups.tabs.children[2].querySelector('.tab-count').textContent,'1');
  input.click();input.click();input.click();await groups.writeTask;
  assert.equal(input.checked,false);
  assert.deepEqual(groups.data.lists[0].members,[]);
  input.click();await groups.writeTask;
  assert.deepEqual(groups.data.lists[0].members,[['one','a']]);
  assert.ok(input.checked);
 }finally{f.dom.window.close();}
});

test('adding a snippet waits for pending pins and failed writes leave list counts unchanged',async()=>{
 const f=await Fixture.launcher([Fixture.hit('a')],[{name:'Work',members:[]},{name:'Home',members:[]}]);
 try{
  const {panel,document}=f;
  const groups=panel.groups;
  const delayed=Promise.withResolvers();
  const invoke=panel.invoke;
  panel.invoke=async(name,args)=>{
   if(name==='launcher_lists'&&args.value){
    if(args.value.lists[1].members.length)throw Error('Disk full');
    await delayed.promise;
   }
   return invoke(name,args);
  };
  document.querySelector('.result-pin').click();
  await Promise.resolve();
  groups.setMembership(panel.rows[0],'Work');
  groups.tabs.children[2].click();await panel.searchTask;
  assert.equal(panel.rows.length,0);
  delayed.resolve();await groups.writeTask;await panel.searchTask;
  assert.equal(panel.rows[0].id,'a');
  groups.setMembership(panel.rows[0],'Home');await groups.writeTask;
  assert.equal(panel.lastStatus,'Disk full');
  assert.deepEqual(groups.data.pins,[['one','a']]);
  assert.deepEqual(groups.data.lists[0].members,[['one','a']]);
  assert.equal(groups.tabs.children[3].querySelector('.tab-count').textContent,'0');
 }finally{f.dom.window.close();}
});

test('help shows the saved shortcut, explains drag and drop and isolates launcher keys',async()=>{
 const f=await Fixture.launcher([Fixture.hit('a')]);
 try{
  const {panel,document,press,calls}=f;
  document.querySelector('#shortcut').value='Alt+Q';
  const help=document.querySelector('#open-help');
  assert.equal(help.nextElementSibling.id,'open-settings');
  help.click();
  assert.ok(panel.help.open);
  assert.equal(document.querySelector('#help-shortcut').textContent,'Ctrl+Shift+;');
  assert.match(panel.help.textContent,/Drag a snippet onto a custom tab/);
  press('Enter');press(' ');press('c',{ctrlKey:true});press(']',{ctrlKey:true});press('Escape');
  assert.equal(panel.groups.tab,0);
  assert.ok(!panel.detail);
  assert.ok(!calls.some(call=>['insert','copy_snippet','dismiss'].includes(call.name)));
  panel.help.querySelector('button').click();
  assert.ok(!panel.help.open);
  panel.shortcut=undefined;
  help.click();
  assert.equal(document.querySelector('#help-shortcut').textContent,'Unavailable');
  panel.help.querySelector('button').click();
  press(' ');await new Promise(resolve=>setImmediate(resolve));
  document.querySelector('#preview-list').click();
  assert.ok(panel.groups.picker.open);
  assert.equal(document.querySelector('#list-choices').children.length,0);
  await panel.open({generation:3,theme:{os:'linux'}});
  assert.ok(!panel.groups.picker.open&&!panel.detail);
 }finally{f.dom.window.close();}
});

test('dragging custom tabs keeps the active list, its results and the saved order on reopen',async()=>{
 const f=await Fixture.launcher([Fixture.hit('one'),Fixture.hit('two')],[{name:'One',members:[['one','one']]},{name:'Two',members:[['one','two']]},{name:'Three',members:[]}]);
 try{
  const {panel,dom,document}=f;
  const groups=panel.groups;
  const tabs=groups.tabs.children;
  const names=()=>Array.from(tabs).slice(2).map(tab=>tab.title);
  groups.strip.getBoundingClientRect=groups.tabs.getBoundingClientRect=()=>({left:0,right:500,top:0,bottom:40});
  Array.from(tabs).forEach((tab,i)=>{
   tab.getBoundingClientRect=()=>({right:(i+1)*100});
   tab.setPointerCapture=()=>{};
  });
  const pointer=(i,type,x,y=20)=>tabs[i].firstElementChild.dispatchEvent(new dom.window.PointerEvent(type,{isPrimary:true,pointerId:1,clientX:x,clientY:y,bubbles:true,cancelable:true}));
  tabs[2].click();await panel.searchTask;
  panel.query.value='Title';await panel.search(++panel.sequence);
  const row=panel.list.firstElementChild;
  pointer(3,'pointerdown',350);
  document.dispatchEvent(new dom.window.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
  pointer(3,'pointerup',350);
  tabs[3].dispatchEvent(new dom.window.MouseEvent('click',{detail:1,bubbles:true}));
  assert.equal(groups.tab,2);
  pointer(2,'pointerdown',250);pointer(2,'pointermove',450);
  assert.equal(tabs[4].dataset.drop,'after');
  pointer(2,'pointerup',450);
  tabs[2].dispatchEvent(new dom.window.MouseEvent('click',{detail:1,bubbles:true}));
  await groups.writeTask;
  assert.deepEqual(names(),['Two','Three','One']);
  assert.equal(groups.tab,4);
  assert.equal(panel.list.firstElementChild,row);
  assert.equal(panel.query.value,'Title');
  assert.equal(groups.members[0][1],'one');
  assert.equal(document.querySelector('[data-drop],.dragging'),null);
  pointer(4,'pointerdown',450);pointer(4,'pointermove',250);
  document.dispatchEvent(new dom.window.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
  pointer(4,'pointerup',250);
  pointer(4,'pointerdown',450);pointer(4,'pointermove',250);pointer(4,'pointerup',250,90);
  await groups.writeTask;
  assert.deepEqual(names(),['Two','Three','One']);
  groups.data.lists.reverse();
  await panel.open({generation:2,theme:{os:'linux'}});await panel.searchTask;
  assert.deepEqual(names(),['Two','Three','One']);
  groups.tabs.scrollLeft=50;
  pointer(4,'pointerdown',450);pointer(4,'pointermove',5);
  const edge=groups.tabs.scrollLeft;
  pointer(4,'pointerup',5);
  assert.equal(groups.tabs.scrollLeft,edge);
  await groups.writeTask;
  assert.deepEqual(names(),['One','Two','Three']);
  assert.equal(groups.tab,0);
  assert.equal(tabs[0].textContent,'All snippets');
  assert.equal(tabs[1].firstChild.textContent,'Pinned');
 }finally{f.dom.window.close();}
});

test('reordering follows the latest selection, queues pin writes and preserves the old order on failure',async()=>{
 const f=await Fixture.launcher([Fixture.hit('one')],[{name:'One',members:[]},{name:'Two',members:[['one','one']]}]);
 try{
  const {panel,document,dom}=f;
  const groups=panel.groups;
  const tabs=groups.tabs.children;
  const invoke=panel.invoke;
  const delayed=Promise.withResolvers();
  panel.invoke=async(name,args)=>{
   if(name==='launcher_lists'&&args.value)await delayed.promise;
   return invoke(name,args);
  };
  tabs[2].click();await panel.searchTask;
  tabs[2].focus();
  tabs[2].dispatchEvent(new dom.window.KeyboardEvent('keydown',{key:'ArrowRight',altKey:true,bubbles:true}));
  await Promise.resolve();
  tabs[3].click();await panel.searchTask;
  document.querySelector('.result-pin').click();
  delayed.resolve();await groups.writeTask;
  assert.equal(groups.tab,2);
  assert.equal(tabs[2].title,'Two');
  assert.equal(groups.members[0][1],'one');
  assert.equal(groups.data.pins.length,1);
  panel.invoke=async(name,args)=>{if(name==='launcher_lists'&&args.value)throw Error('Disk full');return invoke(name,args);};
  groups.move(0,1);await groups.writeTask;
  assert.equal(panel.lastStatus,'Disk full');
  assert.equal(tabs[2].title,'Two');
  assert.equal(groups.tab,2);
  assert.equal(groups.saving,false);
 }finally{f.dom.window.close();}
});

test('brackets wrap all tabs and keep search, focus and the latest response',async()=>{
 const f=await Fixture.launcher([Fixture.hit('hello'),Fixture.hit('other')],[{name:'One',members:[['one','hello']]},{name:'Two',members:[['one','other']]}]);
 try{
  const {panel,document,press}=f;
  assert.equal(document.querySelector('#list-shortcuts'),null);
  assert.deepEqual(Array.from(panel.groups.tabs.querySelectorAll('.tab-count'),badge=>badge.textContent),['0','1','1']);
  panel.query.value='hello';
  const ctrl={ctrlKey:true};
  for(const options of [{},{metaKey:true},{...ctrl,altKey:true},{...ctrl,shiftKey:true},{...ctrl,isComposing:true}])assert.equal(press('[',options),true);
  assert.equal(panel.groups.tab,0);
  assert.equal(press('[',ctrl),false);
  await panel.searchTask;
  assert.equal(panel.groups.tab,3);
  assert.equal(panel.rows.length,0);
  assert.equal(panel.groups.tabs.lastElementChild.querySelector('.tab-count').textContent,'1');
  assert.equal(document.querySelector('#snippet-panel').getAttribute('aria-label'),'Two');
  press('[',ctrl);await panel.searchTask;
  assert.equal(panel.rows[0].id,'hello');
  assert.equal(document.activeElement,panel.query);
  assert.equal(panel.query.value,'hello');
  let release;
  const invoke=panel.invoke;
  panel.invoke=(name,args)=>name==='search'&&args.members?new Promise(resolve=>{release=resolve;}):invoke(name,args);
  press(']',ctrl);press(']',ctrl);
  release([Fixture.hit('old')]);await panel.searchTask;
  assert.equal(panel.groups.tab,0);
  assert.equal(panel.rows[0].id,'hello');
  await panel.settings(true);assert.equal(press(']',ctrl),true);
  assert.equal(panel.groups.tab,0);
 }finally{f.dom.window.close();}
});

test('list editor retains checked snippets across searches, rejects duplicate names and only deletes the list',async()=>{
 const f=await Fixture.launcher([Fixture.hit('hello'),Fixture.hit('other')]);
 try{
  const {panel,document,press}=f;
  const click=selector=>document.querySelector(selector).click();
  click('#new-list');await panel.searchTask;
  panel.groups.name.value='  Work  ';
  click('.result-member');
  panel.query.value='other';await panel.search(++panel.sequence);
  press('Enter');assert.equal(document.querySelector('#list-count').textContent,'2 selected');
  assert.equal(press(']',{ctrlKey:true}),true);
  click('#save-list');await new Promise(resolve=>setImmediate(resolve));
  assert.equal(panel.groups.tab,2);
  assert.equal(panel.groups.data.lists[0].name,'Work');
  assert.equal(panel.groups.tabs.lastElementChild.querySelector('.tab-count').textContent,'2');
  assert.equal(panel.rows.length,2);
  click('#new-list');await panel.searchTask;
  for(const name of ['work','Pinned','All snippets','  ']){
   panel.groups.name.value=name;panel.groups.name.oninput();await panel.groups.save();
   assert.equal(panel.groups.name.validity.customError,true);
  }
  press('Escape');await panel.searchTask;
  click('#edit-list');await panel.searchTask;
  panel.groups.name.value='Team';
  click('.result-member');
  await panel.groups.save();await panel.searchTask;
  assert.equal(panel.groups.tabs.lastElementChild.querySelector('.tab-name').textContent,'Team');
  assert.equal(panel.groups.tabs.lastElementChild.querySelector('.tab-count').textContent,'1');
  assert.deepEqual(Array.from(panel.rows,row=>row.id),['other']);
  click('#edit-list');await panel.searchTask;
  f.dom.window.Swal.fire=async()=>({isConfirmed:false});
  await panel.groups.remove();assert.ok(panel.groups.draft);
  f.dom.window.Swal.fire=async()=>({isConfirmed:true});
  await panel.groups.remove();await panel.searchTask;
  assert.equal(panel.groups.data.lists.length,0);assert.equal(panel.rows.length,2);
  assert.equal(f.calls.some(call=>['insert','dismiss','copy_snippet'].includes(call.name)),false);
 }finally{f.dom.window.close();}
});

test('browse pages preserve selection and ignore a page from a different tab',async()=>{
 const f=await Fixture.launcher(Array.from({length:105},(_,i)=>Fixture.hit(String(i))));
 try{
  const {panel,press}=f;
  assert.equal(panel.rows.length,50);
  const node=panel.list.children[48];
  panel.select(48);await panel.searchTask;
  assert.equal(panel.list.children[48],node);
  assert.equal(panel.index,48);assert.equal(panel.rows.length,100);
  await panel.refreshAfterSync();assert.equal(panel.rows.length,100);
  let release;
  const invoke=panel.invoke;
  panel.invoke=(name,args)=>name==='search'&&args.offset===100?new Promise(resolve=>{release=resolve;}):invoke(name,args);
  panel.select(99);press(']',{ctrlKey:true});release([Fixture.hit('stale')]);await panel.searchTask;
  assert.equal(panel.rows.length,0);
 }finally{f.dom.window.close();}
});

test('pagination only adds new rows, refresh only changes affected rows and typing leaves old rows alone',async()=>{
 const rows=Array.from({length:105},(_,i)=>Fixture.hit(String(i)));
 const f=await Fixture.launcher(rows);
 try{
  const {panel,dom}=f;
  const first=panel.list.firstElementChild;
  const changes=[];
  const observer=new dom.window.MutationObserver(records=>changes.push(...records));
  observer.observe(first,{subtree:true,attributes:true,childList:true,characterData:true});
  const invoke=panel.invoke;
  const searches=[];
  panel.invoke=(name,args)=>{
   if(name==='search')searches.push(args);
   return invoke(name,args);
  };
  panel.nextPage();await panel.searchTask;
  assert.equal(panel.rows.length,100);
  assert.equal(changes.length,0);
  rows[55]={...rows[55],preview:'Updated'};
  await panel.refreshAfterSync();
  assert.deepEqual(searches.map(({offset,limit})=>[offset,limit]),[[50,50],[0,100]]);
  assert.equal(panel.list.firstElementChild,first);
  assert.equal(changes.length,0);
  assert.equal(panel.list.children[55].querySelector('.result-preview').textContent,'Updated');
  panel.nextPage();await panel.searchTask;
  assert.equal(panel.rows.length,105);
  assert.equal(changes.length,0);
  rows.push(Fixture.hit('added'));
  await panel.refreshAfterSync();
  assert.equal(panel.rows.length,106);
  assert.equal(panel.more,false);
  assert.equal(changes.length,0);
  panel.query.value='Title 0';
  const request=panel.search(++panel.sequence);
  assert.equal(observer.takeRecords().length,0);
  await request;
  assert.equal(panel.rows.length,1);
  assert.equal(panel.list.firstElementChild,first);
 }finally{f.dom.window.close();}
});

for(const loaded of [50,1050])test(`background sync keeps scroll and refreshes only ${loaded} loaded rows out of 10,000`,async()=>{
 const rows=Array.from({length:10000},(_,i)=>Fixture.hit(String(i).padStart(5,'0')));
 const f=await Fixture.launcher(rows);
 try{
  const {panel,callbacks,document,press,calls}=f;
  for(let offset=50;offset<loaded;offset+=50){panel.nextPage();await panel.searchTask;}
  const invoke=panel.invoke;
  const searches=[];
  panel.invoke=(name,args)=>{
   if(name==='search')searches.push([args.offset,args.limit]);
   return invoke(name,args);
  };
  panel.list.scrollTop=550;
  panel.list.firstElementChild.scrollIntoView=()=>{panel.list.scrollTop=99999;};
  rows.push({...rows.shift(),title:'Zulu',revision:3});
  for(let i=0;i<2;i++){
   await callbacks['background-sync']();
   assert.deepEqual(searches.splice(0),loaded===50?[[0,50]]:[[0,1000],[1000,50]]);
   assert.equal(panel.list.scrollTop,550);
   assert.equal(panel.list.children.length,loaded);
   assert.equal(panel.rows[0].id,rows[0].id);
   assert.equal(panel.list.querySelector('[aria-selected=true]'),null);
   assert.equal(document.querySelector('#copy').disabled,true);
  }
  press('Enter');await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls.some(call=>call.name==='insert'),false);
  press('ArrowDown');
  assert.equal(document.querySelector('#copy').disabled,false);
  Object.defineProperties(panel.list,{clientHeight:{value:200},scrollHeight:{value:900}});
  panel.list.scrollTop=650;
  panel.list.dispatchEvent(new f.dom.window.Event('scroll'));await panel.searchTask;
  assert.deepEqual(searches,[[loaded,50]]);
  assert.equal(panel.rows.length,loaded+50);
 }finally{f.dom.window.close();}
});

test('shorter previews during sync clamp the scroll position without fetching another page',async()=>{
 const rows=Array.from({length:100},(_,i)=>Fixture.hit(String(i)));
 const f=await Fixture.launcher(rows);
 try{
  const {panel,callbacks,dom}=f;
  const {list}=panel;
  let top=700;
  Object.defineProperties(list,{
   clientHeight:{value:200},scrollHeight:{value:750},
   scrollTop:{get:()=>top,set:value=>{top=Math.min(value,550);}}
  });
  rows.splice(0,50,...rows.slice(0,50).map(row=>({...row,preview:'Short'})));
  await callbacks['background-sync']();
  assert.equal(list.scrollTop,550);
  list.dispatchEvent(new dom.window.Event('scroll'));await panel.searchTask;
  assert.equal(panel.rows.length,50);
  list.dispatchEvent(new dom.window.WheelEvent('wheel',{deltaY:10}));await panel.searchTask;
  assert.equal(panel.rows.length,100);
 }finally{f.dom.window.close();}
});

test('overlapping pages update the existing row and use the raw offset for the next page',async()=>{
 const rows=Array.from({length:101},(_,i)=>Fixture.hit(String(i)));
 const f=await Fixture.launcher(rows);
 try{
  const {panel}=f;
  const original=panel.list.lastElementChild;
  rows[49]={...rows[49],preview:'Changed'};
  rows.unshift(Fixture.hit('new'));
  panel.select(49);await panel.searchTask;
  assert.equal(panel.rows.length,99);
  assert.equal(panel.list.children[49],original);
  assert.equal(original.querySelector('.result-preview').textContent,'Changed');
  assert.equal(original.getAttribute('aria-selected'),'true');
  panel.nextPage();await panel.searchTask;
  assert.deepEqual(Array.from(panel.rows,row=>row.id),rows.slice(1).map(row=>row.id));
 }finally{f.dom.window.close();}
});

test('new ranked queries select the top hit instead of retaining the browse selection',async()=>{
 const f=await Fixture.launcher([Fixture.hit('aaa'),Fixture.hit('abc')]);
 try{
  f.panel.list.scrollTop=54;
  const invoke=f.panel.invoke;
  f.panel.invoke=(name,args)=>name==='search'?Promise.resolve([Fixture.hit('abc'),Fixture.hit('aaa')]):invoke(name,args);
  f.panel.query.value='abc';f.panel.query.dispatchEvent(new f.dom.window.Event('input'));
  f.press('Enter');await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.calls.find(call=>call.name==='insert').args.hit.id,'abc');
  assert.equal(f.panel.list.scrollTop,0);
 }finally{f.dom.window.close();}
});

test('Enter never checks a hidden editor result while the next search is pending',async()=>{
 const f=await Fixture.launcher([Fixture.hit('aaa'),Fixture.hit('abc')]);
 try{
  f.document.querySelector('#new-list').click();await f.panel.searchTask;
  f.panel.query.value='abc';
  const pending=f.panel.search(++f.panel.sequence);
  f.press('Enter');await pending;
  assert.equal(f.panel.groups.draft.members.size,0);
  f.press('Enter');
  assert.deepEqual([...f.panel.groups.draft.members.values()].map(pair=>pair[1]),['abc']);
 }finally{f.dom.window.close();}
});

test('switching to Pinned before preferences arrive refreshes the visible list',async()=>{
 const f=await Fixture.launcher([Fixture.hit('one'),Fixture.hit('two')]);
 try{
  const invoke=f.panel.invoke;
  const delayed=Promise.withResolvers();
  f.panel.invoke=(name,args)=>name==='launcher_lists'?delayed.promise:invoke(name,args);
  const loading=f.panel.groups.load();
  f.press(']',{ctrlKey:true});await f.panel.searchTask;
  assert.equal(f.panel.rows.length,0);
  delayed.resolve({pins:[['one','two']],lists:[]});await loading;
  assert.equal(f.panel.rows[0].id,'two');assert.equal(f.panel.rows.length,1);
  assert.equal(f.document.querySelector('#pin-count').textContent,'1');
 }finally{f.dom.window.close();}
});

test('rapid pin clicks store each membership and keep the search focused',async()=>{
 const f=await Fixture.launcher([Fixture.hit('one'),Fixture.hit('two')]);
 try{
  const {panel,document}=f;
  const buttons=document.querySelectorAll('.result-pin');
  buttons[0].click();buttons[1].click();
  await panel.groups.writeTask;
  assert.equal(document.activeElement,panel.query);
  assert.equal(document.querySelector('#pin-count').textContent,'2');
  assert.deepEqual(Array.from(panel.groups.data.pins,item=>item[1]),['one','two']);
  assert.ok([...buttons].every(button=>!button.disabled&&button.getAttribute('aria-pressed')==='true'));
 }finally{f.dom.window.close();}
});

test('a delayed pin updates the current row after switching away and back',async()=>{
 const f=await Fixture.launcher([Fixture.hit('one')]);
 try{
  const {panel,document,press}=f;
  const invoke=panel.invoke;
  const delayed=Promise.withResolvers();
  panel.invoke=async(name,args)=>{
   if(name==='launcher_lists'&&args.value)await delayed.promise;
   return invoke(name,args);
  };
  const pin=document.querySelector('.result-pin');
  pin.click();
  press(']',{ctrlKey:true});await panel.searchTask;
  press('[',{ctrlKey:true});await panel.searchTask;
  const current=document.querySelector('.result-pin');
  assert.notEqual(current,pin);
  delayed.resolve();await panel.groups.writeTask;
  assert.equal(current.getAttribute('aria-pressed'),'true');
  current.click();await panel.groups.writeTask;
  assert.equal(document.querySelector('#pin-count').textContent,'0');
 }finally{f.dom.window.close();}
});

test('switching to All during an unpin refresh keeps the reused pin button current',async()=>{
 const f=await Fixture.launcher([Fixture.hit('one')]);
 try{
  const {panel,document,press}=f;
  const pin=document.querySelector('.result-pin');
  pin.click();await panel.groups.writeTask;
  press(']',{ctrlKey:true});await panel.searchTask;
  const pending=Promise.withResolvers();
  const invoke=panel.invoke;
  panel.invoke=(name,args)=>name==='search'&&args.members?pending.promise:invoke(name,args);
  pin.click();await panel.groups.writeTask;
  press('[',{ctrlKey:true});pending.resolve([]);await panel.searchTask;
  assert.equal(document.querySelector('.result-pin'),pin);
  assert.equal(pin.getAttribute('aria-pressed'),'false');
  pin.click();await panel.groups.writeTask;
  assert.equal(document.querySelector('#pin-count').textContent,'1');
 }finally{f.dom.window.close();}
});

test('saving locks the list name and membership, including results loaded during the write',async()=>{
 const f=await Fixture.launcher([Fixture.hit('one'),Fixture.hit('two')]);
 try{
  const {panel,document,press}=f;
  document.querySelector('#new-list').click();await panel.searchTask;
  panel.groups.name.value='Work';
  document.querySelector('.result-member').click();
  const delayed=Promise.withResolvers();
  const invoke=panel.invoke;
  panel.invoke=async(name,args)=>{
   if(name==='launcher_lists'&&args.value)await delayed.promise;
   return invoke(name,args);
  };
  const saving=panel.groups.save();
  assert.equal(panel.groups.name.disabled,true);
  assert.equal(document.querySelectorAll('.result-member')[1].disabled,true);
  panel.query.value='two';await panel.search(++panel.sequence);
  assert.equal(document.querySelector('.result-member').disabled,true);
  press('Enter');panel.list.firstElementChild.click();
  assert.equal(document.querySelector('#list-count').textContent,'1 selected');
  delayed.resolve();await saving;await panel.searchTask;
  assert.equal(panel.rows.length,1);assert.equal(panel.rows[0].id,'one');
  document.querySelector('#edit-list').click();await panel.searchTask;
  assert.equal(panel.groups.name.disabled,false);
  assert.equal(document.querySelector('.result-member').disabled,false);
 }finally{f.dom.window.close();}
});

test('failed pin and list writes preserve results and checked drafts',async()=>{
 const f=await Fixture.launcher([Fixture.hit('one')]);
 try{
  const {panel,document}=f;
  const invoke=panel.invoke;
  panel.invoke=async(name,args)=>{if(name==='launcher_lists'&&args.value)throw Error('Disk full');return invoke(name,args);};
  const pin=document.querySelector('.result-pin');
  await pin.onclick();
  assert.equal(pin.disabled,false);assert.equal(pin.getAttribute('aria-pressed'),'false');
  document.querySelector('#new-list').click();await panel.searchTask;
  panel.groups.name.value='Work';document.querySelector('.result-member').click();
  await panel.groups.save();
  assert.equal(panel.groups.draft.members.size,1);assert.equal(panel.groups.data.lists.length,0);
  assert.equal(document.querySelector('#save-list').disabled,false);
  assert.equal(panel.groups.name.disabled,false);
  assert.equal(document.querySelector('.result-member').disabled,false);
  document.querySelector('.result-member').click();
  assert.equal(panel.groups.draft.members.size,0);
  assert.equal(panel.lastStatus,'Disk full');
 }finally{f.dom.window.close();}
});

test('only a confirmed Omarchy title bar replaces the panel close button',async()=>{
 const f=await Fixture.create();
 try{
  const {panel,callbacks,dom}=f;
  const close=dom.window.document.querySelector('#close');
  const settings=dom.window.document.querySelector('#open-settings');
  const invoke=panel.invoke;
  let check=async()=>true;
  panel.invoke=(name,args)=>name==='panel_titlebar'?check():invoke(name,args);
  dom.window.clearTimeout(panel.titlebarTimer);
  let tick;
  dom.window.setTimeout=callback=>(tick=callback);
  await panel.open({generation:1,theme:{os:'linux'}});
  assert.equal(close.hidden,false);
  await tick();
  assert.equal(close.hidden,true);
  assert.equal(dom.window.getComputedStyle(settings).display!=='none',true);
  check=async()=>false;
  dom.window.dispatchEvent(new dom.window.Event('resize'));
  await tick();
  assert.equal(close.hidden,false);
  let finish;
  check=()=>new Promise(resolve=>{finish=resolve;});
  callbacks['panel-placed']({payload:1});
  const previous=tick();
  await panel.open({generation:2,theme:{os:'linux'}});
  finish(true);await previous;
  assert.equal(close.hidden,false);
  check=async()=>{throw new Error('Compositor unavailable');};
  await tick();
  assert.equal(close.hidden,false);
  close.click();
  assert.equal(f.calls.at(-1).name,'dismiss');
 }finally{f.dom.window.close();}
});

test('native AI uses one input and never exposes remote authoring or provider controls',async()=>{
 const f=await Fixture.create();try{
  const document=f.dom.window.document;
  assert.equal(document.querySelectorAll('input[type="search"]').length,1);
  assert.equal(document.querySelector('#ai-create,#ai-edit,[data-ai-search],[data-ai-controls]'),null);
  assert.ok(document.querySelector('#native-model'));
  assert.equal(f.calls.some(call=>['ai_request','ai_web','ai_inventory'].includes(call.name)),false);
 }finally{f.dom.window.close();}
});

test('combined search updates retain matching nodes, selection, focus and scroll and reject stale replies',async()=>{
 const f=await Fixture.create();try{
  f.panel.aiStatus={model:'small'};f.panel.query.value='describe a reply';f.panel.rows=[Fixture.hit('one'),Fixture.hit('two')];f.panel.index=1;f.panel.render();f.panel.query.focus();f.panel.list.scrollTop=25;
  const node=f.panel.list.children[1];const sequence=f.panel.sequence;let finish;f.panel.invoke=async(name,args)=>{if(name==='search')return new Promise(resolve=>{finish=resolve;});throw Error('No section loader or unrelated command allowed');};
  const task=f.panel.search(sequence,true);finish([Fixture.hit('two'),Fixture.hit('three')]);await task;
  assert.equal(f.panel.rows[f.panel.index].id,'two');assert.equal(f.panel.list.children[0],node);assert.equal(f.dom.window.document.activeElement,f.panel.query);assert.equal(f.panel.list.scrollTop,25);
  const stale=f.panel.search(sequence);f.panel.sequence++;finish([Fixture.hit('stale')]);await stale;assert.equal(f.panel.rows[0].id,'two');
 }finally{f.dom.window.close();}
});

test('search runs immediately, coalesces typing and publishes only the latest list',async()=>{
 const f=await Fixture.create();try{
  f.panel.query.value='first';const task=f.panel.search(f.panel.sequence);assert.equal(f.pending.length,1);assert.equal(f.dom.window.document.querySelector('#hint').textContent,'Searching…');
  f.panel.query.value='second';f.panel.query.dispatchEvent(new f.dom.window.Event('input'));f.panel.query.value='latest';f.panel.query.dispatchEvent(new f.dom.window.Event('input'));assert.equal(f.pending.length,1);
  f.pending[0].resolve([Fixture.hit('stale')]);await new Promise(resolve=>setTimeout(resolve,0));assert.equal(f.pending.length,2);assert.equal(f.pending[1].query,'latest');assert.equal(f.panel.rows.length,0);
  f.pending[1].resolve([Fixture.hit('latest')]);await task;assert.equal(f.panel.rows[0].id,'latest');assert.equal(f.panel.searching,false);assert.equal(f.calls.some(call=>call.args?.request?.op==='search'),false);assert.equal(f.calls.filter(call=>call.name==='search'&&call.args.query).length,2);
 }finally{f.dom.window.close();}
});

test('cancelled model consent starts no download',async()=>{
 const f=await Fixture.create();try{
  f.dom.window.Swal.fire=async()=>({isConfirmed:false});await f.panel.modelAction('download',f.dom.window.document.querySelector('#native-enable'));assert.equal(f.calls.some(call=>call.args?.request?.op==='download'),false);
 }finally{f.dom.window.close();}
});

test('native AI polls only while Advanced settings are visible',async()=>{
 const f=await Fixture.create();try{
  let polls=0;
  f.panel.refreshAi=()=>{polls++;};
  const tick=f.timers.get(1000);
  await f.panel.settings(true);f.panel.settingsPage('advanced');tick();assert.equal(polls,1);
  await f.panel.settings(false);tick();assert.equal(polls,1);
  await f.panel.settings(true);tick();assert.equal(polls,2);
  f.panel.cancel();tick();assert.equal(polls,2);
 }finally{f.dom.window.close();}
});

test('delayed settings initialization preserves edited controls and initializes untouched controls',async()=>{
 const f=await Fixture.create();try{
  const {panel}=f;
  const document=f.dom.window.document;
  const settings=Promise.withResolvers();
  const started=Promise.withResolvers();
  const original=panel.invoke;
  panel.invoke=(name,args)=>{if(name==='initialize'){started.resolve();return settings.promise;}return original(name,args);};
  const opening=panel.settings(true);await started.promise;
  const shortcut=document.querySelector('#shortcut');
  shortcut.value='Alt+Shift+Space';shortcut.dispatchEvent(new f.dom.window.Event('input'));
  settings.resolve({config:{shortcut:'Ctrl+Shift+Space',launch_at_login:true},theme:{os:'linux'}});await opening;
  assert.equal(shortcut.value,'Alt+Shift+Space');
  assert.equal(document.querySelector('#autostart').checked,true);
 }finally{f.dom.window.close();}
});

test('macOS focus refreshes permissions without resetting unsaved settings',async()=>{
 const f=await Fixture.create();try{
  const {panel}=f;
  const document=f.dom.window.document;
  await panel.open({settings:true,theme:{os:'macos'}});
  const shortcut=document.querySelector('#shortcut');
  const autostart=document.querySelector('#autostart');
  shortcut.value='Alt+Space';autostart.checked=true;
  const original=panel.invoke;
  panel.invoke=(name,args)=>name==='initialize'?Promise.resolve({config:{shortcut:'Ctrl+Shift+Space',launch_at_login:false},accessibility:true,notifications:true}):original(name,args);
  f.dom.window.dispatchEvent(new f.dom.window.Event('focus'));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(shortcut.value,'Alt+Space');assert.equal(autostart.checked,true);
  assert.equal(document.querySelector('#accessibility-state').textContent,'Approved');
  assert.equal(document.querySelector('#notifications-state').textContent,'Enabled');
 }finally{f.dom.window.close();}
});

test('AI checkbox and model rows update in place without reloading settings',async()=>{
 const f=await Fixture.create();try{
  const document=f.dom.window.document;const checkbox=document.querySelector('#native-ai-enabled');const card=document.querySelector('#native-ai-card');const row=document.querySelector('#native-model').firstElementChild;
  const status={enabled:false,model:null,models:[{id:'small',name:'Small',bytes:1000000,installed:true,downloaded:0}],download:null};
  f.panel.aiStatus=status;f.panel.modelInfo();assert.equal(card.hidden,true);assert.equal(checkbox.checked,false);
  const requests=[];let finish;
  f.panel.invoke=async(name,args)=>{assert.equal(name,'native_ai');requests.push(args.request);if(args.request.op==='status')return status;return new Promise(resolve=>{finish=()=>{status.enabled=args.request.op==='enable';status.model=status.enabled?'small':null;resolve();};});};
  f.panel.render=()=>{throw Error('No whole-view rendering');};f.panel.settings=()=>{throw Error('No settings reload');};
  checkbox.checked=true;const pending=f.panel.modelAction('enable',checkbox);assert.equal(card.hidden,false);assert.equal(checkbox.disabled,true);
  await f.panel.refreshAi();assert.equal(checkbox.checked,true);assert.equal(checkbox.disabled,true);
  await f.panel.modelAction('enable',checkbox);assert.equal(requests.filter(request=>request.op==='enable').length,1);
  finish();await pending;assert.equal(checkbox.checked,true);assert.equal(checkbox.disabled,false);assert.equal(document.querySelector('#native-download-area').hidden,true);assert.equal(row.querySelector('.native-model-downloaded').hidden,false);
  checkbox.checked=false;const disabling=f.panel.modelAction('disable',checkbox);finish();await disabling;assert.equal(card.hidden,true);
  assert.equal(document.querySelector('#native-ai-card'),card);assert.equal(document.querySelector('#native-model').firstElementChild,row);
  assert.equal(document.querySelector('#native-remove,#native-disable'),null);
  status.enabled=true;status.models[0].installed=false;f.panel.modelInfo();assert.equal(row.querySelector('.native-model-downloaded').hidden,true);assert.equal(card.hidden,false);assert.equal(document.querySelector('#native-enable').textContent,'Download 0.00 GB Model');assert.equal(document.querySelector('#native-enable').hidden,false);
  assert.equal(f.dom.window.getComputedStyle(document.querySelector('#settings-advanced')).overflowY,'auto');
 }finally{f.dom.window.close();}
});

test('Advanced cards retain controls and save through the existing settings form',async()=>{
 const f=await Fixture.create();try{
  await f.panel.settings(true);const document=f.dom.window.document;const form=document.querySelector('#settings-form');const keyboard=document.querySelector('#keyboard');const shortcut=document.querySelector('#shortcut');
  assert.equal(document.querySelector('#native-model').closest('.settings-page').id,'settings-advanced');assert.equal(keyboard.closest('.settings-page').id,'settings-advanced');
  assert.equal(document.querySelector('#ai-settings-card h2').textContent,'AI options');assert.equal(document.querySelector('#keyboard-card h2').textContent,'Miscellaneous');assert.equal(document.querySelector('#shortcut-help').previousElementSibling,shortcut);
  assert.equal(document.querySelector('#settings-sync [data-about-url="\u0023statistics"]'),null);
  f.panel.render=()=>{throw Error('Settings tab switches and saves must retain existing views');};document.querySelector('[data-settings-tab="advanced"]').click();
  assert.equal(document.querySelector('#settings-advanced').hidden,false);assert.equal(document.querySelector('#settings-general').hidden,true);assert.equal(document.querySelector('#keyboard'),keyboard);
  const save=document.querySelector('#keyboard-card button[type="submit"]');assert.equal(save.form,form);save.click();await new Promise(resolve=>setTimeout(resolve,0));
  assert.ok(f.calls.some(call=>call.name==='save_settings'));assert.equal(document.querySelector('#settings-form'),form);assert.equal(document.querySelector('#shortcut'),shortcut);assert.equal(document.querySelector('#settings-advanced').hidden,false);
 }finally{f.dom.window.close();}
});

test('keyboard selection saves any device and preserves the settings form and search results',async()=>{
 const f=await Fixture.create();try{
  const config={shortcut:'Ctrl+Shift+Semicolon',launch_at_login:false,keyboard:'Composite device'};
  f.panel.rows=[Fixture.hit('one')];f.panel.configure({config,theme:{os:'linux'},keyboards:['Laptop device','Composite device']});
  const select=f.dom.window.document.querySelector('#keyboard');const form=f.dom.window.document.querySelector('#settings-form');const result=f.panel.list.firstElementChild;
  const selected=select.selectedOptions[0];assert.equal(select.value,'Composite device');assert.equal(f.dom.window.document.querySelector('#keyboard-setting').hidden,false);
  f.panel.configureKeyboard({config,theme:{os:'linux'},keyboards:['Composite device','Another device']});assert.equal(select.selectedOptions[0],selected);assert.equal(f.panel.list.firstElementChild,result);
  select.value='Another device';f.panel.render=()=>{throw Error('No surrounding view render allowed');};form.dispatchEvent(new f.dom.window.Event('submit',{cancelable:true}));await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(f.calls.find(call=>call.name==='save_settings').args.config.keyboard,'Another device');assert.equal(f.dom.window.document.querySelector('#settings-form'),form);assert.equal(f.panel.list.firstElementChild,result);
  f.panel.configureKeyboard({config,theme:{os:'macos'},keyboards:[]});assert.equal(f.dom.window.document.querySelector('#keyboard-setting').hidden,true);assert.equal(select.value,'Composite device');
 }finally{f.dom.window.close();}
});

test('search has no magnifier, reserved left icon space or title bar shortcut badge',async()=>{
 const f=await Fixture.create();try{
  const {document,getComputedStyle}=f.dom.window;assert.equal(document.querySelector('.search-icon,.shortcut-key'),null);f.panel.query.value='meeting';f.panel.query.focus();f.panel.render();assert.equal(document.querySelector('#clear-search').hidden,false);assert.ok(Math.abs(parseFloat(getComputedStyle(f.panel.query).paddingLeft)-parseFloat(getComputedStyle(document.documentElement).fontSize)*0.85)<0.01);document.querySelector('#clear-search').click();assert.equal(document.querySelector('.search-icon'),null);assert.equal(document.activeElement,f.panel.query);
 }finally{f.dom.window.close();}
});

test('search results have no abbreviation editor and Clear keeps focus',async()=>{
 const f=await Fixture.create();try{
  f.panel.rows=[{...Fixture.hit('one'),can_personal:true}];f.panel.query.value='meeting';f.panel.render();assert.equal(f.dom.window.document.querySelector('.result-personal,#personal-view'),null);assert.equal(f.dom.window.document.querySelector('.result-library').tagName,'SPAN');f.dom.window.document.querySelector('#clear-search').click();assert.equal(f.panel.query.value,'');assert.equal(f.dom.window.document.activeElement,f.panel.query);await f.panel.searchTask;assert.equal(f.panel.rows.length,0);
 }finally{f.dom.window.close();}
});
test('Enter activates the focused search button',async()=>{
 const f=await Fixture.create();try{
  const {document,KeyboardEvent}=f.dom.window;
  f.panel.query.value='match';f.panel.rows=[Fixture.hit('match')];f.panel.render();
  for(const id of ['copy','clear-search']){
   const button=document.getElementById(id);
   button.focus();assert.equal(document.activeElement,button);
   assert.equal(button.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true})),true);
   // jsdom leaves key activation to the test after an uncancelled event.
   button.click();await new Promise(resolve=>setTimeout(resolve,0));
  }
  assert.equal(f.calls.filter(call=>call.name==='copy_snippet').length,1);
  assert.equal(f.calls.some(call=>call.name==='insert'),false);
  assert.equal(f.panel.query.value,'');assert.equal(document.activeElement,f.panel.query);
 }finally{f.dom.window.close();}
});
test('IME Enter and Escape pass through before ordinary panel shortcuts resume',async()=>{
 const f=await Fixture.create();try{
  const {KeyboardEvent}=f.dom.window;
  f.panel.query.value='match';f.panel.rows=[Fixture.hit('match')];f.panel.render();f.panel.query.focus();
  const press=(key,options)=>f.panel.query.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true,...options}));
  for(const key of ['Enter','Escape']){
   assert.equal(press(key,{isComposing:true}),true);
   assert.equal(press(key,{keyCode:229}),true);
  }
  assert.equal(f.calls.some(call=>['prepare_template','dismiss'].includes(call.name)),false);
  assert.equal(press('Enter'),false);
  await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(f.calls.find(call=>call.name==='insert').args.hit.id,'match');
  assert.equal(press('Escape'),false);
  assert.ok(f.calls.some(call=>call.name==='dismiss'));
 }finally{f.dom.window.close();}
});
test('stale search cannot insert an old result; Enter waits for current query',async()=>{
 const f=await Fixture.create();try {
  f.panel.query.value='old';const old=f.panel.search(0);f.pending[0].resolve([Fixture.hit('old')]);await old;
  f.panel.query.value='new';f.panel.query.dispatchEvent(new f.dom.window.Event('input'));
  assert.equal(f.panel.list.inert,true);assert.equal(f.dom.window.document.querySelector('#hint').textContent,'Searching…');
  f.panel.insert();await new Promise(resolve=>setTimeout(resolve,0));
  assert.ok(!f.calls.some(call=>call.name==='insert'));
  const request=f.pending.find(item=>item.query==='new');request.resolve([Fixture.hit('new')]);
  await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(f.calls.find(call=>call.name==='insert').args.hit.id,'new');
  assert.equal(f.dom.window.document.querySelector('.result-preview').textContent,'<b>literal</b>\n\tCode');
  assert.equal(f.dom.window.document.querySelector('.result-preview b'),null);
 }finally{f.dom.window.close();}
});
test('late responses are ignored; keyboard selection, Copy and Escape use explicit commands',async()=>{
 const f=await Fixture.create();try{
  f.panel.query.value='old';const old=f.panel.search(0);f.panel.query.value='new';f.panel.sequence=1;const next=f.panel.search(1);
  assert.equal(f.pending.length,1);f.pending[0].resolve([Fixture.hit('stale')]);await new Promise(resolve=>setTimeout(resolve,0));
  f.pending[1].resolve([Fixture.hit('one'),Fixture.hit('two')]);await next;await old;assert.equal(f.panel.rows[0].id,'one');
  f.dom.window.document.dispatchEvent(new f.dom.window.KeyboardEvent('keydown',{key:'ArrowDown'}));
  f.dom.window.document.querySelector('#copy').click();await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(f.calls.find(call=>call.name==='copy_snippet').args.hit.id,'two');
  f.dom.window.document.dispatchEvent(new f.dom.window.KeyboardEvent('keydown',{key:'Escape'}));
  assert.ok(f.calls.some(call=>call.name==='dismiss'));
 }finally{f.dom.window.close();}
});

test('Ctrl+C and Super+C copy the highlighted result while search has focus',async()=>{
 const f=await Fixture.create();try{
  f.panel.query.value='query';const search=f.panel.search(f.panel.sequence);f.pending[0].resolve([Fixture.hit('one'),Fixture.hit('two')]);await search;
  f.panel.query.focus();
  f.dom.window.document.dispatchEvent(new f.dom.window.KeyboardEvent('keydown',{key:'ArrowDown'}));
  for(const modifier of [{ctrlKey:true},{metaKey:true}]){
   const event=new f.dom.window.KeyboardEvent('keydown',{key:'c',bubbles:true,cancelable:true,...modifier});
   f.panel.query.dispatchEvent(event);await new Promise(resolve=>setTimeout(resolve,0));
   assert.equal(event.defaultPrevented,true);
  }
  assert.deepEqual(f.calls.filter(call=>call.name==='copy_snippet').map(call=>call.args.hit.id),['two','two']);
  assert.equal(f.panel.index,1);
  assert.equal(f.panel.query,f.dom.window.document.activeElement);
  assert.ok(!f.calls.some(call=>call.name==='insert'));
 }finally{f.dom.window.close();}
});

test('copy waits for the current search and ignores empty or stale results',async()=>{
 const f=await Fixture.create();try{
  f.panel.query.value='old';const old=f.panel.search(f.panel.sequence);
  f.panel.query.value='new';f.panel.query.dispatchEvent(new f.dom.window.Event('input'));
  const copy=new f.dom.window.KeyboardEvent('keydown',{key:'c',ctrlKey:true,bubbles:true,cancelable:true});
  f.panel.query.dispatchEvent(copy);
  assert.equal(copy.defaultPrevented,true);
  f.pending.find(item=>item.query==='old').resolve([Fixture.hit('old')]);await new Promise(resolve=>setTimeout(resolve,0));
  const current=f.pending.find(item=>item.query==='new');
  assert.ok(current);
  current.resolve([Fixture.hit('new')]);await new Promise(resolve=>setTimeout(resolve,0));
  await old;
  assert.deepEqual(f.calls.filter(call=>call.name==='copy_snippet').map(call=>call.args.hit.id),['new']);
  f.panel.query.value='missing';f.panel.query.dispatchEvent(new f.dom.window.Event('input'));
  f.panel.query.dispatchEvent(new f.dom.window.KeyboardEvent('keydown',{key:'c',metaKey:true,bubbles:true,cancelable:true}));
  f.pending.find(item=>item.query==='missing').resolve([]);await new Promise(resolve=>setTimeout(resolve,0));
  assert.deepEqual(f.calls.filter(call=>call.name==='copy_snippet').map(call=>call.args.hit.id),['new']);
  assert.equal(f.panel.rows.length,0);
 }finally{f.dom.window.close();}
});

test('one result click inserts the clicked snippet',async()=>{
 const f=await Fixture.create();try{
  f.panel.query.value='query';const search=f.panel.search(f.panel.sequence);f.pending[0].resolve([Fixture.hit('one'),Fixture.hit('two')]);await search;
  f.panel.list.children[1].click();await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(f.calls.find(call=>call.name==='insert').args.hit.id,'two');
 }finally{f.dom.window.close();}
});

test('settings mode reaches native focus policy from tray and Back',async()=>{
 const f=await Fixture.create();try{
  await f.panel.settings(true);
  assert.equal(f.calls.filter(call=>call.name==='set_settings_view').at(-1).args.enabled,true);
  assert.equal(f.dom.window.document.querySelector('#settings-view').hidden,false);
  await f.panel.settings(false);
  assert.equal(f.calls.filter(call=>call.name==='set_settings_view').at(-1).args.enabled,false);
  await f.panel.open({settings:true,theme:{os:'linux'}});
  assert.equal(f.calls.filter(call=>call.name==='set_settings_view').at(-1).args.enabled,true);
 }finally{f.dom.window.close();}
});

test('About settings show product details and open only the selected external links',async()=>{
 const f=await Fixture.create();try{
  await f.panel.settings(true);f.dom.window.document.querySelector('[data-settings-tab="about"]').click();
  assert.equal(f.dom.window.document.querySelector('#settings-general').hidden,true);
  assert.equal(f.dom.window.document.querySelector('#settings-sync').hidden,true);
  assert.equal(f.dom.window.document.querySelector('#settings-about').hidden,false);
  assert.equal(f.dom.window.document.querySelector('.about-logo').getAttribute('src'),'typerelay-logo.svg');
  assert.equal(f.dom.window.document.querySelector('#app-version').textContent,'Version 1.2.0');
  assert.match(f.dom.window.document.querySelector('.about-products-title').textContent,/If you like TypeRelay, check out:/);
  const urls=[...f.dom.window.document.querySelectorAll('[data-about-url]')].map(button=>button.dataset.aboutUrl);
  assert.deepEqual(urls,['https://feedback.typerelay.com','https://docs.typerelay.com','https://typerelay.com','mailto:hi@typerelay.com','https://razuna.com','https://streamient.com','https://managani.com','https://helpmonks.com','https://mailtwine.com']);
  for(const button of f.dom.window.document.querySelectorAll('[data-about-url]')){button.click();await new Promise(resolve=>setTimeout(resolve,0));}
  assert.deepEqual(f.calls.filter(call=>call.name==='open_web_app'&&call.args?.url).map(call=>call.args.url),urls);
 }finally{f.dom.window.close();}
});

test('missing insertion target hint stays out of search and settings',async()=>{
 const f=await Fixture.create();try{
	await f.panel.open({settings:false,theme:{os:'windows'},status:'Choose another application first'});
	assert.equal((f.panel.lastStatus||''),'');
	await f.panel.open({settings:true,theme:{os:'windows'},status:'Choose another app first'});
	assert.equal((f.panel.lastStatus||''),'');
	f.panel.invoke=async(name)=>name==='initialize'?{config:{shortcut:'Ctrl+Shift+Semicolon',launch_at_login:false},theme:{os:'macos'},settings:true,accessibility:true,input_monitoring:true,status:'Choose an application to insert into'}:null;
	f.dom.window.document.body.dataset.os='macos';f.dom.window.dispatchEvent(new f.dom.window.Event('focus'));await new Promise(resolve=>setTimeout(resolve,0));
	assert.equal((f.panel.lastStatus||''),'');
 }finally{f.dom.window.close();}
});

test('empty desktop offers sync, web app and TUI with the production server default',async()=>{
 const f=await Fixture.create();try{
	const value={settings:false,theme:{os:'linux'},config:{shortcut:'Ctrl+Shift+Semicolon',launch_at_login:false},accessibility:true,input_monitoring:true,empty:true};f.panel.configure(value);await f.panel.open(value);
	assert.equal(f.dom.window.document.querySelector('#empty-state').hidden,false);
	assert.match(f.dom.window.document.querySelector('#empty-state').textContent,/no snippets yet/);
	assert.equal(f.dom.window.document.querySelector('#hint').hidden,true);
	assert.equal(f.dom.window.document.querySelector('[data-region=us]').textContent,'Sign-in to US');
	f.dom.window.document.querySelector('#empty-web').click();await new Promise(resolve=>setTimeout(resolve,0));f.dom.window.document.querySelector('#empty-tui').click();await new Promise(resolve=>setTimeout(resolve,0));
	assert.ok(f.calls.some(call=>call.name==='open_web_app'));
	assert.ok(f.calls.some(call=>call.name==='open_tui'));
	f.dom.window.document.querySelector('#empty-sync').click();await new Promise(resolve=>setTimeout(resolve,0));
	assert.equal(f.dom.window.document.body.dataset.view,'settings');
	assert.equal(f.dom.window.document.querySelector('#settings-sync').hidden,false);
	f.panel.configure({...value,empty:false});assert.equal(f.dom.window.document.querySelector('#empty-state').hidden,true);
 }finally{f.dom.window.close();}
});

test('macOS settings expose missing permissions and bundled TUI actions',async()=>{
 const f=await Fixture.create();try{
	await f.panel.open({settings:true,theme:{os:'macos'},config:{shortcut:'Ctrl+Shift+Semicolon',launch_at_login:false},accessibility:false,input_monitoring:false});
  f.dom.window.document.querySelector('#open-accessibility').click();await new Promise(resolve=>setTimeout(resolve,0));
  f.dom.window.document.querySelector('#open-input-monitoring').click();await new Promise(resolve=>setTimeout(resolve,0));
  f.dom.window.document.querySelector('#open-tui').click();await new Promise(resolve=>setTimeout(resolve,0));
  assert.ok(f.calls.some(call=>call.name==='open_accessibility_settings'));
  assert.ok(f.calls.some(call=>call.name==='open_input_monitoring_settings'));
  assert.ok(f.calls.some(call=>call.name==='open_tui'));
	assert.equal(f.dom.window.document.querySelector('#accessibility-state').textContent,'Required');
	assert.equal(f.dom.window.document.querySelector('#input-monitoring-state').textContent,'Required');
	assert.equal(f.dom.window.document.querySelector('#accessibility-card').hidden,false);
	assert.equal(f.dom.window.document.querySelector('#input-monitoring-card').hidden,false);
	assert.ok(f.dom.window.document.querySelector('#input-monitoring-card').compareDocumentPosition(f.dom.window.document.querySelector('#accessibility-card'))&f.dom.window.Node.DOCUMENT_POSITION_FOLLOWING);
	assert.equal(f.dom.window.document.body.dataset.os,'macos');
	assert.equal(f.dom.window.document.body.dataset.view,'settings');
	f.dom.window.document.querySelector('[data-settings-tab="sync"]').click();
	assert.equal(f.dom.window.document.querySelector('#settings-general').hidden,true);
	assert.equal(f.dom.window.document.querySelector('#settings-sync').hidden,false);
	assert.equal(f.dom.window.document.querySelector('#connect-form').closest('.settings-page').id,'settings-sync');
 }finally{f.dom.window.close();}
});

test('Windows hides macOS-only settings actions',async()=>{
 const f=await Fixture.create();try{
	await f.panel.open({settings:true,theme:{os:'windows'},config:{shortcut:'Ctrl+Shift+Semicolon',launch_at_login:false},accessibility:false,input_monitoring:false});
	assert.equal(f.dom.window.getComputedStyle(f.dom.window.document.querySelector('#tui-card').parentElement).display,'none');
	await f.panel.open({settings:true,theme:{os:'macos'},config:{shortcut:'Ctrl+Shift+Semicolon',launch_at_login:false},accessibility:false,input_monitoring:false});
	assert.equal(f.dom.window.getComputedStyle(f.dom.window.document.querySelector('#tui-card').parentElement).display,'block');
 }finally{f.dom.window.close();}
});

test('returning from macOS settings identifies the remaining missing permission',async()=>{
 const f=await Fixture.create();try{
	await f.panel.open({settings:true,theme:{os:'macos'},config:{shortcut:'Ctrl+Shift+Semicolon',launch_at_login:false},accessibility:false,input_monitoring:false,status:'TypeRelay needs Input Monitoring, then Accessibility. Open Settings to allow both.'});
	f.panel.invoke=async(name)=>name==='initialize'?{config:{shortcut:'Ctrl+Shift+Semicolon',launch_at_login:false},theme:{os:'macos'},settings:true,accessibility:true,input_monitoring:false,status:'TypeRelay needs Input Monitoring. Open Settings to allow it.'}:null;
	f.dom.window.dispatchEvent(new f.dom.window.Event('focus'));await new Promise(resolve=>setTimeout(resolve,0));
	assert.equal(f.dom.window.document.querySelector('#accessibility-card').hidden,false);
	assert.equal(f.dom.window.document.querySelector('#accessibility-state').textContent,'Approved');
	assert.equal(f.dom.window.document.querySelector('#open-accessibility').hidden,true);
	assert.equal(f.dom.window.document.querySelector('#input-monitoring-card').hidden,false);
	assert.match((f.panel.lastStatus||''),/needs Input Monitoring/);
	f.panel.invoke=async(name)=>name==='initialize'?{config:{shortcut:'Ctrl+Shift+Semicolon',launch_at_login:false},theme:{os:'macos'},settings:true,accessibility:true,input_monitoring:true,status:''}:null;
	f.dom.window.dispatchEvent(new f.dom.window.Event('focus'));await new Promise(resolve=>setTimeout(resolve,0));
	assert.equal(f.dom.window.document.querySelector('#input-monitoring-card').hidden,false);
	assert.equal(f.dom.window.document.querySelector('#input-monitoring-state').textContent,'Approved');
	assert.equal(f.dom.window.document.querySelector('#open-input-monitoring').hidden,true);
	assert.equal((f.panel.lastStatus||''),'');
 }finally{f.dom.window.close();}
});

test('returning from macOS Privacy settings refreshes permissions without a relaunch',async()=>{
 const f=await Fixture.create();try{
	await f.panel.open({settings:false,theme:{os:'macos'},config:{shortcut:'Ctrl+Shift+Semicolon',launch_at_login:false},accessibility:false,input_monitoring:false,status:'TypeRelay needs Input Monitoring, then Accessibility. Open Settings to allow both.'});
	f.panel.invoke=async(name)=>name==='initialize'?{config:{shortcut:'Ctrl+Shift+Semicolon',launch_at_login:false},theme:{os:'macos'},settings:false,accessibility:true,input_monitoring:true,status:''}:null;
	f.dom.window.dispatchEvent(new f.dom.window.Event('focus'));await new Promise(resolve=>setTimeout(resolve,0));
	assert.equal(f.dom.window.document.body.dataset.view,'search');
	assert.equal(f.dom.window.document.querySelector('#accessibility-card').hidden,false);
	assert.equal(f.dom.window.document.querySelector('#accessibility-state').textContent,'Approved');
	assert.equal(f.dom.window.document.querySelector('#input-monitoring-card').hidden,false);
	assert.equal(f.dom.window.document.querySelector('#input-monitoring-state').textContent,'Approved');
	assert.equal((f.panel.lastStatus||''),'');
 }finally{f.dom.window.close();}
});

test('template fields wait for confirmation, retain literal answers and clear on cancellation',async()=>{
 const f=await Fixture.create();try{
  const original=f.panel.invoke;
  f.panel.invoke=async(name,args={})=>name==='prepare_template'?{fields:['name'],enter_actions:1,template:{text:'Hi {{name}}{{key:enter}}',variables:{name:{label:'Name',default:'',required:true,multiline:false}}},steps:[{kind:'text',text:'Hi '+(args.values?.name||'[Name]')},{kind:'enter'}]}:original(name,args);
  await f.panel.start(Fixture.hit('template'),'insert');
  assert.ok(!f.calls.some(call=>call.name==='insert'));
  const input=f.dom.window.document.querySelector('[data-answer]');input.value='{{key:enter}}';
  await f.panel.previewFill();assert.ok(f.dom.window.document.querySelector('#fill-preview').textContent.includes('{{key:enter}}'));
  await f.panel.commit();assert.equal(f.calls.find(call=>call.name==='insert').args.values.name,'{{key:enter}}');
  await f.panel.start(Fixture.hit('template'),'insert');f.panel.cancel();assert.equal(f.dom.window.document.querySelectorAll('[data-answer]').length,0);
 }finally{f.dom.window.close();}
});

test('manual sync relies on notifications without adding panel status',async()=>{
 const f=await Fixture.create();try{
  f.panel.connection('connected');
  f.panel.lastStatus='';
  await f.dom.window.document.querySelector('#sync').onclick();
  assert.ok(f.calls.some(call=>call.name==='sync_now'));
  assert.equal((f.panel.lastStatus||''),'');
  assert.ok(!f.calls.some(call=>call.name==='dismiss'));
 }finally{f.dom.window.close();}
});

for(const os of ['macos','windows','linux'])test(`${os} native sync events update only the initiating button`,async()=>{
 const f=await Fixture.create();try{
  f.dom.window.document.body.dataset.os=os;
  f.panel.connection('connected');
  const button=f.dom.window.document.querySelector('#sync');
  const server=f.dom.window.document.querySelector('#server');server.value='https://example.test';f.panel.query.focus();
  const before=f.calls.length;
  f.callbacks['sync-notice']({payload:{message:'Starting to sync…',running:true,visible:true}});
  assert.equal(button.disabled,true);assert.equal(button.textContent,'Syncing…');
  for(const [message,icon] of [['Sync successful','success'],['Sync completed — some changes need attention.','warning'],['Sync failed. Check your connection.','error']]){
   f.callbacks['sync-notice']({payload:{message,running:false,visible:true}});
   assert.equal(button.disabled,false);assert.equal(button.textContent,'Sync now');
  }
  assert.ok(f.calls.slice(before).every(call=>['libraries','conflicts','recovery','launcher_lists','search'].includes(call.name)));assert.equal(server.value,'https://example.test');assert.equal(f.dom.window.document.activeElement,f.panel.query);
  f.callbacks['sync-notice']({payload:{message:'Sync successful',running:false,visible:false}});
 }finally{f.dom.window.close();}
});

test('Sync settings retain synced libraries and reconcile only changed rows after sync',async()=>{
 const f=await Fixture.create();try{
  await f.panel.settings(true);f.panel.settingsPage('sync');
  let rows=[{id:'remote',name:'mysnippets.yml',synced:true,snippets:67},{id:'local',name:'test',synced:false,snippets:2}];
  const original=f.panel.invoke;f.panel.invoke=async(name,args)=>name==='libraries'?structuredClone(rows):original(name,args);
  await f.panel.refreshLibraries();
  const container=f.dom.window.document.querySelector('#local-libraries');const remote=container.children[0];const local=container.children[1];
  assert.equal(remote.querySelector('.library-name').textContent,'mysnippets.yml (67)');assert.equal(remote.querySelector('.library-sync-state').textContent,'Synced');assert.equal(remote.querySelector('input').disabled,true);
  const checkbox=local.querySelector('input');checkbox.checked=true;checkbox.focus();
  const before=f.calls.length;rows[0].snippets=68;
  await f.callbacks['sync-notice']({payload:{running:false}});
  assert.equal(container.children[0],remote);assert.equal(container.children[1],local);assert.equal(remote.querySelector('.library-name').textContent,'mysnippets.yml (68)');assert.equal(checkbox.checked,true);assert.equal(f.dom.window.document.activeElement,checkbox);assert.equal(f.calls.length,before+2);assert.equal(f.calls.at(-1).name,'recovery');
  rows[1].synced=true;await f.panel.refreshLibraries();assert.equal(checkbox.checked,false);assert.equal(checkbox.disabled,true);assert.equal(local.querySelector('.library-sync-state').textContent,'Synced');
  const pending=[];f.panel.invoke=async()=>new Promise(resolve=>pending.push(resolve));
  const stale=f.panel.refreshLibraries();const fresh=f.panel.refreshLibraries();pending[1]([rows[1]]);await fresh;pending[0](rows);await stale;
  assert.equal(container.children.length,1);assert.equal(container.children[0],local);
 }finally{f.dom.window.close();}
});

test('rejected merge refreshes the source version for another review',async()=>{
 const f=await Fixture.create();try{
  const rows=[{id:'source',version:'4:0',name:'Recovered',synced:false,snippets:5,can_merge:true}];
  const original=f.panel.invoke;
  f.panel.invoke=async(name,args)=>{
   if(name==='libraries')return structuredClone(rows);
   if(name==='merge_destinations')return [{id:'target',version:'3:0',name:'Notes',snippets:2}];
   if(name==='merge_library'){rows[0].version='5:0';rows[0].snippets++;throw Error('Library changed');}
   return original(name,args);
  };
  f.dom.window.Swal.fire=async()=>({isConfirmed:true});
  await f.panel.refreshLibraries();
  const node=f.dom.window.document.querySelector('#local-libraries [data-id="source"]');
  const button=node.querySelector('.library-merge-submit');
  await f.panel.openMerge(node);
  await assert.rejects(f.panel.mergeLibrary(node,button),/Library changed/);
  assert.equal(node._library.version,'5:0');
  assert.equal(button.disabled,false);
  assert.match(node.querySelector('.library-name').textContent,/6/);
 }finally{f.dom.window.close();}
});

for(const os of ['macos','windows','linux'])test(`${os} library merge uses a Pug selector and updates only affected rows`,async()=>{
 const f=await Fixture.create();try{
	 f.dom.window.document.body.dataset.os=os;let rows=[{id:'source',version:'4:0',name:'Recovered',synced:false,snippets:5,can_merge:true,merge_pending:false},{id:'destination',version:'9:1',name:'My snippets',synced:true,snippets:77,can_merge:true,merge_pending:false}];const original=f.panel.invoke;f.panel.invoke=async(name,args)=>{if(name==='libraries')return structuredClone(rows);if(name==='merge_destinations')return[{id:'destination',version:'9:1',name:'My snippets',synced:true,shared:true,snippets:77}];if(name==='merge_library'){f.calls.push({name,args});rows=[{...rows[1],snippets:82}];return{queued:true};}return original(name,args);};let confirmation;f.dom.window.Swal.fire=async options=>{confirmation=options;rows[0].version='5:0';await f.panel.refreshLibraries();return{isConfirmed:true};};
	 await f.panel.refreshLibraries();const container=f.dom.window.document.querySelector('#local-libraries');const source=container.querySelector('[data-id="source"]');const destination=container.querySelector('[data-id="destination"]');source.querySelector('.library-merge').click();await new Promise(resolve=>setTimeout(resolve,0));assert.equal(source.querySelector('.library-merge-form').hidden,false);assert.match(source.querySelector('option').textContent,/My snippets · Shared · 77 snippets · Synced/);const selector=source.querySelector('.library-merge-destination');assert.equal(selector.closest('form'),null);selector.dispatchEvent(new f.dom.window.KeyboardEvent('keydown',{key:'Enter',bubbles:true}));assert.ok(!f.calls.some(call=>call.name==='enroll'));
	 await f.panel.mergeLibrary(source,source.querySelector('.library-merge-submit'));const call=f.calls.findLast(call=>call.name==='merge_library');assert.deepEqual(JSON.parse(JSON.stringify(call.args)),{source:'source',destination:'destination',sourceVersion:'4:0',destinationVersion:'9:1'});assert.match(confirmation.text,/Destination sharing applies/);assert.equal(container.querySelector('[data-id="source"]'),null);assert.equal(container.querySelector('[data-id="destination"]'),destination);assert.match(destination.querySelector('.library-name').textContent,/82/);assert.ok(!f.calls.some(call=>call.name==='dismiss'));
 }finally{f.dom.window.close();}
});

test('merge pending disables source mutation and remains visible',async()=>{
 const f=await Fixture.create();try{const original=f.panel.invoke;f.panel.invoke=async(name,args)=>name==='libraries'?[{id:'source',version:'4:0',name:'Recovered',synced:false,snippets:5,can_merge:false,merge_pending:true}]:original(name,args);await f.panel.refreshLibraries();const row=f.dom.window.document.querySelector('[data-id="source"]');assert.equal(row.querySelector('.library-sync-state').textContent,'Merge pending');assert.equal(row.querySelector('input').disabled,true);assert.equal(row.querySelector('.library-merge').hidden,true);}finally{f.dom.window.close();}
});

for(const os of ['macos','windows','linux'])test(`${os} search gear opens native settings focus mode`,async()=>{
 const f=await Fixture.create();try{
  f.dom.window.document.body.dataset.os=os;await f.panel.settings(false);
  const button=f.dom.window.document.querySelector('#open-settings');assert.notEqual(f.dom.window.getComputedStyle(button).display,'none');assert.equal(button.getAttribute('aria-label'),'Open settings');
  button.click();await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(f.dom.window.document.querySelector('#settings-view').hidden,false);assert.equal(f.dom.window.document.querySelector('#search-view').hidden,true);assert.equal(f.calls.filter(call=>call.name==='set_settings_view').at(-1).args.enabled,true);
  assert.equal(f.dom.window.getComputedStyle(button).display,'none');
  await f.panel.settings(false);assert.notEqual(f.dom.window.getComputedStyle(button).display,'none');
 }finally{f.dom.window.close();}
});

test('library sync without a selection runs normally and retains the current tab and rows',async()=>{
 const f=await Fixture.create();try{
  await f.panel.settings(true);f.panel.settingsPage('sync');f.panel.connection('connected');
  const original=f.panel.invoke;f.panel.invoke=async(name,args)=>name==='libraries'?[{id:'remote',name:'Synced',synced:true,snippets:2},{id:'local',name:'Local',synced:false,snippets:1}]:original(name,args);await f.panel.refreshLibraries();
  const document=f.dom.window.document;const container=document.querySelector('#local-libraries');const remote=container.children[0];const local=container.children[1];const button=document.querySelector('#sync');container.scrollTop=30;button.focus();
  f.panel.settings=()=>{throw Error('No settings reload allowed');};f.panel.render=()=>{throw Error('No surrounding render allowed');};const before=f.calls.length;
  await button.onclick();await f.callbacks['sync-notice']({payload:{running:false}});
  assert.equal(f.calls.slice(before).filter(call=>call.name==='sync_now').length,1);assert.ok(!f.calls.slice(before).some(call=>['enroll','initialize','set_settings_view'].includes(call.name)));
  assert.equal(document.querySelector('#settings-sync').hidden,false);assert.equal(container.children[0],remote);assert.equal(container.children[1],local);assert.equal(container.scrollTop,30);assert.equal(document.activeElement,button);
  assert.equal(button.textContent,'Sync now');assert.equal(button.closest('#enroll-form').id,'enroll-form');assert.equal(button.closest('#local-libraries'),null);assert.equal(document.querySelector('#connect-form #sync'),null);assert.equal(document.querySelector('#upload-selected'),null);
 }finally{f.dom.window.close();}
});

test('library sync enrolls only selected local libraries and updates their existing rows',async()=>{
 const f=await Fixture.create();try{
  await f.panel.settings(true);f.panel.settingsPage('sync');f.panel.connection('connected');let rows=[{id:'remote',name:'Synced',synced:true,snippets:2},{id:'local',name:'Local',synced:false,snippets:1},{id:'other',name:'Other',synced:false,snippets:3}];let enrolled;
  const original=f.panel.invoke;f.panel.invoke=async(name,args)=>{if(name==='libraries')return structuredClone(rows);if(name==='enroll'){f.calls.push({name,args});return new Promise(resolve=>{enrolled=()=>{rows[1].synced=true;resolve();};});}return original(name,args);};await f.panel.refreshLibraries();
  const document=f.dom.window.document;const container=document.querySelector('#local-libraries');const nodes=[...container.children];const input=nodes[1].querySelector('input');input.checked=true;container.scrollTop=30;const button=document.querySelector('#sync');button.focus();
  f.panel.settings=()=>{throw Error('No settings reload allowed');};f.panel.render=()=>{throw Error('No surrounding render allowed');};const before=f.calls.length;const request=button.onclick();
  assert.equal(button.disabled,true);assert.equal(button.textContent,'Syncing…');await f.callbacks['sync-notice']({payload:{running:false}});assert.equal(button.disabled,true);
  enrolled();await request;
  const calls=f.calls.slice(before);assert.deepEqual(JSON.parse(JSON.stringify(calls.find(call=>call.name==='enroll').args)),{ids:['local']});assert.equal(calls.filter(call=>call.name==='sync_now').length,1);assert.ok(!calls.some(call=>['initialize','set_settings_view'].includes(call.name)));
  assert.deepEqual([...container.children],nodes);assert.equal(nodes[1].querySelector('.library-sync-state').textContent,'Synced');assert.equal(input.checked,false);assert.equal(input.disabled,true);assert.equal(nodes[2].querySelector('.library-sync-state').textContent,'Local only');assert.equal(container.scrollTop,30);assert.equal(document.activeElement,button);assert.equal(button.disabled,false);
 }finally{f.dom.window.close();}
});

test('retry after partial enrollment submits only libraries still local',async()=>{
 const f=await Fixture.create();try{
  f.panel.connection('connected');
  const rows=['one','two'].map(id=>({id,name:id,synced:false,snippets:1}));
  const attempts=[];
  const original=f.panel.invoke;
  f.panel.invoke=async(name,args)=>{
   if(name==='libraries')return structuredClone(rows);
   if(name==='enroll'){
    attempts.push([...args.ids]);
    if(attempts.length===1){rows[0].synced=true;throw Error('Second library unavailable');}
    rows[1].synced=true;
    return;
   }
   return original(name,args);
  };
  await f.panel.refreshLibraries();
  const document=f.dom.window.document;
  const [first,second]=document.querySelectorAll('#local-libraries input');
  first.checked=second.checked=true;
  const button=document.querySelector('#sync');
  await button.onclick();
  assert.equal(first.disabled,true);assert.equal(first.checked,false);
  assert.equal(second.disabled,false);assert.equal(second.checked,true);
  assert.equal(f.calls.findLast(call=>call.name==='notify').args.message,'Second library unavailable');
  assert.equal(button.disabled,false);
  await button.onclick();
  assert.deepEqual(attempts,[['one','two'],['two']]);
  assert.equal(second.disabled,true);
  assert.equal(f.calls.filter(call=>call.name==='sync_now').length,1);
 }finally{f.dom.window.close();}
});

test('failed library enrollment preserves the selection and restores the sync control',async()=>{
 const f=await Fixture.create();try{
  f.panel.connection('connected');const original=f.panel.invoke;f.panel.invoke=async(name,args)=>{if(name==='libraries')return[{id:'local',name:'Local',synced:false,snippets:1}];if(name==='enroll')throw Error('Upload failed');return original(name,args);};await f.panel.refreshLibraries();
  const container=f.dom.window.document.querySelector('#local-libraries');const row=container.firstElementChild;const input=row.querySelector('input');input.checked=true;container.scrollTop=30;const button=f.dom.window.document.querySelector('#sync');
  await button.onclick();assert.equal(container.firstElementChild,row);assert.equal(input.checked,true);assert.equal(container.scrollTop,30);assert.equal(button.disabled,false);assert.equal(button.textContent,'Sync now');assert.ok(!f.calls.some(call=>call.name==='sync_now'));assert.equal(f.calls.findLast(call=>call.name==='notify').args.message,'Upload failed');
  f.panel.connection('disconnected');await f.callbacks['sync-notice']({payload:{running:false}});assert.equal(button.disabled,true);
 }finally{f.dom.window.close();}
});

test('native statuses deduplicate snapshots while explicit repeated errors remain visible',async()=>{
 const f=await Fixture.create();try{
  await f.panel.reportStatus('Permission required');await f.panel.reportStatus('Permission required');
  assert.equal(f.calls.filter(call=>call.name==='notify').length,1);
  await f.panel.action(async()=>{throw Error('Try again');});await f.panel.action(async()=>{throw Error('Try again');});
  assert.equal(f.calls.filter(call=>call.name==='notify'&&call.args.message==='Try again'&&call.args.error).length,2);
  await f.panel.notify('Settings saved');assert.equal(f.calls.filter(call=>call.name==='notify').at(-1).args.error,false);
 }finally{f.dom.window.close();}
});

test('notification transport failure does not recursively send more notifications',async()=>{
 const f=await Fixture.create();try{
  let attempts=0;f.dom.window.console.error=()=>{};f.panel.invoke=async name=>{if(name==='notify'){attempts++;throw Error('unavailable');}};
  await f.panel.action(async()=>{throw Error('Original error');});assert.equal(attempts,1);assert.equal(f.panel.busy,false);
 }finally{f.dom.window.close();}
});

test('notification settings show permission and remain reachable when enabled',async()=>{
 const f=await Fixture.create();try{
  const config={shortcut:'Ctrl+Shift+Semicolon',launch_at_login:false};
  const state=f.dom.window.document.querySelector('#notifications-state');
  const button=f.dom.window.document.querySelector('#open-notifications');
  f.panel.configure({config,notifications:false});assert.equal(state.textContent,'Disabled');assert.equal(button.hidden,false);
  button.click();await new Promise(resolve=>setTimeout(resolve,0));assert.ok(f.calls.some(call=>call.name==='open_notification_settings'));
  const invoke=f.panel.invoke;f.panel.invoke=async(name,args)=>name==='initialize'?{config,notifications:true,status:''}:invoke(name,args);
  await f.panel.refreshPermissions();assert.equal(state.textContent,'Enabled');assert.equal(button.hidden,false);
  f.panel.configure({config,notifications:null});assert.equal(state.textContent,'Unavailable');
 }finally{f.dom.window.close();}
});

test('connected clients disconnect through the URL label row without reloading settings',async()=>{
 const f=await Fixture.create();try{
  await f.panel.settings(true);f.panel.settingsPage('sync');
  f.panel.configure({config:{shortcut:'Ctrl+Shift+Semicolon',launch_at_login:false},connected:true,accessibility:false,input_monitoring:false});
  const document=f.dom.window.document;const button=document.querySelector('#disconnect');assert.equal(button.hidden,false);assert.equal(button.disabled,false);assert.equal(document.querySelector('#login-actions .connect-heading').textContent,'Connect to...');assert.equal(document.querySelector('#connection-status').hidden,true);assert.equal(document.querySelector('#connection-status').textContent,'');
  assert.equal(document.querySelector('#authenticate').parentElement,document.querySelector('#server').parentElement);f.panel.settings=()=>{throw Error('No settings reload allowed');};f.panel.render=()=>{throw Error('No surrounding render allowed');};const before=f.calls.length;
  await button.onclick();
  assert.ok(f.calls.some(call=>call.name==='disconnect'));
  assert.equal((f.panel.lastStatus||''),'Disconnected');
  assert.ok(!f.calls.slice(before).some(call=>['dismiss','initialize','set_settings_view'].includes(call.name)));assert.equal(document.querySelector('#settings-sync').hidden,false);assert.equal(document.querySelector('#sync').disabled,true);assert.equal(document.querySelector('[data-region=us]').disabled,false);assert.equal(button.hidden,true);
  f.panel.connection('authenticating');assert.equal(button.hidden,true);f.panel.connection('connected','Connected');assert.equal(button.hidden,false);assert.equal(document.querySelector('#connection-status').hidden,true);
 }finally{f.dom.window.close();}
});

test('authentication handoff does not reopen settings over the browser',async()=>{
 const f=await Fixture.create();try{
  const before=f.calls.filter(call=>call.name==='set_settings_view').length;
  f.dom.window.document.querySelector('#connect-form').requestSubmit();await new Promise(resolve=>setTimeout(resolve,0));
  assert.ok(f.calls.some(call=>call.name==='connect'));
  assert.equal(f.calls.filter(call=>call.name==='set_settings_view').length,before);
  assert.equal((f.panel.lastStatus||''),'Connected');
 }finally{f.dom.window.close();}
});

for(const os of ['macos','windows','linux'])test(`${os} authentication stays visible and can be cancelled for retry`,async()=>{
 const f=await Fixture.create();try{
	  f.dom.window.document.body.dataset.os=os;await f.panel.settings(true);f.panel.settingsPage('sync');let fail;const original=f.panel.invoke;f.panel.invoke=async(name,args)=>name==='connect'?new Promise((_,reject)=>{fail=reject;}):original(name,args);
  const form=f.dom.window.document.querySelector('#connect-form');form.requestSubmit();await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(f.dom.window.document.querySelector('#settings-view').hidden,false);assert.equal(f.dom.window.document.querySelector('#cancel-connect').hidden,false);assert.match(f.dom.window.document.querySelector('#connection-status').textContent,/any browser/);
	  form.querySelector('#cancel-connect').click();await new Promise(resolve=>setTimeout(resolve,0));assert.ok(f.calls.some(call=>call.name==='cancel_connect'));assert.match(f.dom.window.document.querySelector('#connection-status').textContent,/Cancelling/);assert.equal(f.dom.window.document.querySelector('#cancel-connect').disabled,true);
	  fail(Error('Authentication cancelled'));await new Promise(resolve=>setTimeout(resolve,0));assert.equal(f.dom.window.document.querySelector('#authenticate').textContent,'Login');assert.equal(f.dom.window.document.querySelector('#authenticate').disabled,false);
 }finally{f.dom.window.close();}
});

test('desktop conflict review renders both records and submits an edited merge incrementally',async()=>{
 const f=await Fixture.create();try{
  let rows=[{_id:'conflict-one',library:'library-one',base_revision:6,library_name:'My snippets',base:{trigger:'same',title:'Base',content:{version:1,type:'plain_text',text:'Base'}},local:{trigger:'same',title:'Local',content:{version:1,type:'plain_text',text:'Local'}},server:{trigger:'same',title:'Server',content:{version:1,type:'plain_text',text:'Server'}}}];
  const original=f.panel.invoke;f.panel.invoke=async(name,args)=>{if(name==='conflicts')return structuredClone(rows);if(name==='resolve_conflict'){f.calls.push({name,args});rows=[];return 'Conflict resolved. Sync again to refresh local data.';}return original(name,args);};
  await f.panel.refreshConflicts();const section=f.dom.window.document.querySelector('#conflict-section');assert.equal(section.hidden,false);const row=section.querySelector('[data-id="conflict-one"]');row.querySelector('.conflict-open').click();assert.match(row.querySelector('.conflict-local').textContent,/Local/);assert.match(row.querySelector('.conflict-server').textContent,/Server/);
  row.querySelector('.conflict-body').value='Merged';
  rows[0].library='library-two';rows[0].base_revision=7;await f.panel.refreshConflicts();row.querySelector('.conflict-open').click();
  assert.equal(row.querySelector('.conflict-body').value,'Merged');
  await f.panel.resolveConflict(row,row.querySelector('.conflict-form button[type="submit"]'));
  assert.match(f.calls.findLast(call=>call.name==='notify').args.message,/Conflict resolved.*Sync again/);
  const call=f.calls.findLast(call=>call.name==='resolve_conflict');assert.equal(call.args.baseLibrary,'library-one');assert.equal(call.args.baseRevision,6);assert.equal(call.args.choice,'merged');assert.equal(call.args.value.content.text,'Merged');assert.equal(section.querySelector('[data-id="conflict-one"]'),null);assert.equal(section.hidden,true);
 }finally{f.dom.window.close();}
});

test('populated Sync settings keep separate scroll areas and the sync action outside the lists',async()=>{
 const f=await Fixture.create();try{
  const {document,getComputedStyle}=f.dom.window;
  await f.panel.settings(true);f.panel.settingsPage('sync');
  const records={
   libraries:Array.from({length:10},(_,i)=>({id:'library-'+i,name:'Library '+i,synced:true,snippets:1})),
   conflicts:[{_id:'conflict-one'}],
   recovery:Array.from({length:10},(_,i)=>({id:'recovered-'+i,data:null})),
  };
  const original=f.panel.invoke;f.panel.invoke=async(name,args)=>records[name]??original(name,args);
  await Promise.all([f.panel.refreshLibraries(),f.panel.refreshConflicts()]);
  const page=document.querySelector('#settings-sync');const sync=page.querySelector('#sync');
  assert.ok(sync);
  assert.equal(getComputedStyle(page).overflowY,'auto');
  assert.equal(getComputedStyle(page.querySelector('#sync-libraries-card')).minHeight,'min-content');
  for(const [id,count] of [['local-libraries',10],['sync-conflicts',1],['sync-recovery',10]]){
   const list=page.querySelector('#'+id);const style=getComputedStyle(list);
   assert.equal(list.children.length,count);
   assert.equal(list.closest('[hidden]'),null);
   assert.equal(getComputedStyle(list.parentElement).minHeight,'min-content');
   assert.equal(style.contain,'size');
   assert.equal(style.overflowY,'auto');
   assert.ok(parseFloat(style.minHeight)>0,id+' allows a visible scroll area');
   assert.ok(!list.contains(sync));
  }
 }finally{f.dom.window.close();}
});

test('desktop recovery list copies content and dismisses one item without reloading the section',async()=>{
 const f=await Fixture.create();try{
  const document=f.dom.window.document;let copied='';Object.defineProperty(f.dom.window.navigator,'clipboard',{value:{writeText:async text=>{copied=text;}}});
  const rows=[{id:'one',library:'library-one',library_name:'My snippets',reason:'Server 403: Edit permission is required',data:{id:'snippet-one',value:{trigger:'hello',title:'Hello',content:{version:1,type:'plain_text',text:'Hello there'}}}},{id:'two',library:'library-one',library_name:'My snippets',reason:'',data:null}];
  const original=f.panel.invoke;f.panel.invoke=async(name,args)=>{if(name==='recovery')return structuredClone(rows);if(name==='dismiss_recovery'){f.calls.push({name,args});return null;}return original(name,args);};
  await f.panel.refreshRecovery();const section=document.querySelector('#recovery-section');assert.equal(section.hidden,false);
  const one=section.querySelector('[data-id="one"]');const two=section.querySelector('[data-id="two"]');assert.equal(one.querySelector('.recovery-title').textContent,'My snippets · Hello');assert.match(one.querySelector('.recovery-reason').textContent,/403/);assert.equal(one.querySelector('.recovery-content').textContent,'Hello there');
  await f.panel.refreshRecovery();assert.equal(section.querySelector('[data-id="one"]'),one);
  one.querySelector('.recovery-copy').click();await new Promise(resolve=>setTimeout(resolve,0));assert.equal(copied,'Hello there');
  rows[0].data={record:rows[0].data.value,item:{value:{title:'Moved',content:{markdown:'Edited text'}}}};
  await f.panel.refreshRecovery();
  assert.equal(one.querySelector('.recovery-title').textContent,'My snippets · Moved');
  assert.equal(one.querySelector('.recovery-content').textContent,'Edited text');
  one.querySelector('.recovery-copy').click();await new Promise(resolve=>setTimeout(resolve,0));assert.equal(copied,'Edited text');
  one.querySelector('.recovery-dismiss').click();await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(f.calls.findLast(call=>call.name==='dismiss_recovery').args.id,'one');assert.equal(section.querySelector('[data-id="one"]'),null);assert.equal(section.querySelector('[data-id="two"]'),two);assert.match(document.querySelector('#recovery-count').textContent,/^1 rejected edit /);
 }finally{f.dom.window.close();}
});

test('notification navigation opens the dedicated suggestions panel and Escape dismisses it',async()=>{
 const f=await Fixture.create();try{
  const original=f.panel.invoke;f.panel.invoke=async(name,args)=>name==='suggestions'&&args.action==='list'?{epoch:1,settings:{enabled:true,notifications:true,threshold:2,retention_days:30,excluded_apps:[]},status:'Active',candidates:[],changes:[]}:original(name,args);
  f.panel.settings=()=>{throw Error('Notification must not open settings');};
  await f.panel.open({suggestions:true,settings:true,theme:{os:'linux',background:'#ffffff',foreground:'#000000',accent:'#123456'}});
  const document=f.dom.window.document;assert.equal(document.body.dataset.view,'suggestions');assert.equal(document.querySelector('#settings-view').hidden,true);assert.equal(document.querySelector('#search-view').hidden,true);assert.equal(document.querySelector('#suggestions-view').hidden,false);assert.equal(document.querySelector('#window-title').textContent,'Suggestions');
  const before=f.calls.length;document.querySelector('#suggestion-text').dispatchEvent(new f.dom.window.KeyboardEvent('keydown',{key:'Enter',bubbles:true}));assert.equal(f.calls.slice(before).some(call=>call.name==='insert'),false);
  document.dispatchEvent(new f.dom.window.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));assert.equal(f.calls.at(-1).name,'dismiss');
 }finally{f.dom.window.close();}
});


test('keyboard health changes update only the status node and preserve editing state',async()=>{
 const f=await Fixture.create();try{
  const document=f.dom.window.document;const view=document.querySelector('#settings-view');const query=f.panel.query;query.value='unsaved search';query.focus();const calls=f.calls.length;
  f.panel.open=f.panel.settings=f.panel.configure=()=>{throw Error('No whole-view loader allowed');};
  f.callbacks['input-health']({payload:{state:'degraded',message:'Keyboard permission missing',heartbeat_ms:100}});
  const node=document.querySelector('#input-health');assert.equal(node.textContent,'Keyboard permission missing');assert.equal(node.hidden,false);assert.equal(document.querySelector('#settings-view'),view);assert.equal(document.activeElement,query);assert.equal(query.value,'unsaved search');assert.equal(f.calls.length,calls);
  f.callbacks['input-health']({payload:{state:'ready',message:'',heartbeat_ms:200}});assert.equal(node.hidden,true);assert.equal(document.activeElement,query);
  f.callbacks['input-health']({payload:{state:'degraded',message:'Stale error',heartbeat_ms:150}});assert.equal(node.hidden,true);assert.equal(node.textContent,'');
 }finally{f.dom.window.close();}
});

for(const direct of [true,false])test(direct?'copy after an abbreviation prompt resumes cancelled browsing':'copy after sync during a fill refreshes snippets and pins',async()=>{
 const rows=[Fixture.hit('template'),Fixture.hit('removed')];
 const f=await Fixture.launcher(rows);
 try{
  const {panel,document,callbacks}=f;
  const invoke=panel.invoke;
  const pending=Promise.withResolvers();
  let synced=false;
  panel.invoke=async(name,args)=>{
   if(name==='prepare_template')return {fields:['name'],template:{variables:{name:{default:'Ada',label:'Name'}}},steps:[]};
   if(name==='search'&&direct&&!synced)return pending.promise;
   if(name==='launcher_lists'&&synced)return {pins:[['one','template']],lists:[]};
   return invoke(name,args);
  };
  if(direct){
   await panel.open({generation:2,prompt:rows[0],theme:{}});
   pending.resolve([...rows]);await panel.searchTask;
  }else{
   panel.query.value='Title';await panel.search(++panel.sequence);
   await panel.start(rows[0],'copy');
  }
  synced=true;rows.pop();
  await callbacks['background-sync']();
  assert.equal(document.querySelector('#fill-view').hidden,false);
  await panel.commit(panel.filling,'copy');await panel.searchTask;
  assert.equal(document.querySelector('#search-view').hidden,false);
  assert.equal(panel.list.getAttribute('aria-busy'),'false');
  assert.equal(panel.list.inert,false);
  assert.deepEqual(Array.from(panel.rows,row=>row.id),['template']);
  assert.equal(document.querySelector('.result-pin').getAttribute('aria-pressed'),'true');
  assert.equal(panel.query.value,direct?'':'Title');
  assert.equal(document.activeElement,panel.query);
 }finally{f.dom.window.close();}
});

for(const change of ['tab','query','round trip','pending query'])test(`copy respects navigation while the template opens (${change})`,async()=>{
 const rows=[Fixture.hit('Alpha'),Fixture.hit('Beta')];
 const f=await Fixture.launcher(rows,[{name:'Customers',members:[['one','Beta']]}]);
 try{
  const {panel,press,document,dom}=f;
  const invoke=panel.invoke;
  const delayed=Promise.withResolvers();
  const results=Promise.withResolvers();
  panel.invoke=async(name,args)=>{
   if(name==='prepare_template')return delayed.promise;
   if(name==='search'&&change==='pending query')await results.promise;
   return invoke(name,args);
  };
  const opening=panel.start(rows[0],'copy');
  if(change==='tab')press('[',{ctrlKey:true});
  else{panel.query.value='Beta';panel.query.dispatchEvent(new dom.window.Event('input'));}
  if(change!=='pending query')await panel.searchTask;
  if(change==='round trip'){
   panel.query.value='';panel.query.dispatchEvent(new dom.window.Event('input'));
   await panel.searchTask;panel.select(1);
  }
  delayed.resolve({fields:['name'],template:{variables:{name:{default:'Ada',label:'Name'}}},steps:[]});
  await opening;
  results.resolve();await panel.searchTask;
  await panel.commit();await panel.searchTask;
  assert.equal(panel.rows[panel.index],rows[1]);
  assert.equal(document.querySelector('#copy').disabled,false);
 }finally{f.dom.window.close();}
});

for(const prompted of [false,true])test(`fresh session selects the first snippet after sync cleared the previous selection (${prompted?'abbreviation prompt':'normal reopen'})`,async()=>{
 const rows=Array.from({length:52},(_,i)=>Fixture.hit(String(i)));
 const f=await Fixture.launcher(rows);
 try{
  const {panel,callbacks,document,press,calls}=f;
  rows.shift();
  await callbacks['background-sync']();
  assert.equal(panel.list.querySelector('[aria-selected=true]'),null);
  assert.equal(document.querySelector('#copy').disabled,true);
  callbacks['panel-dismissed']({payload:2});

  const initial=Promise.withResolvers();
  const invoke=panel.invoke;
  panel.invoke=async(name,args)=>{
   if(name==='search')await initial.promise;
   if(name==='prepare_template'&&args.hit===rows.at(-1))return {fields:['name'],template:{variables:{name:{default:'Ada',label:'Name'}}},steps:[]};
   return invoke(name,args);
  };
  await callbacks['panel-open']({payload:{generation:3,prompt:prompted?rows.at(-1):null,theme:{}}});
  initial.resolve();await panel.searchTask;
  if(prompted){
   await panel.commit(panel.filling,'copy');await panel.searchTask;
   assert.equal(calls.find(call=>call.name==='copy_snippet').args.hit,rows.at(-1));
  }
  assert.equal(panel.groups.tab,0);
  assert.equal(panel.rows.length,50);
  assert.equal(panel.rows[panel.index],rows[0]);
  assert.equal(panel.list.firstElementChild.getAttribute('aria-selected'),'true');
  assert.equal(document.querySelector('#copy').disabled,false);
  press('Enter');await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls.find(call=>call.name==='insert').args.hit,rows[0]);
 }finally{f.dom.window.close();}
});

test('copy reloads changed pin membership before restoring a selection past the first page',async()=>{
 const rows=Array.from({length:106},(_,i)=>Fixture.hit(String(i)));
 const f=await Fixture.launcher(rows);
 try{
  const {panel,press}=f;
  const pins=rows.map(row=>[row.library,row.id]);
  const invoke=panel.invoke;
  panel.invoke=async(name,args)=>{
   if(name==='launcher_lists')return {pins:[...pins],lists:[]};
   if(name==='prepare_template')return {fields:['name'],template:{variables:{name:{default:'Ada',label:'Name'}}},steps:[]};
   return invoke(name,args);
  };
  await panel.groups.load();
  press(']',{ctrlKey:true});await panel.searchTask;
  panel.nextPage();await panel.searchTask;panel.select(75);
  await panel.start(panel.rows[75],'copy');
  pins.pop();await panel.commit();await panel.searchTask;
  assert.equal(panel.groups.tab,1);
  assert.equal(panel.rows.length,100);
  assert.equal(panel.rows[panel.index].id,'75');
 }finally{f.dom.window.close();}
});

for(const boundary of [50,1000])for(const opening of [false,true])test(`copy and queued Enter follow a template past row ${boundary} when sync runs while the form is ${opening?'opening':'open'}`,async()=>{
 const rows=Array.from({length:boundary-1},(_,i)=>Fixture.hit(String(i)));
 const selected=rows.at(-1);
 const f=await Fixture.launcher(rows);
 try{
  const {panel,press,document,callbacks,calls}=f;
  for(let offset=50;offset<boundary;offset+=50){panel.nextPage();await panel.searchTask;}
  panel.select(rows.length-1);
  const invoke=panel.invoke;
  const preparing=Promise.withResolvers();
  const delayed=Promise.withResolvers();
  panel.invoke=async(name,args)=>{
   if(name==='prepare_template'&&args.hit.library===selected.library&&args.hit.id===selected.id){
    if(opening)await preparing.promise;
    return {fields:['name'],template:{variables:{name:{default:'Ada',label:'Name'}}},steps:[]};
   }
   if(name==='search'&&panel.searching)await delayed.promise;
   return invoke(name,args);
  };
  press('c',{ctrlKey:true});await new Promise(resolve=>setImmediate(resolve));
  assert.equal(panel.filling,opening?null:selected);
  rows[rows.length-1]={...selected};
  rows.unshift({...selected,library:'other'},Fixture.hit('new'));
  await callbacks['background-sync']();
  if(opening){
   assert.equal(panel.rows.length,boundary);
   assert.equal(panel.list.querySelector('[aria-selected=true]'),null);
   preparing.resolve();await new Promise(resolve=>setImmediate(resolve));
   assert.equal(panel.filling,selected);
  }
  document.querySelector('#fill-submit').click();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(panel.searching,true);
  const refresh=opening?callbacks['background-sync']():panel.searchTask;
  press('Enter');delayed.resolve();await refresh;await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls.find(call=>call.name==='copy_snippet').args.hit,selected);
  assert.equal(calls.some(call=>call.name==='insert'),false);
  assert.equal(panel.index,boundary);
  assert.equal(panel.rows[panel.index],rows[boundary]);
  assert.equal(panel.list.children[boundary].getAttribute('aria-selected'),'true');
  assert.equal(document.querySelector('#copy').disabled,false);
  assert.equal(panel.filling?.library,selected.library);
  assert.equal(panel.filling?.id,selected.id);
 }finally{f.dom.window.close();}
});

for(const [key,change] of [['Enter','removed'],['c','removed'],['Enter','revision'],['c','fingerprint']])test(`queued ${key==='c'?'Ctrl+C':key} stops when the copied template changes (${change})`,async()=>{
 const rows=[Fixture.hit('template'),{...Fixture.hit('template'),library:'other'},...Array.from({length:100},(_,i)=>Fixture.hit(String(i)))];
 const f=await Fixture.launcher(rows);
 try{
  const {panel,press,calls}=f;
  const invoke=panel.invoke;
  const delayed=Promise.withResolvers();
  panel.invoke=async(name,args)=>{
   if(name==='prepare_template'&&args.hit.library==='one'&&args.hit.id==='template')return {fields:['name'],template:{variables:{name:{default:'Ada',label:'Name'}}},steps:[]};
   if(name==='search')await delayed.promise;
   return invoke(name,args);
  };
  await panel.start(rows[0],'copy');
  await panel.commit();
  if(change==='removed')rows.shift();
  else rows[0]={...rows[0],[change]:change==='revision'?3:'changed'};
  press(key,{ctrlKey:key==='c'});delayed.resolve();await panel.searchTask;await new Promise(resolve=>setImmediate(resolve));
  assert.equal(panel.rows[0],rows[0]);
  assert.equal(panel.filling,null);
  assert.equal(panel.rows.length,50);
  assert.equal(panel.more,true);
  assert.deepEqual(calls.filter(call=>['insert','copy_snippet'].includes(call.name)).map(call=>call.args.hit.library),['one']);
 }finally{f.dom.window.close();}
});

test('Tab is shown in the ordered fill preview and reported when copy omits it',async()=>{
 const f=await Fixture.create();try{
  const original=f.panel.invoke;
  const notices=[];
  f.panel.notify=async message=>notices.push(message);
  f.panel.invoke=async(name,args={})=>{
   if(name==='prepare_template')return{fields:['name'],enter_actions:1,tab_actions:1,template:{variables:{name:{label:'Name',default:'Ada'}}},steps:[{kind:'tab'},{kind:'text',text:args.values?.name||'Ada'},{kind:'enter'}]};
   if(name==='copy_snippet')return{enter_actions:0,tab_actions:1};
   return original(name,args);
  };
  await f.panel.start(Fixture.hit('template'),'copy');
  const document=f.dom.window.document;
  assert.equal(document.querySelector('#fill-preview').textContent,'⇥ [Tab key]Ada⏎ [Enter key]');
  assert.equal(document.querySelector('#fill-actions').textContent,'Copy omits Enter and Tab key actions.');
  await f.panel.commit();
  assert.deepEqual(notices,['Copied text. Tab key actions were omitted.']);
 }finally{f.dom.window.close();}
});

for(const command of ['insert','copy_snippet','set_prompt_view'])test(`failed ${command} before showing a fill form still allows Enter and search`,async()=>{
 const f=await Fixture.create();try{
  const {panel}=f;
  const document=f.dom.window.document;
  const original=panel.invoke;
  const hit=Fixture.hit('first');
  panel.rows=[hit];panel.query.value='first';panel.query.focus();panel.render();
  const error=Error('Try again');
  panel.invoke=(name,args)=>{
   if(name===command)throw error;
   if(command==='set_prompt_view'&&name==='prepare_template')return {fields:['name']};
   return original(name,args);
  };
  await assert.rejects(panel.start(hit,command==='copy_snippet'?'copy':'insert'),error);
  assert.equal(panel.filling,null);
  assert.equal(document.querySelector('#fill-view').hidden,true);
  assert.equal(document.querySelector('#search-view').hidden,false);
  panel.invoke=original;
  panel.query.value='next';panel.query.dispatchEvent(new f.dom.window.Event('input'));
  f.pending[0].resolve([Fixture.hit('next')]);await panel.searchTask;
  panel.query.dispatchEvent(new f.dom.window.KeyboardEvent('keydown',{key:'Enter',bubbles:true}));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.calls.findLast(call=>call.name==='insert').args.hit.id,'next');
 }finally{f.dom.window.close();}
});

test('failed prompted insertion preserves the visible form and its answers',async()=>{
 const f=await Fixture.create();try{
  const document=f.dom.window.document;
  const original=f.panel.invoke;
  f.panel.invoke=(name,args)=>{
   if(name==='prepare_template')return {fields:['name'],template:{variables:{name:{label:'Name',default:'Ada'}}},steps:[]};
   if(name==='insert')throw Error('Try again');
   return original(name,args);
  };
  const hit=Fixture.hit('template');
  await f.panel.start(hit,'insert');
  const input=document.querySelector('#fill-name');input.value='Edited';
  await assert.rejects(f.panel.commit(),/Try again/);
  assert.equal(f.panel.filling,hit);
  assert.equal(document.querySelector('#fill-view').hidden,false);
  assert.equal(document.querySelector('#fill-name'),input);assert.equal(input.value,'Edited');
 }finally{f.dom.window.close();}
});

test('a stale fill preview failure leaves the latest preview and notifications alone',async()=>{
 const f=await Fixture.create();try{
  const document=f.dom.window.document;
  const original=f.panel.invoke;
  const failed=Promise.withResolvers();
  f.panel.invoke=(name,args)=>{
   if(name==='prepare_template'){
    if(args.values?.name==='Old')return failed.promise;
    return {fields:['name'],template:{variables:{name:{label:'Name',default:'Ada'}}},steps:[{kind:'text',text:args.values?.name||'Ada'}]};
   }
   return original(name,args);
  };
  await f.panel.start(Fixture.hit('template'),'insert');
  const input=document.querySelector('#fill-name');input.value='Old';
  const stale=f.panel.previewFill();
  input.value='New';await f.panel.previewFill();
  failed.reject(Error('Stale failure'));await stale;
  assert.equal(document.querySelector('#fill-preview').textContent,'New');
  assert.equal(f.calls.some(call=>call.name==='notify'&&call.args.message==='Stale failure'),false);
 }finally{f.dom.window.close();}
});

test('regional sign-in uses the chosen origin and restores saved custom origins', async () => {
 const f = await Fixture.create();
 try {
  const document = f.dom.window.document;
  const region = document.querySelector('[data-region=eu]');
  const custom = document.querySelector('#server');
  f.panel.serverRegion.set('https://custom.example');
  assert.equal(document.querySelector('.server-advanced').getAttribute('aria-expanded'), 'true');
  assert.equal(custom.value, 'https://custom.example');
  custom.value = 'invalid';
  assert.equal(custom.checkValidity(), false);
  region.click();
  assert.equal(custom.hidden, true);
  assert.equal(custom.disabled, true);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(f.calls.find(call => call.name === 'connect').args.url, 'https://app-eu.typerelay.com');
  assert.equal(region.disabled, true);
  assert.equal(document.querySelector('#login-actions').hidden, true);
  f.panel.connection('disconnected');
  document.querySelector('.server-advanced').click();
  assert.equal(custom.hidden, false);
  assert.equal(custom.disabled, false);
  assert.equal(custom.value, 'invalid');
 } finally { f.dom.window.close(); }
});

for (const mode of ['copy', 'insert']) test('cancel during preparation discards the pending ' + mode, async () => {
 const f = await Fixture.create();
 try {
  const original = f.panel.invoke;
  let finish;
  f.panel.invoke = (name, args) => name === 'prepare_template' ? new Promise(resolve => { finish = resolve; }) : original(name, args);
  const preparing = f.panel.start(Fixture.hit('cancelled'), mode);
  f.panel.cancel();
  finish({ fields: [] });
  await preparing;
  assert.equal(f.panel.filling, null);
  assert.equal(f.calls.some(call => ['copy_snippet', 'insert'].includes(call.name)), false);
 } finally { f.dom.window.close(); }
});

for (const mode of ['copy', 'insert']) test('native dismissal invalidates pending ' + mode + ' and reopening uses a new generation', async () => {
 const f = await Fixture.create();
 try {
  f.panel.generation=10; const original=f.panel.invoke; let finish;
  f.panel.invoke=(name,args)=>name==='prepare_template'?new Promise(resolve=>{finish=resolve;}):original(name,args);
  const pending=f.panel.start(Fixture.hit('first'),mode);
  f.callbacks['panel-dismissed']({payload:11});
  finish({fields:[]}); await pending;
  assert.equal(f.calls.some(call=>['copy_snippet','insert'].includes(call.name)),false);
  f.panel.invoke=original; f.panel.generation=12;
  await f.panel.start(Fixture.hit('second'),mode);
  assert.equal(f.calls.findLast(call=>call.name===(mode==='copy'?'copy_snippet':'insert')).args.generation,12);
  f.callbacks['panel-dismissed']({payload:11}); assert.equal(f.panel.generation,12);
 } finally { f.dom.window.close(); }
});

test('cancel during opening cannot start stale prompt and newer prompt is not blocked by old preparation', async () => {
 const f=await Fixture.create();
 try {
  const original=f.panel.invoke; let firstSettings; let firstPrepare;
  f.panel.invoke=(name,args)=>{if(name==='set_settings_view'&&!firstSettings)return new Promise(resolve=>{firstSettings=resolve;});return original(name,args);};
  const opening=f.panel.open({generation:1,theme:{},prompt:Fixture.hit('old')}); await new Promise(resolve=>setImmediate(resolve));
  f.panel.cancel(); firstSettings(); await opening;
  assert.equal(f.calls.some(call=>call.name==='prepare_template'),false);
  f.panel.invoke=(name,args)=>name==='prepare_template'&&args.hit.id==='old'?new Promise(resolve=>{firstPrepare=resolve;}):original(name,args);
  const old=f.panel.start(Fixture.hit('old'),'insert');
  await f.panel.open({generation:3,theme:{},prompt:Fixture.hit('new')});
  assert.equal(f.calls.some(call=>call.name==='insert'&&call.args.hit.id==='new'),true);
  firstPrepare({fields:[]});await old;
  assert.equal(f.calls.some(call=>call.name==='insert'&&call.args.hit.id==='old'),false);
 } finally { f.dom.window.close(); }
});

test('sync reruns the current query, removes revoked hits and preserves the selected row',async()=>{
 const f=await Fixture.create();try{
  const {panel,callbacks,pending}=f;
  panel.query.value='example';panel.query.focus();
  panel.rows=[Fixture.hit('revoked'),Fixture.hit('retained')];panel.index=1;panel.render();panel.list.scrollTop=14;
  const selected=panel.list.children[1];
  const refresh=callbacks['sync-notice']({payload:{running:false}});
  assert.equal(pending[0].query,'example');
  assert.equal(panel.list.style.visibility,'');
  pending[0].resolve([{...Fixture.hit('retained'),preview:'New content'},Fixture.hit('new')]);
  await refresh;
  assert.equal(panel.list.children[0],selected);
  assert.equal(panel.index,0);
  assert.equal(panel.list.scrollTop,14);
  assert.equal(f.dom.window.document.activeElement,panel.query);
  assert.equal(selected.querySelector('.result-preview').textContent,'New content');
  assert.equal(panel.list.querySelector('[data-key="one:revoked"]'),null);
  const second=callbacks['sync-notice']({payload:{running:false}});
  panel.query.value='replacement';panel.query.dispatchEvent(new f.dom.window.Event('input'));
  pending[1].resolve([Fixture.hit('stale')]);
  await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(pending[2].query,'replacement');
  pending[2].resolve([]);await second;
  assert.equal(panel.rows.length,0);
  assert.equal(panel.list.children.length,0);
 }finally{f.dom.window.close();}
});

test('refresh during a pending copy cannot substitute a different search result',async()=>{
 const f=await Fixture.create();try{
  const {panel,callbacks,pending,calls}=f;
  panel.query.value='example';panel.rows=[Fixture.hit('old')];panel.render();
  const refresh=callbacks['sync-notice']({payload:{running:false}});
  panel.copy();
  pending[0].resolve([Fixture.hit('different')]);
  await refresh;
  await new Promise(resolve=>setTimeout(resolve,0));
  assert.equal(calls.find(call=>call.name==='prepare_template').args.hit.id,'old');
  assert.equal(calls.find(call=>call.name==='copy_snippet').args.hit.id,'old');
 }finally{f.dom.window.close();}
});

test('copy, cancellation and failed exports keep image Recovery protected until the bundle is saved',async()=>{
 const f=await Fixture.create();try{
  const item={id:'recovered',has_images:true,preserved:false,data:{item:{value:{content:{markdown:'![Image](typerelay-asset:abc)',assets:['abc']}}}}};
  const {document,navigator}=f.dom.window;
  let copied;
  Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{copied=text;}}});
  const original=f.panel.invoke;
  const outcomes=[false,Error('Unable to write'),true];
  f.panel.invoke=async(name,args)=>{
   if(name==='recovery')return [structuredClone(item)];
   if(name==='export_recovery'){
    assert.equal(args.id,item.id);
    const result=outcomes.shift();
    if(result instanceof Error)throw result;
    return result;
   }
   return original(name,args);
  };
  await f.panel.refreshRecovery();
  const node=document.querySelector('#sync-recovery article');
  const dismiss=node.querySelector('.recovery-dismiss');
  const save=node.querySelector('.recovery-export');
  assert.equal(node.querySelector('.recovery-warning').hidden,false);
  assert.equal(dismiss.disabled,true);
  assert.equal(save.hidden,false);
  await node.querySelector('.recovery-copy').onclick();
  assert.equal(copied,item.data.item.value.content.markdown);
  assert.equal(dismiss.disabled,true);
  await save.onclick();assert.equal(dismiss.disabled,true);
  await save.onclick();assert.equal(dismiss.disabled,true);assert.equal(save.disabled,false);
  assert.equal(f.calls.some(call=>call.name==='dismiss_recovery'),false);
  await save.onclick();assert.equal(dismiss.disabled,false);
  item.preserved=true;
  await f.panel.refreshRecovery();assert.equal(dismiss.disabled,false);
  await dismiss.onclick();assert.equal(node.isConnected,false);
  assert.equal(f.calls.findLast(call=>call.name==='dismiss_recovery').args.id,item.id);
 }finally{f.dom.window.close();}
});

test('manual and background sync update blank search after the first and last snippet',async()=>{
 const f=await Fixture.create();try{
  const {panel,callbacks}=f;
  const empty=f.dom.window.document.querySelector('#empty-state');
  let snippets=0;
  const original=panel.invoke;
  panel.invoke=async(name,args)=>name==='libraries'?[{id:'mine',name:'Mine',snippets}]:original(name,args);
  panel.query.focus();
  await callbacks['sync-notice']({payload:{running:false}});
  assert.equal(empty.hidden,false);
  snippets=1;
  await callbacks['background-sync']();
  assert.equal(empty.hidden,true);
  snippets=0;
  await callbacks['background-sync']();
  assert.equal(empty.hidden,false);
  assert.equal(f.dom.window.document.activeElement,panel.query);
  assert.equal(f.pending.length,0);
 }finally{f.dom.window.close();}
});

test('background sync refreshes open results without ending an explicit sync',async()=>{
 const f=await Fixture.create();try{
  const {panel,callbacks,pending}=f;
  panel.connection('connected');
  panel.query.value='example';panel.rows=[Fixture.hit('old')];panel.render();panel.query.focus();
  callbacks['sync-notice']({payload:{running:true}});
  const refresh=callbacks['background-sync']();
  assert.equal(pending[0].query,'example');
  pending[0].resolve([]);await refresh;
  assert.equal(panel.rows.length,0);
  assert.equal(panel.syncRunning,true);
  assert.equal(f.dom.window.document.querySelector('#sync').disabled,true);
  assert.equal(f.dom.window.document.activeElement,panel.query);
 }finally{f.dom.window.close();}
});
