/** Build reusable pandas transformations or an exact positional slice of the current preview.
 * @param {object} view Current frame, projection, text search, sort and visible positions.
 * @returns {string} Reviewable Python without interpolated user expressions.
 */
export function framePython({name,page,term,sort,direction,positions,selected,scope}) {
  if (!selected.length) throw new Error('Choose at least one output column.');
  const simple = /^[A-Za-z][A-Za-z0-9_]*$/.test(name) && !page.indirect;
  const source = simple ? name : 'globals()[' + JSON.stringify(name) + ']';
  const output = simple ? name + '_view' : 'frame_view';
  const lines = [];
  const columns = selected.map(i => page.left + i);
  const names = selected.map(i => page.columns[i]);
  if (scope === 'page') {
    lines.push('# Row and column positions require the same DataFrame order.',
      output + ' = ' + source + '.iloc[' + JSON.stringify(positions) + ', ' + JSON.stringify(columns) + ']');
  } else {
    lines.push(output + ' = ' + source);
    if (term) {
      const match = '.astype("string").fillna("null").str.contains(' + JSON.stringify(term) + ', case=False, regex=False)';
      lines.push('# Search the displayed columns and index using literal text.',
        '_matches = ' + output + '.index.to_series()' + match,
        'for _position in range(' + page.left + ', ' + (page.left + page.columns.length) + '):',
        '    _matches |= ' + output + '.iloc[:, _position]' + match,
        output + ' = ' + output + '.loc[_matches]');
    }
    const args = 'ascending=' + (direction === 1 ? 'True' : 'False') + ', kind="stable"';
    if (sort === 0) lines.push(output + ' = ' + output + '.sort_index(' + args + ')');
    if (sort > 0) {
      if (page.named) lines.push(output + ' = ' + output + '.sort_values(by=' + JSON.stringify(page.columns[sort-1]) + ', ' + args + ')');
      else lines.push('_key = ' + output + '.iloc[:, ' + (page.left+sort-1) + '].reset_index(drop=True)',
        output + ' = ' + output + '.iloc[_key.sort_values(' + args + ').index]');
    }
    lines.push(output + ' = ' + output + (page.named ? '.loc[:, ' + JSON.stringify(names) : '.iloc[:, ' + JSON.stringify(columns)) + ']');
  }
  return [...lines,output + '.head()'].join('\n');
}

/** Preview code for the current DataFrame view and allow copying or inserting it.
 * @param {object} view Live inspector snapshot. @param {Function} insert Insert reviewed Python.
 * @returns {void} Opens the preview dialog.
 */
export function previewFramePython(view,insert) {
  const dialog = document.querySelector('#view-python');
  const scope = dialog.querySelector('select'), source = dialog.querySelector('pre');
  const list = dialog.querySelector('#view-columns'), note = dialog.querySelector('#view-note');
  const copy = dialog.querySelector('#view-copy'), add = dialog.querySelector('#view-insert');
  scope.value = 'all';
  list.replaceChildren();
  view.page.columns.forEach((column,i) => {
    const label = document.createElement('label'), box = document.createElement('input');
    box.type = 'checkbox'; box.checked = true;
    label.append(box, (view.page.left+i+1) + ' · ' + (column ?? 'null'));
    list.append(label);
  });
  /** Keep generated code synchronized with the form. @returns {void} Updates the preview. */
  function render() {
    try {
      const selected = [...list.querySelectorAll('input')].flatMap((box,i) => box.checked ? [i] : []);
      source.textContent = framePython({...view, selected, scope:scope.value});
      note.textContent = scope.value === 'all'
        ? 'Pandas uses the full values and native sort order. Results can differ from truncated page text.'
        : 'Replays the displayed positions in their current order. Reordering the source changes the result.';
    } catch (error) { note.textContent = error.message; source.textContent = ''; }
    copy.disabled = add.disabled = !source.textContent;
  }
  dialog.onchange = render;
  dialog.querySelector('.icon-button').onclick = () => dialog.close();
  copy.onclick = async () => {
    try { await navigator.clipboard.writeText(source.textContent); note.textContent = 'Python copied.'; }
    catch { note.textContent = 'Clipboard unavailable. Select the code above to copy it.'; }
  };
  add.onclick = () => { dialog.close(); insert(source.textContent); };
  render();
  dialog.showModal();
}
