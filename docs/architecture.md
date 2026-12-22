# Architecture and delivery path

## What this component is today

`webapps/better-notebooks` is a standard Dataiku HTML/JavaScript webapp component.
It runs inside DSS. The project notebook list and notebook contents come from
the native Jupyter notebook APIs. Browser storage holds only UI layout,
recovery drafts, and assistant preferences and conversation state. An empty or
failed DSS response never falls back to example notebooks or outputs.

The component is an instantiable project webapp, rather than an override of the
native DSS notebook editor. It reads and writes the same native Jupyter notebook
documents: cell changes, Markdown, reordering, and selected kernel metadata
round-trip to DSS. Create, copy, and delete use their matching native actions.
Rename is implemented as an explicit copy/delete operation because DSS exposes
no native rename endpoint; it warns the user and stops any active session for
the old name. The project endpoint returns metadata only—dataset rows are never
returned by this endpoint.

## Runtime boundary

The frontend reads the webapp configuration through `dataiku.getWebAppConfig()`
when that API is available. Nothing else in the UI should directly depend on a
Dataiku transport API. Future integration code belongs behind the following
interfaces:

| Capability | Adapter responsibility | First validation |
| --- | --- | --- |
| Project datasets | List datasets and schemas; insert safe loading snippets | Read-only project API call |
| Notebook storage | Read/write native Jupyter documents | Round-trip one sample notebook |
| Python execution | Connect to the notebook’s DSS Jupyter session and return stdout/results | Execute `1 + 1` |
| SQL execution | Submit SQL with an explicitly selected connection/warehouse | Execute `SELECT 1` |
| AI completion | Send only the current line and intended language to an approved model endpoint | One-line completion, opt-in |

Each adapter must enforce project permissions and return structured errors that
the UI can display. Credentials, warehouse settings, and model keys must never
be stored in browser storage.

## Application structure

The editor is organized around explicit boundaries so a feature can evolve
without becoming coupled to the whole webapp:

- `domain/` contains the notebook document conversion and pure cell commands.
  Native cell IDs are stored under `metadata.betterNotebooks.id`, making drafts
  and AI proposals stable across DSS reloads.
- `adapters/` owns browser transport and persistence mechanics. The save
  coordinator debounces each notebook independently and serializes writes.
- `features/` contains the cell renderer, Jupyter output renderer, kernel
  session service, AI proposal validation and assistant workflow, dataset
  panel, dataframe explorer, notebook navigation, and cell drag controller.
  Features receive callbacks rather than access to global DSS state.
- `backend_services.py` owns native DSS notebook operations; Flask routes only
  parse requests and map service results to responses.

`app-runtime.js` is the composition root. It initializes these services and
connects existing controls to them. New work should add a domain command,
adapter, or feature module before adding code there.

## Saving and recovery contract

An edit first changes the active notebook model, records an undo snapshot, and
stores a browser recovery draft. For native notebooks, the per-notebook save
coordinator records a revision and writes the latest state in order. A save can
clear the recovery draft only when no newer revision is pending. This keeps tab
switching and execution-triggered flushes from acknowledging stale content.

The server returns a fingerprint of native notebook content. A PUT must include
that revision. A stale write returns HTTP 409 and keeps the editor contents.
Download the local notebook before reloading to compare it with DSS. The
backend serializes the check and write inside one process. A separate DSS
writer can still change content between the check and the write.

Undo retains up to 50 snapshots. Recovery drafts keep source and metadata
without copying rich outputs. Restoring a draft reuses matching DSS results.
A local storage failure does not block the remote save.

## Kernel execution and inspection

A cell completes after its matching execute reply and idle notification arrive
in either order. The service waits for long jobs while the socket stays open.
Once one completion signal arrives, the other has ten seconds to arrive.
Disconnects and incomplete replies leave completion uncertain. Check for
side effects before retrying a write. Editing source invalidates that cell's
output. The dependency view batches changed Python sources for the Flask
`/cell-symbols` endpoint. Python's AST and symbol tables identify reads and
writes without execution. The browser resolves each read to the nearest
preceding writer and follows those edges transitively. SQL cells produce the
shared `_sql_result` name. The graph and stale flags are local to the session.
After reopening a notebook, saved results are labeled as historical.

A run plan includes source previews and runs only on explicit request. It
stops on failure, a notebook switch or a change to the next reviewed cell.

The live explorer uses silent Jupyter user expressions with history disabled.
The Python helper runs in a temporary namespace and reads the selected frame
by key. The frontend discards replies from old sessions and earlier requests.
A full profile scans all rows in batches of 16 columns. Only summaries
cross the socket. Frame identity and dimensions must remain stable between
batches. Concurrent in-place changes with the same shape can affect statistics.
The original inline HTML output explorer remains a snapshot of rendered rows.

## DSS acceptance checks

1. Open a disposable notebook with two authorized users. Verify a later
   stale save shows a conflict. Check access with a restricted viewer.
2. Run a cell, edit it and reopen the notebook. Confirm the old result is
   gone. Interrupt a long cell and verify Run all stops.
3. Inspect a frame with more than 25 rows and 12 columns. Page both ways,
   change its shape, rerun and confirm the new shape appears.
4. Switch notebooks and restart the kernel. Confirm the old variables
   disappear and inspection leaves the next execution count unchanged.
5. Edit an input cell, inspect the downstream plan and rerun it on a
   disposable notebook. Verify unrelated cells keep their original counts.
6. Profile a frame with more than 16 columns and compare missing counts
   against pandas. Copy the filtered view as Python and compare its output.
7. Test a sorted and seeded sample on a known dataset. Verify the selected
   columns, row count and source ordering on the target DSS connection.

## Verification and checkpoint storage

Verification starts a dedicated kernel with Jupyter's kernel creation API
using the notebook's resolved kernelspec and DSS project path. It leaves the
interactive connection and saved cell outputs alone. A stop request shuts down
the verification kernel. The report distinguishes execution status from
shutdown failure.

Metadata under `betterNotebooksHistory` contains source-only checkpoint
cells, check definitions and verification summaries. The existing optimistic
save check applies to those writes. Checks run in the current kernel for
interactive feedback and in the dedicated kernel after a successful clean
run. The browser receives pass or fail and aggregate counts.

In DSS, verify with an environment other than the built-in Python runtime.
Confirm the report changes after a failing check, compare it with a passing
baseline and reload to confirm that history persisted. Verify Stop with a
disposable long-running cell. Confirm that the interactive kernel still holds
its variables after both successful and stopped verification runs.

## Flow handoff and assistant context

The handoff backend compiles selected source for a preview. Publication
regenerates the code against the current DSS schema and rejects a mismatch
with the reviewed preview. Recipe creation and environment configuration
use separate DSS calls. If the second call fails, the UI reports that the
recipe exists and its environment needs review. Module creation similarly
reports an unconfirmed content write. Existing names are checked before
creation.

The live schema probe and generated recipe use the same schema check. The
probe reads the selected DataFrame in the active kernel and returns a bounded
diagnostic. The recipe runs the check before delegating the write to DSS.

The context review dialog previews the model ID, question, cells and any
optional metadata. The assistant stream stages edits against the reviewed
cell snapshot. It discards proposals if those cells change during the request.

On DSS, create a recipe with a disposable preconfigured output, run it with
a passing DataFrame, then verify an incompatible DataFrame fails before
writing. Import an extracted module using the project's Python environment.
Verify an authenticated viewer can use only the LLM Mesh models available to
that viewer.
