import { dependencyGraph, related, staleResults } from '../../domain/dependencies.js';

/** Coordinate incremental Python parsing, result warnings and explicit execution plans.
 * @param {object} options Notebook, transport, navigation and execution callbacks.
 * @returns {object} Update and render hooks for the notebook editor.
 */
export function createDependencyView({activeNotebook, request, revealCell, runCell, setSavedState, sqlConnection}) {
  const models = new WeakMap();
  const dialog = document.querySelector('#dependency-dialog');
  const body = dialog.querySelector('section');
  const title = dialog.querySelector('h2');
  const run = dialog.querySelector('#dependency-run');
  const mode = dialog.querySelector('select');
  let root, owner, connection, plan = [];

  /** Paint warnings without replacing the mounted code editors.
   * @returns {void} Updates the current notebook only.
   */
  function paint() {
    const notebook = activeNotebook();
    const model = models.get(notebook);
    if (!model) return;
    for (const element of document.querySelectorAll('#cells .cell')) {
      const id = element.dataset.id;
      const button = element.querySelector('.dependencies');
      const node = model.graph.get(id);
      const stale = model.stale.has(id);
      element.classList.toggle('potentially-stale', stale);
      button.hidden = !['python','sql'].includes(element.dataset.type);
      button.textContent = model.error ? 'Analysis unavailable' : stale ? 'Possibly stale' : node?.warning ? 'Partial analysis' : 'Dependencies';
      button.title = node ? [node.warning, node.upstream.size + ' inputs', node.downstream.size + ' consumers'].filter(Boolean).join(' · ') : 'Inspect cell dependencies';
    }
  }

  /** Resolve symbols for new or edited sources and reuse the rest.
   * @param {object} notebook Notebook being inspected. @param {object} model Notebook-local cache.
   * @returns {Promise<void>} Commits only the latest analysis.
   */
  async function analyze(notebook, model) {
    clearTimeout(model.timer);
    const ticket = ++model.ticket;
    const nodes = [], missing = [];
    for (const [index, cell] of notebook.cells.entries()) {
      if (!['sql','python'].includes(cell.type)) continue;
      const { id, type, source } = cell;
      const node = {id, type, source, index, reads:[], writes:[], warning:''};
      const prior = model.graph.get(id);
      if (type === 'sql') {
        node.writes = ['_sql_result','_sql_executor','SQLExecutor2'];
        node.warning = 'SQL table dependencies are external';
      } else if (source.length > 200000) node.warning = 'Cell too large to analyze';
      else if (prior?.source === source && prior.type === type) {
        node.reads = prior.reads; node.writes = prior.writes; node.warning = prior.warning;
      } else missing.push(node);
      nodes.push(node);
    }
    try {
      while (missing.length) {
        let size = 0, count = 0;
        while (count < Math.min(100,missing.length) && (size += missing[count].source.length) <= 1000000) count++;
        const batch = missing.splice(0,count);
        const {symbols} = await request('cell-symbols',{method:'POST',body:JSON.stringify({sources:batch.map(node => node.source)})});
        if (ticket !== model.ticket) return;
        if (symbols?.length !== batch.length) throw new Error('Missing cell analysis');
        batch.forEach((node,i) => Object.assign(node,symbols[i]));
      }
      const graph = dependencyGraph(nodes);
      model.stale = staleResults(graph, model.graph, notebook.cells, model.stale);
      model.graph = graph;
      model.error = false;
    } catch {
      if (ticket !== model.ticket) return;
      model.error = true;
    }
    if (activeNotebook() === notebook) {
      paint();
      if (dialog.open && owner === notebook) { mode.disabled = false; preview(); }
    }
  }

  /** Schedule analysis after an edit or immediately after execution.
   * @param {object} notebook Edited notebook. @param {boolean} immediate Skip debounce.
   * @returns {void} Invalidates outstanding parse responses.
   */
  function update(notebook, immediate = false) {
    if (!notebook) return;
    if (!models.has(notebook)) models.set(notebook, {ticket:0,graph:new Map(),stale:new Set()});
    const model = models.get(notebook);
    model.ticket++;
    clearTimeout(model.timer);
    if (immediate) analyze(notebook,model);
    else model.timer = setTimeout(() => analyze(notebook,model), 250);
  }

  /** Preview the exact set of cells that would execute.
   * @returns {void} Renders links, source and limitations using text nodes.
   */
  function preview() {
    const model = models.get(owner);
    const graph = model.graph;
    const target = graph.get(root);
    body.replaceChildren();
    run.disabled = true;
    if (model.error || !target) { body.textContent = 'Analysis unavailable. Close and retry.'; return; }
    const before = related(graph,root,'upstream'), after = related(graph,root,'downstream');
    title.textContent = 'Cell ' + (target.index+1) + ' · ' + before.length + ' upstream · ' + after.length + ' downstream';
    plan = mode.value === 'upstream' ? [...before,target] : [target,...after];
    run.textContent = 'Run ' + plan.length + (plan.length === 1 ? ' cell' : ' cells');
    connection = sqlConnection();
    if (plan.some(node => node.type === 'sql')) {
      body.append('SQL connection: ' + (connection || 'none selected') + '. ');
    }
    const warnings = [...graph.values()].filter(node => node.warning);
    if (warnings.length) body.append('Partial analysis. ' + warnings.map(node => 'Cell ' + (node.index+1) + ' · ' + node.warning).join(', '));
    for (const node of plan) {
      const section = document.createElement('article');
      const jump = document.createElement('button');
      jump.className = 'button';
      jump.textContent = 'Cell ' + (node.index+1) + (node.id === root ? ' · Selected' : '') + (model.stale.has(node.id) ? ' · Possibly stale' : '');
      jump.onclick = () => { dialog.close(); revealCell(node.id); };
      const labels = [...node.upstream].map(([id,names]) => names.join(', ') + ' from cell ' + (graph.get(id).index+1));
      const code = document.createElement('pre');
      code.textContent = node.source;
      section.append(jump, ' ' + labels.join(' · '), code);
      body.append(section);
    }
    run.disabled = !connection && plan.some(node => node.type === 'sql');
  }

  document.querySelector('#cells').addEventListener('click', async event => {
    const button = event.target.closest('.dependencies');
    if (!button) return;
    root = button.closest('.cell').dataset.id;
    owner = activeNotebook();
    title.textContent = 'Cell dependencies';
    mode.disabled = true;
    mode.value = 'upstream';
    body.textContent = 'Analyzing cells…';
    run.disabled = true;
    dialog.showModal();
    await analyze(owner,models.get(owner));
  });
  mode.onchange = preview;
  dialog.querySelector('.icon-button').onclick = () => dialog.close();
  run.onclick = async () => {
    const notebook = owner, steps = plan, plannedConnection = connection;
    dialog.close();
    for (const step of steps) {
      const cell = notebook.cells[step.index];
      const changed = cell?.id !== step.id || cell.type !== step.type || cell.source !== step.source;
      if (changed || (step.type === 'sql' && sqlConnection() !== plannedConnection) || activeNotebook() !== notebook) {
        setSavedState('Dependency run stopped because the notebook changed.',true);
        break;
      }
      if (!await runCell(step.id)) break;
    }
  };
  return {update,paint};
}
