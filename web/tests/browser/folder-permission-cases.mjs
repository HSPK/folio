import { test, expect, fs, path, userResourceId, userDocumentUrl } from "./fixture.mjs";
import { collaborativeLibrary } from "./collaboration-cases.mjs";

test("folder permissions inherit, allow narrower and wider exceptions, and keep public links document-only", async ({ browser }) => {
  const lib = await collaborativeLibrary(browser, { participants: 1, sharing: "private", source: true });
  const guest = await browser.newContext();
  try {
    const [alice, bob] = lib.contexts;
    const [owner] = lib.pages;
    const api = (route) => new URL(route, lib.url).href;
    const manage = (context, body) => context.request.post(api("/api/projects"), { data: { id: "default", ...body } });
    const set = async (target, permission) => {
      const action = Object.hasOwn(target, "folder") ? "folder" : "document";
      const result = await manage(alice, { action, ...target, permission });
      expect(result.ok(), await result.text()).toBe(true);
      return result.json();
    };
    const id = (p, k) => userResourceId(alice, lib.url, p, k);
    for (const dir of ["Team/Restricted/Open", "Team/Secret", "Teamwork"])
      await fs.mkdir(path.join(lib.notes, dir), { recursive: true });
    for (const p of ["Team/shared.md", "Team/link.md", "Team/hidden.md", "Team/Restricted/no.md",
      "Team/Restricted/Open/yes.md", "Team/Secret/no.md", "Teamwork/no.md", "Team/Restricted/code.py"])
      await fs.writeFile(path.join(lib.notes, p), `Contents of ${p}\n`);
    const team = await id("Team", "directory");
    const restricted = await id("Team/Restricted", "directory");
    const open = await id("Team/Restricted/Open", "directory");
    const hidden = await id("Team/hidden.md");
    const publicId = await id("Team/link.md");
    const link = (await set({ document: publicId }, "publicRead")).publicLinks["Team/link.md"].code;
    await set({ folder: restricted }, "private");
    await set({ folder: open }, "edit");
    await set({ folder: await id("Team/Secret", "directory") }, "private");
    await set({ document: hidden }, "private");
    await owner.reload();
    const teamRow = owner.locator('summary[data-entry-path="Team"]');
    await teamRow.hover();
    await teamRow.getByRole("button", {name: "Add in Team"}).click();
    await owner.getByRole("menuitem", { name: "Folder permissions" }).click();
    await expect(owner.locator("#sharing-level")).toHaveValue("inherit");
    await owner.locator("#sharing-cancel").click();
    await teamRow.click({ button: "right" });
    await owner.getByRole("menuitem", { name: "Folder permissions" }).click();
    await expect(owner.locator("#sharing-title")).toHaveText("Folder permissions");
    expect(await owner.locator("#sharing-level option").evaluateAll(options => options.map(o => o.value)))
      .toEqual(["inherit", "private", "read", "edit"]);
    await owner.locator("#sharing-level").selectOption("read");
    const updated = owner.waitForResponse(r => r.url() === api("/api/projects") && r.request().method() === "POST");
    await owner.locator("#sharing-save").click();
    const saved = await updated;
    expect(saved.ok(), await saved.text()).toBe(true);
    const summary = await saved.json();
    expect(summary.folderIds.Team).toBe(team);
    expect(summary.documentIds.Team).toBeUndefined();
    const visible = (await (await bob.request.get(api("/api/projects"))).json()).find(p => p.id === "default");
    expect(visible.folders).toEqual({ Team: "read", "Team/Restricted": "private", "Team/Restricted/Open": "edit" });
    expect(visible.folderIds).toEqual({});
    const tree = await (await bob.request.get(api("/api/tree"))).json();
    expect(tree.files.map(f => f.path).sort()).toEqual(["Team/Restricted/Open/yes.md", "Team/link.md", "Team/shared.md"]);
    const search = await bob.request.post(api("/api/search"), {data:{query:"Contents", project:"default", refresh:true}});
    expect(search.ok(), await search.text()).toBe(true);
    expect((await search.json()).results.map(hit => hit.path).sort()).toEqual(tree.files.map(f => f.path).sort());
    expect(tree.directories.map(d => d.path).sort()).toEqual(["Team", "Team/Restricted/Open"]);
    const member = await bob.newPage();
    await member.goto(await userDocumentUrl(bob, lib.url, "Team/Restricted/Open/yes.md"));
    const parent = member.locator('details.directory[data-path="Team"]');
    await expect(parent).toBeVisible();
    if (!await parent.evaluate(element => element.open)) await parent.locator(":scope > summary").click();
    await expect(member.locator('summary[data-entry-path="Team/Restricted"]')).toBeVisible();
    await expect(member.locator('[data-entry-path="Team/Secret"]')).toHaveCount(0);
    for (const p of ["Team/Restricted/no.md", "Teamwork/no.md", "Team/hidden.md"])
      expect((await bob.request.get(api(`/api/document?id=${await id(p)}`))).status()).toBe(403);
    const code = await id("Team/Restricted/code.py", "asset");
    expect((await bob.request.get(api("/api/panel-file?path=Team%2FRestricted%2Fcode.py&download=true"))).status()).toBe(403);
    expect((await bob.request.get(api(`/assets?id=${code}`))).status()).toBe(403);
    expect((await manage(bob, {action:"folder", folder:team, permission:"edit"})).status()).toBe(403);
    expect((await manage(alice, {action:"folder", folder:hidden, permission:"read"})).status()).toBe(400);
    expect((await bob.request.post(api("/api/directory"), {data:{path:"Team/Restricted/blocked"}})).status()).toBe(403);
    expect((await bob.request.post(api("/api/directory"), {data:{path:"Team/Restricted/Open/created"}})).status()).toBe(201);
    await fs.writeFile(path.join(lib.notes, "Team", "new.md"), "New note\n");
    const fresh = await id("Team/new.md");
    const getFresh = () => bob.request.get(api(`/api/document?id=${fresh}`));
    expect(JSON.parse((await getFresh()).headers()["x-folio-document-permissions"]).writable).toBe(false);
    await set({folder:team}, "inherit");
    expect((await getFresh()).status()).toBe(403);
    const anonymous = await guest.newPage();
    await anonymous.goto(api(`/s/${link}`));
    await expect(anonymous.locator(".ProseMirror")).toContainText("Contents of Team/link.md");
    expect((await guest.request.get(api("/api/tree"))).status()).toBe(401);
    await lib.restart();
    expect((await getFresh()).status()).toBe(403);
    const moved = await alice.request.patch(api("/api/entry"), {data:{id:team, destination:"Renamed"}});
    expect(moved.ok(), await moved.text()).toBe(true);
    const renamed = (await (await alice.request.get(api("/api/projects"))).json()).find(p => p.id === "default");
    expect(renamed.folderIds["Renamed/Restricted/Open"]).toBe(open);
    expect(renamed.folders["Team/Restricted/Open"]).toBeUndefined();
    expect(renamed.publicLinks["Renamed/link.md"].code).toBe(link);
    await anonymous.reload();
    await expect(anonymous.locator(".ProseMirror")).toContainText("Contents of Team/link.md");
  } finally { await guest.close(); await lib.close(); }
});

test("folder downgrade removes an active writer from collaboration without losing accepted edits", async ({browser}) => {
  const lib = await collaborativeLibrary(browser, {participants:1, sharing:"private", source:true});
  try {
    const [alice, bob] = lib.contexts;
    const [owner] = lib.pages;
    const member = await bob.newPage();
    await fs.mkdir(path.join(lib.notes, "Box"));
    await fs.writeFile(path.join(lib.notes, "Box", "shared.md"), "Before\n");
    const folder = await userResourceId(alice, lib.url, "Box", "directory");
    const set = async permission => {
      const r = await alice.request.post(new URL("/api/projects", lib.url).href, {data:{id:"default",action:"folder",folder,permission}});
      expect(r.ok(), await r.text()).toBe(true);
    };
    await set("edit");
    const url = await userDocumentUrl(alice, lib.url, "Box/shared.md");
    await Promise.all([owner.goto(url), member.goto(url)]);
    for (const page of [owner, member]) await expect(page.locator("#collaboration-join")).toHaveAttribute("aria-pressed","true");
    await member.locator("#editor").fill("Accepted edit");
    await expect(owner.locator("#editor")).toHaveValue("Accepted edit");
    await expect(member.locator("#dirty-indicator")).toHaveAttribute("data-state","saved");
    await set("read");
    await expect(member.locator("#editor")).toHaveJSProperty("readOnly",true);
    await expect(member.locator("#collaboration-join")).toBeHidden();
    expect(await fs.readFile(path.join(lib.notes,"Box","shared.md"),"utf8")).toBe("Accepted edit");
    const document = new URL(url).searchParams.get("document");
    expect((await bob.request.post(new URL("/api/collaboration/join",lib.url).href,{data:{document}})).status()).toBe(403);
    await set("private");
    expect((await bob.request.get(new URL(`/api/document?id=${document}`,lib.url).href)).status()).toBe(403);
  } finally { await lib.close(); }
});
