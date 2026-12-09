use super::{
    ApiError, AppState, Work, files,
    routes::{blocking, json_error},
    state_store::resources::{Resource, ResourceKind},
};
use axum::{
    Json,
    extract::{
        Extension, Query,
        rejection::{JsonRejection, QueryRejection},
    },
    http::{HeaderValue, header},
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

#[derive(Deserialize)]
pub(super) struct QueryId {
    pub id: String,
}

#[derive(Deserialize)]
pub(super) struct AssetQuery {
    id: String,
    document: Option<String>,
}

pub(super) async fn asset(
    Extension(state): Extension<Arc<AppState>>,
    Extension(work): Extension<Arc<Work>>,
    query: Result<Query<AssetQuery>, QueryRejection>,
) -> Result<Response, ApiError> {
    let Query(query) = query.map_err(|error| {
        ApiError::bad_request(format!("Invalid asset query: {}", error.body_text()))
    })?;
    let asset = blocking(state, work, move |state, _| {
        let path = state.resource_path(&query.id, ResourceKind::Asset, false)?;
        let document = query
            .document
            .as_deref()
            .map(|id| state.document_path(id))
            .transpose()?;
        if let Some(access) = &state.access {
            access.asset(&path, document.as_deref())?;
        }
        state.root.asset(&path)
    })
    .await?;
    let mut response = ([(header::CONTENT_TYPE, asset.mime)], asset.bytes).into_response();
    response.headers_mut().insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_static(if asset.download {
            "attachment"
        } else {
            "inline"
        }),
    );
    Ok(response)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Resolve {
    path: String,
    kind: ResourceKind,
    document: Option<String>,
}

#[derive(Serialize)]
pub(super) struct Resolved {
    #[serde(flatten)]
    resource: Resource,
}

impl AppState {
    pub(super) fn authorize_creation(&self, path: &str) -> Result<(), ApiError> {
        match &self.access {
            Some(access) => access.create_at(path),
            None => self.authorize(None, true),
        }
    }

    pub(super) fn authorize_directory(&self, path: &str, write: bool) -> Result<(), ApiError> {
        match &self.access {
            Some(access) => access.directory(path, write),
            None => self.authorize(None, write),
        }
    }

    pub(super) fn resource_path(
        &self,
        id: &str,
        kind: ResourceKind,
        deleted: bool,
    ) -> Result<String, ApiError> {
        let resource = self.root.resource_store()?.resource(id, deleted)?;
        if resource.kind != kind {
            return Err(ApiError::bad_request(
                "The resource ID has a different type.",
            ));
        }
        Ok(resource.path)
    }

    pub(super) fn document_path(&self, id: &str) -> Result<String, ApiError> {
        self.resource_path(id, ResourceKind::Document, false)
    }

    pub(super) fn document_path_with_revision(&self, id: &str) -> Result<(String, u64), ApiError> {
        let (resource, revision) = self
            .root
            .resource_store()?
            .resource_with_revision(id, false)?;
        if resource.kind != ResourceKind::Document {
            return Err(ApiError::bad_request(
                "The resource ID has a different type.",
            ));
        }
        Ok((resource.path, revision))
    }

    fn resource_access(&self, resource: &Resource, document: Option<&str>) -> Result<(), ApiError> {
        match resource.kind {
            ResourceKind::Document => self.authorize(Some(&resource.path), false),
            ResourceKind::Directory => self.authorize_directory(&resource.path, false),
            ResourceKind::Asset => match &self.access {
                Some(access) => {
                    let document = document.map(|id| self.document_path(id)).transpose()?;
                    access.asset(&resource.path, document.as_deref())
                }
                None => self.authorize(None, false),
            },
        }
    }
}

pub(super) async fn get(
    Extension(state): Extension<Arc<AppState>>,
    Extension(work): Extension<Arc<Work>>,
    Query(query): Query<QueryId>,
) -> Result<Json<Resolved>, ApiError> {
    blocking(state, work, move |state, _| {
        let store = state.root.resource_store()?;
        let id = if super::state_store::page_codes::valid(&query.id) {
            store.store.note_for_code(&query.id)?
        } else {
            query.id
        };
        let mut resource = store.resource(&id, false)?;
        state.resource_access(&resource, None)?;
        if resource.kind == ResourceKind::Document {
            resource.code = Some(store.store.page_code("n", &id)?);
        }
        Ok(Resolved { resource })
    })
    .await
    .map(Json)
}

pub(super) async fn resolve(
    Extension(state): Extension<Arc<AppState>>,
    Extension(work): Extension<Arc<Work>>,
    body: Result<Json<Resolve>, JsonRejection>,
) -> Result<Json<Resolved>, ApiError> {
    let Json(body) = body.map_err(json_error)?;
    blocking(state, work, move |state, _| {
        files::validate_relative(&body.path)?;
        if body.kind == ResourceKind::Asset && files::is_markdown(&body.path) {
            return Err(ApiError::bad_request(
                "Markdown files must use document identities.",
            ));
        }
        if body.kind == ResourceKind::Document {
            files::validate_document_path(&body.path)?;
        }
        let resource = Resource {
            code: None,
            id: String::new(),
            project: state.root.resource_store()?.project.clone(),
            path: body.path,
            kind: body.kind,
            deleted: false,
        };
        state.resource_access(&resource, body.document.as_deref())?;
        let path = if body.kind == ResourceKind::Directory {
            state.root.canonical_directory_path(&resource.path)?
        } else {
            state.root.canonical_file_path(&resource.path)?
        };
        Ok(Resolved {
            resource: state.root.resource_store()?.identify(&path, body.kind)?,
        })
    })
    .await
    .map(Json)
}
