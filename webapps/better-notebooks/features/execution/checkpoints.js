import { checkpointCells, checkpointDiff, historyFor, restoredCells } from '../../domain/reproducibility.js';

/** Bind named notebook checkpoints. @param {object} options Notebook and persistence callbacks.
 * @returns {Function} Opens the checkpoint dialog.
 */
export function createCheckpoints({activeNotebook,persist,restore,isBusy}) {
  const dialog = document.querySelector('#checkpoint-dialog');
  const select = dialog.querySelector('select');
  const review = dialog.querySelector('section');
  const status = dialog.querySelector('[role=status]');
  const form = dialog.querySelector('#checkpoint-form');
  const restoreAll = dialog.querySelector('#checkpoint-restore');
  let owner;

  /** Refresh saved names and the diff. @param {string} id Selected checkpoint ID.
   * @returns {void} Updates dialog content.
   */
  function render(id = select.value) {
    const {checkpoints} = historyFor(owner);
    select.replaceChildren(...checkpoints.map(item => new Option(item.name,item.id)));
    select.value = checkpoints.some(item => item.id === id) ? id : checkpoints[0]?.id || '';
    const selected = checkpoints.find(item => item.id === select.value);
    const current = checkpointCells(owner);
    const changes = selected ? checkpointDiff(selected.cells,current) : [];
    status.textContent = !selected ? 'No checkpoints yet.' : changes.length
      ? changes.length + ' changed cells since ' + new Date(selected.date).toLocaleString()
      : 'The notebook matches this checkpoint.';
    review.replaceChildren();
    restoreAll.disabled = !changes.length || isBusy();
    restoreAll.onclick = () => {
      if (activeNotebook() !== owner || isBusy() || !selected) return;
      if (!window.confirm('Restore all cells from ' + selected.name + '? You can undo the restore in this tab.')) return;
      restore(restoredCells(selected.cells));
      render();
    };
    for (const change of changes) {
      const row = document.createElement('details');
      const heading = document.createElement('summary');
      heading.textContent = change.label + ' · cell ' + ((change.current || change.old).index + 1);
      const content = document.createElement('div');
      content.className = 'format-columns';
      for (const [label, entry] of [['Checkpoint',change.old],['Current',change.current]]) {
        const part = document.createElement('section'), title = document.createElement('strong'), pre = document.createElement('pre');
        title.textContent = entry ? label + ' · cell ' + (entry.index + 1) + ' · ' + entry.cell.cell_type : label;
        pre.textContent = entry ? [].concat(entry.cell.source || []).join('') : 'Cell absent';
        part.append(title,pre);
        content.append(part);
      }
      const button = document.createElement('button');
      button.className = 'button';
      button.textContent = change.old ? 'Restore this cell' : 'Remove added cell';
      button.disabled = isBusy();
      button.onclick = () => {
        if (activeNotebook() !== owner || isBusy()) return;
        const cells = owner.cells.filter(cell => cell.id !== change.id);
        if (change.old) cells.splice(change.old.index,0,restoredCells([change.old.cell])[0]);
        else if (!window.confirm('Remove this cell? You can undo the change in this tab.')) return;
        restore(cells);
        render();
      };
      row.append(heading,content,button);
      review.append(row);
    }
  }

  select.onchange = () => render();
  form.onsubmit = async event => {
    event.preventDefault();
    if (activeNotebook() !== owner || isBusy()) return;
    const target = owner, name = form.elements.name.value.trim();
    const history = historyFor(target);
    if (!name || history.checkpoints.some(item => item.name === name)) {
      status.textContent = 'Enter a unique checkpoint name.';
      return;
    }
    const checkpoint = {id:crypto.randomUUID(),date:Date.now(),name,cells:checkpointCells(target)};
    if (JSON.stringify(checkpoint).length > 500000) {
      status.textContent = 'Checkpoint exceeds the 500,000-character limit.';
      return;
    }
    const retained = [checkpoint,...history.checkpoints];
    while (retained.length > 10 || JSON.stringify(retained).length > 1500000) retained.pop();
    history.checkpoints = retained;
    try {
      const saved = persist(target,history);
      form.reset();
      render(checkpoint.id);
      if (await saved && target === owner) status.textContent = 'Checkpoint saved to DSS.';
    } catch (error) { status.textContent = error.message; }
  };
  return () => {
    owner = activeNotebook();
    if (!owner || dialog.open) return;
    form.reset();
    render();
    dialog.showModal();
  };
}
