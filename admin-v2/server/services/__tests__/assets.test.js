const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const express = require("express");
const { createAdminV2AssetsRouter } = require("../../assets");

function startTestServer() {
  const app = express();
  app.use("/v2/assets", createAdminV2AssetsRouter());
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

test("serves allowlisted admin-v2 CSS and JS assets", async () => {
  const srv = await startTestServer();
  try {
    const allowedAssets = [
      "/v2/assets/core/design/base.css",
      "/v2/assets/shared/styles/app.css",
      "/v2/assets/shared/styles/modules.css",
      "/v2/assets/shared/styles/command-center-pages.css",
      "/v2/assets/features/home/styles/command-center.css",
      "/v2/assets/shared/scripts/app.js",
      "/v2/assets/shared/scripts/image-field.js",
      "/v2/assets/features/home/scripts/command-center.js",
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
      "/v2/assets/server/router.js",
      "/v2/assets/server/assets.js",
      "/v2/assets/server/modules/payments.js",
      "/v2/assets/features/invoices/views/pending.ejs",
      "/v2/assets/shell/layouts/root.ejs",
      "/v2/assets/.DS_Store",
      "/v2/assets/server/.DS_Store",
      "/v2/assets/core/data/placeholders.js",
      "/v2/assets/features/payments/data/pilot-queue.js",
      "/v2/assets/shared/styles/%2e%2e/%2e%2e/server/router.js",
    ];

    for (const blockedPath of blockedPaths) {
      const res = await fetch(`${srv.baseUrl}${blockedPath}`, { redirect: "manual" });
      assert.equal(res.status, 404, `expected 404 for ${blockedPath}, got ${res.status}`);
    }
  } finally {
    await srv.close();
  }
});
