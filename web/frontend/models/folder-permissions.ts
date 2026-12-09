import { parentDirectory } from "./paths";
import type { Project } from "./projects";

function nearestRule(project: Project, directory: string) {
  for (let path = directory; path; path = parentDirectory(path)) {
    if (Object.hasOwn(project.folders, path)) return path;
  }
  return null;
}

export function folderAccess(project: Project, directory: string) {
  const path = nearestRule(project, directory);
  return path === null ? (project.owned ? project.shared : project.access) : project.folders[path];
}

export function fileAccess(project: Project, path: string) {
  return Object.hasOwn(project.pages, path) ? project.pages[path] : folderAccess(project, parentDirectory(path));
}

export function canCreateInFolder(scope: Project | boolean, directory: string) {
  return typeof scope === "boolean" ? scope : scope.owned || folderAccess(scope, directory) === "edit";
}

function hasRuleAtOrBelow(project: Project, path: string) {
  return [project.pages, project.folders].some((rules) =>
    Object.keys(rules).some((entry) => entry === path || entry.startsWith(`${path}/`)),
  );
}

export function canCreateAt(scope: Project | boolean, path: string) {
  return typeof scope === "boolean"
    ? scope
    : scope.owned || (canCreateInFolder(scope, parentDirectory(path)) && !hasRuleAtOrBelow(scope, path));
}

export function movableSource(project: Project, path: string, kind: "file" | "directory") {
  return (
    project.owned ||
    (canCreateInFolder(project, parentDirectory(path)) &&
      (kind === "directory" ? folderAccess(project, path) : fileAccess(project, path)) === "edit" &&
      !hasRuleAtOrBelow(project, path))
  );
}

export function movableEntry(project: Project, path: string, kind: "file" | "directory", destination: string) {
  return (
    movableSource(project, path, kind) &&
    !hasRuleAtOrBelow(project, destination) &&
    (project.owned ||
      (canCreateInFolder(project, parentDirectory(destination)) &&
        nearestRule(project, parentDirectory(path)) === nearestRule(project, parentDirectory(destination))))
  );
}
