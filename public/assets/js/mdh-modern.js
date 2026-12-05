/* MineIDHost: animasi modern (muncul saat discroll, kartu 3D miring, foto melayang, garis progres).
   Hanya menambah kelas/gaya; tidak menghapus atau memindahkan elemen. Dimatikan untuk "kurangi gerakan". */
(function () {
  "use strict";
  if (window.__mdhModern) return;
  window.__mdhModern = true;
  var reduce = window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches;
  var fine = window.matchMedia && matchMedia("(hover: hover) and (pointer: fine)").matches;

  function ready(fn) { if (document.readyState !== "loading") fn(); else document.addEventListener("DOMContentLoaded", fn); }

  ready(function () {
    var q = function (sel) { return Array.prototype.slice.call(document.querySelectorAll(sel)); };

    // garis progres baca di atas layar
    var bar = document.createElement("div");
    bar.className = "mdh-progress";
    bar.setAttribute("aria-hidden", "true");
    document.body.appendChild(bar);
    var ticking = false;
    function prog() {
      ticking = false;
      var h = document.documentElement.scrollHeight - innerHeight;
      bar.style.setProperty("--p", h > 0 ? Math.min(1, scrollY / h) : 0);
    }
    addEventListener("scroll", function () { if (!ticking) { ticking = true; requestAnimationFrame(prog); } }, { passive: true });
    prog();

    if (reduce) return;

    // foto/ilustrasi hero melayang pelan
    q(".mih-hero-image img, .feature-image-box img, .mdh-art img").forEach(function (im) { im.classList.add("mdh-float"); });

    // kartu: muncul bertahap saat discroll
    var CARDS = ".premium-card, .amd-vps-card, .review-card, .mdh-faq-item, .features .features-box, .game-selector .card, .minecraft-feature, .node, .mdh-card, .mih-partner-item";
    var targets = q(CARDS).filter(function (el) {
      if (el.closest(".swiper-slide") || el.closest(".dropdown-menu")) return false; // jangan ganggu slider & menu
      if (el.classList.contains("fade-in-up")) return false;                         // sudah punya animasi sendiri
      var r = el.getBoundingClientRect();
      return r.top > innerHeight * .9;                                                // yang sudah terlihat tidak disembunyikan
    });
    if ("IntersectionObserver" in window && targets.length) {
      var io = new IntersectionObserver(function (es) {
        es.forEach(function (e) { if (e.isIntersecting) { e.target.classList.add("mdh-in"); io.unobserve(e.target); } });
      }, { rootMargin: "0px 0px -8% 0px", threshold: .08 });
      var lastParent = null, idx = 0;
      targets.forEach(function (el) {
        if (el.parentNode !== lastParent) { lastParent = el.parentNode; idx = 0; }
        el.style.setProperty("--d", Math.min(idx++, 5) * 0.07 + "s");
        el.classList.add("mdh-rv");
        io.observe(el);
      });
      // jaga-jaga: kalau observer tidak terpicu (mis. cetak/screenshot), tampilkan semua
      setTimeout(function () { targets.forEach(function (el) { if (!el.classList.contains("mdh-in") && el.getBoundingClientRect().top < innerHeight) el.classList.add("mdh-in"); }); }, 2500);
      addEventListener("beforeprint", function () { targets.forEach(function (el) { el.classList.add("mdh-in"); }); });
    }

    // kartu 3D miring mengikuti kursor (hanya perangkat dengan mouse)
    if (!fine) return;
    q(".premium-card, .amd-vps-card, .review-card, .game-selector .card, .minecraft-feature, .node, .mdh-card").forEach(function (el) {
      if (el.closest(".swiper-slide")) return;
      el.classList.add("mdh-tilt");
      if (getComputedStyle(el).position === "static") el.style.position = "relative";
      var shine = document.createElement("span");
      shine.className = "mdh-shine";
      shine.setAttribute("aria-hidden", "true");
      el.appendChild(shine);
      var raf = 0;
      el.addEventListener("pointermove", function (e) {
        var r = el.getBoundingClientRect();
        var x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
        cancelAnimationFrame(raf);
        raf = requestAnimationFrame(function () {
          el.style.setProperty("--ry", ((x - .5) * 8).toFixed(2) + "deg");
          el.style.setProperty("--rx", ((.5 - y) * 6).toFixed(2) + "deg");
          el.style.setProperty("--mx", (x * 100).toFixed(1) + "%");
          el.style.setProperty("--my", (y * 100).toFixed(1) + "%");
        });
      });
      el.addEventListener("pointerleave", function () {
        cancelAnimationFrame(raf);
        el.style.setProperty("--rx", "0deg");
        el.style.setProperty("--ry", "0deg");
      });
    });
  });
})();
