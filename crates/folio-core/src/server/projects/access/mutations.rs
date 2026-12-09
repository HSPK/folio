use super::{
    Access, ApiError, Project, Sharing, boundary, files, folder_level, has_rules_below, parent,
    within,
};
use std::collections::BTreeMap;

impl Access {
    pub(in crate::server) fn image_directory(&self, document: &str) -> Result<String, ApiError> {
        self.with_project(|project| {
            if project.folders.is_empty() {
                return Ok(project.image_directory.clone());
            }
            let configured = &project.image_directory;
            let mut canonical = configured.clone();
            // store_image may create missing components. Compare the real
            // spelling of every existing ancestor before deciding its scope.
            for dir in std::iter::successors(Some(configured.as_str()), |p| parent(p)) {
                match self.library.root.canonical_directory_path(dir) {
                    Ok(existing) => {
                        canonical = format!("{existing}{}", &configured[dir.len()..]);
                        break;
                    }
                    Err(error) if error.status == axum::http::StatusCode::NOT_FOUND => {}
                    Err(error) => return Err(error),
                }
            }
            let target = boundary(project, &canonical);
            if boundary(project, document) != target
                || folder_level(project, Some(&canonical)) != Sharing::Edit
            {
                if let Some(parent) = parent(document) {
                    return Ok(parent.to_owned());
                }
                if !project.owned(&self.identity)
                    && (target.is_some() || !project.pages.contains_key(document))
                {
                    return Err(ApiError::forbidden("The image folder is not writable."));
                }
            }
            Ok(canonical)
        })
    }

    pub(in crate::server) fn create_at(&self, path: &str) -> Result<(), ApiError> {
        files::validate_relative(path)?;
        if self.is_public() {
            return Err(ApiError::forbidden("Public links cannot create entries."));
        }
        let canonical = self.library.root.canonical_destination(path)?;
        self.with_project(|project| {
            if !project.owned(&self.identity)
                && (folder_level(project, parent(&canonical)) != Sharing::Edit
                    || project.sharing(Some(&canonical)) != Sharing::Edit
                    || has_rules_below(project, &canonical))
            {
                return Err(ApiError::forbidden(
                    "This location is protected or its parent is not editable.",
                ));
            }
            Ok(())
        })
    }

    pub(in crate::server) fn movable(&self, path: &str, destination: &str) -> Result<(), ApiError> {
        self.with_project(|project| {
            self.move_permissions(project, path, destination)?;
            if !project.owned(&self.identity) {
                let Some(restricted) = self.restricted_assets(project, None)? else {
                    return Err(ApiError::forbidden(
                        "The attachment permissions could not be verified.",
                    ));
                };
                for asset in restricted {
                    #[cfg(any(windows, target_os = "macos"))]
                    let asset = match self.library.root.canonical_file_path(&asset) {
                        Ok(asset) => asset,
                        Err(error) if error.status == axum::http::StatusCode::NOT_FOUND => asset,
                        Err(error) => return Err(error),
                    };
                    if within(&asset, path) || within(&asset, destination) {
                        return Err(ApiError::forbidden(
                            "This location contains protected attachments.",
                        ));
                    }
                }
            }
            Ok(())
        })
    }

    fn move_permissions(&self, project: &Project, old: &str, new: &str) -> Result<(), ApiError> {
        if self.is_public() || project.root != self.library.root.path() {
            return Err(ApiError::forbidden("The move is not permitted."));
        }
        if !project.owned(&self.identity)
            && (has_rules_below(project, old)
                || boundary(project, old) != boundary(project, new)
                || folder_level(project, parent(old)) != Sharing::Edit
                || folder_level(project, parent(new)) != Sharing::Edit
                || project.sharing(Some(old)) != Sharing::Edit
                || project.sharing(Some(new)) != Sharing::Edit)
        {
            return Err(ApiError::forbidden(
                "Only the owner can move entries across permission boundaries.",
            ));
        }
        if has_rules_below(project, new)
            || project
                .attachments
                .iter()
                .any(|(p, refs)| !refs.is_empty() && within(p, new))
        {
            return Err(ApiError::conflict(
                "The destination already has permissions. Choose another destination.",
            ));
        }
        Ok(())
    }

    pub(in crate::server) fn move_entry(
        &self,
        old: &str,
        new: &str,
    ) -> Result<files::MovedEntry, ApiError> {
        let root = &self.library.root;
        // Check the actual source type and target vacancy again after rewriting
        // backlinks, before installing a rule on the destination pathname.
        let directory = root.check_move(old, new)? == "directory";
        if !directory {
            files::panels::share_kind(new)?;
        }
        let protect = self.with_project(|project| {
            self.move_permissions(project, old, new)?;
            Ok(project.owned(&self.identity)
                && (!project.pages.is_empty()
                    || !project.folders.is_empty()
                    || !project.attachments.is_empty()))
        })?;
        if protect {
            // Filesystem and catalog publication cannot be atomic. Install a
            // deny before publishing the new pathname, retaining source rules
            // until the rename and its identity transaction have succeeded.
            self.registry.mutate(|catalog| {
                let project = catalog
                    .projects
                    .get_mut(&self.id)
                    .ok_or_else(|| ApiError::forbidden("This project no longer exists."))?;
                self.move_permissions(project, old, new)?;
                let rules = if directory {
                    &mut project.folders
                } else {
                    &mut project.pages
                };
                if rules.len() >= 5000 {
                    return Err(ApiError::conflict(
                        "There is no room to protect this move. Remove an unused permission first.",
                    ));
                }
                rules.insert(new.to_owned(), Sharing::Private);
                Ok(())
            })?;
        }
        let published = std::cell::Cell::new(false);
        let entry = match root.move_entry_observed(old, new, |moved| published.set(moved)) {
            Ok(entry) => entry,
            Err(error) => {
                // A concurrent creator can win the no-replace rename. Its
                // unrelated data must never acquire our temporary private rule.
                if protect && !published.get() {
                    self.clear_move_guard(new, directory)?;
                }
                return Err(error);
            }
        };
        let finalize = self.relocate_permissions(old, new, protect.then_some(directory));
        if let Err(error) = finalize {
            root.move_entry(new, old).map_err(|rollback| ApiError::internal(format!(
                "The move's permissions could not be stored or rolled back: {} / {}. Repair storage before editing this resource.",
                error.message, rollback.message
            )))?;
            if protect {
                self.clear_move_guard(new, directory)?;
            }
            return Err(error);
        }
        Ok(entry)
    }

    fn clear_move_guard(&self, new: &str, directory: bool) -> Result<(), ApiError> {
        self.registry.mutate(|catalog| {
            let project = catalog
                .projects
                .get_mut(&self.id)
                .filter(|p| p.root == self.library.root.path() && p.owned(&self.identity))
                .ok_or_else(|| ApiError::forbidden("The project or owner changed."))?;
            remove_guard(project, new, directory)
        })
    }

    fn relocate_permissions(
        &self,
        old: &str,
        new: &str,
        guard: Option<bool>,
    ) -> Result<(), ApiError> {
        self.registry.mutate(|catalog| {
            let project = catalog
                .projects
                .get_mut(&self.id)
                .ok_or_else(|| ApiError::forbidden("This project no longer exists."))?;
            if let Some(directory) = guard {
                remove_guard(project, new, directory)?;
            }
            self.move_permissions(project, old, new)?;
            let moved =
                |path: &str| within(path, old).then(|| format!("{new}{}", &path[old.len()..]));
            relocate(&mut project.folders, moved);
            relocate(&mut project.pages, moved);
            relocate(&mut project.public_links, moved);
            relocate(&mut project.attachments, moved);
            for assets in project.attachments.values_mut() {
                *assets = assets
                    .iter()
                    .map(|p| moved(p).unwrap_or_else(|| p.clone()))
                    .collect();
            }
            Ok(())
        })
    }
}

fn remove_guard(project: &mut Project, new: &str, directory: bool) -> Result<(), ApiError> {
    let rules = if directory {
        &mut project.folders
    } else {
        &mut project.pages
    };
    if rules.get(new) != Some(&Sharing::Private) {
        return Err(ApiError::conflict(
            "The destination permissions changed during the move.",
        ));
    }
    rules.remove(new);
    Ok(())
}

fn relocate<T>(rules: &mut BTreeMap<String, T>, moved: impl Fn(&str) -> Option<String>) {
    let paths = rules
        .keys()
        .filter_map(|path| moved(path).map(|next| (path.clone(), next)))
        .collect::<Vec<_>>();
    for (path, next) in paths {
        if let Some(level) = rules.remove(&path) {
            rules.insert(next, level);
        }
    }
}
