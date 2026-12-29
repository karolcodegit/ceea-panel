(function () {
  var reducedMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  /* ---------- 1. Smooth Number Entrance ---------- */
  function formatMoneyPl(val) {
    return new Intl.NumberFormat("pl-PL", {
      style: "currency",
      currency: "PLN",
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(val);
  }

  function animateCounters() {
    var intNodes = document.querySelectorAll("[data-cc-count]");
    var moneyNodes = document.querySelectorAll("[data-cc-money]");

    if (reducedMotion) {
      intNodes.forEach(function (el) {
        el.textContent = String(Number(el.getAttribute("data-cc-count")) || 0);
      });
      moneyNodes.forEach(function (el) {
        el.textContent = formatMoneyPl(Number(el.getAttribute("data-cc-money")) || 0);
      });
      return;
    }

    var duration = 680;
    intNodes.forEach(function (el, idx) {
      var target = Number(el.getAttribute("data-cc-count")) || 0;
      if (target === 0) {
        el.textContent = "0";
        return;
      }
      var start = null;
      var delay = Math.min(idx * 30, 240);
      function tick(ts) {
        if (!start) start = ts;
        var elapsed = ts - start - delay;
        if (elapsed < 0) {
          requestAnimationFrame(tick);
          return;
        }
        var p = Math.min(1, elapsed / duration);
        var eased = 1 - Math.pow(1 - p, 3);
        el.textContent = String(Math.round(target * eased));
        if (p < 1) requestAnimationFrame(tick);
      }
      requestAnimationFrame(tick);
    });

    moneyNodes.forEach(function (el) {
      var target = Number(el.getAttribute("data-cc-money")) || 0;
      if (target === 0) {
        el.textContent = formatMoneyPl(0);
        return;
      }
      var start = null;
      function tick(ts) {
        if (!start) start = ts;
        var p = Math.min(1, (ts - start) / 760);
        var eased = 1 - Math.pow(1 - p, 3);
        el.textContent = formatMoneyPl(target * eased);
        if (p < 1) requestAnimationFrame(tick);
      }
      requestAnimationFrame(tick);
    });
  }

  /* ---------- 2. Progress Bar Entrance ---------- */
  function animateProgressBars() {
    var fills = document.querySelectorAll("[data-cc-progress]");
    fills.forEach(function (el) {
      if (reducedMotion) {
        el.classList.add("is-ready");
      } else {
        requestAnimationFrame(function () {
          requestAnimationFrame(function () {
            el.classList.add("is-ready");
          });
        });
      }
    });
  }

  /* ---------- 3. Lightweight Smooth Monotone SVG Area Chart ---------- */
  function buildMonotonePath(points) {
    if (!points.length) return "";
    if (points.length === 1) return "M " + points[0].x + " " + points[0].y;

    var n = points.length;
    var slopes = [];
    var i;
    for (i = 0; i < n - 1; i++) {
      var dx = points[i + 1].x - points[i].x;
      var dy = points[i + 1].y - points[i].y;
      slopes.push(dx === 0 ? 0 : dy / dx);
    }

    var tangents = [slopes[0]];
    for (i = 1; i < n - 1; i++) {
      if (slopes[i - 1] * slopes[i] <= 0) {
        tangents.push(0);
      } else {
        tangents.push((slopes[i - 1] + slopes[i]) / 2);
      }
    }
    tangents.push(slopes[n - 2]);

    // Fritsch-Carlson clamping so curve never overshoots below zero or peaks
    for (i = 0; i < n - 1; i++) {
      if (slopes[i] === 0) {
        tangents[i] = 0;
        tangents[i + 1] = 0;
      } else {
        var a = tangents[i] / slopes[i];
        var b = tangents[i + 1] / slopes[i];
        var h = Math.hypot(a, b);
        if (h > 3) {
          var t = 3 / h;
          tangents[i] = t * a * slopes[i];
          tangents[i + 1] = t * b * slopes[i];
        }
      }
    }

    var d = "M " + points[0].x.toFixed(2) + " " + points[0].y.toFixed(2);
    for (i = 0; i < n - 1; i++) {
      var segDx = (points[i + 1].x - points[i].x) / 3;
      var cp1x = points[i].x + segDx;
      var cp1y = points[i].y + tangents[i] * segDx;
      var cp2x = points[i + 1].x - segDx;
      var cp2y = points[i + 1].y - tangents[i + 1] * segDx;
      d +=
        " C " +
        cp1x.toFixed(2) + " " + cp1y.toFixed(2) + ", " +
        cp2x.toFixed(2) + " " + cp2y.toFixed(2) + ", " +
        points[i + 1].x.toFixed(2) + " " + points[i + 1].y.toFixed(2);
    }
    return d;
  }

  function svgEl(tag, attrs) {
    var el = document.createElementNS("http://www.w3.org/2000/svg", tag);
    Object.keys(attrs || {}).forEach(function (k) {
      el.setAttribute(k, String(attrs[k]));
    });
    return el;
  }

  function renderVisitsChart(animate) {
    var stage = document.querySelector("[data-cc-visits-chart]");
    if (!stage) return;
    var svg = stage.querySelector(".cc-chart-svg");
    var tooltip = stage.querySelector(".cc-chart-tooltip");
    if (!svg) return;

    var raw = stage.getAttribute("data-series") || "[]";
    var data = [];
    try {
      data = JSON.parse(raw);
    } catch (e) {
      return;
    }
    if (!data.length) return;

    var rect = stage.getBoundingClientRect();
    var width = Math.max(300, Math.round(rect.width || 680));
    var height = Math.max(165, Math.round(rect.height || 215));
    svg.setAttribute("viewBox", "0 0 " + width + " " + height);
    svg.removeAttribute("preserveAspectRatio");

    while (svg.firstChild) svg.removeChild(svg.firstChild);

    var padLeft = 34;
    var padRight = 14;
    var padTop = 18;
    var padBottom = 26;
    var plotW = width - padLeft - padRight;
    var plotH = height - padTop - padBottom;

    var maxVal = Math.max.apply(null, [4].concat(data.map(function (d) { return Number(d.count) || 0; })));
    var niceMax = Math.ceil(maxVal / 5) * 5;
    if (niceMax < 4) niceMax = 4;

    var peakIndex = -1;
    var peakValue = 0;
    data.forEach(function (d, idx) {
      if (d.count > peakValue) {
        peakValue = d.count;
        peakIndex = idx;
      }
    });

    // Defs: subtle vertical gradient fill from CSS tokens
    var styles = getComputedStyle(document.documentElement);
    var fillTop = styles.getPropertyValue("--cc-chart-fill-top").trim() || "rgba(99, 164, 235, 0.25)";
    var fillBottom = styles.getPropertyValue("--cc-chart-fill-bottom").trim() || "rgba(99, 164, 235, 0)";
    var defs = svgEl("defs");
    var grad = svgEl("linearGradient", { id: "ccVisitsGrad", x1: "0", y1: "0", x2: "0", y2: "1" });
    grad.appendChild(svgEl("stop", { offset: "0%", "stop-color": fillTop }));
    grad.appendChild(svgEl("stop", { offset: "100%", "stop-color": fillBottom }));
    defs.appendChild(grad);
    svg.appendChild(defs);

    // Minimal horizontal gridlines (3 levels + baseline)
    var steps = 3;
    for (var s = 0; s <= steps; s++) {
      var val = Math.round((niceMax / steps) * s);
      var y = padTop + plotH - (plotH * (val / niceMax));
      svg.appendChild(svgEl("line", {
        x1: padLeft,
        y1: y.toFixed(1),
        x2: width - padRight,
        y2: y.toFixed(1),
        class: "cc-chart-grid-line",
      }));
      var yLabel = svgEl("text", {
        x: padLeft - 8,
        y: (y + 3).toFixed(1),
        "text-anchor": "end",
        class: "cc-chart-axis-text",
      });
      yLabel.textContent = String(val);
      svg.appendChild(yLabel);
    }

    // Coordinates
    var stepX = data.length > 1 ? plotW / (data.length - 1) : plotW;
    var points = data.map(function (d, i) {
      var x = padLeft + i * stepX;
      var y = padTop + plotH - ((Number(d.count) || 0) / niceMax) * plotH;
      return { x: x, y: y, item: d, index: i };
    });

    // X-axis readable labels (adapt density to width and prevent end collision)
    var labelEvery = width < 420 ? 3 : 2;
    points.forEach(function (pt, idx) {
      var isFirst = idx === 0;
      var isLast = idx === points.length - 1;
      var farEnoughFromEnd = (points.length - 1 - idx) >= labelEvery;
      if (isFirst || isLast || (idx % labelEvery === 0 && farEnoughFromEnd)) {
        var xLabel = svgEl("text", {
          x: pt.x.toFixed(1),
          y: (height - 6).toFixed(1),
          "text-anchor": isFirst ? "start" : isLast ? "end" : "middle",
          class: "cc-chart-axis-text",
        });
        xLabel.textContent = pt.item.label;
        svg.appendChild(xLabel);
      }
    });

    var linePathD = buildMonotonePath(points);
    var baselineY = padTop + plotH;
    var areaPathD =
      linePathD +
      " L " + points[points.length - 1].x.toFixed(2) + " " + baselineY.toFixed(2) +
      " L " + points[0].x.toFixed(2) + " " + baselineY.toFixed(2) + " Z";

    var areaPath = svgEl("path", {
      d: areaPathD,
      fill: "url(#ccVisitsGrad)",
      class: "cc-chart-area",
    });
    svg.appendChild(areaPath);

    var linePath = svgEl("path", {
      d: linePathD,
      class: "cc-chart-line",
    });
    svg.appendChild(linePath);

    // Smooth path drawing animation
    if (animate && !reducedMotion && typeof linePath.getTotalLength === "function") {
      var len = linePath.getTotalLength();
      linePath.style.strokeDasharray = String(len);
      linePath.style.strokeDashoffset = String(len);
      linePath.getBoundingClientRect();
      linePath.style.transition = "stroke-dashoffset 0.95s cubic-bezier(0.22, 1, 0.36, 1)";
      linePath.style.strokeDashoffset = "0";
      setTimeout(function () {
        areaPath.classList.add("is-drawn");
      }, 160);
    } else {
      areaPath.classList.add("is-drawn");
    }

    // Hover crosshair + active marker
    var hoverLine = svgEl("line", {
      x1: padLeft,
      y1: padTop,
      x2: padLeft,
      y2: baselineY,
      class: "cc-chart-hover-line",
    });
    svg.appendChild(hoverLine);

    var activeDot = svgEl("circle", {
      cx: points[0].x,
      cy: points[0].y,
      r: 4.5,
      class: "cc-chart-point",
      opacity: "0",
    });

    // Subtle peak warm-amber indicator
    if (peakIndex >= 0 && peakValue > 0) {
      var peakPt = points[peakIndex];
      svg.appendChild(svgEl("circle", {
        cx: peakPt.x.toFixed(1),
        cy: peakPt.y.toFixed(1),
        r: 4.5,
        class: "cc-chart-point is-peak",
      }));
    }

    svg.appendChild(activeDot);

    // Hit zones for crisp pointer & keyboard hover
    var halfStep = stepX / 2;
    var ttDate = tooltip && tooltip.querySelector(".cc-tt-date");
    var ttVal = tooltip && tooltip.querySelector(".cc-tt-val");

    function showTip(pt) {
      hoverLine.setAttribute("x1", pt.x.toFixed(1));
      hoverLine.setAttribute("x2", pt.x.toFixed(1));
      hoverLine.classList.add("is-visible");
      activeDot.setAttribute("cx", pt.x.toFixed(1));
      activeDot.setAttribute("cy", pt.y.toFixed(1));
      activeDot.setAttribute("opacity", "1");
      if (tooltip && ttDate && ttVal) {
        ttDate.textContent = pt.item.fullDate;
        var count = pt.item.count;
        ttVal.textContent = count + " " + (count === 1 ? "odwiedzina" : (count >= 2 && count <= 4 ? "odwiedziny" : "odwiedzin"));
        var clampedX = Math.max(54, Math.min(width - 54, pt.x));
        tooltip.style.left = clampedX + "px";
        tooltip.style.top = Math.max(36, pt.y) + "px";
        tooltip.hidden = false;
      }
    }

    function hideTip() {
      hoverLine.classList.remove("is-visible");
      activeDot.setAttribute("opacity", "0");
      if (tooltip) tooltip.hidden = true;
    }

    points.forEach(function (pt, idx) {
      var xStart = idx === 0 ? padLeft : pt.x - halfStep;
      var xEnd = idx === points.length - 1 ? width - padRight : pt.x + halfStep;
      var hit = svgEl("rect", {
        x: Math.max(0, xStart).toFixed(1),
        y: padTop,
        width: Math.max(8, xEnd - xStart).toFixed(1),
        height: plotH,
        class: "cc-chart-hit",
      });
      hit.addEventListener("mouseenter", function () { showTip(pt); });
      hit.addEventListener("mousemove", function () { showTip(pt); });
      svg.appendChild(hit);
    });

    svg.addEventListener("mouseleave", hideTip);
  }

  /* ---------- 4. App-Style Navigation (Internal Same-Origin Links Only) ---------- */
  function normalizeNavHref(href) {
    if (!href) return null;
    var cleaned = String(href).replace(/[\u0000-\u001f\u007f]/g, "").trim();
    if (!cleaned || cleaned.charAt(0) === "#") return null;
    if (cleaned.charAt(0) === "/" && cleaned.charAt(1) !== "/" && cleaned.indexOf("\\") === -1) {
      return { url: cleaned, internal: true };
    }
    try {
      var parsed = new URL(cleaned, window.location.origin);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
      return {
        url: parsed.href,
        internal: parsed.origin === window.location.origin,
      };
    } catch (e) {
      return null;
    }
  }

  function isAppNavHref(href) {
    var info = normalizeNavHref(href);
    return Boolean(info && info.internal);
  }

  function upgradeLink(a) {
    if (!a || a.nodeType !== 1 || a.tagName !== "A") return;
    if (a.hasAttribute("download") || a.getAttribute("target") === "_blank") return;
    var href = a.getAttribute("href");
    var info = normalizeNavHref(href);
    // Keep native href for external/cross-origin links so admins always see the destination URL.
    if (!info || !info.internal) return;
    a.setAttribute("data-cc-href", info.url);
    a.removeAttribute("href");
    if (!a.hasAttribute("role")) a.setAttribute("role", "link");
    if (!a.hasAttribute("tabindex")) a.setAttribute("tabindex", "0");
  }

  function upgradeLinksIn(root) {
    if (!root || root.nodeType !== 1) return;
    if (root.tagName === "A") upgradeLink(root);
    var links = root.querySelectorAll ? root.querySelectorAll("a[href]") : [];
    for (var i = 0; i < links.length; i++) {
      upgradeLink(links[i]);
    }
  }

  function navigateAppLink(link, openInNewTab) {
    var raw = link.getAttribute("data-cc-href") || link.getAttribute("href");
    var info = normalizeNavHref(raw);
    if (!info) return;
    var targetBlank = openInNewTab || link.getAttribute("target") === "_blank";
    if (targetBlank) {
      window.open(info.url, "_blank", "noopener,noreferrer");
    } else {
      window.location.assign(info.url);
    }
  }

  function initAppLinks() {
    if (!document.documentElement.classList.contains("adm-cc-shell")) return;
    upgradeLinksIn(document.body);

    if (typeof MutationObserver === "function" && document.body) {
      var observer = new MutationObserver(function (mutations) {
        for (var i = 0; i < mutations.length; i++) {
          var added = mutations[i].addedNodes;
          for (var j = 0; j < added.length; j++) {
            upgradeLinksIn(added[j]);
          }
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });
    }

    document.addEventListener("click", function (e) {
      if (e.defaultPrevented || e.button !== 0) return;
      var link = e.target && e.target.closest ? e.target.closest("a[data-cc-href]") : null;
      if (!link) return;
      var interactive = e.target.closest("button, input, select, textarea, label");
      if (interactive && link.contains(interactive)) return;
      e.preventDefault();
      navigateAppLink(link, e.metaKey || e.ctrlKey || e.shiftKey);
    });

    document.addEventListener("mousedown", function (e) {
      if (e.button !== 1) return;
      var link = e.target && e.target.closest ? e.target.closest("a[data-cc-href]") : null;
      if (link) e.preventDefault();
    });

    document.addEventListener("auxclick", function (e) {
      if (e.defaultPrevented || e.button !== 1) return;
      var link = e.target && e.target.closest ? e.target.closest("a[data-cc-href]") : null;
      if (!link) return;
      e.preventDefault();
      navigateAppLink(link, true);
    });

    document.addEventListener("keydown", function (e) {
      if (e.key !== "Enter") return;
      var palette = document.getElementById("admCommandPalette");
      if (palette && palette.classList.contains("is-open")) {
        var activeItem = palette.querySelector("[data-adm-command-item].is-active:not([hidden])");
        if (activeItem) {
          var paletteHref = activeItem.getAttribute("data-cc-href") || activeItem.getAttribute("href");
          if (paletteHref) {
            e.preventDefault();
            e.stopImmediatePropagation();
            navigateAppLink(activeItem, e.metaKey || e.ctrlKey || e.shiftKey);
            return;
          }
        }
      }
      if (e.defaultPrevented) return;
      var link = e.target && e.target.closest ? e.target.closest("a[data-cc-href]") : null;
      if (!link || link !== e.target) return;
      e.preventDefault();
      navigateAppLink(link, e.metaKey || e.ctrlKey || e.shiftKey);
    }, true);
  }

  /* ---------- 4b. Admin 404 Stage: Signal Draw & Desktop Spotlight ---------- */
  function initNotFoundStage() {
    var hero = document.querySelector("[data-cc-nf-hero]");
    if (!hero) return;

    var livePath = hero.querySelector("[data-cc-nf-live]");
    var areaPath = hero.querySelector("[data-cc-nf-area]");

    if (livePath && !reducedMotion && typeof livePath.getTotalLength === "function") {
      var len = livePath.getTotalLength();
      livePath.style.strokeDasharray = String(len);
      livePath.style.strokeDashoffset = String(len);
      livePath.getBoundingClientRect();
      livePath.style.transition = "stroke-dashoffset 1.05s cubic-bezier(0.22, 1, 0.36, 1)";
      livePath.style.strokeDashoffset = "0";
      setTimeout(function () {
        if (areaPath) areaPath.classList.add("is-drawn");
        hero.classList.add("is-drawn");
      }, 220);
    } else {
      if (areaPath) areaPath.classList.add("is-drawn");
      hero.classList.add("is-drawn");
    }

    var finePointer = window.matchMedia && window.matchMedia("(hover: hover) and (pointer: fine)").matches;
    if (reducedMotion || !finePointer) return;

    var rafId = null;
    var lastX = 0;
    var lastY = 0;

    hero.addEventListener("pointermove", function (e) {
      var rect = hero.getBoundingClientRect();
      lastX = e.clientX - rect.left;
      lastY = e.clientY - rect.top;
      if (rafId) return;
      rafId = requestAnimationFrame(function () {
        rafId = null;
        hero.style.setProperty("--nf-mx", lastX.toFixed(1) + "px");
        hero.style.setProperty("--nf-my", lastY.toFixed(1) + "px");
        hero.classList.add("is-spot-active");
      });
    });

    hero.addEventListener("pointerleave", function () {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      hero.classList.remove("is-spot-active");
    });
  }

  /* ---------- 5. Init & Theme / Resize Synchronization ---------- */
  function init() {
    initAppLinks();
    animateCounters();
    animateProgressBars();
    renderVisitsChart(true);
    initNotFoundStage();

    var resizeTimer = null;
    window.addEventListener("resize", function () {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(function () {
        renderVisitsChart(false);
      }, 120);
    });

    // Re-render chart gradients cleanly when theme switches
    document.addEventListener("adm:theme-change", function () {
      requestAnimationFrame(function () {
        renderVisitsChart(false);
      });
    });
    if (window.matchMedia) {
      window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", function () {
        requestAnimationFrame(function () {
          renderVisitsChart(false);
        });
      });
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
