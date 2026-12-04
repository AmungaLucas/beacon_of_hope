# Studio redesign update

This update preserves the current backend and database. It replaces the
standalone public/admin.html and adds the /admin.html alias to the existing
/admin and /admin/ routes. The new page uses the same /api/v1 endpoints and
staff bearer sessions.

The source lives in AmungaLucas/beacon-of-hope-dashboard. Its build bundles
the supplied Amunga typography, all five light/dark palettes and all client
scripts into admin.html. There are no new runtime dependencies.

Copy the files in the backend update ZIP into this backend checkout, keeping
their directory structure. Do not replace .env, reset data, or run migrations
for this UI change. Deploy with the existing backend process. Restart after
updating src/app.js. In the browser, refresh /admin.

The dashboard source ZIP is for the separate dashboard repository; only its
built admin.html belongs in this backend's public directory. The dashboard
repository includes npm run sync:backend to keep the served copy in sync.

Local validation: the standalone Studio page test passes for all three
entry paths, no-cache headers and JSON 404 responses for source paths. All
eight dashboard source/domain tests pass. Browser review uses a separate
fictional-data preview server and never contacts live payment or WhatsApp
services.

Deploy the backend through the existing hosting workflow after reviewing
these source changes. Publishing to GitHub does not restart the live service.
