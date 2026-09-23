# Better Notebooks webapp component

This folder is the installable Dataiku Standard HTML/JavaScript webapp:

- `webapp.json` defines the Dataiku component and its settings.
- `body.html`, `style.css`, and `app.js` are the HTML, CSS, and JavaScript tabs
  of the webapp.

The webapp has two runtime modes. In a local browser preview it stores prototype
notebooks and layout state in the configured browser-storage namespace. In DSS,
native Jupyter notebooks are authoritative: browser storage contains only UI
layout, recovery drafts, and assistant conversation state. See
`../../docs/architecture.md` for the domain, adapter, and feature boundaries.
