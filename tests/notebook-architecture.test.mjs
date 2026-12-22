import assert from 'node:assert/strict';
import { cellsFromDocument, documentFromNotebook } from '../webapps/better-notebooks/domain/notebook-document.js';
import { cloneCells, insertCells, moveCells, updateCell } from '../webapps/better-notebooks/domain/notebook-commands.js';
import { createSaveCoordinator } from '../webapps/better-notebooks/adapters/save-coordinator.js';
import { sanitizeNotebookProposal } from '../webapps/better-notebooks/features/ai/proposals.js';

const original = { cells: [{ cell_type: 'code', source: ['print(1)'], execution_count: 1, outputs: [], metadata: {} }] };
const cells = cellsFromDocument(original, () => 'stable-cell');
assert.equal(cells[0].id, 'stable-cell');
const document = documentFromNotebook({ cells, dssContent: original }, { kernelSpec: { name: 'python3' } });
assert.equal(document.cells[0].metadata.betterNotebooks.id, 'stable-cell');
assert.equal(cellsFromDocument(document)[0].id, 'stable-cell');

const first = { id: 'a', source: 'one' };
const second = { id: 'b', source: 'two' };
assert.deepEqual(updateCell([first], 'a', { source: 'edited' })[0].source, 'edited');
assert.deepEqual(insertCells([first], 1, [second]).map(cell => cell.id), ['a', 'b']);
assert.deepEqual(moveCells([first, second], ['b'], 0).map(cell => cell.id), ['b', 'a']);
const duplicate = cloneCells(cells, () => 'new-id')[0];
assert.equal(duplicate.id, 'new-id');
assert.equal(duplicate.dssCell.execution_count, null);
assert.deepEqual(duplicate.dssCell.outputs, []);

const writes = [];
const coordinator = createSaveCoordinator({ write: async notebook => { writes.push(notebook.version); }, delay: 1 });
const notebook = { id: 'notebook', version: 1 };
coordinator.changed(notebook);
notebook.version = 2;
coordinator.changed(notebook);
await coordinator.flush(notebook);
assert.deepEqual(writes, [2]);

let releaseFirstWrite;
let firstWriteStarted;
const started = new Promise(resolve => { firstWriteStarted = resolve; });
const blocked = new Promise(resolve => { releaseFirstWrite = resolve; });
const orderedWrites = [];
const savedRevisions = [];
const serialized = createSaveCoordinator({
  write: async item => {
    orderedWrites.push(item.version);
    if (orderedWrites.length === 1) { firstWriteStarted(); await blocked; }
  },
  onSaved: item => savedRevisions.push(item.version),
});
const changingNotebook = { id: 'changing', version: 1 };
serialized.changed(changingNotebook);
const saving = serialized.flush(changingNotebook);
await started;
changingNotebook.version = 2;
serialized.changed(changingNotebook);
releaseFirstWrite();
await saving;
assert.deepEqual(orderedWrites, [1, 2]);
assert.deepEqual(savedRevisions, [2]);

const proposal = sanitizeNotebookProposal({ changes: [{ op: 'replace_cell', cellId: 'stable-cell', type: 'python', source: 'print(2)' }] }, cells, 'notebook', () => 'proposal-id');
assert.equal(proposal.notebookId, 'notebook');
assert.equal(proposal.changes[0].id, 'proposal-id');
console.log('Notebook architecture contracts passed.');
