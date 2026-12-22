/** Small, dependency-free notebook state primitives. Kept separate from DOM rendering. */
export function createNotebookState(notebooks) {
  return { notebooks, activeNotebookId: null, notebookListMode: 'all', cells: [], selected: new Set(), clipboard: [], dragId: null, dragIds: [], activeCellId: null, history: [], historyIndex: -1, collapsedHeadings: new Set(), searchQuery: '', searchIndex: 0, nextExecutionOrder: 1 };
}

/** Reset the undo stack. @param {object} state Editor state.
 * @returns {void} Stores the initial notebook.
 */
export function resetHistory(state) {
  state.history = [];
  state.historyIndex = -1;
  recordHistory(state);
}

/** Snapshot editable fields, sharing outputs and native cells which are replaced on write.
 * @param {object} state Editor state. @returns {void} Updates the bounded undo stack.
 */
export function recordHistory(state) {
  const prior = state.history[state.historyIndex];
  if (prior?.length === state.cells.length && prior.every((cell, index) => {
    const next = state.cells[index];
    return cell.id === next.id && cell.source === next.source && cell.type === next.type &&
      cell.output === next.output && cell.collapsed === next.collapsed;
  })) return;
  state.history.splice(state.historyIndex + 1);
  state.history.push(state.cells.map(cell => ({ ...cell })));
  if (state.history.length > 50) state.history.shift();
  state.historyIndex = state.history.length - 1;
}

/** Restore an edit without resurrecting an in-flight execution.
 * @param {object} state Editor state. @returns {boolean} Whether a snapshot was restored.
 */
export function restoreHistory(state) {
  if (state.historyIndex <= 0) return false;
  state.historyIndex -= 1;
  state.cells = state.history[state.historyIndex].map(cell => ({
    ...cell, running: false,
    execution: cell.running ? { status: 'unknown' } : cell.execution,
  }));
  state.selected.clear();
  return true;
}
