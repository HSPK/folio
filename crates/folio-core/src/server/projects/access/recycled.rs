use super::{Access, ApiError, Sharing, within};
use crate::server::{
    recycle::RecycledPermissions,
    state_store::resources::{Resource, ResourceKind},
};
use std::collections::{BTreeMap, BTreeSet};

impl Access {
    pub(in crate::server) fn privatize_recycled(
        &self,
        root: &str,
        directory: bool,
        documents: &BTreeMap<String, BTreeSet<String>>,
    ) -> Result<RecycledPermissions, ApiError> {
        self.owner()?;
        self.registry.mutate(|catalog| {
            let project = catalog
                .projects
                .get_mut(&self.id)
                .filter(|p| p.owned(&self.identity) && p.root == self.library.root.path())
                .ok_or_else(|| ApiError::forbidden("The project or owner changed."))?;
            let mut saved = RecycledPermissions::default();
            if directory {
                for path in documents.keys() {
                    if !project.pages.contains_key(path) && project.folder_rule(path).is_some() {
                        saved.inherited.insert(path.clone());
                    }
                }
                project.folders.retain(|path, level| {
                    if within(path, root) {
                        saved.folders.insert(path.clone(), *level);
                        false
                    } else {
                        true
                    }
                });
                // A replacement at this pathname must not inherit the deleted folder's grants.
                project.folders.insert(root.to_owned(), Sharing::Private);
                if project.folders.len() > 5000 {
                    return Err(ApiError::conflict(
                        "The folder permission limit was reached.",
                    ));
                }
            }
            for (path, assets) in documents {
                project.pages.insert(path.clone(), Sharing::Private);
                project
                    .attachments
                    .entry(path.clone())
                    .or_default()
                    .extend(assets.iter().cloned());
            }
            if project.pages.len() > 5000 {
                return Err(ApiError::conflict(
                    "The document permission limit was reached.",
                ));
            }
            for (path, level) in &mut project.pages {
                if within(path, root) {
                    *level = Sharing::Private;
                }
            }
            project.public_links.retain(|path, _| !within(path, root));
            Ok(saved)
        })
    }

    pub(in crate::server) fn restore_folder_permissions(
        &self,
        root: &str,
        saved: &RecycledPermissions,
        members: &[Resource],
    ) -> Result<(), ApiError> {
        self.owner()?;
        self.registry.mutate(|catalog| {
            let project = catalog
                .projects
                .get_mut(&self.id)
                .filter(|p| p.owned(&self.identity) && p.root == self.library.root.path())
                .ok_or_else(|| ApiError::forbidden("The project or owner changed."))?;
            project.folders.retain(|p, _| !within(p, root));
            for member in members.iter().filter(|m| within(&m.path, root)) {
                if member.kind == ResourceKind::Directory {
                    if let Some(level) = saved.folders.get(&member.path) {
                        project.folders.insert(member.path.clone(), *level);
                    }
                } else if member.kind == ResourceKind::Document
                    && saved.inherited.contains(&member.path)
                {
                    project.pages.remove(&member.path);
                }
            }
            if project.folders.len() > 5000 {
                return Err(ApiError::conflict(
                    "The folder permission limit was reached.",
                ));
            }
            Ok(())
        })
    }
}
