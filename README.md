# Better Notebooks

Better Notebooks is a modern notebook workspace for Dataiku. It is an
installable plugin webapp that keeps native DSS Jupyter notebooks at the
center, while providing a faster, cleaner development experience.

## What it brings

- A modern multi-notebook workspace with cell-focused editing, navigation,
  organization, keyboard shortcuts, and native DSS autosave.
- A lightweight IDE experience: CodeMirror editing, Python/SQL highlighting,
  syntax diagnostics, completion, and kernel-backed documentation hovers.
- Project-aware work: browse datasets, inspect schemas and samples, insert
  Python/SQL starter code, and see datasets linked by the current notebook.
- Real DSS execution with selectable Python environments, SQL connections,
  streamed output, interrupt support, and stop-on-error execution flow.
- Rich results for DataFrames and visualizations, including interactive
  Plotly/Vega charts and standard Jupyter image, HTML, JSON, and table output.
- A direct handoff from a DataFrame to a managed DSS dataset, including the
  explicit notebook write cell needed to materialize it.

## Repository layout

- `webapps/better-notebooks/` — the Dataiku Standard HTML/JavaScript webapp
  component (`webapp.json`, `body.html`, `style.css`, `app.js`).
- `docs/architecture.md` — integration boundary and implementation sequence.

## Rebuild the packaged editor

The Dataiku webapp ships its editor and rich-output renderers bundled directly
into the checked-in `webapps/better-notebooks/app.js`, so DSS never needs a
CDN. This generated file is large because it contains CodeMirror, Plotly, and
Vega. Edit `app-runtime.js` and its `domain/`, `adapters/`, and `features/`
modules, then rebuild the bundle.
After editing it or its supporting modules, run:

```bash
pnpm install
pnpm run build:webapp
```

## Package for installation

Run `pnpm run build:webapp`, then `python3 scripts/package_plugin.py`. Upload
the versioned ZIP from `release/` to DSS. The archive includes `python-lib/`,
which the Flask backend loads through DSS during startup.

## Install in a Dataiku development instance

1. Create or open a development plugin and copy this repository into it.
2. Reload the plugin in DSS.
3. Create a **Better Notebooks** webapp from the plugin in a project.
4. Open its settings and keep the default browser storage namespace, or set a
   unique one to isolate drafts and UI preferences.

Inside DSS, Better Notebooks reads the native Jupyter notebooks available in
the project. Edits to cells, Markdown, cell ordering, and the selected Python
environment autosave back to the same native DSS notebook. Creating, copying,
renaming, and deleting a notebook also operate on native DSS notebooks. The
left-hand folder tree stays browser-local by design: DSS has no notebook-folder
structure to mirror.

Inside DSS, cell execution connects to the notebook’s actual Jupyter kernel,
and its resulting outputs are persisted back to the native notebook.

## Inspect Python variables

Run a Python cell, then select **Variables** beside **Datasets**. On a narrow
screen, use **Variables** in the run bar. The list refreshes after a cell or
Run all finishes. Use Refresh after changes in another client.

Choose a pandas DataFrame to read a page directly from the connected kernel.
Each page contains up to 25 rows and 12 columns. Use the footer to navigate.
Sorting and text filtering apply to the page. **Page profile** counts all rows
on that page, including rows hidden by a text filter. Text
previews stop at 120 characters. Memory estimates exclude the index and the
contents of referenced objects. The inspector omits the estimate for frames
with more than 256 columns.

The list shows up to 300 public variables. It skips modules and IPython
bookkeeping. String variables show their length. Custom objects show their
type. Opening the inspector requests a silent Jupyter expression in the
current session. It does not start a kernel or store previews in the notebook.

## Review cell dependencies

Select **Dependencies** on a Python or SQL cell to see the names connecting it to
other cells. Click a cell number to jump to its source. A **Possibly stale**
badge means an input changed, ran again, failed, or ran out of order.
The editor keeps the old output visible for comparison.

Choose **Inputs and selected cell** to rerun prerequisites, or **Selected cell
and affected cells** to propagate a change. Check the source in the plan
before choosing Run. The second option assumes other inputs are current.
Either plan can repeat writes. Edits alone never trigger code execution.

The analysis follows definitions in notebook order. Dynamic Python, aliases,
changes made by another client, external datasets and SQL table dependencies
can escape detection. Use a clean kernel run to verify reproducibility.

## Profile and reuse a DataFrame

In **Variables**, open a DataFrame and choose **Full profile** to scan all rows
and columns in the current kernel. The underlying DSS dataset may contain more
rows if you loaded a sample. The table shows counts, missing percentages,
distinct non-null values, numeric and date ranges, and numeric means and
medians. N/A indicates an unsupported or unavailable statistic. Scans can
consume time and memory. **Back to data** stops requesting further batches
after the current batch finishes.

Choose **Copy as Python** in the data view. Select the output columns on the
current page, then preview and copy the code or insert an unexecuted cell.

- **Apply filter and sort to all rows** searches full values in the displayed
  columns and index. Pandas sorting can differ from sorting preview text.
- **Exact visible rows by position** preserves the displayed order and requires
  the same source row and column order when you run it.

## Sample a DSS dataset

Select a dataset and choose **Sample in Python**. The suggested row count
decreases for wide schemas and variable-width fields. It is an estimate,
not a memory guarantee. Choose columns and review the generated code before
copying or inserting it.

- **First rows** defaults to a bounded read and can reflect source ordering.
- **Seeded random** samples without replacement across chunks. It reads the
  full source and needs a stable source order for repeatable results.
- **Highest first** and **Lowest first** use a selected DSS sort column.
- **All rows** explicitly removes the row limit. Check available memory first.

## Upgrade and verification

Deploy the rebuilt frontend and Python backend together. Reload the plugin
and restart the webapp backend. Finish saving open notebooks before upgrading.
Earlier unscoped browser drafts and preferences stay in browser storage and
are not imported automatically.

Notebook operations and managed dataset creation use the authenticated DSS
viewer. If the webapp runs as another user, configure the appropriate
[DSS webapp impersonation permissions](https://doc.dataiku.com/dss/latest/webapps/security.html).
The backend rejects these operations if it cannot establish viewer access.
Dataset previews, project metadata and model routes retain their existing
run-as behavior. Review access before sharing a webapp.

Run `pnpm run test:smoke` for the standard checks. To test real pandas pages,
nbformat validation and Flask routes with mocked DSS identities, run
`python3 tests/sprint-integration.py` in a local environment with pandas,
nbformat and Flask installed. These packages are for local testing.

## Python editor tools

- **Format cell** in a Python cell's menu shows a Ruff preview. Apply it when ready.
  Ruff also reports inline lint diagnostics. The webapp backend environment
  needs the pinned Ruff version from the plugin requirements. Rebuild that
  environment when upgrading.
- Type a quoted subscript such as `df["` to complete string column names
  and see their pandas types. Run the DataFrame's defining cell first.
  Completion reads up to 300 column labels from the connected kernel.
- Press **F12** for Go to definition or **Shift+F12** for Find references.
  Both commands are also in the cell menu. They search module-scope names
  in notebook order. Function locals, dynamic bindings, and names in other
  notebooks are outside this search.
- Click **Debug** on a cell error to inspect the exception and stack frames.
  Click a linked frame to open its notebook line. Package frames remain in
  the stack, and the original traceback is available below it.

Ruff checks each Python cell independently. The selected rules omit unused
imports and undefined names because those names may be used or defined in
other cells. IPython magics may require editing in the native notebook.

## Verify, checkpoint and compare

Open the notebook actions menu to use the Sprint 4 controls.

- **Verify and compare runs** starts a separate kernel in the selected code
  environment. It runs Python and SQL cells in notebook order, stops on a
  cell failure, and evaluates saved data checks after successful execution.
  Review cells before running. A separate kernel isolates Python state, and
  the code can still write to DSS or other systems.
- **Named checkpoints** saves the current cells and their attachments in
  notebook metadata. Expand a changed cell to compare its source with the
  checkpoint. Restore one cell or the full checkpoint. Restored cells start
  without saved outputs. The editor keeps an undo step for the restore.
- **Data validation** saves rules for a named pandas DataFrame. Check minimum
  rows, required columns, missing values or uniqueness. You can run them on
  the current kernel or include them at the end of clean verification. The
  uniqueness rule counts null entries and duplicate occurrences after the
  first non-null value.

Each verification report records the selected environment, SQL connection
when used, per-step outcome, wall time and check observations. Select a
baseline and another run to see source changes, timing differences and
changes to observed values. Reports store aggregate values and abbreviated
error text. They do not store cell output or DataFrame rows.

The notebook keeps up to ten checkpoints and ten verification reports, with
smaller retention for large histories. Each checkpoint is limited to 500,000
characters. Verification creates a temporary native notebook and starts a separate
DSS Jupyter session for it. Test session and notebook permissions before
rolling out to a shared project.

## Move notebook code into the Flow

Choose **Create Flow recipe** in notebook actions. Select Python cells in
notebook order, declare their project input datasets, and choose a preconfigured
output dataset and the variable that holds its DataFrame. Review the script
before creating the recipe. Creation registers the Flow inputs and output.
Open the recipe in DSS to review settings or build it.

**Check live output schema** compares an existing DataFrame in the notebook's
current kernel with the selected output. The generated recipe also checks
the current DSS schema and validates the DataFrame before writing. It checks
column names and order, common scalar DSS types, and integer ranges. Complex
or unsupported DSS types fail with an explicit message. The generated write
preserves the declared DSS schema.

Remove exploratory cells and review data reads, limits, and side effects.
Python recipe generation requires cells that compile as a Python file. It
flags known sampling and write calls, and cannot infer arbitrary dynamic
dataset names or guarantee that selected code has no side effects.

## Extract reusable Python

Choose **Extract library module** and select cells containing reusable
functions, imports and literal constants. Preview the source and import
statement, then create the module under the project's `/python` directory.
The command leaves the original cells intact. Use the import statement in a
notebook or recipe after that runtime can see the new project library.

## Review AI context

Open **Contextual AI review** in notebook actions or ask a question in the
Notebook AI panel. Choose the cells and review the exact request before
sending it. Linked dataset schemas, selected error messages, and the most
recent verification summary are optional. Dataset rows, variable values,
and conversation history are excluded. Review and accept any proposed edits
in the editor.

Publishing and contextual AI use the authenticated DSS viewer. Test with your
DSS instance's webapp impersonation, project permissions, and LLM Mesh model
access before wider rollout.

## Reliability delivery

Notebook saves and execution sessions are isolated per notebook. Revision
checks detect stale saves, recovery drafts survive failed requests, and network
reconnection never replays user code. Stop interrupts the notebook immediately;
long calculations are no longer subject to a 90-second frontend deadline.

Run the local JavaScript/Python checks and verify the packaged bundle with
`pnpm test` after setting up Flask for the test interpreter. This command does
not launch a browser. Run the separate browser suite with `pnpm run test:browser`. See [setup, limitations and the pending DSS acceptance recipe](docs/reliability.md).
