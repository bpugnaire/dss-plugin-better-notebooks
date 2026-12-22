import { documentFromNotebook, cellsFromDocument } from './notebook-document.js';

/** Get persisted verification history. @param {object} notebook Notebook.
 * @returns {object} Current history metadata.
 */
export function historyFor(notebook) {
  const saved = notebook.historyData || notebook.dssContent?.metadata?.betterNotebooksHistory || {};
  return {
    checkpoints:Array.isArray(saved.checkpoints) ? saved.checkpoints : [],
    checks:Array.isArray(saved.checks) ? saved.checks : [],
    runs:Array.isArray(saved.runs) ? saved.runs : [],
  };
}

/** Capture cells without execution output. @param {object} notebook Notebook.
 * @returns {object[]} Native source cells and metadata.
 */
export function checkpointCells(notebook) {
  const cells = notebook.cells.map(cell => {
    const {outputs,execution_count,...native} = cell.dssCell || {};
    return {...cell,dssCell:native,execution:null};
  });
  const document = {nbformat:4,nbformat_minor:notebook.dssContent?.nbformat_minor ?? 5};
  return structuredClone(documentFromNotebook({cells,dssContent:document}).cells).map(cell => {
    delete cell.execution_count;
    delete cell.outputs;
    delete cell.metadata.betterNotebooks.execution;
    return cell;
  });
}

/** Compare snapshots by native editor ID. @param {object[]} before Checkpoint cells.
 * @param {object[]} after Current cells. @returns {object[]} One record per changed cell.
 */
export function checkpointDiff(before,after) {
  const key = cell => cell.metadata.betterNotebooks.id;
  const left = new Map(before.map((cell,index) => [key(cell),{cell,index}]));
  const right = new Map(after.map((cell,index) => [key(cell),{cell,index}]));
  return [...new Set([...left.keys(),...right.keys()])].flatMap(id => {
    const old = left.get(id), current = right.get(id);
    const edited = old && current && JSON.stringify(old.cell) !== JSON.stringify(current.cell);
    const moved = old && current && old.index !== current.index;
    const label = !old ? 'Added' : !current ? 'Removed' : edited && moved ? 'Edited and moved' : edited ? 'Edited' : moved ? 'Moved' : '';
    return label ? [{id,old,current,label}] : [];
  });
}

/** Restore source cells from a checkpoint. @param {object[]} snapshot Native cells.
 * @returns {object[]} Editor cells without old outputs.
 */
export function restoredCells(snapshot) {
  return cellsFromDocument({cells:structuredClone(snapshot)});
}

/** Compare runs by stable cell and check IDs. @param {object} before Baseline.
 * @param {object} after Comparison run. @returns {object[]} Rows with both observations.
 */
export function compareRuns(before,after) {
  const old = new Map(before.steps.map(step => [step.id,step]));
  const recent = new Map(after.steps.map(step => [step.id,step]));
  return [...new Set([...old.keys(),...recent.keys()])].map(id => ({
    old:old.get(id), current:recent.get(id),
    changed:old.has(id) && recent.has(id) && old.get(id).sourceKey !== recent.get(id).sourceKey,
  }));
}
