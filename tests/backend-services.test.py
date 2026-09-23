import unittest

from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).parents[1] / "webapps" / "better-notebooks"))
from backend_services import NotebookService, valid_notebook_name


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
        saved = service.save("copy", {"cells": [{"source": ["x"]}]})
        self.assertEqual(saved["cells"][0]["source"], ["x"])
        service.copy("copy", "renamed", delete_source=True)
        self.assertTrue(project.notebooks["copy"].deleted)

    def test_name_validation(self):
        self.assertTrue(valid_notebook_name("Exploration 01"))
        self.assertFalse(valid_notebook_name("../../unsafe"))


if __name__ == "__main__":
    unittest.main()
