import { test, expect, primaryModifier, chooseView, openMoreAction, openSettingsDialog } from "./fixture.mjs";
import { collaborativeLibrary } from "./collaboration-cases.mjs";

test("copy works without the async clipboard and keeps the editor unchanged", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read"]);
  const clipboard = await page.evaluateHandle(() => navigator.clipboard);
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined }));
  const source = await page.locator("#editor").inputValue();
  await openMoreAction(page, "copy-text");
  await expect(page.locator("#copy-status")).toHaveText("Copied");
  expect(await clipboard.evaluate(value => value.readText())).toBe(source);
  await expect(page.locator(".ProseMirror")).toBeVisible();
});

test("startup reconnects after a transport failure without a manual action", async ({ page }) => {
  let attempts = 0;
  await page.route("**/api/auth/status", route => ++attempts < 3 ? route.abort("connectionrefused") : route.continue());
  await page.reload();
  await expect(page.locator("#status-notices .status-card:visible")).toHaveText(["Disconnected"]);
  await expect(page.locator("#connection-label")).toHaveAttribute("data-state", "ready", { timeout: 15000 });
  await expect(page.locator(".ProseMirror")).toBeVisible();
  expect(attempts).toBe(3);
});

for (const phase of ["waiting", "reconnecting"]) {
  test(`explicit note navigation survives a background outage while ${phase}`, async ({ page }) => {
    const second = page.locator('[data-path="Second.md"]');
    const id = await second.getAttribute("data-resource-id");
    let releaseSession;
    let releaseRead;
    let sessionRequests = 0;
    let readRequests = 0;
    let writes = 0;
    const session = new Promise(resolve => { releaseSession = resolve; });
    const read = new Promise(resolve => { releaseRead = resolve; });
    page.on("request", request => {
      if (new URL(request.url()).pathname === "/api/document" && request.method() !== "GET") writes += 1;
    });
    await page.route("**/api/session", async route => {
      sessionRequests += 1;
      await session;
      await route.continue();
    });
    await page.route("**/api/document?*", async route => {
      const url = new URL(route.request().url());
      if (url.searchParams.get("id") === id && url.searchParams.get("render") !== "stamp") {
        readRequests += 1;
        await read;
      }
      await route.continue();
    });
    let fail = true;
    await page.route("**/api/tree", async route => {
      if (!fail) return route.continue();
      fail = false;
      await route.abort("connectionfailed");
    });
    try {
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect(page.locator("#connection-label")).toHaveAttribute("data-state", "error");
      if (phase === "reconnecting") await expect.poll(() => sessionRequests).toBe(1);
      await second.click();
      await expect(page.locator("#loading-message")).toHaveText("Opening “Second”…");
      await expect.poll(() => readRequests).toBe(1);
      await expect.poll(() => sessionRequests).toBe(1);
      await expect(page.locator("#loading-message")).toHaveText("Opening “Second”…");
      releaseSession();
      await expect(page.locator("#connection-label")).toHaveAttribute("data-state", "ready");
      await expect(page.locator("#loading-message")).toHaveText("Opening “Second”…");
      releaseRead();
      await expect(second).toHaveAttribute("aria-current", "page");
      await expect(page.locator("#document-title")).toHaveText("Second");
      expect(writes).toBe(0);
    } finally {
      releaseSession();
      releaseRead();
    }
  });
}

test("background recovery keeps a newer note route while the project catalog is delayed", async ({ browser }) => {
  const library = await collaborativeLibrary(browser, { participants: 1, source: true });
  let release;
  const held = new Promise(resolve => { release = resolve; });
  try {
    const [page] = library.pages;
    await expect(page.locator("#editor")).toHaveValue(/Alpha/);
    let catalogs = 0;
    await page.route("**/api/projects", async route => {
      catalogs += 1;
      await held;
      await route.continue();
    });
    await page.route("**/api/tree", route => route.abort("connectionfailed"), { times: 1 });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.locator("#connection-label")).toHaveAttribute("data-state", "error");
    await expect.poll(() => catalogs).toBe(1);
    await page.locator('[data-path="Other.md"]').click();
    await expect(page.locator("#document-title")).toHaveText("Other");
    const destination = page.url();
    release();
    await expect(page.locator("#connection-label")).toHaveAttribute("data-state", "ready");
    await expect(page).toHaveURL(destination);
    await expect(page.locator("#document-title")).toHaveText("Other");
    await expect(page.locator("#editor")).toHaveValue("# Other\n");
  } finally { release(); await library.close(); }
});

test("background recovery does not replace a pending note after the initial note failed", async ({ page }) => {
  const initial = await page.locator('[data-path="README.md"]').getAttribute("data-resource-id");
  const second = page.locator('[data-path="Second.md"]');
  const target = await second.getAttribute("data-resource-id");
  let releaseSession;
  let releaseRead;
  let sessions = 0;
  let reads = 0;
  let failed = false;
  const session = new Promise(resolve => { releaseSession = resolve; });
  const read = new Promise(resolve => { releaseRead = resolve; });
  await page.route("**/api/session", async route => {
    if (++sessions > 1) await session;
    await route.continue();
  });
  await page.route("**/api/document?*", async route => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("render") !== "stamp") {
      if (url.searchParams.get("id") === initial && !failed) {
        failed = true;
        return route.abort("connectionfailed");
      }
      if (url.searchParams.get("id") === target) {
        reads += 1;
        await read;
      }
    }
    await route.continue();
  });
  try {
    await page.reload();
    await expect(page.locator("#connection-label")).toHaveAttribute("data-state", "error");
    await expect(page.locator("#dirty-indicator")).toHaveAttribute("data-state", "empty");
    await expect.poll(() => sessions).toBe(2);
    await second.click();
    await expect.poll(() => reads).toBe(1);
    releaseSession();
    await expect(page.locator("#connection-label")).toHaveAttribute("data-state", "ready");
    await expect(page.locator("#loading-message")).toHaveText("Opening “Second”…");
    releaseRead();
    await expect(page.locator("#document-title")).toHaveText("Second");
    await expect(second).toHaveAttribute("aria-current", "page");
  } finally {
    releaseSession();
    releaseRead();
  }
});

test("footer hints stay in the floating list and an empty workspace remains quiet", async ({ page }) => {
  await expect(page.locator(".status-bar #dirty-indicator, .status-bar #connection-label")).toHaveCount(0);
  await chooseView(page, "editor");
  let release;
  let began;
  const pending = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { began = resolve; });
  await page.route("**/api/document", async route => {
    if (route.request().method() !== "PUT") return route.continue();
    began();
    await pending;
    await route.continue();
  });
  try {
    await page.locator("#editor").fill("# Footer stays quiet\n");
    await page.keyboard.press(`${primaryModifier}+s`);
    await started;
    await expect(page.locator("#status-notices #dirty-indicator")).toHaveText("Saving…");
    await expect(page.locator(".status-bar")).not.toContainText("Saving");
    release();
    await expect(page.locator("#dirty-indicator")).toHaveAttribute("data-state", "saved");
    await page.goto(new URL("/", page.url()).href);
    await expect(page.locator("#document-title")).toHaveText("Select a note");
    await expect(page.locator("#dirty-indicator")).toHaveAttribute("data-state", "empty");
    await expect(page.locator("#dirty-indicator")).toBeHidden();
    await expect(page.locator(".status-bar")).not.toContainText("No note open");
    await expect(page.locator("#status-notices")).not.toContainText("No note open");
  } finally { release(); }
});

test("a dialog error stays with its form when a background status was already floating", async ({ page }) => {
  await page.route("**/api/tree", route => route.fulfill({ status: 422, json: { error: "Background status remains visible." } }));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.locator("#tree-message")).toContainText("Background status");
  await page.route("**/api/preferences", route => route.request().method() === "PUT"
    ? route.fulfill({ status: 503, json: { error: "Settings could not be saved for this status test." } })
    : route.continue());
  await openSettingsDialog(page);
  await page.locator("#settings-save").click();
  const stack = page.locator("#status-notices");
  await expect(stack).not.toContainText("Settings could not be saved");
  const message = page.locator("#settings-form #settings-error");
  await expect(message).toHaveAttribute("role", "alert");
  await expect(message).toHaveText("Settings could not be saved for this status test.");
  const bounds = await message.boundingBox();
  expect(await page.evaluate(({ x, y }) => Boolean(document.elementFromPoint(x, y)?.closest("#settings-form")), {
    x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2,
  })).toBe(true);
  await page.locator("#settings-cancel").click();
  await expect(stack).not.toContainText("Settings could not be saved");
});

test("background warnings wait until the active dialog closes", async ({ page }) => {
  const warning = page.locator("#document-message");
  await warning.evaluate(node => {
    node.textContent = "The selected font is unavailable; using a fallback.";
    node.classList.add("is-warning");
    node.hidden = false;
  });
  await expect(warning).toBeVisible();
  await openSettingsDialog(page);
  await expect(warning).toBeHidden();
  await page.locator("#settings-cancel").click();
  await expect(warning).toBeVisible();
});

test("an outage shows one passive status and reconnects automatically", async ({ page, browserName }) => {
  const before = await page.locator("#document-panes").boundingBox();
  await page.route("**/api/tree", route => route.fulfill({
    status: 503, json: { error: "The file list is temporarily unavailable. The current note remains editable." },
  }));
  await page.route("**/api/appearance", route => route.fulfill({
    status: 503, json: { error: "Appearance could not be checked. Current display settings and local text are retained." },
  }));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  const stack = page.locator("#status-notices");
  await expect(stack.locator(".status-card:visible")).toHaveText(["Disconnected"]);
  await expect(stack.getByRole("button")).toHaveCount(0);
  await expect(page.locator("#reconnect")).toHaveCount(0);
  await expect(stack).toBeVisible();
  expect(await stack.evaluate(node => node.parentElement === document.body && node.matches(":popover-open"))).toBe(true);
  await expect(page.locator(".status-bar .notice, .status-bar .status-message")).toHaveCount(0);
  expect(await page.locator("#document-panes").boundingBox()).toEqual(before);
  if (browserName !== "webkit") {
    await page.screenshot({ path: test.info().outputPath("status-float-desktop.png"), caret: "initial" });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.screenshot({ path: test.info().outputPath("status-float-dark.png"), caret: "initial" });
    await page.emulateMedia({ colorScheme: "light" });
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByText("Disconnected", { exact: true })).toBeVisible();
  const bounds = await stack.boundingBox();
  expect(bounds.x).toBeGreaterThanOrEqual(8);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(382);
  expect(page.viewportSize().height - bounds.y - bounds.height).toBeCloseTo(18, 0);
  if (browserName !== "webkit") await page.screenshot({ path: test.info().outputPath("status-float-narrow.png"), caret: "initial" });
  await page.locator(".ProseMirror p").first().click();
  await page.keyboard.press("End");
  await page.keyboard.insertText(" Still editable.");
  await expect(page.locator(".ProseMirror")).toContainText("Still editable.");
  await page.keyboard.press(`${primaryModifier}+z`);
  await page.unroute("**/api/tree");
  await page.unroute("**/api/appearance");
  await expect(page.locator("#connection-label")).toHaveAttribute("data-state", "ready");
  await expect(page.locator("#connection-label")).toBeHidden();
});

test("loading and warnings float at bottom right without shifting editor or sidebar", async ({ page, browserName }) => {
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  await page.route("**/api/document?id=*", async (route) => {
    await pending;
    await route.continue();
  });
  const before = await page.locator("#document-panes").boundingBox();
  const sidebar = await page.locator("#file-nav").boundingBox();
  try {
    await page.locator('[data-path="Second.md"]').click();
    await expect(page.locator("#loading-message")).toHaveText("Opening “Second”…");
    expect(await page.locator("#loading-message").evaluate(node => Boolean(node.closest(".status-notices")))).toBe(true);
    expect(await page.locator("#loading-message").evaluate(node => Boolean(node.closest(".status-bar")))).toBe(false);
    expect(await page.locator("#document-panes").boundingBox()).toEqual(before);
    expect(await page.locator("#file-nav").boundingBox()).toEqual(sidebar);
    await expect(page.locator(".document-alerts")).toHaveCount(0);
    await expect(page.locator("#status-notices")).toBeVisible();
    const bounds = await page.locator("#status-notices").boundingBox();
    const viewport = page.viewportSize();
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(viewport.width - 8);
    expect(bounds.x).toBeGreaterThan(viewport.width / 2);
    expect(viewport.height - bounds.y - bounds.height).toBeCloseTo(18, 0);
    if (browserName !== "webkit") await page.screenshot({ path: test.info().outputPath("floating-loading.png"), caret: "initial" });
  } finally { release(); }
  await expect(page.locator("#document-title")).toHaveText("Second");
  await page.route("**/api/tree", (route) => route.fulfill({
    status: 422, contentType: "application/json", body: JSON.stringify({ error: "Invalid file list for status layout test" }),
  }));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.locator("#tree-message")).toContainText("Invalid file list for status layout test");
  expect(await page.locator("#tree-message").evaluate(node => Boolean(node.closest(".status-notices")))).toBe(true);
  expect(await page.locator("#tree-message").evaluate(node => Boolean(node.closest(".status-bar")))).toBe(false);
});
