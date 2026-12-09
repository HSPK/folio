import { confirmDialog, expect, fs, path, root, test } from "./fixture.mjs";

const row = (page, entry) => page.locator(`[data-entry-path="${entry}"]`);
const order = (page, folder) => page.locator(`details[data-path="${folder}"] > ul > li`).evaluateAll(
  items => items.map(item => item.querySelector("[data-entry-path]").dataset.entryPath.split("/").pop()),
);

async function start(page, entry, part) {
  const source = row(page, entry);
  await source.scrollIntoViewIfNeeded();
  const box = await (["padding", "gutter"].includes(part) ? source : source.locator(part)).boundingBox();
  const branch = part === "gutter" && await source.locator("xpath=ancestor::ul[1]").boundingBox();
  const x = branch ? branch.x + 1 : box.x + (part === "padding" ? 2 : box.width / 2), y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 5, y);
  await expect(source).toHaveAttribute("data-dragging", "true");
}

async function over(page, entry, fraction = 0.5, gutter = false) {
  const target = row(page, entry);
  await target.scrollIntoViewIfNeeded();
  const box = await target.boundingBox();
  await page.mouse.move(box.x + (gutter ? -2 : 32), box.y + box.height * fraction);
}

async function settled(page, entry) {
  await expect(row(page, entry)).toBeVisible();
  await expect(row(page, entry).locator("xpath=ancestor::li[1]")).not.toHaveAttribute("aria-busy", "true");
}

test("folder drops show the exact panel position before acknowledgement and survive a stale refresh or rejection", async ({ page }) => {
  const group = "Atomic tree", left = `${group}/Left`, right = `${group}/Right`;
  const panel = "middle.js";
  await Promise.all([left, right].map(folder => fs.mkdir(path.join(root, folder), { recursive: true })));
  await Promise.all([`${left}/${panel}`, `${right}/A.md`, `${right}/Z.md`].map(file => fs.writeFile(path.join(root, file), "keep")));
  await page.reload();
  for (const dir of [group, left]) await row(page, dir).click();

  // Hold PATCH open; neither the delayed response nor an older tree read may determine visual placement.
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let reject = false;
  await page.route("**/api/entry", async route => {
    if (route.request().method() !== "PATCH") return route.continue();
    await held;
    if (reject) return route.fulfill({ status: 409, json: { error: "Move rejected" } });
    return route.continue();
  });
  try {
    await start(page, `${left}/${panel}`, ".tree-entry-icon");
    await over(page, right);
    await expect(row(page, right).locator("..")).toHaveAttribute("data-drop-target", "true");
    await expect(row(page, right).locator("..")).toHaveAttribute("open", "");
    // The branch gutter beside the upper half of Z means "before Z", not "after last root item".
    await over(page, `${right}/Z.md`, 0.12, true);
    await expect(row(page, `${right}/Z.md`).locator("..")).toHaveAttribute("data-drop-target", "before");
    await page.mouse.up();
    expect(await order(page, right)).toEqual(["A.md", panel, "Z.md"]);
    expect(await row(page, `${left}/${panel}`).count()).toBe(0);
    expect(await page.locator(".tree-drag-ghost, [data-drop-target]").count()).toBe(0);
    await fs.writeFile(path.join(root, left, "Fresh.md"), "concurrent");
    await fs.writeFile(path.join(root, left, "Later.md"), "concurrent");
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(row(page, `${left}/Fresh.md`)).toBeVisible();
    expect(await order(page, right)).toEqual(["A.md", panel, "Z.md"]);
    await start(page, `${left}/Later.md`, ".file-name");
    await over(page, `${left}/Fresh.md`, 0.1);
    await page.mouse.up();
    expect(await order(page, left)).toEqual(["Later.md", "Fresh.md"]);
  } finally { release(); }
  await settled(page, `${right}/${panel}`);
  expect(await fs.readFile(path.join(root, right, panel), "utf8")).toBe("keep");
  await page.reload();
  await expect.poll(() => order(page, right)).toEqual(["A.md", panel, "Z.md"]);

  reject = true;
  await start(page, `${right}/${panel}`, "padding");
  await over(page, `${left}/Fresh.md`, 0.9);
  await expect(row(page, `${left}/Fresh.md`).locator("..")).toHaveAttribute("data-drop-target", "after");
  await page.mouse.up();
  await expect(page.locator("#document-message")).toContainText("Move failed");
  await settled(page, `${right}/${panel}`);
  expect(await order(page, right)).toEqual(["A.md", panel, "Z.md"]);
  expect(await order(page, left)).toEqual(["Later.md", "Fresh.md"]);
  await page.reload();
  await expect.poll(() => order(page, right)).toEqual(["A.md", panel, "Z.md"]);
  reject = false;
  await start(page, `${right}/${panel}`, "gutter");
  await over(page, `${left}/Later.md`, 0.9);
  await page.mouse.up();
  await settled(page, `${left}/${panel}`);
  expect(await order(page, left)).toEqual(["Later.md", panel, "Fresh.md"]);
  await page.reload();
  await expect.poll(() => order(page, left)).toEqual(["Later.md", panel, "Fresh.md"]);
});

test("folder drops accept collapsed summaries, expanded lower edges, empty branches and blank root space", async ({ page }) => {
  const group = "Folder slots", box = `${group}/Box`, child = `${group}/Child`, note = `${group}/Note.md`;
  for (const folder of [box, child]) await fs.mkdir(path.join(root, folder), { recursive: true });
  await fs.writeFile(path.join(root, note), "note");
  await page.reload();
  await row(page, group).click();
  await start(page, note, ".file-name");
  await over(page, box);
  await page.mouse.up();
  await settled(page, `${box}/Note.md`);
  expect(await row(page, box).locator("..").getAttribute("open")).not.toBeNull();

  await start(page, child, ".directory-label");
  await over(page, box, 0.95);
  await expect(row(page, box).locator("..")).toHaveAttribute("data-drop-target", "true");
  await page.mouse.up();
  await settled(page, `${box}/Child`);
  expect(await order(page, box)).toEqual(["Note.md", "Child"]);

  await row(page, `${box}/Child`).click();
  await start(page, `${box}/Note.md`, "padding");
  const branch = row(page, `${box}/Child`).locator("..").locator(":scope > ul");
  await branch.hover();
  await page.mouse.up();
  const nested = `${box}/Child/Note.md`;
  await settled(page, nested);

  // The foot of a scrolled/short list is a root target even if the last root item is expanded.
  await start(page, nested, ".tree-entry-icon");
  const blank = await page.locator("#file-nav").evaluate(nav => {
    const scroller = nav.querySelector("[data-overlayscrollbars-viewport]") ?? nav;
    scroller.scrollTop = scroller.scrollHeight;
    const rect = scroller.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.bottom - 3 };
  });
  await page.mouse.move(blank.x, blank.y);
  await page.mouse.up();
  await settled(page, "Note.md");
  expect(await fs.readFile(path.join(root, "Note.md"), "utf8")).toBe("note");
});

test("sidebar reorder respects the final release coordinates and leaves no settling animation or storage writes during hover", async ({ page }) => {
  const dir = "Release order";
  await fs.mkdir(path.join(root, dir), { recursive: true });
  for (const name of ["A", "B", "C", "D"]) await fs.writeFile(path.join(root, dir, `${name}.md`), "");
  await page.reload();
  await row(page, dir).click();
  const stored = () => page.evaluate(() => Object.keys(localStorage).filter(key => key.includes("tree.order")).map(key => localStorage[key]));
  const previous = await stored();
  await start(page, `${dir}/D.md`, ".tree-entry-icon");
  await over(page, `${dir}/A.md`, 0.1);
  expect(await order(page, dir)).toEqual(["D.md", "A.md", "B.md", "C.md"]);
  expect(await stored()).toEqual(previous);
  // A real mouse release can contain the final position without a preceding pointermove there.
  const cdp = await page.context().newCDPSession(page);
  const slot = await row(page, `${dir}/B.md`).evaluate(el => {
    const li = el.closest("li"), rect = el.getBoundingClientRect();
    const transform = getComputedStyle(li).transform;
    return { x: rect.x + 32, y: rect.bottom - 2 - (transform === "none" ? 0 : new DOMMatrixReadOnly(transform).m42) };
  });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", button: "left", clickCount: 1, ...slot });
  await cdp.detach();
  expect(await order(page, dir)).toEqual(["A.md", "B.md", "D.md", "C.md"]);
  expect(await page.locator(".tree-drag-ghost, [data-dragging], [data-drop-target]").count()).toBe(0);
  expect(await page.locator("#file-list li").evaluateAll(items => items.flatMap(el => el.getAnimations()).length)).toBe(0);
  await page.reload();
  await expect.poll(() => order(page, dir)).toEqual(["A.md", "B.md", "D.md", "C.md"]);
});

test("releasing an expanded folder over its own now-reordered subtree keeps the live slot", async ({ page }) => {
  const dir = "Expanded reorder", folder = `${dir}/Box`;
  await fs.mkdir(path.join(root, folder), { recursive: true });
  for (const file of [`${folder}/X.md`, `${folder}/Y.md`, `${dir}/A.md`, `${dir}/B.md`])
    await fs.writeFile(path.join(root, file), "");
  await page.reload();
  await row(page, dir).click();
  await row(page, folder).click();
  await start(page, folder, ".tree-entry-icon");
  await over(page, `${dir}/B.md`, 0.9);
  expect(await order(page, dir)).toEqual(["A.md", "B.md", "Box"]);
  await page.mouse.up();
  expect(await order(page, dir)).toEqual(["A.md", "B.md", "Box"]);
  await page.reload();
  await expect.poll(() => order(page, dir)).toEqual(["A.md", "B.md", "Box"]);
});

test("canceling a folder drop keeps the active source panel draft and the original tree", async ({ page }) => {
  const dir = "Panel transfer", box = `${dir}/Box`, name = `${dir}/active.js`;
  await fs.mkdir(path.join(root, box), { recursive: true });
  await fs.writeFile(path.join(root, name), "original\n");
  await page.reload();
  await row(page, dir).click();
  await row(page, name).click();
  const editor = page.getByRole("textbox", { name: "Source code" });
  await editor.fill("unsaved");
  await start(page, name, ".tree-entry-icon");
  await over(page, box);
  await page.mouse.up();
  await confirmDialog(page, { accept: false });
  await settled(page, name);
  await expect(row(page, name)).toHaveAttribute("aria-current", "page");
  await expect(row(page, `${box}/active.js`)).toHaveCount(0);
  await expect(editor).toContainText("unsaved");
  expect(await fs.readFile(path.join(root, name), "utf8")).toBe("original\n");
});
