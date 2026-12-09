import { canCreateAt, canCreateInFolder, fileAccess, movableEntry, movableSource } from "@folio/model";
import { projectModel } from "../../state/projects";
import { authenticationSession } from "../../state/authentication";
import { documentSession } from "../../state/document";
import { resourceState } from "../documents/resources";
import { publicState } from "../sharing/public";

export function projectWritable(path: string | undefined = documentSession.current?.path) {
  if (path === documentSession.current?.path && resourceState.documentPermissions)
    return resourceState.documentPermissions.writable;
  if (publicState.publicView) return publicState.publicWritable;
  if (authenticationSession.mode !== "users") return true;
  const project = projectModel.active;
  return Boolean(project && (project.owned || fileAccess(project, path ?? "") === "edit"));
}

export function projectCreationScope() {
  if (publicState.publicView) return false;
  return authenticationSession.mode !== "users" || (projectModel.active ?? false);
}

export function projectCanCreate(directory = "") {
  return canCreateInFolder(projectCreationScope(), directory);
}

export function projectCanCreateAt(path: string) {
  return canCreateAt(projectCreationScope(), path);
}

export function projectOwns() {
  return !publicState.publicView && (authenticationSession.mode !== "users" || Boolean(projectModel.active?.owned));
}

export function projectCanRename(path: string, kind: "file" | "directory") {
  const scope = projectCreationScope();
  return (
    (kind !== "file" || projectWritable(path)) &&
    (typeof scope === "boolean" ? scope : movableSource(scope, path, kind))
  );
}

export function projectCanMove(path: string, kind: "file" | "directory", destination: string) {
  const scope = projectCreationScope();
  return (
    (kind !== "file" || projectWritable(path)) &&
    (typeof scope === "boolean" ? scope : movableEntry(scope, path, kind, destination))
  );
}
