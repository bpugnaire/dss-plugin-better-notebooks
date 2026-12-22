/** Validate and apply reviewable assistant edits against an immutable source snapshot. */
export function validatedLineEdits(source, edits) {
  if (!Array.isArray(edits) || !edits.length) return [];
  const lines = String(source || '').split('\n'); const accepted = [];
  for (const edit of edits) {
    const startLine = Number(edit?.startLine); const endLine = Number(edit?.endLine);
    if (!Number.isInteger(startLine) || !Number.isInteger(endLine) || startLine < 1 || endLine < startLine || endLine > lines.length || typeof edit.expected !== 'string' || typeof edit.replacement !== 'string') continue;
    const expected = lines.slice(startLine - 1, endLine).join('\n');
    if (expected !== edit.expected || expected === edit.replacement || accepted.some(previous => startLine <= previous.endLine && endLine >= previous.startLine)) continue;
    accepted.push({ startLine, endLine, expected, replacement: edit.replacement });
  }
  return accepted.sort((left, right) => left.startLine - right.startLine);
}
export function applyLineEdits(source, edits) {
  const lines = String(source || '').split('\n');
  [...edits].sort((left, right) => right.startLine - left.startLine).forEach(edit => lines.splice(edit.startLine - 1, edit.endLine - edit.startLine + 1, ...edit.replacement.split('\n')));
  return lines.join('\n');
}
export function minimalReplacementEdit(beforeSource, afterSource) {
  if (beforeSource === afterSource || !String(beforeSource || '').length) return [];
  const before = String(beforeSource).split('\n'); const after = String(afterSource || '').split('\n');
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < before.length - prefix && suffix < after.length - prefix && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix += 1;
  // A pure append has no existing line range. Attach it to the preceding line
  // so it remains a valid, reviewable edit rather than falling back to a full
  // cell rewrite.
  if (prefix === before.length) {
    const last = before.length - 1;
    return [{ startLine: last + 1, endLine: last + 1, expected: before[last], replacement: `${before[last]}\n${after.slice(prefix).join('\n')}` }];
  }
  const startLine = prefix + 1; const endLine = before.length - suffix;
  if (endLine < startLine) {
    const inserted = after.slice(prefix, after.length - suffix).join('\n');
    // The protocol uses a non-empty line range. Anchor a middle insertion to
    // its neighboring source line, retaining that line in the replacement.
    if (prefix > 0) {
      const anchor = before[prefix - 1];
      return validatedLineEdits(beforeSource, [{ startLine: prefix, endLine: prefix, expected: anchor, replacement: `${anchor}\n${inserted}` }]);
    }
    const anchor = before[0];
    return validatedLineEdits(beforeSource, [{ startLine: 1, endLine: 1, expected: anchor, replacement: `${inserted}\n${anchor}` }]);
  }
  const expected = before.slice(prefix, before.length - suffix).join('\n');
  const replacement = after.slice(prefix, after.length - suffix).join('\n');
  return validatedLineEdits(beforeSource, [{ startLine, endLine, expected, replacement }]);
}
export function sanitizeNotebookProposal(value, cells, notebookId, newId = () => crypto.randomUUID()) {
  const getCell = id => cells.find(cell => cell.id === id);
  if (!value || typeof value !== 'object' || !Array.isArray(value.changes)) throw new Error('The assistant did not return a notebook change set.');
  const validTypes = new Set(['python', 'sql', 'markdown']); const ids = new Set(cells.map(cell => cell.id));
  const changes = value.changes.map(change => {
    if (!change || typeof change !== 'object') return null;
    if (change.op === 'edit_cell' && ids.has(change.cellId)) {
      const cell = getCell(change.cellId); const edits = validatedLineEdits(cell?.source, change.edits);
      return edits.length ? { id: newId(), op: change.op, cellId: change.cellId, type: cell.type, edits } : null;
    }
    if (change.op === 'replace_cell' && ids.has(change.cellId) && validTypes.has(change.type || getCell(change.cellId)?.type) && typeof change.source === 'string') {
      const cell = getCell(change.cellId); const beforeSource = cell?.source || '';
      if (change.source === beforeSource) return null;
      const edits = minimalReplacementEdit(beforeSource, change.source);
      // Normalize model fallbacks into an in-editor patch. Even a broad edit
      // stays in the cell, rather than reverting to the old under-cell card.
      if (edits.length) return { id: newId(), op: 'edit_cell', cellId: change.cellId, type: cell.type, edits };
      return { id: newId(), op: change.op, cellId: change.cellId, type: change.type || cell.type, source: change.source, beforeSource };
    }
    if (change.op === 'insert_after' && ids.has(change.cellId) && validTypes.has(change.cell?.type) && typeof change.cell?.source === 'string') return { id: newId(), op: change.op, cellId: change.cellId, cell: { type: change.cell.type, source: change.cell.source } };
    if (change.op === 'delete_cell' && ids.has(change.cellId)) return { id: newId(), op: change.op, cellId: change.cellId, beforeSource: getCell(change.cellId)?.source || '' };
    if (change.op === 'create_notebook' && typeof change.name === 'string' && change.name.trim() && Array.isArray(change.cells) && change.cells.every(cell => validTypes.has(cell?.type) && typeof cell.source === 'string')) return { id: newId(), op: change.op, name: change.name.trim().slice(0, 100), cells: change.cells.map(cell => ({ type: cell.type, source: cell.source })) };
    return null;
  }).filter(Boolean);
  return { id: newId(), notebookId: notebookId || '', message: String(value.message || 'Notebook change proposal ready.'), changes };
}
