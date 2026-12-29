const crypto = require("crypto");
const { superOnly } = require("../../../middleware/auth");

const CLOUD = process.env.CLOUDINARY_CLOUD_NAME;
const PRESET = process.env.CLOUDINARY_UPLOAD_PRESET;
const API_KEY = process.env.CLOUDINARY_API_KEY;
const API_SECRET = process.env.CLOUDINARY_API_SECRET;
const ALLOWED_PREFIXES = ["books", "courses", "sponsors", "ceea-materialy", "ceea"];
const CLOUDINARY_TIMEOUT_MS = Number(process.env.CLOUDINARY_TIMEOUT_MS || 10000);
const SAFE_MEDIA_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9/_.-]{0,254}$/;

function isSafeCloudinaryPath(value) {
  if (typeof value !== "string") return false;
  const clean = value.trim();
  if (!clean || !SAFE_MEDIA_ID_RE.test(clean)) return false;
  if (clean.includes("..") || clean.includes("//") || clean.includes("\\") || clean.endsWith("/")) {
    return false;
  }
  const segments = clean.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) return false;
  return ALLOWED_PREFIXES.some((prefix) => clean === prefix || clean.startsWith(prefix + "/"));
}

module.exports = function registerMediaRoutes(router, { renderStage }) {
  const view = (name) => `features/media/views/${name}`;
  router.get("/media", (req, res) => {
    renderStage(req, res, {
      active: "media",
      pageTitle: "Media",
      stagePartial: view("stage"),
      extras: {
        cloudName: CLOUD || "",
        uploadPreset: PRESET || "",
        hasAdminApi: !!(API_KEY && API_SECRET),
        folders: [
          { id: "", name: "Wszystkie" },
          { id: "books", name: "Książki" },
          { id: "courses", name: "Kursy" },
          { id: "sponsors", name: "Sponsorzy" },
          { id: "ceea-materialy", name: "Materiały" },
        ],
        query: req.query,
        modulePrefix: res.locals.adminModulePrefix ?? "",
      },
    });
  });

  router.get("/api/media", async (req, res) => {
    try {
      if (!CLOUD || !API_KEY || !API_SECRET) {
        return res.status(500).json({ error: "Brak CLOUDINARY_API_KEY / CLOUDINARY_API_SECRET w env panelu." });
      }
      const rawFolder = String(req.query.folder || "").replace(/\/+$/, "");
      if (rawFolder && !isSafeCloudinaryPath(rawFolder)) {
        return res.status(400).json({ error: "Nieprawidłowy folder." });
      }
      const max = Math.min(Number(req.query.max) || 50, 100);
      let url = `https://api.cloudinary.com/v1_1/${CLOUD}/resources/image/upload?max_results=${max}&type=upload`;
      if (rawFolder) url += `&prefix=${encodeURIComponent(rawFolder)}`;
      if (req.query.next_cursor) url += `&next_cursor=${encodeURIComponent(req.query.next_cursor)}`;
      const response = await fetch(url, {
        headers: { Authorization: "Basic " + Buffer.from(`${API_KEY}:${API_SECRET}`).toString("base64") },
        signal: AbortSignal.timeout(CLOUDINARY_TIMEOUT_MS),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) return res.status(response.status).json({ error: data.error?.message || "Cloudinary Admin API error" });
      const resources = (data.resources || [])
        .filter((item) => ALLOWED_PREFIXES.some((prefix) => item.public_id === prefix || item.public_id.startsWith(prefix + "/")))
        .map((item) => ({
          public_id: item.public_id,
          url: item.secure_url,
          thumb: item.secure_url.replace("/upload/", "/upload/w_400,h_300,c_fit/"),
          bytes: item.bytes,
          width: item.width,
          height: item.height,
          created_at: item.created_at,
          folder: item.folder || "",
        }));
      res.json({ resources, next_cursor: data.next_cursor || null });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  router.post("/api/media/usun", async (req, res) => {
    try {
      if (!CLOUD || !API_KEY || !API_SECRET) return res.status(500).json({ error: "Brak kluczy Admin API w env." });
      const publicId = String(req.body.public_id || "").trim();
      if (!isSafeCloudinaryPath(publicId)) {
        return res.status(400).json({ error: "Nieprawidłowy public_id." });
      }
      const timestamp = Math.round(Date.now() / 1000);
      const signature = crypto.createHash("sha1").update(`public_id=${publicId}&timestamp=${timestamp}${API_SECRET}`).digest("hex");
      const body = new URLSearchParams({ public_id: publicId, timestamp: String(timestamp), api_key: API_KEY, signature });
      const response = await fetch(`https://api.cloudinary.com/v1_1/${CLOUD}/image/destroy`, {
        method: "POST",
        body,
        signal: AbortSignal.timeout(CLOUDINARY_TIMEOUT_MS),
      });
      const data = await response.json().catch(() => ({}));
      if (data.result !== "ok") return res.status(500).json({ error: data.error?.message || "Nie udało się usunąć" });
      res.json({ ok: true });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  router.get("/api/media/sign", superOnly, async (req, res) => {
    try {
      const username = process.env.CLOUDINARY_ML_USER;
      if (!CLOUD || !API_KEY || !API_SECRET || !username) {
        return res.status(500).json({ error: "Brak CLOUDINARY_ML_USER lub kluczy w env." });
      }
      const timestamp = Math.round(Date.now() / 1000);
      const signature = crypto.createHash("sha1").update(`cloud_name=${CLOUD}&timestamp=${timestamp}&username=${username}${API_SECRET}`).digest("hex");
      res.json({ cloudName: CLOUD, apiKey: API_KEY, username, timestamp, signature });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  router.get("/api/media/test", superOnly, async (req, res) => {
    const checks = { cloudName: !!CLOUD, uploadPreset: !!PRESET, apiKey: !!API_KEY, apiSecret: !!API_SECRET, adminApi: false };
    let message = "";
    try {
      if (CLOUD && API_KEY && API_SECRET) {
        const response = await fetch(`https://api.cloudinary.com/v1_1/${CLOUD}/usage`, {
          headers: { Authorization: "Basic " + Buffer.from(`${API_KEY}:${API_SECRET}`).toString("base64") },
          signal: AbortSignal.timeout(CLOUDINARY_TIMEOUT_MS),
        });
        checks.adminApi = response.ok;
        if (!response.ok) {
          const data = await response.json().catch(() => ({}));
          message = data.error?.message || `HTTP ${response.status}`;
        }
      }
    } catch (error) {
      message = error.message;
    }
    res.json({ ok: checks.cloudName && checks.uploadPreset && checks.adminApi, checks, message });
  });
};
module.exports.isSafeCloudinaryPath = isSafeCloudinaryPath;
