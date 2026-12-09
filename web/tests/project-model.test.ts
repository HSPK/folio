import test from "node:test";
import assert from "node:assert/strict";
import { createProjectModel } from "../frontend/state/projects";
import {
  canCreateAt,
  canCreateInFolder,
  fileAccess,
  folderAccess,
  movableEntry,
} from "../frontend/models/folder-permissions";
import { decodedProject } from "../frontend/api/contracts";

function project(id = "first") {
  return {
    id,
    name: id,
    owned: true,
    root: `/notes/${id}`,
    imageDirectory: "images",
    shared: "private" as const,
    pages: { "Note.md": "read" as const },
    folders: {},
    folderIds: {},
    documentIds: { "Note.md": "resource" },
    publicLinks: { "Note.md": { token: "link", access: "read" as const, passwordRequired: false } },
  };
}

test("the project registry owns immutable records and mutations update the addressed project without changing selection", () => {
  const model = createProjectModel();
  model.bindOwner("alice");
  const raw = project();
  model.replace(model.request(), [raw, project("second")]);
  model.select("second");
  raw.name = "mutated input";
  raw.publicLinks["Note.md"].token = "mutated link";
  model.commit(model.request(), { ...project(), name: "Saved first" });
  assert.equal(model.active?.id, "second");
  assert.equal(model.get("first")?.name, "Saved first");
  assert.equal(model.get("first")?.publicLinks?.["Note.md"].token, "link");
  assert.equal(Object.isFrozen(model.get("first")?.pages), true);
});

test("catalog and session snapshots cannot roll back newer project writes or a different selection", () => {
  const model = createProjectModel();
  model.bindOwner("alice");
  model.replace(model.request(), [project(), project("second")]);
  model.select("first");
  const oldList = model.request();
  const oldSession = model.request();
  model.commit(model.request(), { ...project(), name: "New name" });
  assert.equal(model.replace(oldList, [project()]), false);
  assert.equal(model.acceptSession(oldSession, project()), false);
  assert.throws(() => model.acceptSession(oldSession, project("second")), /different project session/);
  const selected = model.request();
  model.select("second");
  assert.equal(model.acceptSession(selected, project()), false);
  assert.equal(model.active?.id, "second");
  assert.equal(model.get("first")?.name, "New name");
});

test("account rebinding rejects previous requests and resets selected project ownership", () => {
  const model = createProjectModel();
  model.bindOwner("alice");
  model.replace(model.request(), [project()]);
  model.select("first");
  const previous = model.request();
  model.bindOwner("bob");
  assert.equal(model.active, null);
  assert.equal(model.replace(previous, [project()]), false);
  assert.throws(() => model.commit(previous, project()), { name: "AbortError" });
  assert.equal(model.items.length, 0);
});

test("folder permissions use the nearest complete ancestor, and a document exception never opens its parent", () => {
  const project = decodedProject({
    ...guestProject(),
    folders: { Team: "edit", "Team/Private": "private", "Team/Private/Library": "read" },
    pages: { "Team/Private/Exception.md": "edit", "Team/Readme.md": "read" },
  });
  assert.equal(fileAccess(project, "Team/sub/nested/Note.md"), "edit");
  assert.equal(fileAccess(project, "Teamwork/Note.md"), "private");
  assert.equal(fileAccess(project, "Team/Private/Library/Note.md"), "read");
  assert.equal(fileAccess(project, "Team/Private/Exception.md"), "edit");
  assert.equal(fileAccess(project, "Team/Readme.md"), "read");
  assert.equal(canCreateInFolder(project, "Team/Private"), false);
  assert.equal(canCreateInFolder(project, ""), false);
  assert.equal(canCreateInFolder(project, "Team/sub"), true);
  assert.equal(folderAccess(project, "constructor"), "private");
});

test("scoped moves cannot carry a sharing rule, cross an editable boundary, or overwrite rules", () => {
  const project = decodedProject({
    ...guestProject(),
    folders: { Team: "edit", Finance: "edit", "Team/Archive/Restricted": "private" },
    pages: { "Team/Public.md": "read" },
  });
  assert.equal(movableEntry(project, "Team/Note.md", "file", "Team/sub/Note.md"), true);
  assert.equal(movableEntry(project, "Team/sub", "directory", "Team/Folder"), true);
  assert.equal(movableEntry(project, "Team/Note.md", "file", "Finance/Note.md"), false);
  assert.equal(movableEntry(project, "Team/Note.md", "file", "Note.md"), false);
  assert.equal(movableEntry(project, "Team/Archive", "directory", "Team/Old"), false);
  assert.equal(movableEntry({ ...project, owned: true }, "Team/Archive", "directory", "Team/Old"), true);
  assert.equal(movableEntry({ ...project, owned: true }, "Team/Old", "directory", "Team/Archive"), false);
  assert.equal(canCreateAt(project, "Team/Public.md"), false);
});

function guestProject() {
  return { ...project(), owned: false, access: "private", pages: {}, publicLinks: {} };
}

test("old project summaries default to empty folder maps; folder identities stay separate from documents", () => {
  const { folders: _folders, folderIds: _ids, ...legacy } = guestProject();
  const old = decodedProject(legacy);
  assert.deepEqual(old.folders, {});
  assert.deepEqual(old.folderIds, {});
  const id = "01961e0b-9831-7000-8000-000000000001";
  const next = decodedProject({ ...legacy, folders: { Team: "edit" }, folderIds: { Team: id } });
  assert.equal(next.folderIds.Team, id);
  assert.equal(next.documentIds?.Team, undefined);
  assert.throws(() => decodedProject({ ...legacy, folderIds: { Team: "Team" } }), /resource identity/);
});
