import { test, expect, fs, path, root, openFixture, openImageOptions, openMoreAction, primaryModifier, chooseView, openSettingsDialog } from "./fixture.mjs";
import { collaborativeLibrary } from "./collaboration-cases.mjs";
import { imageFixture } from "./node-tools-cases.mjs";

async function capture(page, name, browserName) {
  if (browserName !== "webkit") await page.screenshot({ path: test.info().outputPath(`${name}.png`), animations: "disabled" });
}

async function uiLibrary(browser, options) {
  const library = await collaborativeLibrary(browser, options);
  try {
    const [page] = library.pages;
    const preferences = await (await page.request.get(new URL("/api/preferences", library.url).href)).json();
    preferences.appearance = { theme: "system", latinFont: "sans-serif", cjkFont: "sans-serif" };
    expect((await page.request.put(new URL("/api/preferences", library.url).href, { data: preferences })).ok()).toBe(true);
    await Promise.all(library.pages.map(page => page.reload()));
    if (library.pages.length > 1) {
      for (const page of library.pages) await expect(page.locator("#collaboration-join")).toHaveAttribute("aria-pressed", "true");
    }
    return library;
  } catch (error) { await library.close(); throw error; }
}

test("image layout buttons preserve pending dimensions when applying custom size", async ({ page, browserName }) => {
  await imageFixture(page, "Image-consistent.md");
  const panel = await openImageOptions(page, { custom: true });
  const width = panel.getByRole("textbox", { name: "Image width", exact: true });
  const layout = panel.getByRole("button", { name: "Image layout center", exact: true });
  await expect(panel.getByRole("combobox")).toHaveCount(0);
  await width.fill("50%");
  await panel.getByRole("button", { name: "Image layout center", exact: true }).click();
  await expect(width).toHaveValue("50%");
  await expect(layout).toHaveAttribute("aria-pressed", "true");
  await capture(page, "image-consistent-custom", browserName);
  await panel.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(page.locator(".folio-inline-image")).toHaveAttribute("data-layout", "center");
  await expect(page.locator("#editor")).toHaveValue(/width:50%;display:block;margin-left:auto;margin-right:auto/);
  await openImageOptions(page, { custom: true });
  await panel.getByRole("button", { name: "Image width 75%", exact: true }).click();
  await expect(width).toHaveValue("75%");
  await expect(layout).toHaveAttribute("aria-pressed", "true");
});

test("coarse-pointer image and link tools keep 44px targets within a narrow viewport", async ({ page, browser }) => {
  await imageFixture(page, "Touch-tools.md");
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
    storageState: await page.context().storageState(),
  });
  try {
    const phone = await context.newPage();
    const url = new URL(page.url());
    url.hash = `token=${await page.evaluate(() => sessionStorage.getItem("folio.connection.token"))}`;
    await phone.goto(url.href);
    expect(await phone.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
    await phone.locator(".folio-inline-image").tap();
    const quick = phone.locator(".folio-image-quick");
    const check = async buttons => {
      const bounds = await buttons.evaluateAll(nodes => nodes.map(node => {
        const { x, width, height } = node.getBoundingClientRect();
        return { x, width, height };
      }));
      expect(bounds.length).toBeGreaterThan(0);
      for (const box of bounds) {
        expect(box.width).toBeGreaterThanOrEqual(44);
        expect(box.height).toBeGreaterThanOrEqual(44);
        expect(box.x).toBeGreaterThanOrEqual(8);
        expect(box.x + box.width).toBeLessThanOrEqual(382);
      }
    };
    await expect(quick).toBeVisible();
    await check(quick.locator(":scope > button"));
    await phone.getByRole("button", { name: "Image size and layout", exact: true }).tap();
    await expect(phone.locator("#folio-image-options")).toBeVisible();
    await check(phone.locator(".folio-image-layouts > button"));
    await expect(phone.locator("#folio-image-options")).toHaveJSProperty("scrollWidth",
      await phone.locator("#folio-image-options").evaluate(node => node.clientWidth));
    await openFixture(phone, "Touch-link-tools.md", "[Guide](https://example.com)\n");
    await phone.locator(".ProseMirror a").tap();
    const links = phone.getByRole("toolbar", { name: "Link actions" });
    await expect(links).toBeVisible();
    await check(links.locator("button"));
  } finally { await context.close(); }
});

test("search keeps pending results inactive and presents readable excerpts with local progress", async ({ browser, browserName }) => {
  const library = await uiLibrary(browser, { participants: 1 });
  let release;
  try {
    const [page] = library.pages;
    await page.setViewportSize({ width: 1440, height: 960 });
    await fs.writeFile(path.join(library.notes, "Zzz.md"), "---\ntitle: Quartz reference\nstatus: review\n---\n\n# Quartz\n\nA **clear** [reference](Other.md).\n");
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.locator('[data-path="Zzz.md"]')).toBeVisible();
    await page.keyboard.press(`${primaryModifier}+p`);
    await expect(page.locator("#search-results button")).toHaveCount(3);
    await expect(page.locator("#search-results")).toHaveAttribute("aria-busy", "false");
    let started;
    const begun = new Promise(resolve => { started = resolve; });
    const held = new Promise(resolve => { release = resolve; });
    await page.route("**/api/search", async route => {
      if (route.request().postDataJSON().query === "quartz") { started(); await held; }
      await route.continue();
    });
    await page.locator("#search-query").fill("quartz");
    await begun;
    await expect(page.locator("#search-message")).toBeVisible();
    await expect(page.locator("#search-dialog #search-message")).toContainText("Searching");
    await expect(page.locator("#status-notices #search-message")).toHaveCount(0);
    await expect(page.locator("#search-results button").first()).toBeDisabled();
    await page.locator("#search-query").press("Enter");
    await expect(page.locator("#search-dialog")).toBeVisible();
    await expect(page.locator("#document-title")).toHaveText("Shared");
    await capture(page, "search-pending", browserName);
    release();
    await expect(page.locator("#search-results button")).toHaveCount(1);
    await expect(page.locator("#search-results button")).toBeEnabled();
    await expect(page.locator(".search-snippet")).toHaveText("Quartz A clear reference.");
    await expect(page.locator(".search-snippet")).not.toContainText("title:");
    await capture(page, "search-readable", browserName);
    await page.locator("#search-query").press("Enter");
    await expect(page.locator("#document-title")).toHaveText("Quartz reference");
    await expect(page.locator(".ProseMirror")).toBeFocused();
    await page.keyboard.press(`${primaryModifier}+p`);
    await page.locator("#search-field").selectOption("metadata");
    await page.locator("#search-query").fill("review");
    await expect(page.locator("#search-results button")).toHaveCount(1);
    await expect(page.locator("#search-results")).toHaveAttribute("aria-busy", "false");
    await expect(page.locator(".search-match-field")).toHaveText("Metadata match");
    await page.locator("#search-query").press("Enter");
    await expect(page.locator("#editor")).toBeFocused();
    expect(await page.locator("#editor").evaluate(node => node.value.slice(node.selectionStart))).toMatch(/^review/);
  } finally { release?.(); await library.close(); }
});

test("properties edit common fields without exposing or rewriting advanced YAML", async ({ page, browserName }) => {
  const source = "---\r\n# Keep the comment\r\ntitle: 'Original'\r\nstatus: draft\r\ntags: [research, UI]\r\ncustom: {x: 1}\r\n---\r\n\r\n# Body\n\nKeep _this spelling_.\r\n";
  await openFixture(page, "Properties.md", source, "Original");
  await expect(page.locator(".folio-property-badge")).toHaveText("draft");
  await expect(page.locator(".folio-property-preview")).toHaveText("#research #UI");
  await page.locator(".folio-metadata > details > summary").click();
  await expect(page.locator(".folio-metadata textarea")).toHaveCount(0);
  await page.getByRole("textbox", { name: "Document title", exact: true }).fill("Changed");
  await page.getByRole("textbox", { name: "Document status", exact: true }).fill("review");
  await page.keyboard.press(`${primaryModifier}+s`);
  await expect(page.locator("#dirty-indicator")).toHaveAttribute("data-state", "saved");
  expect(await fs.readFile(path.join(root, "Properties.md"), "utf8"))
    .toBe(source.replace("'Original'", "'Changed'").replace("status: draft", 'status: "review"'));
  await capture(page, "properties-desktop", browserName);
  await page.emulateMedia({ colorScheme: "dark" });
  await page.setViewportSize({ width: 390, height: 680 });
  await capture(page, "properties-narrow-dark", browserName);
  await chooseView(page, "editor");
  const raw = page.locator("#editor");
  await raw.fill((await raw.inputValue()).replace('"review"', "published"));
  await chooseView(page, "rich");
  if (await page.locator(".folio-metadata > details").getAttribute("open") === null)
    await page.locator(".folio-metadata > details > summary").click();
  await expect(page.getByRole("textbox", { name: "Document status", exact: true })).toHaveValue("published");
  await expect(page.locator(".folio-metadata-summary")).toContainText("published");
});

test("structured properties remain editable only through YAML and property focus survives collaboration", async ({ browser }) => {
  const library = await uiLibrary(browser, { content: "---\ntitle: Shared\nstatus: {kind: draft}\n---\n\n# Shared\n\nText.\n" });
  try {
    const [alice, bob] = library.pages;
    await alice.locator(".folio-metadata > details > summary").click();
    await expect(alice.getByRole("textbox", { name: "Document status", exact: true })).toBeDisabled();
    const title = alice.getByRole("textbox", { name: "Document title", exact: true });
    await title.fill("A shared title");
    await expect(bob.locator("#document-title")).toContainText("A shared title");
    await expect(title).toBeFocused();
    await title.pressSequentially(" still writing");
    await expect(bob.locator("#document-title")).toContainText("still writing");
    await expect(alice.locator("#editor")).toHaveValue(/status: \{kind: draft\}/);
  } finally { await library.close(); }
});

test("properties hover stays on the rounded control, not the whole summary line", async ({ page }) => {
  await openFixture(page, "Properties-hover.md", "---\nstatus: Draft\ntags: [design, review]\n---\n\nBody.\n");
  const summary = page.locator(".folio-metadata > details > summary");
  const caption = summary.locator(".folio-metadata-caption");
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 800 });
    await caption.hover();
    await expect(summary).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(caption).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    expect(await caption.evaluate(node => {
      const { x, y } = node.getBoundingClientRect();
      return !node.contains(document.elementFromPoint(x + 1, y + 1));
    })).toBe(true);
    await caption.click();
    await expect(page.getByRole("textbox", { name: "Document status" })).toHaveValue("Draft");
    await caption.click();
  }
});

test("sharing waits for saved permissions and acknowledges copying next to the action", async ({ browser, browserName }) => {
  const library = await uiLibrary(browser, { participants: 1 });
  try {
    const [page] = library.pages;
    await page.setViewportSize({ width: 390, height: 680 });
    await openMoreAction(page, "share-page");
    await page.locator("#sharing-level").selectOption("publicRead");
    await expect(page.locator("#sharing-copy-link")).toBeDisabled();
    await capture(page, "sharing-before-save", browserName);
    await page.locator("#sharing-save").click();
    await expect(page.locator("#sharing-public-url")).not.toHaveValue("");
    await expect(page.locator("#sharing-copy-link")).toBeEnabled();
    await page.evaluate(() => Object.defineProperty(navigator.clipboard, "writeText", {
      configurable: true, value: async text => { window.copiedSharingLink = text; },
    }));
    await page.locator("#sharing-copy-link").click();
    await expect(page.locator("#sharing-copy-link")).toHaveText("Copied");
    await expect(page.locator("#sharing-feedback")).toHaveText("Link copied");
    expect(await page.evaluate(() => window.copiedSharingLink)).toBe(await page.locator("#sharing-public-url").inputValue());
    await capture(page, "sharing-copied", browserName);
    await page.locator("#sharing-password").fill("example");
    await expect(page.locator("#sharing-copy-link")).toBeDisabled();
    await page.route("**/api/projects", route => route.request().method() === "POST"
      ? route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "Could not save this change." }) })
      : route.continue());
    await page.locator("#sharing-save").click();
    await expect(page.locator("#sharing-form #sharing-error")).toBeVisible();
    await expect(page.locator("#status-notices #sharing-error")).toHaveCount(0);
    await capture(page, "sharing-inline-error", browserName);
  } finally { await library.close(); }
});

test("compact toolbar prioritizes the title and navigation exposes search and workspace", async ({ browser, browserName }) => {
  const library = await uiLibrary(browser);
  try {
    const [page] = library.pages;
    await page.setViewportSize({ width: 1440, height: 960 });
    await expect(page.locator("#sidebar-search-open")).toHaveCount(0);
    await page.locator("#more-menu > button").click();
    await page.locator("#workspace-open").click();
    await expect(page.locator("#workspace-dialog")).toBeVisible();
    await expect(page.locator("#workspace-close svg")).toBeVisible();
    await page.locator("#workspace-close").click();
    await capture(page, "navigation-desktop", browserName);
    await page.setViewportSize({ width: 390, height: 680 });
    await expect(page.locator("#collaboration-people")).toBeHidden();
    await expect(page.locator("#layout-menu")).toHaveCount(0);
    await expect(page.locator("#collaboration-join")).toHaveText("2 online");
    await page.locator("#more-menu > button").click();
    await expect.poll(async () => (await page.locator("#document-title").boundingBox()).width).toBeGreaterThan(170);
    await capture(page, "toolbar-narrow", browserName);
    await page.locator("#compact-layout-menu > summary").click();
    await page.locator("#compact-layout-menu [data-page-width=wide]").click();
    await expect(page.locator("html")).toHaveAttribute("data-page-width", "wide");
    await openSettingsDialog(page);
    await page.keyboard.press("Tab");
    const cancel = page.locator("#settings-cancel");
    await cancel.focus();
    await page.keyboard.press("ArrowRight");
    await expect(cancel).toBeFocused();
    await expect(cancel).toHaveCSS("outline-style", "none");
    await page.emulateMedia({ colorScheme: "dark" });
    await capture(page, "keyboard-focus-dark", browserName);
  } finally { await library.close(); }
});
