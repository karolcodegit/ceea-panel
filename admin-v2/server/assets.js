const path = require("path");
const express = require("express");

const ROOT = path.join(__dirname, "..");

const PUBLIC_ASSET_DIRS = [
  "core/design",
  "shared/styles",
  "shared/scripts",
  "features/home/styles",
  "features/home/scripts",
];

const ALLOWED_EXTENSIONS = new Set([
  ".css",
  ".js",
  ".svg",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".ico",
  ".woff",
  ".woff2",
]);

function createAdminV2AssetsRouter() {
  const router = express.Router();

  router.use((req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      return res.status(404).end();
    }
    const ext = path.extname(req.path || "").toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      return res.status(404).end();
    }
    return next();
  });

  const staticOpts = {
    dotfiles: "ignore",
    index: false,
    redirect: false,
  };

  for (const relDir of PUBLIC_ASSET_DIRS) {
    router.use(`/${relDir}`, express.static(path.join(ROOT, relDir), staticOpts));
  }

  // Terminate unmatched paths so requests never fall through to /v2 redirects.
  router.use((_req, res) => res.status(404).end());

  return router;
}

module.exports = {
  PUBLIC_ASSET_DIRS,
  ALLOWED_EXTENSIONS,
  createAdminV2AssetsRouter,
};
