"""Backend services with no Flask concerns; routes remain thin transport adapters."""

import re


NOTEBOOK_NAME = re.compile(r"^[\w .-]{1,100}$", re.UNICODE)
NOTEBOOK_NAME_ERROR = "Notebook names may contain letters, numbers, spaces, dots, dashes, and underscores."


def valid_notebook_name(name):
    return bool(NOTEBOOK_NAME.match(str(name or "").strip()))


def empty_notebook(kernel_spec):
    return {
        "nbformat": 4,
        "nbformat_minor": 5,
        "metadata": {"kernelspec": kernel_spec, "language_info": {"name": "python"}},
        "cells": [{
            "cell_type": "code", "execution_count": None, "metadata": {}, "outputs": [], "source": [],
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

    def save(self, name, content):
        notebook_content = self.project.get_jupyter_notebook(name).get_content()
        notebook_content.content = content
        notebook_content.save()
        return notebook_content.get_raw()

    def copy(self, source_name, target_name, delete_source=False):
        source = self.project.get_jupyter_notebook(source_name)
        self.project.create_jupyter_notebook(target_name, source.get_content().get_raw())
        if delete_source:
            source.delete()
        return self.get(target_name)

    def delete(self, name):
        self.project.get_jupyter_notebook(name).delete()
