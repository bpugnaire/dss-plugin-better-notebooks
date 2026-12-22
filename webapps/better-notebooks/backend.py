from contextlib import contextmanager
import threading
import hashlib
from typing import Optional, Union
import ast
import json
import re

import dataiku
from flask import Response, g, jsonify, request, stream_with_context
# DSS executes Standard webapp code as a string, outside the plugin directory.
dataiku.use_plugin_libs("better-notebooks")

from better_notebooks.backend_services import cell_symbols, NOTEBOOK_NAME_ERROR, NotebookService, valid_notebook_name


MAX_CHECK_SOURCE_LENGTH = 200_000
MAX_AI_SOURCE_LENGTH = 100_000
MAX_AI_QUESTION_LENGTH = 10_000
MAX_GLOBAL_ASSISTANT_CONTEXT_LENGTH = 180_000


# Locks serialize this backend process only; DSS native editors and other
# backend processes remain outside this critical section.
_notebook_locks = {}
_notebook_locks_guard = threading.Lock()


@contextmanager
def notebook_lock(project, name):
    key = (project.project_key, name)
    with _notebook_locks_guard:
        lock, users = _notebook_locks.get(key, (threading.RLock(), 0))
        _notebook_locks[key] = (lock, users + 1)
    try:
        with lock:
            yield
    finally:
        with _notebook_locks_guard:
            _, users = _notebook_locks[key]
            if users == 1:
                del _notebook_locks[key]
            else:
                _notebook_locks[key] = (lock, users - 1)


def notebook_revision(content):
    canonical = json.dumps(content, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def notebook_response(content):
    return jsonify({"notebook": content, "revision": notebook_revision(content)})


def current_project():
    return dataiku.api_client().get_default_project()


def available_runtimes():
    """Map available Python code environments to DSS Jupyter kernel specs."""
    runtimes = [{
        "id": "dss_builtin",
        "label": "DSS built-in Python",
        "kernelSpec": {"name": "python3", "display_name": "DSS built-in Python", "language": "python"},
    }]
    try:
        code_envs = dataiku.api_client().list_code_envs()
    except Exception:
        # A restricted user can still work with the built-in DSS kernel.
        code_envs = []
    for env in code_envs:
        language = env.get("envLang") or env.get("language")
        name = env.get("envName") or env.get("name")
        if language == "PYTHON" and name:
            runtimes.append({
                "id": name,
                "label": name,
                "kernelSpec": {
                    "name": "py-dku-venv-%s" % name,
                    "display_name": "DSS Code env - %s" % name,
                    "language": "python",
                },
            })
    return runtimes


def runtime_for(runtime_id):
    return next((item for item in available_runtimes() if item["id"] == runtime_id), None)


def available_llms(project: Optional[object] = None) -> list:
    """Return model summaries for the given project handle or the default project."""
    try:
        project = project if project is not None else current_project()
        all_models = project.list_llms()
        try:
            # Dataiku calls chat/code-capable models GENERIC_COMPLETION. The
            # similarly named TEXT_GENERATION value is not a valid purpose.
            models = project.list_llms(purpose="GENERIC_COMPLETION") or all_models
        except TypeError:
            # DSS versions prior to the purpose selector are still supported.
            models = all_models
    except Exception:
        return []
    result = []
    for model in models:
        model_id = getattr(model, "id", None) or (model.get("id") if isinstance(model, dict) else None)
        description = getattr(model, "description", None) or (model.get("description") if isinstance(model, dict) else None)
        if model_id:
            result.append({"id": str(model_id), "label": str(description or model_id)})
    return result


def llm_error_message(response):
    """Extract a useful DSS/provider failure reason without leaking internals."""
    for attribute in ("message", "error", "error_message", "reason"):
        value = getattr(response, attribute, None)
        if value:
            return str(value)
    raw = getattr(response, "raw_resp", None) or getattr(response, "data", None)
    if isinstance(raw, dict):
        for key in ("message", "error", "errorMessage", "reason"):
            if raw.get(key):
                return str(raw[key])
    return "LLM Mesh did not complete the request. Check that the selected model is configured and that you have Use permission."


def prepare_ai_completion(payload):
    """Validate a focused coding request and build its LLM Mesh completion."""
    cell = payload.get("cell") or {}
    source = str(cell.get("source") or "")
    question = str(payload.get("question") or "Improve this cell while preserving its intent.").strip()
    language = str(cell.get("language") or "python").strip().lower()
    notebook_name = str(payload.get("notebookName") or "this notebook").strip()
    error = str(payload.get("error") or "").strip()
    # The embedded assistant is an editing surface, not a second chat. Always
    # return replacement source that can be streamed into the focused cell.
    mode = "rewrite"
    if len(source) > MAX_AI_SOURCE_LENGTH or len(question) > MAX_AI_QUESTION_LENGTH:
        raise ValueError("The cell or question is too large for AI assistance.")
    models = available_llms()
    if not models:
        raise ValueError("No LLM Mesh text-generation model is available to this project user.")
    requested_id = str(payload.get("modelId") or configured_coding_llm_id() or models[0]["id"])
    if not any(model["id"] == requested_id for model in models):
        raise ValueError("The selected LLM Mesh model is not available in this project.")
    system_prompt = (
        "You are a Dataiku notebook coding assistant. Rewrite the supplied single cell to satisfy the request. "
        "Return only the complete replacement source code for that cell: no Markdown fences, explanation, or preamble. "
        "Preserve Dataiku conventions and do not claim that code has run."
    )
    user_prompt = "\n\n".join([
        "Notebook: %s" % notebook_name,
        "Cell language: %s" % language,
        "User request: %s" % question,
        "Cell source:\n```%s\n%s\n```" % (language, source),
        ("Observed error:\n%s" % error) if error else "",
    ]).strip()
    completion = current_project().get_llm(requested_id).new_completion()
    completion.with_message(system_prompt, role="system")
    completion.with_message(user_prompt, role="user")
    # Do not force a temperature: newer reasoning models and some managed
    # OpenAI deployments reject it. Leaving it unset uses the model default.
    completion.settings["maxOutputTokens"] = 900
    return requested_id, completion


def configured_coding_llm_id():
    try:
        return str(dataiku.get_webapp_config().get("coding_llm_id") or "").strip()
    except Exception:
        return ""


@app.route("/project-context", methods=["GET"])
def get_project_context():
    """Return metadata only for the current project and its visible datasets."""
    project = current_project()
    summary = project.get_summary()
    datasets = []
    connections = []
    connection_names = set()

    def add_connection(name, connection_type="SQL"):
        if name and name not in connection_names:
            connection_names.add(name)
            connections.append({"name": name, "type": connection_type or "SQL"})

    for dataset in project.list_datasets():
        name = dataset.get("name", "")
        if not name:
            continue
        columns = []
        connection = ""
        table_name = ""
        try:
            columns = dataiku.Dataset(name, project_key=summary["projectKey"]).read_schema(
                raise_if_empty=False
            )
        except Exception:
            pass
        datasets.append({
            "name": name,
            "type": dataset.get("type", ""),
            "connection": connection,
            "tableName": table_name,
            "columns": [
                {"name": column.get("name", ""), "type": column.get("type", "")}
                for column in columns if column.get("name")
            ],
        })
        # A user can be allowed to use a dataset's connection while lacking
        # permission to list every instance connection. Infer those useful
        # connections directly from project dataset settings as well.
        try:
            raw_settings = project.get_dataset(name).get_settings().get_raw()
            connection = raw_settings.get("params", {}).get("connection", "")
            datasets[-1]["connection"] = connection
            add_connection(connection, dataset.get("type"))
        except Exception:
            pass
        try:
            location = dataiku.Dataset(name, project_key=summary["projectKey"]).get_location_info().get("info", {})
            table_name = location.get("quotedResolvedTableName") or location.get("table") or ""
            datasets[-1]["tableName"] = table_name
        except Exception:
            pass
    try:
        raw_connections = dataiku.api_client().list_connections()
        for connection in raw_connections.values() if isinstance(raw_connections, dict) else raw_connections:
            if isinstance(connection, str):
                add_connection(connection)
                continue
            name = connection.get("name") or connection.get("connectionName")
            add_connection(name, connection.get("type") or connection.get("connectionType") or "SQL")
    except Exception:
        # Connection discovery can be restricted independently from dataset access.
        pass
    # This built-in DSS connection is present on local installations and is
    # intended for project-managed files. It is not always returned by the
    # connection-list API for non-admin users.
    add_connection("filesystem_managed", "Filesystem")
    return jsonify({
        "project": {"key": summary["projectKey"], "name": summary.get("name") or summary["projectKey"]},
        "datasets": sorted(datasets, key=lambda item: item["name"].lower()),
        "connections": sorted(connections, key=lambda item: item["name"].lower()),
    })


@app.route("/datasets/<path:dataset_name>/preview", methods=["GET"])
def preview_dataset(dataset_name):
    """Return a small, JSON-safe preview for the interactive dataset inspector."""
    project = current_project()
    summary = project.get_summary()
    try:
        frame = dataiku.Dataset(dataset_name, project_key=summary["projectKey"]).get_dataframe(limit=20)
        preview = json.loads(frame.to_json(orient="split", date_format="iso", default_handler=str))
        return jsonify({"columns": preview.get("columns", []), "rows": preview.get("data", []), "rowCount": len(frame.index)})
    except Exception as error:
        return jsonify({"error": "Could not preview this dataset: %s" % error}), 400


@app.before_request
def identify_notebook_viewer() -> Optional[tuple]:
    """Bind notebook and dataset writes to the authenticated viewer. Return None or a denial tuple."""
    if request.endpoint not in {"list_notebooks", "get_notebook", "create_notebook", "save_notebook",
                                "copy_notebook", "rename_notebook", "delete_notebook", "create_managed_dataset", "notebook_handoff", "list_llm_models", "stream_notebook_assistant"}:
        return None
    try:
        client = dataiku.api_client()
        g.viewer = client.get_auth_info_from_browser_headers(dict(request.headers))["authIdentifier"]
        if not g.viewer:
            raise ValueError("Missing authenticated user")
        key = client.get_default_project().project_key
        if client.get_auth_info()["authIdentifier"] != g.viewer:
            client = client.get_user(g.viewer).get_client_as()
        g.viewer_project = client.get_project(key)
    except Exception:
        return jsonify({"error": "Cannot establish viewer permissions. Check DSS webapp impersonation."}), 403
    return None


def document_response(content: dict) -> Response:
    """Return a JSON Response containing native content (dict) and its revision."""
    return notebook_response(content)


@app.route("/notebooks", methods=["GET"])
def list_notebooks() -> Response:
    """Return a JSON Response with visible notebooks and the browser storage scope."""
    return jsonify({"notebooks": NotebookService(g.viewer_project).list(), "viewer": g.viewer, "projectKey": g.viewer_project.project_key})


@app.route("/notebooks/<path:notebook_name>", methods=["GET"])
def get_notebook(notebook_name: str) -> Response:
    """Return a document Response for notebook_name (str)."""
    return document_response(NotebookService(g.viewer_project).get(notebook_name))


@app.route("/notebooks", methods=["POST"])
def create_notebook() -> tuple:
    """Return a tuple of the new document or error Response and HTTP status."""
    payload = request.get_json(force=True) or {}
    name = str(payload.get("name", "")).strip()
    if not valid_notebook_name(name):
        return jsonify({"error": NOTEBOOK_NAME_ERROR}), 400
    runtime = runtime_for(payload.get("runtimeId", "dss_builtin"))
    if runtime is None:
        return jsonify({"error": "The selected Python runtime is not available."}), 400
    return document_response(NotebookService(g.viewer_project).create(name, runtime["kernelSpec"])), 201


@app.route("/notebooks/<path:notebook_name>", methods=["PUT"])
def save_notebook(notebook_name: str) -> Union[Response, tuple]:
    """Save notebook_name (str). Return a document Response or an error tuple."""
    payload = request.get_json(force=True) or {}
    content = payload.get("notebook")
    if not isinstance(content, dict) or not isinstance(content.get("cells"), list):
        return jsonify({"error": "A valid Jupyter notebook document is required."}), 400
    expected_revision = payload.get("expectedRevision") or payload.get("revision")
    if not expected_revision:
        return jsonify({"error": "Reload the notebook before saving.", "code": "REVISION_REQUIRED"}), 428
    project = g.viewer_project
    with notebook_lock(project, notebook_name):
        notebook_content = project.get_jupyter_notebook(notebook_name).get_content()
        current = notebook_content.get_raw()
        revision = notebook_revision(current)
        # Idempotent acknowledgement after a lost reply; never overwrite here.
        if notebook_revision(content) == revision:
            return notebook_response(current)
        if expected_revision != revision:
            return jsonify({"error": "The notebook changed in DSS.", "code": "NOTEBOOK_CONFLICT", "revision": revision}), 409
        notebook_content.content = content
        notebook_content.save()
        # save() may normalize the stored nbformat document without updating
        # this Content object's local copy. Hash the actual persisted document
        # so our own next save does not look like a concurrent DSS edit.
        persisted = project.get_jupyter_notebook(notebook_name).get_content().get_raw()
        return notebook_response(persisted)


@app.route("/notebooks/<path:notebook_name>/rename", methods=["POST"])
def rename_notebook(notebook_name: str) -> Union[Response, tuple]:
    """Rename notebook_name (str). Return a JSON Response or error tuple."""
    payload = request.get_json(force=True) or {}
    next_name = str(payload.get("name", "")).strip()
    if not valid_notebook_name(next_name):
        return jsonify({"error": NOTEBOOK_NAME_ERROR}), 400
    if next_name == notebook_name:
        return jsonify({"name": notebook_name})
    NotebookService(g.viewer_project).copy(notebook_name, next_name, delete_source=True)
    return jsonify({"name": next_name})


@app.route("/notebooks/<path:notebook_name>/copy", methods=["POST"])
def copy_notebook(notebook_name: str) -> Union[Response, tuple]:
    """Copy notebook_name (str). Return a Response and HTTP status tuple."""
    payload = request.get_json(force=True) or {}
    next_name = str(payload.get("name", "")).strip()
    if not valid_notebook_name(next_name):
        return jsonify({"error": NOTEBOOK_NAME_ERROR}), 400
    return document_response(NotebookService(g.viewer_project).copy(notebook_name, next_name)), 201


@app.route("/notebooks/<path:notebook_name>", methods=["DELETE"])
def delete_notebook(notebook_name: str) -> Response:
    """Delete notebook_name (str) and return a confirmation Response."""
    NotebookService(g.viewer_project).delete(notebook_name)
    return jsonify({"deleted": notebook_name})


@app.route("/cell-symbols", methods=["POST"])
def analyze_cells() -> Union[Response, tuple]:
    """Return ordered symbol summaries as a JSON Response or an error tuple for invalid batches."""
    payload = request.get_json(silent=True)
    sources = payload.get("sources") if isinstance(payload, dict) else None
    if not isinstance(sources, list) or len(sources) > 100 or any(
        not isinstance(source, str) or len(source) > MAX_CHECK_SOURCE_LENGTH for source in sources
    ) or sum(map(len, sources)) > 1_000_000:
        return jsonify({"error": "Invalid source batch."}), 400
    return jsonify({"symbols": [cell_symbols(source) for source in sources]})


@app.route("/handoff/<operation>", methods=["POST"])
def notebook_handoff(operation: str) -> Union[Response, tuple]:
    """Preview or publish a notebook handoff by operation (str). Return JSON or an error tuple."""
    from better_notebooks.flow_handoff import preview, publish

    payload = request.get_json(silent=True)
    if not isinstance(payload, dict) or operation not in ("preview", "publish"):
        return jsonify({"error": "Invalid notebook handoff."}), 400
    if payload.get("mode") == "recipe" and not runtime_for(payload.get("runtime")):
        return jsonify({"error": "The selected Python environment is unavailable."}), 400
    try:
        return jsonify((preview if operation == "preview" else publish)(g.viewer_project, payload))
    except ValueError as error:
        return jsonify({"error": str(error)}), 400
    except Exception as error:
        return jsonify({"error": "DSS could not complete the handoff: " + str(error)}), 502


@app.route("/python-tools", methods=["POST"])
def python_tools() -> Union[Response, tuple]:
    """Return Ruff output or module symbol locations as JSON, or an error response tuple."""
    from better_notebooks.python_tools import run_ruff, symbol_locations
    from subprocess import TimeoutExpired

    payload = request.get_json(silent=True)
    if not isinstance(payload, dict):
        return jsonify({"error": "Invalid Python tools request."}), 400
    action = payload.get("action")
    if action == "symbols":
        name, sources = payload.get("name"), payload.get("sources")
        if (not isinstance(name, str) or not name.isidentifier() or len(name) > 256 or
            not isinstance(sources, list) or len(sources) > 100 or
            any(not isinstance(s, str) or len(s) > MAX_CHECK_SOURCE_LENGTH for s in sources) or
            sum(map(len, sources)) > 1_000_000):
            return jsonify({"error": "Invalid symbol search."}), 400
        return jsonify({"locations": [symbol_locations(source, name) for source in sources]})
    source = payload.get("source")
    if action not in ("check", "format") or not isinstance(source, str) or len(source) > MAX_CHECK_SOURCE_LENGTH:
        return jsonify({"error": "Invalid Ruff request or cell exceeds 200,000 characters."}), 400
    try:
        return jsonify(run_ruff(source, action))
    except (RuntimeError, OSError, TimeoutExpired) as error:
        return jsonify({"error": str(error)}), 503
    except ValueError as error:
        return jsonify({"error": str(error)}), 422


@app.route("/python-check", methods=["POST"])
def check_python():
    """Return a safe, non-executing Python syntax diagnostic for one cell."""
    source = str((request.get_json(force=True) or {}).get("source", ""))
    if len(source) > MAX_CHECK_SOURCE_LENGTH:
        return jsonify({"valid": False, "message": "Cell is too large to check.", "line": None, "column": None}), 400
    try:
        ast.parse(source)
    except SyntaxError as error:
        return jsonify({
            "valid": False,
            "message": error.msg,
            "line": error.lineno,
            "column": error.offset,
        })
    return jsonify({"valid": True})


@app.route("/python-runtimes", methods=["GET"])
def list_python_runtimes():
    return jsonify({"runtimes": available_runtimes()})


@app.route("/llm-models", methods=["GET"])
def list_llm_models() -> Response:
    """Return the viewer's accessible coding models as a JSON Response."""
    models = available_llms(g.viewer_project)
    configured = configured_coding_llm_id()
    default_id = configured if any(model["id"] == configured for model in models) else (models[0]["id"] if models else "")
    return jsonify({"models": models, "defaultModelId": default_id})


@app.route("/ai-help", methods=["POST"])
def ask_ai_for_cell_help():
    """Ask an authorized LLM Mesh model for focused, non-executing cell help."""
    payload = request.get_json(force=True) or {}
    try:
        requested_id, completion = prepare_ai_completion(payload)
        response = completion.execute()
        if not getattr(response, "success", False):
            return jsonify({"error": llm_error_message(response)}), 502
        return jsonify({"modelId": requested_id, "response": response.text})
    except ValueError as error:
        return jsonify({"error": str(error)}), 400
    except Exception as error:
        return jsonify({"error": "LLM Mesh request failed: %s" % error}), 502


@app.route("/ai-help/stream", methods=["POST"])
def stream_ai_for_cell_help():
    """Relay LLM Mesh streamed chunks to the webapp as server-sent events."""
    payload = request.get_json(force=True) or {}
    try:
        requested_id, completion = prepare_ai_completion(payload)
    except ValueError as error:
        return jsonify({"error": str(error)}), 400
    except Exception as error:
        return jsonify({"error": "LLM Mesh request could not be prepared: %s" % error}), 502

    def event(name, data):
        return "event: %s\ndata: %s\n\n" % (name, json.dumps(data))

    @stream_with_context
    def generate():
        try:
            streamer = completion.execute_streamed(collect_response=True)
            chunks = streamer.iter_chunks() if hasattr(streamer, "iter_chunks") else streamer
            for chunk in chunks:
                data = getattr(chunk, "data", {}) or {}
                text = data.get("text", "") if isinstance(data, dict) else ""
                if text:
                    yield event("delta", {"text": str(text)})
            response = getattr(streamer, "response", None)
            if response is not None and not getattr(response, "success", False):
                yield event("error", {"error": llm_error_message(response)})
            else:
                yield event("done", {"modelId": requested_id})
        except Exception as error:
            yield event("error", {"error": "LLM Mesh request failed: %s" % error})

    return Response(generate(), mimetype="text/event-stream", headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


@app.route("/notebook-assistant/stream", methods=["POST"])
def stream_notebook_assistant():
    """Plan a reviewable, structured notebook change set with LLM Mesh."""
    payload = request.get_json(force=True) or {}
    question = str(payload.get("question") or "").strip()
    notebook = payload.get("notebook") or {}
    history = payload.get("history") or []
    if not question:
        return jsonify({"error": "Ask the notebook assistant a question first."}), 400
    if len(question) > MAX_AI_QUESTION_LENGTH:
        return jsonify({"error": "The notebook question is too large."}), 400
    snapshot = json.dumps(notebook, ensure_ascii=False)
    if len(snapshot) > MAX_GLOBAL_ASSISTANT_CONTEXT_LENGTH:
        return jsonify({"error": "This notebook is too large to send in one assistant request."}), 400
    models = available_llms(g.viewer_project)
    requested_id = str(payload.get("modelId") or configured_coding_llm_id() or (models[0]["id"] if models else ""))
    if not models or not any(model["id"] == requested_id for model in models):
        return jsonify({"error": "No selected LLM Mesh coding model is available for this project."}), 400
    system_prompt = """You are Better Notebooks' global assistant. Return exactly two tagged blocks and nothing else:
<answer>
A concise, human-readable answer for the notebook author. Use plain Markdown when useful.
</answer>
<changes>
{"message":"short explanation","changes":[...]}
</changes>
The answer must never contain JSON, implementation protocol, or these tags. The changes block is machine-only.
Use this exact JSON schema inside the changes block:
{"message":"short explanation","changes":[...]}
Each change must be one of:
{"op":"edit_cell","cellId":"existing cell id","edits":[{"startLine":1,"endLine":1,"expected":"exact existing lines","replacement":"replacement lines"}]}
{"op":"replace_cell","cellId":"existing cell id","source":"complete replacement source","type":"python|sql|markdown"}
{"op":"insert_after","cellId":"existing cell id","cell":{"type":"python|sql|markdown","source":"source"}}
{"op":"delete_cell","cellId":"existing cell id"}
{"op":"create_notebook","name":"new notebook name","cells":[{"type":"python|sql|markdown","source":"source"}]}
For an edit to an existing cell, use edit_cell by default. Each edit must cover the smallest affected consecutive line range and its expected text must exactly match the current source. Preserve every unaffected line. Use replace_cell only for a genuine whole-cell rewrite where most lines change. Use only existing cell ids in edit/replace/insert/delete. Never execute code. Propose the smallest useful change set; if no edit is requested, return an empty changes list.
The snapshot may include activeCell and selectedCellIds. When the user says "this cell", "the selected cell", or refers to a cell discussed earlier, use that context and the conversation history to identify the target. Only ask a clarification when no target or intended change can be inferred."""
    history_lines = []
    if isinstance(history, list):
        for message in history[-12:]:
            if not isinstance(message, dict):
                continue
            role = "Assistant" if message.get("role") == "assistant" else "User"
            content = str(message.get("content") or "").strip()
            if content:
                history_lines.append("%s: %s" % (role, content[:4000]))
    conversation_context = "\n".join(history_lines) or "(No earlier conversation.)"
    prompt = "Conversation so far:\n%s\n\nLatest user request:\n%s\n\nCurrent notebook snapshot:\n%s" % (conversation_context, question, snapshot)
    try:
        completion = g.viewer_project.get_llm(requested_id).new_completion()
        completion.with_message(system_prompt, role="system")
        completion.with_message(prompt, role="user")
        completion.settings["maxOutputTokens"] = 3000
    except Exception as error:
        return jsonify({"error": "LLM Mesh request could not be prepared: %s" % error}), 502

    def event(name, data):
        return "event: %s\ndata: %s\n\n" % (name, json.dumps(data))

    @stream_with_context
    def generate():
        try:
            streamer = completion.execute_streamed(collect_response=True)
            chunks = streamer.iter_chunks() if hasattr(streamer, "iter_chunks") else streamer
            raw = ""
            answer_offset = 0
            for chunk in chunks:
                data = getattr(chunk, "data", {}) or {}
                text = data.get("text", "") if isinstance(data, dict) else ""
                if text:
                    raw += str(text)
                    answer_start = raw.find("<answer>")
                    if answer_start >= 0:
                        answer_start += len("<answer>")
                        answer_end = raw.find("</answer>", answer_start)
                        answer = raw[answer_start:answer_end if answer_end >= 0 else len(raw)]
                        # Keep a short suffix while streaming so a delimiter split
                        # across chunks can never leak into the visible chat.
                        safe_end = len(answer) if answer_end >= 0 else max(0, len(answer) - len("</answer>"))
                        if safe_end > answer_offset:
                            yield event("delta", {"text": answer[answer_offset:safe_end]})
                            answer_offset = safe_end
            response = getattr(streamer, "response", None)
            if response is not None and not getattr(response, "success", False):
                yield event("error", {"error": llm_error_message(response)})
            else:
                answer_start = raw.find("<answer>")
                answer_end = raw.find("</answer>", answer_start + len("<answer>")) if answer_start >= 0 else -1
                changes_start = raw.find("<changes>")
                changes_end = raw.rfind("</changes>")
                if answer_start < 0 or answer_end < 0 or changes_start < 0 or changes_end < changes_start:
                    yield event("error", {"error": "Notebook AI returned an unsupported response format. Please retry."})
                    return
                answer = raw[answer_start + len("<answer>"):answer_end]
                if len(answer) > answer_offset:
                    yield event("delta", {"text": answer[answer_offset:]})
                changes_text = raw[changes_start + len("<changes>"):changes_end].strip()
                # Some otherwise valid coding models wrap the machine block in
                # a JSON fence or append a short explanation before closing the
                # tag. Decode the first JSON object rather than rejecting a
                # complete proposal because of harmless surrounding text.
                if changes_text.startswith("```"):
                    changes_text = re.sub(r"^```(?:json)?\\s*", "", changes_text, count=1, flags=re.IGNORECASE)
                    changes_text = re.sub(r"\\s*```$", "", changes_text)
                try:
                    first_object = changes_text.find("{")
                    if first_object < 0:
                        raise ValueError("missing JSON object")
                    proposal, _ = json.JSONDecoder().raw_decode(changes_text[first_object:])
                    if not isinstance(proposal, dict) or not isinstance(proposal.get("changes"), list):
                        raise ValueError("proposal has no changes array")
                except Exception:
                    yield event("error", {"error": "Notebook AI returned invalid proposed changes. Please retry."})
                    return
                yield event("proposal", {"proposal": proposal})
                yield event("done", {"modelId": requested_id})
        except Exception as error:
            yield event("error", {"error": "LLM Mesh request failed: %s" % error})

    return Response(generate(), mimetype="text/event-stream", headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


@app.route("/datasets", methods=["POST"])
def create_managed_dataset() -> tuple:
    """Create a managed dataset and return a tuple of Response and HTTP status."""
    payload = request.get_json(force=True) or {}
    name = str(payload.get("name", "")).strip()
    connection = str(payload.get("connection", "")).strip()
    if not valid_notebook_name(name):
        return jsonify({"error": "Dataset names may contain letters, numbers, spaces, dots, dashes, and underscores."}), 400
    if not connection:
        connection = "filesystem_managed"
    try:
        builder = g.viewer_project.new_managed_dataset(name)
        builder.with_store_into(connection)
        builder.create()
    except Exception as error:
        return jsonify({"error": "Could not create the managed dataset: %s" % error}), 400
    return jsonify({"dataset": {"name": name, "connection": connection}}), 201
