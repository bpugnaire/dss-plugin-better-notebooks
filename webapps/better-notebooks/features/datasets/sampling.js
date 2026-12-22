import { datasetVariableName } from '../../modules/dataset-integration.js';

/** Estimate an exploration limit, giving variable-width fields more room.
 * @param {object[]} columns Selected DSS columns. @returns {number} Suggested rows.
 */
export function suggestedRows(columns) {
  if (!columns.length) return 1000;
  const weight = columns.reduce((n,c) => n + (/string|array|map|object|geometry/i.test(c.type) ? 4 : 1),0);
  return Math.max(100, Math.min(10000, Math.floor(1000 / weight) * 100));
}

/** Compile the selected source, projection and sampling strategy to standalone Python.
 * @param {object} dataset DSS metadata. @param {object} settings Validated sampling choices.
 * @returns {string} A previewable Python cell. No data is read here.
 */
export function samplingCode(dataset, {method,limit,columns,order,seed}) {
  const variable = datasetVariableName(dataset.name);
  const datasetExpr = 'dataiku.Dataset(' + JSON.stringify(dataset.name) + ')';
  const projection = columns.length ? 'columns=' + JSON.stringify(columns) : '';
  if (dataset.columns?.length && !columns.length) throw new Error('Select at least one column.');
  if (method !== 'full' && (!Number.isInteger(limit) || limit < 1 || limit > 1000000))
    throw new Error('Choose a row limit between 1 and 1,000,000.');
  if (method === 'random') {
    if (!Number.isInteger(seed) || seed < 0 || seed > 4294967295) throw new Error('Choose a seed between 0 and 4,294,967,295.');
    // Assign independent random ranks as rows stream in. Keep only the best N.
    return `import dataiku
import numpy as np
import pandas as pd

# Uniform sample without replacement. Reproducible for the same row order.
def _sample_rows(dataset, n, seed):
    rng = np.random.default_rng(seed)
    sample = pd.DataFrame()
    ranks = np.empty(0)
    for chunk in dataset.iter_dataframes(chunksize=10000${projection ? ', ' + projection : ''}):
        rows = pd.concat([sample, chunk], ignore_index=True)
        ranks = np.concatenate([ranks, rng.random(len(chunk))])
        keep = ranks.argsort()[:n]
        sample = rows.iloc[keep]
        ranks = ranks[keep]
    return sample.reset_index(drop=True)

${variable} = _sample_rows(${datasetExpr}, n=${limit}, seed=${seed})
${variable}.head()`;
  }
  const args = projection ? [projection] : [];
  if (method === 'head') args.push('sampling="head"', 'limit=' + limit);
  else if (['asc','desc'].includes(method)) {
    if (!columns.includes(order)) throw new Error('Select a sort column from the included columns.');
    args.push('sampling="sort-column"', 'sampling_column=' + JSON.stringify(order), 'ascending=' + (method === 'asc' ? 'True' : 'False'), 'limit=' + limit);
  } else if (method !== 'full') throw new Error('Unknown sampling method.');
  const params = args.length ? '\n    ' + args.join(',\n    ') + ',\n' : '';
  return `import dataiku\n\n${variable} = ${datasetExpr}.get_dataframe(${params})\n${variable}.head()`;
}

/** Show an editable sampling plan, without triggering a dataset read or cell execution.
 * @param {object} dataset Project dataset. @param {Function} insert Insert reviewed Python.
 * @returns {void} Opens the native dialog.
 */
export function openSampler(dataset, insert) {
  const dialog = document.querySelector('#sample-dialog');
  /** Resolve a field. @param {string} id Field suffix. @returns {HTMLElement} Dialog field. */
  const field = id => dialog.querySelector('#sample-' + id);
  const columns = dataset.columns || [];
  const method = field('method'), limit = field('limit'), order = field('order'), seed = field('seed');
  const code = field('code'), message = field('message'), list = field('columns');
  field('heading').textContent = 'Load ' + dataset.name;
  method.value = 'head';
  seed.value = '42';
  list.replaceChildren();
  field('projection').hidden = !columns.length;
  for (const option of method.options) {
    if (['asc','desc'].includes(option.value)) option.disabled = !columns.length;
  }
  for (const column of columns) {
    const label = document.createElement('label');
    const box = document.createElement('input');
    box.type = 'checkbox'; box.checked = true;
    label.append(box, column.name + ' · ' + column.type);
    list.append(label);
  }
  let automatic = true;
  /** Refresh generated code and reject invalid controls.
   * @returns {void} Updates dialog controls and validation feedback.
   */
  function render() {
    const selected = columns.filter((column,i) => list.children[i].firstChild.checked);
    const names = selected.map(column => column.name);
    const prior = order.value;
    order.replaceChildren(...names.map(name => new Option(name,name)));
    order.value = names.includes(prior) ? prior : selected.find(c => /date|time/i.test(c.type))?.name || names[0] || '';
    const recommended = suggestedRows(selected);
    if (automatic) limit.value = recommended;
    field('auto').textContent = 'Use suggested ' + recommended.toLocaleString();
    field('count').textContent = names.length + ' of ' + columns.length + ' columns';
    field('bounds').hidden = method.value === 'full';
    seed.parentElement.hidden = method.value !== 'random';
    order.parentElement.hidden = !['asc','desc'].includes(method.value);
    const note = {
      head:'Quick preview. Source order can bias the sample.',
      random:'Reads every row in chunks. A fixed seed reproduces the sample for a stable source order.',
      full:'Loads all rows into kernel memory. Check dataset size before running.',
      asc:'The source may need to scan and sort all rows.',
      desc:'The source may need to scan and sort all rows.',
    };
    message.textContent = note[method.value] + (!columns.length ? ' Schema unavailable. All columns will load.' : '');
    try {
      code.textContent = samplingCode(dataset,{method:method.value,limit:limit.valueAsNumber,seed:seed.valueAsNumber,columns:names,order:order.value});
    } catch (error) { message.textContent = error.message; code.textContent = ''; }
    field('insert').disabled = field('copy').disabled = !code.textContent;
  }
  dialog.oninput = event => {
    if (event.target === limit) automatic = false;
    render();
  };
  field('auto').onclick = () => { automatic = true; render(); };
  for (const action of ['all','none']) field(action).onclick = () => {
    for (const box of list.querySelectorAll('input')) box.checked = action === 'all';
    render();
  };
  field('close').onclick = () => dialog.close();
  field('insert').onclick = () => { dialog.close(); insert(code.textContent); };
  field('copy').onclick = async () => {
    try { await navigator.clipboard.writeText(code.textContent); message.textContent = 'Python copied.'; }
    catch { message.textContent = 'Clipboard unavailable. Select the Python preview to copy it.'; }
  };
  render();
  dialog.showModal();
}
