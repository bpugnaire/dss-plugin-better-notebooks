/** Generate runnable SQL adapter code. @param {string} source SQL text.
 * @param {string} connection DSS connection. @returns {string} Python code.
 */
export function sqlSource(source, connection) {
  // SQLExecutor2 is the DSS-supported way to run notebook SQL against an
  // explicitly selected connection, while keeping the visible cell as SQL.
  if (!connection) throw new Error('Select a SQL connection first.');
  return `from dataiku import SQLExecutor2\n\n_sql_executor = SQLExecutor2(connection=${JSON.stringify(connection)})\n_sql_result = _sql_executor.query_to_df(${JSON.stringify(source)})\n_sql_result`;
}

/** Export notebook cells as Python. @param {object[]} cells Source cells.
 * @param {string} connection Selected SQL connection. @returns {string} Python script.
 */
export function pythonExport(cells, connection) {
  return cells.map(cell => {
    if (['markdown','raw'].includes(cell.type)) {
      const content = String(cell.source || '').split('\n').map(line => line ? `# ${line}` : '#').join('\n');
      return `# ---- Markdown cell ----\n${content}`;
    }
    if (cell.type === 'sql') return `# ---- SQL cell ----\n# %% SQL\n${sqlSource(cell.source, connection)}`;
    return `# ---- Code cell ----\n${cell.source}`;
  }).join('\n\n');
}
