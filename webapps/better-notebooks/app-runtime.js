import { safeStorage } from './modules/browser-storage.js';
import { createHandoff } from './features/notebooks/handoff.js';
import { historyFor } from './domain/reproducibility.js';
import { createCheckpoints } from './features/execution/checkpoints.js';
import { createValidationDialog } from './features/execution/validation.js';
import { createVerification, evaluateChecks } from './features/execution/verification.js';
import { createSymbolNavigation } from './features/cells/symbol-navigation.js';
import { inspectionExpression, inspectionResult } from './features/execution/inspection.js';
import { showDebug } from './features/execution/debugging.js';
import { createDependencyView } from './features/execution/dependency-view.js';
import { createVariableExplorer } from './features/execution/variable-explorer.js';
import * as BetterNotebookEditor from './editor.js';
import { hydrateRichMime, renderRichMime } from './mime-renderers.js';
import { createNotebookState, recordHistory, resetHistory as resetNotebookHistory, restoreHistory } from './notebook-state.js';
import { compareCells, loadDraft, removeDraft, restoreDraft, saveDraft } from './recovery-drafts.js';
import { pythonExport } from './modules/notebook-export.js';
import { createKernelService } from './features/execution/kernel-service.js';
import { createDatasetPanel } from './features/datasets/dataset-panel.js';
import { createDataframeExplorer } from './features/outputs/dataframe-explorer.js';
import { createOutputRenderer } from './features/outputs/output-renderer.js';
import { createNotebookNavigation } from './features/notebooks/navigation.js';
import { bindPanelLayout } from './features/layout/panels.js';
import { nativeDisplayMetadata, saveStatus } from './modules/dss-persistence.js';
import { sectionModel } from './modules/markdown-sections.js';
import { renderMarkdown } from './modules/markdown-renderer.js';
import { cellsFromDocument, documentFromNotebook } from './domain/notebook-document.js';
import * as NotebookCommands from './domain/notebook-commands.js';
import { createDssClient } from './adapters/dss-client.js';
import { createJupyterClient } from './adapters/jupyter-client.js';
import { SaveCoordinator } from './modules/save-coordinator.js';
import { createCellView } from './features/cells/cell-view.js';
import { createDragController } from './features/cells/drag-controller.js';
import { minimalReplacementEdit } from './features/ai/proposals.js';
import { createAssistantFeature } from './features/ai/assistant-feature.js';

const webappConfig = typeof dataiku !== 'undefined' && typeof dataiku.getWebAppConfig === 'function'
  ? dataiku.getWebAppConfig() : {};
const storageNamespace = String(webappConfig.storage_namespace || 'better-notebooks').replace(/[^a-z0-9_-]/gi, '-');
const tabId = crypto.randomUUID();
const storage = safeStorage(() => window.localStorage, () => {
  document.querySelector('#storage-warning')?.classList.remove('hidden');
});
let storageScope = tabId;
const storageKey = suffix => JSON.stringify([storageNamespace, storageScope, suffix]);

let DATASETS = [];
const projectContext = { name: 'Current project', key: '', isDss: false, error: false, connections: [], sqlConnection: '', managedConnection: 'filesystem_managed' };
const dss = { enabled: false, loading: false, workspaceLoaded: false, error: false, runtimes: [], activeRuntimeId: 'dss_builtin', kernel: null };
let lastSuccessfulSaveAt = null;

const diagnosticsTimers = new Map();
let pendingRecovery = null;

const state = createNotebookState({ activeNotebookId: null, folders: [], notebooks: [] });
const execution = { runningAll: false, stopRequested: false };
const aiAssistant = { models: [], modelId: String(webappConfig.coding_llm_id || ''), available: false };
const globalAssistant = { open: false, view: 'list', conversations: [], activeConversationId: '' };
const cellsEl = document.querySelector('#cells');

function loadGlobalAssistantConversations() {
  try {
    const saved = JSON.parse(storage.getItem(storageKey('global-ai-conversations')));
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
  storage.setItem(storageKey('global-ai-conversations'), JSON.stringify({ conversations: globalAssistant.conversations, activeConversationId: globalAssistant.activeConversationId }));
}

function activeGlobalConversation() { return globalAssistant.conversations.find(conversation => conversation.id === globalAssistant.activeConversationId) || globalAssistant.conversations[0]; }

function activeNotebook() { return state.notebooks.notebooks.find(notebook => notebook.id === state.activeNotebookId); }
function savedNotebookLayout() {
  try { return JSON.parse(storage.getItem(storageKey('notebooks'))) || {}; }
  catch { return {}; }
}
function resetHistory() { resetNotebookHistory(state); }
/** Load the selected notebook and display any pending save error.
 * @param {string} id Notebook key.
 * @returns {Promise<void>} Resolves after processing.
 */
async function switchNotebook(id) {
  const notebook = state.notebooks.notebooks.find(item => item.id === id); if (!notebook || id === state.activeNotebookId) return;
  if (!notebook.loaded) {
    setSavedState('Loading notebook from DSS…');
    try { await loadDssNotebook(notebook); }
    catch (error) { setSavedState('DSS notebook load failed', true); console.warn(error); return; }
  }
  notebook.open = true; state.activeNotebookId = id; state.notebooks.activeNotebookId = id; state.cells = notebook.cells; state.selected.clear(); state.activeCellId = null; dss.activeRuntimeId = notebook.runtimeId || 'dss_builtin'; resetHistory(); persistNotebooks(); renderWorkspace(); setSavedState('Loaded from DSS'); if (notebook.saveError?.status === 409) showSaveConflict(notebook).catch(console.warn); window.scrollTo({ top: 0, behavior: 'instant' });
}
/** Store display preferences when storage is available.
 * @returns {void} Updates editor state.
 */
function persistNotebooks() {
  // Native cells are authoritative in DSS. Persist only their local display
  // metadata so reloads retain folders without risking stale notebook content.
  const notebooks = state.notebooks.notebooks.map(nativeDisplayMetadata);
  try { storage.setItem(storageKey('notebooks'), JSON.stringify({ ...state.notebooks, notebooks })); } catch {}
}
function draftKey(notebook = activeNotebook()) { return storageKey(`draft-${notebook?.id || 'none'}`); }
/** Snapshot recoverable source.
 * @param {object} notebook Draft owner.
 * @returns {void} Updates editor state.
 */
function persistDraft(notebook = activeNotebook()) { if (notebook) saveDraft(storage, draftKey(notebook), notebook.cells, tabId); }
/** Remove a matching draft.
 * @param {object} notebook Draft target.
 * @param {string} owner Originating tab.
 * @returns {void} Updates editor state.
 */
function clearDraft(notebook = activeNotebook(), owner = tabId) { try { if (notebook) removeDraft(storage, draftKey(notebook), owner); } catch {} }
/** Record edits and queue a native save even if recovery storage is full.
 * @param {boolean} shouldRecordHistory Include an undo step.
 * @returns {void} Updates editor state.
 */
function save(shouldRecordHistory = true) {
  const notebook = activeNotebook();
  if (!notebook) return;
  if (notebook.recoveryPending) return;
  notebook.cells = state.cells; notebook.updatedAt = Date.now(); state.notebooks.activeNotebookId = state.activeNotebookId;
  dependencies.update(notebook);
  try { persistDraft(notebook); }
  catch (error) { document.querySelector('#storage-warning').classList.remove('hidden'); console.warn('Local recovery unavailable.', error); }
  if (shouldRecordHistory) recordHistory(state);
  if (!dss.workspaceLoaded) {
    setSavedState('Waiting for the DSS notebook to load before saving…');
  } else queueDssSave(notebook);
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
/** Display the current kernel state and clear disconnected previews.
 * @param {string} label Display text.
 * @param {string} state Connection state.
 * @returns {void} Updates editor state.
 */
function setKernelStatus(label, state = 'idle') {
  const pill = document.querySelector('#kernel-status');
  if (!pill) return;
  pill.textContent = `● ${label}`;
  pill.dataset.state = state;
  if (!dss.kernel) explorer.reset();
}
const kernelService = createKernelService({
  dss, projectContext, loadProjectContext, flushDssSave, setKernelStatus, jupyterClient,dssRequest,activeNotebook,
  onAutomaticRestart: notebook => {
    markPreviousSession(notebook);
    if (notebook !== activeNotebook()) return;
    setKernelStatus('Connected · kernel restarted','connected');
    document.querySelector('#kernel-status').title = 'The kernel restarted. Its variables were reset and no cells were rerun.';
    explorer.sync();
  },
});
const explorer = createVariableExplorer({
  dss, activeNotebook, kernelService, openValidation: frame => validationDialog(frame),
  /** Insert a reviewed view after its active cell. @param {string} source Generated Python.
   * @returns {void} Adds an unexecuted cell.
   */
  insertPython(source) {
    const anchor = getCell(state.activeCellId) || state.cells.at(-1);
    insertAfter(anchor?.id, { ...newCell(), source });
  },
});
const connectDssKernel = (...args) => kernelService.connect(...args);
const executeInDssKernel = (...args) => kernelService.execute(...args);
const inspectInDssKernel = (...args) => kernelService.inspect(...args);
const completeInDssKernel = (...args) => kernelService.complete(...args);
const interruptDssExecution = (...args) => kernelService.interrupt(...args);
/** Show active save errors ahead of other messages.
 * @param {string} message Status text.
 * @param {boolean} isError Error styling.
 * @returns {void} Updates editor state.
 */
function setSavedState(message, isError = false) {
  const status = document.querySelector('#saved-state');
  const failure = activeNotebook()?.saveError;
  status.textContent = failure ? failure.message : message;
  isError ||= Boolean(failure);
  status.classList.toggle('error', isError);
  document.querySelector('#retry-save')?.classList.toggle('hidden', !failure);
}
/** Show the last confirmed save time.
 * @param {string} message Confirmation text.
 * @returns {void} Updates editor state.
 */
function markSaveSuccessful(message = 'Saved to DSS') {
  lastSuccessfulSaveAt = Date.now();
  setSavedState(saveStatus(message, lastSuccessfulSaveAt));
}
function executionState(cell) {
  const existing = cell.execution || {};
  if (existing.status) return existing;
  const hasError = cell.output?.outputs?.some(output => output.output_type === 'error') || cell.dssCell?.outputs?.some(output => output.output_type === 'error');
  if (cell.dssCell?.execution_count) {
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
/** Describe execution and result freshness.
 * @param {object} cell Editor cell.
 * @returns {string} Display label.
 */
function executionLabel(cell) {
  const detail = executionState(cell);
  if (detail.status === 'modified') return 'Modified · run to update';
  if (detail.status === 'connection-changed') return 'SQL connection changed · run to update';
  if (detail.status === 'previous') return 'Previous session';
  if (detail.status === 'unknown') return 'Completion unknown';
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
const saves = new SaveCoordinator({
  snapshot:dssDocumentFor,
  write:(notebook,document,expectedRevision) => dssRequest(`notebooks/${encodeURIComponent(notebook.name)}`,{
    method:'PUT',body:JSON.stringify({notebook:document,expectedRevision}),
  }),
  read:notebook => dssRequest(`notebooks/${encodeURIComponent(notebook.name)}`),
  onSaved:notebook => { clearDraft(notebook); notebook.unsaved = false; },
  onState:(notebook,status,error) => {
    notebook.saveError = error || null;
    if (activeNotebook() !== notebook) return;
    if (status === 'saved') markSaveSuccessful();
    else if (status === 'conflict') showSaveConflict(notebook).catch(console.warn);
    else setSavedState(error?.message || 'Saving to DSS…',Boolean(error));
  },
});
const saveCoordinator = {
  changed:notebook => saves.dirty(notebook),
  flush:(notebook,retry = false) => saves.flush(notebook,{retry}),
  async saveNow(notebook) { saves.dirty(notebook); await saves.flush(notebook); },
  remove:notebook => { saves.dispose(notebook); kernelService.invalidate(notebook); },
};
let pendingConflict;
async function showSaveConflict(notebook) {
  setSavedState('The notebook changed in DSS.',true);
  const current = await dssRequest(`notebooks/${encodeURIComponent(notebook.name)}`);
  if (notebook !== activeNotebook()) return;
  pendingConflict = notebook;
  document.querySelector('#conflict-summary').textContent = 'DSS has a newer version. Export or save a copy to keep your local edits.';
  const changes = compareCells(notebook.cells,cellsFromDss(current.notebook));
  document.querySelector('#conflict-diff').textContent = changes.map(change => change.summary + '\nLocal:\n' +
    (change.draft?.source || '') + '\nDSS:\n' + (change.dss?.source || '')).join('\n\n') || 'Notebook metadata changed.';
  document.querySelector('#conflict-modal').classList.remove('hidden');
}
document.querySelector('#conflict-export').onclick = () => exportNotebook('ipynb');
document.querySelector('#conflict-load-dss').onclick = async () => {
  const notebook = pendingConflict;
  if (notebook !== activeNotebook() || !window.confirm('Discard local edits and load DSS?')) return;
  clearDraft(notebook);
  try {
    await loadDssNotebook(notebook);
    kernelService.invalidate(notebook);
    notebook.historyData = undefined;
    notebook.saveError = null;
    notebook.unsaved = false;
    saves.reset(notebook);
    state.cells = notebook.cells;
    resetHistory();
    renderWorkspace();
    markSaveSuccessful('Loaded from DSS');
    document.querySelector('#conflict-modal').classList.add('hidden');
  } catch (error) { setSavedState(error.message,true); }
};
document.querySelector('#conflict-save-copy').onclick = async () => {
  const notebook = pendingConflict;
  if (notebook !== activeNotebook()) return;
  const name = window.prompt('Notebook copy name',notebook.name + ' recovered')?.trim();
  if (!name) return;
  try {
    const payload = await dssRequest('notebooks',{method:'POST',body:JSON.stringify({name,runtimeId:notebook.runtimeId})});
    const copy = {...notebook,name,id:name,revision:payload.revision,dssContent:payload.notebook,
      cells:structuredClone(notebook.cells),saveError:null,unsaved:true};
    state.notebooks.notebooks.push(copy);
    await saveDssNotebook(copy);
    document.querySelector('#conflict-modal').classList.add('hidden');
    await switchNotebook(copy.id);
  } catch (error) { setSavedState(error.message,true); }
};
window.addEventListener('beforeunload', event => {
  if (state.notebooks.notebooks.some(notebook => notebook.unsaved || notebook.saveError)) {
    event.preventDefault();
    event.returnValue = true;
  }
});
/** Mark edits pending and schedule a write.
 * @param {object} notebook Save target.
 * @returns {void} Updates editor state.
 */
function queueDssSave(notebook) { notebook.unsaved = true; setSavedState('Saving to DSS…'); saveCoordinator.changed(notebook); }
async function flushDssSave(notebook) { setSavedState('Saving to DSS…'); await saveCoordinator.flush(notebook); }
async function saveDssNotebook(notebook) { setSavedState('Saving to DSS…'); await saveCoordinator.saveNow(notebook); }
const linting = new WeakSet();
let lintQueue = Promise.resolve();

/** Schedule a Ruff check. @param {object} cell Python cell. @returns {void} Queues diagnostics. */
function queuePythonCheck(cell) {
  const notebook = activeNotebook();
  if (!dss.enabled || cell.type !== 'python' || cell.lint?.source === cell.source || linting.has(cell)) return;
  const source = cell.source;
  clearTimeout(diagnosticsTimers.get(cell.id));
  linting.add(cell);
  diagnosticsTimers.set(cell.id,setTimeout(() => {
    diagnosticsTimers.delete(cell.id);
    lintQueue = lintQueue.then(async () => {
      try {
        if (notebook !== activeNotebook() || getCell(cell.id) !== cell || cell.source !== source) return;
        let diagnostics;
        try {
          const reply = await dssRequest('python-tools',{method:'POST',body:JSON.stringify({action:'check',source})});
          diagnostics = reply.diagnostics || [];
        } catch { diagnostics = [{severity:'info',message:'Ruff check unavailable in this webapp.'}]; }
        if (cell.source !== source) return;
        cell.lint = {source,diagnostics};
        if (notebook === activeNotebook() && getCell(cell.id) === cell) BetterNotebookEditor.setDiagnostic(cell.id,diagnostics);
      } finally {
        linting.delete(cell);
        if (cell.source !== source && notebook === activeNotebook() && getCell(cell.id) === cell) queuePythonCheck(cell);
      }
    });
  },350));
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
/** Load the native revision and any recovery draft.
 * @param {object} notebook Notebook model.
 * @returns {Promise<void>} Resolves after processing.
 */
async function loadDssNotebook(notebook) {
  const payload = await dssRequest(`notebooks/${encodeURIComponent(notebook.name)}`);
  notebook.revision = payload.revision;
  notebook.dssContent = payload.notebook;
  notebook.cells = cellsFromDss(payload.notebook);
  notebook.loaded = true;
  notebook.language = 'PYTHON';
  notebook.runtimeId = runtimeIdFor(payload.notebook.metadata?.kernelspec);
  let draft;
  try { draft = loadDraft(storage, draftKey(notebook)); } catch {}

  if (draft?.cells) showRecoveryChoice(notebook, draft, notebook.cells);
}
/** Compare a scoped draft with DSS.
 * @param {object} notebook Notebook model.
 * @param {object} draft Saved edits.
 * @param {object[]} dssCells Native cells.
 * @returns {void} Updates editor state.
 */
function showRecoveryChoice(notebook, draft, dssCells) {
  const changes = compareCells(draft.cells, dssCells);
  if (!changes.length) { clearDraft(notebook, draft.owner); return; }
  notebook.recoveryPending = true;
  pendingRecovery = { notebook, draft, dssCells, changes };
  document.querySelector('#recovery-summary').textContent = `A local draft saved ${new Date(draft.savedAt).toLocaleString()} differs from the current DSS notebook (${changes.length} changed cell${changes.length === 1 ? '' : 's'}).`;
  document.querySelector('#recovery-diff-list').innerHTML = changes.map(change => `<li>${escapeHTML(change.summary)}</li>`).join('');
  document.querySelector('#recovery-modal').classList.remove('hidden');
}
/** Initialize storage only after DSS identifies the viewer.
 * @returns {Promise<void>} Resolves after processing.
 */
async function loadDssWorkspace() {
  if (!isDssWebappRuntime()) return;
  dss.loading = true; dss.error = false;
  try {
    const [notebookPayload, runtimePayload] = await Promise.all([
      dssRequest('notebooks'), dssRequest('python-runtimes'),
    ]);
    if (!notebookPayload.viewer || !notebookPayload.projectKey) throw new Error('DSS viewer unavailable. Reload the plugin backend.');
    storageScope = [notebookPayload.projectKey, notebookPayload.viewer, new URL(dssBackendBridge()('/'), location.href).pathname];
    Object.assign(globalAssistant, loadGlobalAssistantConversations());
    try { aiAssistant.modelId ||= storage.getItem(storageKey('coding-llm-id')) || ''; } catch {}
    bindPanelLayout({ storageKey });
    loadAiModels();
    dss.enabled = true;
    dss.runtimes = runtimePayload.runtimes || [];
    await resolveDssRuntimeKernelSpecs();
    const savedLayout = savedNotebookLayout();
    const folderByNotebookId = new Map((savedLayout.notebooks || []).map(item => [item.id, item.folderId ?? null]));
    const notebooks = (notebookPayload.notebooks || []).map((item, index) => ({
      id: item.name, name: item.name, language: 'PYTHON', cells: [], open: index === 0,
      updatedAt: 0, folderId: folderByNotebookId.get(item.name) ?? null, loaded: false, runtimeId: runtimeIdFor(item.kernelSpec),
    }));
    state.notebooks = { activeNotebookId: notebooks[0]?.id || null, folders: savedLayout.folders ?? [], notebooks };
    state.activeNotebookId = notebooks[0]?.id || null;
    if (!notebooks.length) {
      state.cells = []; dss.loading = false; dss.workspaceLoaded = true;
      setSavedState('No DSS notebooks yet');
      renderWorkspace();
      return;
    }
    await loadDssNotebook(notebooks[0]);
    state.cells = notebooks[0].cells;
    dss.activeRuntimeId = notebooks[0].runtimeId;
    dss.loading = false; dss.workspaceLoaded = true; resetHistory(); persistNotebooks(); renderRuntimeSelector(); renderWorkspace();
    setSavedState('Loaded from DSS');
  } catch (error) {
    dss.loading = false; dss.enabled = false; dss.workspaceLoaded = false; dss.error = true;
    console.warn('Better Notebooks could not load native DSS notebooks.', error);
    setSavedState(error.message || 'DSS notebook load failed', true);
    renderWorkspace();
  }
}
function renderProjectContext() {
  document.querySelector('#crumb-project-name').textContent = projectContext.name;
  document.querySelector('#datasets-panel-title').textContent = projectContext.key
    ? `${projectContext.name.toUpperCase()} DATASETS`
    : 'PROJECT DATASETS';
  document.querySelector('#notebook-subtitle').textContent = projectContext.error
    ? 'DSS project data unavailable'
    : projectContext.isDss ? `${projectContext.name} · Native DSS notebook view` : 'Waiting for DSS project';
  const notice = document.querySelector('#runtime-notice');
  if (notice) notice.innerHTML = projectContext.error
    ? '<strong>Project data unavailable.</strong> Refresh datasets to retry loading DSS project details.'
    : projectContext.isDss
      ? '<strong>Native DSS mode.</strong> Changes save to this project’s Jupyter notebook. Run starts or reconnects to its DSS kernel.'
      : '<strong>Connecting to DSS.</strong> Notebook and dataset controls become available after project discovery.';
}
async function loadProjectContext() {
  if (!isDssWebappRuntime()) return;
  try {
    const payload = await dssRequest('project-context');
    if (!payload.project?.name || !Array.isArray(payload.datasets)) throw new Error('Project context response is invalid');
    projectContext.name = payload.project.name;
    projectContext.key = payload.project.key || '';
    projectContext.isDss = true; projectContext.error = false;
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
    DATASETS = []; projectContext.error = true; renderProjectContext(); renderDatasets();
    console.warn('Better Notebooks could not load project context.', error);
    setSavedState('DSS project data failed to load', true);
  }
}
function cellIndex(id) { return state.cells.findIndex(cell => cell.id === id); }
function getCell(id) { return state.cells.find(cell => cell.id === id); }
function newCell(type = 'python') { return { id: crypto.randomUUID(), type, source: type === 'markdown' ? '## New section' : type === 'sql' ? 'SELECT 1' : '', meta: '', execution: { status: 'never', order: null, startedAt: null, finishedAt: null, durationMs: null } }; }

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
/** Preview Ruff output. @param {object} cell Active cell. @returns {Promise<void>} Opens preview. */
async function formatPython(cell) {
  const notebook = activeNotebook(), source = cell.source;
  const current = () => notebook === activeNotebook() && getCell(cell.id)?.source === source && getCell(cell.id)?.type === 'python';
  try {
    const reply = await dssRequest('python-tools',{method:'POST',body:JSON.stringify({action:'format',source})});
    if (!current()) return;
    if (reply.source === source) { setSavedState('Ruff found no formatting changes'); return; }
    if (typeof reply.source !== 'string') throw new Error('Ruff did not return formatted code.');
    const dialog = document.querySelector('#format-dialog');
    dialog.querySelector('#format-before').textContent = source;
    dialog.querySelector('#format-after').textContent = reply.source;
    dialog.querySelector('#format-apply').onclick = () => {
      dialog.close();
      if (!current()) return;
      updateCell(cell.id,{source:reply.source});
      renderCells();
      focusCell(cell.id);
    };
    if (!dialog.open) dialog.showModal();
  } catch (error) {
    if (current()) setSavedState(error.message,true);
  }
}

const schemaCache = new WeakMap();

/** Get a live schema. @param {object} notebook Active notebook. @param {string} name Python variable.
 * @returns {Promise<object[]>} Column labels and types.
 */
async function columnCompletions(notebook,name) {
  const kernel = dss.kernel;
  if (!kernel || kernel.notebookId !== notebook?.id || execution.busy) return [];
  let cache = schemaCache.get(kernel);
  if (!cache) { cache = new Map(); schemaCache.set(kernel,cache); }
  const cached = cache.get(name);
  if (cached && Date.now() - cached.at < 3000) return cached.result;
  if (cache.size >= 32) cache.clear();
  const result = kernelService.execute(notebook,'',null,{
    silent:true,session:kernel,timeout:2500,
    expressions:{inspector:inspectionExpression(name,0,0,false,true)},
  }).then(reply => kernel === dss.kernel && notebook === activeNotebook() && schemaCache.get(kernel) === cache
    ? inspectionResult(reply).columns || [] : []).catch(() => []);
  cache.set(name,{at:Date.now(),result});
  return result;
}

const debugRuns = new WeakMap();

/** Open a traceback. @param {object} cell Error cell. @param {number} index Output index.
 * @returns {void} Shows frames and available source links.
 */
function debugOutput(cell,index) {
  const error = cell.output?.outputs?.[index];
  if (error?.output_type !== 'error') return;
  const run = debugRuns.get(cell);
  showDebug(error, frame => {
    if (cell.type === 'python' && frame.order === cell.dssCell?.execution_count && frame.order != null) return cell.id;
    if (!run || run.kernel !== dss.kernel) return null;
    return state.cells.find(item => {
      const saved = debugRuns.get(item);
      return saved?.kernel === run.kernel && saved.source === item.source && saved.order === frame.order &&
        frame.order <= run.order && item.type === 'python';
    })?.id;
  },revealCell);
}
/** Preserve the existing SQL formatting command. @param {object} cell SQL cell.
 * @returns {string} Formatted query.
 */
function formatSql(cell) {
  return cell.source.replace(/\s+/g, ' ').replace(/\b(select|from|where|group by|order by|limit|join|left join|inner join)\b/gi, value => value.toUpperCase()).replace(/\s+(FROM|WHERE|GROUP BY|ORDER BY|LIMIT|JOIN|LEFT JOIN|INNER JOIN)\s+/g, '\n$1 ');
}
function notebookDocument() { return dssDocumentFor(activeNotebook()); }
function downloadNotebook(extension, contents, mime) {
  const anchor = document.createElement('a'); anchor.href = URL.createObjectURL(new Blob([contents], { type: mime })); anchor.download = `${activeNotebook().name.replace(/[^\w.-]+/g, '_')}.${extension}`; anchor.click(); setTimeout(() => URL.revokeObjectURL(anchor.href), 0);
}
/** Download the selected representation.
 * @param {string} kind File format.
 * @returns {void} Updates editor state.
 */
function exportNotebook(kind) {
  if (kind === 'ipynb') return downloadNotebook('ipynb', JSON.stringify(notebookDocument(), null, 2), 'application/x-ipynb+json');
  try { downloadNotebook('py', pythonExport(state.cells, projectContext.sqlConnection), 'text/x-python'); }
  catch (error) { setSavedState(error.message, true); }
}

const datasetPanel = createDatasetPanel({ state, projectContext, getDatasets: () => DATASETS,
  dssRequest, escapeHTML, newCell, save, renderCells: () => renderCells(), focusCell, isSqlConnection });
const { sqlExecutionSource, renderDatasets, insertDatasetCell, selectDataset,
  renderLinkedDatasets, renderSqlConnectionSelector } = datasetPanel;
const assistantFeature = createAssistantFeature({
  aiAssistant, globalAssistant, dss, state, storageKey, getDatasets: () => DATASETS,
  isDssWebappRuntime, dssRequest, dssStreamRequest, activeNotebook, getCell, cellIndex, newCell,
  escapeHTML, markdownMarkup, renderCells: () => renderCells(), renderOutline, renderLinkedDatasets,
  renderWorkspace, setSavedState, queuePythonCheck, save, runtimeIdFor, saveDssNotebook,
  activeGlobalConversation, persistGlobalAssistantConversations,
});
const { loadAiModels, aiHelpMarkup, focusAiQuestion, askCellAi,
  resolveCellAiReview, stagedProposal, inlineProposalMarkup, stagedEditControlsMarkup,
  deleteGlobalAssistantConversation, renderGlobalAssistant, openGlobalAssistant,
  closeGlobalAssistant, sendGlobalAssistantQuestion, applyGlobalAssistantProposal,
  applyGlobalAssistantProposalChange, rejectGlobalAssistantProposalChange } = assistantFeature;
const { outputMarkup } = createOutputRenderer({ escapeHTML, renderRichMime });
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
function markdownMarkup(source) { return renderMarkdown(source); }
function autoHeight(textarea) { textarea.style.height = 'auto'; textarea.style.height = `${Math.max(60, textarea.scrollHeight)}px`; }
const navigateSymbol = createSymbolNavigation({
  activeNotebook,cursorSymbol:BetterNotebookEditor.cursorSymbol,request:dssRequest,revealCell,setSavedState,
});
const cellView = createCellView({
  state, getActiveNotebook: activeNotebook, getDatasets: () => DATASETS, getConnections: () => projectContext.connections, getProposal: stagedProposal,
  executionState, executionLabel, executionIcon, aiHelpMarkup, markdownMarkup, outputMarkup, escapeHTML,
  minimalReplacementEdit, stagedEditControlsMarkup, inlineProposalMarkup, symbolsBefore, updateCell, runCell,
  runAndAdvance, inspectInDssKernel, completeInDssKernel, columnCompletions, navigateSymbol, renderToolbar, renderOutline, renderCellMinimap,
});
const dependencies = createDependencyView({
  activeNotebook, request:dssRequest, revealCell, runCell, setSavedState, sqlConnection: () => projectContext.sqlConnection,
});
/** Render cells and cached dependency badges. @returns {void} Updates the editor. */
const renderCells = () => {
  cellView.render();
  dependencies.paint();
  for (const cell of state.cells) queuePythonCheck(cell);
};
/** Save notebook history with the ordinary DSS revision check.
 * @param {object} notebook Notebook. @param {object} history Updated metadata.
 * @returns {Promise<boolean>} True after DSS confirms the write.
 */
async function persistHistory(notebook,history) {
  notebook.historyData = history;
  notebook.unsaved = true;
  await saveDssNotebook(notebook);
  return true;
}

/** Check the interactive kernel without writing output to the notebook.
 * @param {object} notebook Notebook. @param {object[]} checks Configured checks.
 * @returns {Promise<object[]>} Check results.
 */
async function runLiveChecks(notebook,checks) {
  const kernel = dss.kernel;
  if (!kernel || kernel.notebookId !== notebook.id) throw new Error('Run the DataFrame cells first.');
  if (execution.busy || execution.runningAll) throw new Error('Wait for the running cells first.');
  execution.busy = true;
  try { return await evaluateChecks({notebook,kernel,service:kernelService},checks,() => dss.kernel !== kernel); }
  finally { execution.busy = false; }
}

const busyRunning = () => execution.busy || execution.runningAll;
const validationDialog = createValidationDialog({activeNotebook,historyFor,persist:persistHistory,runLive:runLiveChecks});
const verification = createVerification({
  activeNotebook, connection:() => projectContext.sqlConnection, service:kernelService,
  persist:persistHistory, isBusy:busyRunning,
});
const handoff = createHandoff({
  activeNotebook,selected:() => state.selected,datasets:() => DATASETS,request:dssRequest,
  /** Check a live DataFrame without running the recipe. @param {object} notebook Notebook.
   * @param {string} expression Output schema check. @returns {Promise<object>} Validation result.
   */
  async validate(notebook,expression) {
    const kernel = dss.kernel;
    if (!kernel || kernel.notebookId !== notebook.id) throw new Error('Run the output DataFrame cell first.');
    if (busyRunning()) throw new Error('Wait for interactive execution to finish.');
    const reply = await kernelService.execute(notebook,'',null,{
      session:kernel,silent:true,timeout:30000,expressions:{inspector:expression},
    });
    if (kernel !== dss.kernel || notebook !== activeNotebook()) throw new Error('The active kernel changed.');
    return inspectionResult(reply);
  },
});
const checkpoints = createCheckpoints({
  activeNotebook,persist:persistHistory,isBusy:busyRunning,
  /** Replace the current source, keeping an undo step. @param {object[]} cells Restored cells.
   * @returns {void} Updates the editor and schedules save.
   */
  restore(cells) {
    recordHistory(state);
    state.cells = cells;
    state.selected.clear();
    state.activeCellId = null;
    save();
    renderCells();
  },
});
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
  renderRuntimeSelector, resetHistory, persistNotebooks, renderWorkspace, switchNotebook, focusCell,
  flushDssSave, setSavedState, dssRequest, cellsFromDss, runtimeIdFor, saveCoordinator });
const { renderNotebookNavigation } = notebookNavigation;
notebookNavigation.bindEvents();
/** Synchronize active notebook views.
 * @returns {void} Updates editor state.
 */
function renderWorkspace() {
  kernelService.select(activeNotebook());
  explorer.sync();
  dependencies.update(activeNotebook(), true);
  renderProjectContext(); renderSqlConnectionSelector(); renderDatasets();
  const hasNotebook = Boolean(activeNotebook());
  for (const selector of ['#rename-notebook-button', '#copy-notebook-button', '#delete-notebook-button', '#new-folder-button', '#global-ai-button', '#notebook-download', '#notebook-actions', '#restart-kernel-button', '#executor-selector']) {
    document.querySelector(selector).disabled = !hasNotebook;
  }
  if (!activeNotebook()) {
    document.querySelector('#notebook-tree').innerHTML = '';
    document.querySelector('#recent-notebook-list').innerHTML = '';
    document.querySelector('#notebook-tabs').innerHTML = '';
    document.querySelector('#notebook-title').textContent = dss.workspaceLoaded ? 'No notebooks yet' : dss.error ? 'Could not load notebooks' : 'Loading notebooks…';
    document.querySelector('#crumb-notebook-name').textContent = '';
    cellsEl.innerHTML = dss.workspaceLoaded ? '<p class="empty-notebook">Create a notebook to get started.</p>' : dss.error ? '<p class="empty-notebook">DSS notebooks could not be loaded. Reload the webapp to retry.</p>' : '';
    document.querySelector('#linked-datasets').innerHTML = '';
    document.querySelector('#new-notebook-button').disabled = !dss.enabled || !dss.workspaceLoaded;
    renderExecutionControls();
    return;
  }
  document.querySelector('#new-notebook-button').disabled = false;
  renderNotebookNavigation(); renderLinkedDatasets(); renderCells(); renderExecutionControls();
}
window.setInterval(refreshExecutionTimestamps, 5000);
/** Apply edits and clear obsolete results without remounting the editor.
 * @param {string} id Cell key.
 * @param {object} patch Changed fields.
 * @returns {void} Updates editor state.
 */
function updateCell(id, patch) {
  state.cells = NotebookCommands.updateCell(state.cells, id, patch);
  const cell = getCell(id);
  if (!cell) return;
  if (cell.execution?.status === 'modified') {
    const node = document.querySelector(`[data-id="${id}"]`);
    if (node) {
      node.dataset.executionStatus = 'modified';
      const meta = node.querySelector('.execution-meta-top');
      meta.className = 'execution-meta-top neutral';
      meta.dataset.executionStatus = 'modified';
      meta.textContent = executionLabel(cell);
      node.querySelector('.cell-output').replaceChildren();
      updateRenderedRunState(cell);
    }
    renderCellMinimap();
  }
  if (cell.lint?.source !== cell.source) queueMicrotask(() => {
    if (getCell(id) === cell && cell.lint?.source !== cell.source) BetterNotebookEditor.setDiagnostic(id,[]);
  });
  save(); queuePythonCheck(cell); renderOutline(); renderLinkedDatasets();
}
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
/** Execute only against the captured notebook and source revision.
 * @param {string} id Cell identifier. @returns {Promise<boolean>} True on confirmed success.
 */
async function runCell(id) {
  if (execution.busy) { setSavedState('Wait for the running cell or interrupt it.'); return false; }
  const owner = activeNotebook();
  const cell = getCell(id); if (!cell) return;
  if (owner?.recoveryPending) { setSavedState('Resolve the recovery draft before running.'); return false; }
  if (dss.loading || !dss.workspaceLoaded) { setSavedState('Waiting for the native DSS notebook to finish loading…'); return false; }
  state.activeCellId = id;
  const startedAt = Date.now(); const started = performance.now();
  const order = nextExecutionOrder();
  if (cell.type === 'raw') return true;
  if (cell.type === 'markdown') { cell.markdownEditing = false; setExecution(cell, { status: 'succeeded', order, startedAt, finishedAt: Date.now(), durationMs: 0 }); cell.meta = ''; save(); renderCells(); return true; }
  execution.busy = true;
  const original = cell.source;
  const connection = projectContext.sqlConnection;
  /** @returns {boolean} Whether the result still belongs to this editor revision. */
  const current = () => owner.cells.includes(cell) && cell.running && cell.source === original;
  NotebookCommands.invalidate(cell);
  setExecution(cell, { status: 'running', order, startedAt });
  cell.running = true;
  renderCells();
  try {
    const source = cell.type === 'sql' ? sqlExecutionSource(original) : original;
    if (dss.kernel) schemaCache.delete(dss.kernel);
    const result = await executeInDssKernel(owner, source, outputs => {
      if (!owner.cells.includes(cell) || cell.source !== original) return;
      if (!current() && !['succeeded','failed'].includes(cell.execution?.status)) return;
      cell.output = { outputs: [...outputs] };
      if (!cell.running) {
        cell.dssCell = {...cell.dssCell,outputs:[...outputs]};
        owner.unsaved = true;
        saveCoordinator.changed(owner);
      }
      if (activeNotebook() === owner) updateRenderedCellOutput(cell);
    },{owner:cell.id});
    if (!current()) return false;
    debugRuns.set(cell,{kernel:dss.kernel,order:result.executionCount,source:original});
    cell.output = { outputs: result.outputs };
    cell.dssCell = { ...cell.dssCell, outputs: result.outputs, execution_count: result.executionCount };
    const error = result.outputs.find(output => output.output_type === 'error');
    const changed = cell.type === 'sql' && connection !== projectContext.sqlConnection;
    const status = error?.ename === 'KeyboardInterrupt' ? 'interrupted' : error ? 'failed' : changed ? 'connection-changed' : 'succeeded';
    setExecution(cell, { status, order: result.executionCount ?? order, runId: crypto.randomUUID() });
    return !error && !changed && activeNotebook() === owner;
  } catch (error) {
    if (!current()) return false;
    cell.output = { outputs: [{ output_type: 'error', ename: 'Execution', evalue: error.message, traceback: [] }] };
    cell.dssCell = { ...cell.dssCell, outputs: cell.output.outputs };
    setExecution(cell, { status: error.code === 'INTERRUPTED' ? 'interrupted' :
      (error.code === 'RESULT_UNCONFIRMED' || error.message.includes('may still be running')) ? 'unknown' : 'failed' });
    return false;
  } finally {
    execution.busy = false;
    if (current()) {
      cell.running = false;
      setExecution(cell, { finishedAt: Date.now(), durationMs: performance.now() - started });
      if (activeNotebook() === owner) { save(); renderCells(); }
      else if (state.notebooks.notebooks.includes(owner)) { owner.unsaved = true; saveCoordinator.changed(owner); }
      dependencies.update(owner, true);
    }
    if (activeNotebook() === owner && !execution.runningAll && cell.execution?.status !== 'unknown') explorer.refresh();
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
function duplicateSelected() { const selection = state.cells.filter(cell => state.selected.has(cell.id)); if (!selection.length) return; const last = Math.max(...selection.map(cell => cellIndex(cell.id))); const copies = NotebookCommands.cloneCells(selection); state.cells = NotebookCommands.insertCells(state.cells, last + 1, copies); state.selected = new Set(copies.map(cell => cell.id)); save(); renderCells(); }
function copySelected(remove = false) { const selected = state.cells.filter(cell => state.selected.has(cell.id)); if (!selected.length) return; state.clipboard = NotebookCommands.cloneCells(selected); if (remove) { state.cells = NotebookCommands.deleteCells(state.cells, state.selected); state.selected.clear(); } save(); renderCells(); }
function pasteCells(afterId) { if (!state.clipboard.length) return; const cells = NotebookCommands.cloneCells(state.clipboard); const index = afterId ? cellIndex(afterId) + 1 : state.cells.length; state.cells = NotebookCommands.insertCells(state.cells, index, cells); state.selected = new Set(cells.map(cell => cell.id)); save(); renderCells(); }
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
/** Retain historical output without implying it exists in the new kernel.
 * @param {object} notebook Notebook whose kernel changed. @returns {void} Updates result badges.
 */
function markPreviousSession(notebook) {
  for (const cell of notebook.cells) {
    if (cell.execution?.status === 'succeeded') setExecution(cell, { status:'previous' });
  }
  if (notebook === activeNotebook()) renderCells();
}
/** Restart the captured kernel. @returns {Promise<void>} Updates its notebook on success. */
async function restartKernel() {
  const notebook = activeNotebook();
  if (!notebook || execution.busy) return;
  try {
    await kernelService.restart(notebook);
    markPreviousSession(notebook);
    setSavedState('Kernel restarted');
  } catch (error) { setSavedState(error.message,true); }
}
async function restartKernelWithRuntime(notebook) {
  await saveDssNotebook(notebook);
  await kernelService.restart(notebook);
  markPreviousSession(notebook);
}
document.querySelector('#reconnect-kernel').onclick = async () => {
  try { await kernelService.reconnect(activeNotebook()); }
  catch (error) { setSavedState(error.message,true); }
};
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
    if (current.running && dss.kernel?.notebookId === activeNotebook()?.id) interruptDssExecution().catch(error => setSavedState(`Interrupt failed: ${error.message}`, true));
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
  if (action === 'format') {
    const target = getCell(id);
    if (target.type === 'python') formatPython(target);
    else if (target.type === 'sql') {
      updateCell(id,{source:formatSql(target)});
      renderCells();
      focusCell(id,true);
    }
  }
  if (action === 'definition' || action === 'references') navigateSymbol(id,action);
  const debug = event.target.closest('[data-debug-error]');
  if (debug) debugOutput(getCell(id),Number(debug.dataset.debugError));
  if (event.target.closest('.cell-type-selector')) {
    const typeMenu = cell.querySelector('.cell-type');
    const shouldOpen = !typeMenu.classList.contains('open');
    closeCellMenus();
    typeMenu.classList.toggle('open', shouldOpen);
    cell.classList.toggle('cell-menu-open', shouldOpen);
  }
  const typeOption = event.target.closest('[data-cell-type]');
  if (typeOption) { const target = getCell(id); target.type = typeOption.dataset.cellType; target.markdownEditing = target.type === 'markdown'; NotebookCommands.invalidate(target); save(); queuePythonCheck(target); renderCells(); focusCell(id, true); }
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
  document.querySelector('#run-all').disabled = execution.runningAll || !activeNotebook();
  document.querySelector('#run-all').innerHTML = execution.runningAll ? '<span>◌</span> Running all' : '<span>▶</span> Run all';
  document.querySelector('#stop-run-all').classList.toggle('hidden', !execution.runningAll);
}
document.querySelector('#run-all').addEventListener('click', async () => {
  if (execution.runningAll || execution.busy) return;
  const owner = activeNotebook();
  execution.runningAll = true; execution.stopRequested = false; renderExecutionControls();

  renderCells();
  let ran = 0;
  for (const cell of state.cells) {
    if (owner !== activeNotebook() || execution.stopRequested) break;
    const succeeded = await runCell(cell.id); ran += 1;
    if (!succeeded) { if (owner === activeNotebook()) setSavedState(`Run all stopped at cell ${ran}`, true); break; }
  }
  if (execution.stopRequested) setSavedState(`Run all stopped after ${ran} cell${ran === 1 ? '' : 's'}`);
  execution.runningAll = false; renderCells(); renderExecutionControls(); explorer.refresh();
});
document.querySelector('#stop-run-all').addEventListener('click', () => {
  execution.stopRequested = true;
  setSavedState('Stopping execution…');
  if (execution.busy && dss.kernel?.state === 'busy')
    interruptDssExecution().catch(error => setSavedState(error.message,true));
});
document.querySelector('#notebook-download')?.addEventListener('click', () => {
  document.querySelector('#notebook-download-menu')?.classList.toggle('hidden');
  document.querySelector('#notebook-actions-menu')?.classList.add('hidden');
});
document.querySelector('#notebook-actions')?.addEventListener('click', () => {
  document.querySelector('#notebook-actions-menu')?.classList.toggle('hidden');
  document.querySelector('#notebook-download-menu')?.classList.add('hidden');
});
document.querySelector('#restart-kernel-button')?.addEventListener('click', () => restartKernel());
/** Process a notebook menu command.
 * @param {Event} event Menu selection.
 * @returns {Promise<void>} Resolves after processing.
 */
async function handleNotebookMenuAction(event) {
  const action = event.target.dataset.notebookAction; if (!action) return;
  document.querySelector('#notebook-download-menu')?.classList.add('hidden');
  document.querySelector('#notebook-actions-menu')?.classList.add('hidden');
  if (action === 'export-ipynb') exportNotebook('ipynb');
  if (action === 'export-py') exportNotebook('py');
  if (action === 'copy-python') {
    try {
      await navigator.clipboard.writeText(pythonExport(state.cells, projectContext.sqlConnection));
      setSavedState('Python cells copied');
    } catch (error) { setSavedState(error.message, true); }
  }
  if (action === 'flow-recipe') handoff('recipe');
  if (action === 'library-module') handoff('library');
  if (action === 'verify') verification.open();
  if (action === 'validation') validationDialog();
  if (action === 'checkpoints') checkpoints();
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
  if (!activeNotebook()) return;
  try { await saveCoordinator.flush(activeNotebook(),true); }
  catch (error) { setSavedState('Save failed — retry', true); }
});
document.querySelector('#executor-selector').addEventListener('change', async event => {
  const requestedRuntime = event.target.value;
  const notebook = activeNotebook();
  const previousRuntime = notebook?.runtimeId || dss.activeRuntimeId;
  if (requestedRuntime === previousRuntime) return;
  if (!dss.enabled || !notebook) return;
  if (execution.busy) { event.target.value = previousRuntime; setSavedState('Finish the running cell before switching environments.'); return; }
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
    try { await saveDssNotebook(notebook); }
    catch (rollbackError) { console.warn('Could not restore the previous runtime after a failed switch.', rollbackError); }
    setKernelStatus('Runtime switch failed', 'error');
    setSavedState(`Runtime switch failed: ${error.message}`, true); console.warn(error);
  } finally { event.target.disabled = false; }
});
assistantFeature.bindEvents();
document.querySelector('#sql-executor-selector').addEventListener('change', event => {
  projectContext.sqlConnection = event.target.value;
  for (const cell of state.cells) {
    if (cell.type === 'sql' && cell.execution?.status === 'succeeded') setExecution(cell, {status:'connection-changed'});
  }
  dependencies.update(activeNotebook(),true);
  renderCells();
  if (projectContext.sqlConnection) projectContext.managedConnection = projectContext.sqlConnection;
  setSavedState(projectContext.sqlConnection ? `SQL connection: ${projectContext.sqlConnection}` : 'No SQL connection selected');
});
document.querySelector('#dataset-list').addEventListener('click', event => { const dataset = event.target.closest('[data-dataset]'); if (dataset) selectDataset(dataset.dataset.dataset); });
document.querySelector('#dataset-inspector')?.addEventListener('click', event => {
  const python = event.target.closest('[data-insert-dataset]'); if (python) { const dataset = DATASETS.find(item => item.name === python.dataset.insertDataset); if (dataset) insertDatasetCell(dataset); return; }
  const sql = event.target.closest('[data-insert-dataset-sql]'); if (sql) { const dataset = DATASETS.find(item => item.name === sql.dataset.insertDatasetSql); if (dataset) insertDatasetCell(dataset, 'sql'); }
});

document.querySelector('#outline-toggle').addEventListener('click', () => document.querySelector('.sidebar').classList.toggle('outline-collapsed'));
document.querySelector('#outline-list').addEventListener('click', event => {
  const collapsed = event.target.closest('[data-collapse-heading]');
  if (collapsed) { toggleSection(collapsed.dataset.collapseHeading); return; }
  document.querySelector(`[data-id="${event.target.closest('[data-outline-id]')?.dataset.outlineId}"]`)?.scrollIntoView({ behavior:'smooth', block:'center' });
});
document.querySelector('#dismiss-notice').addEventListener('click', event => event.target.closest('.notice').remove());
createDataframeExplorer({ cellsEl, dss, projectContext, getCell, escapeHTML, setSavedState,
  dssRequest, newCell, insertAfter, loadProjectContext }).bindEvents();
/** Reveal a cell or source position, expanding folded sections.
 * @param {string} id Cell ID. @param {number} line Source line. @param {number} column Source column.
 * @returns {void} Scrolls to the target.
 */
function revealCell(id,line,column) {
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
    if (line) BetterNotebookEditor.jumpToLine(id,line,column);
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
  if (!pendingRecovery || pendingRecovery.notebook !== activeNotebook()) return;
  pendingRecovery.notebook.recoveryPending = false;
  state.cells = restoreDraft(pendingRecovery.draft.cells, pendingRecovery.dssCells);
  recordHistory(state);
  document.querySelector('#recovery-modal')?.classList.add('hidden'); setSavedState('Recovery draft restored — saving to DSS…'); save(false); renderWorkspace(); pendingRecovery = null;
});
document.querySelector('#use-dss-version')?.addEventListener('click', () => {
  if (!pendingRecovery) return;
  pendingRecovery.notebook.recoveryPending = false;
  clearDraft(pendingRecovery.notebook, pendingRecovery.draft.owner); document.querySelector('#recovery-modal')?.classList.add('hidden'); setSavedState('Using current DSS version'); pendingRecovery = null;
});
document.addEventListener('keydown', async event => {
  const mod = event.metaKey || event.ctrlKey;
  if (document.querySelector('dialog[open]') || event.target.closest?.('#variable-pane')) return;
  if (event.key === 'Escape') { clearPointerDrag(); closeCellMenus(); closeSettings(); closeFolderModal(); closeDataframeModal(); return; }
  if (event.shiftKey && event.key === 'Enter' && !event.isComposing) { if (event.target.closest?.('.cm-editor, [data-ai-question], #global-ai-input')) return; event.preventDefault(); const cell = document.activeElement.closest?.('.cell'); if (cell) await runAndAdvance(cell.dataset.id); return; }
  // A focused CodeMirror editor owns its own undo stack. Let it handle Cmd/Ctrl+Z
  // so the edit is undone in place and the cursor never leaves the cell.
  if (mod && event.key.toLowerCase() === 'z' && event.target.closest?.('.cm-editor')) return;
  if (mod && event.key.toLowerCase() === 'z') { event.preventDefault(); undo(); if (state.activeCellId) focusCell(state.activeCellId, true); return; }
  if (mod && event.key === 'Enter') {
    if (event.target.closest?.('.cm-editor')) return;
    event.preventDefault();
    const ids = state.selected.size ? [...state.selected] : [document.activeElement.closest?.('.cell')?.dataset.id];
    for (const id of ids.filter(Boolean)) if (!await runCell(id)) break;
  }
  if (mod && event.key.toLowerCase() === 'c' && state.selected.size) { event.preventDefault(); copySelected(); }
  if (mod && event.key.toLowerCase() === 'x' && state.selected.size) { event.preventDefault(); copySelected(true); }
  if (mod && event.key.toLowerCase() === 'v' && state.clipboard.length && !document.activeElement.matches('.code-input')) { event.preventDefault(); pasteCells(); }
  if (event.key === 'Backspace' && state.selected.size && !document.activeElement.matches('.code-input')) { event.preventDefault(); deleteSelected(); }
});

/** Start notebook and project discovery.
 * @returns {Promise<void>} Resolves after processing.
 */
async function startDssIntegration() {
  dss.loading = true;
  setSavedState('Connecting to DSS project…');
  const deadline = Date.now() + 5000;
  while (!isDssWebappRuntime() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
  if (!isDssWebappRuntime()) {
    dss.loading = false; dss.error = true;
    setSavedState('DSS bridge unavailable — native project data was not loaded', true);
    renderWorkspace();
    return;
  }
  await Promise.all([loadProjectContext(), loadDssWorkspace()]);
}
// Start native discovery before constructing editors. A third-party editor
// rendering failure must not prevent the DSS project handshake.
resetHistory(); startDssIntegration(); renderWorkspace(); renderExecutionControls();
