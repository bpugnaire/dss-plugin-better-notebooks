"""Non-executing Python editor operations."""

import ast
import io
import json
import shutil
from pathlib import Path
import subprocess
import sys
import tokenize


def run_ruff(source: str, action: str) -> dict:
    """Format or check source (str) using action (str). Return source or diagnostics as a dict."""
    installed = Path(sys.executable).with_name("ruff")
    binary = str(installed) if installed.is_file() else shutil.which("ruff")
    if not binary:
        raise RuntimeError("Ruff is unavailable in the webapp backend environment.")
    args = [binary, action, "--isolated", "--no-cache", "--stdin-filename", "cell.py"]
    if action == "check":
        # Notebook imports and definitions can be used by other cells.
        args += ["--output-format", "json", "--select", "E4,E7,E9,F,B", "--ignore", "F401,F821"]
    result = subprocess.run([*args, "-"], input=source, text=True, capture_output=True,
                            encoding="utf-8", timeout=5, check=False)
    if action == "format" and result.returncode == 0:
        return {"source": result.stdout}
    if action == "check" and result.returncode in (0, 1):
        diagnostics = []
        for item in json.loads(result.stdout):
            start, end = item["location"], item["end_location"]
            code = item["code"] or "syntax"
            diagnostics.append({
                "line": start["row"], "column": start["column"],
                "endLine": end["row"], "endColumn": end["column"],
                "severity": "error" if code == "invalid-syntax" else "warning",
                "message": f"{code} {item['message']}",
            })
        return {"diagnostics": diagnostics}
    raise ValueError(result.stderr.strip()[:500] or "Ruff could not process this cell.")


def symbol_locations(source: str, name: str) -> list:
    """Find module-scope occurrences of name (str) in source (str). Return location dicts."""
    try:
        tree = ast.parse(source)
        tokens = list(tokenize.generate_tokens(io.StringIO(source).readline))
    except (SyntaxError, ValueError, RecursionError, tokenize.TokenError):
        return []
    lines = source.splitlines()
    result = []
    pending = [(node, None) for node in tree.body]
    named_nodes = (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)
    nested = named_nodes + (ast.Lambda, ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)
    while pending:
        node, assignment = pending.pop()
        if isinstance(node, (ast.Assign, ast.AnnAssign, ast.NamedExpr, ast.AugAssign)):
            assignment = node
        point = None
        if isinstance(node, ast.Name) and node.id == name:
            column = len(lines[node.lineno - 1].encode()[:node.col_offset].decode())
            point = (node.lineno, column, isinstance(node.ctx, ast.Store))
        if (isinstance(node, named_nodes) and node.name == name or
            isinstance(node, ast.alias) and (node.asname or node.name.split(".")[0]) == name):
            column = len(lines[node.lineno - 1].encode()[:node.col_offset].decode())
            matches = [token for token in tokens if token.string == name and token.type == tokenize.NAME
                       and (node.lineno, column) <= token.start
                       and (not isinstance(node, ast.alias) or
                            token.end <= (node.end_lineno, len(lines[node.end_lineno-1].encode()[:node.end_col_offset].decode())))]
            if matches:
                token = matches[-1] if isinstance(node, ast.alias) and node.asname else matches[0]
                point = (*token.start, True)
        if point:
            row, column, definition = point
            item = {"line": row, "column": column + 1, "definition": definition}
            if definition and assignment:
                end = assignment.end_lineno
                item["bindingLine"] = end
                item["bindingColumn"] = len(lines[end-1].encode()[:assignment.end_col_offset].decode()) + 1
            result.append(item)
        if not isinstance(node, nested):
            pending.extend((child, assignment) for child in ast.iter_child_nodes(node))
    return sorted(result, key=lambda item: (item["line"], item["column"]))
