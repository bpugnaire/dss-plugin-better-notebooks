import assert from 'node:assert/strict';
import {dependencyGraph, related, staleResults} from '../webapps/better-notebooks/domain/dependencies.js';
import {samplingCode, suggestedRows} from '../webapps/better-notebooks/features/datasets/sampling.js';
import {framePython} from '../webapps/better-notebooks/features/execution/frame-python.js';

const nodes = [
  {id:'a', reads:[],writes:['threshold']},
  {id:'b', reads:['threshold'],writes:['subset']},
  {id:'c', reads:['threshold','subset'],writes:['stats']},
  {id:'d', reads:[],writes:['threshold']},
  {id:'e', reads:['threshold'],writes:[]},
];
const cells = nodes.map(({id},index) => ({id,execution:{status:'succeeded',order:index+1,runId:index+1}}));
let graph = dependencyGraph(nodes);
assert.deepEqual(related(graph,'a','downstream').map(n=>n.id),['b','c']);
assert.deepEqual(related(graph,'c','upstream').map(n=>n.id),['a','b']);
assert.deepEqual(related(graph,'e','upstream').map(n=>n.id),['d']);
let stale = staleResults(graph,new Map(),cells,new Set());
assert.equal(stale.size,0);
function refresh(input=nodes) {
  const next=dependencyGraph(input);
  stale=staleResults(next,graph,cells,stale);
  graph=next;
  return [...stale];
}
cells[0].execution = {status:'modified'};
assert.deepEqual(refresh(),['b','c']);
cells[0].execution = {status:'succeeded',runId:6,order:6};
assert.deepEqual(refresh(),['b','c']);
cells[1].execution = {status:'succeeded',runId:7,order:7};
assert.deepEqual(refresh(),['c']);
cells[2].execution = {status:'succeeded',runId:8,order:8};
assert.deepEqual(refresh(),[]);
assert.deepEqual(refresh(nodes.slice(1)),['b','c']);
assert.deepEqual(refresh(),['b','c']);
assert.deepEqual(refresh([nodes[0],nodes[1],nodes[2],nodes[4],nodes[3]]),['b','c','e']);
assert.ok(suggestedRows([{type:'int'}]) > suggestedRows(Array(80).fill({type:'string'})));
const dataset={name:'1.abc',columns:[{name:'a'}]};
assert.throws(()=>samplingCode(dataset,{method:'full',columns:[]}),/Select/);
assert.throws(()=>samplingCode(dataset,{method:'head',columns:['a'],limit:0}),/row limit/);
assert.throws(()=>samplingCode(dataset,{method:'random',columns:['a'],limit:5,seed:-1}),/seed/);
assert.throws(()=>samplingCode(dataset,{method:'desc',columns:['a'],limit:5,order:'other'}),/sort column/);
assert.match(samplingCode(dataset,{method:'head',columns:['a'],limit:5}),/df_1_abc.*get_dataframe/);
assert.throws(()=>framePython({selected:[]}),/column/);
console.log('Dependency propagation, sampling validation and projection passed.');
