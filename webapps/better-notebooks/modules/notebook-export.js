export function pythonExport(cells) {
  return cells.map(cell => {
    if (cell.type === 'markdown') {
      const content = String(cell.source || '').split('\n').map(line => line ? `# ${line}` : '#').join('\n');
      return `# ---- Markdown cell ----\n${content}`;
    }
    if (cell.type === 'sql') return `# ---- SQL cell ----\n# %% SQL\n${cell.source}`;
    return `# ---- Code cell ----\n${cell.source}`;
  }).join('\n\n');
}
