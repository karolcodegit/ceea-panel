(function () {
  var overlay = document.getElementById("admCommandOverlay");
  var palette = document.getElementById("admCommandPalette");
  var input = document.getElementById("admCommandInput");
  var list = document.getElementById("admCommandList");
  var openers = document.querySelectorAll("[data-adm-open-command]");
  var items = [];
  var active = 0;
  var last = null;

  function visible() {
    if (!list) return [];
    return Array.prototype.filter.call(
      list.querySelectorAll("[data-adm-command-item]"),
      function (el) { return !el.hidden; }
    );
  }

  function paint() {
    items = visible();
    items.forEach(function (el, i) {
      el.classList.toggle("is-active", i === active);
    });
    if (items[active]) items[active].scrollIntoView({ block: "nearest" });
  }

  function filter(q) {
    q = (q || "").trim().toLowerCase();
    if (!list) return;
    list.querySelectorAll("[data-adm-command-item]").forEach(function (el) {
      el.hidden = Boolean(q && (el.getAttribute("data-adm-search") || "").toLowerCase().indexOf(q) === -1);
    });
    var empty = document.getElementById("admCommandEmpty");
    active = 0;
    paint();
    if (empty) empty.hidden = items.length > 0;
  }

  function open() {
    if (!overlay || !palette || !input) return;
    last = document.activeElement;
    overlay.classList.add("is-open");
    palette.classList.add("is-open");
    palette.setAttribute("aria-hidden", "false");
    document.body.classList.add("adm-command-open");
    input.value = "";
    filter("");
    input.focus();
  }

  function close() {
    if (!overlay || !palette) return;
    overlay.classList.remove("is-open");
    palette.classList.remove("is-open");
    palette.setAttribute("aria-hidden", "true");
    document.body.classList.remove("adm-command-open");
    if (last && last.focus) last.focus();
  }

  function isOpen() { return palette && palette.classList.contains("is-open"); }
  openers.forEach(function (btn) {
    btn.addEventListener("click", function (e) {
      e.preventDefault();
      isOpen() ? close() : open();
    });
  });
  if (overlay) overlay.addEventListener("click", close);
  if (input) input.addEventListener("input", function () { filter(input.value); });
  document.addEventListener("keydown", function (e) {
    if ((e.metaKey || e.ctrlKey) && (e.key === "k" || e.key === "K")) {
      e.preventDefault();
      isOpen() ? close() : open();
      return;
    }
    if (!isOpen()) return;
    if (e.key === "Escape") { e.preventDefault(); close(); }
    else if (e.key === "ArrowDown") { e.preventDefault(); active = (active + 1) % (items.length || 1); paint(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); active = (active - 1 + items.length) % (items.length || 1); paint(); }
    else if (e.key === "Enter" && items[active]) { e.preventDefault(); location.href = items[active].href; }
  });

  // Motyw: wspólny klucz z pozostałą częścią panelu.
  var themeWrap = document.getElementById("admThemeMenu");
  var themeButton = themeWrap && themeWrap.querySelector("[data-adm-theme-button]");
  var themeDropdown = themeWrap && themeWrap.querySelector("[data-adm-theme-dropdown]");
  var themeOptions = themeDropdown
    ? Array.prototype.slice.call(themeDropdown.querySelectorAll("[data-adm-theme-option]"))
    : [];
  var themeLabels = { light: "Jasny", dark: "Ciemny", system: "System" };

  function normalizeTheme(theme) {
    return theme === "light" || theme === "dark" || theme === "system" ? theme : "system";
  }

  function applyTheme(theme, emit) {
    var mode = normalizeTheme(theme);
    var dark = mode === "dark" || (mode === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
    document.documentElement.classList.toggle("adm-dark", dark);
    document.documentElement.classList.toggle("dark", dark);
    document.documentElement.setAttribute("data-adm-theme", mode);
    themeOptions.forEach(function (opt) {
      opt.setAttribute("aria-checked", String(opt.getAttribute("data-adm-theme-option") === mode));
    });
    if (themeButton) {
      var label = themeLabels[mode] || themeLabels.system;
      themeButton.setAttribute("aria-label", "Motyw interfejsu: " + label);
      themeButton.setAttribute("title", "Motyw: " + label);
    }
    if (emit) {
      document.dispatchEvent(new CustomEvent("adm:theme-change", { detail: { theme: mode, dark: dark } }));
    }
  }

  function closeTheme(restoreFocus) {
    if (!themeDropdown || !themeButton || themeDropdown.hidden) return;
    themeDropdown.hidden = true;
    themeButton.setAttribute("aria-expanded", "false");
    if (restoreFocus) themeButton.focus();
  }

  function openTheme(focusTarget) {
    if (!themeDropdown || !themeButton) return;
    closeUser();
    themeDropdown.hidden = false;
    themeButton.setAttribute("aria-expanded", "true");
    if (focusTarget === "last" && themeOptions.length) {
      themeOptions[themeOptions.length - 1].focus();
    } else if (focusTarget === "active" || focusTarget === "first") {
      var activeOpt = themeOptions.find(function (opt) { return opt.getAttribute("aria-checked") === "true"; });
      (focusTarget === "active" && activeOpt ? activeOpt : themeOptions[0]).focus();
    }
  }

  // Menu konta.
  var userWrap = document.getElementById("admUserMenu");
  var userButton = userWrap && userWrap.querySelector("[data-adm-user-button]");
  var userDropdown = userWrap && userWrap.querySelector("[data-adm-user-dropdown]");
  function closeUser() {
    if (!userDropdown || !userButton) return;
    userDropdown.hidden = true;
    userButton.setAttribute("aria-expanded", "false");
  }

  if (themeButton && themeDropdown) {
    var savedTheme = normalizeTheme(localStorage.getItem("ceea-theme"));
    applyTheme(savedTheme, false);

    themeButton.addEventListener("click", function (e) {
      e.stopPropagation();
      if (themeDropdown.hidden) {
        openTheme(e.detail === 0 ? "active" : null);
      } else {
        closeTheme(false);
      }
    });

    themeButton.addEventListener("keydown", function (e) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        openTheme("active");
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        openTheme("last");
      }
    });

    themeDropdown.addEventListener("keydown", function (e) {
      if (!themeOptions.length) return;
      var idx = themeOptions.indexOf(document.activeElement);
      if (e.key === "ArrowDown") {
        e.preventDefault();
        themeOptions[(idx + 1 + themeOptions.length) % themeOptions.length].focus();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        themeOptions[(idx - 1 + themeOptions.length) % themeOptions.length].focus();
      } else if (e.key === "Home") {
        e.preventDefault();
        themeOptions[0].focus();
      } else if (e.key === "End") {
        e.preventDefault();
        themeOptions[themeOptions.length - 1].focus();
      } else if (e.key === "Escape") {
        e.preventDefault();
        closeTheme(true);
      } else if (e.key === "Tab") {
        closeTheme(false);
      }
    });

    themeOptions.forEach(function (opt) {
      opt.addEventListener("click", function () {
        var value = normalizeTheme(opt.getAttribute("data-adm-theme-option"));
        localStorage.setItem("ceea-theme", value);
        applyTheme(value, true);
        closeTheme(true);
      });
    });

    document.addEventListener("click", function (e) {
      if (!themeWrap.contains(e.target)) closeTheme(false);
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && !themeDropdown.hidden) closeTheme(true);
    });
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", function () {
      if (normalizeTheme(localStorage.getItem("ceea-theme")) === "system") {
        applyTheme("system", true);
      }
    });
  }

  if (userButton && userDropdown) {
    userButton.addEventListener("click", function (e) {
      e.stopPropagation();
      var willOpen = userDropdown.hidden;
      if (willOpen) closeTheme(false);
      userDropdown.hidden = !willOpen;
      userButton.setAttribute("aria-expanded", String(willOpen));
    });
    document.addEventListener("click", function (e) {
      if (!userWrap.contains(e.target)) closeUser();
    });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape") closeUser();
    });
  }

  // Pełne menu mobilne.
  var drawer = document.querySelector("[data-adm-drawer]");
  var drawerBackdrop = document.querySelector("[data-adm-drawer-backdrop]");
  var drawerOpeners = document.querySelectorAll("[data-adm-drawer-open]");
  var drawerCloser = document.querySelector("[data-adm-drawer-close]");
  function closeDrawer() {
    if (!drawer || !drawerBackdrop) return;
    drawer.classList.remove("is-open");
    drawer.setAttribute("aria-hidden", "true");
    drawerBackdrop.hidden = true;
    document.body.classList.remove("adm-drawer-open");
  }
  function openDrawer() {
    if (!drawer || !drawerBackdrop) return;
    drawer.classList.add("is-open");
    drawer.setAttribute("aria-hidden", "false");
    drawerBackdrop.hidden = false;
    document.body.classList.add("adm-drawer-open");
    if (drawerCloser) drawerCloser.focus();
  }
  drawerOpeners.forEach(function (button) { button.addEventListener("click", openDrawer); });
  if (drawerCloser) drawerCloser.addEventListener("click", closeDrawer);
  if (drawerBackdrop) drawerBackdrop.addEventListener("click", closeDrawer);
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") closeDrawer();
  });

  // Zwijanie nawigacji desktopowej.
  var collapseButtons = document.querySelectorAll("[data-adm-nav-collapse]");
  collapseButtons.forEach(function (button) {
    button.setAttribute("aria-expanded", String(!document.documentElement.classList.contains("adm-nav-collapsed")));
    button.addEventListener("click", function () {
      var collapsed = document.documentElement.classList.toggle("adm-nav-collapsed");
      localStorage.setItem("admNavCollapsed", collapsed ? "1" : "0");
      collapseButtons.forEach(function (item) {
        item.setAttribute("aria-expanded", String(!collapsed));
      });
    });
  });

  // Sekcja zasobów zewnętrznych.
  var resourceToggles = document.querySelectorAll("[data-adm-resources-toggle]");
  resourceToggles.forEach(function (button) {
    button.setAttribute("aria-expanded", String(document.documentElement.classList.contains("adm-resources-open")));
    button.addEventListener("click", function () {
      var open = document.documentElement.classList.toggle("adm-resources-open");
      localStorage.setItem("admResourcesOpen", open ? "1" : "0");
      resourceToggles.forEach(function (item) {
        item.setAttribute("aria-expanded", String(open));
      });
    });
  });
  // Delegated confirmation prompt for forms with data-confirm (avoids inline JS string interpolation).
  document.addEventListener("submit", function (e) {
    var form = e.target;
    if (!form || typeof form.getAttribute !== "function") return;
    var msg = form.getAttribute("data-confirm");
    if (msg && !window.confirm(msg)) {
      e.preventDefault();
    }
  });
})();
