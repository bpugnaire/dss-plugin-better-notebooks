import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../webapps/better-notebooks/body.html', import.meta.url), 'utf8');
const runtime = readFileSync(new URL('../webapps/better-notebooks/app-runtime.js', import.meta.url), 'utf8');
const editor = readFileSync(new URL('../webapps/better-notebooks/editor.js', import.meta.url), 'utf8');
const dragController = readFileSync(new URL('../webapps/better-notebooks/features/cells/drag-controller.js', import.meta.url), 'utf8');
const kernelService = readFileSync(new URL('../webapps/better-notebooks/features/execution/kernel-service.js', import.meta.url), 'utf8');
const requiredMarkup = ['id="cells"', 'id="notebook-tabs"', 'id="run-all"', 'id="notebook-download-menu"', 'id="notebook-actions-menu"', 'id="data-panel-toggle"', 'id="cell-minimap"', 'id="conflict-modal"', 'id="reconnect-kernel"', 'id="storage-warning"', 'id="kernel-error"'];
const requiredRuntime = ['loadDssWorkspace', 'cellsFromDss', 'exportNotebook', 'persistDraft', 'showRecoveryChoice', 'executionState', 'createDragController', 'moveCellsToIndex', 'createOutputRenderer', 'bindPanelLayout', 'notebookNavigation.bindEvents'];
for (const selector of requiredMarkup) if (!html.includes(selector)) throw new Error(`Missing webapp markup: ${selector}`);
for (const symbol of requiredRuntime) if (!runtime.includes(symbol)) throw new Error(`Missing webapp runtime capability: ${symbol}`);
for (const symbol of ['beginPointerDrag', 'cellsEl.addEventListener']) if (!dragController.includes(symbol)) throw new Error(`Missing cell drag capability: ${symbol}`);
for (const symbol of ['executeInDssKernel', 'complete:']) if (!kernelService.includes(symbol)) throw new Error(`Missing DSS kernel capability: ${symbol}`);
if (html.includes('class="cell-diagnostic"')) throw new Error('Syntax diagnostics must be inline CodeMirror annotations, not cell output strips.');
if (!runtime.includes('setDiagnostic(cell.id')) throw new Error('Missing CodeMirror syntax diagnostic integration.');
if (editor.includes('linter(() => [])')) throw new Error('An empty CodeMirror linter clears externally supplied diagnostics.');
if (runtime.includes("cellsEl.addEventListener('dragstart'")) throw new Error('Cell reordering must not use native HTML drag events');
for (const legacy of ['starterCells', 'loadNotebooks()', "kind === 'table'", "kind === 'query'", 'Saved locally', 'standalone.html']) {
  if (runtime.includes(legacy)) throw new Error(`Local prototype path remains in the DSS runtime: ${legacy}`);
}
if (!runtime.includes('No DSS notebooks yet')) throw new Error('Missing DSS empty-workspace state');
console.log('Better Notebooks DSS webapp contract check passed.');
