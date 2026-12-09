mod mutations;
mod recycled;

use std::{collections::BTreeSet, sync::Arc};

use super::{ApiError, Library, Project, Registry, Sharing, Summary, files};

fn parent(path: &str) -> Option<&str> {
    path.rsplit_once('/').map(|(parent, _)| parent)
}

fn folder_level(project: &Project, path: Option<&str>) -> Sharing {
    path.and_then(|path| project.folder_rule(path))
        .unwrap_or(project.shared)
}

fn boundary<'a>(project: &Project, path: &'a str) -> Option<&'a str> {
    std::iter::successors(Some(path), |p| parent(p)).find(|p| project.folders.contains_key(*p))
}

fn within(path: &str, root: &str) -> bool {
    path == root
        || path
            .strip_prefix(root)
            .is_some_and(|tail| tail.starts_with('/'))
}

fn has_rules_below(project: &Project, root: &str) -> bool {
    project
        .pages
        .keys()
        .chain(project.folders.keys())
        .any(|p| within(p, root))
}

#[derive(Clone)]
pub(crate) struct Access {
    pub(super) registry: Arc<Registry>,
    pub(in crate::server) id: String,
    pub(super) username: String,
    pub(super) identity: String,
    pub(in crate::server) library: Arc<Library>,
    pub(super) guest: Option<super::public::GuestGrant>,
}

impl Access {
    pub(in crate::server) fn actor(&self) -> &str {
        self.guest
            .as_ref()
            .map(|guest| guest.visitor.as_deref().unwrap_or("Anonymous link"))
            .unwrap_or(&self.username)
    }
    pub(in crate::server) fn visitor_name(&self) -> Option<&str> {
        self.guest
            .as_ref()
            .and_then(|guest| guest.visitor.as_deref())
    }

    pub(in crate::server) fn make_private(&self, path: &str) -> Result<(), ApiError> {
        self.owner()?;
        let resource = self.library.root.resource_store()?.identify(
            path,
            crate::server::state_store::resources::ResourceKind::Document,
        )?;
        self.registry.document_permission(
            &self.id,
            &self.username,
            resource.id,
            super::public::DocumentPermission::Private,
            false,
            None,
        )?;
        Ok(())
    }

    pub(in crate::server) fn is_user(&self, username: &str) -> bool {
        self.username == username
    }

    pub(in crate::server) fn directory_changed(&self) -> Result<bool, ApiError> {
        Ok(self
            .registry
            .catalog()?
            .projects
            .get(&self.id)
            .is_some_and(|project| project.root != self.library.root.path()))
    }

    fn with_project<T>(
        &self,
        operation: impl FnOnce(&Project) -> Result<T, ApiError>,
    ) -> Result<T, ApiError> {
        let operation = |project: &Project| {
            if project.root != self.library.root.path() {
                return Err(ApiError::forbidden(
                    "The project folder changed. Reopen the project to continue.",
                ));
            }
            operation(project)
        };
        match &self.guest {
            Some(guest) => self.registry.with_guest_project(&self.id, guest, operation),
            None => self
                .registry
                .with_project(&self.id, &self.identity, operation),
        }
    }

    pub(in crate::server) fn is_public(&self) -> bool {
        self.guest.is_some()
    }

    pub(in crate::server) fn connection_identity(&self) -> &str {
        self.guest
            .as_ref()
            .map(|guest| guest.principal.as_str())
            .unwrap_or(&self.identity)
    }

    pub(in crate::server) fn public_valid(&self) -> bool {
        self.guest.is_some() && self.with_project(|_| Ok(())).is_ok()
    }

    fn permission(&self, project: &Project, path: Option<&str>) -> Sharing {
        if let Some(guest) = &self.guest {
            return if path == Some(&guest.path) {
                project
                    .public_links
                    .get(&guest.path)
                    .map(|link| link.access)
                    .unwrap_or_default()
            } else {
                Sharing::Private
            };
        }
        project.permission(&self.identity, path)
    }

    pub(in crate::server) fn summary(&self) -> Result<Summary, ApiError> {
        if self.is_public() {
            return Err(ApiError::forbidden(
                "Public links cannot access project settings.",
            ));
        }
        self.with_project(|project| self.registry.summarize(project, &self.id, &self.identity))
    }

    fn canonical_permission_path(
        &self,
        project: &Project,
        path: Option<&str>,
    ) -> Result<Option<String>, ApiError> {
        #[cfg(any(windows, target_os = "macos"))]
        {
            if let Some(path) = path.filter(|_| {
                !project.pages.is_empty() || !project.folders.is_empty() || self.is_public()
            }) {
                let root = &self.library.root;
                return match root.canonical_file_path(path) {
                    Ok(path) => Ok(Some(path)),
                    Err(error) if error.status == axum::http::StatusCode::NOT_FOUND => {
                        root.canonical_destination(path).map(Some)
                    }
                    Err(error) => Err(error),
                };
            }
        }
        let _ = (project, path);
        Ok(None)
    }

    pub(in crate::server) fn document_permissions(
        &self,
        path: &str,
    ) -> Result<crate::server::permissions::DocumentPermissions, ApiError> {
        self.with_project(|project| {
            let canonical = self.canonical_permission_path(project, Some(path))?;
            let path = canonical.as_deref().unwrap_or(path);
            let permission = self.permission(project, Some(path));
            if permission < Sharing::Read {
                return Err(ApiError::forbidden("This project or page is private."));
            }
            let writable = permission == Sharing::Edit;
            Ok(crate::server::permissions::DocumentPermissions {
                writable,
                collaborative: writable
                    && (self.is_public() || project.sharing(Some(path)) == Sharing::Edit),
                owner: !self.is_public() && project.owned(&self.identity),
            })
        })
    }

    pub(in crate::server) fn check(&self, path: Option<&str>, write: bool) -> Result<(), ApiError> {
        let needed = if write { Sharing::Edit } else { Sharing::Read };
        self.with_project(|project| {
            let canonical = self.canonical_permission_path(project, path)?;
            let path = canonical.as_deref().or(path);
            if self.permission(project, path) < needed {
                return Err(ApiError::forbidden(if write {
                    "This project or page is read-only or private."
                } else {
                    "This project or page is private."
                }));
            }
            Ok(())
        })
    }

    pub(in crate::server) fn owner(&self) -> Result<(), ApiError> {
        if self.is_public() || !self.with_project(|project| Ok(project.owned(&self.identity)))? {
            return Err(ApiError::forbidden(
                "Only the project owner can perform this operation.",
            ));
        }
        Ok(())
    }

    pub(in crate::server) fn directory(&self, path: &str, write: bool) -> Result<(), ApiError> {
        files::validate_directory_path(path)?;
        if self.is_public() {
            return Err(ApiError::forbidden("Public links cannot access folders."));
        }
        self.with_project(|project| {
            #[cfg(any(windows, target_os = "macos"))]
            let canonical = self.library.root.canonical_directory_path(path)?;
            #[cfg(any(windows, target_os = "macos"))]
            let path = canonical.as_str();
            let level = project.folder_rule(path).unwrap_or(project.shared);
            if !project.owned(&self.identity)
                && level < if write { Sharing::Edit } else { Sharing::Read }
            {
                return Err(ApiError::forbidden("This folder is private or read-only."));
            }
            Ok(())
        })
    }

    pub(in crate::server) fn tree(&self) -> Result<files::Tree, ApiError> {
        if self.is_public() {
            return Err(ApiError::forbidden("Public links cannot browse projects."));
        }
        self.with_project(|project| {
            let tree = self.tree_for(project)?;
            // A rename or rule change during a scan can put different files
            // under the captured paths. Never publish that mixed snapshot.
            self.with_project(|current| {
                if std::ptr::eq(project, current) {
                    Ok(tree)
                } else {
                    Err(ApiError::conflict(
                        "Permissions changed while listing. Refresh the project.",
                    ))
                }
            })
        })
    }

    fn tree_for(&self, project: &Project) -> Result<files::Tree, ApiError> {
        if project.permission(&self.identity, None) != Sharing::Private
            || !project.folders.is_empty()
        {
            let mut tree = self.library.root.tree()?;
            tree.root = self.id.clone();
            if project.owned(&self.identity) {
                return Ok(tree);
            }
            tree.directories
                .retain(|d| folder_level(project, Some(&d.path)) != Sharing::Private);
            if !tree.panel_files.is_empty() {
                let restricted = self.restricted_assets(project, Some(&tree))?;
                tree.panel_files.retain(|p| {
                    project.sharing(Some(p)) != Sharing::Private
                        && (project.pages.contains_key(p)
                            || restricted.as_ref().is_some_and(|paths| {
                                matches!(self.includes_asset(paths, p), Ok(false))
                            }))
                });
            }
            // Directory titles come from a case-insensitive index.md match. Inspect
            // the actual scanned entries, not a guessed spelling of the index.
            let hidden_titles = tree
                .files
                .iter()
                .filter_map(|file| {
                    (file.name.eq_ignore_ascii_case("index.md")
                        && project.sharing(Some(&file.path)) == Sharing::Private)
                        .then(|| parent(&file.path))
                        .flatten()
                })
                .collect::<BTreeSet<_>>();
            for directory in &mut tree.directories {
                if hidden_titles.contains(directory.path.as_str()) {
                    directory.title = None;
                }
            }
            tree.files
                .retain(|file| project.sharing(Some(&file.path)) != Sharing::Private);
            return Ok(tree);
        }
        let mut entries = Vec::new();
        let mut panel_files = Vec::new();
        for path in project.pages.keys() {
            if project.permission(&self.identity, Some(path)) == Sharing::Private {
                continue;
            }
            if files::panels::kind(path).is_some() {
                match self.library.root.canonical_file_path(path) {
                    Ok(path) => panel_files.push(path),
                    Err(error) if error.status == axum::http::StatusCode::NOT_FOUND => (),
                    Err(error) => return Err(error),
                }
                continue;
            }
            match self.library.root.source_document(path) {
                Ok(doc) => entries.push(files::TreeFile {
                    code: doc.code,
                    id: doc.id,
                    path: path.clone(),
                    name: path.rsplit('/').next().unwrap_or(path).into(),
                    title: doc.title.map(Arc::from),
                }),
                Err(error) if error.status == axum::http::StatusCode::NOT_FOUND => {}
                Err(error) => return Err(error),
            }
        }
        Ok(files::Tree {
            root: self.id.clone(),
            files: entries,
            panel_files,
            directories: Vec::new(),
            truncated: false,
        })
    }

    pub(in crate::server) fn asset(
        &self,
        path: &str,
        document: Option<&str>,
    ) -> Result<(), ApiError> {
        files::validate_relative(path)?;
        self.with_project(|project| self.asset_for(project, path, document))
    }

    fn asset_for(
        &self,
        project: &Project,
        path: &str,
        document: Option<&str>,
    ) -> Result<(), ApiError> {
        if !self.is_public() && project.owned(&self.identity) {
            return Ok(());
        }
        let canonical = self.canonical_permission_path(project, Some(path))?;
        let path = canonical.as_deref().unwrap_or(path);
        let direct = self.permission(project, Some(path)) >= Sharing::Read;
        if project.pages.get(path) == Some(&Sharing::Private) || files::is_markdown(path) && !direct
        {
            return Err(ApiError::forbidden("This document is private."));
        }
        if files::panels::kind(path).is_some() && project.pages.contains_key(path) && direct {
            return Ok(());
        }
        if self.is_public() || !direct {
            let granted = match document {
                Some(document)
                    if project.pages.contains_key(document)
                        && self.permission(project, Some(document)) >= Sharing::Read
                        && self
                            .library
                            .root
                            .canonical_document_path(document)
                            .is_ok_and(|p| p == document) =>
                {
                    project
                        .attachments
                        .get(document)
                        .map(|paths| self.includes_asset(paths, path))
                        .transpose()?
                        .unwrap_or(false)
                }
                _ => false,
            };
            if !granted {
                return Err(ApiError::forbidden(
                    "This attachment was not included when the page was shared.",
                ));
            }
        }
        let restricted = self.restricted_assets(project, None)?;
        if restricted
            .as_ref()
            .map(|paths| self.includes_asset(paths, path))
            .transpose()?
            .unwrap_or(true)
        {
            return Err(ApiError::forbidden(
                "This attachment may belong to a private document.",
            ));
        }
        Ok(())
    }

    // Both live references and historical share snapshots protect attachments
    // stored outside the note's own directory. An incomplete scan is not proof
    // that a file is unreferenced.
    fn restricted_assets(
        &self,
        project: &Project,
        tree: Option<&files::Tree>,
    ) -> Result<Option<BTreeSet<String>>, ApiError> {
        let mut private = project
            .pages
            .iter()
            .filter(|(p, level)| **level == Sharing::Private && files::is_markdown(p))
            .map(|(p, _)| p.as_str())
            .collect::<BTreeSet<_>>();
        let mut restricted = BTreeSet::new();
        for (path, assets) in &project.attachments {
            if project.sharing(Some(path)) == Sharing::Private {
                restricted.extend(assets.iter().cloned());
            }
        }
        let scanned;
        if project
            .folders
            .values()
            .any(|level| *level == Sharing::Private)
        {
            let tree = match tree {
                Some(tree) => tree,
                None => {
                    scanned = self.library.root.tree()?;
                    &scanned
                }
            };
            if tree.truncated {
                return Ok(None);
            }
            private.extend(
                tree.files
                    .iter()
                    .filter(|file| {
                        project.folder_rule(&file.path) == Some(Sharing::Private)
                            && project.sharing(Some(&file.path)) == Sharing::Private
                    })
                    .map(|file| file.path.as_str()),
            );
        }
        for note in private {
            match self.library.root.referenced_assets(note) {
                Ok(references) => restricted.extend(references),
                Err(error) if error.status == axum::http::StatusCode::NOT_FOUND => {}
                Err(_) => return Ok(None),
            }
        }
        Ok(Some(restricted))
    }

    fn includes_asset(
        &self,
        paths: &std::collections::BTreeSet<String>,
        path: &str,
    ) -> Result<bool, ApiError> {
        if paths.contains(path) {
            return Ok(true);
        }
        #[cfg(any(windows, target_os = "macos"))]
        if !paths.is_empty() {
            let canonical = match self.library.root.canonical_file_path(path) {
                Ok(path) => path,
                Err(error) if error.status == axum::http::StatusCode::NOT_FOUND => {
                    self.library.root.canonical_destination(path)?
                }
                Err(error) => return Err(error),
            };
            for candidate in paths {
                match self.library.root.canonical_file_path(candidate) {
                    Ok(candidate) if candidate == canonical => return Ok(true),
                    Ok(_) => {}
                    Err(error) if error.status == axum::http::StatusCode::NOT_FOUND => {}
                    Err(error) => return Err(error),
                }
            }
        }
        Ok(false)
    }

    pub(in crate::server) fn remember_private_assets(
        &self,
        path: &str,
        old: &str,
        new: &str,
    ) -> Result<(), ApiError> {
        let protected = |project: &Project| {
            project.sharing(Some(path)) == Sharing::Private
                && (project.pages.contains_key(path) || project.folder_rule(path).is_some())
        };
        if self.is_public() || !self.with_project(|project| Ok(protected(project)))? {
            return Ok(());
        }
        let mut refs = crate::server::markdown::referenced_assets(path, old);
        refs.extend(crate::server::markdown::referenced_assets(path, new));
        if refs.is_empty()
            || self.with_project(|p| {
                Ok(p.attachments
                    .get(path)
                    .is_some_and(|known| refs.is_subset(known)))
            })?
        {
            return Ok(());
        }
        self.registry.mutate(|catalog| {
            let project = catalog
                .projects
                .get_mut(&self.id)
                .filter(|p| p.root == self.library.root.path())
                .ok_or_else(|| ApiError::forbidden("The project changed."))?;
            if protected(project) {
                let known = project.attachments.entry(path.to_owned()).or_default();
                known.extend(refs);
                if known.len() > 5000 {
                    return Err(ApiError::conflict(
                        "This document's protected attachment limit was reached.",
                    ));
                }
            }
            Ok(())
        })
    }
    pub(in crate::server) fn allow_uploaded_image(
        &self,
        document: &str,
        image: &str,
    ) -> Result<(), ApiError> {
        self.registry.mutate(|catalog| {
            let project = catalog
                .projects
                .get_mut(&self.id)
                .ok_or_else(|| ApiError::forbidden("The project is unavailable."))?;
            if self.permission(project, Some(document)) != Sharing::Edit
                || self.guest.as_ref().is_some_and(|guest| {
                    project
                        .public_links
                        .get(document)
                        .is_none_or(|link| super::public::digest(&link.token) != guest.digest)
                })
            {
                return Err(ApiError::forbidden("This page is read-only."));
            }
            if project.pages.contains_key(document) {
                let paths = project.attachments.entry(document.into()).or_default();
                if paths.len() >= 5000 {
                    return Err(ApiError::conflict(
                        "The shared attachment limit was reached.",
                    ));
                }
                paths.insert(image.into());
            }
            Ok(())
        })
    }
}
