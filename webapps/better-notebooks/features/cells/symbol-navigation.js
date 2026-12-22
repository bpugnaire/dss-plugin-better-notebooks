/** Bind notebook symbol lookup and jump actions.
 * @param {object} options Notebook accessor, editor, backend and navigation callbacks.
 * @returns {Function} Async command accepting a cell ID and action.
 */
export function createSymbolNavigation({activeNotebook,cursorSymbol,request,revealCell,setSavedState}) {
  let generation = 0;
  /** Look up a module-level binding and its uses.
   * @param {string} id Source cell ID. @param {string} mode Definition or references.
   * @returns {Promise<void>} Jumps to a definition or displays matching locations.
   */
  return async function navigate(id,mode) {
    const ticket = ++generation;
    const token = cursorSymbol(id);
    const notebook = activeNotebook();
    if (!token || notebook?.cells.find(cell => cell.id === id)?.type !== 'python') {
      setSavedState('Place the cursor on a Python name first.');
      return;
    }
    const cells = notebook.cells.flatMap((cell,index) =>
      cell.type === 'python' && cell.source.length <= 200000 ? [{id:cell.id,source:cell.source,index}] : []);
    if (!cells.length) { setSavedState('No Python cells within the analysis size limit.'); return; }
    try {
      const hits = [];
      for (let start = 0; start < cells.length;) {
        const batch = [];
        let size = 0;
        while (start < cells.length && batch.length < 100 && size + cells[start].source.length <= 1000000) {
          size += cells[start].source.length;
          batch.push(cells[start++]);
        }
        const {locations} = await request('python-tools',{method:'POST',body:JSON.stringify({
          action:'symbols',name:token.name,sources:batch.map(item => item.source),
        })});
        if (ticket !== generation || notebook !== activeNotebook()) return;
        batch.forEach((item,index) => locations[index].forEach(hit => hits.push({...item,...hit})));
      }
      if (cells.some(cell => notebook.cells[cell.index]?.id !== cell.id ||
        notebook.cells[cell.index].source !== cell.source || notebook.cells[cell.index].type !== 'python')) return;
      const origin = hits.find(hit => hit.id === id && hit.line === token.line && hit.column === token.column);
      if (!origin) { setSavedState('No module-scope symbol at the cursor.'); return; }
      const ordered = [...hits].sort((a,b) => a.index-b.index ||
        (a.bindingLine ?? a.line)-(b.bindingLine ?? b.line) ||
        (a.bindingColumn ?? a.column)-(b.bindingColumn ?? b.column) ||
        Number(b.definition)-Number(a.definition));
      let binding;
      for (const hit of ordered) {
        if (hit.definition) binding = hit;
        hit.binding = binding;
      }
      if (mode === 'definition' && origin.binding) {
        revealCell(origin.binding.id,origin.binding.line,origin.binding.column);
        return;
      }
      const dialog = document.querySelector('#symbol-dialog');
      const results = mode === 'definition' ? [] : hits.filter(hit => hit.binding === origin.binding);
      dialog.querySelector('h2').textContent = token.name + (mode === 'definition' ? ' · Definition' : ' · References');
      dialog.querySelector('p').textContent = results.length
        ? 'Module-scope matches in notebook order.' : 'No preceding definition in this notebook.';
      const list = dialog.querySelector('ol');
      list.replaceChildren();
      for (const hit of results) {
        const row = document.createElement('li'), button = document.createElement('button');
        button.className = 'button';
        button.textContent = 'Cell ' + (hit.index+1) + ', line ' + hit.line + (hit.definition ? ' · Definition' : '') +
          ' · ' + hit.source.split('\n')[hit.line-1].trim().slice(0,160);
        button.onclick = () => { dialog.close(); revealCell(hit.id,hit.line,hit.column); };
        row.append(button);
        list.append(row);
      }
      if (!dialog.open) dialog.showModal();
    } catch (error) {
      if (ticket === generation && notebook === activeNotebook()) setSavedState(error.message,true);
    }
  };
}
