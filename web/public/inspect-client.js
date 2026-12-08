/* OpenTUI live-preview element picker.
   Injected by the host into pages served from /workspace/preview and
   /workspace/proxy. Talks to the workspace UI via window.postMessage so it
   also works when the page is embedded cross-origin (manual script tag). */
(function () {
  "use strict";
  if (window.__opentuiInspect) return;

  var api = window.__opentuiInspect = { on: false };
  var overlay = null, label = null, style = null;

  function post(msg) {
    try { window.parent.postMessage(Object.assign({ source: "opentui-live" }, msg), "*"); } catch { /* detached */ }
  }

  function ensureChrome() {
    if (overlay) return;
    overlay = document.createElement("div");
    overlay.style.cssText = "position:fixed;pointer-events:none;z-index:2147483647;display:none;" +
      "border:2px solid #4fc3f7;background:rgba(79,195,247,.12);border-radius:2px";
    label = document.createElement("div");
    label.style.cssText = "position:fixed;pointer-events:none;z-index:2147483647;display:none;" +
      "background:#0d47a1;color:#fff;font:11px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;" +
      "padding:2px 6px;border-radius:3px;white-space:nowrap";
    style = document.createElement("style");
    style.textContent = ".__opentui-inspecting,.__opentui-inspecting *{cursor:crosshair!important}";
    (document.head || document.documentElement).append(style);
    document.documentElement.append(overlay, label);
  }

  function describe(el) {
    var name = el.tagName.toLowerCase();
    if (el.id) name += "#" + el.id;
    var cls = typeof el.className === "string"
      ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 2) : [];
    if (cls.length) name += "." + cls.join(".");
    return name;
  }

  function show(el) {
    if (!el || el === overlay || el === label) { hide(); return; }
    var r = el.getBoundingClientRect();
    if (!r || (!r.width && !r.height)) { hide(); return; }
    overlay.style.display = "block";
    overlay.style.left = r.left + "px";
    overlay.style.top = r.top + "px";
    overlay.style.width = r.width + "px";
    overlay.style.height = r.height + "px";
    label.textContent = describe(el);
    label.style.display = "block";
    label.style.left = Math.max(2, r.left) + "px";
    label.style.top = Math.max(2, r.top - 18) + "px";
  }
  function hide() {
    if (!overlay) return;
    overlay.style.display = "none";
    label.style.display = "none";
  }

  function cssEscape(value) {
    return String(value).replace(/([^a-zA-Z0-9_-])/g, "\\$1");
  }

  function selectorFor(el) {
    var parts = [];
    var node = el;
    for (var depth = 0; node && node.nodeType === 1 && node !== document.documentElement && depth < 5; depth++) {
      var part = node.tagName.toLowerCase();
      if (node.id) { parts.unshift(part + "#" + cssEscape(node.id)); break; }
      var cls = typeof node.className === "string" ? node.className.trim().split(/\s+/).filter(Boolean) : [];
      if (cls.length) part += "." + cls.slice(0, 2).map(cssEscape).join(".");
      var parent = node.parentElement;
      if (parent) {
        var same = Array.prototype.filter.call(parent.children, function (c) { return c.tagName === node.tagName; });
        if (same.length > 1) part += ":nth-of-type(" + (same.indexOf(node) + 1) + ")";
      }
      parts.unshift(part);
      node = parent;
    }
    return parts.join(" > ") || el.tagName.toLowerCase();
  }

  function setOn(on) {
    api.on = !!on;
    ensureChrome();
    document.documentElement.classList.toggle("__opentui-inspecting", api.on);
    if (!api.on) hide();
  }

  function flash(el) {
    if (!el) return;
    ensureChrome();
    var r = el.getBoundingClientRect();
    if (!r || (!r.width && !r.height)) return;
    overlay.style.borderColor = "#ffb74d";
    overlay.style.background = "rgba(255,183,77,.18)";
    show(el);
    setTimeout(function () {
      overlay.style.borderColor = "#4fc3f7";
      overlay.style.background = "rgba(79,195,247,.12)";
      hide();
    }, 1200);
  }

  document.addEventListener("pointermove", function (e) {
    if (!api.on) return;
    show(e.target instanceof Element ? e.target : null);
  }, true);

  document.addEventListener("click", function (e) {
    if (!api.on) return;
    e.preventDefault();
    e.stopPropagation();
    if (!(e.target instanceof Element)) return;
    post({ type: "pick", selector: selectorFor(e.target), tag: describe(e.target),
      text: (e.target.textContent || "").replace(/\s+/g, " ").trim().slice(0, 120) });
  }, true);

  document.addEventListener("keydown", function (e) {
    if (api.on && e.key === "Escape") { e.stopPropagation(); setOn(false); post({ type: "inspectOff" }); }
  }, true);

  window.addEventListener("message", function (e) {
    var d = e.data || {};
    if (d.source !== "opentui-live") return;
    if (d.type === "setInspect") setOn(!!d.on);
    if (d.type === "highlight" && typeof d.selector === "string") {
      var el = null;
      try { el = document.querySelector(d.selector); } catch { /* invalid selector */ }
      if (el) { flash(el); try { el.scrollIntoView({ block: "center", behavior: "smooth" }); } catch { try { el.scrollIntoView(); } catch { /* detached */ } } }
    }
  });
})();
