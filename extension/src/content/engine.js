// Applies modifications to a page and takes them back off again.
//
// Design: the set of active modifications (saved ones whose scope matches this
// page, plus an optional preview) is applied from scratch whenever it changes:
// revert everything via the undo log, then re-apply. A MutationObserver re-runs
// only the rules (CSS lives in <style> elements and needs no help), throttled,
// and a per-rule WeakSet makes every effect idempotent.

import { scopeMatches, validateModification } from "../../../shared/modification.js";
import { sanitizeHtml } from "./sanitize.js";

const OWNER_ATTR = "data-pxxl-owner";
const OWNED = `[${OWNER_ATTR}]`;
const PREVIEW_ID = "preview";
const SCAN_DELAY_MS = 150;

const collapse = (text) => text.replace(/\s+/g, " ").trim();

/** Visible text of an element, not counting nodes the engine inserted. */
function visibleText(el) {
  if (!el.querySelector(OWNED)) return collapse(el.textContent);
  const clone = el.cloneNode(true);
  clone.querySelectorAll(OWNED).forEach((n) => n.remove());
  return collapse(clone.textContent);
}

function place(anchor, content, position) {
  if (position === "before") anchor.before(content);
  else if (position === "after") anchor.after(content);
  else if (position === "prepend") anchor.prepend(content);
  else anchor.append(content);
}

/** Wrap loose text and mark every top-level node so we can find and remove it later. */
function markOwned(fragment, owner, document) {
  const nodes = [];
  for (const node of Array.from(fragment.childNodes)) {
    if (node.nodeType === 1) {
      node.setAttribute(OWNER_ATTR, owner);
      nodes.push(node);
    } else if (node.nodeType === 3 && node.data.trim()) {
      const wrapper = document.createElement("span");
      wrapper.setAttribute(OWNER_ATTR, owner);
      fragment.replaceChild(wrapper, node);
      wrapper.appendChild(node);
      nodes.push(wrapper);
    } else {
      fragment.removeChild(node);
    }
  }
  return nodes;
}

export function createEngine({ document, window }) {
  let saved = []; // [{ id, mod }] validated, enabled or not
  let rejected = []; // [{ id, title, errors }] saved modifications that failed validation
  let preview = null; // { id, mod, warnings }
  let active = []; // entries currently applied
  let undoLog = []; // [{ nodes, undo }], applied in reverse order on revert
  let observer = null;
  let timer = null;

  // --- undo log -----------------------------------------------------------

  const record = (nodes, undo) => undoLog.push({ nodes, undo });

  // Pages like infinite feeds drop thousands of nodes; forget effects on nodes that are gone.
  const pruneUndoLog = () => {
    undoLog = undoLog.filter((e) => e.nodes.some((n) => n.isConnected));
  };

  function revertAll() {
    for (let i = undoLog.length - 1; i >= 0; i--) {
      try {
        undoLog[i].undo();
      } catch {
        // A node the page has since rearranged must not stop the rest from being restored.
      }
    }
    undoLog = [];
    for (const entry of active) entry.styleEl?.remove();
    active = [];
  }

  // --- effects ------------------------------------------------------------

  function setImportant(el, prop, value) {
    const attributeBefore = el.getAttribute("style");
    const previous = el.style.getPropertyValue(prop);
    const priority = el.style.getPropertyPriority(prop);
    el.style.setProperty(prop, value, "important");
    const attributeAfter = el.getAttribute("style");
    record([el], () => {
      // Untouched since we wrote it: put the attribute back byte for byte.
      if (el.getAttribute("style") === attributeAfter) {
        if (attributeBefore === null) el.removeAttribute("style");
        else el.setAttribute("style", attributeBefore);
        return;
      }
      // The page changed inline styles meanwhile: undo only our property.
      if (previous) el.style.setProperty(prop, previous, priority);
      else el.style.removeProperty(prop);
    });
  }

  const EFFECTS = {
    hide: (el) => setImportant(el, "display", "none"),

    style(el, { rule }) {
      for (const [prop, value] of Object.entries(rule.style)) setImportant(el, prop, value);
    },

    setText(el, { rule }) {
      const previous = Array.from(el.childNodes);
      el.textContent = rule.value;
      record([el], () => {
        el.textContent = "";
        previous.forEach((n) => el.appendChild(n));
      });
    },

    setAttribute(el, { rule }) {
      const had = el.hasAttribute(rule.name);
      const previous = el.getAttribute(rule.name);
      el.setAttribute(rule.name, rule.value);
      record([el], () => (had ? el.setAttribute(rule.name, previous) : el.removeAttribute(rule.name)));
    },

    insert(el, { rule, fragment }, entry) {
      const content = fragment.cloneNode(true);
      const nodes = markOwned(content, entry.id, document);
      if (!nodes.length) return;
      place(el, content, rule.position);
      record(nodes, () => nodes.forEach((n) => n.remove()));
    },

    move(el, { rule, destination }) {
      if (el === destination || el.contains(destination)) return;
      const placeholder = document.createComment("pxxl-move");
      el.parentNode.insertBefore(placeholder, el);
      place(destination, el, rule.position);
      record([el], () => {
        placeholder.parentNode?.insertBefore(el, placeholder);
        placeholder.remove();
      });
    },
  };

  // --- rules --------------------------------------------------------------

  function createRuleState(rule, index, entryId) {
    return {
      index,
      rule,
      entryId,
      matched: 0,
      error: undefined,
      regex: rule.matching ? new RegExp(rule.matching, "i") : null,
      fragment: rule.action === "insert" ? sanitizeHtml(rule.html, document) : null,
      destination: null,
      resolved: new WeakMap(), // candidate element -> element to act on (or null)
      acted: new WeakSet(), // elements this rule already changed
    };
  }

  const passesTextFilters = ({ rule, regex }, el) => {
    if (!rule.containing && !regex) return true;
    const text = visibleText(el);
    if (rule.containing && !text.toLowerCase().includes(rule.containing.toLowerCase())) return false;
    return !regex || regex.test(text);
  };

  /** selector -> text filters -> closest -> unique elements to act on. */
  function findTargets(state) {
    const { rule, resolved } = state;
    const targets = new Set();
    for (const candidate of document.querySelectorAll(rule.selector)) {
      let target = resolved.get(candidate);
      if (target === undefined) {
        // Candidates that fail the text filter are re-tested on every run: their text may load later.
        if (candidate.closest(OWNED) || !passesTextFilters(state, candidate)) continue;
        target = rule.closest ? candidate.closest(rule.closest) : candidate;
        resolved.set(candidate, target);
      }
      if (target) targets.add(target);
    }
    return [...targets];
  }

  function runRule(entry, state) {
    state.error = undefined;
    state.matched = 0;
    let targets;
    try {
      targets = findTargets(state);
      if (state.rule.action === "move") {
        state.destination = document.querySelector(state.rule.to);
        if (!state.destination) {
          state.matched = targets.length;
          state.error = `destination \`to\` selector "${state.rule.to}" matched nothing`;
          return;
        }
      }
    } catch (e) {
      state.error = `invalid selector: ${e.message}`;
      return;
    }
    state.matched = targets.length;
    for (const el of targets) {
      if (state.acted.has(el)) continue;
      state.acted.add(el);
      EFFECTS[state.rule.action](el, state, entry);
    }
  }

  // --- lifecycle ----------------------------------------------------------

  function applyCss(entry) {
    const root = document.documentElement;
    if (!entry.mod.css || !root) return;
    entry.styleEl = document.createElement("style");
    entry.styleEl.setAttribute("data-pxxl", entry.id);
    entry.styleEl.textContent = entry.mod.css;
    root.appendChild(entry.styleEl);
  }

  function runAllRules() {
    for (const entry of active) {
      // Some sites strip foreign nodes from <html> when they re-render; put our stylesheet back.
      if (entry.styleEl && !entry.styleEl.isConnected) document.documentElement?.appendChild(entry.styleEl);
      for (const state of entry.rules) runRule(entry, state);
    }
    pruneUndoLog();
    // Everything we just changed was recorded by the observer; discard it so we never react to ourselves.
    observer?.takeRecords();
  }

  function scheduleScan() {
    // Throttle rather than debounce: a page that mutates constantly must still get its rules applied.
    if (timer !== null) return;
    timer = window.setTimeout(() => {
      timer = null;
      runAllRules();
    }, SCAN_DELAY_MS);
  }

  function observe() {
    observer?.disconnect();
    observer = null;
    const rules = active.flatMap((e) => e.rules);
    if (!rules.length || !window.MutationObserver) return;
    const watchText = rules.some((s) => s.rule.containing || s.rule.matching);
    observer = new window.MutationObserver(scheduleScan);
    observer.observe(document, { childList: true, subtree: true, characterData: watchText });
  }

  function computeActive() {
    const sources = saved.filter((s) => s.mod.enabled !== false && scopeMatches(s.mod.scope, window.location));
    return preview ? [...sources, preview] : sources;
  }

  function rebuild() {
    revertAll();
    active = computeActive().map((source) => ({
      id: source.id,
      mod: source.mod,
      warnings: source.warnings,
      styleEl: null,
      rules: (source.mod.rules ?? []).map((rule, i) => createRuleState(rule, i, source.id)),
    }));
    active.forEach(applyCss);
    observe();
    runAllRules();
  }

  // --- reports ------------------------------------------------------------

  function entryReport(entry) {
    const report = {
      id: entry.id,
      title: entry.mod.title,
      cssApplied: Boolean(entry.styleEl),
      rules: entry.rules.map((s) => ({
        index: s.index,
        action: s.rule.action,
        selector: s.rule.selector,
        matched: s.matched,
        ...(s.error && { error: s.error }),
      })),
    };
    if (entry.warnings?.length) report.warnings = entry.warnings;
    return report;
  }

  // --- public API ---------------------------------------------------------

  return {
    /** Replace the saved modifications for this host. Invalid ones are skipped and listed by report(). */
    setModifications(mods) {
      saved = [];
      rejected = [];
      (mods ?? []).forEach((mod, i) => {
        const result = validateModification(mod);
        if (result.ok) saved.push({ id: result.value.id ?? `unsaved-${i}`, mod: result.value });
        else rejected.push({ id: mod?.id, title: mod?.title, errors: result.errors });
      });
      rebuild();
    },

    /** Apply `mod` temporarily on top of the saved ones (null clears it). Invalid input applies nothing. */
    setPreview(mod) {
      preview = null;
      if (mod == null) {
        rebuild();
        return null;
      }
      const result = validateModification(mod);
      if (!result.ok) {
        rebuild();
        return { id: PREVIEW_ID, errors: result.errors };
      }
      const warnings = [...result.warnings];
      if (!scopeMatches(result.value.scope, window.location)) {
        warnings.push(`scope does not match this page (${window.location.hostname}${window.location.pathname}); it is previewed anyway but would not apply once saved`);
      }
      preview = { id: PREVIEW_ID, mod: result.value, warnings };
      rebuild();
      return entryReport(active.find((e) => e.id === PREVIEW_ID));
    },

    /** Call after SPA navigation: scopes and rules are evaluated again from scratch. */
    refresh: rebuild,

    report(id) {
      if (id !== undefined) {
        const entry = active.find((e) => e.id === id);
        return entry ? entryReport(entry) : (rejected.find((r) => r.id === id) ?? null);
      }
      return [...active.map(entryReport), ...rejected.map((r) => ({ ...r }))];
    },

    destroy() {
      revertAll();
      observer?.disconnect();
      observer = null;
      window.clearTimeout(timer);
      timer = null;
      saved = [];
      rejected = [];
      preview = null;
    },
  };
}
