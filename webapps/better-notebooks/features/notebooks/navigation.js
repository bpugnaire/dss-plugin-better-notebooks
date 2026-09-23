/** Notebook tree, tabs, folders, and native notebook lifecycle controls. */
export function createNotebookNavigation({ state, dss, activeNotebook, escapeHTML, renderRuntimeSelector,
  resetHistory, persistNotebooks, renderWorkspace, switchNotebook, flushDssSave,
  setSavedState, dssRequest, cellsFromDss, runtimeIdFor, cloneCells, saveCoordinator }) {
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
function closeNotebook(id) {
  const openNotebooks = state.notebooks.notebooks.filter(item => item.open);
  if (openNotebooks.length === 1) return;
  const notebook = state.notebooks.notebooks.find(item => item.id === id); if (!notebook) return;
  notebook.open = false;
  if (id === state.activeNotebookId) {
    const next = openNotebooks.find(item => item.id !== id);
    state.activeNotebookId = next.id; state.notebooks.activeNotebookId = next.id; state.cells = next.cells; state.selected.clear(); state.activeCellId = null; resetHistory();
  }
  persistNotebooks(); renderWorkspace();
}
function renameActiveNotebook() {
  const title = document.querySelector('#notebook-title'); const notebook = activeNotebook();
  if (notebook.remote) { renameRemoteNotebook(notebook); return; }
  if (title.querySelector('input')) return;
  title.innerHTML = `<input id="notebook-rename-input" value="${escapeHTML(notebook.name)}" aria-label="Notebook name" />`;
  const input = title.querySelector('input'); input.focus(); input.select();
  const commit = () => { const nextName = input.value.trim(); if (nextName) { notebook.name = nextName; notebook.updatedAt = Date.now(); persistNotebooks(); } renderNotebookNavigation(); };
  input.addEventListener('blur', commit, { once: true });
  input.addEventListener('keydown', event => { if (event.key === 'Enter') input.blur(); if (event.key === 'Escape') { input.value = notebook.name; input.blur(); } });
}
async function renameRemoteNotebook(notebook) {
  const nextName = window.prompt(`Rename “${notebook.name}”`, notebook.name)?.trim();
  if (!nextName || nextName === notebook.name) return;
  if (!window.confirm(`Rename “${notebook.name}” to “${nextName}”? DSS will copy the notebook, then remove the old notebook and any active session.`)) return;
  try {
    await flushDssSave(notebook);
    setSavedState('Renaming in DSS…');
    const payload = await dssRequest(`notebooks/${encodeURIComponent(notebook.name)}/rename`, { method: 'POST', body: JSON.stringify({ name: nextName }) });
    notebook.id = payload.name; notebook.name = payload.name; state.activeNotebookId = payload.name; state.notebooks.activeNotebookId = payload.name;
    renderWorkspace(); setSavedState('Renamed in DSS');
  } catch (error) { setSavedState(`DSS rename failed: ${error.message}`, true); console.warn(error); }
}
function renameNotebookInTree(id) {
  const notebook = state.notebooks.notebooks.find(item => item.id === id); const row = document.querySelector(`[data-drag-notebook-id="${id}"]`); if (!notebook || !row) return;
  if (notebook.remote) { renameRemoteNotebook(notebook); return; }
  const button = row.querySelector('.project-notebook'); button.innerHTML = `<input class="tree-rename" value="${escapeHTML(notebook.name)}" aria-label="Notebook name" />`;
  const input = button.querySelector('input'); input.focus(); input.select();
  const commit = () => { const name = input.value.trim(); if (name) { notebook.name = name; notebook.updatedAt = Date.now(); persistNotebooks(); } renderNotebookNavigation(); };
  input.addEventListener('blur', commit, { once: true }); input.addEventListener('keydown', event => { if (event.key === 'Enter') input.blur(); if (event.key === 'Escape') { input.value = notebook.name; input.blur(); } });
}
function renameFolderInTree(id) {
  if (id === 'root') return; const folder = state.notebooks.folders.find(item => item.id === id); const label = document.querySelector(`[data-folder-id="${id}"]`); if (!folder || !label) return;
  label.innerHTML = `<span class="folder-icon">▣</span><input class="tree-rename" value="${escapeHTML(folder.name)}" aria-label="Folder name" />`;
  const input = label.querySelector('input'); input.focus(); input.select();
  const commit = () => { const name = input.value.trim(); if (name) { folder.name = name; persistNotebooks(); } renderNotebookNavigation(); };
  input.addEventListener('blur', commit, { once: true }); input.addEventListener('keydown', event => { if (event.key === 'Enter') input.blur(); if (event.key === 'Escape') { input.value = folder.name; input.blur(); } });
}
async function copyActiveNotebook() {
  const source = activeNotebook();
  if (source.remote) {
    const name = window.prompt(`Copy “${source.name}” as`, `Copy of ${source.name}`)?.trim();
    if (!name) return;
    try {
      await flushDssSave(source);
      setSavedState('Copying in DSS…');
      const payload = await dssRequest(`notebooks/${encodeURIComponent(source.name)}/copy`, { method: 'POST', body: JSON.stringify({ name }) });
      const copy = { id: name, name, language: 'PYTHON', cells: cellsFromDss(payload.notebook), open: true, updatedAt: Date.now(), folderId: source.folderId, remote: true, loaded: true, dssContent: payload.notebook, runtimeId: runtimeIdFor(payload.notebook.metadata?.kernelspec) };
      state.notebooks.notebooks.push(copy); await switchNotebook(copy.id); setSavedState('Copied in DSS');
    } catch (error) { setSavedState(`DSS copy failed: ${error.message}`, true); console.warn(error); }
    return;
  }
  const copy = { ...source, id: crypto.randomUUID(), name: `Copy of ${source.name}`, cells: cloneCells(source.cells), open: true, updatedAt: Date.now() }; state.notebooks.notebooks.push(copy); switchNotebook(copy.id);
}
async function deleteActiveNotebook() {
  const notebook = activeNotebook();
  if (notebook.remote) {
    const next = state.notebooks.notebooks.find(item => item.id !== notebook.id);
    if (!next) { setSavedState('Create another notebook before deleting the last open notebook'); return; }
    if (!window.confirm(`Permanently delete native DSS notebook “${notebook.name}”? This also stops active sessions.`)) return;
    try {
      await saveCoordinator.remove(notebook);
      setSavedState('Deleting from DSS…');
      await dssRequest(`notebooks/${encodeURIComponent(notebook.name)}`, { method: 'DELETE' });
      state.notebooks.notebooks = state.notebooks.notebooks.filter(item => item.id !== notebook.id);
      state.activeNotebookId = next.id; await switchNotebook(next.id); renderWorkspace(); setSavedState('Deleted from DSS');
    } catch (error) { setSavedState(`DSS delete failed: ${error.message}`, true); console.warn(error); }
    return;
  }
  if (!window.confirm(`Delete “${notebook.name}” from this prototype workspace?`)) return; state.notebooks.notebooks = state.notebooks.notebooks.filter(item => item.id !== notebook.id); if (!state.notebooks.notebooks.length) return; const next = state.notebooks.notebooks[0]; state.activeNotebookId = next.id; state.cells = next.cells; state.selected.clear(); state.activeCellId = null; resetHistory(); persistNotebooks(); renderWorkspace();
}
function addFolder() { const modal = document.querySelector('#folder-modal'); modal.classList.remove('hidden'); requestAnimationFrame(() => document.querySelector('#folder-name-input').focus()); }
  return { renderNotebookNavigation, closeNotebook, renameActiveNotebook,
    renameNotebookInTree, renameFolderInTree, copyActiveNotebook, deleteActiveNotebook, addFolder };
}
