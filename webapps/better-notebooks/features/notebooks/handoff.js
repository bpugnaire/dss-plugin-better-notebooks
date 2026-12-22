/** Bind notebook exports to reviewed DSS recipe or library creation.
 * @param {object} options Notebook state, backend and live schema check callbacks.
 * @returns {Function} Opens the handoff dialog in recipe or library mode.
 */
export function createHandoff({activeNotebook, selected, datasets, request, validate}) {
  const dialog = document.querySelector('#handoff-dialog');
  const form = dialog.querySelector('#handoff-form');
  const list = dialog.querySelector('#handoff-cells');
  const status = dialog.querySelector('[role=status]');
  const source = dialog.querySelector('pre');
  const publish = dialog.querySelector('#handoff-publish');
  const check = dialog.querySelector('#handoff-check');
  const copy = dialog.querySelector('#handoff-copy');
  let owner, mode, candidates, reviewed, generation = 0, pending = false;

  /** Discard preview when the form changes. @returns {void} Clears review controls. */
  function clear() {
    generation++;
    reviewed = null;
    source.textContent = '';
    status.textContent = '';
    check.disabled = publish.disabled = copy.disabled = true;
  }

  /** Read the selected sources and recipe settings. @returns {object} Requested plan. */
  function payload() {
    const ids = [...list.querySelectorAll('input:checked')].map(box => box.value);
    return {
      mode,name:form.elements.name.value.trim(),sources:candidates.filter(cell => ids.includes(cell.id)).map(cell => cell.source),
      inputs:[...form.elements.inputs.selectedOptions].map(option => option.value),
      output:form.elements.output.value,variable:form.elements.variable.value.trim(),runtime:owner.runtimeId || 'dss_builtin',
    };
  }

  form.oninput = clear;
  form.onsubmit = async event => {
    event.preventDefault();
    clear();
    const ticket = generation, spec = payload();
    if (!spec.sources.length) { status.textContent = 'Select Python cells first.'; return; }
    status.textContent = 'Preparing preview…';
    try {
      const plan = await request('handoff/preview',{method:'POST',body:JSON.stringify(spec)});
      if (ticket !== generation || owner !== activeNotebook() || !dialog.open) return;
      reviewed = {spec,plan};
      source.textContent = plan.code + (plan.importCode ? '\n# Import in a notebook or recipe\n' + plan.importCode : '');
      copy.disabled = false;
      publish.disabled = false;
      check.disabled = mode !== 'recipe';
      status.textContent = mode === 'recipe'
        ? ['Python environment · ' + (plan.runtime === 'dss_builtin' ? 'DSS built-in' : plan.runtime), ...(plan.warnings || [])].join('\n')
        : 'Module · ' + plan.path;
    } catch (error) { if (ticket === generation) status.textContent = error.message; }
  };
  check.onclick = async () => {
    if (!reviewed || pending) return;
    const ticket = generation;
    check.disabled = publish.disabled = true;
    pending = true;
    status.textContent = 'Checking the output DataFrame in the current kernel…';
    try {
      const result = await validate(owner,reviewed.plan.expression);
      if (ticket === generation) status.textContent = result.valid ? 'Current DataFrame matches the DSS output schema.' : result.errors.join('\n');
    } catch (error) { if (ticket === generation) status.textContent = error.message; }
    finally {
      pending = false;
      if (reviewed) {
        check.disabled = mode !== 'recipe';
        publish.disabled = false;
      }
    }
  };
  copy.onclick = async () => {
    try { await navigator.clipboard.writeText(source.textContent); status.textContent = 'Python copied.'; }
    catch { status.textContent = 'Select the preview text to copy it.'; }
  };
  publish.onclick = async () => {
    if (!reviewed || pending || owner !== activeNotebook()) return;
    const {spec,plan} = reviewed;
    const current = new Map(owner.cells.map(cell => [cell.id,cell]));
    const edited = [...list.querySelectorAll('input:checked')].some(box => {
      const original = candidates.find(cell => cell.id === box.value);
      return current.get(box.value)?.source !== original.source || current.get(box.value)?.type !== 'python';
    });
    const newOrder = owner.cells.filter(cell => [...list.querySelectorAll('input:checked')].some(box => box.value === cell.id)).map(cell => cell.id);
    const oldOrder = [...list.querySelectorAll('input:checked')].map(box => box.value);
    if (edited || JSON.stringify(newOrder) !== JSON.stringify(oldOrder) || (owner.runtimeId || 'dss_builtin') !== spec.runtime) {
      status.textContent = 'The notebook changed. Reopen this dialog to review a new preview.';
      publish.disabled = true;
      return;
    }
    const ticket = generation;
    pending = true;
    form.inert = true;
    publish.disabled = check.disabled = true;
    status.textContent = 'Publishing to DSS…';
    try {
      const result = await request('handoff/publish',{method:'POST',body:JSON.stringify({...spec,reviewedCode:plan.code})});
      if (ticket !== generation) return;
      status.textContent = result.warning || (mode === 'recipe'
        ? 'Created recipe ' + result.name + ' in the Flow. Open it in DSS to review and build.'
        : 'Created ' + result.path + '. Use the import statement in the preview.');
      reviewed = null;
    } catch (error) {
      if (ticket === generation) { status.textContent = error.message; publish.disabled = false; check.disabled = mode !== 'recipe'; }
    } finally { pending = false; form.inert = false; }
  };
  dialog.addEventListener('cancel',event => { if (pending) event.preventDefault(); });
  dialog.querySelector('#handoff-close').onclick = () => { if (!pending) dialog.close(); };
  return kind => {
    owner = activeNotebook();
    if (!owner || dialog.open || pending) return;
    mode = kind;
    candidates = owner.cells.flatMap((cell,index) => cell.type === 'python' && cell.source.trim()
      ? [{id:cell.id,source:cell.source,index}] : []);
    form.reset();
    clear();
    const recipe = kind === 'recipe';
    dialog.querySelector('h2').textContent = recipe ? 'Create a Flow recipe' : 'Extract project library module';
    dialog.querySelector('#handoff-note').textContent = recipe
      ? 'Choose transformation cells and a preconfigured output. Review imports, dependencies, and side effects before creating the recipe.'
      : 'Select cells with reusable functions, imports, and constants. Review imports, decorators, and default arguments before publishing.';
    publish.textContent = recipe ? 'Create recipe' : 'Create module';
    check.hidden = !recipe;
    form.querySelector('#handoff-recipe-fields').hidden = !recipe;
    form.elements.output.required = form.elements.variable.required = recipe;
    const options = datasets();
    form.elements.inputs.replaceChildren(...options.map(dataset => new Option(dataset.name,dataset.name)));
    form.elements.output.replaceChildren(new Option('Choose a dataset',''),...options.map(dataset => new Option(dataset.name,dataset.name)));
    list.replaceChildren();
    const initial = selected();
    for (const cell of candidates) {
      const label = document.createElement('label');
      const box = document.createElement('input');
      box.type = 'checkbox'; box.value = cell.id; box.checked = initial.size ? initial.has(cell.id) : recipe;
      label.append(box,'Cell ' + (cell.index + 1) + ' · ' + cell.source.trim().split('\n')[0].slice(0,120));
      list.append(label);
    }
    dialog.showModal();
  };
}
