/*
 * PagePeak speed: starts loading the next page before the shopper finishes
 * clicking. Levels (set by plan):
 *   basic  prefetch on press (mousedown / touchstart)
 *   boost  prefetch after a short hover, and on press
 *   max    let the browser prerender likely pages (Speculation Rules), else boost
 * Skips data-saver and 2G connections, other sites, carts, checkout and accounts.
 * Plain ES2017, no dependencies.
 */
(function () {
  "use strict";
  var script = document.currentScript;
  var level = (script && script.getAttribute("data-level")) || "basic";
  var connection = navigator.connection;
  if (connection && (connection.saveData || /(^|-)2g$/.test(connection.effectiveType || ""))) return;

  var EXCLUDED = /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(cart|checkouts?|account|apps|admin|services|password|challenge)(\/|$)/i;

  function wanted(a) {
    if (!a || !a.href || a.target === "_blank" || a.hasAttribute("download") || a.hasAttribute("data-no-prefetch")) return false;
    if (a.origin !== location.origin || a.protocol !== location.protocol) return false;
    if (a.pathname === location.pathname && a.search === location.search) return false; // same page or an anchor
    return !EXCLUDED.test(a.pathname);
  }

  if (level === "max" && window.HTMLScriptElement && HTMLScriptElement.supports && HTMLScriptElement.supports("speculationrules")) {
    var rules = document.createElement("script");
    rules.type = "speculationrules";
    rules.textContent = JSON.stringify({
      prerender: [
        {
          where: {
            and: [
              { href_matches: "/*" },
              { not: { href_matches: ["/cart*", "/checkout*", "/checkouts/*", "/account*", "/apps/*", "/admin*", "/services/*", "/password*", "/*/cart*", "/*/account*"] } },
              { not: { selector_matches: "[target=_blank], [download], [data-no-prefetch]" } },
            ],
          },
          eagerness: "moderate",
        },
      ],
    });
    document.head.appendChild(rules);
    return;
  }

  var done = {};
  var count = 0;
  function prefetch(url) {
    // A cap keeps a shopper sweeping the mouse over a menu from fetching everything.
    if (done[url] || count >= 30) return;
    done[url] = true;
    count++;
    var link = document.createElement("link");
    link.rel = "prefetch";
    link.href = url;
    document.head.appendChild(link);
  }

  function linkOf(event) {
    var target = event.target;
    return target && target.closest ? target.closest("a[href]") : null;
  }

  function onPress(event) {
    var a = linkOf(event);
    if (wanted(a)) prefetch(a.href);
  }
  document.addEventListener("mousedown", onPress, { passive: true, capture: true });
  document.addEventListener("touchstart", onPress, { passive: true, capture: true });

  if (level === "boost" || level === "max") {
    var timer = null;
    document.addEventListener(
      "mouseover",
      function (event) {
        var a = linkOf(event);
        if (!wanted(a)) return;
        clearTimeout(timer);
        timer = setTimeout(function () {
          prefetch(a.href);
        }, 65);
      },
      { passive: true },
    );
    document.addEventListener(
      "mouseout",
      function () {
        clearTimeout(timer);
      },
      { passive: true },
    );
  }
})();
