# Security policy

## Supported versions

Only the latest version on the `main` branch gets security fixes. Pull the latest changes, then reload AllView on your browser's extensions page.

## Reporting a vulnerability

Please don't open a public issue for a security problem.

Report it privately instead:

1. Go to the [Security tab](https://github.com/Rocha4k/vR-AllView/security) of this repository.
2. Click **Report a vulnerability**.

Include:

* the steps or a page that reproduces the problem;
* the browser and version;
* the AllView version, as shown on the extensions page.

You should get a first reply within a week. Once a fix ships, the report can be made public, with credit if you want it.

## Scope

AllView removes framing headers (`X-Frame-Options`, CSP and cross-origin isolation headers) inside its own tab, for the sites loaded in it. This is by design and is documented in the [README](README.md#security).

Report anything that lets a page:

* reach beyond that, for example affecting other tabs;
* control the viewer;
* read data from another frame;
* get the extension to act on its behalf.
