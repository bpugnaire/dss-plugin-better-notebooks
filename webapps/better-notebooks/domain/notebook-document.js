/** The only conversion boundary between editor cells and native nbformat. */
export function sourceText(source) {
  return Array.isArray(source) ? source.join('') : String(source || '');
}

export function sourceLines(source) {
  return source ? String(source).match(/[^\n]*\n|[^\n]+/g) || [] : [];
}

export function cellsFromDocument(document, newId = () => crypto.randomUUID()) {
  return (document.cells || []).map(cell => ({
    id: cell.metadata?.betterNotebooks?.id || newId(),
    type: cell.cell_type === 'markdown' ? 'markdown' : cell.metadata?.betterNotebooks?.cellType === 'sql' ? 'sql' : 'python',
    source: sourceText(cell.source),
    meta: cell.execution_count ? `Previously run · #${cell.execution_count}` : '',
    output: cell.outputs?.length ? { outputs: cell.outputs } : '',
    execution: cell.metadata?.betterNotebooks?.execution || (cell.execution_count
      ? { status: cell.outputs?.some(output => output.output_type === 'error') ? 'failed' : 'succeeded', order: cell.execution_count, startedAt: null, finishedAt: null, durationMs: null }
      : { status: 'never', order: null, startedAt: null, finishedAt: null, durationMs: null }),
    collapsed: Boolean(cell.metadata?.betterNotebooks?.collapsed),
    dssCell: cell,
  }));
}

export function documentFromNotebook(notebook, runtime) {
  const document = structuredClone(notebook.dssContent || { nbformat: 4, nbformat_minor: 5, metadata: {} });
  document.metadata ||= {};
  if (runtime?.kernelSpec) document.metadata.kernelspec = runtime.kernelSpec;
  document.cells = notebook.cells.map(cell => {
    const metadata = { ...(cell.dssCell?.metadata || {}) };
    const betterNotebooks = { ...(metadata.betterNotebooks || {}), id: cell.id, execution: cell.execution || null };
    if (cell.type === 'sql') betterNotebooks.cellType = 'sql';
    else delete betterNotebooks.cellType;
    if (cell.type === 'markdown') betterNotebooks.collapsed = Boolean(cell.collapsed);
    else delete betterNotebooks.collapsed;
    metadata.betterNotebooks = betterNotebooks;
    return {
      ...(cell.dssCell || {}), metadata,
      cell_type: cell.type === 'markdown' ? 'markdown' : 'code',
      source: sourceLines(cell.source),
      execution_count: cell.dssCell?.execution_count ?? null,
      outputs: cell.dssCell?.outputs || [],
    };
  });
  return document;
}
