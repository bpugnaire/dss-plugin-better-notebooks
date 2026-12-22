import * as BetterNotebookEditor from '../../editor.js';
import { hydrateRichMime } from '../../mime-renderers.js';
import { sectionModel } from '../../modules/markdown-sections.js';
import { captureScrollPositions as captureRenderScroll, restoreScrollPositions as restoreRenderScroll } from '../../modules/rendering.js';

/** Cell-list DOM boundary. Feature behavior is supplied through callbacks. */
export function createCellView({ state, getActiveNotebook, getDatasets, getConnections, getProposal, executionState, executionLabel, executionIcon,
  aiHelpMarkup, markdownMarkup, outputMarkup, escapeHTML, minimalReplacementEdit, stagedEditControlsMarkup, inlineProposalMarkup,
  symbolsBefore, updateCell, runCell, runAndAdvance, inspectInDssKernel, completeInDssKernel, columnCompletions, navigateSymbol,
  renderToolbar, renderOutline, renderCellMinimap }) {
  const cellsEl = document.querySelector('#cells');
  const template = document.querySelector('#cell-template');
function renderCells() {
  const scrollPositions = captureRenderScroll(cellsEl);
  const editorApi = BetterNotebookEditor;
  editorApi.destroyAll();
  cellsEl.innerHTML = '';
  const markdownSections = sectionModel(state.cells);
  const proposal = getProposal();
  state.cells.forEach((data, index) => {
    const section = markdownSections.sections.get(data.id);
    const node = template.content.firstElementChild.cloneNode(true);
    node.dataset.id = data.id; node.dataset.type = data.type; node.draggable = false;
    if (data.type === 'markdown' && !data.markdownEditing) node.classList.add('markdown-display');
    if (data.type === 'markdown' && data.markdownEditing) node.classList.add('markdown-editing');
    node.querySelector('.drag-handle').draggable = false;
    if (state.selected.has(data.id)) node.classList.add('selected');
    if (state.activeCellId === data.id) node.classList.add('active');
    const executionDetail = executionState(data);
    if (executionDetail.status === 'running') node.classList.add('running');
    node.dataset.executionStatus = executionDetail.status;
    if (markdownSections.hidden.has(data.id)) node.classList.add('section-hidden');
    if (section?.collapsedCount && !data.markdownEditing) {
      const collapseButton = node.querySelector('.section-collapse');
      collapseButton.classList.remove('hidden');
      collapseButton.dataset.toggleSection = data.id;
      collapseButton.textContent = data.collapsed ? '›' : '⌄';
      collapseButton.title = `${data.collapsed ? 'Expand' : 'Collapse'} ${section.title} section`;
      collapseButton.setAttribute('aria-label', collapseButton.title);
    }
    const language = node.querySelector('.cell-language'); language.classList.add(data.type);
    const editorHost = node.querySelector('.code-editor');
    if (data.type === 'markdown' && data.markdownEditing) editorHost.classList.add('editing');
    node.querySelector('.cell-check').checked = state.selected.has(data.id);
    node.querySelector('.cell-ai-container').innerHTML = aiHelpMarkup(data);
    node.querySelector('.cell-output').innerHTML = data.type === 'markdown' && !data.markdownEditing
      ? `<div class="markdown-render" tabindex="0">${markdownMarkup(data.source)}${data.collapsed && section?.collapsedCount ? `<button class="collapsed-section-summary" type="button" data-toggle-section="${escapeHTML(data.id)}">${section.collapsedCount} cell${section.collapsedCount === 1 ? '' : 's'} collapsed</button>` : ''}</div>`
      : outputMarkup(data.output, data.id);
    const meta = node.querySelector('.execution-meta-top');
    const label = executionLabel(data); const icon = executionIcon(executionDetail.status);
    meta.textContent = label ? `${icon ? `${icon} ` : ''}${label}` : '';
    meta.dataset.executionStatus = executionDetail.status;
    meta.classList.toggle('success', executionDetail.status === 'succeeded');
    meta.classList.toggle('error', executionDetail.status === 'failed');
    meta.classList.toggle('neutral', ['queued', 'running', 'interrupted'].includes(executionDetail.status));
    node.querySelector('.cell-footer').hidden = true;
    node.querySelector('.more-cell').setAttribute('aria-label', `More actions for cell ${index + 1}`);
    if (executionDetail.status === 'running') { const run = node.querySelector('.run-cell'); run.classList.add('is-running'); run.title = 'Interrupt execution'; run.setAttribute('aria-label', 'Interrupt execution'); }
    const cellChanges = (proposal?.changes || []).filter(change => ['edit_cell', 'replace_cell', 'delete_cell'].includes(change.op) && change.cellId === data.id);
    const inCellReviewEdits = data.ai?.proposedSource && data.ai.baseSource === data.source
      ? minimalReplacementEdit(data.source, data.ai.proposedSource) : [];
    if (cellChanges.length) {
      node.classList.add('has-staged-ai-change');
      const lineEdits = cellChanges.filter(change => change.op === 'edit_cell');
      if (lineEdits.length) node.querySelector('.cell-actions').insertAdjacentHTML('afterbegin', lineEdits.map(stagedEditControlsMarkup).join(''));
      node.querySelector('.cell-footer').insertAdjacentHTML('beforebegin', cellChanges.map(inlineProposalMarkup).join(''));
    }
    if (inCellReviewEdits.length) node.classList.add('has-staged-ai-change');
    cellsEl.appendChild(node);
    const insertedChanges = (proposal?.changes || []).filter(change => change.op === 'insert_after' && change.cellId === data.id);
    insertedChanges.forEach(change => {
      const review = document.createElement('div'); review.className = 'inline-ai-insert-row'; review.innerHTML = inlineProposalMarkup(change); cellsEl.appendChild(review);
    });
    if (!markdownSections.hidden.has(data.id)) {
      editorApi.mount({
        id: data.id, sourceContext: () => state.cells.slice(0,index).filter(cell => cell.type === 'python').map(cell => cell.source), parent: editorHost, source: data.source, type: data.type, datasets: getDatasets(), symbols: () => symbolsBefore(data.id), connections: getConnections(),
        onChange: source => updateCell(data.id, { source }), onRun: () => runCell(data.id), onRunAndAdvance: () => runAndAdvance(data.id), onInspect: ({ code, pos }) => inspectInDssKernel(getActiveNotebook(), code, pos), onComplete: ({ code, pos }) => completeInDssKernel(getActiveNotebook(), code, pos),
        onColumns: name => columnCompletions(getActiveNotebook(),name),
        onNavigate: data.type === 'python' ? mode => navigateSymbol(data.id,mode) : null,
      });
      editorApi.setReviewEdits(data.id, [...cellChanges.filter(change => change.op === 'edit_cell').flatMap(change => change.edits), ...inCellReviewEdits]);
      editorApi.setDiagnostic(data.id, data.lint?.source === data.source ? data.lint.diagnostics : []);
    }
    const gap = document.createElement('div'); gap.className = 'cell-insert-gap'; gap.dataset.dropIndex = String(index + 1); gap.innerHTML = `<div class="insert-menu"><button data-insert-after="${data.id}" data-insert-type="python">+&nbsp; Code Cell</button><button data-insert-after="${data.id}" data-insert-type="markdown">+&nbsp; Markdown Cell</button></div>`; cellsEl.appendChild(gap);
  });
  renderToolbar(); renderOutline(); renderCellMinimap();
  hydrateRichMime(cellsEl).catch(error => console.warn('Could not hydrate rich outputs.', error));
  // Removing a focused CodeMirror node can cause the browser to compensate
  // after one or more layout frames. This is most visible when the final cell
  // changes height because there is no content below it. Reapply the captured
  // viewport after those deferred layouts without calling scrollIntoView.
  requestAnimationFrame(() => {
    restoreRenderScroll(scrollPositions);
    requestAnimationFrame(() => restoreRenderScroll(scrollPositions));
    window.setTimeout(() => restoreRenderScroll(scrollPositions), 50);
    window.setTimeout(() => restoreRenderScroll(scrollPositions), 180);
  });
}
  return { render: renderCells };
}
