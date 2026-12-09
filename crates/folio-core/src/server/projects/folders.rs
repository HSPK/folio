use super::{ApiError, Registry, Sharing, Summary};
use crate::{auth::AuthenticatedUser, server::state_store::resources::ResourceKind};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub(in crate::server) enum FolderPermission {
    Inherit,
    Private,
    Read,
    Edit,
}

impl Registry {
    pub(super) fn folder_permission(
        &self,
        id: &str,
        user: &AuthenticatedUser,
        folder: &str,
        permission: FolderPermission,
    ) -> Result<Summary, ApiError> {
        let (identity, catalog) = self.catalog_for(user)?;
        let project = catalog
            .projects
            .get(id)
            .filter(|p| p.owned(&identity))
            .ok_or_else(|| ApiError::forbidden("Only the owner can change folder permissions."))?;
        let library = self.library(id, project)?;
        // Share the mutation order with moves: the UUID must still name this directory at commit.
        let _saving = library
            .saves
            .lock()
            .map_err(|_| ApiError::internal("The save lock is unavailable."))?;
        self.mutate(|catalog| {
            let project = catalog
                .projects
                .get_mut(id)
                .filter(|p| p.owned(&identity) && p.root == library.root.path())
                .ok_or_else(|| ApiError::conflict("The project changed. Reopen its settings."))?;
            let store = library.root.resource_store()?;
            let resource = store.resource(folder, false)?;
            if resource.kind != ResourceKind::Directory {
                return Err(ApiError::bad_request("Choose a folder."));
            }
            let path = library.root.canonical_directory_path(&resource.path)?;
            if path != resource.path {
                return Err(ApiError::conflict("The folder moved. Refresh the project."));
            }
            let level = match permission {
                FolderPermission::Inherit => None,
                FolderPermission::Private => Some(Sharing::Private),
                FolderPermission::Read => Some(Sharing::Read),
                FolderPermission::Edit => Some(Sharing::Edit),
            };
            if let Some(level) = level {
                if project.folders.len() >= 5000 && !project.folders.contains_key(&path) {
                    return Err(ApiError::conflict(
                        "The folder permission limit was reached.",
                    ));
                }
                project.folders.insert(path, level);
            } else {
                project.folders.remove(&path);
            }
            self.summarize(project, id, &identity)
        })
    }
}
