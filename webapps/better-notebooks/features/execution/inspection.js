// Evaluate in a private namespace. Never interpolate a variable as Python code.
const program = String.raw`
import sys, json, types, math, datetime, decimal, keyword
pd = sys.modules.get("pandas")
np = sys.modules.get("numpy")
frame = pd.DataFrame if pd else None
series = pd.Series if pd else None
array = np.ndarray if np else None

def display(value: object) -> object:
    """Return bounded text or None for a missing scalar value (object)."""
    kind = type(value)
    if value is None or (pd and (value is pd.NA or value is pd.NaT)):
        return None
    if np and isinstance(value, np.generic) and kind.__module__ == "numpy":
        if kind in (np.datetime64, np.timedelta64):
            return None if np.isnat(value) else str(value)
        value = value.item()
        kind = type(value)
    if kind is float and math.isnan(value):
        return None
    if kind is decimal.Decimal:
        return None if value.is_nan() else str(value)[:120]
    if kind is tuple:
        return " / ".join(str(display(v)) for v in value[:5] if type(v) is not tuple)[:120]
    if kind is str:
        return value[:120] + ("…" if len(value) > 120 else "")
    if kind is int and value.bit_length() > 1024:
        return "<large integer>"
    if kind in (int, float, bool, complex, datetime.date, datetime.datetime, datetime.timedelta) or (pd and kind in (pd.Timestamp, pd.Timedelta)):
        return str(value)[:120]
    return "<" + kind.__name__[:60] + ">"

if name is None:
    result = {"variables": [], "more": False}
    for key, value in ns.items():
        if type(key) is not str or key.startswith("_") or key in ("In", "Out", "exit", "quit", "get_ipython", "open"):
            continue
        kind = type(value)
        if kind is types.ModuleType:
            continue
        if len(result["variables"]) == 300:
            result["more"] = True
            break
        item = {"name": key, "type": kind.__name__[:60], "frame": kind is frame}
        if kind is frame or kind is series or kind is array:
            item["detail"] = " × ".join(map(str, value.shape))
            if kind is array or kind is series:
                item["bytes"] = int(value.nbytes)
        elif kind in (list, tuple, dict, set, bytes, str):
            item["detail"] = str(len(value)) + (" chars" if kind is str else " items")
        elif kind in (int, float, bool, type(None)):
            item["detail"] = display(value)
        result["variables"].append(item)
else:
    df = ns.get(name)
    if frame is None or type(df) is not frame:
        raise ValueError("This DataFrame is no longer available. Refresh variables.")
    rows, cols = df.shape
    if schema:
        result = {"columns": [
            {"name": label, "dtype": str(dtype)[:80]}
            for label, dtype in zip(df.columns[:300], df.iloc[:, :300].dtypes)
            if type(label) is str and len(label) <= 256
        ]}
    elif profile:
        result = {"size": [rows, cols], "profile": [], "identity": str(id(df))}
        for pos in range(left, min(left + 16, cols)):
            col = df.iloc[:, pos]
            missing = int(col.isna().sum())
            distinct = None
            try:
                distinct = int(col.nunique(dropna=True))
            except (TypeError, ValueError):
                pass
            low = high = mean = median = None
            numeric = pd.api.types.is_numeric_dtype(col.dtype) and not (
                pd.api.types.is_bool_dtype(col.dtype) or pd.api.types.is_complex_dtype(col.dtype))
            if missing < rows and (numeric or pd.api.types.is_datetime64_any_dtype(col.dtype)):
                try:
                    low, high = display(col.min()), display(col.max())
                    if numeric:
                        mean, median = display(col.mean()), display(col.median())
                except (TypeError, ValueError, OverflowError, NotImplementedError):
                    pass
            result["profile"].append([pos + 1, display(df.columns[pos]), str(col.dtype)[:80],
                rows - missing, missing, f"{100 * missing / rows:.2f}%" if rows else None,
                distinct, low, high, mean, median])
    else:
        start = min(start, max(0, (rows - 1) // 25 * 25))
        left = min(left, max(0, (cols - 1) // 12 * 12))
        page = df.iloc[start:start+25, left:left+12]
        result = {"size": [rows, cols], "identity": str(id(df)), "start": start, "left": left,
                  "columns": [display(c) for c in page.columns],
                  "types": [str(t)[:80] for t in page.dtypes],
                  "rows": [[display(v) for v in row] for row in page.itertuples(index=True, name=None)]}
        result["indirect"] = keyword.iskeyword(name)
        result["named"] = bool(cols <= 2048 and df.columns.is_unique and
                               all(type(label) is str and len(label) <= 120 for label in page.columns))
        if cols <= 256:
            result["bytes"] = int(df.memory_usage(index=False, deep=False).sum())
encoded = json.dumps(result).encode().hex()
`;

/** Build a bounded Jupyter user expression without binding names in user code.
 * @param {string|null} name DataFrame key or null for the namespace.
 * @param {number} start First row. @param {number} left First column.
 * @param {boolean} profile Scan every row for a batch of column summaries.
 * @param {boolean} schema Return column names and types only.
 * @returns {string} Python expression for execute_request.
 */
export function inspectionExpression(name = null, start = 0, left = 0, profile = false, schema = false) {
  const args = JSON.stringify(JSON.stringify({name, start, left, profile, schema}));
  return `(lambda scope: (exec(${JSON.stringify(program)},scope),scope['encoded'])[1])(dict(ns=globals(), **__import__('json').loads(${args})))`;
}

/** Decode the kernel's text/plain representation of the ASCII hex string.
 * @param {object} result Completed kernel execution. @returns {object} Variables or page.
 */
export function inspectionResult(result) {
  const reply = result.expressions?.inspector;
  const text = reply?.data?.['text/plain'] || '';
  if (!/^['"][0-9a-f]+['"]$/.test(text)) throw new Error(reply?.evalue || 'Inspection unavailable. Refresh variables.');
  const bytes = new Uint8Array((text.length - 2) / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(text.slice(1 + i*2, 3 + i*2),16);
  return JSON.parse(new TextDecoder().decode(bytes));
}
