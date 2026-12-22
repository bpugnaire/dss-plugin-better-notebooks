import assert from 'node:assert/strict';
import { createOutputRenderer } from '../webapps/better-notebooks/features/outputs/output-renderer.js';

const escapeHTML = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const { outputMarkup } = createOutputRenderer({ escapeHTML, renderRichMime: () => '' });

const markup = outputMarkup({ outputs: [
  { output_type: 'stream', text: ['\u001b[31mA<&\u001b[0m'] },
  { output_type: 'stream', text: 'B' },
  { output_type: 'error', ename: 'ValueError', evalue: '<bad>', traceback: ['<trace>'] },
] }, 'cell-1');
assert.match(markup, /class="runtime-output stream">A&lt;&amp;B<\/pre>/);
assert.match(markup, /ValueError/);
assert.match(markup, /&lt;bad&gt;/);
assert.match(markup, /&lt;trace&gt;/);
assert.ok(!markup.includes('\u001b[31m'));
assert.equal(outputMarkup('table'), '');
console.log('Jupyter output rendering checks passed.');
