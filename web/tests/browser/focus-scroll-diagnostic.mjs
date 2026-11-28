export async function installFocusScrollDiagnostic(page) {
  await page.evaluate(() => {
    const scroller = document.querySelector(".folio-live-scroll");
    const trace = window.folioScrollTrace = [];
    const capture = (phase, detail = "") => {
      if (trace.length >= 1000) return;
      const selection = document.getSelection();
      trace.push({
        phase, detail, time: performance.now(),
        ...(phase === "scroll" ? { top: scroller.scrollTop, left: scroller.scrollLeft } : {}),
        active: document.activeElement?.className,
        anchor: selection?.anchorOffset, focus: selection?.focusOffset,
        text: selection?.focusNode?.textContent?.slice(0, 40),
      });
    };
    const timeout = window.setTimeout;
    window.setTimeout = (callback, delay, ...args) => {
      if (delay !== 20 || typeof callback !== "function") return timeout(callback, delay, ...args);
      return timeout(() => {
        capture("timer-before", String(callback));
        try { callback.apply(window, args); }
        finally { capture("timer-after"); }
      }, delay);
    };
    const focus = HTMLElement.prototype.focus;
    HTMLElement.prototype.focus = function(...args) {
      capture("focus-before", `${this.tagName}.${this.className}`);
      try { return focus.apply(this, args); }
      finally { capture("focus-after", `${this.tagName}.${this.className}`); }
    };
    const top = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
    Object.defineProperty(Element.prototype, "scrollTop", {
      ...top,
      set(value) {
        if (this === scroller) capture("set-scroll-before", String(value));
        top.set.call(this, value);
        if (this === scroller) capture("set-scroll-after", String(value));
      },
    });
    for (const name of ["collapse", "extend", "setBaseAndExtent", "removeAllRanges", "addRange"]) {
      const original = Selection.prototype[name];
      Selection.prototype[name] = function(...args) {
        capture(`selection-${name}-before`);
        try { return original.apply(this, args); }
        finally { capture(`selection-${name}-after`); }
      };
    }
    for (const name of ["scroll", "focusin", "focusout", "selectionchange", "transitionend"])
      document.addEventListener(name, event => capture(name, event.target?.className ?? ""), true);
    capture("installed");
  });
}
