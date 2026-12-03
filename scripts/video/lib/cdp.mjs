// Minimal CDP client (Node built-in WebSocket), adapted from tests/e2e/run.mjs.
import "./isolation.mjs"; // Node 22+ check (global WebSocket)

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(fn, timeoutMs = 10_000, every = 200) {
  const end = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      lastErr = err;
    }
    await sleep(every);
  }
  throw new Error(`condition not met within ${timeoutMs} ms${lastErr ? ` (last error: ${lastErr.message})` : ""}`);
}

export class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.opened = new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = () => reject(new Error(`CDP connect failed: ${url}`));
    });
    this.closed = false;
    const failAll = (why) => {
      this.closed = true;
      for (const p of this.pending.values()) p.reject(new Error(`CDP connection closed (${why})`));
      this.pending.clear();
      for (const fns of this.waiters ?? []) fns(new Error(`CDP connection closed (${why})`));
    };
    this.waiters = new Set();
    this.ws.onclose = (e) => failAll(`socket closed, code ${e.code} ${e.reason ?? ""}`);
    this.ws.onmessage = (ev) => {
      const m = JSON.parse(typeof ev.data === "string" ? ev.data : ev.data.toString());
      if (m.id && this.pending.has(m.id)) {
        const p = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (m.error) p.reject(new Error(`CDP ${m.error.message}`));
        else p.resolve(m.result);
      } else if (m.method && this.listeners.has(m.method)) {
        for (const fn of [...this.listeners.get(m.method)]) fn(m.params, m.sessionId);
      }
    };
  }

  async send(method, params = {}, sessionId) {
    await this.opened;
    if (this.closed) throw new Error("CDP connection closed");
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) }));
    });
  }

  on(method, fn) {
    this.listeners.set(method, [...(this.listeners.get(method) ?? []), fn]);
    return () => this.listeners.set(method, this.listeners.get(method).filter((f) => f !== fn));
  }

  waitEvent(method, timeoutMs = 15_000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => (off(), this.waiters.delete(onClose), reject(new Error(`no ${method} within ${timeoutMs} ms`))), timeoutMs);
      const off = this.on(method, (params) => (clearTimeout(timer), off(), this.waiters.delete(onClose), resolve(params)));
      const onClose = (err) => (clearTimeout(timer), off(), reject(err));
      this.waiters.add(onClose);
    });
  }

  async eval(expression, sessionId, opts = {}) {
    const r = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, ...opts }, sessionId);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }

  close() {
    try {
      this.ws.close();
    } catch {}
  }
}
