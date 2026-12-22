import { createContextReview } from './context-review.js';
import { invalidate } from '../../domain/notebook-commands.js';
import * as BetterNotebookEditor from '../../editor.js';
import { validatedLineEdits, applyLineEdits, minimalReplacementEdit, sanitizeNotebookProposal } from './proposals.js';

/** Cell and notebook assistant workflows, scoped to the active notebook. */
export function createAssistantFeature({ aiAssistant, globalAssistant, dss, state, storageKey, getDatasets,
  isDssWebappRuntime, dssRequest, dssStreamRequest, activeNotebook, getCell, cellIndex, newCell,
  escapeHTML, markdownMarkup, renderCells, renderOutline, renderLinkedDatasets, renderWorkspace,
  setSavedState, queuePythonCheck, save, runtimeIdFor, saveDssNotebook,
  activeGlobalConversation, persistGlobalAssistantConversations }) {
function renderAiModelSelector() {
  const selector = document.querySelector('#ai-model-selector'); if (!selector) return;
  if (!aiAssistant.models.length) {
    selector.innerHTML = '<option value="">No LLM Mesh model available</option>';
    selector.disabled = true;
    return;
  }
  selector.disabled = false;
  selector.innerHTML = aiAssistant.models.map(model => `<option value="${escapeHTML(model.id)}">${escapeHTML(model.label)}</option>`).join('');
  selector.value = aiAssistant.models.some(model => model.id === aiAssistant.modelId) ? aiAssistant.modelId : aiAssistant.models[0].id;
}
async function loadAiModels() {
  if (!isDssWebappRuntime()) { renderAiModelSelector(); return; }
  try {
    const payload = await dssRequest('llm-models');
    aiAssistant.models = Array.isArray(payload.models) ? payload.models : [];
    aiAssistant.modelId = aiAssistant.models.some(model => model.id === aiAssistant.modelId)
      ? aiAssistant.modelId : (payload.defaultModelId || aiAssistant.models[0]?.id || '');
    aiAssistant.available = Boolean(aiAssistant.modelId);
    if (aiAssistant.modelId) localStorage.setItem(storageKey('coding-llm-id'), aiAssistant.modelId);
  } catch (error) {
    aiAssistant.models = []; aiAssistant.modelId = ''; aiAssistant.available = false;
    console.warn('LLM Mesh discovery is unavailable.', error);
  }
  renderAiModelSelector();
}
function aiHelpMarkup(cell) {
  if (!cell.ai?.open) return '';
  const applying = cell.ai.loading ? '<div class="cell-ai-applying">✦ Updating this cell…</div>' : '';
  const error = cell.ai.error ? `<div class="cell-ai-error">${escapeHTML(cell.ai.error)}</div>` : '';
  const review = cell.ai.proposedSource && !cell.ai.loading
    ? `<div class="cell-ai-review"><span>AI edit ready for review</span><div><button type="button" data-ai-review-action="reject" data-ai-review-cell="${escapeHTML(cell.id)}">Reject</button><button type="button" class="accept" data-ai-review-action="accept" data-ai-review-cell="${escapeHTML(cell.id)}">Accept</button></div></div>` : '';
  return `<section class="cell-ai-panel"><header><span>✦ AI edit</span><span>${escapeHTML(aiAssistant.models.find(model => model.id === aiAssistant.modelId)?.label || 'LLM Mesh')}</span><button type="button" data-ai-close="${escapeHTML(cell.id)}" aria-label="Close AI edit">×</button></header><div class="cell-ai-prompts"><button type="button" data-ai-prompt="Fix likely bugs while preserving the intent">Fix bugs</button><button type="button" data-ai-prompt="Make this clearer and more idiomatic while preserving behaviour">Improve</button><button type="button" data-ai-prompt="Add concise documentation where useful">Document</button></div><div class="cell-ai-compose"><textarea data-ai-question="${escapeHTML(cell.id)}" placeholder="Describe the change · Enter to apply · Shift+Enter for a new line">${escapeHTML(cell.ai.question || '')}</textarea><button type="button" class="button primary" data-ai-send="${escapeHTML(cell.id)}" ${cell.ai.loading ? 'disabled' : ''}>${cell.ai.loading ? 'Applying…' : 'Apply'}</button></div>${applying}${error}${review}</section>`;
}
function focusAiQuestion(id) {
  requestAnimationFrame(() => document.querySelector(`[data-id="${id}"] [data-ai-question]`)?.focus());
}
async function askCellAi(id, question, mode = 'rewrite') {
  const cell = getCell(id); if (!cell) return;
  if (!dss.enabled || !aiAssistant.available) {
    cell.ai = { ...(cell.ai || {}), loading: false, error: 'No LLM Mesh coding model is available for this project.' };
    renderCells(); return;
  }
  const baseSource = cell.source;
  // The request is already in flight; do not retain it in the compact editor.
  cell.ai = { ...(cell.ai || {}), open: true, question: '', mode: 'rewrite', loading: true, error: '', response: '', baseSource, proposedSource: '' };
  renderCells();
  try {
    const error = cell.output?.outputs?.find(output => output.output_type === 'error');
    let streamError = '';
    await dssStreamRequest('ai-help/stream', { modelId: aiAssistant.modelId, notebookName: activeNotebook().name, question, mode, error: error ? `${error.ename || 'Error'}: ${error.evalue || ''}` : '', cell: { language: cell.type, source: cell.source } }, (event, payload) => {
      if (event === 'delta') {
        const response = `${cell.ai.response || ''}${payload.text || ''}`;
        cell.ai = { ...cell.ai, response, proposedSource: response };
        BetterNotebookEditor.setReviewEdits(id, minimalReplacementEdit(baseSource, response));
      }
      if (event === 'error') streamError = payload.error || 'LLM Mesh did not complete the request.';
    });
    const proposedSource = streamError ? '' : cell.ai.response;
    cell.ai = { ...cell.ai, loading: false, response: cell.ai.response || (streamError ? '' : 'The model returned no text.'), proposedSource, error: streamError };
  } catch (error) {
    cell.ai = { ...cell.ai, loading: false, error: error.message || 'AI help failed.' };
  }
  renderCells();
}
/** Apply a reviewed source change only to its base revision.
 * @param {string} id Cell key.
 * @param {boolean} accept Accept the edit.
 * @returns {void} Updates editor state.
 */
function resolveCellAiReview(id, accept) {
  const cell = getCell(id); const review = cell?.ai;
  if (!cell || !review?.proposedSource) return;
  if (accept && cell.source !== review.baseSource) {
    cell.ai = { ...review, error: 'This cell changed while the AI edit was being prepared. Reject it and ask again.' };
    renderCells(); return;
  }
  if (accept) {
    cell.source = review.proposedSource; invalidate(cell);
    cell.ai = { ...review, proposedSource: '', baseSource: '', response: '', error: '' };
    queuePythonCheck(cell); save(); renderOutline(); renderLinkedDatasets();
  } else {
    cell.ai = { ...review, proposedSource: '', baseSource: '', response: '', error: '' };
  }
  renderCells();
}
function stagedProposal() {
  const proposal = activeGlobalConversation()?.proposal;
  return proposal?.notebookId === activeNotebook()?.id ? proposal : null;
}
function proposalLineCounts(proposal) {
  return (proposal?.changes || []).reduce((counts, change) => {
    const lines = source => String(source || '').split('\n').filter(Boolean).length;
    if (change.op === 'edit_cell') change.edits.forEach(edit => { counts.added += lines(edit.replacement); counts.removed += lines(edit.expected); });
    if (['replace_cell','delete_cell'].includes(change.op) && getCell(change.cellId)?.source !== change.beforeSource)
    throw new Error('The cell changed after the proposal was prepared.');
  if (change.op === 'replace_cell') { counts.added += lines(change.source); counts.removed += lines(change.beforeSource); }
    if (change.op === 'insert_after') counts.added += lines(change.cell.source);
    if (change.op === 'delete_cell') counts.removed += lines(change.beforeSource);
    if (change.op === 'create_notebook') counts.added += change.cells.reduce((sum, cell) => sum + lines(cell.source), 0);
    return counts;
  }, { added: 0, removed: 0 });
}
function proposalDiffMarkup(proposal) {
  const counts = proposalLineCounts(proposal); const notebook = activeNotebook();
  const extension = 'ipynb';
  const actions = proposal.changes.length
    ? '<footer><button class="button ghost" data-global-ai-reject>Reject all</button><button class="button primary" data-global-ai-accept>Accept all</button></footer>'
    : '<p class="proposal-empty">No changes are staged. Ask for a specific edit to create a reviewable diff.</p>';
  return `<header><div><span class="eyebrow">STAGED NOTEBOOK DIFF</span><strong>${escapeHTML(notebook?.name || 'notebook')}.${extension}</strong></div><button class="icon-button" data-global-ai-reject title="Reject all staged changes" aria-label="Reject all staged changes">×</button></header><div class="proposal-file-summary"><strong>${proposal.changes.length} staged cell change${proposal.changes.length === 1 ? '' : 's'}</strong><span class="diff-added">+${counts.added}</span><span class="diff-removed">−${counts.removed}</span></div><p>${escapeHTML(proposal.message)}${proposal.changes.length ? ' Review each change directly in the notebook.' : ''}</p>${actions}`;
}
function inlineProposalMarkup(change) {
  if (change.op === 'edit_cell') return '';
  if (['replace_cell','delete_cell'].includes(change.op) && getCell(change.cellId)?.source !== change.beforeSource)
    throw new Error('The cell changed after the proposal was prepared.');
  if (change.op === 'replace_cell') return `<section class="inline-ai-review replace" data-staged-change="${escapeHTML(change.id)}"><header><span>✦ AI proposed edit</span><span class="staged-kind">${escapeHTML(change.type)}</span><div><button data-staged-action="reject" data-staged-change-id="${escapeHTML(change.id)}">Reject</button><button class="accept" data-staged-action="accept" data-staged-change-id="${escapeHTML(change.id)}">Accept</button></div></header><div class="inline-ai-diff"><pre><del>${escapeHTML(change.beforeSource)}</del><ins>${escapeHTML(change.source)}</ins></pre></div></section>`;
  if (change.op === 'delete_cell') return `<section class="inline-ai-review delete" data-staged-change="${escapeHTML(change.id)}"><header><span>✦ AI proposed deletion</span><div><button data-staged-action="reject" data-staged-change-id="${escapeHTML(change.id)}">Keep cell</button><button class="accept danger" data-staged-action="accept" data-staged-change-id="${escapeHTML(change.id)}">Delete cell</button></div></header><pre><del>${escapeHTML(change.beforeSource)}</del></pre></section>`;
  if (change.op === 'insert_after') return `<section class="inline-ai-review insert" data-staged-change="${escapeHTML(change.id)}"><header><span>✦ AI proposed new ${escapeHTML(change.cell.type)} cell</span><div><button data-staged-action="reject" data-staged-change-id="${escapeHTML(change.id)}">Reject</button><button class="accept" data-staged-action="accept" data-staged-change-id="${escapeHTML(change.id)}">Add cell</button></div></header><pre><ins>${escapeHTML(change.cell.source)}</ins></pre></section>`;
  return '';
}
function stagedEditControlsMarkup(change) {
  return `<div class="cell-ai-staged-controls" data-staged-change="${escapeHTML(change.id)}"><button data-staged-action="reject" data-staged-change-id="${escapeHTML(change.id)}">Reject</button><button class="accept" data-staged-action="accept" data-staged-change-id="${escapeHTML(change.id)}">Accept</button></div>`;
}
function globalConversationPreview(conversation) {
  const userMessages = conversation.messages.filter(message => message.role === 'user');
  return userMessages.length ? userMessages[userMessages.length - 1].content : 'No messages yet';
}
function deleteGlobalAssistantConversation(id) {
  const existing = globalAssistant.conversations.find(conversation => conversation.id === id);
  if (!existing) return;
  globalAssistant.conversations = globalAssistant.conversations.filter(conversation => conversation.id !== id);
  if (!globalAssistant.conversations.length) {
    const replacement = { id: crypto.randomUUID(), title: 'New conversation', messages: [], proposal: null, updatedAt: Date.now() };
    globalAssistant.conversations.push(replacement);
  }
  if (globalAssistant.activeConversationId === id) {
    globalAssistant.activeConversationId = globalAssistant.conversations.slice().sort((left, right) => right.updatedAt - left.updatedAt)[0].id;
  }
  globalAssistant.view = 'list';
  persistGlobalAssistantConversations(); renderCells(); renderGlobalAssistant();
}
function renderGlobalAssistant() {
  const drawer = document.querySelector('#global-ai-drawer'); if (!drawer) return;
  drawer.classList.toggle('hidden', !globalAssistant.open);
  const conversation = activeGlobalConversation();
  const isList = globalAssistant.view === 'list';
  drawer.classList.toggle('conversation-list-mode', isList);
  const browser = document.querySelector('#global-ai-conversation-browser');
  browser.classList.toggle('hidden', !isList);
  browser.innerHTML = `<button class="button primary global-ai-new" id="new-global-ai-conversation">+ New conversation</button>${globalAssistant.conversations.slice().sort((left, right) => right.updatedAt - left.updatedAt).map(item => `<article class="global-ai-conversation-card ${item.id === conversation.id ? 'active' : ''}"><button class="global-ai-conversation-open" data-global-ai-conversation="${escapeHTML(item.id)}"><strong>${escapeHTML(item.title || 'New conversation')}</strong><span>${escapeHTML(globalConversationPreview(item))}</span><time>${new Date(item.updatedAt).toLocaleDateString()}</time></button><button class="global-ai-conversation-delete" data-global-ai-delete="${escapeHTML(item.id)}" title="Delete conversation" aria-label="Delete conversation">⌫</button></article>`).join('')}`;
  document.querySelector('#global-ai-title-text').textContent = isList ? 'Conversations' : (conversation.title || 'New conversation');
  document.querySelector('#global-ai-back').classList.toggle('hidden', isList);
  const messages = document.querySelector('#global-ai-messages');
  messages.classList.toggle('hidden', isList);
  messages.innerHTML = conversation.messages.map(message => `<article class="global-ai-message ${message.role}"><strong>${message.role === 'user' ? 'You' : 'Notebook AI'}</strong><div>${message.role === 'assistant' ? markdownMarkup(message.content || 'Preparing proposal…') : escapeHTML(message.content)}</div></article>`).join('') || '<p class="global-ai-empty">Ask for an explanation, a notebook-wide refactor, or a new notebook.</p>';
  messages.scrollTop = messages.scrollHeight;
  const proposal = document.querySelector('#global-ai-proposal');
  const currentProposal = stagedProposal();
  proposal.classList.toggle('hidden', isList || !currentProposal); proposal.innerHTML = currentProposal ? proposalDiffMarkup(currentProposal) : '';
  document.querySelector('#global-ai-form').classList.toggle('hidden', isList);
  document.querySelector('.global-ai-note').classList.toggle('hidden', isList);
}
function openGlobalAssistant() { globalAssistant.open = true; globalAssistant.view = 'list'; renderGlobalAssistant(); }
function closeGlobalAssistant() { globalAssistant.open = false; renderGlobalAssistant(); }
const reviewContext = createContextReview({
  activeNotebook, datasets:getDatasets,
  selection:() => new Set(state.selected.size ? state.selected : [state.activeCellId || state.cells[0]?.id]),
  model:() => ({id:aiAssistant.available ? aiAssistant.modelId : ''}),
  send:(owner,packet) => {
    if (!globalAssistant.open) openGlobalAssistant();
    globalAssistant.view = 'conversation';
    sendGlobalAssistantQuestion(owner,packet);
  },
});

/** Stream a reviewed request. @param {object} notebook Original notebook.
 * @param {object} packet Reviewed model and context. @returns {Promise<void>} Stages a proposal.
 */
async function sendGlobalAssistantQuestion(notebook,packet) {
  const {question} = packet;
  const conversation = activeGlobalConversation();
  if (!question || conversation.loading) return;
  const userMessage = { role: 'user', content: question };
  const assistantMessage = { role: 'assistant', content: '' };
  conversation.messages.push(userMessage, assistantMessage); conversation.loading = true; conversation.proposal = null; conversation.title = conversation.messages.filter(message => message.role === 'user').length === 1 ? question.slice(0, 38) : conversation.title; conversation.updatedAt = Date.now(); persistGlobalAssistantConversations(); renderCells(); renderGlobalAssistant();
  let streamError = '';
  try {
    if (!dss.enabled || !aiAssistant.available) throw new Error('No LLM Mesh coding model is available for this project.');
    let rawProposal = null;
    await dssStreamRequest('notebook-assistant/stream', packet, (event, payload) => {
      if (event === 'delta') { assistantMessage.content += payload.text || ''; renderGlobalAssistant(); }
      if (event === 'proposal') rawProposal = payload.proposal;
      if (event === 'error') streamError = payload.error || 'Notebook AI did not complete the request.';
    });
    if (streamError) throw new Error(streamError);
    if (!rawProposal) throw new Error('Notebook AI did not return a change proposal.');
    if (activeNotebook() !== notebook || packet.notebook.cells.some(cell =>
      !notebook.cells.some(item => item.id === cell.id && item.source === cell.source && item.type === cell.type))) {
      throw new Error('The reviewed cells changed while the assistant was responding.');
    }
    conversation.proposal = sanitizeNotebookProposal(rawProposal, packet.notebook.cells, notebook.id);
    renderCells();
  } catch (error) {
    assistantMessage.content = `Unable to prepare a proposal: ${error.message}`;
  } finally {
    conversation.loading = false; conversation.updatedAt = Date.now(); persistGlobalAssistantConversations(); renderGlobalAssistant();
  }
}
async function applyGlobalAssistantProposal() {
  const conversation = activeGlobalConversation(); const proposal = stagedProposal(); if (!proposal?.changes?.length) return;
  for (const change of [...proposal.changes]) await applyGlobalAssistantProposalChange(change.id);
}
/** Apply one reviewed change and invalidate obsolete results.
 * @param {string} changeId Staged change key.
 * @returns {Promise<void>} Resolves after processing.
 */
async function applyGlobalAssistantProposalChange(changeId) {
  const conversation = activeGlobalConversation(); const proposal = stagedProposal();
  const change = proposal?.changes?.find(item => item.id === changeId); if (!change) return;
  if (change.op === 'edit_cell') {
    const cell = getCell(change.cellId);
    if (cell) {
      const currentEdits = validatedLineEdits(cell.source, change.edits);
      if (currentEdits.length !== change.edits.length) throw new Error('This cell changed after the AI proposal was created. Reject the stale proposal and ask again.');
      cell.source = applyLineEdits(cell.source, currentEdits); invalidate(cell); queuePythonCheck(cell); save();
    }
  }
  if (['replace_cell','delete_cell'].includes(change.op) && getCell(change.cellId)?.source !== change.beforeSource)
    throw new Error('The cell changed after the proposal was prepared.');
  if (change.op === 'replace_cell') { const cell = getCell(change.cellId); if (cell) { Object.assign(cell, { type: change.type, source: change.source }); invalidate(cell); queuePythonCheck(cell); save(); } }
  if (change.op === 'insert_after') { const index = cellIndex(change.cellId); if (index >= 0) { state.cells.splice(index + 1, 0, { ...newCell(change.cell.type), source: change.cell.source }); save(); } }
  if (change.op === 'delete_cell' && state.cells.length > 1) { state.cells = state.cells.filter(cell => cell.id !== change.cellId); save(); }
  if (change.op === 'create_notebook') {
    if (!dss.enabled) throw new Error('DSS is unavailable; the notebook was not created.');
      const payload = await dssRequest('notebooks', { method: 'POST', body: JSON.stringify({ name: change.name, runtimeId: dss.activeRuntimeId }) });
      const notebook = { id: change.name, name: change.name, language: 'PYTHON', cells: change.cells.map(cell => ({ ...newCell(cell.type), source: cell.source })), open: true, updatedAt: Date.now(), folderId: null, loaded: true, revision: payload.revision, dssContent: payload.notebook, runtimeId: runtimeIdFor(payload.notebook.metadata?.kernelspec) };
      state.notebooks.notebooks.push(notebook); await saveDssNotebook(notebook);
  }
  proposal.changes = proposal.changes.filter(item => item.id !== changeId);
  if (!proposal.changes.length) { conversation.proposal = null; conversation.messages.push({ role: 'assistant', content: 'All staged notebook changes were applied.' }); }
  persistGlobalAssistantConversations(); renderWorkspace(); renderGlobalAssistant();
}
function rejectGlobalAssistantProposalChange(changeId) {
  const conversation = activeGlobalConversation(); const proposal = stagedProposal(); if (!proposal) return;
  proposal.changes = proposal.changes.filter(item => item.id !== changeId);
  if (!proposal.changes.length) conversation.proposal = null;
  persistGlobalAssistantConversations(); renderCells(); renderGlobalAssistant();
}
  function bindEvents() {
document.querySelector('#context-ai-action')?.addEventListener('click', () => reviewContext('', 'flow'));
document.querySelector('#ai-model-selector')?.addEventListener('change', event => {
  aiAssistant.modelId = event.target.value;
  if (aiAssistant.modelId) localStorage.setItem(storageKey('coding-llm-id'), aiAssistant.modelId);
  setSavedState(`AI help model: ${aiAssistant.models.find(model => model.id === aiAssistant.modelId)?.label || aiAssistant.modelId}`);
});
document.querySelector('#global-ai-button')?.addEventListener('click', openGlobalAssistant);
document.querySelector('#close-global-ai')?.addEventListener('click', closeGlobalAssistant);
document.querySelector('#global-ai-back')?.addEventListener('click', () => { globalAssistant.view = 'list'; renderGlobalAssistant(); });
document.querySelector('#global-ai-conversation-browser')?.addEventListener('click', event => {
  if (event.target.closest('#new-global-ai-conversation')) {
    const conversation = { id: crypto.randomUUID(), title: 'New conversation', messages: [], proposal: null, updatedAt: Date.now() };
    globalAssistant.conversations.push(conversation); globalAssistant.activeConversationId = conversation.id; globalAssistant.view = 'conversation'; persistGlobalAssistantConversations(); renderCells(); renderGlobalAssistant(); requestAnimationFrame(() => document.querySelector('#global-ai-input')?.focus());
  }
  const deleteButton = event.target.closest('[data-global-ai-delete]');
  if (deleteButton) { deleteGlobalAssistantConversation(deleteButton.dataset.globalAiDelete); return; }
  const conversationButton = event.target.closest('[data-global-ai-conversation]');
  if (conversationButton) { globalAssistant.activeConversationId = conversationButton.dataset.globalAiConversation; globalAssistant.view = 'conversation'; persistGlobalAssistantConversations(); renderCells(); renderGlobalAssistant(); requestAnimationFrame(() => document.querySelector('#global-ai-input')?.focus()); }
});
document.querySelector('#global-ai-form')?.addEventListener('submit', event => { event.preventDefault(); const input = document.querySelector('#global-ai-input'); const question = input?.value.trim(); if (!question) return; reviewContext(question); });
document.querySelector('#global-ai-input')?.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
  event.preventDefault();
  document.querySelector('#global-ai-form')?.requestSubmit();
});
document.querySelector('#global-ai-proposal')?.addEventListener('click', async event => {
  if (event.target.closest('[data-global-ai-reject]')) { activeGlobalConversation().proposal = null; persistGlobalAssistantConversations(); renderCells(); renderGlobalAssistant(); }
  if (event.target.closest('[data-global-ai-accept]')) { try { await applyGlobalAssistantProposal(); } catch (error) { setSavedState(`Could not apply AI proposal: ${error.message}`, true); } }
});
document.addEventListener('click', async event => {
  const action = event.target.closest('[data-staged-action]'); if (!action) return;
  event.preventDefault(); event.stopPropagation();
  try {
    if (action.dataset.stagedAction === 'accept') await applyGlobalAssistantProposalChange(action.dataset.stagedChangeId);
    if (action.dataset.stagedAction === 'reject') rejectGlobalAssistantProposalChange(action.dataset.stagedChangeId);
  } catch (error) { setSavedState(`Could not apply staged AI change: ${error.message}`, true); }
});
  }
  return { bindEvents, loadAiModels, aiHelpMarkup, focusAiQuestion, askCellAi,
    resolveCellAiReview, stagedProposal, inlineProposalMarkup, stagedEditControlsMarkup,
    deleteGlobalAssistantConversation, renderGlobalAssistant, openGlobalAssistant,
    closeGlobalAssistant, sendGlobalAssistantQuestion, applyGlobalAssistantProposal,
    applyGlobalAssistantProposalChange, rejectGlobalAssistantProposalChange };
}
