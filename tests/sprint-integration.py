"""Optional local integration checks. Requires pandas, Flask and nbformat."""

import json
from pathlib import Path
import runpy
import subprocess
import sys
import unittest
from unittest.mock import Mock, patch

import nbformat
import pandas as pd
from flask import Flask

ROOT = Path(__file__).resolve().parents[1] / "webapps" / "better-notebooks"
sys.path.insert(0, str(ROOT.parents[1] / "python-lib"))
from better_notebooks.backend_services import empty_notebook


def javascript(source: str) -> str:
    """Execute local module source (str) and return stdout (str)."""
    return subprocess.check_output(["node", "--input-type=module", "-e", source], cwd=ROOT, text=True)


class Integration(unittest.TestCase):
    def test_pandas_page(self) -> None:
        """Check bounded, positional pandas previews. Return None."""
        namespace = {"df": pd.DataFrame([[None, "é" * 200] + list(range(13))] * 30)}
        namespace["df"].columns = ["duplicate"] * 15
        source = "import { inspectionExpression as probe } from './features/execution/inspection.js';"
        for col in (0, 12):
            expression = javascript(source + f"console.log(probe('df',25,{col}))")
            page = json.loads(bytes.fromhex(eval(expression, namespace)))
            self.assertEqual(len(page["rows"]), 5)
            self.assertEqual(len(page["columns"]), 12 if col == 0 else 3)
            if not col:
                self.assertIsNone(page["rows"][0][1])
                self.assertTrue(page["rows"][0][2].endswith("…"))
        self.assertNotIn("encoded", namespace)

    def test_full_profile(self) -> None:
        """Check full column batches, nulls and mixed dtypes. Return None."""
        frame = pd.DataFrame({str(i): range(31) for i in range(17)})
        frame["0"] = pd.Series([None] + list(range(30)), dtype="Int64")
        frame["16"] = [[i] for i in range(31)]
        frame["date"] = pd.date_range("2020-01-01", periods=31)
        frame["blank"] = None
        source = "import { inspectionExpression as probe } from './features/execution/inspection.js';"
        profile = []
        for left in (0, 16):
            expr = javascript(source + f"console.log(probe('df',0,{left},true))")
            profile.extend(json.loads(bytes.fromhex(eval(expr, {"df": frame})))["profile"])
        self.assertEqual(len(profile), 19)
        self.assertEqual(profile[0][3:7], [30, 1, "3.23%", 30])
        self.assertEqual(profile[0][-2:], ["14.5", "14.5"])
        self.assertEqual(profile[1][8], "30")
        self.assertIsNone(profile[16][6])
        self.assertTrue(profile[17][7].startswith("2020-01-01"))
        self.assertEqual(profile[18][4], 31)
        self.assertIsNone(json.loads(bytes.fromhex(eval(expr, {"df": frame.iloc[:0]})))["profile"][0][5])

    def test_python_view(self) -> None:
        """Execute generated pandas code with duplicate indices and quoted labels. Return None."""
        columns = ['a"b', "Amount"]
        frame = pd.DataFrame([['x"y', 2], ['X"Y', 8], [None, 5]], columns=columns, index=[2,2,1])
        source = "import {framePython} from './features/execution/frame-python.js';"
        args = dict(name="df", page=dict(named=True,columns=columns,left=0), term='x"y',
                    sort=2, direction=-1, positions=[1, 0], selected=[1], scope="all")
        for scope in ("all","page"):
            for named in (True,False):
                args["scope"] = scope
                args["page"]["named"] = named
                code = javascript(source + "console.log(framePython(" + json.dumps(args) + "))")
                namespace = {"df":frame}
                exec(code, namespace)
                self.assertEqual(namespace["df_view"].iloc[:,0].tolist(), [8,2])
        self.assertEqual(len(frame), 3)

    def test_sampling(self) -> None:
        """Execute generated snippets against a simulated Dataiku dataset. Return None."""
        source = "import {samplingCode} from './features/datasets/sampling.js';"
        data = {"name":"123", "columns":[{"name":"amount"}]}
        frame = pd.DataFrame({"amount":range(100)})
        sdk = Mock()
        ds = sdk.Dataset.return_value
        ds.iter_dataframes.return_value = [frame.iloc[:50],frame.iloc[50:]]
        ds.get_dataframe.return_value = frame
        results = []
        for method in ("head", "asc", "desc", "full", "random", "random"):
            args = dict(method=method, limit=7, seed=13, columns=["amount"],order="amount")
            code = javascript(source + "console.log(samplingCode(" + json.dumps(data) + "," + json.dumps(args) + "))")
            with patch.dict(sys.modules, {"dataiku":sdk}):
                ns = {}
                exec(code,ns)
            if method == "random":
                results.append(ns["df_123"].amount.tolist())
                ds.iter_dataframes.assert_called_with(chunksize=10000, columns=["amount"])
            elif method == "full":
                ds.get_dataframe.assert_called_with(columns=["amount"])
            elif method == "head":
                ds.get_dataframe.assert_called_with(columns=["amount"],sampling="head",limit=7)
            else:
                ds.get_dataframe.assert_called_with(columns=["amount"],sampling="sort-column",
                                                    sampling_column="amount",ascending=method=="asc",limit=7)
        self.assertEqual(results[0],results[1])
        self.assertEqual(len(set(results[0])),7)
        self.assertGreater(max(results[0]),50)

    def test_ruff_and_schema(self) -> None:
        """Verify real Ruff diagnostics and a pandas metadata probe. Return None."""
        from better_notebooks.python_tools import run_ruff

        self.assertEqual(run_ruff("total=1+2", "format")["source"], "total = 1 + 2\n")
        self.assertEqual(run_ruff("import pandas as pd\ndf.head()", "check")["diagnostics"], [])
        self.assertTrue(run_ruff("z = (", "check")["diagnostics"][0]["severity"] == "error")
        expression = javascript("""
          import {inspectionExpression as probe} from './features/execution/inspection.js';
          console.log(probe('df',0,0,false,true));
        """)
        schema = json.loads(bytes.fromhex(eval(expression, {"df": pd.DataFrame({"Amount":[23]})})))
        self.assertEqual(schema, {"columns":[{"name":"Amount","dtype":"int64"}]})

    def test_validation_rules(self) -> None:
        """Evaluate rule expressions in a real pandas namespace. Return None."""
        namespace = {"df": pd.DataFrame({"id": [1, 1, None]})}
        for rule, column, minimum, passed, observed in (
            ("rows", "", 4, False, 3),
            ("column", "id", None, True, 1),
            ("column", "missing", None, False, 0),
            ("nulls", "id", None, False, 1),
            ("unique", "id", None, False, 2),
        ):
            rule_spec = dict(frame="df", rule=rule, column=column, minimum=minimum)
            expression = javascript(
                "import {validationExpression} from './features/execution/validation.js';"
                "console.log(validationExpression(" + json.dumps(rule_spec) + "))"
            )
            result = json.loads(bytes.fromhex(eval(expression, namespace)))
            self.assertEqual(result, dict(passed=passed, observed=observed))
        self.assertNotIn("check", namespace)

    def test_recipe_contract_and_publish(self) -> None:
        """Run generated recipe code with pandas and a fake DSS output, then verify the builder."""
        from better_notebooks.flow_handoff import preview, publish

        project = Mock()
        project.list_datasets.return_value = [{"name":"source"},{"name":"output"}]
        project.get_dataset.return_value.get_schema.return_value = {"columns":[{"name":"amount","type":"int"}]}
        project.list_recipes.return_value = []
        spec = dict(mode="recipe",name="prepare_output",runtime="py312",inputs=["source"],
                    output="output",variable="df",sources=["import pandas as pd\ndf = pd.DataFrame({'amount':[1]})"])
        plan = preview(project,spec)
        self.assertIn("infer_schema=False",plan["code"])
        self.assertTrue(json.loads(bytes.fromhex(eval(plan["expression"],{"df":pd.DataFrame({"amount":[1]})})))["valid"])
        self.assertFalse(json.loads(bytes.fromhex(eval(plan["expression"],{"df":pd.DataFrame({"amount":[2**40]})})))["valid"])
        sdk = Mock()
        writer = sdk.Dataset.return_value
        writer.read_schema.return_value = [{"name":"amount","type":"int"}]
        with patch.dict(sys.modules,{"dataiku":sdk}):
            exec(plan["code"],{})
            self.assertEqual(writer.write_dataframe.call_args.kwargs,{"infer_schema":False})
            writer.write_dataframe.reset_mock()
            with self.assertRaisesRegex(ValueError,"validation failed"):
                exec(plan["code"].replace("'amount':[1]","'amount':['bad']"),{})
            writer.write_dataframe.assert_not_called()
        with self.assertRaisesRegex(ValueError,"changed"):
            publish(project,{**spec,"reviewedCode":"stale"})
        project.new_recipe.assert_not_called()
        result = publish(project,{**spec,"reviewedCode":plan["code"]})
        self.assertEqual(result["name"],"prepare_output")
        project.new_recipe.assert_called_once_with("python","prepare_output")
        builder = project.new_recipe.return_value
        builder.with_input.assert_called_once_with("source")
        builder.with_output.assert_called_once_with("output")
        builder.create.return_value.get_settings.return_value.set_code_env.assert_called_once_with(code_env="py312")
        with self.assertRaisesRegex(ValueError,"write calls"):
            preview(project,{**spec,"sources":["dataiku.Dataset('output').write_dataframe(df)"]})

    def test_library_extraction(self) -> None:
        """Verify approved module content and avoid existing artifacts."""
        from better_notebooks.flow_handoff import preview, publish

        project = Mock()
        folder = project.get_library.return_value.get_folder.return_value
        folder.list.return_value = []
        spec = dict(mode="library",name="transform",sources=["def clean(frame):\n    return frame.dropna()"])
        plan = preview(project,spec)
        result = publish(project,{**spec,"reviewedCode":plan["code"]})
        self.assertEqual(result["importCode"],"from transform import clean")
        data = folder.add_file.return_value.write.call_args.args[0]
        self.assertEqual(data.read().decode(),plan["code"])
        folder.list.return_value = [Mock(path="/python/transform.py")]
        with self.assertRaisesRegex(ValueError,"already uses"):
            publish(project,{**spec,"reviewedCode":plan["code"]})
        with self.assertRaisesRegex(ValueError,"Python identifier"):
            preview(project,{**spec,"name":"../escape"})

    def test_document(self) -> None:
        """Validate native notebook schemas. Return None."""
        nbformat.validate(empty_notebook({"name":"python3", "display_name":"Python"}))
        raw = javascript("""
          import {cellsFromDocument,documentFromNotebook} from './domain/notebook-document.js';
          const cells=cellsFromDocument({cells:['code','raw','markdown'].map(cell_type=>({cell_type,source:'x'}))});
          console.log(JSON.stringify(documentFromNotebook({cells})));
        """)
        nbformat.validate(json.loads(raw))

    def test_viewer_and_conflict(self) -> None:
        """Check viewer impersonation, conflict handling and denied requests. Return None."""
        app = Flask(__name__)
        sdk = Mock()
        client = sdk.api_client.return_value
        client.get_auth_info_from_browser_headers.return_value = {"authIdentifier":"viewer"}
        client.get_auth_info.return_value = {"authIdentifier":"owner"}
        client.get_default_project.return_value.project_key = "TEST"
        viewer = client.get_user.return_value.get_client_as.return_value
        content = viewer.get_project.return_value.get_jupyter_notebook.return_value.get_content.return_value
        content.get_raw.return_value = {"cells":[]}
        with patch.dict(sys.modules, {"dataiku":sdk}):
            runpy.run_path(str(ROOT / "backend.py"), init_globals={"app":app})
        browser = app.test_client()
        response = browser.post("/cell-symbols", json={"sources":["a = 1", "b = a + 1"]})
        self.assertEqual(response.get_json()["symbols"][1]["reads"], ["a"])
        self.assertEqual(browser.post("/cell-symbols", json={"sources":[123]}).status_code,400)
        uri = "/notebooks/Test"
        token = browser.get(uri).get_json()["revision"]
        client.get_user.assert_called_with("viewer")
        viewer.get_project.assert_called_with("TEST")
        content.get_raw.return_value = {"cells":[{"source":"someone else's edit"}]}
        self.assertEqual(browser.put(uri, json={"revision":token,"notebook":{"cells":[]}}).status_code,409)
        content.save.assert_not_called()
        library = {"mode":"library","name":"module","sources":["def clean(df):\n    return df"]}
        response = browser.post("/handoff/preview", json=library)
        self.assertEqual(response.status_code,200)
        self.assertEqual(response.get_json()["path"],"/python/module.py")
        client.get_user.return_value.get_client_as.side_effect = PermissionError()
        self.assertEqual(browser.post("/handoff/publish", json=library).status_code,403)
        self.assertEqual(browser.post("/notebook-assistant/stream", json={"question":"test"}).status_code,403)
        self.assertEqual(browser.get(uri).status_code,403)


if __name__ == "__main__":
    unittest.main()
