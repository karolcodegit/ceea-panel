(function () {
  var overlay = document.getElementById("v2CommandOverlay");
  var palette = document.getElementById("v2CommandPalette");
  var input = document.getElementById("v2CommandInput");
  var list = document.getElementById("v2CommandList");
  var openers = document.querySelectorAll("[data-v2-open-command]");
  var items = [];
  var active = 0;
  var last = null;

  function visible() {
    if (!list) return [];
    return Array.prototype.filter.call(
      list.querySelectorAll("[data-v2-command-item]"),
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
    list.querySelectorAll("[data-v2-command-item]").forEach(function (el) {
      el.hidden = Boolean(q && (el.getAttribute("data-v2-search") || "").toLowerCase().indexOf(q) === -1);
    });
    var empty = document.getElementById("v2CommandEmpty");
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
    document.body.classList.add("v2-command-open");
    input.value = "";
    filter("");
    input.focus();
  }

  function close() {
    if (!overlay || !palette) return;
    overlay.classList.remove("is-open");
    palette.classList.remove("is-open");
    palette.setAttribute("aria-hidden", "true");
    document.body.classList.remove("v2-command-open");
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
  var themeSelect = document.querySelector("[data-v2-theme-select]");
  function applyTheme(theme) {
    var dark = theme === "dark" || (theme === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);
    document.documentElement.classList.toggle("v2-dark", dark);
    document.documentElement.classList.toggle("dark", dark);
    document.documentElement.setAttribute("data-v2-theme", theme);
  }
  if (themeSelect) {
    var savedTheme = localStorage.getItem("ceea-theme") || "system";
    themeSelect.value = savedTheme;
    themeSelect.addEventListener("change", function () {
      localStorage.setItem("ceea-theme", themeSelect.value);
      applyTheme(themeSelect.value);
    });
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", function () {
      if ((localStorage.getItem("ceea-theme") || "system") === "system") applyTheme("system");
    });
  }

  // Menu konta.
  var userWrap = document.getElementById("v2UserMenu");
  var userButton = userWrap && userWrap.querySelector("[data-v2-user-button]");
  var userDropdown = userWrap && userWrap.querySelector("[data-v2-user-dropdown]");
  function closeUser() {
    if (!userDropdown || !userButton) return;
    userDropdown.hidden = true;
    userButton.setAttribute("aria-expanded", "false");
  }
  if (userButton && userDropdown) {
    userButton.addEventListener("click", function (e) {
      e.stopPropagation();
      var willOpen = userDropdown.hidden;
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
  var drawer = document.querySelector("[data-v2-drawer]");
  var drawerBackdrop = document.querySelector("[data-v2-drawer-backdrop]");
  var drawerOpeners = document.querySelectorAll("[data-v2-drawer-open]");
  var drawerCloser = document.querySelector("[data-v2-drawer-close]");
  function closeDrawer() {
    if (!drawer || !drawerBackdrop) return;
    drawer.classList.remove("is-open");
    drawer.setAttribute("aria-hidden", "true");
    drawerBackdrop.hidden = true;
    document.body.classList.remove("v2-drawer-open");
  }
  function openDrawer() {
    if (!drawer || !drawerBackdrop) return;
    drawer.classList.add("is-open");
    drawer.setAttribute("aria-hidden", "false");
    drawerBackdrop.hidden = false;
    document.body.classList.add("v2-drawer-open");
    if (drawerCloser) drawerCloser.focus();
  }
  drawerOpeners.forEach(function (button) { button.addEventListener("click", openDrawer); });
  if (drawerCloser) drawerCloser.addEventListener("click", closeDrawer);
  if (drawerBackdrop) drawerBackdrop.addEventListener("click", closeDrawer);
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") closeDrawer();
  });

  // Zwijanie nawigacji desktopowej.
  var collapseButtons = document.querySelectorAll("[data-v2-nav-collapse]");
  collapseButtons.forEach(function (button) {
    button.setAttribute("aria-expanded", String(!document.documentElement.classList.contains("v2-nav-collapsed")));
    button.addEventListener("click", function () {
      var collapsed = document.documentElement.classList.toggle("v2-nav-collapsed");
      localStorage.setItem("v2NavCollapsed", collapsed ? "1" : "0");
      collapseButtons.forEach(function (item) {
        item.setAttribute("aria-expanded", String(!collapsed));
      });
    });
  });

  // Sekcja zasobów zewnętrznych.
  var resourceToggles = document.querySelectorAll("[data-v2-resources-toggle]");
  resourceToggles.forEach(function (button) {
    button.setAttribute("aria-expanded", String(document.documentElement.classList.contains("v2-resources-open")));
    button.addEventListener("click", function () {
      var open = document.documentElement.classList.toggle("v2-resources-open");
      localStorage.setItem("v2ResourcesOpen", open ? "1" : "0");
      resourceToggles.forEach(function (item) {
        item.setAttribute("aria-expanded", String(open));
      });
    });
  });
})();
