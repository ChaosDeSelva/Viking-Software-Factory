# GitHub Pages release preparation

The release contains eight sites covering the factory, Heimdall, Mimir, Sindri, Brokkr, Hulder, Bifrost and Skidbladnir.
Herdr is an upstream integration and has no rebranded site.

Preview from this directory with `python3 -m http.server 8090 --bind 127.0.0.1`.
The four workspace projects have a `site/` directory and a manually triggered
`.github/workflows/pages.yml`. Their READMEs use the supplied banner images.
The Hulder site and workflow are also installed in its existing checkout.

To publish the complete factory site, set Settings → Pages → Source to GitHub
Actions in the umbrella repository. Run its Project Pages workflow to deploy
`outputs/github-pages/`. Each standalone project's workflow deploys its own
`site/` directory.

The README text files are readable snapshots; links in them remain repository
relative. For release, verify the final repository links and download destinations.
The factory and Hulder site copy are staged, not independent Git repositories.

The artwork was supplied by the maintainer; the site does not assert new rights
over upstream names, logos or code. Preserve each repository's licenses.
