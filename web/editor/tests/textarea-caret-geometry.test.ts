import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { chromium } from "@playwright/test";
import { transform } from "esbuild";
import type { createTextareaCaretGeometry } from "../src/textarea-caret-geometry.ts";

declare global {
  interface Window {
    caretFixture: { createTextareaCaretGeometry: typeof createTextareaCaretGeometry };
    geometry: ReturnType<typeof createTextareaCaretGeometry>;
  }
}

const executablePath = process.env.FOLIO_TEST_BROWSER;
test(
  "native peer carets share viewport layout and follow textarea hit testing",
  {
    skip: !existsSync(executablePath ?? chromium.executablePath()),
  },
  async () => {
    const browser = await chromium.launch({ executablePath });
    try {
      const page = await browser.newPage();
      await page.setContent(`<meta http-equiv="Content-Security-Policy" content="style-src 'nonce-geometry'">
      <style nonce="geometry">textarea {width:213.5px;height:135px;padding:8px 13px;border:2px solid;
        margin:20px;box-sizing:border-box;font:15.5px/1.76 monospace;tab-size:4}</style><textarea></textarea>`);
      const source = await readFile(new URL("../src/textarea-caret-geometry.ts", import.meta.url), "utf8");
      const { code } = await transform(source, { loader: "ts", format: "iife", globalName: "caretFixture" });
      await page.addScriptTag({ content: code });
      const area = page.locator("textarea");
      const counts = await area.evaluate((textarea: HTMLTextAreaElement) => {
        const geometry = (window.geometry = window.caretFixture.createTextareaCaretGeometry(textarea));
        textarea.value =
          "alpha\nbravo\ncharlie\n" + "Long wrapped paragraph 😀 中文. ".repeat(20).concat("\n\n").repeat(60);
        const before = document.body.childElementCount;
        const bounds = textarea.getBoundingClientRect();
        const [invisible] = geometry.measure([textarea.value.length - 1], bounds, true);
        const coldOffscreen = document.body.childElementCount === before && invisible === null;
        const measured: number[] = [];
        const original = Range.prototype.getClientRects;
        Range.prototype.getClientRects = function () {
          measured.push(this.endOffset - this.startOffset);
          return original.call(this);
        };
        try {
          const [alpha, bravo, duplicate, tail] = geometry.measure([1, 7, 7, textarea.value.length], bounds, true);
          const mirror = document.body.lastElementChild!;
          const observer = new MutationObserver(() => {});
          observer.observe(mirror, { subtree: true, childList: true, characterData: true });
          textarea.value += "Sparse change after all visible peers";
          const [same] = geometry.measure([1, 7], bounds, true);
          const changes = observer.takeRecords().length;
          observer.disconnect();
          return {
            coldOffscreen,
            geometry: !!alpha && !!bravo && bravo.top > alpha.top && !!same && alpha.left === same.left,
            duplicate: bravo === duplicate,
            clipped: tail === null,
            measured,
            changes,
            mirrored: mirror.textContent?.length ?? Infinity,
          };
        } finally {
          Range.prototype.getClientRects = original;
        }
      });
      assert.ok(counts.coldOffscreen && counts.clipped && counts.geometry && counts.duplicate);
      assert.deepEqual(counts.measured, [0, 0, 0, 0]);
      assert.equal(counts.changes, 0);
      assert.ok(counts.mirrored < 100);

      const sparse = await area.evaluate((el: HTMLTextAreaElement) => {
        el.value = Array.from({ length: 150 }, (_, i) => `paragraph ${i}`).join("\n");
        const bounds = el.getBoundingClientRect();
        const [before] = window.geometry.measure([el.value.length - 2], bounds, false);
        const mirror = document.body.lastElementChild!;
        const cleanTail = mirror.lastElementChild;
        el.value = el.value.replace("paragraph 8\n", "a\nb\nc\n");
        const [after] = window.geometry.measure([el.value.length - 2], bounds, false);
        const line = parseFloat(getComputedStyle(el).lineHeight);
        return (
          cleanTail === mirror.lastElementChild &&
          !!after &&
          !!before &&
          after.left === before.left &&
          Math.abs(after.top - before.top - 2 * line) < 1
        );
      });
      assert.ok(sparse, "a distant caret shifts two lines without rebuilding its paragraph");

      const text = "one\tABC\nאבגדה xyz\n\n  \n" + "中文a😀 word ".repeat(5) + "\nlast\n";
      await area.fill(text);
      for (const [dir, wrap, width, font] of [
        ["ltr", "soft", "213.5px", "15.5px"],
        ["auto", "soft", "170px", "17px"],
        ["rtl", "off", "160px", "13px"],
      ]) {
        await area.evaluate(
          (el: HTMLTextAreaElement, values) => {
            [el.dir, el.wrap, el.style.width, el.style.fontSize] = values;
          },
          [dir, wrap, width, font],
        );
        for (const offset of [
          text.indexOf("B"),
          text.indexOf("ג"),
          text.indexOf("\n\n") + 1,
          text.indexOf("  \n") + 2,
          text.lastIndexOf("文"),
          text.indexOf("last") + 2,
          text.length,
        ]) {
          const point = await area.evaluate((el: HTMLTextAreaElement, offset) => {
            const bounds = el.getBoundingClientRect();
            const caret = window.geometry.measure([offset], bounds, false)[0]!;
            el.scrollTop += caret.top - bounds.top - 40;
            el.scrollLeft += caret.left - bounds.left - 80;
            const { left, top } = window.geometry.measure([offset], bounds, true)[0]!;
            return { x: left, y: top + 6 };
          }, offset);
          await page.mouse.click(point.x, point.y);
          assert.equal(
            await area.evaluate((el: HTMLTextAreaElement) => el.selectionStart),
            offset,
            `${dir}/${wrap}: ${offset}`,
          );
        }
      }
      const removed = await page.evaluate(() => {
        const count = document.body.childElementCount;
        window.geometry.destroy();
        return count - document.body.childElementCount;
      });
      assert.equal(removed, 1);
    } finally {
      await browser.close();
    }
  },
);
