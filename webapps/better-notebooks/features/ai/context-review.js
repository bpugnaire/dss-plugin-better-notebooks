import { linkedDatasets } from '../../modules/dataset-integration.js';
import { historyFor } from '../../domain/reproducibility.js';

/** Collect reviewed context from the notebook without incidental data or conversation history.
 * @param {object} options Notebook, selected cells, datasets and opt-in flags.
 * @returns {object} Exact context shown before the request.
 */
export function assistantContext({notebook,cells,datasets,schema,errors,verification}) {
  const snapshot = {
    name:notebook.name, language:notebook.language,
    selectedCellIds:cells.map(cell => cell.id),
    cells:cells.map(({id,type,source}) => ({id,type,source})),
  };
  if (schema) snapshot.datasets = linkedDatasets(cells,datasets).map(dataset => ({
    name:dataset.name,columns:dataset.columns.map(({name,type}) => ({name,type})),
  }));
  if (errors) snapshot.errors = cells.flatMap(cell => (cell.output?.outputs || [])
    .filter(output => output.output_type === 'error')
    .map(output => ({cellId:cell.id,name:output.ename,message:String(output.evalue || '').slice(0,800)})));
  if (verification) {
    const run = historyFor(notebook).runs[0];
    if (run) snapshot.verification = {status:run.status,runtime:run.runtime,
      steps:run.steps.slice(0,100).map(({label,status,ms,observed}) => ({label,status,ms,observed}))};
  }
  return snapshot;
}

const prompts = {
  review:'Review the selected cells. Explain issues and propose changes only where needed.',
  debug:'Explain the failure in the selected cells. Propose a minimal fix if the supplied context supports one.',
  tests:'Suggest data validation checks for these cells. Propose a test cell where appropriate.',
  flow:'Review these cells for a DSS Python recipe. Identify required Flow inputs and outputs, sampling, side effects, and validation gaps.',
};

/** Bind an explicit review step before sending selected context to LLM Mesh.
 * @param {object} options Notebook, dataset, model, and send callbacks. @returns {Function} Opens review.
 */
export function createContextReview({activeNotebook, selection, datasets, model, send}) {
  const dialog = document.querySelector('#ai-context-dialog');
  const form = dialog.querySelector('#ai-context-form');
  const preview = dialog.querySelector('pre');
  const status = dialog.querySelector('[role=status]');
  const choices = dialog.querySelector('#ai-context-cells');
  const button = form.querySelector('button[type=submit]');
  let owner,cells,packet;
  /** Build the exact packet for the preview. @returns {void} Updates context and send state. */
  function render() {
    const selected = new Set([...choices.querySelectorAll('input:checked')].map(box => box.value));
    const included = cells.filter(cell => selected.has(cell.id));
    const task = form.elements.task.value;
    const question = [prompts[task],form.elements.question.value.trim()].filter(Boolean).join('\n\n');
    const chosen = model();
    packet = {modelId:chosen.id,question,notebook:assistantContext({notebook:owner,cells:included,datasets:datasets(),
      schema:form.elements.schema.checked,errors:form.elements.errors.checked,verification:form.elements.verification.checked})};
    preview.textContent = JSON.stringify(packet,null,2);
    const oversized = JSON.stringify(packet.notebook).length > 180000 || question.length > 10000;
    status.textContent = !chosen.id ? 'No LLM Mesh coding model is available.' : oversized ? 'Select fewer cells or shorten the question.' : '';
    button.disabled = !chosen.id || !question || !included.length || oversized;
  }
  form.oninput = render;
  form.onsubmit = event => {
    event.preventDefault();
    if (button.disabled || activeNotebook() !== owner) return;
    if (packet.notebook.cells.some(cell => !owner.cells.some(item => item.id === cell.id && item.source === cell.source && item.type === cell.type))) {
      status.textContent = 'A selected cell changed. Reopen this preview.';
      button.disabled = true;
      return;
    }
    dialog.close();
    send(owner,packet);
  };
  return (question = '', task = 'custom') => {
    owner = activeNotebook();
    if (!owner || dialog.open) return;
    form.reset();
    form.elements.question.value = question;
    form.elements.task.value = task;
    cells = owner.cells;
    const ids = selection();
    choices.replaceChildren();
    for (const cell of cells) {
      const row = document.createElement('label');
      const box = document.createElement('input');
      box.type = 'checkbox'; box.value = cell.id; box.checked = ids.has(cell.id);
      row.append(box, 'Cell ' + (cells.indexOf(cell)+1) + ' · ' + cell.type);
      choices.append(row);
    }
    render();
    dialog.showModal();
  };
}
