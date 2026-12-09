import { test, expect, fs, path, root, openFixture, chooseView, primaryModifier, openTableTools } from "./fixture.mjs";

const source = "| Name | State | Owner |\n| --- | --- | --- |\n| A | Draft | One |\n| B | Ready | Two |\n\nTail paragraph.\n";
const tools = page => page.getByRole("menu", { name: "Table actions", exact: true });

test("tables align with paragraph edges without losing row or column controls", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openFixture(page, "Table-aligned.md", source);
  const table = page.locator(".folio-table-wrapper");
  for (const width of [390, 650, 651, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    await expect.poll(() => page.evaluate(() => {
      const paragraph = document.querySelector(".ProseMirror > p").getBoundingClientRect();
      const frame = document.querySelector(".folio-table-scroll").getBoundingClientRect();
      return Math.max(Math.abs(frame.left - paragraph.left), Math.abs(frame.right - paragraph.right));
    })).toBeLessThan(1);
    await table.locator("th").first().click();
    const row = table.getByRole("button", { name: "Row actions", exact: true });
    await expect(row).toBeVisible();
    const clearance = await row.evaluate(node => {
      const handle = node.getBoundingClientRect();
      const viewport = document.querySelector(".folio-live-scroll").getBoundingClientRect();
      const frame = node.parentElement.querySelector(".folio-table-scroll").getBoundingClientRect();
      return [handle.left - viewport.left, frame.left - handle.right];
    });
    expect(clearance.every(gap => gap >= 0)).toBe(true);
    for (const axis of ["row", "column"]) {
      const menu = await openTableTools(page, 0, axis);
      await expect(menu.getByRole("menuitem", { name: axis === "row" ? "Insert above" : "Insert left", exact: true })).toBeVisible();
      const danger = menu.getByRole("group", { name: "Destructive table actions" });
      await expect(danger.getByRole("menuitem")).toHaveCount(2);
      await expect(danger.getByRole("menuitem", { name: "Clear contents", exact: true })).toBeVisible();
      await expect(danger).toHaveCSS("border-top-width", "1px");
      await menu.press("Escape");
    }
    expect(await page.locator(".folio-live-scroll").evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThan(2);
  }
  await expect(page.locator("#editor")).toHaveValue(source);
});

test("wide tables scroll locally and keep wrap and dragged column widths without editing Markdown", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 800 });
  const words = "word ".repeat(36).trim();
  const note = `| A | B | C | D |\n| --- | --- | --- | --- |\n| ${words} | short | ok | tail |\n\nAfter.\n`;
  await openFixture(page, "Local-table-layout.md", note);
  const wrap = page.getByRole("menuitemcheckbox", { name: "Wrap text" });
  await openTableTools(page, 0, "table");
  await expect(wrap).toHaveAttribute("aria-checked","true");
  await wrap.click();
  await expect(wrap).toHaveAttribute("aria-checked","false");
  await tools(page).press("Escape");
  await page.setViewportSize({ width: 390, height: 800 });
  const scroll = page.locator(".folio-table-scroll");
  const cell = scroll.locator("th").first();
  const separator = scroll.getByRole("separator", { name: "Resize column 1", exact: true });
  const before = await cell.boundingBox();
  await separator.scrollIntoViewIfNeeded();
  const edge = await separator.boundingBox();
  await page.mouse.move(edge.x + edge.width / 2, edge.y + edge.height / 2);
  await page.mouse.down();
  await page.mouse.move(edge.x + edge.width / 2 - 64, edge.y + edge.height / 2, {steps: 5});
  await page.mouse.up();
  await expect.poll(async () => Math.abs((await cell.boundingBox()).width - before.width + 64)).toBeLessThan(3);
  await separator.focus();
  await separator.press("ArrowLeft");
  const savedWidth = (await cell.boundingBox()).width;
  expect(savedWidth).toBeLessThan(before.width - 68);
  for (const view of ["preview", "rich"]) {
    await chooseView(page, view);
    const scroller = page.locator(view === "rich" ? ".folio-table-scroll" : ".folio-reading-table");
    await expect(scroller.locator("table")).toHaveAttribute("data-wrap", "false");
    expect(Math.abs((await scroller.locator("th").first().boundingBox()).width - savedWidth)).toBeLessThan(2);
    const amount = await scroller.evaluate(node => { node.scrollLeft = 90; return node.scrollLeft; });
    expect(amount).toBeGreaterThan(0);
    expect(await page.locator(view === "rich" ? ".folio-live-scroll" : "#preview").evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThan(2);
  }
  await page.reload();
  await expect(scroll.locator("table")).toHaveAttribute("data-wrap", "false");
  expect(Math.abs((await cell.boundingBox()).width - savedWidth)).toBeLessThan(2);
  await page.setViewportSize({ width: 900, height: 800 });
  await openTableTools(page, 0, "table");
  await wrap.click();
  await tools(page).getByRole("menuitem", {name:"Reset widths"}).click();
  await expect(scroll.locator("td p").first()).toHaveCSS("white-space", "pre-wrap");
  await expect(page.locator("#editor")).toHaveValue(note);
  expect(await fs.readFile(path.join(root,"Local-table-layout.md"),"utf8")).toBe(note);
});

async function capture(page, name, browserName) {
  if (browserName !== "webkit") await page.screenshot({ path: test.info().outputPath(`${name}.png`), caret: "initial" });
}

for (const width of [1440, 390]) {
  test(`table header and edge regions remain distinct at ${width}px`, async ({ page, browserName }) => {
    await page.setViewportSize({ width, height: 844 });
    await openFixture(page, `Table-regions-${width}.md`, source);
    const table = page.locator(".folio-table-wrapper");
    const row = table.locator(".folio-table-add-row");
    const column = table.locator(".folio-table-add-column");
    const whole = page.locator(".folio-block-grip");
    await page.locator(".ProseMirror > p").last().click();
    const header = await table.locator("th").first().evaluate(node => getComputedStyle(node).backgroundColor);
    expect(header).not.toBe("rgba(0, 0, 0, 0)");
    expect(header).not.toBe(await table.locator("td").first().evaluate(node => getComputedStyle(node).backgroundColor));
    await page.mouse.click(5, 5);
    await table.locator("td").first().hover();
    await expect(whole).toBeHidden();
    await table.locator("td").first().click();
    if (width > 650) {
      await expect(whole).toBeVisible();
      await expect(whole).toHaveAttribute("aria-label", "Table actions");
    } else await expect(whole).toBeHidden();
    await expect(row).toHaveCSS("opacity", "0");
    await expect(column).toHaveCSS("opacity", "0");
    await capture(page, `table-hover-whole-handle-${width}`, browserName);
    await table.locator(".folio-table-add-region-row").hover();
    await expect(row).toHaveCSS("opacity", "1");
    await expect(column).toHaveCSS("opacity", "0");
    await capture(page, `table-row-region-${width}`, browserName);
    await table.locator(".folio-table-add-region-column").hover();
    await expect(column).toHaveCSS("opacity", "1");
    await expect(row).toHaveCSS("opacity", "0");
    await capture(page, `table-column-region-${width}`, browserName);
    await page.mouse.move(5, 5);
    await page.mouse.click(5, 5);
    await expect(whole).toBeHidden();
    await expect(row).toHaveCSS("opacity", "0");
    await expect(column).toHaveCSS("opacity", "0");
    await chooseView(page, "preview");
    expect(await page.locator("#preview th").first().evaluate(node => getComputedStyle(node).backgroundColor)).toBe(header);
  });
}

test("whole-table handle applies settings, deletes, duplicates and exports without losing data", async ({ page, browserName }) => {
  await openFixture(page, "Table-whole-actions.md", source);
  await page.evaluate(() => {
    window.tableCopies = [];
    Object.defineProperty(navigator.clipboard, "writeText", {
      configurable: true, value: async value => { window.tableCopies.push(value); },
    });
  });
  const tables = page.locator(".folio-table-wrapper");
  const menu = tools(page);
  await page.locator(".ProseMirror > p").last().click();
  await openTableTools(page, 0, "table");
  await expect(menu.locator(".folio-table-menu-heading")).toHaveCount(0);
  await expect(menu.getByRole("menuitem", { name: "Delete", exact: true })).toBeVisible();
  await expect(menu.getByRole("menuitemradio")).toHaveCount(3);
  await expect(menu.getByRole("combobox")).toHaveCount(0);
  await capture(page, "whole-table-settings-menu", browserName);
  await menu.getByRole("menuitemradio", { name: "Align center", exact: true }).click();
  expect(await tables.locator("th, td").evaluateAll(nodes => nodes.every(node => getComputedStyle(node).textAlign === "center"))).toBe(true);
  await openTableTools(page, 0, "table");
  await menu.getByRole("menuitem", { name: "Clear contents", exact: true }).click();
  await expect(tables.locator("th, td")).toHaveText(Array(9).fill(""));
  await page.keyboard.press(`${primaryModifier}+z`);
  await expect(tables.locator("td")).toHaveText(["A", "Draft", "One", "B", "Ready", "Two"]);
  await openTableTools(page, 0, "table");
  await menu.getByRole("menuitem", { name: "Duplicate", exact: true }).click();
  await expect(tables).toHaveCount(2);
  await openTableTools(page, 1, "table");
  await menu.getByRole("menuitem", { name: "Delete", exact: true }).click();
  await expect(tables).toHaveCount(1);
  await page.keyboard.press(`${primaryModifier}+z`);
  await expect(tables).toHaveCount(2);
  await page.keyboard.press(`${primaryModifier}+z`);
  await expect(tables).toHaveCount(1);
  await openTableTools(page, 0, "table");
  await menu.locator(".folio-table-export > summary").click();
  await menu.getByRole("button", { name: "Copy table as CSV", exact: true }).click();
  expect(await page.evaluate(() => window.tableCopies.at(-1))).toBe("Name,State,Owner\r\nA,Draft,One\r\nB,Ready,Two\r\n");
  await menu.press("Escape");
  await page.keyboard.press(`${primaryModifier}+s`);
  await expect(page.locator("#dirty-indicator")).toHaveAttribute("data-state", "saved");
  expect(await fs.readFile(path.join(root, "Table-whole-actions.md"), "utf8")).toContain("Draft");
  await page.reload();
  await expect(tables.locator("td")).toHaveText(["A", "Draft", "One", "B", "Ready", "Two"]);
  expect(await tables.locator("th, td").evaluateAll(nodes => nodes.every(node => getComputedStyle(node).textAlign === "center"))).toBe(true);
  await page.setViewportSize({ width: 651, height: 450 });
  await openTableTools(page, 0, "table");
  await menu.locator(".folio-table-export > summary").click();
  await expect.poll(async () => {
    const popup = await menu.boundingBox();
    const viewport = await page.locator(".folio-live-scroll").boundingBox();
    return popup.y >= viewport.y && popup.y + popup.height <= viewport.y + viewport.height;
  }).toBe(true);
  const popup = await menu.boundingBox();
  const viewport = await page.locator(".folio-live-scroll").boundingBox();
  expect(popup.y).toBeGreaterThanOrEqual(viewport.y);
  expect(popup.y + popup.height).toBeLessThanOrEqual(viewport.y + viewport.height);
  expect(popup.x + popup.width).toBeLessThanOrEqual(643);
  await capture(page, "whole-table-settings-short-viewport", browserName);
});

test("alignment uses consistent vertical menu rows and Escape exits cell selection without changing Markdown", async ({ page, browserName }) => {
  await openFixture(page, "Table-escape.md", source);
  const table = page.locator(".folio-table-wrapper");
  const cell = table.locator("td").nth(1);
  const outline = table.locator(".folio-table-selection");
  await cell.click();
  await page.mouse.move(5, 5);
  await expect(outline).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(outline).toBeHidden();
  await expect(table).not.toHaveClass(/is-active/);
  await expect(page.locator(".ProseMirror")).not.toBeFocused();
  await expect(page.locator("#editor")).toHaveValue(source);
  await expect(page.locator("#dirty-indicator")).toHaveAttribute("data-state", "saved");
  await capture(page, "table-escape-dismissed", browserName);
  await cell.click();
  await expect(outline).toBeVisible();
  const menu = await openTableTools(page);
  await expect(menu.locator(".folio-table-export")).toBeHidden();
  const style = node => {
    const value = getComputedStyle(node);
    return { font: value.font, padding: value.padding, height: node.getBoundingClientRect().height };
  };
  expect(await menu.getByRole("menuitemradio", { name: "Align center", exact: true }).evaluate(style))
    .toEqual(await menu.getByRole("menuitem", { name: "Insert left", exact: true }).evaluate(style));
  await capture(page, "table-alignment-menu-rows", browserName);
  await menu.getByRole("menuitemradio", { name: "Align right", exact: true }).click();
  await expect(table.locator("th").nth(1)).toHaveCSS("text-align", "right");
  await expect(table.locator("th").first()).toHaveCSS("text-align", "left");
  const changed = await page.locator("#editor").inputValue();
  await page.keyboard.press("Escape");
  await expect(outline).toBeHidden();
  await expect(page.locator("#editor")).toHaveValue(changed);
  await cell.click();
  await expect(outline).toBeVisible();
  await openTableTools(page, 0, "table");
  await menu.press("Escape");
  await expect(outline).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(outline).toBeHidden();
  await expect(page.locator("#editor")).toHaveValue(changed);
});

test("Copy as belongs only to the whole-table block menu, not row or column menus", async ({ page }) => {
  await openFixture(page, "Table-copy-scope.md", source);
  const menu = tools(page);
  for (const axis of ["row", "column", "table", "column", "row"]) {
    await openTableTools(page, 0, axis);
    if (axis === "table") await expect(menu.locator(".folio-table-export > summary")).toBeVisible();
    else {
      await expect(menu.locator(".folio-table-export")).toBeHidden();
      await expect(menu.getByText("Copy table as", { exact: true })).toBeHidden();
    }
  }
});

test("the whole-table menu preserves an existing column selection rather than expanding it", async ({ page }) => {
  await openFixture(page, "Table-preserved-axis-selection.md", source);
  const table = page.locator(".folio-table-wrapper");
  await table.locator("td").first().click();
  await openTableTools(page, 0, "column");
  await expect(table.locator(".selectedCell")).toHaveCount(3);
  await expect.poll(async () => {
    const height = await table.locator(".selectedCell").evaluateAll(cells => {
      const bounds = cells.map(cell => cell.getBoundingClientRect());
      return Math.max(...bounds.map(rect => rect.bottom)) - Math.min(...bounds.map(rect => rect.top));
    });
    return Math.abs((await table.locator(".folio-table-selection").boundingBox()).height - height);
  }).toBeLessThan(1);
  const before = await table.locator(".folio-table-selection").boundingBox();
  const grip = page.locator(".folio-block-grip");
  await grip.click();
  const menu = tools(page);
  await expect(menu.getByRole("menuitemcheckbox", { name: "Wrap text" })).toBeVisible();
  await expect(table.locator(".selectedCell")).toHaveCount(3);
  expect(await table.locator(".folio-table-selection").boundingBox()).toEqual(before);
  await grip.click();
  await expect(menu).toBeHidden();
  await expect(table.locator(".selectedCell")).toHaveCount(3);
  await page.keyboard.press("Escape");
  await expect(table.locator(".folio-table-selection")).toBeHidden();
  await expect(page.locator("#editor")).toHaveValue(source);
});

test("the whole-table menu follows its grip while scrolling without moving the caret into the table", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 600 });
  await openFixture(page, "Table-menu-scroll.md", "Before.\n\n" + source + "\nTail.\n\n".repeat(25));
  await page.locator(".ProseMirror > p").first().click();
  const table = page.locator(".folio-table-wrapper");
  const menu = await openTableTools(page, 0, "table");
  await expect(table.locator(".folio-table-selection")).toBeHidden();
  await page.locator(".folio-live-scroll").evaluate(node => { node.scrollTop += 28; });
  await expect.poll(async () => {
    const popup = await menu.boundingBox();
    const grip = await page.locator(".folio-block-grip").boundingBox();
    return Math.abs(popup.y - grip.y - grip.height - 6);
  }).toBeLessThan(1);
  await expect(table.locator(".selectedCell")).toHaveCount(0);
  await expect(table.locator(".folio-table-selection")).toBeHidden();
});

test("wide tables scroll horizontally by default in Live and Read views without overflowing the page", async ({ page }) => {
  const wide = [
    "| 指标名称 | 基线特征 (均值±标准差) | 粗模型 HR (95% CI) | 多因素模型 1 HR (95% CI) | 多因素模型 2 HR (95% CI) | 亚组敏感性分析说明 |",
    "| --- | --- | --- | --- | --- | --- |",
    "| 心血管事件 | 124.5 ± 18.2 | 1.32 (1.14–1.52) | 1.24 (1.08–1.42) | 1.19 (1.03–1.37) | 校正年龄性别后仍显著 |",
    "",
    "| Service | Endpoint | Token | Status |",
    "| --- | --- | --- | --- |",
    "| Sync | https://folio.example.com/api/v1/workspaces/default/documents/wide-table-horizontal-scroll-endpoint | sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08 | Active |",
    "",
    "Tail.\n\n".repeat(45),
    "",
  ].join("\n");
  await openFixture(page, "Wide-table-scroll.md", wide);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 844 });
    for (const view of ["rich", "preview"]) {
      await chooseView(page, view);
      const scrollers = page.locator(view === "rich" ? ".folio-table-scroll" : ".folio-reading-table");
      await expect(scrollers).toHaveCount(2);
      for (const index of [0, 1]) {
        const scroller = scrollers.nth(index);
        await expect.poll(() => scroller.evaluate(node => node.scrollWidth > node.clientWidth + 20)).toBe(true);
        await expect(scroller).toHaveCSS("overscroll-behavior-x", "none");
        await expect(scroller).toHaveCSS("scrollbar-width", "thin");
        const moved = await scroller.evaluate(node => { node.scrollLeft = 120; return node.scrollLeft; });
        expect(moved).toBeGreaterThan(20);
      }
      const outer = page.locator(view === "rich" ? ".folio-live-scroll" : "#preview");
      expect(await outer.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThan(2);
      await outer.evaluate(node => { node.scrollTop = 0; });
      await scrollers.first().hover();
      await page.mouse.wheel(0, 210);
      await expect.poll(() => outer.evaluate(node => node.scrollTop)).toBeGreaterThan(0);
    }
  }
});
