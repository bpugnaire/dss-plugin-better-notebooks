/** The only conversion boundary between editor cells and native nbformat. */
export function sourceText(source) {
  return Array.isArray(source) ? source.join('') : String(source || '');
}

export function sourceLines(source) {
  return source ? String(source).match(/[^\n]*\n|[^\n]+/g) || [] : [];
}

/** Load native cells without treating persisted work as live.
 * @param {object} document Native notebook. @param {Function} newId ID factory.
 * @returns {object[]} Editor cells.
 */
export function cellsFromDocument(document, newId = () => crypto.randomUUID()) {
  const seen = new Set();
  return (document.cells || []).map(cell => {
    let id = cell.metadata?.betterNotebooks?.id || cell.id;
    if (!/^[\w-]{1,64}$/.test(id || '') || seen.has(id)) id = newId();
    seen.add(id);
    return {
      id,
      type: cell.cell_type === 'raw' ? 'raw' : cell.cell_type === 'markdown' ? 'markdown' : cell.metadata?.betterNotebooks?.cellType === 'sql' ? 'sql' : 'python',
      source: sourceText(cell.source),
      meta: cell.execution_count ? `Previously run · #${cell.execution_count}` : '',
      output: cell.outputs?.length ? { outputs: cell.outputs } : '',
      execution: ['running','queued','succeeded'].includes(cell.metadata?.betterNotebooks?.execution?.status)
        ? { ...cell.metadata.betterNotebooks.execution, status: 'previous' }
        : cell.metadata?.betterNotebooks?.execution || (cell.execution_count
        ? { status: cell.outputs?.some(output => output.output_type === 'error') ? 'failed' : 'previous', order: cell.execution_count, startedAt: null, finishedAt: null, durationMs: null }
        : { status: 'never', order: null, startedAt: null, finishedAt: null, durationMs: null }),
      collapsed: Boolean(cell.metadata?.betterNotebooks?.collapsed),
      dssCell: cell,
    };
  });
}

/** Serialize a native notebook with type-specific fields.
 * @param {object} notebook Editor state. @param {object} runtime Selected kernel.
 * @returns {object} Notebook document.
 */
export function documentFromNotebook(notebook, runtime) {
  const document = structuredClone(notebook.dssContent || { nbformat: 4, nbformat_minor: 5, metadata: {} });
  document.metadata ||= {};
  if (notebook.historyData) document.metadata.betterNotebooksHistory = notebook.historyData;
  if (runtime?.kernelSpec) document.metadata.kernelspec = runtime.kernelSpec;
  const ids = new Set();
  document.cells = notebook.cells.map(cell => {
    const metadata = { ...(cell.dssCell?.metadata || {}) };
    const betterNotebooks = { ...(metadata.betterNotebooks || {}), id: cell.id, execution: cell.execution || null };
    if (cell.type === 'sql') betterNotebooks.cellType = 'sql';
    else delete betterNotebooks.cellType;
    if (cell.type === 'markdown') betterNotebooks.collapsed = Boolean(cell.collapsed);
    else delete betterNotebooks.collapsed;
    metadata.betterNotebooks = betterNotebooks;
    const native = { ...cell.dssCell, metadata, source: sourceLines(cell.source) };
    if (document.nbformat_minor >= 5 || native.id) {
      if (!/^[\w-]{1,64}$/.test(native.id || '') || ids.has(native.id)) native.id = cell.id;
      if (!/^[\w-]{1,64}$/.test(native.id || '') || ids.has(native.id)) native.id = crypto.randomUUID();
      ids.add(native.id);
    }
    native.cell_type = ['markdown', 'raw'].includes(cell.type) ? cell.type : 'code';
    if (native.cell_type === 'code') {
      delete native.attachments;
      native.execution_count ??= null;
      native.outputs ??= [];
    } else {
      delete native.outputs;
      delete native.execution_count;
    }
    return native;
  });
  return document;
}
