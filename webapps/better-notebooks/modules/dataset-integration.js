export function linkedDatasets(cells, datasets) {
  const source = cells.map(cell => cell.source || '').join('\n');
  return datasets.filter(dataset => source.includes(`"${dataset.name}"`) || source.includes(`'${dataset.name}'`) || new RegExp(`\\b${dataset.name.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')}\\b`).test(source));
}

/** Generate a valid non-keyword Python name even for numeric DSS dataset names.
 * @param {string} name Dataset name. @returns {string} DataFrame variable.
 */
export function datasetVariableName(name) {
  return 'df_' + name.replace(/\W/g,'_');
}
