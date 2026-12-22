import unittest

from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).parents[1] / "python-lib"))
from better_notebooks.backend_services import cell_symbols, NotebookService, NotebookConflict, revision, valid_notebook_name


class Content:
    def __init__(self, raw):
        self.raw = raw
        self.content = raw

    def get_raw(self):
        return self.content

    def save(self):
        self.raw = self.content


class Notebook:
    def __init__(self, raw):
        self.content = Content(raw)
        self.deleted = False

    def get_content(self):
        return self.content

    def delete(self):
        self.deleted = True


class Project:
    def __init__(self):
        self.notebooks = {"source": Notebook({"cells": []})}

    def get_jupyter_notebook(self, name):
        return self.notebooks[name]

    def create_jupyter_notebook(self, name, raw):
        self.notebooks[name] = Notebook(raw)


class BackendServicesTest(unittest.TestCase):
    def test_notebook_service_keeps_routes_thin(self):
        project = Project()
        service = NotebookService(project)
        copied = service.copy("source", "copy")
        self.assertEqual(copied, {"cells": []})
        saved = service.save("copy", {"cells": [{"source": ["x"]}]}, revision(copied))
        self.assertEqual(saved["cells"][0]["source"], ["x"])
        with self.assertRaises(NotebookConflict):
            service.save("copy", {"cells": []}, revision(copied))
        self.assertEqual(service.get("copy"), saved)
        service.copy("copy", "renamed", delete_source=True)
        self.assertTrue(project.notebooks["copy"].deleted)

    def test_dependency_scopes(self) -> None:
        """Check static analysis without running the source. Return None."""
        info = cell_symbols("import pandas as pd\nfrom math import sqrt as root\ndef positive(x):\n    return x > threshold")
        self.assertEqual(info["writes"], ["pd", "positive", "root"])
        self.assertEqual(info["reads"], ["threshold"])
        self.assertEqual(cell_symbols("values = [x for x in rows if x > low]")["reads"], ["low", "rows"])
        self.assertEqual(cell_symbols("values = [x for x in rows]")["writes"], ["values"])
        self.assertEqual(cell_symbols("x = x + 1")["reads"], ["x"])
        self.assertNotIn("x", cell_symbols("x = 1\nprint(x)")["reads"])
        self.assertEqual(cell_symbols("total += 1")["reads"], ["total"])
        self.assertEqual(cell_symbols("df['b'] = x")["writes"], ["df"])
        self.assertEqual(cell_symbols("df.dropna(inplace=True)")["writes"], ["df"])
        self.assertTrue(cell_symbols("%time df.head()")["warning"])
        self.assertTrue(cell_symbols("exec(code)")["warning"])
        self.assertFalse(cell_symbols("# foo\nx = 'ignore'")["reads"])

    def test_symbol_locations(self) -> None:
        """Check exact coordinates and module boundaries. Return None."""
        from better_notebooks.python_tools import symbol_locations

        locations = symbol_locations(
            'import pandas as pd, polars as pl\né = 1; result = pd.DataFrame()\n'
            'def f(pd):\n    return pd\n# pd\n"pd"', "pd"
        )
        self.assertEqual([(h["line"], h["column"], h["definition"]) for h in locations],
                         [(1, 18, True), (2, 17, False)])
        self.assertEqual(symbol_locations("x = x + 1", "x")[0]["bindingColumn"], 10)
        self.assertEqual(symbol_locations("%time x", "x"), [])

    def test_name_validation(self):
        self.assertTrue(valid_notebook_name("Exploration 01"))
        self.assertFalse(valid_notebook_name("../../unsafe"))


if __name__ == "__main__":
    unittest.main()
