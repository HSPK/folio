import { test, expect, fs, path, root, openFixture, chooseView, confirmDialog, primaryModifier } from "./fixture.mjs";
import { collaborativeLibrary } from "./collaboration-cases.mjs";

for (const [side, width] of [["above", 1440], ["below", 390]]) {
  test(`wiki menu stays anchored ${side}, clamped and scrolls with the caret at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 650 });
    await Promise.all(Array.from({ length: 12 }, (_, index) =>
      fs.writeFile(path.join(root, `Caret-anchor-${String(index).padStart(2, "0")}.md`), "# Candidate\n")));
    await openFixture(page, `Wiki-position-${side}.md`,
      `${"Before.\n\n".repeat(25)}[[Caret-anchor\n\n${"After.\n\n".repeat(25)}`);
    const paragraph = page.locator(".ProseMirror p").filter({ hasText: /^\[\[Caret-anchor/ });
    await paragraph.click();
    await page.keyboard.press("Home");
    const menu = page.locator("#folio-wiki-menu");
    await expect(menu).toBeHidden();
    await paragraph.evaluate((node, side) => {
      const scroller = node.closest("[data-editor-scroller]");
      const viewport = scroller.getBoundingClientRect();
      const top = side === "above" ? viewport.bottom - 70 : viewport.top + 80;
      scroller.scrollTop += node.getBoundingClientRect().top - top;
    }, side);
    await page.keyboard.press("End");
    await expect(menu.getByRole("option")).toHaveCount(12);
    const edge = bounds => side === "above" ? bounds.y + bounds.height : bounds.y;
    const stable = async () => {
      const samples = await menu.evaluate(async node => {
        const samples = [];
        for (let index = 0; index < 6; index++) {
          await new Promise(resolve => requestAnimationFrame(resolve));
          const { x, y, width, height } = node.getBoundingClientRect();
          samples.push({ x, y, width, height });
        }
        return samples;
      });
      for (const bounds of samples) {
        expect(bounds.y).toBeGreaterThanOrEqual(11);
        expect(bounds.y + bounds.height).toBeLessThanOrEqual(639);
        expect(bounds.height).toBeLessThanOrEqual(352);
        expect(bounds.x).toBeGreaterThanOrEqual(11);
        expect(bounds.x + bounds.width).toBeLessThanOrEqual(width - 11);
      }
      const edges = samples.map(edge);
      expect(Math.max(...edges) - Math.min(...edges)).toBeLessThan(1);
      return edges[0];
    };
    const origin = await stable();
    const anchor = await paragraph.boundingBox();
    if (side === "above") expect(origin).toBeLessThan(anchor.y);
    else expect(origin).toBeGreaterThan(anchor.y);
    await page.keyboard.insertText("-00");
    await expect(menu.getByRole("option")).toHaveCount(1);
    expect(Math.abs(await stable() - origin)).toBeLessThan(1);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowUp");
    expect(Math.abs(await stable() - origin)).toBeLessThan(1);
    await paragraph.evaluate(node => { node.closest("[data-editor-scroller]").scrollTop += 30; });
    await expect.poll(async () => edge(await menu.boundingBox())).toBeCloseTo(origin - 30, 0);
    expect(Math.abs(await stable() - origin + 30)).toBeLessThan(1);
    await paragraph.evaluate(node => {
      const scroller = node.closest("[data-editor-scroller]");
      scroller.scrollTop += node.getBoundingClientRect().bottom - scroller.getBoundingClientRect().top + 40;
    });
    await expect(menu).toBeHidden();
    await expect(page.locator(".ProseMirror")).not.toHaveAttribute("aria-controls");
    await expect(page.locator(".ProseMirror")).not.toHaveAttribute("aria-activedescendant");
  });
}

test("wiki links render and autocomplete without changing code literals or aliases", async ({ page }) => {
  const content = "# Wiki\n\n[[Second|Other note]]\n\n`[[Literal]]`\n\n";
  await openFixture(page, "Wiki.md", content);
  await expect(page.locator(".ProseMirror .folio-wiki-link")).toHaveText("Other note");
  await expect(page.locator(".ProseMirror code")).toHaveText("[[Literal]]");
  await page.locator(".ProseMirror").focus();
  await page.keyboard.press(primaryModifier === "Meta" ? "Meta+ArrowDown" : "Control+End");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.keyboard.insertText("[[Sec");
  await expect(page.locator("#folio-wiki-menu")).toBeVisible();
  await page.locator("#folio-wiki-menu").getByRole("option", { name: /Second.md/ }).click();
  await expect(page.locator(".ProseMirror .folio-wiki-link")).toHaveCount(2);
  await page.keyboard.insertText(" linked");
  await expect(page.locator("#dirty-indicator")).toHaveAttribute("data-state", "saved");
  const saved = await fs.readFile(path.join(root, "Wiki.md"), "utf8");
  expect(saved).toContain("[[Second|Other note]]");
  expect(saved).toContain("[[/Second.md");
  expect(saved).toContain("`[[Literal]]`");
  await chooseView(page, "preview");
  await expect(page.locator('#preview a').filter({ hasText: "Other note" })).toHaveAttribute("href", /^\/n\/[A-Za-z0-9_-]{8}$/);
  await chooseView(page, "rich");
  await page.locator(".folio-wiki-link").first().click({ modifiers: [primaryModifier] });
  await expect(page.locator("#document-title")).toHaveText("Second");
});

test("public link passwords gate anonymous editing and the owner can manage all links", async ({ browser }) => {
  const library = await collaborativeLibrary(browser);
  const guest = await browser.newContext();
  try {
    const [owner] = library.pages;
    await owner.locator("#more-menu > button").click();
    await owner.locator("#share-page").click();
    await owner.locator("#sharing-level").selectOption("publicRead");
    await owner.locator("#sharing-password").fill("a private share password");
    await owner.locator("#sharing-save").click();
    await expect(owner.locator("#sharing-public-url")).toHaveValue(/\/s\/[A-Za-z0-9_-]{8}$/);
    const url = await owner.locator("#sharing-public-url").inputValue();
    const page = await guest.newPage();
    await page.setViewportSize({ width: 390, height: 844 });
    const noteRequests = [];
    page.on("request", r => { if (new URL(r.url()).pathname === "/api/public/document") noteRequests.push(r.method()); });
    await page.goto(url);
    await expect(page.locator("#public-password-dialog")).toBeVisible();
    await expect(page.locator("#document-panes")).toBeHidden();
    await page.locator("#public-password").fill("incorrect password");
    await page.locator("#public-password-submit").click();
    await expect(page.locator("#public-password-error")).toContainText("incorrect");
    expect(noteRequests).toEqual([]);
    await expect(page.locator("#sidebar")).toHaveCSS("display", "none");
    await page.locator("#public-password").fill("a private share password");
    await page.locator("#public-password-submit").click();
    await expect(page.locator("#public-password-dialog")).toBeHidden();
    await expect(page.locator(".ProseMirror")).toContainText("Alpha");
    await expect(page.locator("#dirty-indicator")).toHaveText("Read only");
    const projects = await (await owner.request.get(new URL("/api/projects", url).href)).json();
    const long = new URL(`/share?share=${projects.find(p => p.id === "default").publicLinks["Shared.md"].token}`, url).href;
    const legacy = new URL("/s/" + Buffer.from(new URL(long).searchParams.get("share").slice(0,32), "hex").toString("base64url"), url).href;
    await page.goto(legacy);
    await expect(page.locator(".ProseMirror")).toContainText("Alpha");
    await expect(page).toHaveURL(url);
    await page.goto(long);
    await expect(page.locator("#public-password-dialog")).toBeHidden();
    await expect(page.locator(".ProseMirror")).toContainText("Alpha");
    await expect(page).toHaveURL(url);
    await owner.locator("#sharing-cancel").click();
    await owner.locator("#more-menu > button").click();
    await owner.locator("#shares-open").click();
    await expect(owner.locator("#shares-list")).toContainText("Shared.md");
    await expect(owner.locator("#shares-list")).toContainText("Password protected");
    await owner.locator("#shares-list").getByRole("button", { name: "Revoke", exact: true }).click();
    await confirmDialog(owner);
    await expect(owner.locator("#shares-list")).not.toContainText("Shared.md");
    await expect(page.locator("#collaboration-message")).toContainText("revoked");
    await page.goto(long);
    await expect(page.locator("#connection-message")).toContainText("revoked");
  } finally { await guest.close(); await library.close(); }
});
