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
let returnedName = 'python-env';
globalThis.WebSocket = class extends EventTarget {
  static OPEN = 1;
  readyState = 1;
  constructor(){super();queueMicrotask(()=>this.dispatchEvent(new Event('open')));}
  close(){this.dispatchEvent(new Event('close'));}
  send(wire) {
    const {header} = JSON.parse(wire);
    for (const [msg_type,content] of [['stream',{text:'ignored'}],['execute_reply',{status:'ok',execution_count:1}],['status',{execution_state:'idle'}]]) {
      this.dispatchEvent(new MessageEvent('message',{data:JSON.stringify({parent_header:header,header:{msg_type},content})}));
    }
  }
};
const service = createKernelService({dss,projectContext:{key:'TEST'},jupyterClient:{
  async request(path,options){
    requests.push([path,options.method,options.body]);
    return {id:'fresh',name:returnedName};
  },
  socketUrl:()=>'ws://local',
}});
const kernel = await service.startVerification(notebook);
const executed = await service.execute(notebook,'print(1)',null,{session:kernel,discardOutput:true});
assert.deepEqual(executed.outputs,[]);
assert.equal(dss.kernel,live);
await Promise.all([service.stopVerification(kernel), service.stopVerification(kernel)]);
assert.deepEqual(requests.map(([path,method]) => [path,method]),[['api/kernels','POST'],['api/kernels/fresh','DELETE']]);
assert.deepEqual(JSON.parse(requests[0][2]),{name:'python-env',path:'TEST'});
assert.equal(dss.kernel,live);
returnedName = 'wrong-env';
await assert.rejects(service.startVerification(notebook),/different kernel/);
assert.deepEqual(requests.slice(-2).map(([path,method]) => [path,method]),[['api/kernels','POST'],['api/kernels/fresh','DELETE']]);
console.log('Checkpoint, run comparison and clean-kernel lifecycle checks passed.');
