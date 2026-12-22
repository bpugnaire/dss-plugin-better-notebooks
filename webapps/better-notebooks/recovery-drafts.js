import { canonicalDocument } from './modules/save-coordinator.js';
/** Browser recovery drafts and deterministic notebook comparison. */
/** Store source and native metadata without copying rich results or transient UI state.
 * @param {Storage} storage Browser storage. @param {string} key Scoped recovery key.
 * @param {object[]} cells Current editor cells. @param {string} owner Originating tab.
 * @returns {void} Writes the recovery snapshot.
 */
export function saveDraft(storage, key, cells, owner) {
  const draft = cells.map(({ id, type, source, collapsed, dssCell }) => ({
    id, type, source, collapsed,
    dssCell: dssCell && { id:dssCell.id, metadata:dssCell.metadata, attachments:dssCell.attachments },
  }));
  storage.setItem(key, JSON.stringify({ owner, savedAt: Date.now(), cells: draft }));
}

/** Reuse unchanged cells from DSS while dropping stale output on edited cells.
 * @param {object[]} cells Draft cells. @param {object[]} current Current DSS cells.
 * @returns {object[]} Restored notebook.
 */
export function restoreDraft(cells, current) {
  const byId = new Map(current.map(cell => [cell.id, cell]));
  return cells.map(cell => {
    const native = byId.get(cell.id);
    if (native && native.type === cell.type && native.source === cell.source)
      return { ...native, collapsed:cell.collapsed };
    return { ...cell, output:'', running:false, execution:{ status:'modified' } };
  });
}
export function loadDraft(storage, key) {
  try { const draft = JSON.parse(storage.getItem(key) || 'null'); return Array.isArray(draft?.cells) ? draft : null; }
  catch { return null; }
}
/** Clear only the draft this tab wrote or explicitly dismissed.
 * @param {Storage} storage Browser storage. @param {string} key Scoped recovery key.
 * @param {string} owner Expected draft owner. @returns {void} Removes a matching entry.
 */
export function removeDraft(storage, key, owner) {
  if (loadDraft(storage, key)?.owner === owner) storage.removeItem(key);
}
function comparableExecution(cell) {
  const value = cell.execution || {};
  return { ...value, status: ['running', 'queued'].includes(value.status) ? 'uncertain' : value.status };
}
function cellDifferences(draft, dss) {
  const differences = [];
  if (draft.type !== dss.type) differences.push('cell type');
  if (draft.source !== dss.source) differences.push('source');
  if (Boolean(draft.collapsed) !== Boolean(dss.collapsed)) differences.push('collapsed state');
  const outputs = cell => cell.dssCell?.outputs || cell.output?.outputs || [];
  if ((draft.execution || draft.output || draft.dssCell?.outputs) && canonicalDocument(outputs(draft)) !== canonicalDocument(outputs(dss))) differences.push('outputs');
  // Older drafts did not record execution states; do not invent a comparison.
  if (draft.execution && dss.execution && canonicalDocument(comparableExecution(draft)) !== canonicalDocument(comparableExecution(dss))) differences.push('execution state');
  return differences;
}
export function compareCells(draftCells = [], dssCells = []) {
  const max = Math.max(draftCells.length, dssCells.length); const changes = [];
  for (let index = 0; index < max; index += 1) {
    const draft = draftCells[index]; const dss = dssCells[index];
    if (!draft) changes.push({ index, kind: 'added-in-dss', dss, summary: `Cell ${index + 1} exists only in DSS` });
    else if (!dss) changes.push({ index, kind: 'local-only', draft, summary: `Cell ${index + 1} exists only in the recovery draft` });
    else {
      const differences = cellDifferences(draft, dss);
      if (differences.length) changes.push({ index, kind: 'changed', differences, summary: `Cell ${index + 1} differs (${differences.join(', ')})`, draft, dss });
    }
  }
  return changes;
}
