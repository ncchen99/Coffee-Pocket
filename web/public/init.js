// Pre-paint bootstrap. Loaded as a classic blocking <script src="/init.js"> in <head>
// (NOT inline) so the Content-Security-Policy can keep `script-src 'self'` without
// 'unsafe-inline'. Keep this file tiny and dependency-free.
(function () {
  // 1. Theme — apply before first paint so pages without a Topbar never flash the
  //    default daisyUI palette.
  var THEME_COLORS = { "coffee-roast": "#1B1714", "coffee-paper": "#FFF8EE" };
  function updateThemeColor(themeName) {
    var color = THEME_COLORS[themeName] || THEME_COLORS["coffee-paper"];
    var meta = document.querySelector('meta[name="theme-color"]');
    if (!meta) {
      meta = document.createElement("meta");
      meta.setAttribute("name", "theme-color");
      document.head.appendChild(meta);
    }
    meta.setAttribute("content", color);
  }
  var root = document.documentElement;
  try {
    var saved = localStorage.getItem("cp.theme");
    var theme =
      saved || (matchMedia("(prefers-color-scheme: dark)").matches ? "coffee-roast" : "coffee-paper");
    root.setAttribute("data-theme", theme);
    updateThemeColor(theme);
  } catch (e) {
    root.setAttribute("data-theme", "coffee-paper");
    updateThemeColor("coffee-paper");
  }
  // Keep the PWA status-bar colour in sync with runtime theme toggles.
  if (typeof MutationObserver !== "undefined") {
    new MutationObserver(function () {
      updateThemeColor(root.getAttribute("data-theme"));
    }).observe(root, { attributes: true, attributeFilter: ["data-theme"] });
  }

  // 2. Manifest — Android Chrome bakes the manifest theme_color into the installed app
  //    as its status bar colour, while the status bar icons follow the system dark mode.
  //    Link the manifest that matches the system scheme so the bar stays readable.
  try {
    var mq = matchMedia("(prefers-color-scheme: dark)");
    var sync = function () {
      var link = document.querySelector("link[rel='manifest']");
      if (link) link.setAttribute("href", mq.matches ? "/site-dark.webmanifest" : "/site.webmanifest");
    };
    sync();
    mq.addEventListener("change", sync);
  } catch (e) {}

  // 3. PWA install prompt — capture early, before React mounts.
  window.addEventListener("beforeinstallprompt", function (e) {
    e.preventDefault();
    window.deferredPrompt = e;
    window.dispatchEvent(new CustomEvent("pwa-installable"));
  });
})();
