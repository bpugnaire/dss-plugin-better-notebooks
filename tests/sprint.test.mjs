import assert from 'node:assert/strict';
import { cellsFromDocument, documentFromNotebook } from '../webapps/better-notebooks/domain/notebook-document.js';
import { updateCell, cloneCells } from '../webapps/better-notebooks/domain/notebook-commands.js';
import { createKernelService } from '../webapps/better-notebooks/features/execution/kernel-service.js';
import { pythonExport } from '../webapps/better-notebooks/modules/notebook-export.js';
import { spawnSync } from 'node:child_process';

const cells = cellsFromDocument({cells:[
  {cell_type:'code',id:'native',source:'1+1',outputs:[{output_type:'stream',name:'stdout',text:'2'}],execution_count:1},
  {cell_type:'raw',id:'raw',source:'leave this alone'},
  {cell_type:'markdown',source:'# Notes'},
]});
const edited = updateCell(cells, cells[0].id, {source:'1+2'});
const doc = documentFromNotebook({cells:[...edited,...cloneCells([cells[0]])]});
assert.equal(doc.cells[0].metadata.betterNotebooks.execution.status, 'modified');
assert.deepEqual(doc.cells[0].outputs, []);
assert.equal(doc.cells[1].cell_type, 'raw');
assert.ok(!('outputs' in doc.cells[2]));
assert.equal(new Set(doc.cells.map(c=>c.id)).size,4);
assert.ok(doc.cells.every(c=>c.id));
const script = pythonExport([{type:'sql',source:'SELECT 1'}], 'warehouse');
assert.match(script,/SQLExecutor2/);
assert.equal(spawnSync('python3',['-c','import ast,sys; ast.parse(sys.stdin.read())'],{input:script}).status,0);

globalThis.WebSocket = class extends EventTarget {
  static OPEN = 1;
  readyState = 1;
  constructor(){super();queueMicrotask(()=>this.dispatchEvent(new Event('open')));}
  close(){this.readyState=3;this.dispatchEvent(new Event('close'));}
  send(raw){
    const {header,content} = JSON.parse(raw);
    const emit = (msg_type,data)=>this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({parent_header:header,header:{msg_type},content:data})}));
    if(header.msg_type==='kernel_info_request'){
      emit('kernel_info_reply',{}); emit('status',{execution_state:'idle'}); return;
    }
    if(content.code==='disconnect'){this.close();return;}
    if(content.code==='timeout')return;
    if(content.code==='early idle')emit('status',{execution_state:'idle'});
    emit('execute_reply',{status:content.silent?'ok':'error',execution_count:7,ename:'ValueError',evalue:'bad input'});
    if(content.code!=='early idle')emit('status',{execution_state:'idle'});
  }
};
const notebook={id:'n',name:'n'};
const service = createKernelService({dss:{runtimes:[]},projectContext:{key:'test'},flushDssSave:async()=>{},setKernelStatus:()=>{},activeNotebook:()=>notebook,jupyterClient:{request:async(path,options)=>options?.method==='POST'?{id:'sess',kernel:{id:'test',name:'python3'}}:[],socketUrl:()=>''}});
for (const code of ['early idle','error']) {
  const result=await service.execute(notebook,code);
  assert.equal(result.executionCount,7);
  assert.equal(result.outputs[0].ename,'ValueError');
}
await assert.rejects(service.execute(notebook,'disconnect'),/connection lost/i);
service.invalidate(notebook);
await assert.rejects(service.execute(notebook,'timeout',null,{timeout:10}),/timed out/);
service.invalidate(notebook);
console.log('Execution and persistence regressions passed.');

import { saveDraft, loadDraft, removeDraft, restoreDraft } from '../webapps/better-notebooks/recovery-drafts.js';
import { createNotebookState, resetHistory, recordHistory, restoreHistory } from '../webapps/better-notebooks/notebook-state.js';
import { inspectionExpression, inspectionResult } from '../webapps/better-notebooks/features/execution/inspection.js';

const store = new Map();
const storage = {setItem:store.set.bind(store), getItem:store.get.bind(store), removeItem:store.delete.bind(store)};
saveDraft(storage,'scope',cells,'first');
assert.ok(!store.get('scope').includes('outputs'));
removeDraft(storage,'scope','second');
assert.equal(restoreDraft(loadDraft(storage,'scope').cells,cells)[0].output.outputs[0].text,'2');
saveDraft(storage,'scope',edited,'second');
assert.equal(restoreDraft(loadDraft(storage,'scope').cells,cells)[0].output,'');
removeDraft(storage,'scope','second');
assert.equal(store.size,0);

const state = createNotebookState({});
state.cells = cells;
resetHistory(state);
for(let n=0;n<80;n++){
  state.cells[0].source=String(n);
  recordHistory(state);
}
assert.equal(state.history.length,50);
assert.equal(restoreHistory(state),true);
assert.equal(state.cells[0].source,'78');

const probe=spawnSync('python3',['-c',[
  'import sys',
  'class Private:',
  '    def __repr__(self): raise AssertionError("unexpected repr")',
  'count=75',
  'private=Private()',
  'password="private value"',
  'print(repr(eval(sys.stdin.read())))',
].join('\n')],{input:inspectionExpression(),encoding:'utf8'});
assert.equal(probe.status,0,probe.stderr);
const reply=inspectionResult({expressions:{inspector:{data:{'text/plain':probe.stdout.trim()}}}});
assert.equal(reply.variables.find(item=>item.name==='count').detail,'75');
assert.ok(!JSON.stringify(reply).includes('private value'));
assert.throws(()=>inspectionResult({expressions:{inspector:{evalue:'Unavailable'}}}),/Unavailable/);
console.log('Scoped recovery, undo and namespace probes passed.');
