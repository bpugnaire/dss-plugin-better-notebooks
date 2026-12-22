const checks = {
  rows:'Minimum rows',
  column:'Required column',
  nulls:'No missing values',
  unique:'Unique and non-null',
};

/** Build validation using fixed operations on a named pandas DataFrame.
 * @param {object} check User-selected rule. @returns {string} Jupyter user expression.
 */
export function validationExpression(check) {
  const script = `
import json, sys
pd = sys.modules.get("pandas")
df = namespace.get(check["frame"])
if pd is None or type(df) is not pd.DataFrame:
    raise ValueError("DataFrame is unavailable: " + check["frame"])
rule = check["rule"]
column = check["column"]
if rule == "rows":
    observed = len(df)
    passed = observed >= check["minimum"]
elif rule == "column":
    observed = int(column in df.columns)
    passed = observed == 1
else:
    if column not in df.columns or type(df[column]) is not pd.Series:
        raise ValueError("Column is missing or ambiguous: " + column)
    values = df[column]
    observed = int(values.isna().sum())
    if rule == "unique":
        observed += int(values[values.notna()].duplicated().sum())
    elif rule != "nulls":
        raise ValueError("Unsupported validation rule")
    passed = observed == 0
encoded = json.dumps({"passed": passed, "observed": observed}).encode().hex()
`;
  const parameters = JSON.stringify(JSON.stringify(check));
  return `(lambda scope: (exec(${JSON.stringify(script)},scope),scope['encoded'])[1])(dict(namespace=globals(),check=__import__('json').loads(${parameters})))`;
}

/** Explain a saved rule. @param {object} check Validation rule. @returns {string} Label and target. */
export function validationLabel(check) {
  const target = check.rule === 'rows' ? ' ≥ ' + check.minimum : ' · ' + check.column;
  return check.frame + ' · ' + (checks[check.rule] || 'Unknown rule') + target;
}

/** Configure checks as part of the notebook. @param {object} options Notebook state and callbacks.
 * @returns {Function} Opens the check editor, optionally with a selected DataFrame.
 */
export function createValidationDialog({activeNotebook, historyFor, persist, runLive}) {
  const dialog = document.querySelector('#validation-dialog');
  const form = dialog.querySelector('#check-form');
  const list = dialog.querySelector('ul');
  const status = dialog.querySelector('[role=status]');
  let owner;
  /** Render the saved rules. @returns {void} Updates the check list. */
  function render() {
    list.replaceChildren();
    for (const check of historyFor(owner).checks) {
      const row = document.createElement('li');
      const remove = document.createElement('button');
      remove.className = 'button';
      remove.textContent = 'Remove';
      remove.setAttribute('aria-label','Remove ' + validationLabel(check));
      remove.onclick = async () => {
        if (owner !== activeNotebook()) return;
        const target = owner, history = historyFor(target);
        history.checks = history.checks.filter(item => item.id !== check.id);
        try { const saved = persist(target,history); render(); await saved; }
        catch (error) { status.textContent = error.message; }
      };
      row.append(document.createTextNode(validationLabel(check)),remove);
      list.append(row);
    }
    dialog.querySelector('#check-live').disabled = !list.children.length;
  }
  form.elements.rule.onchange = () => {
    const rows = form.elements.rule.value === 'rows';
    form.elements.minimum.parentElement.hidden = !rows;
    form.elements.minimum.required = rows;
    form.elements.column.parentElement.hidden = rows;
    form.elements.column.required = !rows;
  };
  form.onsubmit = async event => {
    event.preventDefault();
    if (owner !== activeNotebook()) return;
    const frame = form.elements.frame.value.trim();
    const rule = form.elements.rule.value;
    const column = form.elements.column.value;
    const minimum = form.elements.minimum.valueAsNumber;
    if (!frame || !Object.hasOwn(checks,rule) || (rule !== 'rows' && !column) ||
      (rule === 'rows' && (!Number.isSafeInteger(minimum) || minimum < 0))) {
      status.textContent = 'Enter a DataFrame and a valid target.';
      return;
    }
    const target = owner, history = historyFor(target);
    if (history.checks.length >= 50) { status.textContent = 'Remove a check before adding another.'; return; }
    history.checks = [...history.checks,{id:crypto.randomUUID(),frame,rule,column,minimum:rule === 'rows' ? minimum : null}];
    try { const saved = persist(target,history); render(); await saved; status.textContent = 'Check saved.'; }
    catch (error) { status.textContent = error.message; }
  };
  dialog.querySelector('#check-live').onclick = async event => {
    const target = owner, button = event.currentTarget;
    button.disabled = true;
    form.inert = list.inert = true;
    status.textContent = 'Running checks against the current kernel…';
    try {
      const report = await runLive(target,historyFor(target).checks);
      if (target === owner) status.textContent = report.map(step =>
        step.label + ' · ' + step.status + (step.observed == null ? '' : ' · observed ' + step.observed) +
        (step.error ? ' · ' + step.error : '')).join('\n');
    } catch (error) { status.textContent = error.message; }
    finally { form.inert = list.inert = false; button.disabled = !list.children.length; }
  };
  return frame => {
    owner = activeNotebook();
    if (!owner || dialog.open) return;
    form.reset();
    form.elements.frame.value = frame || '';
    form.elements.rule.onchange();
    status.textContent = '';
    render();
    dialog.showModal();
  };
}
