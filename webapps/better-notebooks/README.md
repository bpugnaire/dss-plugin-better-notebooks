# Better Notebooks webapp component

This folder is the installable Dataiku Standard HTML/JavaScript webapp:

- `webapp.json` defines the Dataiku component and its settings.
- `body.html`, `style.css`, and `app.js` are the HTML, CSS, and JavaScript tabs
  of the webapp.

The webapp runs inside DSS. Native Jupyter notebooks are authoritative; browser
storage contains only UI layout, recovery drafts, and assistant conversation
state. See
`../../docs/architecture.md` for the domain, adapter, and feature boundaries.
