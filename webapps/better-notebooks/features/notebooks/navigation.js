/** Notebook tree, tabs, folders, and native notebook lifecycle controls. */
export function createNotebookNavigation({ state, dss, activeNotebook, escapeHTML, renderRuntimeSelector,
  resetHistory, persistNotebooks, renderWorkspace, switchNotebook, focusCell, flushDssSave,
  setSavedState, dssRequest, cellsFromDss, runtimeIdFor, saveCoordinator }) {
function renderNotebookNavigation() {
  const notebook = activeNotebook();
  const recentNotebooks = [...state.notebooks.notebooks].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 3);
  const openNotebooks = state.notebooks.notebooks.filter(item => item.open);
  const notebookButton = item => `<div class="project-notebook-row ${item.id === state.activeNotebookId ? 'active' : ''}" data-drag-notebook-id="${item.id}" draggable="true"><button class="project-notebook" data-notebook-id="${item.id}" title="${escapeHTML(item.name)}"><span class="notebook-file-icon">▣</span><span>${escapeHTML(item.name)}</span>${item.open ? '<i class="open-file-indicator" title="Open in editor"></i>' : ''}</button></div>`;
  const folderTree = state.notebooks.folders.map(folder => `<div class="notebook-folder"><div class="folder-label" data-folder-id="${folder.id}" title="${escapeHTML(folder.name)}"><span class="folder-icon">▣</span> <strong>${escapeHTML(folder.name)}</strong></div>${state.notebooks.notebooks.filter(item => item.folderId === folder.id).map(notebookButton).join('') || '<span class="empty-folder">Empty</span>'}</div>`).join('');
  const rootNotebooks = state.notebooks.notebooks.filter(item => !item.folderId).map(notebookButton).join('');
  document.querySelector('#notebook-tree').innerHTML = `${folderTree}<div class="folder-label root-label" data-folder-id="root"><span class="folder-icon">▣</span> <strong>Root</strong></div>${rootNotebooks || '<span class="empty-folder">Empty</span>'}`;
  document.querySelector('#recent-notebook-list').innerHTML = recentNotebooks.map(notebookButton).join('');
  document.querySelector('#notebook-tabs').innerHTML = openNotebooks.map(item => `<div class="notebook-tab ${item.id === state.activeNotebookId ? 'active' : ''}" data-notebook-id="${item.id}"><button class="tab-select" aria-label="Open ${escapeHTML(item.name)}"><span class="notebook-file-icon">▣</span><span>${escapeHTML(item.name)}</span></button><button class="close-tab" aria-label="Close ${escapeHTML(item.name)}">×</button></div>`).join('');
  document.querySelector('#notebook-title').textContent = notebook.name;
  document.querySelector('#crumb-notebook-name').textContent = notebook.name;
  const runtimeLabel = document.querySelector('.notebook-runbar .eyebrow');
  if (runtimeLabel?.firstChild) runtimeLabel.firstChild.textContent = `${notebook.language} NOTEBOOK `;
  dss.activeRuntimeId = notebook.runtimeId || dss.activeRuntimeId;
  renderRuntimeSelector();
}
/** Close a tab and activate another notebook.
 * @param {string} id Notebook key.
 * @returns {Promise<void>} Resolves after processing.
 */
async function closeNotebook(id) {
  const openNotebooks = state.notebooks.notebooks.filter(item => item.open);
  if (openNotebooks.length === 1) return;
  const notebook = state.notebooks.notebooks.find(item => item.id === id); if (!notebook) return;
  notebook.open = false;
  if (id === state.activeNotebookId) {
    const next = openNotebooks.find(item => item.id !== id);
    await switchNotebook(next.id);
  }
  persistNotebooks(); renderWorkspace();
}
function renameActiveNotebook() {
  const notebook = activeNotebook();
  if (notebook) renameRemoteNotebook(notebook);
}
/** Rename without changing an unrelated active tab.
 * @param {object} notebook Target notebook.
 * @returns {Promise<void>} Resolves after processing.
 */
async function renameRemoteNotebook(notebook) {
  const nextName = window.prompt(`Rename “${notebook.name}”`, notebook.name)?.trim();
  if (!nextName || nextName === notebook.name) return;
  if (notebook.cells.some(cell => cell.running)) { setSavedState('Finish execution before renaming.'); return; }
  if (!window.confirm(`Rename “${notebook.name}” to “${nextName}”? DSS will copy the notebook, then remove the old notebook and any active session.`)) return;
  try {
    await flushDssSave(notebook);
    setSavedState('Renaming in DSS…');
    const payload = await dssRequest(`notebooks/${encodeURIComponent(notebook.name)}/rename`, { method: 'POST', body: JSON.stringify({ name: nextName }) });
    const active = notebook === activeNotebook();
    notebook.id = payload.name; notebook.name = payload.name;
    if (active) { state.activeNotebookId = payload.name; state.notebooks.activeNotebookId = payload.name; }
    renderWorkspace(); setSavedState('Renamed in DSS');
  } catch (error) { setSavedState(`DSS rename failed: ${error.message}`, true); console.warn(error); }
}
function renameNotebookInTree(id) {
  const notebook = state.notebooks.notebooks.find(item => item.id === id);
  if (notebook) renameRemoteNotebook(notebook);
}
function renameFolderInTree(id) {
  if (id === 'root') return; const folder = state.notebooks.folders.find(item => item.id === id); const label = document.querySelector(`[data-folder-id="${id}"]`); if (!folder || !label) return;
  label.innerHTML = `<span class="folder-icon">▣</span><input class="tree-rename" value="${escapeHTML(folder.name)}" aria-label="Folder name" />`;
  const input = label.querySelector('input'); input.focus(); input.select();
  const commit = () => { const name = input.value.trim(); if (name) { folder.name = name; persistNotebooks(); } renderNotebookNavigation(); };
  input.addEventListener('blur', commit, { once: true }); input.addEventListener('keydown', event => { if (event.key === 'Enter') input.blur(); if (event.key === 'Escape') { input.value = folder.name; input.blur(); } });
}
/** Open a native copy with an independent revision.
 * @returns {Promise<void>} Resolves after processing.
 */
async function copyActiveNotebook() {
  const source = activeNotebook(); if (!source) return;
  const name = window.prompt(`Copy “${source.name}” as`, `Copy of ${source.name}`)?.trim();
  if (!name) return;
  try {
    await flushDssSave(source);
    setSavedState('Copying in DSS…');
    const payload = await dssRequest(`notebooks/${encodeURIComponent(source.name)}/copy`, { method: 'POST', body: JSON.stringify({ name }) });
    const copy = { id: name, name, language: 'PYTHON', cells: cellsFromDss(payload.notebook), open: true, updatedAt: Date.now(), folderId: source.folderId, loaded: true, revision: payload.revision, dssContent: payload.notebook, runtimeId: runtimeIdFor(payload.notebook.metadata?.kernelspec) };
    state.notebooks.notebooks.push(copy); await switchNotebook(copy.id); setSavedState('Copied in DSS');
  } catch (error) { setSavedState(`DSS copy failed: ${error.message}`, true); console.warn(error); }
}
/** Flush changes before deleting the active notebook.
 * @returns {Promise<void>} Resolves after processing.
 */
async function deleteActiveNotebook() {
  const notebook = activeNotebook(); if (!notebook) return;
  if (notebook.cells.some(cell => cell.running)) { setSavedState('Finish execution before deleting.'); return; }
  const next = state.notebooks.notebooks.find(item => item.id !== notebook.id);
  if (!next) { setSavedState('Create another notebook before deleting the last open notebook'); return; }
  if (!window.confirm(`Permanently delete native DSS notebook “${notebook.name}”? This also stops active sessions.`)) return;
  try {
    await flushDssSave(notebook);
    await saveCoordinator.remove(notebook);
    setSavedState('Deleting from DSS…');
    await dssRequest(`notebooks/${encodeURIComponent(notebook.name)}`, { method: 'DELETE' });
    state.notebooks.notebooks = state.notebooks.notebooks.filter(item => item.id !== notebook.id);
    state.activeNotebookId = null;
    await switchNotebook(next.id);
    renderWorkspace(); setSavedState('Deleted from DSS');
  } catch (error) { setSavedState(`DSS delete failed: ${error.message}`, true); console.warn(error); }
}
function addFolder() { const modal = document.querySelector('#folder-modal'); modal.classList.remove('hidden'); requestAnimationFrame(() => document.querySelector('#folder-name-input').focus()); }
function bindEvents() {
document.querySelector('#new-notebook-button').addEventListener('click', async () => {
  if (!dss.enabled || !dss.workspaceLoaded) return;
  const name = `Untitled notebook ${state.notebooks.notebooks.length + 1}`;
  setSavedState('Creating notebook in DSS…');
  try {
    const payload = await dssRequest('notebooks', { method: 'POST', body: JSON.stringify({ name, runtimeId: dss.activeRuntimeId }) });
    const notebook = {
      id: name, name, language: 'PYTHON', cells: cellsFromDss(payload.notebook), open: true,
      updatedAt: Date.now(), folderId: null, loaded: true, revision: payload.revision, dssContent: payload.notebook,
      runtimeId: runtimeIdFor(payload.notebook.metadata?.kernelspec),
    };
    state.notebooks.notebooks.push(notebook); state.activeNotebookId = notebook.id; state.cells = notebook.cells;
    state.selected.clear(); state.activeCellId = notebook.cells[0]?.id || null; resetHistory(); persistNotebooks(); renderWorkspace();
    setSavedState('Created in DSS'); if (notebook.cells[0]) focusCell(notebook.cells[0].id);
  } catch (error) { setSavedState(`Create failed: ${error.message}`, true); console.warn(error); }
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
const folderModal = document.querySelector('#folder-modal');
const closeFolderModal = () => { folderModal.classList.add('hidden'); document.querySelector('#folder-form').reset(); };
document.querySelector('#close-folder-modal').addEventListener('click', closeFolderModal);
document.querySelector('#cancel-folder').addEventListener('click', closeFolderModal);
folderModal.addEventListener('click', event => { if (event.target === folderModal) closeFolderModal(); });
document.querySelector('#folder-form').addEventListener('submit', event => { event.preventDefault(); const name = document.querySelector('#folder-name-input').value.trim(); if (!name) return; state.notebooks.folders.push({ id: crypto.randomUUID(), name }); persistNotebooks(); renderNotebookNavigation(); closeFolderModal(); });
}
  return { renderNotebookNavigation, bindEvents };
}
