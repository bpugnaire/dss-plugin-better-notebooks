import { pythonSourceHelp } from './modules/python-hover.js';
import { EditorState, StateEffect, StateField } from '@codemirror/state';
import { EditorView, keymap, hoverTooltip, Decoration, WidgetType } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { acceptCompletion, autocompletion, completionKeymap, closeBrackets, closeBracketsKeymap, startCompletion } from '@codemirror/autocomplete';
import { bracketMatching, defaultHighlightStyle, indentOnInput, syntaxHighlighting } from '@codemirror/language';
import { setDiagnostics } from '@codemirror/lint';
import { python } from '@codemirror/lang-python';
import { sql } from '@codemirror/lang-sql';
import { markdown } from '@codemirror/lang-markdown';

const editors = new Map();
const silentUpdates = new Set();
const setReviewEditsEffect = StateEffect.define();
class ProposedLinesWidget extends WidgetType {
  constructor(source) { super(); this.source = source; }
  eq(other) { return other.source === this.source; }
  toDOM() { const node = document.createElement('pre'); node.className = 'cm-ai-review-added'; node.textContent = this.source; return node; }
  ignoreEvent() { return true; }
}
function reviewDecorations(state, edits) {
  const decorations = [];
  edits.forEach(edit => {
    const startLine = Math.max(1, Math.min(edit.startLine, state.doc.lines));
    const endLine = Math.max(startLine, Math.min(edit.endLine, state.doc.lines));
    const from = state.doc.line(startLine).from; const to = state.doc.line(endLine).to;
    for (let line = startLine; line <= endLine; line += 1) decorations.push({ from: state.doc.line(line).from, to: state.doc.line(line).from, value: Decoration.line({ class: 'cm-ai-review-removed' }) });
    decorations.push({ from: to, to, value: Decoration.widget({ widget: new ProposedLinesWidget(edit.replacement), block: true, side: 1 }) });
  });
  return Decoration.set(decorations.sort((left, right) => left.from - right.from || left.to - right.to), true);
}
const reviewDiffField = StateField.define({
  create() { return Decoration.none; },
  update(decorations, transaction) {
    for (const effect of transaction.effects) if (effect.is(setReviewEditsEffect)) return reviewDecorations(transaction.state, effect.value);
    return transaction.docChanged ? Decoration.none : decorations.map(transaction.changes);
  },
  provide: field => EditorView.decorations.from(field),
});
const notebookLightTheme = EditorView.theme({
  '&': { backgroundColor: '#ffffff', color: '#2d2932' },
  '.cm-content': { caretColor: '#5d42c6' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: '#5d42c6' },
  '.cm-gutters': { backgroundColor: '#ffffff', color: '#aaa3b0', border: 'none' },
  '.cm-activeLine': { backgroundColor: '#faf8ff' },
  '.cm-activeLineGutter': { backgroundColor: '#f5f1ff' },
  '.cm-selectionBackground, ::selection': { backgroundColor: '#dfd6ff !important' },
}, { dark: false });

const PYTHON_WORDS = [
  'abs', 'all', 'any', 'bool', 'dict', 'enumerate', 'filter', 'float', 'int', 'len', 'list', 'map', 'max', 'min',
  'print', 'range', 'set', 'sorted', 'str', 'sum', 'tuple', 'zip', 'dataiku', 'pandas', 'pd', 'True', 'False', 'None',
].map(label => ({ label, type: 'keyword' }));
const SQL_WORDS = [
  'SELECT', 'FROM', 'WHERE', 'GROUP BY', 'ORDER BY', 'LIMIT', 'JOIN', 'LEFT JOIN', 'INNER JOIN', 'COUNT', 'AVG', 'SUM',
].map(label => ({ label, type: 'keyword' }));
const PYTHON_HOVERS = {
  len: 'len(object) → number of items',
  print: 'print(*objects) → writes a text representation',
  range: 'range(start, stop, step) → integer sequence',
  sorted: 'sorted(iterable) → new sorted list',
  dataiku: 'Dataiku Python API module',
  Dataset: 'dataiku.Dataset(name) → handle to a DSS project dataset',
  get_dataframe: 'get_dataframe(...) → pandas.DataFrame loaded from the DSS dataset',
  DataFrame: 'pandas.DataFrame(data) → labeled two-dimensional tabular data',
  head: 'head(n=5) → first n rows of a DataFrame or Series',
  describe: 'describe(...) → descriptive statistics for a DataFrame or Series',
  groupby: 'groupby(by, ...) → groups a DataFrame for aggregation',
  merge: 'merge(right, ...) → joins two DataFrames',
  read_csv: 'pandas.read_csv(path, ...) → DataFrame loaded from CSV data',
};

function completeWithTab(view) {
  if (acceptCompletion(view)) return true;
  const cursor = view.state.selection.main.head;
  const token = view.state.sliceDoc(Math.max(0, cursor - 1), cursor);
  return /[\w.]/.test(token) ? startCompletion(view) : false;
}

function formatInspection(value, name) {
  const clean = String(value || '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\[(?:\d{1,3}(?:;\d{1,3})*)m/g, '')
    .replace(/\r/g, '')
    .trim();
  if (!clean) return '';
  const lines = clean.split('\n');
  const signatureLine = lines.find(line => /^(?:Init )?signature\s*:/i.test(line.trim()));
  const docIndex = lines.findIndex(line => /^docstring\s*:/i.test(line.trim()));
  const signature = signatureLine ? signatureLine.replace(/^(?:Init )?signature\s*:\s*/i, '').replace(/\s+/g, ' ').trim() : '';
  const docLines = docIndex >= 0 ? lines.slice(docIndex + 1) : lines.filter(line => line !== signatureLine);
  const summary = docLines.join(' ').replace(/\s+/g, ' ').trim().slice(0, 700);
  return [signature || name, summary].filter(Boolean).join('\n\n');
}

/** Build notebook and kernel completion sources.
 * @param {string} type Cell language. @param {object[]} datasets Project datasets.
 * @param {Function|object[]} symbols Notebook symbols. @param {object[]} connections SQL connections.
 * @param {Function} onComplete Kernel completion. @param {Function} onColumns Live schema lookup.
 * @returns {Function} CodeMirror completion source.
 */
function completionSource(type, datasets, symbols = [], connections = [], onComplete = null, onColumns = null) {
  return context => {
    const line = context.state.doc.lineAt(context.pos);
    const column = type === 'python' && onColumns && /(?:^|[^\w.])([A-Za-z_]\w*)\[\s*(["'])([^"'\\]*)$/.exec(
      context.state.sliceDoc(line.from, context.pos));
    if (column) {
      const [, variable, quote, prefix] = column;
      const next = context.state.sliceDoc(context.pos, context.pos + 1);
      if (next && next !== quote && next !== ']' && context.pos !== line.to) return null;
      return onColumns(variable).then(columns => ({
        from: context.pos - prefix.length,
        options: columns.map(({name,dtype}) => {
          let apply = JSON.stringify(name).slice(1,-1);
          if (quote === "'") apply = apply.replace(/'/g, "\\'");
          return {label:name, type:'property', detail:dtype, apply:apply + (next === quote ? '' : quote)};
        }),
      })).catch(() => null);
    }
    const word = context.matchBefore(/[\w.]*/);
    if (!context.explicit && (!word || word.from === word.to)) return null;
    const datasetOptions = datasets.flatMap(dataset => [
      { label: dataset.name, type: 'variable', detail: 'Project dataset' },
      ...(dataset.columns || []).map(column => ({ label: column.name, type: 'property', detail: `${dataset.name} · ${column.type || 'column'}` })),
    ]);
    const liveSymbols = typeof symbols === 'function' ? symbols() : symbols;
    const symbolOptions = liveSymbols.map(symbol => ({ label: symbol.name, type: symbol.kind === 'function' ? 'function' : 'variable', detail: symbol.detail || 'Defined above' }));
    const connectionOptions = connections.map(connection => ({ label: connection.name, type: 'namespace', detail: `${connection.type || 'SQL'} connection` }));
    const options = type === 'sql'
      ? [...SQL_WORDS, ...datasetOptions, ...connectionOptions]
      : [...PYTHON_WORDS, ...symbolOptions, ...datasetOptions];
    if (!onComplete) return { from: word ? word.from : context.pos, options, validFor: /[\w.]*/ };
    return Promise.resolve(onComplete({ code: context.state.doc.toString(), pos: context.pos, prefix: word?.text || '' }))
      .then(remote => {
        const remoteOptions = (remote?.matches || []).map(label => ({ label, type: 'variable', detail: 'Kernel suggestion' }));
        const unique = new Map([...remoteOptions, ...options].map(option => [option.label, option]));
        return { from: remote?.cursorStart ?? word?.from ?? context.pos, options: [...unique.values()], validFor: /[\w.]*/ };
      }).catch(() => ({ from: word ? word.from : context.pos, options, validFor: /[\w.]*/ }));
  };
}

function hoverFor(datasets, symbols = [], connections = [], onInspect = null, sourceContext = () => [], type = 'python') {
  return hoverTooltip(async (view, pos) => {
    const word = view.state.wordAt(pos);
    if (!word) return null;
    const name = view.state.sliceDoc(word.from, word.to);
    const dataset = datasets.find(item => item.name === name);
    const column = datasets.flatMap(item => (item.columns || []).map(value => ({ dataset: item, column: value }))).find(item => item.column.name === name);
    const pythonDoc = type === 'python' ? pythonSourceHelp(view.state.doc.toString(), word.to, sourceContext()) || PYTHON_HOVERS[name] : '';
    const liveSymbols = typeof symbols === 'function' ? symbols() : symbols;
    const symbol = liveSymbols.find(item => item.name === name);
    const connection = connections.find(item => item.name === name);
    // A running Jupyter kernel can return the actual runtime docstring and
    // signature (the same notebook inspection protocol used by Jupyter UIs).
    const inspected = onInspect ? await onInspect({ code: view.state.doc.toString(), pos: word.to }) : '';
    if (!dataset && !column && !pythonDoc && !symbol && !connection && !inspected) return null;
    return {
      pos: word.from, end: word.to, above: true,
      create() {
        const dom = document.createElement('div'); dom.className = 'cm-project-hover';
        if (inspected) {
          const title = document.createElement('strong'); title.textContent = name; dom.append(title);
          const detail = document.createElement('span'); detail.textContent = formatInspection(inspected, name); dom.append(detail);
        } else if (dataset) {
          const title = document.createElement('strong'); title.textContent = dataset.name; dom.append(title);
          const detail = document.createElement('span'); detail.textContent = `${dataset.type || 'Dataset'} · ${(dataset.columns || []).length} columns`; dom.append(detail);
        } else if (column) {
          const title = document.createElement('strong'); title.textContent = column.column.name; dom.append(title);
          const detail = document.createElement('span'); detail.textContent = `${column.dataset.name} · ${column.column.type || 'column'}`; dom.append(detail);
        } else if (symbol) {
          const title = document.createElement('strong'); title.textContent = symbol.name; dom.append(title);
          const detail = document.createElement('span'); detail.textContent = symbol.detail || 'Defined in a previous cell'; dom.append(detail);
        } else if (connection) {
          const title = document.createElement('strong'); title.textContent = connection.name; dom.append(title);
          const detail = document.createElement('span'); detail.textContent = `${connection.type || 'SQL'} connection`; dom.append(detail);
        } else {
          const title = document.createElement('strong'); title.textContent = name; dom.append(title);
          const detail = document.createElement('span'); detail.textContent = pythonDoc; dom.append(detail);
        }
        return { dom };
      },
    };
  }, { hoverTime: 150 });
}

function languageFor(type) {
  if (type === 'sql') return sql();
  if (type === 'markdown') return markdown();
  return python();
}

export function mount({ id, parent, source, type, datasets, symbols = [], connections = [], onChange, onRun, onRunAndAdvance, onInspect = null, onComplete = null, onColumns = null, onNavigate = null, sourceContext = () => [] }) {
  const language = languageFor(type);
  const view = new EditorView({
    state: EditorState.create({
      doc: source,
      extensions: [
        history(), language, notebookLightTheme, syntaxHighlighting(defaultHighlightStyle, { fallback: true }), bracketMatching(), indentOnInput(), closeBrackets(), reviewDiffField,
        autocompletion({ override: [completionSource(type, datasets, symbols, connections, onComplete, onColumns)], activateOnTyping: true, activateOnTypingDelay: 120 }), hoverFor(datasets, symbols, connections, onInspect, sourceContext, type),
        keymap.of([
          { key: 'F12', run: () => { onNavigate?.('definition'); return Boolean(onNavigate); } },
          { key: 'Shift-F12', run: () => { onNavigate?.('references'); return Boolean(onNavigate); } },
          { key: 'Ctrl-Space', run: startCompletion },
          { key: 'Alt-/', run: startCompletion },
          { key: 'Tab', run: completeWithTab },
          { key: 'Shift-Enter', run: () => { onRunAndAdvance(); return true; } },
          { key: 'Mod-Enter', run: () => { onRun(); return true; } },
          indentWithTab, ...closeBracketsKeymap, ...completionKeymap, ...historyKeymap, ...defaultKeymap,
        ]),
        EditorView.updateListener.of(update => {
          if (update.docChanged && !silentUpdates.has(id)) onChange(update.state.doc.toString());
        }),
      ],
    }),
    parent,
  });
  editors.set(id, view);
  return view;
}

export function setDiagnostic(id, diagnostic) {
  const view = editors.get(id); if (!view) return;
  const all = Array.isArray(diagnostic) ? diagnostic : diagnostic ? [diagnostic] : [];
  const diagnostics = all.map(item => {
    const from = documentPosition(view.state.doc, item.line, item.column);
    const to = item.endLine
      ? documentPosition(view.state.doc,item.endLine,item.endColumn)
      : Math.min(from + (item.length || 1), view.state.doc.length);
    return {from, to:Math.max(from,to), severity:item.severity || 'error', message:item.message || 'Diagnostic'};
  });
  // `setDiagnostics` returns a transaction specification, not a StateEffect.
  // Dispatching it as an effect aborts CodeMirror's render loop after the
  // first checked native cell.
  view.dispatch(setDiagnostics(view.state, diagnostics));
}

export function replaceSource(id, source, silent = false) {
  const view = editors.get(id); if (!view) return;
  if (silent) silentUpdates.add(id);
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: source } });
  if (silent) silentUpdates.delete(id);
  view.focus();
}

export function setReviewEdits(id, edits = []) {
  const view = editors.get(id); if (!view) return;
  view.dispatch({ effects: setReviewEditsEffect.of(Array.isArray(edits) ? edits : []) });
}

export function focus(id, preventScroll = false) {
  const view = editors.get(id); if (!view) return;
  view.focus();
  if (!preventScroll) view.dom.scrollIntoView({ block: 'nearest' });
}

export function destroyAll() {
  editors.forEach(view => view.destroy());
  editors.clear();
}


/** Convert Python character coordinates into a CodeMirror offset.
 * @param {object} doc CodeMirror document. @param {number} row One-based line.
 * @param {number} column One-based code point. @returns {number} UTF-16 offset.
 */
function documentPosition(doc,row=1,column=1) {
  const line = doc.line(Math.min(doc.lines, Math.max(1,row)));
  return line.from + Array.from(line.text).slice(0,Math.max(0,column-1)).join('').length;
}

/** Read the symbol under the current selection. @param {string} id Cell ID.
 * @returns {object|null} Name and one-based coordinates.
 */
export function cursorSymbol(id) {
  const {state} = editors.get(id) || {};
  if (!state) return null;
  const word = state.wordAt(state.selection.main.head);
  if (!word) return null;
  const line = state.doc.lineAt(word.from);
  return {name:state.sliceDoc(word.from,word.to), line:line.number,
    column:Array.from(state.sliceDoc(line.from,word.from)).length+1};
}

/** Focus a source location. @param {string} id Cell ID. @param {number} row Line.
 * @param {number} column Character column. @returns {void} Moves the editor cursor.
 */
export function jumpToLine(id,row,column) {
  const view = editors.get(id);
  if (!view) return;
  const anchor = documentPosition(view.state.doc,row,column);
  view.dispatch({selection:{anchor}, scrollIntoView:true});
  view.focus();
}
