use std::{
    borrow::Cow,
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
    time::Instant,
};

use axum::{body::Bytes, extract::ws::Utf8Bytes};
use serde::{Deserialize, Serialize};
use tokio::sync::{broadcast, watch};
use yrs::updates::decoder::Decode;
use yrs::{Doc, GetString, OffsetKind, Options, ReadTxn, StateVector, Text, Transact, Update};

use super::super::{ApiError, AppState, files};

pub(super) const MAX_STATE: usize = 16 * 1024 * 1024;
pub(super) const MAX_PEERS: usize = 12;

#[derive(Clone, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct Cursor {
    pub anchor: Vec<u8>,
    pub head: Vec<u8>,
    pub mode: String,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Peer {
    pub id: String,
    pub name: String,
    pub color: usize,
    pub cursor: Option<Cursor>,
}

#[derive(Clone)]
pub(super) enum Event {
    Update {
        sender: Option<Arc<str>>,
        packet: Bytes,
    },
    Saved(Arc<files::Document>),
    Error(String),
    Reset(String),
}

impl Event {
    pub fn is_echo_for(&self, id: &str) -> bool {
        matches!(self, Self::Update { sender: Some(sender), .. } if sender.as_ref() == id)
    }
}

pub(super) struct Room {
    pub id: String,
    pub path: String,
    pub state: RoomState,
    pub saved: Arc<files::Document>,
    pub peers: BTreeMap<String, Peer>,
    pub events: broadcast::Sender<Event>,
    pub presence_changed: watch::Sender<()>,
    presence_frame: Option<Utf8Bytes>,
    pub dirty: bool,
    pub changed_at: Instant,
    pub failed: bool,
    pub stopped: bool,
    pub(super) store: Option<super::super::state_store::ProjectStore>,
    pub(super) actors: BTreeSet<String>,
    pub(super) pending_bytes: usize,
    pub(super) pending_updates: usize,
    pub(super) lease: Option<std::fs::File>,
    pub(super) last_disk_check: Option<Instant>,
    pub(super) disk_stamp: Option<String>,
    traffic_window: Instant,
    traffic_bytes: usize,
}

pub(super) fn document() -> Doc {
    Doc::with_options(Options {
        offset_kind: OffsetKind::Utf16,
        ..Options::default()
    })
}

pub(super) struct RoomState {
    // The full v1 snapshot includes tombstones, unresolved inserts and pending deletes.
    // Only these committed bytes and their text are exposed to readers and checkpoints.
    snapshot: Box<[u8]>,
    text: String,
    replica: Option<Doc>,
}

impl RoomState {
    pub fn seed(content: &str) -> Self {
        let content = normalize(content).into_owned();
        let doc = document();
        doc.get_or_insert_text("markdown")
            .insert(&mut doc.transact_mut(), 0, &content);
        Self::from_doc(doc, content)
    }

    pub fn from_doc(doc: Doc, text: String) -> Self {
        let snapshot = doc
            .transact()
            .encode_state_as_update_v1(&StateVector::default())
            .into_boxed_slice();
        Self {
            snapshot,
            text,
            replica: Some(doc),
        }
    }

    pub fn snapshot(&self) -> &[u8] {
        &self.snapshot
    }

    pub fn release_replica(&mut self) {
        self.replica = None;
    }

    fn take_candidate(&mut self) -> Result<Doc, ApiError> {
        // Take exclusive ownership before applying untrusted data. On *any* error the
        // candidate is dropped; the next writer starts from the last accepted snapshot.
        if let Some(doc) = self.replica.take() {
            return Ok(doc);
        }
        let doc = document();
        doc.get_or_insert_text("markdown");
        doc.transact_mut()
            .apply_update(Update::decode_v1(self.snapshot()).map_err(|_| {
                ApiError::internal("The collaborative document could not be decoded.")
            })?)
            .map_err(|error| ApiError::internal(error.to_string()))?;
        Ok(doc)
    }
}

impl Room {
    pub fn new(saved: files::Document) -> Result<Self, ApiError> {
        Ok(Self {
            id: super::random_id()?,
            path: saved.path.clone(),
            state: RoomState::seed(&saved.content),
            saved: Arc::new(saved),
            peers: BTreeMap::new(),
            events: broadcast::channel(8).0,
            presence_changed: watch::channel(()).0,
            presence_frame: None,
            dirty: false,
            changed_at: Instant::now(),
            failed: false,
            stopped: false,
            store: None,
            actors: BTreeSet::new(),
            pending_bytes: 0,
            pending_updates: 0,
            lease: None,
            last_disk_check: None,
            disk_stamp: None,
            traffic_window: Instant::now(),
            traffic_bytes: 0,
        })
    }

    pub fn apply(&mut self, bytes: &[u8], actor: &str, sender: Arc<str>) -> Result<(), ApiError> {
        if self.stopped {
            return Err(ApiError::conflict(
                "This document was restored or removed. Reopen it; keep your local draft first.",
            ));
        }
        if bytes.len() > MAX_STATE {
            return Err(ApiError::too_large(
                "The collaboration update is too large.",
            ));
        }
        if self.pending_bytes.saturating_add(bytes.len()) > 2 * MAX_STATE
            || self.pending_updates >= 4096
        {
            self.checkpoint()?;
        }
        if self.traffic_window.elapsed().as_secs() >= 1 {
            self.traffic_window = Instant::now();
            self.traffic_bytes = 0;
        }
        self.traffic_bytes += bytes.len();
        if self.traffic_bytes > MAX_STATE {
            return Err(ApiError::too_large(
                "This collaborative note is receiving too much data. Reconnect after a pause.",
            ));
        }
        let update = Update::decode_v1(bytes)
            .map_err(|_| ApiError::bad_request("Invalid collaboration update."))?;
        let candidate = self.state.take_candidate()?;
        let text = candidate.get_or_insert_text("markdown");
        let next = {
            let mut txn = candidate.transact_mut();
            txn.apply_update(update)
                .map_err(|error| ApiError::bad_request(error.to_string()))?;
            if txn.root_refs().any(|(name, _)| name != "markdown") {
                return Err(ApiError::bad_request("Unexpected shared document type."));
            }
            let content = text.get_string(&txn);
            files::validate_content(content.as_bytes())?;
            if self.saved.bom && content.len() + 3 > super::super::MAX_DOCUMENT_BYTES {
                return Err(ApiError::too_large(
                    "The Markdown size limit includes its UTF-8 BOM.",
                ));
            }
            content
        };
        let accepted = RoomState::from_doc(candidate, next);
        if accepted.snapshot().len() > MAX_STATE {
            return Err(ApiError::too_large(
                "The collaboration history limit was reached. Save and reopen this note.",
            ));
        }
        let changed = accepted.text != self.text();
        if let Some(store) = &self.store {
            store.append_update(
                &self.path,
                &self.id,
                bytes,
                if changed { actor } else { "" },
            )?;
        }
        self.dirty = accepted.text != normalize(&self.saved.content);
        self.state = accepted;
        if changed {
            self.actors.insert(actor.into());
            self.changed_at = Instant::now();
        }
        self.pending_bytes += bytes.len();
        self.pending_updates += 1;
        if self.pending_bytes >= 4 * 1024 * 1024 || self.pending_updates >= 2048 {
            if let Err(error) = self.checkpoint() {
                eprintln!("Could not compact durable collaboration: {}", error.message);
            }
        }
        let _ = self.events.send(Event::Update {
            sender: Some(sender),
            packet: super::transport::packet(bytes),
        });
        Ok(())
    }

    pub fn text(&self) -> &str {
        &self.state.text
    }

    pub fn presence(&self) -> Vec<Peer> {
        self.peers.values().cloned().collect()
    }

    pub fn publish_presence(&mut self) {
        // A slow client needs only the newest caret positions, never a backlog ahead of edits.
        self.presence_frame = None;
        self.presence_changed.send_replace(());
    }

    pub fn set_cursor(&mut self, id: &str, cursor: Option<Cursor>) {
        if let Some(peer) = self.peers.get_mut(id) {
            if peer.cursor != cursor {
                peer.cursor = cursor;
                self.publish_presence();
            }
        }
    }

    pub fn presence_frame(&mut self) -> Result<Utf8Bytes, String> {
        if let Some(frame) = &self.presence_frame {
            return Ok(frame.clone());
        }
        let frame: Utf8Bytes = serde_json::to_string(&super::Outgoing::Presence {
            users: self.presence(),
        })
        .map_err(|error| error.to_string())?
        .into();
        self.presence_frame = Some(frame.clone());
        Ok(frame)
    }
}

pub(super) fn normalize(value: &str) -> Cow<'_, str> {
    let value = value.strip_prefix('\u{feff}').unwrap_or(value);
    if value.contains('\r') {
        Cow::Owned(value.replace("\r\n", "\n").replace('\r', "\n"))
    } else {
        Cow::Borrowed(value)
    }
}

pub(super) async fn save(
    state: Arc<AppState>,
    room: Arc<std::sync::Mutex<Room>>,
    automatic: bool,
) -> Result<Arc<files::Document>, ApiError> {
    tokio::task::spawn_blocking(move || {
        let _saving = state
            .saves
            .lock()
            .map_err(|_| ApiError::internal("The save lock is unavailable."))?;
        let mut room = room
            .lock()
            .map_err(|_| ApiError::internal("The collaboration room is unavailable."))?;
        if !room.dirty || room.stopped {
            if !room.stopped && automatic {
                room.follow_disk(&state)?;
            }
            return Ok(room.saved.clone());
        }

        if automatic {
            let delay = state
                .shared
                .web_preferences
                .read()
                .map_err(|_| ApiError::internal("Settings are unavailable."))?
                .auto_save_delay_ms;
            if room.failed || room.changed_at.elapsed().as_millis() < delay as u128 {
                return Ok(room.saved.clone());
            }
        }
        let text = super::format::serialize(&room.saved.content, room.text());
        let actor = room.actors.iter().cloned().collect::<Vec<_>>().join(", ");
        let result = state.save_recorded(
            &room.path,
            &text,
            &room.saved.version,
            &actor,
            "collaboration",
            || {
                if state
                    .shared
                    .health
                    .stopping
                    .load(std::sync::atomic::Ordering::Acquire)
                {
                    Err(ApiError::internal(
                        "The service is stopping; collaborative changes remain unsaved.",
                    ))
                } else {
                    Ok(())
                }
            },
        );
        match result {
            Ok(saved) => {
                let saved = Arc::new(saved);
                room.saved = saved.clone();
                room.dirty = false;
                room.failed = false;
                if let Err(error) = room.checkpoint() {
                    eprintln!("Could not checkpoint collaboration: {}", error.message);
                    let _ = room.events.send(Event::Error(
                        "Note saved. Collaboration backup failed.".into(),
                    ));
                }
                room.actors.clear();
                let _ = room.events.send(Event::Saved(saved.clone()));
                Ok(saved)
            }
            Err(error) => {
                room.failed = true;
                let message = if error.status == axum::http::StatusCode::CONFLICT {
                    "This note changed elsewhere. Copy your edits before reloading."
                } else {
                    "Couldn't save yet. Your edits are still here."
                };
                let _ = room.events.send(Event::Error(message.into()));
                Err(error)
            }
        }
    })
    .await
    .map_err(|error| ApiError::internal(format!("Collaboration save failed: {error}")))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn caret_bursts_do_not_evict_document_updates_for_a_slow_reader() {
        let mut room =
            Room::new(files::document_from_bytes("shared.md", b"text").unwrap()).unwrap();
        for id in ["a", "b"] {
            room.peers.insert(
                id.into(),
                Peer {
                    id: id.into(),
                    name: "same account".into(),
                    color: 0,
                    cursor: None,
                },
            );
        }
        let mut events = room.events.subscribe();
        let mut presence = room.presence_changed.subscribe();
        room.events
            .send(Event::Saved(room.saved.clone()))
            .ok()
            .unwrap();
        for n in 0..64 {
            room.set_cursor(
                "a",
                Some(Cursor {
                    anchor: vec![n],
                    head: vec![n],
                    mode: "rich".into(),
                }),
            );
        }
        assert!(matches!(events.try_recv(), Ok(Event::Saved(_))));
        assert!(presence.has_changed().unwrap());
        presence.borrow_and_update();
        let frame = room.presence_frame().unwrap();
        let json = serde_json::from_str::<serde_json::Value>(&frame).unwrap();
        assert_eq!(json["type"], "presence");
        assert_eq!(json["users"].as_array().unwrap().len(), 2);
        assert_eq!(
            json["users"][0]["cursor"]["anchor"],
            serde_json::json!([63])
        );
        assert_eq!(json["users"][1]["id"], "b");
        room.set_cursor("a", room.peers["a"].cursor.clone());
        assert!(!presence.has_changed().unwrap());
        assert_eq!(room.presence_frame().unwrap().as_ptr(), frame.as_ptr());
        room.set_cursor("a", None);
        assert!(presence.has_changed().unwrap());
        assert_ne!(room.presence_frame().unwrap(), frame);
    }

    #[test]
    fn concurrent_updates_converge_and_invalid_updates_do_not_change_the_room() {
        let mut room = Room::new(files::Document {
            code: None,
            id: None,
            project: None,
            references: Vec::new(),
            warning: None,
            bom: false,
            path: "note.md".into(),
            content: "# 中文😀\nAlpha\nBeta\n".into(),
            html: String::new(),
            version: "0".repeat(64),
            title: None,
        })
        .unwrap();
        let alice = document();
        let bob = document();
        for peer in [&alice, &bob] {
            peer.transact_mut()
                .apply_update(Update::decode_v1(room.state.snapshot()).unwrap())
                .unwrap();
        }
        let base = alice.transact().state_vector();
        alice
            .get_or_insert_text("markdown")
            .insert(&mut alice.transact_mut(), 0, "Alice\n");
        bob.get_or_insert_text("markdown")
            .insert(&mut bob.transact_mut(), 0, "Bob\n");
        room.apply(
            &alice.transact().encode_state_as_update_v1(&base),
            "alice",
            "tab-a".into(),
        )
        .unwrap();
        room.apply(
            &bob.transact().encode_state_as_update_v1(&base),
            "bob",
            "tab-b".into(),
        )
        .unwrap();
        let merged = room.text().to_owned();
        assert!(
            merged.contains("Alice\n") && merged.contains("Bob\n") && merged.contains("中文😀")
        );
        assert!(room.apply(&[255], "alice", "tab-a".into()).is_err());
        assert_eq!(room.text(), merged);
        let unexpected = document();
        unexpected
            .get_or_insert_text("other")
            .insert(&mut unexpected.transact_mut(), 0, "bad");
        assert!(
            room.apply(
                &unexpected
                    .transact()
                    .encode_state_as_update_v1(&StateVector::default()),
                "alice",
                "tab-a".into()
            )
            .is_err()
        );
        assert_eq!(room.text(), merged);
        room.apply(Update::EMPTY_V1, "alice", "tab-a".into())
            .unwrap();
        assert_eq!(room.text(), merged);
    }

    #[test]
    fn pending_inserts_and_deletes_survive_checkpoint_reopen_and_failed_append() {
        use crate::server::state_store::{Store, resources::ResourceKind};
        let dir = std::env::current_dir()
            .unwrap()
            .join("target")
            .join(super::super::random_id().unwrap());
        let project = Store::open(&dir.join("state.sqlite"))
            .unwrap()
            .project("test");
        let mut saved = files::document_from_bytes("note.md", b"").unwrap();
        saved.id = Some(
            project
                .identify("note.md", ResourceKind::Document)
                .unwrap()
                .id,
        );
        let mut room = Room::open(saved.clone(), Some(project.clone())).unwrap();
        let id = room.id.clone();
        let source = document();
        let text = source.get_or_insert_text("markdown");
        let first = {
            let mut txn = source.transact_mut();
            text.insert(&mut txn, 0, "A😀");
            txn.encode_update_v1()
        };
        let later = {
            let mut txn = source.transact_mut();
            text.insert(&mut txn, 3, "B");
            txn.encode_update_v1()
        };
        let delete = {
            let mut txn = source.transact_mut();
            text.remove_range(&mut txn, 0, 1);
            txn.encode_update_v1()
        };
        for bytes in [&later, &delete] {
            room.apply(bytes, "alice", "tab-a".into()).unwrap();
        }
        assert!(!room.dirty);
        room.checkpoint().unwrap();
        drop(room);

        let mut room = Room::open(saved.clone(), Some(project.clone())).unwrap();
        assert_eq!(room.id, id);
        let committed = room.state.snapshot().to_vec();
        let mut events = room.events.subscribe();
        room.id = "stale room".into();
        let err = room.apply(&first, "alice", "tab-a".into()).unwrap_err();
        assert_eq!(err.status.as_u16(), 409);
        assert_eq!(room.text(), "");
        assert_eq!(room.state.snapshot(), committed);
        assert!(!room.dirty && room.actors.is_empty() && room.pending_updates == 0);
        assert!(matches!(
            events.try_recv(),
            Err(broadcast::error::TryRecvError::Empty)
        ));
        room.id = id.clone();
        room.apply(Update::EMPTY_V1, "bob", "tab-b".into()).unwrap();
        assert!(events.try_recv().unwrap().is_echo_for("tab-b"));
        assert_eq!(room.text(), "");
        assert!(!room.dirty && room.actors.is_empty());
        room.apply(&first, "alice", "tab-a".into()).unwrap();
        assert_eq!(room.text(), "😀B");
        let event = events.try_recv().unwrap();
        assert!(event.is_echo_for("tab-a"));
        assert!(!event.is_echo_for("another-tab"));
        let Event::Update { packet, .. } = event else {
            panic!("missing update")
        };
        assert_eq!(&packet[..4], &[0; 4]);
        assert_eq!(&packet[4..], first);
        drop(room);

        let recovered = Room::open(saved, Some(project)).unwrap();
        assert_eq!(recovered.id, id);
        assert_eq!(recovered.text(), "😀B");
        assert!(recovered.dirty && recovered.actors.contains("alice"));
        drop(recovered);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
