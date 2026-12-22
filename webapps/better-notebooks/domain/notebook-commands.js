/** Clear both displayed and native results on a source or language change.
 * @param {object} cell Editor cell to invalidate.
 * @returns {void} Updates the supplied cell.
 */
export function invalidate(cell) {
  cell.running = false;
  cell.output = '';
  cell.meta = '';
  cell.execution = { status: 'modified', order: null };
  if (cell.dssCell) cell.dssCell = { ...cell.dssCell, outputs: [], execution_count: null };
}

/** Apply an immutable edit. @param {object[]} cells Notebook cells.
 * @param {string} id Target cell. @param {object} patch Changed fields.
 * @returns {object[]} Updated notebook cells.
 */
export function updateCell(cells, id, patch) {
  return cells.map(cell => {
    if (cell.id !== id) return cell;
    const next = { ...cell, ...patch };
    if (cell.source !== next.source || cell.type !== next.type) invalidate(next);
    return next;
  });
}

export function insertCells(cells, index, inserted) {
  const at = Math.max(0, Math.min(cells.length, index));
  return [...cells.slice(0, at), ...inserted, ...cells.slice(at)];
}

export function deleteCells(cells, ids) {
  const selected = new Set(ids);
  return cells.filter(cell => !selected.has(cell.id));
}

export function moveCells(cells, ids, insertionIndex) {
  const selected = new Set(ids);
  const moving = cells.filter(cell => selected.has(cell.id));
  if (!moving.length) return cells;
  const before = cells.slice(0, insertionIndex).filter(cell => !selected.has(cell.id)).length;
  const remaining = cells.filter(cell => !selected.has(cell.id));
  return insertCells(remaining, before, moving);
}

/** Duplicated native cells start with independent IDs and no stale outputs.
 * @param {object[]} cells Original cells. @param {Function} newId Editor ID factory.
 * @returns {object[]} Independent copies. */
export function cloneCells(cells, newId = () => crypto.randomUUID()) {
  return cells.map(cell => ({ ...structuredClone(cell), id: newId(), meta: '', execution: { status: 'never', order: null, startedAt: null, finishedAt: null, durationMs: null }, output: '', dssCell: cell.dssCell ? { ...structuredClone(cell.dssCell), id: crypto.randomUUID(), outputs: [], execution_count: null } : undefined }));
}
