import { datasetVariableName, linkedDatasets as findLinkedDatasets } from '../../modules/dataset-integration.js';

/** Project dataset discovery, inspector, snippets, and SQL connection controls. */
export function createDatasetPanel({ state, projectContext, getDatasets, dssRequest, escapeHTML,
  newCell, save, renderCells, focusCell, isSqlConnection }) {
  let selectedDatasetName = '';
function linkedDatasets() { return findLinkedDatasets(state.cells, getDatasets()); }
function sqlExecutionSource(source) {
  // SQLExecutor2 is the DSS-supported way to run notebook SQL against an
  // explicitly selected connection, while keeping the visible cell as SQL.
  if (!projectContext.sqlConnection) return `%sql\n${source}`;
  return `from dataiku import SQLExecutor2\n\n_sql_executor = SQLExecutor2(connection=${JSON.stringify(projectContext.sqlConnection)})\n_sql_result = _sql_executor.query_to_df(${JSON.stringify(source)})\n_sql_result`;
}

function renderDatasets(filter = '') {
  const query = filter.toLowerCase();
  const matches = getDatasets().filter(dataset => dataset.name.toLowerCase().includes(query));
  document.querySelector('#dataset-list').innerHTML = matches.length
    ? matches.map(dataset => {
      const columns = dataset.columns?.length ? ` · ${dataset.columns.length} columns` : '';
      return `<button class="dataset ${dataset.name === selectedDatasetName ? 'active' : ''}" data-dataset="${escapeHTML(dataset.name)}" title="${escapeHTML(`${dataset.type || 'Dataset'}${columns}`)}"><i class="${dataset.kind}"></i><span>${escapeHTML(dataset.name)}</span></button>`;
    }).join('')
    : '<p class="dataset-empty">No project datasets found.</p>';
}
function insertDatasetCell(dataset, mode = 'python') {
  const cell = newCell(mode === 'sql' ? 'sql' : 'python');
  const variable = datasetVariableName(dataset.name);
  cell.source = mode === 'sql'
    ? `SELECT *\nFROM ${dataset.tableName}\nLIMIT 100`
    : `import dataiku\n\n${variable} = dataiku.Dataset("${dataset.name}").get_dataframe()\n${variable}.head()`;
  state.cells.push(cell); save(); renderCells(); focusCell(cell.id);
}
function previewTableMarkup(preview) {
  if (!preview?.columns?.length) return '<span class="dataset-preview-empty">No preview rows available.</span>';
  return `<div class="dataset-preview-table"><table><thead><tr>${preview.columns.map(column => `<th>${escapeHTML(String(column))}</th>`).join('')}</tr></thead><tbody>${preview.rows.map(row => `<tr>${row.map(value => `<td>${escapeHTML(value == null ? '' : String(value))}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}
async function selectDataset(name) {
  const dataset = getDatasets().find(item => item.name === name); if (!dataset) return;
  const columns = dataset.columns || [];
  selectedDatasetName = name; renderDatasets(document.querySelector('#dataset-search').value);
  const inspector = document.querySelector('#dataset-inspector'); inspector.classList.remove('hidden');
  inspector.innerHTML = `<span class="eyebrow">DATASET</span><strong>${escapeHTML(dataset.name)}</strong><span class="dataset-inspector-meta">${escapeHTML(dataset.type || 'Dataset')}${dataset.connection ? ` · ${escapeHTML(dataset.connection)}` : ''}</span><div class="dataset-inspector-actions"><button data-insert-dataset="${escapeHTML(dataset.name)}">+ Load Python</button>${dataset.tableName ? `<button data-insert-dataset-sql="${escapeHTML(dataset.name)}">+ Insert SQL</button>` : ''}</div><div class="dataset-schema">${columns.slice(0, 8).map(column => `<span>${escapeHTML(column.name)}<i>${escapeHTML(column.type || '')}</i></span>`).join('') || '<span>No schema available.</span>'}</div><div class="dataset-preview-loading">Loading sample…</div>`;
  if (!projectContext.isDss) { inspector.querySelector('.dataset-preview-loading').textContent = 'Open this webapp inside DSS to preview rows.'; return; }
  try {
    const preview = await dssRequest(`datasets/${encodeURIComponent(dataset.name)}/preview`);
    if (selectedDatasetName !== name) return;
    inspector.querySelector('.dataset-preview-loading').outerHTML = previewTableMarkup(preview);
  } catch (error) {
    if (selectedDatasetName === name) inspector.querySelector('.dataset-preview-loading').textContent = 'Preview unavailable for this dataset.';
  }
}
function renderLinkedDatasets() {
  const container = document.querySelector('#linked-datasets');
  if (!container) return;
  const linked = linkedDatasets();
  container.innerHTML = linked.length
    ? linked.map(dataset => `<span title="Used by this notebook">● ${escapeHTML(dataset.name)}</span>`).join('')
    : '<span class="linked-empty">No linked project datasets yet.</span>';
}
function renderSqlConnectionSelector() {
  const selector = document.querySelector('#sql-executor-selector');
  if (!selector) return;
  const connections = projectContext.connections.filter(isSqlConnection);
  selector.innerHTML = connections.length
    ? connections.map(connection => `<option value="${escapeHTML(connection.name)}">${escapeHTML(connection.name)}</option>`).join('')
    : '<option value="">No SQL connection</option>';
  selector.value = projectContext.sqlConnection;
  selector.title = connections.length ? 'SQL connection for SQL cells' : 'No SQL connection available in this project';
}
  return { sqlExecutionSource, renderDatasets, insertDatasetCell, selectDataset,
    renderLinkedDatasets, renderSqlConnectionSelector };
}
