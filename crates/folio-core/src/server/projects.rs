use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    fs::{self, File, OpenOptions},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use fs2::FileExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{
    auth::{AuthenticatedUser, Role, UserStore},
    storage::{PublishMode, load_json, save_json},
};

use super::{ApiError, Library, files, hex};

mod access;
pub(super) mod api;
mod folders;
mod identities;
pub(super) mod public;
mod settings;
pub(super) mod shares;
pub(super) mod watch_access;
pub(super) use access::Access;
use public::{PublicLink, PublicLinkInfo};
use settings::SettingsUpdate;

#[cfg(test)]
mod access_tests;

#[derive(Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub(super) enum Sharing {
    #[default]
    Private,
    Read,
    Edit,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Project {
    name: String,
    owner: Option<String>,
    owner_id: Option<String>,
    root: PathBuf,
    shared: Sharing,
    pages: BTreeMap<String, Sharing>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    folders: BTreeMap<String, Sharing>,
    #[serde(default)]
    attachments: BTreeMap<String, BTreeSet<String>>,
    #[serde(default = "default_image_directory")]
    image_directory: String,
    #[serde(default)]
    public_links: BTreeMap<String, PublicLink>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Catalog {
    version: u32,
    projects: BTreeMap<String, Project>,
    #[serde(skip)]
    public_index: HashMap<String, (String, String)>,
}

#[derive(Serialize)]
pub(super) struct ProjectLabel {
    pub id: String,
    pub name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Summary {
    code: String,
    pub(in crate::server) id: String,
    pub(in crate::server) name: String,
    owner: Option<String>,
    owned: bool,
    root: Option<PathBuf>,
    shared: Sharing,
    access: Sharing,
    pages: BTreeMap<String, Sharing>,
    document_ids: BTreeMap<String, String>,
    folders: BTreeMap<String, Sharing>,
    folder_ids: BTreeMap<String, String>,
    image_directory: String,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    public_links: BTreeMap<String, PublicLinkInfo>,
}

impl Project {
    fn owned(&self, user: &str) -> bool {
        self.owner_id.as_deref() == Some(user)
    }

    fn permission(&self, user: &str, path: Option<&str>) -> Sharing {
        if self.owned(user) {
            Sharing::Edit
        } else {
            self.sharing(path)
        }
    }

    fn sharing(&self, path: Option<&str>) -> Sharing {
        let Some(path) = path else { return self.shared };
        if let Some(level) = self.pages.get(path) {
            return *level;
        }
        self.folder_rule(path).unwrap_or(self.shared)
    }

    fn folder_rule(&self, path: &str) -> Option<Sharing> {
        if self.folders.is_empty() {
            return None;
        }
        std::iter::successors(Some(path), |p| p.rsplit_once('/').map(|(parent, _)| parent))
            .find_map(|p| self.folders.get(p).copied())
    }

    fn visible(&self, user: &str) -> bool {
        self.owned(user)
            || self.shared != Sharing::Private
            || self.pages.values().any(|level| *level != Sharing::Private)
            || self
                .folders
                .values()
                .any(|level| *level != Sharing::Private)
    }
}

pub(super) struct Registry {
    path: PathBuf,
    managed: PathBuf,
    protected: PathBuf,
    libraries: Mutex<HashMap<String, Arc<Library>>>,
    update: Mutex<()>,
    initial_root: PathBuf,
    users: UserStore,
    cache: Mutex<Option<(std::time::SystemTime, u64, Arc<Catalog>)>>,
    storage: Mutex<Option<Arc<super::state_store::Store>>>,
    short_link_misses: Mutex<public::MissBudget>,
}

impl Registry {
    pub(super) fn open(root: Arc<files::Root>, users: &UserStore) -> Result<Self, String> {
        let directory = users
            .path()
            .parent()
            .ok_or("The user database has no parent directory.")?;
        let directory = if directory.exists() {
            fs::canonicalize(directory)
        } else {
            std::path::absolute(directory)
        }
        .map_err(|error| error.to_string())?;
        let scope = hex(&Sha256::digest(root.path().to_string_lossy().as_bytes()));
        let registry = Self {
            path: directory.join(format!("projects-{}.json", &scope[..16])),
            managed: directory.join(format!("projects-{}", &scope[..16])),
            protected: directory,
            libraries: Mutex::new(HashMap::new()),
            update: Mutex::new(()),
            initial_root: root.path().into(),
            users: users.clone(),
            cache: Mutex::new(None),
            storage: Mutex::new(None),
            short_link_misses: Mutex::new(public::MissBudget::default()),
        };
        if registry.load().map_err(|error| error.message)?.is_some() {
            registry
                .bind_public_identities()
                .map_err(|error| error.message)?;
        }
        Ok(registry)
    }

    fn initialize(&self) -> Result<(), ApiError> {
        if self.load()?.is_some() {
            return Ok(());
        }
        fs::create_dir_all(&self.protected)
            .map_err(|error| ApiError::io("Could not create project storage", error))?;
        let _lock = self.lock()?;
        if self.load()?.is_none() {
            let owner = self
                .users
                .list()
                .map_err(ApiError::internal)?
                .into_iter()
                .find(|user| user.role == Role::Admin)
                .map(|user| user.username);
            let project = Project {
                name: self
                    .initial_root
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .into_owned(),
                owner_id: owner
                    .as_deref()
                    .map(|owner| self.users.account_id(owner))
                    .transpose()
                    .map_err(ApiError::internal)?,
                owner,
                root: self.initial_root.clone(),
                shared: Sharing::Private,
                pages: BTreeMap::new(),
                folders: BTreeMap::new(),
                attachments: BTreeMap::new(),
                image_directory: default_image_directory(),
                public_links: BTreeMap::new(),
            };
            save_json(
                &self.path,
                "projects",
                &Catalog {
                    version: 1,
                    projects: BTreeMap::from([("default".into(), project)]),
                    public_index: HashMap::new(),
                },
                PublishMode::Create,
            )
            .map_err(ApiError::internal)?;
        }
        Ok(())
    }

    fn lock(&self) -> Result<File, ApiError> {
        let mut options = OpenOptions::new();
        options.read(true).write(true).create(true).truncate(false);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
        }
        let file = options
            .open(self.path.with_extension("lock"))
            .map_err(|error| ApiError::io("Could not open the project lock", error))?;
        file.lock_exclusive()
            .map_err(|error| ApiError::io("Could not lock projects", error))?;
        Ok(file)
    }

    fn load(&self) -> Result<Option<Arc<Catalog>>, ApiError> {
        let metadata = match fs::metadata(&self.path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(ApiError::io("Could not inspect projects", error)),
        };
        let modified = metadata
            .modified()
            .map_err(|error| ApiError::io("Could not inspect project version", error))?;
        let mut cache = self
            .cache
            .lock()
            .map_err(|_| ApiError::internal("Project cache is unavailable."))?;
        if let Some((stamp, length, catalog)) = &*cache {
            if *stamp == modified && *length == metadata.len() {
                return Ok(Some(catalog.clone()));
            }
        }
        let saved: Option<serde_json::Value> =
            load_json(&self.path, "projects").map_err(ApiError::internal)?;
        let mut catalog: Option<Catalog> = saved
            .map(|mut value| {
                // Ignore only retired Git metadata; other unknown fields remain errors.
                if let Some(projects) = value.get_mut("projects").and_then(|v| v.as_object_mut()) {
                    for project in projects.values_mut().filter_map(|v| v.as_object_mut()) {
                        for field in ["repository", "token", "gitSync"] {
                            project.remove(field);
                        }
                    }
                }
                serde_json::from_value(value).map_err(|error| {
                    ApiError::internal(format!("Could not read the project catalog: {error}"))
                })
            })
            .transpose()?;
        if let Some(catalog) = &mut catalog {
            if catalog.version != 1 || catalog.projects.len() > 1024 {
                return Err(ApiError::internal(
                    "The project catalog is unsupported or too large.",
                ));
            }
            for (id, project) in &mut catalog.projects {
                if !valid_id(id)
                    || project.name.is_empty()
                    || !project.root.is_absolute()
                    || project.pages.len() > 5000
                    || project.folders.len() > 5000
                {
                    return Err(ApiError::internal(
                        "The project catalog contains an invalid entry.",
                    ));
                }
                for path in project.pages.keys() {
                    files::panels::share_kind(path)?;
                }
                for path in project.folders.keys() {
                    files::validate_directory_path(path)?;
                }
                for (path, link) in &mut project.public_links {
                    files::panels::share_kind(path)?;
                    link.validate()?;
                    link.code = self
                        .storage()?
                        .page_code("s", &public::digest(&link.token))?;
                    if project.pages.get(path) != Some(&link.access) {
                        return Err(ApiError::internal(
                            "Public link permissions do not match the document.",
                        ));
                    }
                    if catalog
                        .public_index
                        .insert(public::digest(&link.code), (id.clone(), path.clone()))
                        .is_some()
                        || catalog
                            .public_index
                            .insert(public::digest(&link.token), (id.clone(), path.clone()))
                            .is_some()
                        || catalog
                            .public_index
                            .insert(
                                public::digest(&link.short_id()?),
                                (id.clone(), path.clone()),
                            )
                            .is_some()
                    {
                        return Err(ApiError::internal(
                            "Duplicate public link in project storage.",
                        ));
                    }
                }
            }
        }
        let catalog = catalog.map(Arc::new);
        *cache = catalog
            .as_ref()
            .map(|catalog| (modified, metadata.len(), catalog.clone()));
        Ok(catalog)
    }

    fn catalog(&self) -> Result<Arc<Catalog>, ApiError> {
        self.load()?
            .ok_or_else(|| ApiError::internal("The project catalog is missing."))
    }

    fn mutate<T>(
        &self,
        operation: impl FnOnce(&mut Catalog) -> Result<T, ApiError>,
    ) -> Result<T, ApiError> {
        self.initialize()?;
        let _update = self
            .update
            .lock()
            .map_err(|_| ApiError::internal("Project updates are unavailable."))?;
        let _file = self.lock()?;
        let mut catalog = (*self.catalog()?).clone();
        let result = operation(&mut catalog)?;
        save_json(&self.path, "projects", &catalog, PublishMode::Replace)
            .map_err(ApiError::internal)?;
        *self
            .cache
            .lock()
            .map_err(|_| ApiError::internal("Project cache is unavailable."))? = None;
        Ok(result)
    }

    fn catalog_for(&self, user: &AuthenticatedUser) -> Result<(String, Arc<Catalog>), ApiError> {
        self.initialize()?;
        let identity = self
            .users
            .account_id(&user.username)
            .map_err(ApiError::internal)?;
        let mut catalog = self.catalog()?;
        if user.role == Role::Admin
            && catalog
                .projects
                .get("default")
                .is_some_and(|p| p.owner.is_none())
        {
            self.mutate(|catalog| {
                if let Some(project) = catalog.projects.get_mut("default") {
                    if project.owner.is_none() {
                        project.owner = Some(user.username.clone());
                        project.owner_id = Some(identity.clone());
                    }
                }
                Ok(())
            })?;
            catalog = self.catalog()?;
        }
        Ok((identity, catalog))
    }

    pub(super) fn list(&self, user: &AuthenticatedUser) -> Result<Vec<Summary>, ApiError> {
        let (identity, catalog) = self.catalog_for(user)?;
        catalog
            .projects
            .iter()
            .filter(|(_, p)| p.visible(&identity))
            .map(|(id, p)| self.summarize(p, id, &identity))
            .collect()
    }

    pub(super) fn search_labels(
        &self,
        user: &AuthenticatedUser,
        selected: Option<&str>,
    ) -> Result<Vec<ProjectLabel>, ApiError> {
        let (identity, catalog) = self.catalog_for(user)?;
        let projects: Vec<_> = catalog
            .projects
            .iter()
            .filter(|(id, p)| selected.is_none_or(|key| key == id.as_str()) && p.visible(&identity))
            .map(|(id, p)| ProjectLabel {
                id: id.clone(),
                name: p.name.clone(),
            })
            .collect();
        if selected.is_some() && projects.is_empty() {
            return Err(ApiError::forbidden(
                "This project is not available to search.",
            ));
        }
        Ok(projects)
    }

    pub(super) fn project(&self, id: &str, user: &str) -> Result<Project, ApiError> {
        self.with_project(id, user, |project| Ok(project.clone()))
    }

    pub(super) fn with_project<T>(
        &self,
        id: &str,
        user: &str,
        operation: impl FnOnce(&Project) -> Result<T, ApiError>,
    ) -> Result<T, ApiError> {
        let catalog = self.catalog()?;
        let project = catalog
            .projects
            .get(id)
            .filter(|p| p.visible(user))
            .ok_or_else(|| {
                ApiError::forbidden(
                    "This project is private, removed, or no longer shared with you.",
                )
            })?;
        operation(project)
    }

    pub(super) fn resolve(
        self: &Arc<Self>,
        id: &str,
        user: &AuthenticatedUser,
    ) -> Result<Access, ApiError> {
        if !valid_id(id) {
            return Err(ApiError::bad_request("Invalid project identifier."));
        }
        let identity = if id == "default" {
            self.catalog_for(user)?.0
        } else {
            self.users
                .account_id(&user.username)
                .map_err(ApiError::internal)?
        };
        let library = self.with_project(id, &identity, |project| self.library(id, project))?;
        Ok(Access {
            registry: self.clone(),
            id: id.into(),
            username: user.username.clone(),
            identity,
            library,
            guest: None,
        })
    }

    fn library(&self, id: &str, project: &Project) -> Result<Arc<Library>, ApiError> {
        let mut libraries = self
            .libraries
            .lock()
            .map_err(|_| ApiError::internal("Projects are unavailable."))?;
        let library = match libraries
            .get(id)
            .filter(|library| library.root.path() == project.root)
        {
            Some(library) => library.clone(),
            None => {
                let mut library = Library::new(Arc::new(files::Root::open(&project.root)?));
                let store = self.storage()?.project(id);
                library.root.attach_resources(store.clone())?;
                library.store = Some(store);
                let library = Arc::new(library);
                libraries.insert(id.into(), library.clone());
                library
            }
        };
        Ok(library)
    }

    pub(super) fn storage(&self) -> Result<Arc<super::state_store::Store>, ApiError> {
        let mut storage = self
            .storage
            .lock()
            .map_err(|_| ApiError::internal("Workspace storage is unavailable."))?;
        if let Some(store) = &*storage {
            return Ok(store.clone());
        }
        let store = super::state_store::Store::open(&self.managed.join(".state/workspace.sqlite"))?;
        *storage = Some(store.clone());
        Ok(store)
    }

    fn insert(
        &self,
        user: &AuthenticatedUser,
        id: String,
        project: Project,
    ) -> Result<Summary, ApiError> {
        let identity = self
            .users
            .account_id(&user.username)
            .map_err(ApiError::internal)?;
        self.mutate(|catalog| {
            if catalog.projects.len() >= 1024
                || catalog
                    .projects
                    .values()
                    .filter(|p| p.owned(&identity))
                    .count()
                    >= 128
            {
                return Err(ApiError::conflict(
                    "The project limit has been reached (128 per user).",
                ));
            }
            catalog.check_root(None, &project.root)?;
            let summary = self.summarize(&project, &id, &identity)?;
            catalog.projects.insert(id, project);
            Ok(summary)
        })
    }
}

pub(super) fn default_image_directory() -> String {
    "assets/images".into()
}

fn valid_id(id: &str) -> bool {
    id == "default" || (id.len() == 32 && id.bytes().all(|byte| byte.is_ascii_hexdigit()))
}

fn validate_name(name: String) -> Result<String, ApiError> {
    let name = name.trim();
    if name.is_empty() || name.len() > 200 || name.chars().any(char::is_control) {
        return Err(ApiError::bad_request(
            "Project names must contain 1-200 bytes without control characters.",
        ));
    }
    Ok(name.into())
}

fn private_directory(path: &Path) -> Result<(), ApiError> {
    let builder = fs::DirBuilder::new();
    #[cfg(unix)]
    let builder = {
        use std::os::unix::fs::DirBuilderExt;
        let mut builder = builder;
        builder.mode(0o700);
        builder
    };
    builder
        .create(path)
        .map_err(|error| ApiError::io("Could not create the project directory", error))
}
