(function () {
  var config = window.ADMIN_CLOUDINARY || {};
  var widgetPromise = null;

  function loadWidget() {
    if (window.cloudinary) return Promise.resolve(window.cloudinary);
    if (widgetPromise) return widgetPromise;
    widgetPromise = new Promise(function (resolve, reject) {
      var existing = document.querySelector('script[src*="widget.cloudinary.com"]');
      if (existing) {
        existing.addEventListener("load", function () { resolve(window.cloudinary); });
        existing.addEventListener("error", reject);
        if (window.cloudinary) resolve(window.cloudinary);
        return;
      }
      var script = document.createElement("script");
      script.src = "https://widget.cloudinary.com/v2.0/global/all.js";
      script.onload = function () { resolve(window.cloudinary); };
      script.onerror = reject;
      document.head.appendChild(script);
    });
    return widgetPromise;
  }

  function fieldInput(field) {
    return field.querySelector("[data-adm-image-input]");
  }

  function refreshField(field) {
    var input = fieldInput(field);
    if (!input) return;
    var url = (input.value || "").trim();
    var thumb = field.querySelector("[data-adm-image-thumb]");
    var status = field.querySelector("[data-adm-image-status]");
    var uploadBtn = field.querySelector("[data-adm-image-upload]");
    var replaceBtn = field.querySelector("[data-adm-image-replace]");
    var removeBtn = field.querySelector("[data-adm-image-remove]");
    var emptyLabel = field.getAttribute("data-empty") || "Brak zdjęcia";
    var filledLabel = field.getAttribute("data-filled") || "Zdjęcie ustawione";
    var fit = field.getAttribute("data-fit") || "cover";

    if (thumb) {
      thumb.replaceChildren();
      if (url) {
        var img = document.createElement("img");
        img.src = url;
        img.alt = "Podgląd";
        if (fit === "contain") img.style.objectFit = "contain";
        img.addEventListener("error", function () {
          thumb.replaceChildren();
          var fallback = document.createElement("span");
          fallback.className = "adm-image-field-empty";
          fallback.textContent = "Nie udało się wczytać";
          thumb.appendChild(fallback);
        });
        thumb.appendChild(img);
      } else {
        var empty = document.createElement("span");
        empty.className = "adm-image-field-empty";
        empty.textContent = emptyLabel;
        thumb.appendChild(empty);
      }
    }

    if (uploadBtn) uploadBtn.hidden = !!url;
    if (replaceBtn) replaceBtn.hidden = !url;
    if (removeBtn) removeBtn.hidden = !url;
    if (status) status.textContent = url ? filledLabel : emptyLabel;
  }

  function setFieldValue(field, url) {
    var input = fieldInput(field);
    if (!input) return;
    input.value = url || "";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    refreshField(field);
  }

  function openUploader(field) {
    if (!config.cloudName || !config.uploadPreset) {
      alert("Widget Cloudinary niedostępny (brak cloudName/uploadPreset w env).");
      return;
    }
    loadWidget()
      .then(function (cloudinary) {
        if (!cloudinary) {
          alert("Widget Cloudinary nie załadował się.");
          return;
        }
        cloudinary.createUploadWidget(
          {
            cloudName: config.cloudName,
            uploadPreset: config.uploadPreset,
            folder: field.getAttribute("data-folder") || "ceea",
            sources: ["local", "url", "camera"],
            multiple: false,
            maxFileSize: 5000000,
            clientAllowedFormats: ["jpg", "jpeg", "png", "webp"],
            showPoweredBy: false,
          },
          function (error, result) {
            if (error || !result || result.event !== "success") return;
            setFieldValue(field, result.info.secure_url);
            var status = field.querySelector("[data-adm-image-status]");
            if (status) status.textContent = "Wgrano: " + (result.info.original_filename || "zdjęcie");
          }
        ).open();
      })
      .catch(function () {
        alert("Widget Cloudinary nie załadował się.");
      });
  }

  function bindField(field) {
    if (field.getAttribute("data-adm-image-bound") === "1") return;
    field.setAttribute("data-adm-image-bound", "1");
    var input = fieldInput(field);
    var uploadBtn = field.querySelector("[data-adm-image-upload]");
    var replaceBtn = field.querySelector("[data-adm-image-replace]");
    var removeBtn = field.querySelector("[data-adm-image-remove]");

    if (input) input.addEventListener("input", function () { refreshField(field); });
    if (uploadBtn) uploadBtn.addEventListener("click", function () { openUploader(field); });
    if (replaceBtn) replaceBtn.addEventListener("click", function () { openUploader(field); });
    if (removeBtn) {
      removeBtn.addEventListener("click", function () {
        var label = field.getAttribute("data-remove") || "Usuń zdjęcie";
        if (!confirm(label + "? Plik zostanie w Cloudinary — skasuj go ręcznie w Media Library, jeśli jest niepotrzebny.")) return;
        setFieldValue(field, "");
      });
    }

    var form = field.closest("form");
    if (form && form.getAttribute("data-adm-image-reset") !== "1") {
      form.setAttribute("data-adm-image-reset", "1");
      form.addEventListener("reset", function () {
        setTimeout(function () {
          form.querySelectorAll("[data-adm-image-field]").forEach(refreshField);
        }, 0);
      });
    }

    refreshField(field);
  }

  function init(root) {
    (root || document).querySelectorAll("[data-adm-image-field]").forEach(bindField);
  }

  window.adminRefreshImageFields = function (root) {
    (root || document).querySelectorAll("[data-adm-image-field]").forEach(refreshField);
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () { init(document); });
  } else {
    init(document);
  }
})();
