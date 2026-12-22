import assert from 'node:assert/strict';
import {assistantContext} from '../webapps/better-notebooks/features/ai/context-review.js';

const cell = {id:'one',type:'python',source:'frame = dataiku.Dataset("one")',output:{outputs:[
  {output_type:'stream',text:'private rows'},
  {output_type:'error',ename:'KeyError',evalue:'details',traceback:['private stack']},
]}};
const base = {notebook:{name:'test',historyData:{runs:[{status:'failed',steps:[
  {label:'cell',status:'failed',error:'private verification error'},
]}]}},cells:[cell],datasets:[{name:'one',columns:[{name:'id',type:'int'}]},{name:'two',columns:[]}]};
let snapshot=assistantContext(base);
assert.deepEqual(Object.keys(snapshot),['name','language','selectedCellIds','cells']);
snapshot=assistantContext({...base,schema:true,errors:true,verification:true});
assert.equal(snapshot.datasets.length,1);
assert.equal(snapshot.errors[0].name,'KeyError');
assert.equal(snapshot.verification.status,'failed');
assert.ok(!JSON.stringify(snapshot).includes('private'));
console.log('AI context scope and opt-in checks passed.');
