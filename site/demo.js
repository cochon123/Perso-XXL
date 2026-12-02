/*
 * Scripted demo for the landing page. No network, no AI: it only swaps between
 * two bundled screenshots. chat-interface/main.js drives the composer UI and
 * calls apply() / revert() on this object.
 */
window.PersoDemo = (() => {
  const browser = document.getElementById('demo-browser');
  const after = document.getElementById('demo-after');
  const editor = document.getElementById('prompt-editor');
  const sendBtn = document.getElementById('send-btn');
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const PROMPT = 'make YouTube fun and colorful, One Piece style';

  let autoplayCancelled = false;

  function setAfter(on) {
    if (browser) browser.classList.toggle('is-after', on);
    if (after) after.setAttribute('aria-hidden', on ? 'false' : 'true');
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  async function autoplay() {
    if (!editor || !sendBtn) return;
    for (const ch of PROMPT) {
      if (autoplayCancelled) return;
      editor.textContent += ch;
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      await sleep(reduced ? 0 : 38);
    }
    await sleep(500);
    if (autoplayCancelled || sendBtn.disabled) return;
    sendBtn.click();
  }

  // Type the example prompt once, the first time the demo scrolls into view.
  if (editor && 'IntersectionObserver' in window) {
    const cancel = () => { autoplayCancelled = true; };
    editor.addEventListener('focus', cancel, { once: true });
    editor.addEventListener('keydown', cancel, { once: true });
    const io = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      io.disconnect();
      setTimeout(() => { if (!autoplayCancelled) autoplay(); }, 700);
    }, { threshold: 0.6 });
    io.observe(editor);
  }

  return {
    // Whatever the visitor types, the scripted demo shows the same transformation.
    apply() { autoplayCancelled = true; setAfter(true); },
    revert() { autoplayCancelled = true; setAfter(false); },
  };
})();
