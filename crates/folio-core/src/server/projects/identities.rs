use super::{ApiError, Project, Registry, Sharing, Summary};
use crate::server::state_store::resources::{ResourceKind, validate_id};
use std::collections::BTreeMap;

impl Project {
    pub(super) fn summary(&self, id: &str, user: &str) -> Summary {
        let owned = self.owned(user);
        let pages: BTreeMap<_, _> = self
            .pages
            .iter()
            .filter(|(_, level)| owned || **level != Sharing::Private)
            .map(|(path, level)| (path.clone(), *level))
            .collect();
        let mut folders: BTreeMap<_, _> = self
            .folders
            .iter()
            .filter(|(_, level)| owned || **level != Sharing::Private)
            .map(|(path, level)| (path.clone(), *level))
            .collect();
        if !owned && folders.len() < self.folders.len() {
            // A private breadcrumb can expose a shared descendant, not create rights on its parent.
            for path in pages.keys().chain(
                self.folders
                    .iter()
                    .filter_map(|(p, level)| (*level != Sharing::Private).then_some(p)),
            ) {
                let mut ancestor = path.as_str();
                while let Some((parent, _)) = ancestor.rsplit_once('/') {
                    if self.folders.get(parent) == Some(&Sharing::Private) {
                        folders.entry(parent.to_owned()).or_insert(Sharing::Private);
                    }
                    ancestor = parent;
                }
            }
        }
        Summary {
            code: String::new(),
            id: id.into(),
            name: self.name.clone(),
            owner: self.owner.clone(),
            owned,
            root: owned.then(|| self.root.clone()),
            shared: self.shared,
            access: self.permission(user, None),
            pages,
            document_ids: BTreeMap::new(),
            folders,
            folder_ids: BTreeMap::new(),
            image_directory: self.image_directory.clone(),
            public_links: if owned {
                self.public_links
                    .iter()
                    .map(|(path, link)| (path.clone(), link.info()))
                    .collect()
            } else {
                BTreeMap::new()
            },
        }
    }
}

impl Registry {
    pub(super) fn summarize(
        &self,
        project: &Project,
        id: &str,
        user: &str,
    ) -> Result<Summary, ApiError> {
        let mut summary = project.summary(id, user);
        summary.code = if id == "default" {
            id.to_owned()
        } else {
            self.storage()?.page_code("p", id)?
        };
        // A public link always has a matching explicit page rule (validated on load).
        let mut paths: Vec<_> = summary.pages.keys().map(String::as_str).collect();
        if summary.owned {
            paths.extend(summary.folders.keys().map(String::as_str));
        }
        if paths.is_empty() {
            return Ok(summary);
        }
        let store = self.storage()?.project(id);
        for (path, resource, kind) in store.active_rule_ids(&paths)? {
            if kind == ResourceKind::Directory && summary.folders.contains_key(&path) {
                summary.folder_ids.insert(path, resource);
            } else if summary.pages.contains_key(&path)
                && super::files::panels::share_kind(&path)? == kind
            {
                summary.document_ids.insert(path, resource);
            }
        }
        // Catalogs predating resource IDs may still contain path-only document rules.
        if summary.owned && summary.document_ids.len() != summary.pages.len() {
            let root = super::files::Root::open(&project.root)?;
            let mut legacy = Vec::new();
            for path in summary.pages.keys() {
                if summary.document_ids.contains_key(path) {
                    continue;
                }
                let kind = super::files::panels::share_kind(path)?;
                if let Some(old) = store.resource_at_path(path, true)? {
                    if old.kind == kind && old.deleted {
                        summary.document_ids.insert(path.clone(), old.id);
                    }
                } else if root.canonical_file_path(path).as_deref().ok() == Some(path.as_str()) {
                    legacy.push((path.clone(), kind));
                }
            }
            for resource in store.identify_many(&legacy)? {
                summary.document_ids.insert(resource.path, resource.id);
            }
        }
        Ok(summary)
    }

    pub(super) fn bind_public_identities(&self) -> Result<(), ApiError> {
        if !self.catalog()?.projects.values().any(|project| {
            project
                .public_links
                .values()
                .any(|link| link.resource.is_none())
        }) {
            return Ok(());
        }
        self.mutate(|catalog| {
            for (id, project) in &mut catalog.projects {
                let store = self.storage()?.project(id);
                let paths = project
                    .public_links
                    .iter()
                    .filter(|(_, link)| link.resource.is_none())
                    .map(|(path, _)| Ok((path.clone(), super::files::panels::share_kind(path)?)))
                    .collect::<Result<Vec<_>, ApiError>>()?;
                for resource in store.identify_many(&paths)? {
                    if let Some(link) = project.public_links.get_mut(&resource.path) {
                        link.resource = Some(resource.id);
                    }
                }
            }
            Ok(())
        })
    }

    pub(super) fn permission_path(
        &self,
        project: &str,
        document: &str,
    ) -> Result<String, ApiError> {
        validate_id(document)?;
        let store = self.storage()?.project(project);
        let resource = store.resource(document, true)?;
        if resource.kind != super::files::panels::share_kind(&resource.path)? {
            return Err(ApiError::bad_request("Choose a file resource."));
        }
        if store
            .resource_at_path(&resource.path, false)?
            .is_some_and(|active| active.id != resource.id)
        {
            return Err(ApiError::conflict(
                "This location now belongs to another document. Its permissions cannot be changed through the old identity.",
            ));
        }
        Ok(resource.path)
    }
}
