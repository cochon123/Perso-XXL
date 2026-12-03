/* Perso XXL landing page. No dependencies, no network calls. */
(function () {
  'use strict';
  var mq = window.matchMedia('(prefers-reduced-motion: reduce)');
  var reduce = mq.matches;
  var reduceListeners = [];
  var onMq = function () {
    reduce = mq.matches;
    reduceListeners.forEach(function (fn) { fn(reduce); });
  };
  if (mq.addEventListener) mq.addEventListener('change', onMq); else if (mq.addListener) mq.addListener(onMq);
  var hasIO = 'IntersectionObserver' in window;
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };

  /* Reveal on scroll */
  var rv = $$('.rv');
  if (hasIO && !reduce) {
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

  /* Video slot: a silent preview loop, a pause toggle, and a button that reveals the full video (loaded only on demand).
     Without JavaScript the full player is simply visible (see styles.css). */
  var slot = $('#video-slot');
  var demo = $('#demo-video');
  var loop = $('#loop-video');
  var playBtn = $('#video-play');
  var toggle = $('#loop-toggle');
  if (slot && demo && loop && playBtn && toggle) {
    var inView = false, full = false;
    var choice = null; // the user's own choice for the preview: 'pause' | 'play' | null
    playBtn.hidden = false;
    toggle.hidden = false;
    loop.removeAttribute('aria-hidden');
    var syncLoop = function () {
      var want = !full && inView && (choice === 'play' || (!reduce && choice !== 'pause'));
      if (want && loop.paused) { var p = loop.play(); if (p && p.catch) p.catch(function () {}); }
      else if (!want && !loop.paused) loop.pause();
    };
    var syncToggle = function () {
      var playing = !loop.paused;
      toggle.dataset.state = playing ? 'playing' : 'paused';
      toggle.setAttribute('aria-label', playing ? 'Pause the preview' : 'Play the preview');
    };
    loop.addEventListener('play', syncToggle);
    loop.addEventListener('pause', syncToggle);
    syncToggle();
    toggle.addEventListener('click', function () {
      if (loop.paused) { choice = 'play'; inView = true; } else { choice = 'pause'; }
      syncLoop(); syncToggle();
    });
    // Reduced motion cancels an explicit Play, but never an explicit pause: only a Play click clears a pause.
    reduceListeners.push(function (on) { if (on && choice === 'play') choice = null; syncLoop(); });
    if (hasIO) {
      new IntersectionObserver(function (es) {
        inView = es[es.length - 1].isIntersecting;
        syncLoop();
      }, { threshold: 0.25 }).observe(loop);
    }
    playBtn.addEventListener('click', function () {
      full = true;
      loop.pause();
      slot.classList.add('is-full');
      playBtn.parentNode.hidden = true;
      demo.preload = 'auto';
      var p = demo.play(); if (p && p.catch) p.catch(function () {});
      demo.focus();
    });
    // Only now is the replacement UI wired up, so only now is the native player hidden (see styles.css).
    slot.classList.add('video-ready');
  }

  /* Before/after demo */
  var stage = $('#stage');
  if (stage) {
    var range = $('#stage-range');
    var after = $('#stage-after');
    var ask = $('#ask-txt');
    var chips = $$('.demo__chips button');
    var raf = 0, typing = 0, current = ask.textContent;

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
      current = text;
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
      after.alt = 'The same page, ' + btn.dataset.name + '.';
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

    reduceListeners.push(function (on) {
      if (!on) return;
      cancelAnimationFrame(raf); clearInterval(typing);
      ask.textContent = current; setPos(50);
    });

    if (hasIO) {
      var so = new IntersectionObserver(function (es) {
        if (es[0].isIntersecting) { so.disconnect(); sweep(); }
      }, { threshold: 0.5 });
      so.observe(stage);
    }
  }

  /* Terminal: reveal line by line when visible */
  var term = $('#term');
  if (term && !reduce && hasIO) {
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
