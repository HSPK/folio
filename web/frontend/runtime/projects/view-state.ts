import type { Project } from "@folio/model";

export type SharingSubject =
  | { kind: "project"; path: null }
  | { kind: "folder"; path: string; folder: string }
  | { kind: "document"; path: string; document: string };

interface ProjectViewState {
  projectCreating: boolean;
  sharingTarget: ({ project: Project } & SharingSubject) | null;
}

export const projectViewState: ProjectViewState = { projectCreating: false, sharingTarget: null };
