"""Generate and publish reviewed notebook handoffs through DSS."""

import ast
import io
import json
import keyword
import re
import textwrap
import threading

PUBLISH_LOCK = threading.Lock()
IDENTIFIER = re.compile(r"[A-Za-z_][A-Za-z0-9_]{0,79}")
UNSUPPORTED_WRITES = {"write_with_schema", "write_dataframe", "write_schema", "get_writer", "write_from_dataframe"}
SCHEMA_CHECK = '''def _bn_schema_errors(frame, schema):
    import pandas as pd
    if not isinstance(frame, pd.DataFrame):
        return ["Output must be a pandas DataFrame."]
    expected = [item["name"] for item in schema]
    if list(frame.columns) != expected:
        return ["Columns or order differ. Expected %r; got %r." % (expected, list(frame.columns)[:100])]
    errors = []
    integer_ranges = {
        "tinyint": (-128, 127), "smallint": (-32768, 32767),
        "int": (-2147483648, 2147483647), "bigint": (-(2**63), 2**63-1),
    }
    for item in schema:
        name, kind = item["name"], item["type"]
        values = frame[name].dropna()
        inferred = pd.api.types.infer_dtype(values, skipna=True)
        if kind in integer_ranges:
            low, high = integer_ranges[kind]
            valid = not len(values) or (inferred == "integer" and low <= values.min() and values.max() <= high)
        elif kind in ("float", "double"):
            valid = inferred in ("empty", "integer", "floating", "mixed-integer-float")
        elif kind == "boolean":
            valid = inferred in ("empty", "boolean")
        elif kind == "string":
            valid = inferred in ("empty", "string", "unicode")
        elif kind == "date":
            valid = inferred in ("empty", "date", "datetime", "datetime64")
        else:
            errors.append(f"{name}: unsupported DSS type {kind}.")
            continue
        if not valid:
            errors.append(f"{name}: DSS expects {kind}, pandas values are {inferred}.")
    return errors
'''


def identifier(value: object, label: str) -> str:
    """Return a validated Python identifier (str) for value with the given label."""
    if not isinstance(value, str) or not IDENTIFIER.fullmatch(value) or keyword.iskeyword(value):
        raise ValueError(f"{label} must be a Python identifier of at most 80 characters.")
    return value


def preview(project: object, payload: dict) -> dict:
    """Build a reviewable handoff dict from the DSS project and validated request payload."""
    mode = payload.get("mode")
    name = identifier(payload.get("name"), "Name")
    sources = payload.get("sources")
    if mode not in ("recipe", "library") or not isinstance(sources, list) or not 1 <= len(sources) <= 100:
        raise ValueError("Select between one and 100 Python cells.")
    if any(not isinstance(source, str) for source in sources) or sum(map(len, sources)) > 200_000:
        raise ValueError("Selected Python exceeds the 200,000-character limit.")
    source = "\n\n".join(sources).strip() + "\n"
    try:
        tree = ast.parse(source)
        compile(tree, "<handoff>", "exec")
    except (SyntaxError, ValueError, RecursionError) as error:
        raise ValueError(f"The selection must compile as a Python file. {error}") from error

    if mode == "library":
        exports = []
        for node in tree.body:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                exports.append(node.name)
            elif isinstance(node, (ast.Import, ast.ImportFrom)):
                continue
            elif isinstance(node, ast.Expr) and isinstance(node.value, ast.Constant) and isinstance(node.value.value, str):
                continue
            elif isinstance(node, (ast.Assign, ast.AnnAssign)):
                try:
                    ast.literal_eval(node.value)
                except (ValueError, TypeError, RecursionError) as error:
                    raise ValueError("Library cells can contain imports, functions, and literal constants.") from error
                targets = node.targets if isinstance(node, ast.Assign) else [node.target]
                if not all(isinstance(target, ast.Name) for target in targets):
                    raise ValueError("Library constants must assign to simple names.")
            else:
                raise ValueError("Library cells can contain imports, functions, and literal constants.")
        if not exports:
            raise ValueError("Select at least one function definition to extract.")
        return {"code": source, "importCode": f"from {name} import {', '.join(dict.fromkeys(exports))}", "path": f"/python/{name}.py"}

    variable = identifier(payload.get("variable"), "Output variable")
    runtime = payload.get("runtime")
    if not isinstance(runtime, str) or not runtime.strip() or len(runtime) > 200:
        raise ValueError("Select a Python environment.")
    inputs, output = payload.get("inputs"), payload.get("output")
    if not isinstance(inputs, list) or len(inputs) > 100 or any(not isinstance(item, str) for item in inputs):
        raise ValueError("Select project datasets as inputs.")
    datasets = {item["name"] for item in project.list_datasets()}
    if not isinstance(output, str) or output not in datasets or any(item not in datasets for item in inputs) or output in inputs:
        raise ValueError("Select an existing project output distinct from the inputs.")
    warnings = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
            if node.func.attr in UNSUPPORTED_WRITES:
                raise ValueError("Remove existing dataset write calls. The generated recipe writes after validation.")
            if node.func.attr in {"get_dataframe", "iter_dataframes", "sample", "head"} and (
                node.func.attr in {"sample", "head"} or any(arg.arg in {"sampling", "limit", "ratio"} for arg in node.keywords)
            ):
                warning = "The selection contains sampling or preview code. Check row coverage before building the recipe."
                if warning not in warnings:
                    warnings.append(warning)
            if node.func.attr == "Dataset" and node.args and isinstance(node.args[0], ast.Constant):
                dataset = node.args[0].value
                if isinstance(dataset, str) and dataset not in inputs:
                    raise ValueError(f"Declare {dataset!r} as a recipe input or remove the dataset read.")
    raw = project.get_dataset(output).get_schema().get("columns") or []
    if not raw or len(raw) > 500:
        raise ValueError("The output must already have a DSS schema with 1 to 500 columns.")
    schema = [{"name": item["name"], "type": item["type"]} for item in raw]
    expected = repr(schema)
    if variable.startswith("_bn_"):
        raise ValueError("Choose an output variable without the reserved _bn_ prefix.")
    code = source + "\n" + SCHEMA_CHECK + textwrap.dedent(f'''
        import dataiku as _bn_dataiku

        _bn_output = _bn_dataiku.Dataset({output!r})
        _bn_expected = {expected}
        _bn_actual = [{{"name": col["name"], "type": col["type"]}} for col in _bn_output.read_schema()]
        if _bn_actual != _bn_expected:
            raise ValueError("The DSS output schema changed after recipe creation. Review the output contract.")
        _bn_errors = _bn_schema_errors({variable}, _bn_expected)
        if _bn_errors:
            raise ValueError("Output schema validation failed: " + " | ".join(_bn_errors))
        _bn_output.write_dataframe({variable}, infer_schema=False)
        ''')
    probe = SCHEMA_CHECK + f'''
import json
errors = _bn_schema_errors(frame, {expected})
encoded = json.dumps({{"valid": not errors, "errors": errors[:20]}}).encode().hex()
'''
    expression = "(lambda scope: (exec(" + json.dumps(probe, ensure_ascii=False) + ",scope),scope['encoded'])[1])(dict(frame=globals()[" + json.dumps(variable) + "]))"
    return {"code": code, "expression": expression, "schema": schema, "runtime": runtime, "warnings": warnings}


def publish(project: object, payload: dict) -> dict:
    """Publish the explicitly reviewed payload to the DSS project and return its object details."""
    with PUBLISH_LOCK:
        plan = preview(project, payload)
        if payload.get("reviewedCode") != plan["code"]:
            raise ValueError("The generated code or output schema changed. Review a new preview.")
        name = payload["name"]
        if payload["mode"] == "library":
            library = project.get_library()
            folder = library.get_folder("/python")
            if any(item.path.rstrip("/") == plan["path"] for item in folder.list()):
                raise ValueError("A library item already uses this name.")
            file = folder.add_file(name + ".py")
            try:
                file.write(io.BytesIO(plan["code"].encode("utf-8")))
            except Exception as error:
                return {"path": plan["path"], "warning": f"DSS created the file but did not confirm its contents: {error}"}
            return {"path": plan["path"], "importCode": plan["importCode"]}

        existing = project.list_recipes(as_type="listitems")
        if any((recipe.get("name") if isinstance(recipe, dict) else recipe.name) == name for recipe in existing):
            raise ValueError("A recipe already uses this name.")
        builder = project.new_recipe("python", name)
        for dataset in dict.fromkeys(payload["inputs"]):
            builder.with_input(dataset)
        builder.with_output(payload["output"])
        builder.with_script(plan["code"])
        recipe = builder.create()
        try:
            settings = recipe.get_settings()
            if payload["runtime"] == "dss_builtin":
                settings.set_code_env(use_builtin=True)
            else:
                settings.set_code_env(code_env=payload["runtime"])
            settings.save()
        except Exception as error:
            return {"name": name, "warning": f"Recipe created. DSS did not confirm its Python environment: {error}"}
        return {"name": name}
