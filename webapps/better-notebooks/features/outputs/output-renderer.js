import { sourceText } from '../../domain/notebook-document.js';

/** Native Jupyter stream, error, table, and rich MIME rendering. */
export function createOutputRenderer({ escapeHTML, renderRichMime }) {
function outputText(value) {
  return sourceText(value).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
}
function outputMarkup(kind, cellId = '') {
  if (kind && typeof kind === 'object' && Array.isArray(kind.outputs)) {
    const rendered = [];
    let streamText = '';
    const flushStream = () => {
      if (!streamText) return;
      rendered.push(`<pre class="runtime-output stream">${escapeHTML(streamText)}</pre>`);
      streamText = '';
    };
    kind.outputs.forEach((output, outputIndex) => {
      if (output.output_type === 'stream') {
        streamText += outputText(output.text);
        return;
      }
      flushStream();
      if (output.output_type === 'error') {
        const summary = `${output.ename || 'Error'}: ${output.evalue || ''}`;
        const fullError = outputText([summary, ...(output.traceback || [])].join('\n'));
        rendered.push(`<section class="error-output"><header><div class="error-summary"><strong>${escapeHTML(output.ename || 'Execution error')}</strong><span>${escapeHTML(output.evalue || '')}</span></div><button class="button" data-debug-error="${outputIndex}">Debug</button></header><details><summary>Show traceback</summary><div class="traceback-box"><button data-copy-error="${escapeHTML(cellId)}-${outputIndex}" title="Copy error"><i class="copy-icon" aria-hidden="true"></i> Copy error</button><pre class="runtime-output">${escapeHTML(fullError)}</pre></div></details><textarea class="error-copy-source" hidden>${escapeHTML(fullError)}</textarea></section>`);
        return;
      }
      const dataframe = dataframeMarkup(output.data?.['text/html'], cellId);
      if (dataframe) {
        rendered.push(dataframe);
        return;
      }
      const rich = renderRichMime(output.data, `${cellId}-${outputIndex}`);
      if (rich) { rendered.push(rich); return; }
      const text = outputText(output.data?.['text/plain']);
      if (text) rendered.push(`<pre class="runtime-output">${escapeHTML(text)}</pre>`);
    });
    flushStream();
    const content = rendered.join('');
    return content;
  }
  return '';
}
function dataframeMarkup(html, cellId = '') {
  if (!html) return '';
  const document = new DOMParser().parseFromString(outputText(html), 'text/html');
  const sourceTable = document.querySelector('table.dataframe');
  if (!sourceTable) return '';
  const renderRows = selector => [...sourceTable.querySelectorAll(selector)].map(row => `<tr>${[...row.cells].map((cell, index) => {
    const tag = cell.tagName.toLowerCase();
    const sort = tag === 'th' && row.parentElement.tagName === 'THEAD' && index ? ` data-sort-column="${index}" title="Sort by ${escapeHTML(cell.textContent || '')}"` : '';
    return `<${tag}${sort}>${escapeHTML(cell.textContent || '')}</${tag}>`;
  }).join('')}</tr>`).join('');
  const columnCount = sourceTable.querySelector('thead tr')?.cells.length ? sourceTable.querySelector('thead tr').cells.length - 1 : 0;
  const rowCount = sourceTable.querySelectorAll('tbody tr').length;
  return `<section class="dataframe-output"><header><strong>DataFrame</strong><span>${rowCount} rows × ${columnCount} columns</span><label class="dataframe-filter">⌕<input type="search" placeholder="Filter rows" aria-label="Filter DataFrame rows" /></label><button type="button" class="create-dataset" data-create-dataset-from-cell="${escapeHTML(cellId)}">Create dataset</button><button type="button" class="chart-dataframe">Chart</button><button type="button" class="explore-dataframe">Explore</button></header><div class="dataframe-table-wrap"><table class="rich-dataframe"><thead>${renderRows('thead tr')}</thead><tbody>${renderRows('tbody tr')}</tbody></table></div></section>`;
}
  return { outputMarkup };
}
