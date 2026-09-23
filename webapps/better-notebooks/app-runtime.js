import * as BetterNotebookEditor from './editor.js';
import { hydrateRichMime, renderRichMime } from './mime-renderers.js';
import { createNotebookState, recordHistory, resetHistory as resetNotebookHistory, restoreHistory } from './notebook-state.js';
import { compareCells, loadDraft, removeDraft, saveDraft } from './recovery-drafts.js';
import { pythonExport } from './modules/notebook-export.js';
import { createKernelService } from './features/execution/kernel-service.js';
import { createDatasetPanel } from './features/datasets/dataset-panel.js';
import { createDataframeExplorer } from './features/outputs/dataframe-explorer.js';
import { createNotebookNavigation } from './features/notebooks/navigation.js';
import { nativeDisplayMetadata, saveStatus } from './modules/dss-persistence.js';
import { sectionModel } from './modules/markdown-sections.js';
import { renderMarkdown } from './modules/markdown-renderer.js';
import { cellsFromDocument, documentFromNotebook, sourceText } from './domain/notebook-document.js';
import * as NotebookCommands from './domain/notebook-commands.js';
import { createDssClient } from './adapters/dss-client.js';
import { createJupyterClient } from './adapters/jupyter-client.js';
import { createSaveCoordinator } from './adapters/save-coordinator.js';
import { createCellView } from './features/cells/cell-view.js';
import { createDragController } from './features/cells/drag-controller.js';
import { minimalReplacementEdit } from './features/ai/proposals.js';
import { createAssistantFeature } from './features/ai/assistant-feature.js';

const webappConfig = typeof dataiku !== 'undefined' && typeof dataiku.getWebAppConfig === 'function'
  ? dataiku.getWebAppConfig() : {};
const storageNamespace = String(webappConfig.storage_namespace || 'better-notebooks').replace(/[^a-z0-9_-]/gi, '-');
const storageKey = suffix => `${storageNamespace}-${suffix}`;

let DATASETS = [
  { name: 'customers_enriched', kind: 'blue' },
  { name: 'orders_clean', kind: 'orange' },
  { name: 'web_sessions', kind: 'purple' },
  { name: 'product_catalog', kind: 'blue' },
  { name: 'support_tickets', kind: 'orange' },
];
const projectContext = { name: 'Current project', key: '', isDss: false, connections: [], sqlConnection: '', managedConnection: 'filesystem_managed' };
const dss = { enabled: false, loading: false, workspaceLoaded: false, runtimes: [], activeRuntimeId: 'dss_builtin', kernel: null };
let lastSuccessfulSaveAt = null;
let saveFailure = null;
const diagnosticsTimers = new Map();
let pendingRecovery = null;

const TABLE = {
  columns: [['customer_id', 'string'], ['country', 'string'], ['orders', 'int'], ['lifetime_value', 'decimal'], ['last_order', 'date']],
  rows: [
    ['CUS-10423', 'France', '12', '$1,849.50', '2026-08-29'],
    ['CUS-10781', 'United Kingdom', '9', '$1,224.00', '2026-08-27'],
    ['CUS-11056', 'Germany', '7', '$976.20', '2026-08-31'],
    ['CUS-11402', 'France', '6', '$845.90', '2026-08-30'],
    ['CUS-11987', 'Spain', '5', '$642.00', '2026-08-22'],
    ['CUS-12219', 'Italy', '4', '$515.75', '2026-08-28'],
  ]
};

const starterCells = [
  { id: crypto.randomUUID(), type: 'markdown', source: '# Customer behaviour exploration\nA quick investigation of customer purchase patterns, using project datasets.', meta: '' },
  { id: crypto.randomUUID(), type: 'python', source: 'import dataiku\nimport pandas as pd\n\ncustomers = dataiku.Dataset("customers_enriched").get_dataframe()\ncustomers.head()', meta: 'Ran just now · 0.41s', output: 'table' },
  { id: crypto.randomUUID(), type: 'sql', source: 'SELECT\n  country,\n  COUNT(*) AS customers,\n  ROUND(AVG(lifetime_value), 2) AS avg_ltv\nFROM customers_enriched\nGROUP BY 1\nORDER BY customers DESC', meta: 'Ran just now · 0.18s', output: 'query' },
  { id: crypto.randomUUID(), type: 'python', source: '# Try a quick check\ncustomers.isna().sum().sort_values(ascending=False).head(10)', meta: '' },
];

const state = createNotebookState(loadNotebooks());
const execution = { runningAll: false, stopRequested: false };
const aiAssistant = { models: [], modelId: String(webappConfig.coding_llm_id || localStorage.getItem(storageKey('coding-llm-id')) || ''), available: false };
const globalAssistant = { open: false, view: 'list', conversations: [], activeConversationId: '' };
const cellsEl = document.querySelector('#cells');

function loadGlobalAssistantConversations() {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey('global-ai-conversations')));
    if (Array.isArray(saved?.conversations) && saved.conversations.length) {
      // Proposals from the earlier JSON-in-chat protocol do not contain stable
      // per-change ids or source snapshots. Drop only those stale staged edits;
      // conversation history remains available and cannot be applied wrongly.
      return {
        ...saved,
        conversations: saved.conversations.map(conversation => ({
          ...conversation,
          proposal: conversation.proposal?.changes?.every(change => change?.id) ? conversation.proposal : null,
        })),
      };
    }
  } catch { /* Start a fresh local conversation. */ }
  const first = { id: crypto.randomUUID(), title: 'New conversation', messages: [], proposal: null, updatedAt: Date.now() };
  return { conversations: [first], activeConversationId: first.id };
}
function persistGlobalAssistantConversations() {
  localStorage.setItem(storageKey('global-ai-conversations'), JSON.stringify({ conversations: globalAssistant.conversations, activeConversationId: globalAssistant.activeConversationId }));
}
Object.assign(globalAssistant, loadGlobalAssistantConversations());
function activeGlobalConversation() { return globalAssistant.conversations.find(conversation => conversation.id === globalAssistant.activeConversationId) || globalAssistant.conversations[0]; }

function loadCells() {
  try { return JSON.parse(localStorage.getItem(storageKey('cells'))) || starterCells; }
  catch { return starterCells; }
}
function cloneCells(cells) { return NotebookCommands.cloneCells(cells); }
function loadNotebooks() {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey('notebooks')));
    // Native DSS notebooks must always be rehydrated from DSS. Keeping them in
    // browser storage can render an obsolete one-cell copy and, worse, save it
    // back before the project discovery calls have completed.
    const localNotebooks = saved?.notebooks?.filter(notebook => !notebook.remote) || [];
    if (localNotebooks.length) return {
      ...saved,
      activeNotebookId: localNotebooks.some(notebook => notebook.id === saved.activeNotebookId) ? saved.activeNotebookId : localNotebooks[0].id,
      folders: saved.folders ?? [],
      notebooks: localNotebooks.map(notebook => ({ ...notebook, open: notebook.open ?? true, updatedAt: notebook.updatedAt ?? 0, folderId: notebook.folderId ?? null })),
    };
  } catch { /* Start from the browser-only prototype notebook. */ }
  return {
    activeNotebookId: 'customer-behaviour',
    folders: [],
    notebooks: [
      { id: 'customer-behaviour', name: 'Explore customer behaviour', language: 'PYTHON', cells: loadCells(), open: true, updatedAt: 3, folderId: null },
      { id: 'revenue-check', name: 'Revenue quality checks', language: 'SQL', cells: cloneCells(starterCells).slice(1, 3), open: true, updatedAt: 2, folderId: null },
      { id: 'retention-analysis', name: 'Retention analysis', language: 'PYTHON', cells: cloneCells(starterCells).slice(0, 2), open: true, updatedAt: 1, folderId: null },
    ]
  };
}
function activeNotebook() { return state.notebooks.notebooks.find(notebook => notebook.id === state.activeNotebookId); }
function savedNotebookLayout() {
  try { return JSON.parse(localStorage.getItem(storageKey('notebooks'))) || {}; }
  catch { return {}; }
}
function resetHistory() { resetNotebookHistory(state); }
async function switchNotebook(id) {
  const notebook = state.notebooks.notebooks.find(item => item.id === id); if (!notebook || id === state.activeNotebookId) return;
  if (notebook.remote && !notebook.loaded) {
    setSavedState('Loading notebook from DSS…');
    try { await loadDssNotebook(notebook); }
    catch (error) { setSavedState('DSS notebook load failed', true); console.warn(error); return; }
  }
  notebook.open = true; state.activeNotebookId = id; state.notebooks.activeNotebookId = id; state.cells = notebook.cells; state.selected.clear(); state.activeCellId = null; dss.activeRuntimeId = notebook.runtimeId || 'dss_builtin'; resetHistory(); if (!notebook.remote) persistNotebooks(); renderWorkspace(); window.scrollTo({ top: 0, behavior: 'instant' });
}
function persistNotebooks() {
  // Native cells are authoritative in DSS. Persist only their local display
  // metadata so reloads retain folders without risking stale notebook content.
  const notebooks = state.notebooks.notebooks.map(notebook => notebook.remote
    ? nativeDisplayMetadata(notebook)
    : notebook);
  localStorage.setItem(storageKey('notebooks'), JSON.stringify({ ...state.notebooks, notebooks }));
}
function draftKey(notebook = activeNotebook()) { return storageKey(`draft-${notebook?.id || 'none'}`); }
function persistDraft(notebook = activeNotebook()) { if (notebook) saveDraft(localStorage, draftKey(notebook), state.cells); }
function clearDraft(notebook = activeNotebook()) { if (notebook) removeDraft(localStorage, draftKey(notebook)); }
function save(shouldRecordHistory = true) {
  const notebook = activeNotebook();
  notebook.cells = state.cells; notebook.updatedAt = Date.now(); state.notebooks.activeNotebookId = state.activeNotebookId;
  if (!notebook.remote) persistNotebooks();
  persistDraft(notebook);
  if (shouldRecordHistory) {
    const snapshot = JSON.stringify(state.cells);
    if (state.history[state.historyIndex] !== snapshot) {
      recordHistory(state);
    }
  }
  if (notebook.remote && !dss.workspaceLoaded) {
    setSavedState('Waiting for the DSS notebook to load before saving…');
  } else if (notebook.remote) queueDssSave(notebook);
  else setSavedState('Saved locally');
}
function undo() {
  if (!restoreHistory(state)) return;
  save(false); renderCells();
}
function escapeHTML(value) { return value.replace(/[&<>'"]/g, ch => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', "'":'&#39;', '"':'&quot;' })[ch]); }
function dssBackendBridge() {
  // DSS exposes this method on its injected `dataiku` API. The legacy global
  // alias exists in some DSS pages, but is not guaranteed to be a window
  // property (it is declared by DSS's inline bootstrap script).
  if (typeof dataiku !== 'undefined' && typeof dataiku.getWebAppBackendUrl === 'function') return dataiku.getWebAppBackendUrl.bind(dataiku);
  if (typeof getWebAppBackendUrl === 'function') return getWebAppBackendUrl;
  return null;
}
const dssClient = createDssClient(dssBackendBridge);
function isDssWebappRuntime() { return dssClient.available(); }
const dssRequest = (...args) => dssClient.request(...args);
const dssStreamRequest = (...args) => dssClient.stream(...args);
const jupyterClient = createJupyterClient({});
const jupyterRequest = (...args) => jupyterClient.request(...args);
function setKernelStatus(label, state = 'idle') {
  const pill = document.querySelector('#kernel-status');
  if (!pill) return;
  pill.textContent = `● ${label}`;
  pill.dataset.state = state;
}
const kernelService = createKernelService({
  dss, projectContext, loadProjectContext, flushDssSave, setKernelStatus, jupyterClient,
  onInterrupted: () => {
    state.cells.filter(cell => executionState(cell).status === 'running').forEach(cell => {
      cell.running = false;
      setExecution(cell, { status: 'interrupted', finishedAt: Date.now(), durationMs: Date.now() - (executionState(cell).startedAt || Date.now()) });
    });
    save(); renderCells();
  },
});
const connectDssKernel = (...args) => kernelService.connect(...args);
const executeInDssKernel = (...args) => kernelService.execute(...args);
const inspectInDssKernel = (...args) => kernelService.inspect(...args);
const completeInDssKernel = (...args) => kernelService.complete(...args);
const interruptDssExecution = (...args) => kernelService.interrupt(...args);
function setSavedState(message, isError = false) {
  const status = document.querySelector('#saved-state');
  status.textContent = message;
  status.classList.toggle('error', isError);
  document.querySelector('#retry-save')?.classList.toggle('hidden', !isError);
}
function markSaveSuccessful(message = 'Saved to DSS') {
  lastSuccessfulSaveAt = Date.now(); saveFailure = null;
  setSavedState(saveStatus(message, lastSuccessfulSaveAt));
}
function outputText(value) {
  return sourceText(value).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
}
function executionState(cell) {
  const existing = cell.execution || {};
  if (existing.status) return existing;
  const hasError = cell.output?.outputs?.some(output => output.output_type === 'error') || cell.dssCell?.outputs?.some(output => output.output_type === 'error');
  if (cell.dssCell?.execution_count || cell.meta?.startsWith('Previously run') || cell.meta?.startsWith('Ran just now')) {
    return { status: hasError ? 'failed' : 'succeeded', order: cell.dssCell?.execution_count || null, finishedAt: null, durationMs: null };
  }
  return { status: 'never', order: null, startedAt: null, finishedAt: null, durationMs: null };
}
function setExecution(cell, patch) { cell.execution = { ...executionState(cell), ...patch }; }
function timeAgo(timestamp) {
  if (!timestamp) return '';
  const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (seconds < 5) return 'Ran just now';
  if (seconds < 60) return `Ran ${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `Ran ${minutes}m ago`;
  return `Ran ${new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
}
function executionLabel(cell) {
  const detail = executionState(cell);
  if (detail.status === 'never') return '';
  if (detail.status === 'queued') return 'Queued';
  if (detail.status === 'running') return `Running · started ${new Date(detail.startedAt || Date.now()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`;
  if (detail.status === 'interrupted') return 'Interrupted';
  const time = timeAgo(detail.finishedAt) || (detail.status === 'failed' ? 'Execution failed' : 'Previously run');
  const duration = Number.isFinite(detail.durationMs) ? ` · (${(detail.durationMs / 1000).toFixed(2)}s)` : '';
  const order = detail.order ? ` · #${detail.order}` : '';
  return `${time}${duration}${order}`;
}
function executionIcon(status) {
  return status === 'succeeded' ? '✓' : status === 'failed' ? '✕' : status === 'interrupted' ? '■' : status === 'queued' ? '◌' : '';
}
function nextExecutionOrder() {
  const seen = state.cells.reduce((maximum, cell) => Math.max(maximum, Number(executionState(cell).order) || 0), 0);
  state.nextExecutionOrder = Math.max(state.nextExecutionOrder || 1, seen + 1);
  return state.nextExecutionOrder++;
}
function dssDocumentFor(notebook) {
  return documentFromNotebook(notebook, dss.runtimes.find(item => item.id === notebook.runtimeId));
}
const saveCoordinator = createSaveCoordinator({
  write: async notebook => {
    const payload = await dssRequest(`notebooks/${encodeURIComponent(notebook.name)}`, {
      method: 'PUT', body: JSON.stringify({ notebook: dssDocumentFor(notebook) }),
    });
    notebook.dssContent = payload.notebook;
  },
  onSaved: notebook => { clearDraft(notebook); markSaveSuccessful(); },
  onError: (_notebook, error) => { saveFailure = error; setSavedState('Save failed — retry', true); console.warn(error); },
});
function queueDssSave(notebook) { setSavedState('Saving to DSS…'); saveCoordinator.changed(notebook); }
async function flushDssSave(notebook) { setSavedState('Saving to DSS…'); await saveCoordinator.flush(notebook); }
async function saveDssNotebook(notebook) { setSavedState('Saving to DSS…'); await saveCoordinator.saveNow(notebook); }
function queuePythonCheck(cell) {
  if (!dss.enabled || cell.type !== 'python') return;
  clearTimeout(diagnosticsTimers.get(cell.id));
  diagnosticsTimers.set(cell.id, setTimeout(async () => {
    try {
      const result = await dssRequest('python-check', { method: 'POST', body: JSON.stringify({ source: cell.source }) });
      cell.diagnostic = result.valid ? null : result;
    } catch (error) { cell.diagnostic = { message: 'Syntax check unavailable' }; }
    BetterNotebookEditor.setDiagnostic(cell.id, [...(cell.diagnostic ? [cell.diagnostic] : []), ...staticDiagnostics(cell.id)]);
  }, 500));
}
function cellsFromDss(raw) { return cellsFromDocument(raw); }
function runtimeIdFor(kernelSpec) {
  const name = kernelSpec?.name || '';
  const discovered = dss.runtimes.find(runtime => runtime.kernelSpec?.name === name);
  if (discovered) return discovered.id;
  if (name === 'python3') return 'dss_builtin';
  const match = name.match(/^py-dku-venv-(.+)$/);
  return match ? match[1] : 'dss_builtin';
}
function isSqlConnection(connection) {
  const type = String(connection?.type || '').toLowerCase();
  // DSS returns every connection here: LLM Mesh/OpenAI connections are not
  // usable by SQL cells even though they are not filesystem connections.
  return ['sql', 'postgres', 'mysql', 'mariadb', 'oracle', 'snowflake', 'redshift', 'bigquery', 'hive', 'impala', 'athena', 'vertica', 'teradata', 'db2', 'databricks', 'clickhouse', 'trino', 'presto', 'synapse'].some(kind => type.includes(kind));
}
function jupyterKernelSpec(name, value) {
  const spec = value?.spec || value || {};
  return { name, display_name: spec.display_name || name, language: spec.language || 'python' };
}
async function resolveDssRuntimeKernelSpecs() {
  // Code-env API responses provide an environment name, not necessarily the
  // actual Jupyter kernelspec name. Ask DSS's Jupyter server so switching
  // environments works across DSS versions and custom code-env names.
  let payload;
  try { payload = await jupyterRequest('api/kernelspecs'); }
  catch (error) { console.warn('Could not discover DSS Jupyter kernelspecs; keeping compatibility names.', error); return; }
  const specs = Object.entries(payload?.kernelspecs || {}).map(([name, value]) => jupyterKernelSpec(name, value));
  if (!specs.length) return;
  dss.runtimes = dss.runtimes.map(runtime => {
    const desired = String(runtime.id || '').toLowerCase();
    const expected = String(runtime.kernelSpec?.name || '').toLowerCase();
    const match = specs.map(spec => {
      const name = spec.name.toLowerCase(); const label = spec.display_name.toLowerCase();
      let score = 0;
      if (runtime.id === 'dss_builtin' && spec.name === 'python3') score = 100;
      else if (name === expected) score = 95;
      else if (label === String(runtime.label || '').toLowerCase()) score = 90;
      else if (desired && (name.includes(desired) || label.includes(desired))) score = 70;
      return { spec, score };
    }).sort((a, b) => b.score - a.score)[0];
    return match?.score ? { ...runtime, kernelSpec: match.spec } : runtime;
  });
}
function renderRuntimeSelector() {
  const selector = document.querySelector('#executor-selector');
  const runtimes = dss.runtimes.length ? dss.runtimes : [{ id: 'dss_builtin', label: 'DSS built-in Python' }];
  selector.innerHTML = runtimes.map(runtime => `<option value="${escapeHTML(runtime.id)}">${escapeHTML(runtime.label)}</option>`).join('');
  selector.value = runtimes.some(runtime => runtime.id === dss.activeRuntimeId) ? dss.activeRuntimeId : 'dss_builtin';
}
async function loadDssNotebook(notebook) {
  const payload = await dssRequest(`notebooks/${encodeURIComponent(notebook.name)}`);
  notebook.dssContent = payload.notebook;
  notebook.cells = cellsFromDss(payload.notebook);
  notebook.loaded = true;
  notebook.language = 'PYTHON';
  notebook.runtimeId = runtimeIdFor(payload.notebook.metadata?.kernelspec);
  const draft = loadDraft(localStorage, draftKey(notebook));
  if (draft?.cells?.length) showRecoveryChoice(notebook, draft, notebook.cells);
}
function showRecoveryChoice(notebook, draft, dssCells) {
  const changes = compareCells(draft.cells, dssCells);
  if (!changes.length) { clearDraft(notebook); return; }
  pendingRecovery = { notebook, draft, dssCells, changes };
  document.querySelector('#recovery-summary').textContent = `A local draft saved ${new Date(draft.savedAt).toLocaleString()} differs from the current DSS notebook (${changes.length} changed cell${changes.length === 1 ? '' : 's'}).`;
  document.querySelector('#recovery-diff-list').innerHTML = changes.map(change => `<li>${escapeHTML(change.summary)}</li>`).join('');
  document.querySelector('#recovery-modal').classList.remove('hidden');
}
async function loadDssWorkspace() {
  if (!isDssWebappRuntime()) return;
  dss.loading = true;
  try {
    const [notebookPayload, runtimePayload] = await Promise.all([
      dssRequest('notebooks'), dssRequest('python-runtimes'),
    ]);
    dss.enabled = true;
    dss.runtimes = runtimePayload.runtimes || [];
    await resolveDssRuntimeKernelSpecs();
    const savedLayout = savedNotebookLayout();
    const folderByNotebookId = new Map((savedLayout.notebooks || []).map(item => [item.id, item.folderId ?? null]));
    const notebooks = (notebookPayload.notebooks || []).map((item, index) => ({
      id: item.name, name: item.name, language: 'PYTHON', cells: [], open: index === 0,
      updatedAt: 0, folderId: folderByNotebookId.get(item.name) ?? null, remote: true, loaded: false, runtimeId: runtimeIdFor(item.kernelSpec),
    }));
    if (!notebooks.length) {
      dss.loading = false; dss.workspaceLoaded = true;
      setSavedState('No DSS notebooks yet');
      renderRuntimeSelector();
      return;
    }
    state.notebooks = { activeNotebookId: notebooks[0].id, folders: savedLayout.folders ?? [], notebooks };
    state.activeNotebookId = notebooks[0].id;
    await loadDssNotebook(notebooks[0]);
    state.cells = notebooks[0].cells;
    dss.activeRuntimeId = notebooks[0].runtimeId;
    dss.loading = false; dss.workspaceLoaded = true; resetHistory(); persistNotebooks(); renderRuntimeSelector(); renderWorkspace();
    setSavedState('Loaded from DSS');
  } catch (error) {
    dss.loading = false; dss.enabled = false; dss.workspaceLoaded = false;
    console.warn('Better Notebooks could not load native DSS notebooks.', error);
    setSavedState('DSS notebook load failed', true);
  }
}
function renderProjectContext() {
  document.querySelector('#crumb-project-name').textContent = projectContext.name;
  document.querySelector('#datasets-panel-title').textContent = projectContext.key
    ? `${projectContext.name.toUpperCase()} DATASETS`
    : 'PROJECT DATASETS';
  document.querySelector('#notebook-subtitle').textContent = projectContext.isDss
    ? `${projectContext.name} · Native DSS notebook view`
    : 'Browser-local notebook workspace';
  const notice = document.querySelector('#runtime-notice');
  if (notice) notice.innerHTML = projectContext.isDss
    ? '<strong>Native DSS mode.</strong> Changes save to this project’s Jupyter notebook. Run starts or reconnects to its DSS kernel.'
    : '<strong>Browser preview.</strong> Run outputs are illustrative until this webapp is opened inside DSS.';
}
async function loadProjectContext() {
  if (!isDssWebappRuntime()) return;
  try {
    const payload = await dssRequest('project-context');
    if (!payload.project?.name || !Array.isArray(payload.datasets)) throw new Error('Project context response is invalid');
    projectContext.name = payload.project.name;
    projectContext.key = payload.project.key || '';
    projectContext.isDss = true;
    DATASETS = payload.datasets.map((dataset, index) => ({
      name: dataset.name,
      kind: ['blue', 'orange', 'purple'][index % 3],
      type: dataset.type || 'Dataset',
      columns: Array.isArray(dataset.columns) ? dataset.columns : [],
      connection: dataset.connection || '', tableName: dataset.tableName || '',
    }));
    projectContext.connections = Array.isArray(payload.connections) ? payload.connections : [];
    const sqlConnections = projectContext.connections.filter(isSqlConnection);
    if (!sqlConnections.some(connection => connection.name === projectContext.sqlConnection)) projectContext.sqlConnection = sqlConnections[0]?.name || '';
    projectContext.managedConnection = projectContext.sqlConnection || projectContext.connections.find(connection => connection.name === 'filesystem_managed')?.name || 'filesystem_managed';
    renderProjectContext();
    renderDatasets(document.querySelector('#dataset-search').value);
    renderSqlConnectionSelector();
    renderLinkedDatasets();
  } catch (error) {
    console.warn('Better Notebooks could not load project context; using local examples.', error);
  }
}
function cellIndex(id) { return state.cells.findIndex(cell => cell.id === id); }
function getCell(id) { return state.cells.find(cell => cell.id === id); }
function newCell(type = 'python') { return { id: crypto.randomUUID(), type, source: type === 'markdown' ? '## New section' : type === 'sql' ? 'SELECT *\nFROM customers_enriched\nLIMIT 100' : '', meta: '', execution: { status: 'never', order: null, startedAt: null, finishedAt: null, durationMs: null } }; }

function symbolsBefore(cellId) {
  const symbols = new Map();
  state.cells.slice(0, Math.max(cellIndex(cellId), 0)).filter(cell => cell.type === 'python').forEach(cell => {
    cell.source.matchAll(/^\s*def\s+([A-Za-z_]\w*)\s*(\([^\n)]*\))/gm).forEach(match => symbols.set(match[1], { name: match[1], kind: 'function', detail: `${match[1]}${match[2]} · defined above` }));
    cell.source.matchAll(/^\s*class\s+([A-Za-z_]\w*)/gm).forEach(match => symbols.set(match[1], { name: match[1], kind: 'class', detail: `${match[1]} · class defined above` }));
    cell.source.matchAll(/^\s*([A-Za-z_]\w*)\s*=(?!=)\s*(.+)$/gm).forEach(match => {
      const rhs = match[2];
      const type = /dataiku\.Dataset\s*\(/.test(rhs) ? 'dataiku.Dataset'
        : /(?:\.get_dataframe\s*\(|pd\.DataFrame\s*\(|pandas\.DataFrame\s*\()/.test(rhs) ? 'pandas.DataFrame'
          : /SQLExecutor2\s*\(/.test(rhs) ? 'dataiku.SQLExecutor2'
            : /\[.*\]/.test(rhs) ? 'list' : /\{.*\}/.test(rhs) ? 'dict' : 'variable';
      symbols.set(match[1], { name: match[1], kind: 'variable', detail: `${match[1]} · ${type} defined above` });
    });
    cell.source.matchAll(/^\s*(?:from\s+\S+\s+import|import)\s+([A-Za-z_]\w*)(?:\s+as\s+([A-Za-z_]\w*))?/gm).forEach(match => { const name = match[2] || match[1]; symbols.set(name, { name, kind: 'variable', detail: `${name} · imported above` }); });
  });
  return [...symbols.values()].sort((left, right) => left.name.localeCompare(right.name));
}
function pythonCodeOnly(source) {
  const characters = [...source];
  const isIdentifier = value => /[A-Za-z0-9_]/.test(value || '');
  const escapedAt = index => {
    let slashes = 0; for (let cursor = index - 1; cursor >= 0 && source[cursor] === '\\'; cursor -= 1) slashes += 1;
    return slashes % 2 === 1;
  };
  for (let index = 0; index < characters.length;) {
    const character = source[index];
    if (character === '#') {
      while (index < characters.length && source[index] !== '\n') { characters[index] = ' '; index += 1; }
      continue;
    }
    if (character !== '"' && character !== "'") { index += 1; continue; }
    // Remove f/r/b/u prefixes too: otherwise `f"…"` leaves a phantom `f`
    // identifier after the literal itself is stripped.
    let prefixStart = index;
    while (prefixStart > 0 && /[fFrRbBuU]/.test(source[prefixStart - 1])) prefixStart -= 1;
    if (prefixStart < index && (prefixStart === 0 || !isIdentifier(source[prefixStart - 1]))) {
      for (let cursor = prefixStart; cursor < index; cursor += 1) characters[cursor] = ' ';
    }
    const delimiter = source.slice(index, index + 3) === character.repeat(3) ? character.repeat(3) : character;
    for (let cursor = 0; cursor < delimiter.length; cursor += 1) characters[index + cursor] = ' ';
    index += delimiter.length;
    while (index < characters.length) {
      if (source.slice(index, index + delimiter.length) === delimiter && !escapedAt(index)) {
        for (let cursor = 0; cursor < delimiter.length; cursor += 1) characters[index + cursor] = ' ';
        index += delimiter.length; break;
      }
      characters[index] = source[index] === '\n' ? '\n' : ' '; index += 1;
    }
  }
  return characters.join('');
}
function staticDiagnostics(cellId) {
  const cell = getCell(cellId); if (!cell || cell.type !== 'python') return [];
  const known = new Set(symbolsBefore(cellId).map(item => item.name));
  const builtin = new Set(['True', 'False', 'None', 'print', 'len', 'range', 'list', 'dict', 'set', 'str', 'int', 'float', 'sum', 'min', 'max', 'enumerate', 'zip']);
  const declared = new Set(); const findings = [];
  pythonCodeOnly(cell.source).split('\n').forEach((line, index) => {
    const assignment = line.match(/^\s*([A-Za-z_]\w*)\s*=/); if (assignment) declared.add(assignment[1]);
    const imported = line.match(/^\s*import\s+([A-Za-z_]\w*)(?:\s+as\s+([A-Za-z_]\w*))?/); if (imported) declared.add(imported[2] || imported[1]);
    const fromImport = line.match(/^\s*from\s+\S+\s+import\s+(.+)/); if (fromImport) fromImport[1].split(',').forEach(name => declared.add(name.trim().split(/\s+as\s+/).pop()));
    const functionDef = line.match(/^\s*(?:def|class)\s+([A-Za-z_]\w*)/); if (functionDef) declared.add(functionDef[1]);
    const words = line.match(/\b[A-Za-z_]\w*\b/g) || [];
    words.forEach(word => {
      if (known.has(word) || declared.has(word) || builtin.has(word) || /^(import|from|as|def|class|return|for|in|if|else|elif|while|and|or|not|is|with|try|except|pass|lambda|yield|await|async)$/i.test(word)) return;
      if (/^[A-Z]/.test(word) || line.includes(`.${word}`)) return;
      if (!findings.some(item => item.line === index + 1 && item.message.includes(word))) findings.push({ line: index + 1, column: line.indexOf(word) + 1, length: word.length, severity: 'warning', message: `“${word}” is not defined in an earlier cell` });
    });
  });
  return findings.slice(0, 6);
}
function formatCellSource(cell) {
  if (cell.type === 'sql') return cell.source.replace(/\s+/g, ' ').replace(/\b(select|from|where|group by|order by|limit|join|left join|inner join)\b/gi, value => value.toUpperCase()).replace(/\s+(FROM|WHERE|GROUP BY|ORDER BY|LIMIT|JOIN|LEFT JOIN|INNER JOIN)\s+/g, '\n$1 ');
  if (cell.type === 'python') return cell.source.split('\n').map(line => line.replace(/\s+$/g, '').replace(/^\t+/g, tabs => '  '.repeat(tabs.length))).join('\n').replace(/\n{3,}/g, '\n\n');
  return cell.source;
}
function notebookDocument() { return dssDocumentFor(activeNotebook()); }
function downloadNotebook(extension, contents, mime) {
  const anchor = document.createElement('a'); anchor.href = URL.createObjectURL(new Blob([contents], { type: mime })); anchor.download = `${activeNotebook().name.replace(/[^\w.-]+/g, '_')}.${extension}`; anchor.click(); setTimeout(() => URL.revokeObjectURL(anchor.href), 0);
}
function exportNotebook(kind) {
  if (kind === 'ipynb') return downloadNotebook('ipynb', JSON.stringify(notebookDocument(), null, 2), 'application/x-ipynb+json');
  const python = pythonExport(state.cells);
  downloadNotebook('py', python, 'text/x-python');
}

const datasetPanel = createDatasetPanel({ state, projectContext, getDatasets: () => DATASETS,
  dssRequest, escapeHTML, newCell, save, renderCells: () => renderCells(), focusCell, isSqlConnection });
const { sqlExecutionSource, renderDatasets, insertDatasetCell, selectDataset,
  renderLinkedDatasets, renderSqlConnectionSelector } = datasetPanel;
const assistantFeature = createAssistantFeature({
  aiAssistant, globalAssistant, dss, state, storageKey, getDatasets: () => DATASETS,
  isDssWebappRuntime, dssRequest, dssStreamRequest, activeNotebook, getCell, cellIndex, newCell,
  escapeHTML, markdownMarkup, renderCells: () => renderCells(), renderOutline, renderLinkedDatasets,
  renderWorkspace, setSavedState, queuePythonCheck, save, runtimeIdFor, saveDssNotebook, persistNotebooks,
  activeGlobalConversation, persistGlobalAssistantConversations,
});
const { loadAiModels, aiHelpMarkup, focusAiQuestion, askCellAi,
  resolveCellAiReview, stagedProposal, inlineProposalMarkup, stagedEditControlsMarkup,
  deleteGlobalAssistantConversation, renderGlobalAssistant, openGlobalAssistant,
  closeGlobalAssistant, sendGlobalAssistantQuestion, applyGlobalAssistantProposal,
  applyGlobalAssistantProposalChange, rejectGlobalAssistantProposalChange } = assistantFeature;
function outputMarkup(kind, cellId = '') {
  if (kind && typeof kind === 'object' && Array.isArray(kind.outputs)) {
    const rendered = [];
    let streamText = '';
    const flushStream = () => {
      if (!streamText) return;
      rendered.push(`<pre class="runtime-output stream">${escapeHTML(streamText)}</pre>`);
      streamText = '';
    };
    kind.outputs.forEach((output, outputIndex) => {
      if (output.output_type === 'stream') {
        streamText += outputText(output.text);
        return;
      }
      flushStream();
      if (output.output_type === 'error') {
        const summary = `${output.ename || 'Error'}: ${output.evalue || ''}`;
        const fullError = outputText([summary, ...(output.traceback || [])].join('\n'));
        rendered.push(`<section class="error-output"><header><div class="error-summary"><strong>${escapeHTML(output.ename || 'Execution error')}</strong><span>${escapeHTML(output.evalue || '')}</span></div></header><details><summary>Show traceback</summary><div class="traceback-box"><button data-copy-error="${escapeHTML(cellId)}-${outputIndex}" title="Copy error"><i class="copy-icon" aria-hidden="true"></i> Copy error</button><pre class="runtime-output">${escapeHTML(fullError)}</pre></div></details><textarea class="error-copy-source" hidden>${escapeHTML(fullError)}</textarea></section>`);
        return;
      }
      const dataframe = dataframeMarkup(output.data?.['text/html'], cellId);
      if (dataframe) {
        rendered.push(dataframe);
        return;
      }
      const rich = renderRichMime(output.data, `${cellId}-${outputIndex}`);
      if (rich) { rendered.push(rich); return; }
      const text = outputText(output.data?.['text/plain']);
      if (text) rendered.push(`<pre class="runtime-output">${escapeHTML(text)}</pre>`);
    });
    flushStream();
    const content = rendered.join('');
    return content;
  }
  if (kind === 'query') return `<div class="query-output success">Query completed · 5 rows returned</div>`;
  if (kind === 'table') return `<div class="output-header"><strong>customers</strong><span>6 rows × 5 columns</span><div class="output-controls"><button>⌕ Search</button><button>⇅ Sort</button><button>▤ Explore</button></div></div><div class="data-table-wrap"><table class="data-table"><thead><tr><th></th>${TABLE.columns.map(([name, type]) => `<th>${name}<span>${type}</span></th>`).join('')}</tr></thead><tbody>${TABLE.rows.map((row, index) => `<tr><td class="row-num">${index + 1}</td>${row.map(value => `<td>${value}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
  return '';
}
function updateRenderedCellOutput(cell) {
  const node = document.querySelector(`[data-id="${cell.id}"]`); if (!node) return;
  const aiContainer = node.querySelector('.cell-ai-container');
  if (aiContainer) aiContainer.innerHTML = aiHelpMarkup(cell);
  node.querySelector('.cell-output').innerHTML = cell.type === 'markdown' && !cell.markdownEditing
    ? `<div class="markdown-render" tabindex="0">${markdownMarkup(cell.source)}</div>`
    : outputMarkup(cell.output, cell.id);
  hydrateRichMime(node).catch(error => console.warn('Could not hydrate rich output.', error));
}
function updateRenderedRunState(cell) {
  const node = document.querySelector(`[data-id="${cell.id}"]`); if (!node) return;
  node.classList.toggle('running', Boolean(cell.running));
  const button = node.querySelector('.run-cell'); button.classList.toggle('is-running', Boolean(cell.running));
  button.title = cell.running ? 'Interrupt execution' : 'Run cell'; button.setAttribute('aria-label', button.title);
}
function renderCellMinimap() {
  const tracks = document.querySelector('#cell-minimap-tracks');
  if (!tracks) return;
  const executableCells = state.cells.filter(cell => cell.type !== 'markdown');
  tracks.innerHTML = executableCells.map((cell, index) => {
    const detail = executionState(cell);
    return `<button type="button" class="cell-minimap-track ${detail.status}" data-minimap-cell="${escapeHTML(cell.id)}" title="Code cell ${index + 1}: ${escapeHTML(executionLabel(cell) || 'Never run')}"></button>`;
  }).join('');
  document.querySelector('#minimap-last-run')?.toggleAttribute('disabled', !executableCells.some(cell => executionState(cell).finishedAt || executionState(cell).order));
  document.querySelector('#minimap-first-failed')?.toggleAttribute('disabled', !executableCells.some(cell => executionState(cell).status === 'failed'));
}
function refreshExecutionTimestamps() {
  state.cells.forEach(cell => {
    const detail = executionState(cell); const node = document.querySelector(`[data-id="${cell.id}"] .execution-meta-top`);
    if (!node || !['succeeded', 'failed', 'interrupted'].includes(detail.status)) return;
    const label = executionLabel(cell); const icon = executionIcon(detail.status);
    node.textContent = label ? `${icon ? `${icon} ` : ''}${label}` : '';
  });
  renderCellMinimap();
}
function dataframeMarkup(html, cellId = '') {
  if (!html) return '';
  const document = new DOMParser().parseFromString(outputText(html), 'text/html');
  const sourceTable = document.querySelector('table.dataframe');
  if (!sourceTable) return '';
  const renderRows = selector => [...sourceTable.querySelectorAll(selector)].map(row => `<tr>${[...row.cells].map((cell, index) => {
    const tag = cell.tagName.toLowerCase();
    const sort = tag === 'th' && row.parentElement.tagName === 'THEAD' && index ? ` data-sort-column="${index}" title="Sort by ${escapeHTML(cell.textContent || '')}"` : '';
    return `<${tag}${sort}>${escapeHTML(cell.textContent || '')}</${tag}>`;
  }).join('')}</tr>`).join('');
  const columnCount = sourceTable.querySelector('thead tr')?.cells.length ? sourceTable.querySelector('thead tr').cells.length - 1 : 0;
  const rowCount = sourceTable.querySelectorAll('tbody tr').length;
  return `<section class="dataframe-output"><header><strong>DataFrame</strong><span>${rowCount} rows × ${columnCount} columns</span><label class="dataframe-filter">⌕<input type="search" placeholder="Filter rows" aria-label="Filter DataFrame rows" /></label><button type="button" class="create-dataset" data-create-dataset-from-cell="${escapeHTML(cellId)}">Create dataset</button><button type="button" class="chart-dataframe">Chart</button><button type="button" class="explore-dataframe">Explore</button></header><div class="dataframe-table-wrap"><table class="rich-dataframe"><thead>${renderRows('thead tr')}</thead><tbody>${renderRows('tbody tr')}</tbody></table></div></section>`;
}
function markdownMarkup(source) { return renderMarkdown(source); }
function autoHeight(textarea) { textarea.style.height = 'auto'; textarea.style.height = `${Math.max(60, textarea.scrollHeight)}px`; }
const cellView = createCellView({
  state, getActiveNotebook: activeNotebook, getDatasets: () => DATASETS, getConnections: () => projectContext.connections, getProposal: stagedProposal,
  executionState, executionLabel, executionIcon, aiHelpMarkup, markdownMarkup, outputMarkup, escapeHTML,
  minimalReplacementEdit, stagedEditControlsMarkup, inlineProposalMarkup, symbolsBefore, updateCell, runCell,
  runAndAdvance, inspectInDssKernel, completeInDssKernel, staticDiagnostics, renderToolbar, renderOutline, renderCellMinimap,
});
const renderCells = () => cellView.render();
function renderToolbar() {
  const toolbar = document.querySelector('#batch-toolbar'); const count = state.selected.size;
  toolbar.classList.toggle('hidden', count === 0); document.querySelector('#selection-count').textContent = `${count} cell${count === 1 ? '' : 's'} selected`;
}
function renderOutline() {
  const list = document.querySelector('#outline-list');
  const headings = sectionModel(state.cells).headings;
  list.innerHTML = headings.length
    ? headings.map(heading => `<button class="outline-item level-${heading.level}" data-outline-id="${heading.cellId}"><span class="outline-section-toggle" data-collapse-heading="${heading.cellId}">${getCell(heading.cellId)?.collapsed ? '›' : '⌄'}</span>${escapeHTML(heading.title)}</button>`).join('')
    : '<p class="outline-empty">Add Markdown headings to build an outline.</p>';
}
const notebookNavigation = createNotebookNavigation({ state, dss, activeNotebook, escapeHTML,
  renderRuntimeSelector, resetHistory, persistNotebooks, renderWorkspace, switchNotebook,
  flushDssSave, setSavedState, dssRequest, cellsFromDss, runtimeIdFor, cloneCells, saveCoordinator });
const { renderNotebookNavigation, closeNotebook, renameActiveNotebook, renameNotebookInTree,
  renameFolderInTree, copyActiveNotebook, deleteActiveNotebook, addFolder } = notebookNavigation;
function renderWorkspace() { renderProjectContext(); renderNotebookNavigation(); renderSqlConnectionSelector(); renderDatasets(); renderLinkedDatasets(); renderCells(); }
window.setInterval(refreshExecutionTimestamps, 5000);
function updateCell(id, patch) { state.cells = NotebookCommands.updateCell(state.cells, id, patch); const cell = getCell(id); if (!cell) return; save(); queuePythonCheck(cell); renderOutline(); renderLinkedDatasets(); }
function insertAfter(id, cell = newCell()) { state.cells = NotebookCommands.insertCells(state.cells, cellIndex(id) + 1, [cell]); save(); renderCells(); focusCell(cell.id); }
function focusCell(id, preventScroll = false) {
  requestAnimationFrame(() => {
    BetterNotebookEditor.focus(id, preventScroll);
    // A cell run rebuilds CodeMirror and then restores the viewport over the
    // following layout frames. Focus once more after that work so Shift+Enter
    // always leaves the caret in the next executable cell.
    requestAnimationFrame(() => { if (state.activeCellId === id) BetterNotebookEditor.focus(id, preventScroll); });
  });
}
function setActiveCell(id) { state.activeCellId = id; document.querySelectorAll('.cell.active').forEach(cell => cell.classList.remove('active')); document.querySelector(`[data-id="${id}"]`)?.classList.add('active'); }
async function runCell(id) {
  const cell = getCell(id); if (!cell) return;
  if (dss.loading || (activeNotebook().remote && !dss.workspaceLoaded)) { setSavedState('Waiting for the native DSS notebook to finish loading…'); return false; }
  state.activeCellId = id;
  const startedAt = Date.now(); const started = performance.now();
  const order = nextExecutionOrder();
  if (cell.type === 'markdown') { cell.markdownEditing = false; setExecution(cell, { status: 'succeeded', order, startedAt, finishedAt: Date.now(), durationMs: 0 }); cell.meta = ''; save(); renderCells(); return true; }
  if (!activeNotebook().remote) { const durationMs = cell.type === 'sql' ? 180 : 240; cell.output = cell.type === 'sql' ? 'query' : 'table'; setExecution(cell, { status: 'succeeded', order, startedAt, finishedAt: Date.now(), durationMs }); cell.meta = ''; save(); renderCells(); return true; }
  setExecution(cell, { status: 'running', order, startedAt, finishedAt: null, durationMs: null }); cell.meta = ''; cell.running = true; renderCells();
  try {
    const source = cell.type === 'sql' ? sqlExecutionSource(cell.source) : cell.source;
    const result = await executeInDssKernel(activeNotebook(), source, outputs => {
      cell.output = { outputs: [...outputs] }; updateRenderedCellOutput(cell);
    });
    cell.output = { outputs: result.outputs };
    cell.dssCell = { ...(cell.dssCell || {}), outputs: result.outputs, execution_count: result.executionCount };
    const failed = result.outputs.some(output => output.output_type === 'error');
    cell.running = false;
    setExecution(cell, { status: failed ? 'failed' : 'succeeded', order: result.executionCount || order, startedAt, finishedAt: Date.now(), durationMs: performance.now() - started });
    cell.meta = ''; save(); renderCells(); setSavedState(failed ? 'Execution failed' : 'Executed in DSS', failed); return !failed;
  } catch (error) {
    cell.running = false; cell.output = { outputs: [{ output_type: 'error', ename: 'DSS execution error', evalue: error.message, traceback: [] }] };
    setExecution(cell, { status: 'failed', order, startedAt, finishedAt: Date.now(), durationMs: performance.now() - started });
    save(); renderCells(); setSavedState(`Execution failed: ${error.message}`, true); console.warn(error); return false;
  }
}
async function runAndAdvance(id) {
  const nextCodeCell = state.cells.slice(cellIndex(id) + 1).find(cell => cell.type !== 'markdown');
  const succeeded = await runCell(id);
  if (!succeeded) return;
  if (nextCodeCell) { setActiveCell(nextCodeCell.id); focusCell(nextCodeCell.id); return; }
  const newCodeCell = newCell('python'); newCodeCell.source = ''; state.cells.push(newCodeCell); state.activeCellId = newCodeCell.id; save(); renderCells(); focusCell(newCodeCell.id, true);
}
function selectCell(id, selected) { selected ? state.selected.add(id) : state.selected.delete(id); renderCells(); }
function duplicateSelected() { const selection = state.cells.filter(cell => state.selected.has(cell.id)); if (!selection.length) return; const last = Math.max(...selection.map(cell => cellIndex(cell.id))); const copies = selection.map(cell => ({ ...cell, id: crypto.randomUUID(), meta: '' })); state.cells = NotebookCommands.insertCells(state.cells, last + 1, copies); state.selected = new Set(copies.map(cell => cell.id)); save(); renderCells(); }
function copySelected(remove = false) { const selected = state.cells.filter(cell => state.selected.has(cell.id)); if (!selected.length) return; state.clipboard = selected.map(cell => ({ ...cell, id: crypto.randomUUID(), meta: '' })); if (remove) { state.cells = NotebookCommands.deleteCells(state.cells, state.selected); state.selected.clear(); } save(); renderCells(); }
function pasteCells(afterId) { if (!state.clipboard.length) return; const cells = state.clipboard.map(cell => ({ ...cell, id: crypto.randomUUID(), meta: '' })); const index = afterId ? cellIndex(afterId) + 1 : state.cells.length; state.cells = NotebookCommands.insertCells(state.cells, index, cells); state.selected = new Set(cells.map(cell => cell.id)); save(); renderCells(); }
function deleteSelected() { if (!state.selected.size) return; state.cells = NotebookCommands.deleteCells(state.cells, state.selected); state.selected.clear(); save(); renderCells(); }
function moveCellsToIndex(dragIds, insertionIndex) {
  state.cells = NotebookCommands.moveCells(state.cells, dragIds, insertionIndex);
  save(); renderCells();
}
async function runRelative(id, direction) {
  const index = cellIndex(id); const range = direction === 'above' ? state.cells.slice(0, index + 1) : state.cells.slice(index);
  for (const cell of range) if (!await runCell(cell.id)) break;
}
function clearCellOutput(id) { const cell = getCell(id); if (!cell) return; cell.output = ''; cell.meta = ''; cell.execution = { status: 'never', order: null, startedAt: null, finishedAt: null, durationMs: null }; cell.dssCell = { ...(cell.dssCell || {}), outputs: [], execution_count: null }; save(); renderCells(); }
function toggleSection(id, collapsed = null) {
  const cell = getCell(id);
  if (!cell || cell.type !== 'markdown' || !sectionModel(state.cells).sections.has(id)) return;
  cell.collapsed = collapsed == null ? !cell.collapsed : Boolean(collapsed);
  if (cell.collapsed) state.collapsedHeadings.add(id); else state.collapsedHeadings.delete(id);
  save(false);
  renderCells();
}
async function restartKernel() {
  if (!dss.kernel) { setSavedState('Kernel will start when you run a cell'); return; }
  try { await jupyterRequest(`api/kernels/${encodeURIComponent(dss.kernel.kernelId)}/restart`, { method: 'POST', body: '{}' }); dss.kernel.socket.close(); dss.kernel = null; setKernelStatus('Restarted', 'idle'); setSavedState('Kernel restarted'); }
  catch (error) { setSavedState(`Kernel restart failed: ${error.message}`, true); }
}
async function restartKernelWithRuntime(notebook) {
  const previousKernel = dss.kernel;
  setKernelStatus('Starting…', 'busy');
  if (previousKernel?.socket) previousKernel.socket.close();
  dss.kernel = null;
  // A Jupyter restart retains the old kernelspec. Close the existing DSS
  // session and create a fresh one so the selected code environment is real.
  if (previousKernel?.dssSessionId) {
    try { await jupyterRequest(`api/sessions/${encodeURIComponent(previousKernel.dssSessionId)}`, { method: 'DELETE' }); }
    catch (error) { console.warn('Could not close the previous kernel session.', error); }
  }
  await connectDssKernel(notebook);
  setKernelStatus('Connected', 'connected');
}
function closeCellMenus() {
  document.querySelectorAll('.cell.more-open, .cell.cell-menu-open').forEach(cell => {
    cell.classList.remove('more-open', 'cell-menu-open');
    cell.querySelector('.cell-type')?.classList.remove('open');
  });
}

cellsEl.addEventListener('input', event => {
  const aiQuestion = event.target.closest('[data-ai-question]');
  if (aiQuestion) { const cell = getCell(aiQuestion.dataset.aiQuestion); if (cell) cell.ai = { ...(cell.ai || {}), question: aiQuestion.value }; return; }
  if (!event.target.matches('.code-input')) return;
  autoHeight(event.target); updateCell(event.target.closest('.cell').dataset.id, { source: event.target.value });
});
cellsEl.addEventListener('keydown', event => {
  const question = event.target.closest('[data-ai-question]');
  if (!question || event.key !== 'Enter' || event.isComposing) return;
  // Keep the native textarea behaviour for Shift+Enter. The global notebook
  // shortcut below must not reinterpret it as "run and advance".
  if (event.shiftKey) { event.stopPropagation(); return; }
  event.preventDefault();
  const id = question.dataset.aiQuestion;
  askCellAi(id, question.value.trim() || 'Improve this cell while preserving its intent.');
});
cellsEl.addEventListener('change', event => { if (event.target.matches('.cell-check')) selectCell(event.target.closest('.cell').dataset.id, event.target.checked); });
cellsEl.addEventListener('click', event => {
  const cell = event.target.closest('.cell'); if (!cell) return; const id = cell.dataset.id;
  setActiveCell(id);
  if (event.target.closest('.ai-help')) { const target = getCell(id); target.ai = { ...(target.ai || {}), open: true, loading: false, error: '' }; renderCells(); focusAiQuestion(id); return; }
  if (event.target.closest('[data-ai-close]')) { const target = getCell(id); target.ai = { ...(target.ai || {}), open: false }; renderCells(); return; }
  const aiReviewAction = event.target.closest('[data-ai-review-action]');
  if (aiReviewAction) { resolveCellAiReview(id, aiReviewAction.dataset.aiReviewAction === 'accept'); return; }
  const aiPrompt = event.target.closest('[data-ai-prompt]');
  if (aiPrompt) { askCellAi(id, aiPrompt.dataset.aiPrompt); return; }
  const aiSend = event.target.closest('[data-ai-send]');
  if (aiSend) { const question = cell.querySelector(`[data-ai-question="${id}"]`)?.value.trim() || 'Improve this cell while preserving its intent.'; askCellAi(id, question); return; }
  if (event.target.closest('[data-toggle-section]')) { toggleSection(id); return; }
  if (event.target.closest('.run-cell')) {
    const current = getCell(id);
    if (current.running) interruptDssExecution().catch(error => setSavedState(`Interrupt failed: ${error.message}`, true));
    else runCell(id);
  }
  if (event.target.closest('.delete-cell')) { state.selected = new Set([id]); deleteSelected(); }
  if (event.target.closest('.more-cell')) {
    const shouldOpen = !cell.classList.contains('more-open');
    closeCellMenus();
    cell.classList.toggle('more-open', shouldOpen);
  }
  const action = event.target.closest('[data-cell-action]')?.dataset.cellAction;
  if (action === 'run-above') runRelative(id, 'above');
  if (action === 'run-below') runRelative(id, 'below');
  if (action === 'clear-output') clearCellOutput(id);
  if (action === 'format') { const target = getCell(id); target.source = formatCellSource(target); save(); renderCells(); focusCell(id, true); }
  if (event.target.closest('.cell-type-selector')) {
    const typeMenu = cell.querySelector('.cell-type');
    const shouldOpen = !typeMenu.classList.contains('open');
    closeCellMenus();
    typeMenu.classList.toggle('open', shouldOpen);
    cell.classList.toggle('cell-menu-open', shouldOpen);
  }
  const typeOption = event.target.closest('[data-cell-type]');
  if (typeOption) { const target = getCell(id); target.type = typeOption.dataset.cellType; target.markdownEditing = target.type === 'markdown'; target.output = ''; target.meta = ''; save(); queuePythonCheck(target); renderCells(); focusCell(id, true); }
  if (event.target.closest('.markdown-render')) { const target = getCell(id); target.markdownEditing = true; save(false); renderCells(); focusCell(id, true); return; }
});
document.addEventListener('click', event => {
  if (!event.target.closest('.cell-type, .more-cell, .cell-more-menu')) closeCellMenus();
  if (!event.target.closest('.cell-ai-panel, .ai-help')) {
    const openAi = state.cells.filter(cell => cell.ai?.open);
    if (openAi.length) { openAi.forEach(cell => { cell.ai = { ...cell.ai, open: false }; }); renderCells(); }
  }
});
cellsEl.addEventListener('focusin', event => { const cell = event.target.closest('.cell'); if (cell) setActiveCell(cell.dataset.id); });
// Markdown stays in edit mode after it is opened. Running the cell explicitly
// renders it again, so cell controls remain reachable while editing.
cellsEl.addEventListener('click', event => { const button = event.target.closest('[data-insert-after]'); if (button) insertAfter(button.dataset.insertAfter, newCell(button.dataset.insertType)); });
const dragController = createDragController({ cellsEl, state, getCell, escapeHTML, moveCellsToIndex });
dragController.bindEvents();
const clearPointerDrag = () => dragController.clear();

function renderExecutionControls() {
  document.querySelector('#run-all').disabled = execution.runningAll;
  document.querySelector('#run-all').innerHTML = execution.runningAll ? '<span>◌</span> Running all' : '<span>▶</span> Run all';
  document.querySelector('#stop-run-all').classList.toggle('hidden', !execution.runningAll);
}
document.querySelector('#run-all').addEventListener('click', async () => {
  if (execution.runningAll) return;
  execution.runningAll = true; execution.stopRequested = false; renderExecutionControls();
  state.cells.filter(cell => cell.type !== 'markdown').forEach(cell => setExecution(cell, { status: 'queued', startedAt: null, finishedAt: null, durationMs: null }));
  renderCells();
  let ran = 0;
  for (const cell of state.cells) {
    if (execution.stopRequested) {
      if (executionState(cell).status === 'queued') setExecution(cell, { status: 'never' });
      break;
    }
    const succeeded = await runCell(cell.id); ran += 1;
    if (!succeeded) { setSavedState(`Run all stopped after cell ${ran} because it failed`, true); break; }
  }
  if (execution.stopRequested) setSavedState(`Run all stopped after ${ran} cell${ran === 1 ? '' : 's'}`);
  state.cells.filter(cell => executionState(cell).status === 'queued').forEach(cell => setExecution(cell, { status: 'never' }));
  execution.runningAll = false; save(); renderCells(); renderExecutionControls();
});
document.querySelector('#stop-run-all').addEventListener('click', () => { execution.stopRequested = true; setSavedState('Stopping after the current cell…'); });
document.querySelector('#notebook-download')?.addEventListener('click', () => {
  document.querySelector('#notebook-download-menu')?.classList.toggle('hidden');
  document.querySelector('#notebook-actions-menu')?.classList.add('hidden');
});
document.querySelector('#notebook-actions')?.addEventListener('click', () => {
  document.querySelector('#notebook-actions-menu')?.classList.toggle('hidden');
  document.querySelector('#notebook-download-menu')?.classList.add('hidden');
});
document.querySelector('#restart-kernel-button')?.addEventListener('click', () => restartKernel());
async function handleNotebookMenuAction(event) {
  const action = event.target.dataset.notebookAction; if (!action) return;
  document.querySelector('#notebook-download-menu')?.classList.add('hidden');
  document.querySelector('#notebook-actions-menu')?.classList.add('hidden');
  if (action === 'export-ipynb') exportNotebook('ipynb');
  if (action === 'export-py') exportNotebook('py');
  if (action === 'copy-python') { await navigator.clipboard?.writeText(state.cells.filter(cell => cell.type !== 'markdown').map(cell => cell.source).join('\n\n# %%\n\n')); setSavedState('Python cells copied'); }
  if (action === 'clear-outputs') { state.cells.forEach(cell => { cell.output = ''; cell.meta = ''; cell.execution = { status: 'never', order: null, startedAt: null, finishedAt: null, durationMs: null }; cell.dssCell = { ...(cell.dssCell || {}), outputs: [], execution_count: null }; }); save(); renderCells(); }
  if (action === 'restart-kernel') restartKernel();
  if (action === 'collapse-all') { const sections = sectionModel(state.cells); state.cells.filter(cell => sections.sections.get(cell.id)?.collapsedCount).forEach(cell => { cell.collapsed = true; state.collapsedHeadings.add(cell.id); }); save(false); renderCells(); }
  if (action === 'expand-all') { state.cells.forEach(cell => { cell.collapsed = false; }); state.collapsedHeadings.clear(); save(false); renderCells(); }
}
document.querySelector('#notebook-download-menu')?.addEventListener('click', handleNotebookMenuAction);
document.querySelector('#notebook-actions-menu')?.addEventListener('click', handleNotebookMenuAction);
document.addEventListener('click', event => {
  if (!event.target.closest('#notebook-download, #notebook-download-menu')) document.querySelector('#notebook-download-menu')?.classList.add('hidden');
  if (!event.target.closest('#notebook-actions, #notebook-actions-menu')) document.querySelector('#notebook-actions-menu')?.classList.add('hidden');
});
document.querySelector('#dataset-search').addEventListener('input', event => renderDatasets(event.target.value));
document.querySelector('#refresh-datasets')?.addEventListener('click', loadProjectContext);
document.querySelector('#retry-save')?.addEventListener('click', async () => {
  if (!activeNotebook()?.remote) return;
  try { await flushDssSave(activeNotebook()); }
  catch (error) { saveFailure = error; setSavedState('Save failed — retry', true); }
});
document.querySelector('#executor-selector').addEventListener('change', async event => {
  const requestedRuntime = event.target.value;
  const notebook = activeNotebook();
  const previousRuntime = notebook?.runtimeId || dss.activeRuntimeId;
  if (requestedRuntime === previousRuntime) return;
  if (!dss.enabled || !notebook?.remote) {
    dss.activeRuntimeId = requestedRuntime;
    if (notebook) notebook.runtimeId = requestedRuntime;
    setSavedState('Runtime selected for the next DSS notebook');
    return;
  }
  const requestedLabel = dss.runtimes.find(runtime => runtime.id === requestedRuntime)?.label || requestedRuntime;
  if (!window.confirm(`Switch to ${requestedLabel}? This restarts the Python kernel and clears all variables and in-memory outputs.`)) {
    event.target.value = previousRuntime;
    return;
  }
  try {
    event.target.disabled = true;
    dss.activeRuntimeId = requestedRuntime; notebook.runtimeId = requestedRuntime;
    setSavedState('Saving environment and restarting kernel…');
    await restartKernelWithRuntime(notebook);
    setSavedState(`Kernel restarted with ${requestedLabel}`);
  } catch (error) {
    dss.activeRuntimeId = previousRuntime; notebook.runtimeId = previousRuntime; event.target.value = previousRuntime;
    // connectDssKernel persists the requested kernelspec before creating its
    // session. Restore the previous one too, otherwise every later load would
    // retry the failed runtime even though the selector shows the old value.
    try { await flushDssSave(notebook); }
    catch (rollbackError) { console.warn('Could not restore the previous runtime after a failed switch.', rollbackError); }
    setKernelStatus('Runtime switch failed', 'error');
    setSavedState(`Runtime switch failed: ${error.message}`, true); console.warn(error);
  } finally { event.target.disabled = false; }
});
assistantFeature.bindEvents();
document.querySelector('#sql-executor-selector').addEventListener('change', event => {
  projectContext.sqlConnection = event.target.value;
  if (projectContext.sqlConnection) projectContext.managedConnection = projectContext.sqlConnection;
  setSavedState(projectContext.sqlConnection ? `SQL connection: ${projectContext.sqlConnection}` : 'No SQL connection selected');
});
document.querySelector('#dataset-list').addEventListener('click', event => { const dataset = event.target.closest('[data-dataset]'); if (dataset) selectDataset(dataset.dataset.dataset); });
document.querySelector('#dataset-inspector')?.addEventListener('click', event => {
  const python = event.target.closest('[data-insert-dataset]'); if (python) { const dataset = DATASETS.find(item => item.name === python.dataset.insertDataset); if (dataset) insertDatasetCell(dataset); return; }
  const sql = event.target.closest('[data-insert-dataset-sql]'); if (sql) { const dataset = DATASETS.find(item => item.name === sql.dataset.insertDatasetSql); if (dataset) insertDatasetCell(dataset, 'sql'); }
});
document.querySelector('#new-notebook-button').addEventListener('click', async () => {
  if (dss.enabled) {
    const name = `Untitled notebook ${state.notebooks.notebooks.length + 1}`;
    setSavedState('Creating notebook in DSS…');
    try {
      const payload = await dssRequest('notebooks', { method: 'POST', body: JSON.stringify({ name, runtimeId: dss.activeRuntimeId }) });
      const notebook = {
        id: name, name, language: 'PYTHON', cells: cellsFromDss(payload.notebook), open: true,
        updatedAt: Date.now(), folderId: null, remote: true, loaded: true, dssContent: payload.notebook,
        runtimeId: runtimeIdFor(payload.notebook.metadata?.kernelspec),
      };
      state.notebooks.notebooks.push(notebook); state.activeNotebookId = notebook.id; state.cells = notebook.cells;
      state.selected.clear(); state.activeCellId = notebook.cells[0]?.id || null; resetHistory(); renderWorkspace();
      setSavedState('Created in DSS'); if (notebook.cells[0]) focusCell(notebook.cells[0].id);
    } catch (error) { setSavedState(`Create failed: ${error.message}`, true); console.warn(error); }
    return;
  }
  const number = state.notebooks.notebooks.length + 1; const notebook = { id: crypto.randomUUID(), name: `Untitled notebook ${number}`, language: 'PYTHON', cells: [newCell('python')], open: true, updatedAt: Date.now(), folderId: null }; notebook.cells[0].source = ''; state.notebooks.notebooks.push(notebook); state.activeNotebookId = notebook.id; state.cells = notebook.cells; state.selected.clear(); state.activeCellId = notebook.cells[0].id; resetHistory(); persistNotebooks(); renderWorkspace(); focusCell(notebook.cells[0].id);
});
document.querySelector('#notebook-tree').addEventListener('click', event => { const item = event.target.closest('[data-notebook-id]'); if (item) switchNotebook(item.dataset.notebookId); });
document.querySelector('#notebook-tree').addEventListener('dblclick', event => { const row = event.target.closest('[data-drag-notebook-id]'); const folder = event.target.closest('[data-folder-id]'); if (row) renameNotebookInTree(row.dataset.dragNotebookId); else if (folder) renameFolderInTree(folder.dataset.folderId); });
document.querySelector('#notebook-tree').addEventListener('dragstart', event => { const row = event.target.closest('[data-drag-notebook-id]'); if (!row) return; event.dataTransfer.setData('text/plain', row.dataset.dragNotebookId); event.dataTransfer.effectAllowed = 'move'; row.classList.add('dragging'); });
document.querySelector('#notebook-tree').addEventListener('dragend', () => document.querySelectorAll('.folder-label.drop-target, .project-notebook-row.dragging').forEach(node => node.classList.remove('drop-target', 'dragging')));
document.querySelector('#notebook-tree').addEventListener('dragover', event => { const folder = event.target.closest('[data-folder-id]'); if (!folder) return; event.preventDefault(); event.dataTransfer.dropEffect = 'move'; document.querySelectorAll('.folder-label.drop-target').forEach(node => node.classList.remove('drop-target')); folder.classList.add('drop-target'); });
document.querySelector('#notebook-tree').addEventListener('dragleave', event => event.target.closest('[data-folder-id]')?.classList.remove('drop-target'));
document.querySelector('#notebook-tree').addEventListener('drop', event => { const folder = event.target.closest('[data-folder-id]'); if (!folder) return; event.preventDefault(); const notebook = state.notebooks.notebooks.find(item => item.id === event.dataTransfer.getData('text/plain')); if (!notebook) return; notebook.folderId = folder.dataset.folderId === 'root' ? null : folder.dataset.folderId; notebook.updatedAt = Date.now(); persistNotebooks(); renderNotebookNavigation(); });
document.querySelector('#recent-notebook-list').addEventListener('click', event => { const item = event.target.closest('[data-notebook-id]'); if (item) switchNotebook(item.dataset.notebookId); });
document.querySelector('#notebook-tabs').addEventListener('click', event => { const close = event.target.closest('.close-tab'); if (close) { closeNotebook(close.closest('[data-notebook-id]').dataset.notebookId); return; } const item = event.target.closest('[data-notebook-id]'); if (item) switchNotebook(item.dataset.notebookId); });
document.querySelector('#notebooks-section-toggle').addEventListener('click', () => document.querySelector('.explorer-section').classList.toggle('collapsed'));
document.querySelector('#recents-section-toggle').addEventListener('click', () => document.querySelector('.recents-section').classList.toggle('collapsed'));
document.querySelector('#rename-notebook-button').addEventListener('click', renameActiveNotebook);
document.querySelector('#notebook-title').addEventListener('dblclick', renameActiveNotebook);
document.querySelector('#copy-notebook-button').addEventListener('click', copyActiveNotebook);
document.querySelector('#delete-notebook-button').addEventListener('click', deleteActiveNotebook);
document.querySelector('#new-folder-button').addEventListener('click', addFolder);
document.querySelector('#explorer-view-button').addEventListener('click', () => { document.querySelector('.sidebar').classList.remove('outline-view'); document.querySelector('.sidebar').classList.add('explorer-view'); document.querySelector('#explorer-view-button').classList.add('active'); document.querySelector('#outline-view-button').classList.remove('active'); });
document.querySelector('#outline-view-button').addEventListener('click', () => { document.querySelector('.sidebar').classList.remove('explorer-view'); document.querySelector('.sidebar').classList.add('outline-view'); document.querySelector('#outline-view-button').classList.add('active'); document.querySelector('#explorer-view-button').classList.remove('active'); });
document.querySelector('#sidebar-collapse-button').addEventListener('click', () => { document.querySelector('.sidebar').classList.toggle('collapsed'); document.querySelector('.app-shell').classList.toggle('sidebar-collapsed'); });
document.querySelector('#data-panel-toggle')?.addEventListener('click', event => {
  const shell = document.querySelector('.app-shell'); const collapsed = shell.classList.toggle('data-panel-collapsed');
  event.currentTarget.setAttribute('aria-pressed', String(collapsed));
  event.currentTarget.setAttribute('aria-label', collapsed ? 'Show project datasets' : 'Hide project datasets');
  event.currentTarget.title = collapsed ? 'Show project datasets' : 'Hide project datasets';
  event.currentTarget.textContent = collapsed ? '▰' : '▱';
});
function initialisePanelResizers() {
  const shell = document.querySelector('.app-shell');
  const saved = (() => { try { return JSON.parse(localStorage.getItem(storageKey('panel-widths'))) || {}; } catch { return {}; } })();
  const apply = (side, width) => {
    const clamped = Math.round(Math.max(side === 'left' ? 180 : 220, Math.min(side === 'left' ? 420 : 440, width)));
    shell.style.setProperty(side === 'left' ? '--left-panel-width' : '--right-panel-width', `${clamped}px`);
    saved[side] = clamped;
    localStorage.setItem(storageKey('panel-widths'), JSON.stringify(saved));
  };
  if (Number.isFinite(saved.left)) apply('left', saved.left);
  if (Number.isFinite(saved.right)) apply('right', saved.right);
  document.querySelectorAll('[data-panel-resizer]').forEach(handle => {
    handle.addEventListener('pointerdown', event => {
      if (window.matchMedia('(max-width: 1050px)').matches) return;
      const side = handle.dataset.panelResizer;
      const startX = event.clientX;
      const startWidth = parseFloat(getComputedStyle(shell).getPropertyValue(side === 'left' ? '--left-panel-width' : '--right-panel-width'));
      handle.setPointerCapture(event.pointerId);
      document.body.classList.add('resizing-panels');
      const move = pointer => apply(side, startWidth + (side === 'left' ? pointer.clientX - startX : startX - pointer.clientX));
      const stop = pointer => {
        handle.releasePointerCapture?.(pointer.pointerId);
        document.body.classList.remove('resizing-panels');
        handle.removeEventListener('pointermove', move);
        handle.removeEventListener('pointerup', stop);
        handle.removeEventListener('pointercancel', stop);
      };
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', stop);
      handle.addEventListener('pointercancel', stop);
    });
  });
}
initialisePanelResizers();
const folderModal = document.querySelector('#folder-modal');
const closeFolderModal = () => { folderModal.classList.add('hidden'); document.querySelector('#folder-form').reset(); };
document.querySelector('#close-folder-modal').addEventListener('click', closeFolderModal);
document.querySelector('#cancel-folder').addEventListener('click', closeFolderModal);
folderModal.addEventListener('click', event => { if (event.target === folderModal) closeFolderModal(); });
document.querySelector('#folder-form').addEventListener('submit', event => { event.preventDefault(); const name = document.querySelector('#folder-name-input').value.trim(); if (!name) return; state.notebooks.folders.push({ id: crypto.randomUUID(), name }); persistNotebooks(); renderNotebookNavigation(); closeFolderModal(); });
document.querySelector('#outline-toggle').addEventListener('click', () => document.querySelector('.sidebar').classList.toggle('outline-collapsed'));
document.querySelector('#outline-list').addEventListener('click', event => {
  const collapsed = event.target.closest('[data-collapse-heading]');
  if (collapsed) { toggleSection(collapsed.dataset.collapseHeading); return; }
  document.querySelector(`[data-id="${event.target.closest('[data-outline-id]')?.dataset.outlineId}"]`)?.scrollIntoView({ behavior:'smooth', block:'center' });
});
document.querySelector('#dismiss-notice').addEventListener('click', event => event.target.closest('.notice').remove());
createDataframeExplorer({ cellsEl, dss, projectContext, getCell, escapeHTML, setSavedState,
  dssRequest, newCell, insertAfter, loadProjectContext }).bindEvents();
function revealCell(id) {
  const cell = getCell(id); if (!cell) return;
  const sections = sectionModel(state.cells);
  let expanded = false;
  state.cells.forEach(candidate => {
    const section = sections.sections.get(candidate.id);
    const index = cellIndex(id);
    if (candidate.collapsed && section && index > section.start && index < section.end) { candidate.collapsed = false; expanded = true; }
  });
  if (expanded) { save(false); renderCells(); }
  const scroll = () => {
    setActiveCell(id);
    document.querySelector(`[data-id="${id}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };
  requestAnimationFrame(() => window.setTimeout(scroll, expanded ? 35 : 0));
}
document.querySelector('#cell-minimap')?.addEventListener('click', event => {
  const track = event.target.closest('[data-minimap-cell]'); if (track) { revealCell(track.dataset.minimapCell); return; }
  if (event.target.closest('#minimap-last-run')) {
    const recent = state.cells.filter(cell => cell.type !== 'markdown' && (executionState(cell).finishedAt || executionState(cell).order)).sort((left, right) => (executionState(right).finishedAt || 0) - (executionState(left).finishedAt || 0))[0];
    if (recent) revealCell(recent.id);
  }
  if (event.target.closest('#minimap-first-failed')) { const failed = state.cells.find(cell => cell.type !== 'markdown' && executionState(cell).status === 'failed'); if (failed) revealCell(failed.id); }
});
const dataframeModal = document.querySelector('#dataframe-modal');
const closeDataframeModal = () => dataframeModal?.classList.add('hidden');
document.querySelector('#close-dataframe-modal')?.addEventListener('click', closeDataframeModal);
dataframeModal?.addEventListener('click', event => { if (event.target === dataframeModal) closeDataframeModal(); });
document.querySelector('#cell-search')?.addEventListener('input', event => {
  state.searchQuery = event.target.value.trim().toLowerCase(); state.searchIndex = 0;
  const matches = state.cells.filter(cell => state.searchQuery && cell.source.toLowerCase().includes(state.searchQuery));
  document.querySelector('#cell-search-count').textContent = state.searchQuery ? `${matches.length} match${matches.length === 1 ? '' : 'es'}` : '';
  document.querySelectorAll('.cell.search-match').forEach(cell => cell.classList.remove('search-match'));
  matches.forEach(cell => document.querySelector(`[data-id="${cell.id}"]`)?.classList.add('search-match'));
  if (matches[0]) document.querySelector(`[data-id="${matches[0].id}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
});
document.querySelector('#cell-search')?.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || !state.searchQuery) return;
  const matches = state.cells.filter(cell => cell.source.toLowerCase().includes(state.searchQuery)); if (!matches.length) return;
  event.preventDefault(); state.searchIndex = (state.searchIndex + 1) % matches.length;
  document.querySelector(`[data-id="${matches[state.searchIndex].id}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
});
document.querySelector('#batch-toolbar').addEventListener('click', async event => { const action = event.target.dataset.batchAction; if (!action) return; if (action === 'run') { for (const cell of state.cells.filter(cell => state.selected.has(cell.id))) if (!await runCell(cell.id)) break; } if (action === 'duplicate') duplicateSelected(); if (action === 'copy') copySelected(); if (action === 'cut') copySelected(true); if (action === 'delete') deleteSelected(); if (action === 'clear') { state.selected.clear(); renderCells(); } });
document.querySelector('.workspace').addEventListener('click', event => { if (!state.selected.size || event.target.closest('.cell, button, textarea, input, .batch-toolbar')) return; state.selected.clear(); renderCells(); });
const settingsModal = document.querySelector('#settings-modal');
const closeSettings = () => settingsModal.classList.add('hidden');
document.querySelector('#settings-button').addEventListener('click', () => settingsModal.classList.remove('hidden'));
document.querySelector('#close-settings').addEventListener('click', closeSettings);
document.querySelector('#done-settings').addEventListener('click', closeSettings);
settingsModal.addEventListener('click', event => { if (event.target === settingsModal) closeSettings(); });
document.querySelector('#restore-recovery-draft')?.addEventListener('click', () => {
  if (!pendingRecovery) return;
  pendingRecovery.notebook.cells = pendingRecovery.draft.cells; state.cells = pendingRecovery.draft.cells;
  document.querySelector('#recovery-modal')?.classList.add('hidden'); setSavedState('Recovery draft restored — saving to DSS…'); save(false); renderWorkspace(); pendingRecovery = null;
});
document.querySelector('#use-dss-version')?.addEventListener('click', () => {
  if (!pendingRecovery) return;
  clearDraft(pendingRecovery.notebook); document.querySelector('#recovery-modal')?.classList.add('hidden'); setSavedState('Using current DSS version'); pendingRecovery = null;
});
document.addEventListener('keydown', async event => {
  const mod = event.metaKey || event.ctrlKey;
  if (event.key === 'Escape') { clearPointerDrag(); closeCellMenus(); closeSettings(); closeFolderModal(); closeDataframeModal(); return; }
  if (event.shiftKey && event.key === 'Enter' && !event.isComposing) { if (event.target.closest?.('.cm-editor, [data-ai-question], #global-ai-input')) return; event.preventDefault(); const cell = document.activeElement.closest?.('.cell'); if (cell) await runAndAdvance(cell.dataset.id); return; }
  // A focused CodeMirror editor owns its own undo stack. Let it handle Cmd/Ctrl+Z
  // so the edit is undone in place and the cursor never leaves the cell.
  if (mod && event.key.toLowerCase() === 'z' && event.target.closest?.('.cm-editor')) return;
  if (mod && event.key.toLowerCase() === 'z') { event.preventDefault(); undo(); if (state.activeCellId) focusCell(state.activeCellId, true); return; }
  if (mod && event.key === 'Enter') { if (event.target.closest?.('.cm-editor')) return; event.preventDefault(); (state.selected.size ? [...state.selected] : [document.activeElement.closest?.('.cell')?.dataset.id]).filter(Boolean).forEach(runCell); }
  if (mod && event.key.toLowerCase() === 'c' && state.selected.size) { event.preventDefault(); copySelected(); }
  if (mod && event.key.toLowerCase() === 'x' && state.selected.size) { event.preventDefault(); copySelected(true); }
  if (mod && event.key.toLowerCase() === 'v' && state.clipboard.length && !document.activeElement.matches('.code-input')) { event.preventDefault(); pasteCells(); }
  if (event.key === 'Backspace' && state.selected.size && !document.activeElement.matches('.code-input')) { event.preventDefault(); deleteSelected(); }
});

async function startDssIntegration() {
  if (window.location.pathname.endsWith('/standalone.html')) {
    dss.loading = false;
    setSavedState('Saved locally');
    return;
  }
  dss.loading = true;
  setSavedState('Connecting to DSS project…');
  const deadline = Date.now() + 5000;
  while (!isDssWebappRuntime() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
  if (!isDssWebappRuntime()) {
    dss.loading = false;
    setSavedState('DSS bridge unavailable — native project data was not loaded', true);
    return;
  }
  await Promise.all([loadProjectContext(), loadDssWorkspace(), loadAiModels()]);
}
state.activeNotebookId = state.notebooks.activeNotebookId || state.notebooks.notebooks[0].id;
state.cells = activeNotebook().cells;
// Start native discovery before constructing editors. A third-party editor
// rendering failure must never leave the page looking like browser preview
// while silently preventing the DSS project handshake.
resetHistory(); startDssIntegration(); renderWorkspace(); renderExecutionControls();
