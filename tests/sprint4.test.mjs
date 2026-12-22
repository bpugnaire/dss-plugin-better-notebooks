import assert from 'node:assert/strict';
import { checkpointCells,checkpointDiff,restoredCells,compareRuns } from '../webapps/better-notebooks/domain/reproducibility.js';
import { createKernelService } from '../webapps/better-notebooks/features/execution/kernel-service.js';

const notebook = {id:'audit',name:'audit',runtimeId:'env',cells:[
  {id:'a',type:'python',source:'print(1)',dssCell:{outputs:[{text:'1'}],execution_count:1}},
  {id:'b',type:'markdown',source:'description',dssCell:{attachments:{figure:{'image/png':'AA=='}}}},
]};
const before = checkpointCells(notebook);
assert.equal(before[0].outputs,undefined);
assert.equal(before[0].execution_count,undefined);
assert.deepEqual(before[1].attachments,notebook.cells[1].dssCell.attachments);
notebook.cells[0].source = 'print(2)';
notebook.cells.push({id:'c',type:'python',source:'pass'});
assert.deepEqual(checkpointDiff(before,checkpointCells(notebook)).map(row=>row.label),['Edited','Added']);
assert.equal(restoredCells(before)[0].source,'print(1)');
assert.equal(restoredCells(before)[0].output,'');
assert.equal(compareRuns({steps:[{id:'a',sourceKey:'one'}]}, {steps:[{id:'a',sourceKey:'two'}]})[0].changed,true);

const live = {kernelId:'existing'};
const dss = {kernel:live,runtimes:[{id:'env',kernelSpec:{name:'python-env'}}]};
const requests = [];
const notebookRequests = [];
let returnedName = 'python-env';
globalThis.WebSocket = class extends EventTarget {
  static OPEN = 1;
  readyState = 1;
  constructor(){super();queueMicrotask(()=>this.dispatchEvent(new Event('open')));}
  close(){this.dispatchEvent(new Event('close'));}
  send(wire) {
    const {header} = JSON.parse(wire);
    const messages = header.msg_type === 'kernel_info_request' ? [['kernel_info_reply',{}]] :
      [['stream',{text:'ignored'}],['execute_reply',{status:'ok',execution_count:1}]];
    for (const [msg_type,content] of [...messages,['status',{execution_state:'idle'}]]) {
      this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({parent_header:header,header:{msg_type},content})}));
    }
  }
};
const service = createKernelService({dss,projectContext:{key:'TEST'},dssRequest:async(path,options)=> notebookRequests.push([path,options.method]),jupyterClient:{
  async request(path,options = {}){
    requests.push([path,options.method,options.body]);
    return options.method === 'POST' ? {id:'fresh',kernel:{id:'kernel',name:returnedName}} : [];
  },
  socketUrl:()=>'ws://local',
}});
const kernel = await service.startVerification(notebook);
const executed = await service.execute(notebook,'print(1)',null,{session:kernel,discardOutput:true});
assert.deepEqual(executed.outputs,[]);
assert.equal(dss.kernel,live);
await Promise.all([service.stopVerification(kernel), service.stopVerification(kernel)]);
assert.deepEqual(requests.map(([path,method]) => [path,method]),[['api/sessions',undefined],['api/sessions','POST'],['api/sessions/fresh','DELETE']]);
const launch = JSON.parse(requests[1][2]);
assert.equal(launch.kernel.name,'python-env');
assert.match(launch.path,/^TEST\/Verification /);
assert.deepEqual(notebookRequests.map(item=>item[1]),['POST','DELETE']);
assert.equal(dss.kernel,live);
returnedName = 'wrong-env';
await assert.rejects(service.startVerification(notebook),/instead of requested kernel/);
assert.deepEqual(notebookRequests.map(item=>item[1]),['POST','DELETE','POST','DELETE']);
console.log('Checkpoint, run comparison and clean-kernel lifecycle checks passed.');
