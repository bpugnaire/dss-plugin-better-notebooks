/** DataFrame table inspection and managed dataset handoff. */
export function createDataframeExplorer({ cellsEl, dss, projectContext, getCell, escapeHTML,
  setSavedState, dssRequest, newCell, insertAfter, loadProjectContext }) {
function filterDataframe(section, query) {
  const normalized = query.trim().toLowerCase();
  section.querySelectorAll('tbody tr').forEach(row => { row.hidden = Boolean(normalized) && !row.textContent.toLowerCase().includes(normalized); });
}
function sortDataframe(table, column) {
  const body = table.tBodies[0]; const rows = [...body.rows];
  const direction = table.dataset.sortColumn === String(column) && table.dataset.sortDirection === 'asc' ? 'desc' : 'asc';
  rows.sort((left, right) => left.cells[column].textContent.localeCompare(right.cells[column].textContent, undefined, { numeric: true }));
  if (direction === 'desc') rows.reverse(); rows.forEach(row => body.append(row));
  table.dataset.sortColumn = String(column); table.dataset.sortDirection = direction;
}
function chartDataframe(section) {
  const existing = section.querySelector('.dataframe-chart'); if (existing) { existing.remove(); return; }
  const table = section.querySelector('table'); const headers = [...table.tHead.rows[0].cells].slice(1).map(cell => cell.textContent);
  const rows = [...table.tBodies[0].rows].slice(0, 12).filter(row => !row.hidden);
  const numericColumn = headers.findIndex((_, index) => rows.some(row => Number.parseFloat(row.cells[index + 1]?.textContent.replace(/[^0-9.-]/g, '')) === Number.parseFloat(row.cells[index + 1]?.textContent.replace(/[^0-9.-]/g, ''))));
  if (numericColumn < 0 || !rows.length) { setSavedState('No numeric column is available for a quick chart', true); return; }
  const values = rows.map(row => Number.parseFloat(row.cells[numericColumn + 1].textContent.replace(/[^0-9.-]/g, '')) || 0); const max = Math.max(...values, 1);
  const categoryColumn = headers.findIndex((_, index) => index !== numericColumn && rows.some(row => row.cells[index + 1]?.textContent));
  const chart = document.createElement('div'); chart.className = 'dataframe-chart';
  chart.innerHTML = `<strong>${escapeHTML(headers[numericColumn])}</strong>${rows.map((row, index) => `<div><span title="${escapeHTML(categoryColumn >= 0 ? row.cells[categoryColumn + 1].textContent : String(index + 1))}">${escapeHTML(categoryColumn >= 0 ? row.cells[categoryColumn + 1].textContent : String(index + 1))}</span><i><b style="width:${Math.max(2, values[index] / max * 100)}%"></b></i><em>${escapeHTML(String(values[index]))}</em></div>`).join('')}`;
  section.append(chart);
}
async function createDatasetFromDataframe(cellId) {
  if (!dss.enabled || !projectContext.isDss) { setSavedState('Create datasets is available inside DSS', true); return; }
  const cell = getCell(cellId);
  const inferred = cell?.source.match(/([A-Za-z_]\w*)\.(?:head|tail|sample|describe)\s*\(/)?.[1]
    || cell?.source.match(/^\s*([A-Za-z_]\w*)\s*=/m)?.[1] || 'df';
  const datasetName = window.prompt(`Create a managed dataset from ${inferred}`, `${inferred}_output`)?.trim();
  if (!datasetName) return;
  try {
    setSavedState('Creating managed dataset in DSS…');
    await dssRequest('datasets', { method: 'POST', body: JSON.stringify({ name: datasetName, connection: projectContext.managedConnection }) });
    const writeCell = newCell('python');
    writeCell.source = `# Materialize ${inferred} as the managed dataset ${datasetName}\noutput_dataset = dataiku.Dataset("${datasetName}")\noutput_dataset.write_with_schema(${inferred})`;
    insertAfter(cellId, writeCell);
    await loadProjectContext();
    setSavedState(`Created ${datasetName}; run the inserted write cell to populate it`);
  } catch (error) { setSavedState(`Dataset creation failed: ${error.message}`, true); console.warn(error); }
}
function bindEvents() {
cellsEl.addEventListener('input', event => { const filter = event.target.closest('.dataframe-filter input'); if (filter) filterDataframe(filter.closest('.dataframe-output'), filter.value); });
cellsEl.addEventListener('click', event => {
  const copyError = event.target.closest('[data-copy-error]'); if (copyError) { const text = copyError.closest('.error-output')?.querySelector('.error-copy-source')?.value || ''; navigator.clipboard?.writeText(text); setSavedState('Error copied to clipboard'); return; }
  const header = event.target.closest('[data-sort-column]'); if (header) { sortDataframe(header.closest('table'), Number(header.dataset.sortColumn)); return; }
  const createDataset = event.target.closest('[data-create-dataset-from-cell]'); if (createDataset) { createDatasetFromDataframe(createDataset.dataset.createDatasetFromCell); return; }
  const chart = event.target.closest('.chart-dataframe'); if (chart) { chartDataframe(chart.closest('.dataframe-output')); return; }
  const explore = event.target.closest('.explore-dataframe'); if (explore) { const section = explore.closest('.dataframe-output'); document.querySelector('#dataframe-modal-content').innerHTML = section.outerHTML; document.querySelector('#dataframe-modal').classList.remove('hidden'); }
});
}
  return { bindEvents };
}
