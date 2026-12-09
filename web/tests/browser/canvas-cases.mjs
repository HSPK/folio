import { test, expect, openFixture, chooseView, openSettingsDialog } from "./fixture.mjs";

const source = "# A canvas for your thoughts\n\nThe document belongs on the canvas, not in a card.\n\n## Next\n\nKeep writing.\n";

for (const theme of ["light", "dark"]) {
  test(`canvas keeps writing frameless and chrome in floating panels in ${theme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: theme });
    await openFixture(page, `Canvas-${theme}.md`, source);
    const sidebar = page.locator("#sidebar");
    await expect(sidebar).toBeVisible();
    const sidebarStyle = await sidebar.evaluate(node => {
      const style = getComputedStyle(node);
      const bounds = node.getBoundingClientRect();
      return {
        radius: parseFloat(style.borderRadius),
        borderRight: parseFloat(style.borderRightWidth),
        left: bounds.left,
        top: bounds.top,
      };
    });
    expect(sidebarStyle).toEqual({ radius: 0, borderRight: 1, left: 0, top: 0 });
    const morePanel = page.locator("#more-menu > button");
    await expect(morePanel).toBeVisible();
    const moreAppearance = await morePanel.evaluate(node => {
      const style = getComputedStyle(node);
      const bounds = node.getBoundingClientRect();
      return {
        radius: parseFloat(style.borderRadius),
        border: parseFloat(style.borderTopWidth),
        inset: Math.min(bounds.left, bounds.top, innerWidth - bounds.right, innerHeight - bounds.bottom),
      };
    });
    expect(moreAppearance.radius).toBeGreaterThanOrEqual(12);
    expect(moreAppearance.border).toBe(0);
    expect(moreAppearance.inset).toBeGreaterThanOrEqual(8);
    await expect(page.locator(".document-area > header")).toHaveCount(0);
    await expect(page.locator("#sidebar-toggle")).toBeHidden();
    const hideBox = await page.locator("#sidebar-hide").boundingBox();
    await page.locator("#sidebar-hide").click();
    await expect(page.locator("#sidebar-toggle")).toBeVisible();
    const toggleBox = await page.locator("#sidebar-toggle").boundingBox();
    expect(toggleBox).toEqual(hideBox);
    await page.locator("#sidebar-toggle").click();
    await expect(page.locator("#sidebar-toggle")).toBeHidden();
    const more = page.locator("#more-menu > button");
    await expect(more).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await more.hover();
    await expect(more).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    const trigger = await page.locator("#more-menu > button").boundingBox();
    expect(trigger.height).toBe(trigger.width);
    expect(page.viewportSize().width - trigger.x - trigger.width).toBeLessThan(24);
    expect(trigger.y).toBeLessThan(24);
    for (const selector of [".document-area", "#document-panes", ".folio-live-page"]) {
      await expect(page.locator(selector)).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await expect(page.locator(selector)).toHaveCSS("box-shadow", "none");
      await expect(page.locator(selector)).toHaveCSS("border-top-width", "0px");
    }
    for (const view of ["editor", "preview", "split", "rich"]) {
      await chooseView(page, view);
      await expect(page.locator("#editor")).toHaveValue(source);
      const surface = page.locator(view === "rich" ? ".folio-live-page" : view === "preview" ? "#preview" : "#editor");
      await expect(surface).toBeVisible();
      await expect(surface).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    }
    await page.screenshot({ path: test.info().outputPath(`canvas-${theme}.png`), animations: "disabled" });
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator("#sidebar")).toBeHidden();
    await page.locator("#sidebar-toggle").click();
    await expect(page.locator("#sidebar")).toBeVisible();
    await expect(page.locator("#sidebar")).toHaveCSS("transform", "matrix(1, 0, 0, 1, 0, 0)");
    const narrow = await page.locator("#sidebar").boundingBox();
    expect(narrow.x).toBe(0);
    expect(narrow.y).toBe(0);
    expect(narrow.y + narrow.height).toBe(844);
    await page.locator("#sidebar-hide").click();
    await expect(page.locator("#sidebar")).toBeHidden();
    expect(await page.locator("#sidebar").evaluate(node => node.inert)).toBe(true);
    await expect(page.locator(".ProseMirror")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: test.info().outputPath(`canvas-${theme}-narrow.png`), animations: "disabled" });
  });
}

test("Live and Read keep the same paragraph and heading spacing at either density", async ({ page }) => {
  await openFixture(page, "Document-spacing.md", source);
  let previous;
  for (const density of ["comfortable", "compact"]) {
    await page.locator("html").evaluate((node, value) => { node.dataset.density = value; }, density);
    const spacing = async root => {
      await expect(root.locator("h2")).toHaveText("Next");
      return root.evaluate(node => {
        const p = getComputedStyle(node.querySelector("p"));
        return [parseFloat(p.marginBottom), parseFloat(getComputedStyle(node.querySelector("h2")).marginTop), p.lineHeight];
      });
    };
    await chooseView(page, "rich");
    const live = await spacing(page.locator(".ProseMirror"));
    await chooseView(page, "preview");
    expect(await spacing(page.locator("#preview"))).toEqual(live);
    if (previous) {
      expect(live[0]).toBeLessThan(previous[0]);
      expect(live[1]).toBeLessThan(previous[1]);
      expect(live[2]).toBe(previous[2]);
    }
    previous = live;
  }
});

test("action menus fit visible options and follow the canvas theme", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce", colorScheme: "light" });
  await page.locator("#new-menu > button").click();
  const newMenu = page.locator("#new-menu-panel");
  const width = async panel => (await panel.boundingBox()).width;
  const compact = await width(newMenu);
  expect(compact).toBeLessThan(160);
  const option = newMenu.locator("#new-folder");
  await option.evaluate(node => node.append(" with a much longer label"));
  expect(await width(newMenu)).toBeGreaterThan(compact);
  await option.evaluate(node => { node.hidden = true; });
  expect(await width(newMenu)).toBeLessThanOrEqual(compact);
  await page.keyboard.press("Escape");
  await page.locator("#more-menu > button").click();
  const more = page.locator("#more-actions-panel");
  const before = await width(more);
  await page.locator("#document-name").evaluate(node => { node.textContent = "long title ".repeat(100); });
  expect(await width(more)).toBe(before);
  const fill = () => more.evaluate(node => getComputedStyle(node).backgroundColor);
  const light = await fill();
  expect(light).not.toBe("rgba(0, 0, 0, 0)");
  await page.emulateMedia({ colorScheme: "dark" });
  await expect.poll(fill).not.toBe(light);
  await page.keyboard.press("Escape");
  await expect(more).toBeHidden();
  await page.setViewportSize({ width: 320, height: 480 });
  await page.locator("#more-menu > button").click();
  await expect(page.locator("#settings-open")).toBeInViewport();
  expect(await more.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
});

test("canvas panels fade on both entry and exit without delaying sidebar state or editor input", async ({ page }) => {
  await openFixture(page, "Canvas-motion.md", source);
  const transitions = await page.evaluate(() => {
    document.getElementById("sidebar-hide").click();
    const sidebar = document.getElementById("sidebar");
    getComputedStyle(sidebar).opacity;
    return {
      closed: document.body.dataset.sidebar === "closed",
      inert: sidebar.inert,
      fades: sidebar.getAnimations().some(animation => animation.transitionProperty === "opacity"),
    };
  });
  expect(transitions).toEqual({ closed: true, inert: true, fades: true });
  await expect(page.locator("#sidebar")).toBeHidden();
  await page.locator("#sidebar-toggle").click();
  await expect(page.locator("#sidebar")).toBeVisible();
  await expect(page.locator("#sidebar")).toHaveCSS("opacity", "1");
  await page.locator("#more-menu > button").click();
  const menuPanel = page.locator("#more-actions-panel");
  const originalPanel = await menuPanel.elementHandle();
  await expect(menuPanel).toHaveCSS("opacity", "1");
  const menuExit = await menuPanel.evaluate(node => {
    node.hidePopover();
    getComputedStyle(node).opacity;
    return { inert: node.inert, fades: node.getAnimations().some(animation => animation.transitionProperty === "opacity") };
  });
  expect(menuExit).toEqual({ inert: true, fades: true });
  await expect(menuPanel).toBeHidden();
  await page.locator("#more-menu > button").click();
  expect(await menuPanel.evaluate((node, previous) => node === previous, originalPanel)).toBe(true);
  expect(await menuPanel.evaluate(node => node.inert)).toBe(false);
  await page.keyboard.press("Escape");
  await expect(menuPanel).toBeHidden();
  await openSettingsDialog(page);
  await expect(page.locator("#settings-dialog")).toHaveCSS("opacity", "1");
  const closing = await page.locator("#settings-dialog").evaluate(node => {
    node.close();
    getComputedStyle(node).opacity;
    return { closed: !node.open, fades: node.getAnimations().some(animation => animation.transitionProperty === "opacity") };
  });
  expect(closing).toEqual({ closed: true, fades: true });
  await expect(page.locator("#settings-dialog")).toBeHidden();
  await page.locator(".ProseMirror > p").first().click();
  await page.keyboard.press("End");
  await page.keyboard.insertText(" Still editable.");
  await expect(page.locator(".ProseMirror")).toContainText("Still editable.");
});

for (const view of ["rich", "editor"]) {
  test(`desktop sidebar reverses from the painted ${view} text position without rewrapping every frame`, async ({ page }) => {
    await openFixture(page, `Dock-${view}.md`, source.repeat(70));
    await chooseView(page, view);
    const motion = await page.evaluate(async view => {
      const pane = document.getElementById("document-panes");
      const text = view === "rich" ? pane.querySelector(".folio-live-page") : document.getElementById("editor");
      const x = () => text.getBoundingClientRect().left + parseFloat(getComputedStyle(text).paddingLeft);
      const sidebar = document.getElementById("sidebar");
      const original = x(), width = pane.clientWidth;
      document.getElementById("sidebar-hide").focus();
      document.getElementById("sidebar-hide").click();
      const closeStart = x(), closedWidth = pane.clientWidth;
      const tracks = [...pane.getAnimations(), ...sidebar.getAnimations()];
      for (const track of tracks) track.pause();
      const widths = [];
      for (const progress of [.15, .35, .55]) {
        for (const track of tracks) track.currentTime = track.effect.getTiming().duration * progress;
        widths.push(pane.clientWidth);
      }
      const closeMid = x(), drawerMid = sidebar.getBoundingClientRect().left;
      document.getElementById("sidebar-toggle").click();
      const reopenStart = x(), reopenWidth = pane.clientWidth;
      await Promise.all(pane.getAnimations().map(anim => anim.finished));
      return { original, width, closeStart, closedWidth, widths, closeMid, drawerMid, reopenStart, reopenWidth, end: x() };
    }, view);
    expect(motion.closeStart).toBeCloseTo(motion.original, 0);
    expect(motion.closeMid).toBeLessThan(motion.original - 2);
    expect(motion.drawerMid).toBeLessThan(0);
    expect(motion.closedWidth).toBeGreaterThan(motion.width + 150);
    expect(motion.widths.every(width => width === motion.closedWidth)).toBe(true);
    expect(motion.reopenWidth).toBe(motion.width);
    expect(motion.reopenStart).toBeCloseTo(motion.closeMid, 0);
    expect(motion.end).toBeCloseTo(motion.original, 0);
    await expect(page.locator("#sidebar-hide")).toBeFocused();
  });
}

test("a touch drawer tracks the finger, cancels cleanly and closes on a short flick without moving the editor", async ({ browser, browserName }) => {
  test.skip(browserName !== "chromium", "Trusted touch input uses CDP");
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
  try {
    const page = await context.newPage();
    await openFixture(page, "Touch-drawer.md", source);
    await page.locator("#sidebar-toggle").tap();
    const sidebar = page.locator("#sidebar");
    await expect(sidebar).toHaveCSS("transform", "matrix(1, 0, 0, 1, 0, 0)");
    const bounds = await sidebar.boundingBox();
    const doc = await page.locator("#document-panes").boundingBox();
    const cdp = await context.newCDPSession(page);
    const touch = (type, dx, timestamp) => cdp.send("Input.dispatchTouchEvent", { type, timestamp,
      touchPoints: dx === undefined ? [] : [{ x: bounds.x + bounds.width - 30 + dx, y: bounds.y + 22 }] });
    await touch("touchStart", 0);
    await touch("touchMove", -32);
    await expect.poll(async () => Math.round((await sidebar.boundingBox()).x - bounds.x)).toBe(-32);
    expect(await page.locator("#document-panes").boundingBox()).toEqual(doc);
    await touch("touchCancel");
    await expect(sidebar).toHaveCSS("transform", "matrix(1, 0, 0, 1, 0, 0)");
    const time = Date.now() / 1000 - 1;
    await touch("touchStart", 0, time);
    await touch("touchMove", -35, time + .22);
    await touch("touchEnd", undefined, time + .36);
    await expect(sidebar).toHaveCSS("transform", "matrix(1, 0, 0, 1, 0, 0)");
    await touch("touchStart", 0, time + .5);
    await touch("touchMove", -35, time + .53);
    await touch("touchEnd", undefined, time + .55);
    await expect(page.locator("body")).toHaveAttribute("data-sidebar","closed");
    await expect(sidebar).toBeHidden();
    await expect(sidebar).toHaveJSProperty("inert", true);
    expect(await page.locator("#document-panes").boundingBox()).toEqual(doc);
  } finally { await context.close(); }
});

for (const preference of ["system", "application"]) {
  test(`canvas motion respects the ${preference} reduced-motion preference`, async ({ page }) => {
    if (preference === "system") await page.emulateMedia({ reducedMotion: "reduce" });
    else await page.locator("html").evaluate(node => { node.dataset.reducedMotion = "true"; });
    for (const selector of ["#sidebar", "#more-menu > button", "#outline-panel"]) {
      const durations = await page.locator(selector).evaluate(node => getComputedStyle(node).transitionDuration);
      expect(durations.split(",").every(value => parseFloat(value) === 0)).toBe(true);
    }

    expect(await page.evaluate(() => {
      document.getElementById("sidebar-hide").click();
      const pane = document.getElementById("document-panes");
      return pane.getAnimations().length;
    })).toBe(0);
    await page.locator("#sidebar-toggle").click();
    await openSettingsDialog(page);
    await expect(page.locator("#settings-dialog")).toHaveCSS("opacity", "1");
    const animations = await page.locator("#settings-dialog").evaluate(node =>
      node.getAnimations({ subtree: true }).filter(animation => Number(animation.effect.getTiming().duration) > 0).length);
    expect(animations).toBe(0);
    await page.keyboard.press("Escape");
    await expect(page.locator("#settings-dialog")).toBeHidden();
  });
}

test("touch scrolling stops at the outline and document edges without moving the page", async ({ browser, browserName }) => {
  test.skip(browserName !== "chromium", "Uses trusted touch input via CDP");
  const context = await browser.newContext({ viewport: { width: 390, height: 640 }, hasTouch: true, isMobile: true });
  try {
    const page = await context.newPage();
    await openFixture(page, "Touch-scroll.md", Array.from({length: 75}, (_, i) => `## Section ${i}\n\nText.\n`).join("\n"));
    const cdp = await context.newCDPSession(page);
    const swipe = async (node, distance) => {
      const box = await node.boundingBox();
      const x = Math.round(box.x + box.width / 2), y = Math.round(box.y + box.height / 2);
      const send = (type, offset) => cdp.send("Input.dispatchTouchEvent", {
        type, touchPoints: offset === undefined ? [] : [{x, y: y + offset}],
      });
      await send("touchStart", 0);
      for (let step = 1; step <= 6; step++) await send("touchMove", Math.round(distance * step / 6));
      await send("touchEnd");
    };
    const doc = page.locator(".folio-live-scroll"), outline = page.locator("#outline-scroll");
    const offset = node => node.evaluate(el => el.scrollTop);
    await expect(page.locator("html")).toHaveCSS("overscroll-behavior", "none");
    await expect(doc).toHaveCSS("overscroll-behavior", "none");
    await swipe(doc, -110);
    await expect.poll(() => offset(doc)).toBeGreaterThan(0);
    await doc.evaluate(el => { el.scrollTop = 0; });
    await swipe(doc, 110);
    expect(await offset(doc)).toBe(0);
    await page.locator("#outline-tab").tap();
    await expect(outline).toHaveCSS("overscroll-behavior", "none");
    await swipe(outline, -80);
    await expect.poll(() => offset(outline)).toBeGreaterThan(0);
    const end = await outline.evaluate(el => { el.scrollTop = el.scrollHeight; return el.scrollTop; });
    await swipe(outline, -80);
    expect(await offset(outline)).toBe(end);
    expect(await offset(doc)).toBe(0);
    expect(await page.evaluate(() => [scrollX, scrollY])).toEqual([0, 0]);
  } finally { await context.close(); }
});
