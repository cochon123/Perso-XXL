/* Perso XXL landing page. No dependencies, no network calls. */
(function () {
  'use strict';
  var reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };

  /* Reveal on scroll */
  var rv = $$('.rv');
  if ('IntersectionObserver' in window && !reduce) {
    var io = new IntersectionObserver(function (es) {
      es.forEach(function (e) { if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target); } });
    }, { rootMargin: '0px 0px -8% 0px', threshold: 0.05 });
    rv.forEach(function (el) { io.observe(el); });
  } else {
    rv.forEach(function (el) { el.classList.add('in'); });
  }

  /* Copy button */
  $$('.copy').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var src = $(btn.getAttribute('data-copy'));
      if (!src) return;
      var text = src.textContent.trim();
      var label = $('.copy__txt', btn);
      var status = $('#copy-status');
      function ok() {
        btn.classList.add('done'); label.textContent = 'Copied';
        if (status) status.textContent = 'Prompt copied to clipboard.';
        setTimeout(function () { btn.classList.remove('done'); label.textContent = 'Copy'; }, 2000);
      }
      function fallback() {
        var r = document.createRange(); r.selectNodeContents(src);
        var s = window.getSelection(); s.removeAllRanges(); s.addRange(r);
        try { if (document.execCommand('copy')) { ok(); return; } } catch (e) { /* ignore */ }
        if (status) status.textContent = 'Press Ctrl+C to copy the selected prompt.';
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(ok, fallback);
      } else { fallback(); }
    });
  });

  /* Video slot: show the video only if the file really loads. */
  var video = $('#demo-video');
  var fb = $('#video-fallback');
  if (video && fb) {
    var show = function () { video.hidden = false; fb.hidden = true; };
    video.addEventListener('loadedmetadata', show, { once: true });
    var src = $('source', video);
    if (src) src.addEventListener('error', function () { video.hidden = true; fb.hidden = false; });
    var start = function () { video.preload = 'metadata'; video.load(); };
    if ('IntersectionObserver' in window) {
      var vo = new IntersectionObserver(function (es) {
        if (es[0].isIntersecting) { vo.disconnect(); start(); }
      }, { rootMargin: '300px' });
      vo.observe($('#video-slot'));
    } else { start(); }
  }

  /* Before/after demo */
  var stage = $('#stage');
  if (stage) {
    var range = $('#stage-range');
    var after = $('#stage-after');
    var ask = $('#ask-txt');
    var chips = $$('.demo__chips button');
    var raf = 0, typing = 0;

    var setPos = function (v) { stage.style.setProperty('--pos', v + '%'); range.value = v; };
    range.addEventListener('input', function () { cancelAnimationFrame(raf); setPos(range.value); });

    var sweep = function () {
      if (reduce) { setPos(50); return; }
      cancelAnimationFrame(raf);
      var t0 = performance.now(), dur = 1500;
      setPos(100);
      var step = function (t) {
        var p = Math.min(1, (t - t0) / dur);
        var e = 1 - Math.pow(1 - p, 3);
        setPos(Math.round(100 - 55 * e));
        if (p < 1) raf = requestAnimationFrame(step);
      };
      raf = requestAnimationFrame(step);
    };

    var say = function (text) {
      clearInterval(typing);
      if (reduce) { ask.textContent = text; return; }
      var i = 0; ask.textContent = '';
      typing = setInterval(function () {
        i++; ask.textContent = text.slice(0, i);
        if (i >= text.length) clearInterval(typing);
      }, 22);
    };

    var pick = function (btn) {
      chips.forEach(function (b) { b.setAttribute('aria-checked', String(b === btn)); b.tabIndex = b === btn ? 0 : -1; });
      after.src = btn.dataset.img;
      after.width = +btn.dataset.w; after.height = +btn.dataset.h;
      after.alt = 'The same page restyled: ' + btn.dataset.say.replace(/^Give YouTube /, '').replace(/^Make YouTube /, '') + '.';
      say(btn.dataset.say);
      sweep();
    };
    chips.forEach(function (b, i) {
      b.tabIndex = i === 0 ? 0 : -1;
      b.addEventListener('click', function () { pick(b); });
      b.addEventListener('keydown', function (e) {
        var d = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
        if (!d) return;
        e.preventDefault();
        var n = chips[(i + d + chips.length) % chips.length];
        n.focus(); pick(n);
      });
    });

    if ('IntersectionObserver' in window) {
      var so = new IntersectionObserver(function (es) {
        if (es[0].isIntersecting) { so.disconnect(); sweep(); }
      }, { threshold: 0.5 });
      so.observe(stage);
    }
  }

  /* Terminal: reveal line by line when visible */
  var term = $('#term');
  if (term && !reduce && 'IntersectionObserver' in window) {
    var lines = $$('.l', term);
    term.classList.add('anim');
    var to = new IntersectionObserver(function (es) {
      if (!es[0].isIntersecting) return;
      to.disconnect();
      lines.forEach(function (l, i) { setTimeout(function () { l.classList.add('in'); }, 250 + i * 330); });
    }, { threshold: 0.35 });
    to.observe(term);
  }

  /* Undo demo */
  var list = $('#mods-list');
  if (list) {
    var status = $('#mods-status');
    var reset = $('#mods-reset');
    var originals = list.innerHTML;
    var update = function () {
      var items = $$('li', list);
      var on = items.filter(function (li) { return li.dataset.on === 'true'; }).length;
      status.textContent = !items.length ? 'All changes deleted. The page is back to normal.'
        : on === 0 ? 'Everything is off. The page is back to normal, no reload needed.'
        : on + (on === 1 ? ' change active' : ' changes active') + ' on this page.';
      reset.hidden = !(items.length < 3 || on < items.length);
    };
    list.addEventListener('click', function (e) {
      var sw = e.target.closest('.sw'), del = e.target.closest('.del');
      var li = e.target.closest('li');
      if (!li) return;
      if (sw) {
        var on = sw.getAttribute('aria-checked') !== 'true';
        sw.setAttribute('aria-checked', String(on)); li.dataset.on = String(on);
      } else if (del) {
        var next = li.nextElementSibling || li.previousElementSibling;
        li.remove();
        if (next) { var f = $('.sw', next); if (f) f.focus(); } else { reset.hidden = false; reset.focus(); }
      } else return;
      update();
    });
    reset.addEventListener('click', function () {
      list.innerHTML = originals; update();
      var f = $('.sw', list); if (f) f.focus();
    });
  }
})();
