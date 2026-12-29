const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const express = require("express");
const { createAdminAssetsRouter } = require("../../assets");

function startTestServer() {
  const app = express();
  app.use("/admin-assets", createAdminAssetsRouter());
  app.use("/v2", (_req, res) => res.redirect("/ceea-poznan-admin/pulpit"));

  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

test("serves allowlisted admin CSS and JS assets", async () => {
  const srv = await startTestServer();
  try {
    const allowedAssets = [
      "/admin-assets/core/design/base.css",
      "/admin-assets/shared/styles/app.css",
      "/admin-assets/shared/styles/modules.css",
      "/admin-assets/shared/styles/command-center-pages.css",
      "/admin-assets/features/home/styles/command-center.css",
      "/admin-assets/shared/scripts/app.js",
      "/admin-assets/shared/scripts/image-field.js",
      "/admin-assets/features/home/scripts/command-center.js",
    ];

    for (const assetPath of allowedAssets) {
      const res = await fetch(`${srv.baseUrl}${assetPath}`, { redirect: "manual" });
      assert.equal(res.status, 200, `expected 200 for ${assetPath}`);
      const body = await res.text();
      assert.ok(body.length > 0, `expected non-empty body for ${assetPath}`);
    }
  } finally {
    await srv.close();
  }
});

test("blocks backend source, EJS templates, dotfiles, data modules, and traversal without falling through", async () => {
  const srv = await startTestServer();
  try {
    const blockedPaths = [
      "/admin-assets/server/router.js",
      "/admin-assets/server/root-router.js",
      "/admin-assets/server/assets.js",
      "/admin-assets/server/modules/payments.js",
      "/admin-assets/features/invoices/views/pending.ejs",
      "/admin-assets/features/home/views/command-center.ejs",
      "/admin-assets/shell/layouts/root.ejs",
      "/admin-assets/.DS_Store",
      "/admin-assets/server/.DS_Store",
      "/admin-assets/shared/styles/%2e%2e/%2e%2e/server/router.js",
    ];

    for (const blockedPath of blockedPaths) {
      const res = await fetch(`${srv.baseUrl}${blockedPath}`, { redirect: "manual" });
      assert.equal(res.status, 404, `expected 404 for ${blockedPath}, got ${res.status}`);
    }
  } finally {
    await srv.close();
  }
});
