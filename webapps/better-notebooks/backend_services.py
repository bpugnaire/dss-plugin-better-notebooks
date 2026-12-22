"""Backend services with no Flask concerns; routes remain thin transport adapters."""

import re
import hashlib
import json
import threading
import uuid

_WRITE_LOCK = threading.Lock()


class NotebookConflict(Exception):
    """The stored document changed after the editor loaded it."""


def revision(content: dict) -> str:
    """Return a str fingerprint of the native notebook dict content."""
    return hashlib.sha256(json.dumps(content, sort_keys=True).encode()).hexdigest()



NOTEBOOK_NAME = re.compile(r"^[\w .-]{1,100}$", re.UNICODE)
NOTEBOOK_NAME_ERROR = "Notebook names may contain letters, numbers, spaces, dots, dashes, and underscores."


def valid_notebook_name(name):
    return bool(NOTEBOOK_NAME.match(str(name or "").strip()))


def empty_notebook(kernel_spec: dict) -> dict:
    """Return an empty notebook dict for the given kernel_spec dict."""
    return {
        "nbformat": 4,
        "nbformat_minor": 5,
        "metadata": {"kernelspec": kernel_spec, "language_info": {"name": "python"}},
        "cells": [{
            "id": uuid.uuid4().hex, "cell_type": "code", "execution_count": None, "metadata": {}, "outputs": [], "source": [],
        }],
    }


class NotebookService:
    """Native DSS notebook operations, isolated from request parsing and responses."""

    def __init__(self, project):
        self.project = project

    def list(self):
        notebooks = [{"name": item.name, "language": item.language, "kernelSpec": item.kernel_spec}
                     for item in self.project.list_jupyter_notebooks(as_type="listitems")]
        return sorted(notebooks, key=lambda item: item["name"].lower())

    def get(self, name):
        return self.project.get_jupyter_notebook(name).get_content().get_raw()

    def create(self, name, kernel_spec):
        self.project.create_jupyter_notebook(name, empty_notebook(kernel_spec))
        return self.get(name)

    def save(self, name: str, content: dict, expected: str) -> dict:
        """Save content (dict) to name (str) at expected revision (str). Return the stored dict."""
        with _WRITE_LOCK:
            notebook = self.project.get_jupyter_notebook(name)
            current = notebook.get_content()
            if revision(current.get_raw()) != expected:
                if current.get_raw() == content:
                    return current.get_raw()
                raise NotebookConflict(name)
            current.content = content
            current.save()
            return current.get_raw()

    def copy(self, source_name, target_name, delete_source=False):
        source = self.project.get_jupyter_notebook(source_name)
        self.project.create_jupyter_notebook(target_name, source.get_content().get_raw())
        if delete_source:
            source.delete()
        return self.get(target_name)

    def delete(self, name):
        self.project.get_jupyter_notebook(name).delete()


def cell_symbols(source: str) -> dict:
    """Return a dict of reads, writes and limitations for Python source (str), without executing it."""
    import ast
    import symtable

    try:
        tree = ast.parse(source)
        scope = symtable.symtable(source, "<cell>", "exec")
    except (SyntaxError, ValueError, RecursionError):
        return {"reads": [], "writes": [], "warning": "Unparsed Python or notebook magic"}

    writes, reads = set(), set()
    warning = ""
    # Nested scopes use Python's own resolution for parameters, closures and globals.
    scopes = list(scope.get_children())
    while scopes:
        block = scopes.pop()
        scopes.extend(block.get_children())
        for symbol in block.get_symbols():
            if symbol.is_referenced() and symbol.is_global():
                reads.add(symbol.get_name())

    # Module comprehensions are inlined on newer Python versions. Their targets
    # are local even when symtable lists them as assigned in the module.
    pending = [(node, frozenset()) for node in reversed(tree.body)]
    while pending:
        node, local = pending.pop()
        if isinstance(node, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
            for generator in node.generators:
                pending.append((generator.iter, local))
                local = local.union(t.id for t in ast.walk(generator.target) if isinstance(t, ast.Name))
                pending.extend((test, local) for test in generator.ifs)
            values = [node.key, node.value] if isinstance(node, ast.DictComp) else [node.elt]
            pending.extend((value, local) for value in values)
            continue
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
            if not isinstance(node, ast.Lambda):
                writes.add(node.name)
            pending.extend((child, local) for child in ast.iter_child_nodes(node)
                           if not isinstance(child, ast.stmt))
            continue
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            for alias in node.names:
                if alias.name != "*":
                    writes.add(alias.asname or alias.name.split(".")[0])
        if isinstance(node, ast.Name) and node.id not in local:
            if isinstance(node.ctx, ast.Load):
                if node.id not in writes:
                    reads.add(node.id)
            else:
                writes.add(node.id)
        children = list(ast.iter_child_nodes(node))
        if isinstance(node, (ast.Assign, ast.AnnAssign, ast.NamedExpr)) and node.value:
            children.remove(node.value)
            children.insert(0, node.value)
        pending.extend((child, local) for child in reversed(children))
        if isinstance(node, ast.AugAssign) and isinstance(node.target, ast.Name):
            reads.add(node.target.id)
        if isinstance(node, ast.ImportFrom) and any(alias.name == "*" for alias in node.names):
            warning = "Wildcard import"
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id in {
            "exec", "eval", "globals", "locals", "get_ipython"
        }:
            warning = "Dynamic Python"
        target = None
        if isinstance(node, (ast.Attribute, ast.Subscript)) and isinstance(node.ctx, (ast.Store, ast.Del)):
            target = node.value
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
            if node.func.attr in {"append", "extend", "update", "insert", "remove", "pop", "clear", "add"} or any(
                kw.arg == "inplace" and isinstance(kw.value, ast.Constant) and kw.value.value is True
                for kw in node.keywords
            ):
                target = node.func.value
        while isinstance(target, (ast.Attribute, ast.Subscript)):
            target = target.value
        if isinstance(target, ast.Name) and target.id not in local:
            if target.id not in writes:
                reads.add(target.id)
            writes.add(target.id)
    return {"reads": sorted(reads), "writes": sorted(writes), "warning": warning}
