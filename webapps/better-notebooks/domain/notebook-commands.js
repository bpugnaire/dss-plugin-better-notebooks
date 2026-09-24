/** Cell edits are pure transitions. Callers commit the returned cells once. */
export function updateCell(cells, id, patch) {
  return cells.map(cell => cell.id === id ? { ...cell, ...patch } : cell);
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

/** Duplicated native cells start with independent IDs and no stale outputs. */
export function cloneCells(cells, newId = () => crypto.randomUUID()) {
  return cells.map(cell => ({ ...structuredClone(cell), id: newId(), meta: '', execution: { status: 'never', order: null, startedAt: null, finishedAt: null, durationMs: null }, output: '', dssCell: cell.dssCell ? { ...structuredClone(cell.dssCell), outputs: [], execution_count: null } : undefined }));
}
