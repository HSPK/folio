use super::watch_access::WatchAccess;
use super::*;

struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        let mut random = [0; 12];
        getrandom::fill(&mut random).unwrap();
        Self(
            std::env::current_dir()
                .unwrap()
                .join("target/access-tests")
                .join(hex(&random)),
        )
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        if let Err(error) = fs::remove_dir_all(&self.0) {
            eprintln!(
                "Could not clean access fixture {}: {error}",
                self.0.display()
            );
        }
    }
}

#[test]
fn retired_git_catalog_metadata_does_not_change_project_files_or_permissions() {
    let fixture = Fixture::new();
    let notes = fixture.0.join("notes");
    fs::create_dir_all(notes.join(".git")).unwrap();
    fs::write(notes.join(".git/config"), "fixture repository data").unwrap();
    fs::write(notes.join("note.md"), "# Kept\n").unwrap();
    let users = UserStore::new(fixture.0.join("config/users.json"));
    users.initialize_admin("alice", "test password").unwrap();
    let registry =
        Arc::new(Registry::open(Arc::new(files::Root::open(&notes).unwrap()), &users).unwrap());
    registry.initialize().unwrap();
    let mut saved: serde_json::Value = load_json(&registry.path, "projects").unwrap().unwrap();
    let project = saved["projects"]["default"].as_object_mut().unwrap();
    project.insert(
        "repository".into(),
        "https://example.invalid/legacy.git".into(),
    );
    project.insert("token".into(), "retired-test-credential".into());
    project.insert("gitSync".into(), serde_json::json!({"enabled": true}));
    fs::write(&registry.path, serde_json::to_vec(&saved).unwrap()).unwrap();
    let owner = registry
        .resolve(
            "default",
            &AuthenticatedUser {
                username: "alice".into(),
                role: Role::Admin,
            },
        )
        .unwrap();
    assert!(owner.document_permissions("note.md").unwrap().writable);
    registry
        .mutate(|catalog| {
            catalog.projects.get_mut("default").unwrap().name = "Renamed".into();
            Ok(())
        })
        .unwrap();
    let migrated: serde_json::Value = load_json(&registry.path, "projects").unwrap().unwrap();
    for field in ["repository", "token", "gitSync"] {
        assert!(migrated["projects"]["default"].get(field).is_none());
    }
    assert_eq!(
        fs::read_to_string(notes.join("note.md")).unwrap(),
        "# Kept\n"
    );
    assert_eq!(
        fs::read_to_string(notes.join(".git/config")).unwrap(),
        "fixture repository data"
    );
    let mut invalid = migrated;
    invalid["projects"]["default"]["unknownField"] = true.into();
    fs::write(&registry.path, serde_json::to_vec(&invalid).unwrap()).unwrap();
    assert!(
        registry
            .load()
            .err()
            .expect("Unknown fields must be rejected")
            .message
            .contains("unknown field")
    );
}

#[test]
fn retained_access_and_weak_grants_recheck_current_permissions() {
    let fixture = Fixture::new();
    let notes = fixture.0.join("notes");
    fs::create_dir_all(&notes).unwrap();
    fs::write(notes.join("note.md"), "# Note\n").unwrap();
    let users = UserStore::new(fixture.0.join("config/users.json"));
    users
        .initialize_admin("alice", "access test password long enough")
        .unwrap();
    users
        .add("bob", "access test password long enough", Role::User)
        .unwrap();
    let root = Arc::new(files::Root::open(&notes).unwrap());
    let registry = Arc::new(Registry::open(root, &users).unwrap());
    let owner = registry
        .resolve(
            "default",
            &AuthenticatedUser {
                username: "alice".into(),
                role: Role::Admin,
            },
        )
        .unwrap();
    let share = |level| {
        registry
            .mutate(|catalog| {
                catalog.projects.get_mut("default").unwrap().shared = level;
                Ok(())
            })
            .unwrap()
    };
    share(Sharing::Edit);
    let member = registry
        .resolve(
            "default",
            &AuthenticatedUser {
                username: "bob".into(),
                role: Role::User,
            },
        )
        .unwrap();
    let watched = WatchAccess::new(&member);
    assert!(
        member
            .document_permissions("note.md")
            .unwrap()
            .collaborative
    );
    share(Sharing::Read);
    assert!(!member.document_permissions("note.md").unwrap().writable);
    assert!(
        !watched
            .document_permissions("note.md")
            .unwrap()
            .collaborative
    );
    assert_eq!(
        member.check(Some("note.md"), true).unwrap_err().status,
        axum::http::StatusCode::FORBIDDEN
    );
    assert!(owner.document_permissions("note.md").unwrap().writable);
    assert!(!owner.document_permissions("note.md").unwrap().collaborative);
    share(Sharing::Private);
    assert!(member.document_permissions("note.md").is_err());
    assert!(watched.document_permissions("note.md").is_err());
    share(Sharing::Edit);
    registry
        .mutate(|catalog| {
            catalog
                .projects
                .get_mut("default")
                .unwrap()
                .pages
                .insert("note.md".into(), Sharing::Private);
            Ok(())
        })
        .unwrap();
    assert!(member.check(Some("note.md"), false).is_err());
    assert!(!owner.document_permissions("note.md").unwrap().collaborative);
    registry
        .mutate(|catalog| {
            catalog
                .projects
                .get_mut("default")
                .unwrap()
                .pages
                .remove("note.md");
            Ok(())
        })
        .unwrap();
    assert!(
        member
            .document_permissions("note.md")
            .unwrap()
            .collaborative
    );
    assert!(
        watched
            .document_permissions("note.md")
            .unwrap()
            .collaborative
    );
}

#[test]
fn project_directory_changes_invalidate_retained_libraries_and_watch_grants() {
    let fixture = Fixture::new();
    let notes = fixture.0.join("notes");
    let replacement = fixture.0.join("replacement");
    fs::create_dir_all(&notes).unwrap();
    fs::create_dir(&replacement).unwrap();
    fs::write(notes.join("note.md"), "# Original\n").unwrap();
    fs::write(replacement.join("note.md"), "# Replacement\n").unwrap();
    let users = UserStore::new(fixture.0.join("config/users.json"));
    users.initialize_admin("alice", "test password").unwrap();
    let registry =
        Arc::new(Registry::open(Arc::new(files::Root::open(&notes).unwrap()), &users).unwrap());
    let admin = AuthenticatedUser {
        username: "alice".into(),
        role: Role::Admin,
    };
    let retained = registry.resolve("default", &admin).unwrap();
    let watched = WatchAccess::new(&retained);
    registry
        .manage(
            "default",
            &admin,
            SettingsUpdate {
                name: None,
                path: None,
                shared: Some(Sharing::Private),
                image_directory: None,
                root: Some(replacement.to_string_lossy().into_owned()),
            },
        )
        .unwrap();
    assert!(retained.check(Some("note.md"), true).is_err());
    assert!(retained.tree().is_err());
    assert!(watched.document_permissions("note.md").is_err());
    let current = registry.resolve("default", &admin).unwrap();
    assert!(!Arc::ptr_eq(&retained.library, &current.library));
    assert_eq!(
        current.library.root.document("note.md").unwrap().content,
        "# Replacement\n"
    );
    assert!(current.check(Some("note.md"), true).is_ok());
}

#[test]
fn nested_edit_scope_does_not_grant_parent_mutations_or_private_attachments() {
    let fixture = Fixture::new();
    let notes = fixture.0.join("notes");
    fs::create_dir_all(notes.join("group/edit/hidden")).unwrap();
    fs::create_dir_all(notes.join("group/editable")).unwrap();
    for (path, text) in [
        (
            "group/edit/hidden/note.md",
            "![current](../../../current.pdf)",
        ),
        ("group/edit/hidden/included.png", "ok"),
        ("group/edit/hidden/not-included.png", "hidden"),
        ("group/edit/open.md", "![approved](hidden/included.png)"),
        ("group/edit/INDEX.MD", "---\ntitle: Secret metadata\n---\n"),
        ("group/edit/tool.rs", "fn scoped() {}"),
        ("group/editable/sibling.md", "private"),
        ("old.pdf", "old attachment"),
        ("current.pdf", "new attachment"),
    ] {
        fs::write(notes.join(path), text).unwrap();
    }
    let users = UserStore::new(fixture.0.join("config/users.json"));
    users.initialize_admin("alice", "test password").unwrap();
    users.add("bob", "test password", Role::User).unwrap();
    let registry =
        Arc::new(Registry::open(Arc::new(files::Root::open(&notes).unwrap()), &users).unwrap());
    registry
        .mutate(|catalog| {
            let project = catalog.projects.get_mut("default").unwrap();
            project.shared = Sharing::Read;
            project.folders.extend([
                ("group".into(), Sharing::Private),
                ("group/edit".into(), Sharing::Edit),
                ("group/edit/hidden".into(), Sharing::Private),
            ]);
            project.pages.extend([
                ("group/edit/INDEX.MD".into(), Sharing::Private),
                ("group/edit/open.md".into(), Sharing::Edit),
            ]);
            project.attachments.insert(
                "group/edit/open.md".into(),
                ["group/edit/hidden/included.png".into()].into(),
            );
            project.attachments.insert(
                "group/edit/hidden/note.md".into(),
                ["old.pdf".into()].into(),
            );
            Ok(())
        })
        .unwrap();
    let member = registry
        .resolve(
            "default",
            &AuthenticatedUser {
                username: "bob".into(),
                role: Role::User,
            },
        )
        .unwrap();
    let tree = member.tree().unwrap();
    let paths = tree
        .directories
        .iter()
        .map(|d| d.path.as_str())
        .collect::<Vec<_>>();
    assert_eq!(paths, ["group/edit"]);
    assert!(tree.directories[0].title.is_none());
    assert_eq!(tree.files.len(), 1);
    assert_eq!(tree.panel_files, ["group/edit/tool.rs"]);
    assert!(member.directory("group", false).is_err());
    assert!(member.directory("group/edit/hidden", false).is_err());
    assert!(member.directory("group/edit", true).is_ok());
    assert!(member.create_at("group/edit/new.md").is_ok());
    for path in [
        "outside.md",
        "group/editable/new.md",
        "group/edit/hidden/new.md",
    ] {
        assert!(member.create_at(path).is_err());
    }
    assert!(
        member
            .movable("group/edit/tool.rs", "group/edit/new.rs")
            .is_ok()
    );
    assert!(member.movable("group/edit", "group/renamed").is_err());
    assert!(
        member
            .movable("group/edit/tool.rs", "group/editable/new.rs")
            .is_err()
    );
    let shared = Some("group/edit/open.md");
    for hidden in [
        "current.pdf",
        "old.pdf",
        "group/edit/hidden/not-included.png",
    ] {
        assert!(member.asset(hidden, shared).is_err());
    }
    assert!(
        member
            .asset("group/edit/hidden/included.png", shared)
            .is_ok()
    );
    assert!(
        member
            .asset("group/edit/hidden/included.png", None)
            .is_err()
    );
    if notes.join("group/EDIT/HIDDEN").is_dir() {
        assert!(member.directory("group/EDIT/HIDDEN", false).is_err());
        assert!(member.create_at("group/EDIT/HIDDEN/new.md").is_err());
        assert!(
            member
                .asset("group/EDIT/HIDDEN/not-included.png", shared)
                .is_err()
        );
    }
}

#[test]
fn move_guards_distinguish_concurrent_collisions_from_published_failures() {
    let fixture = Fixture::new();
    let notes = fixture.0.join("notes");
    fs::create_dir_all(notes.join("protected")).unwrap();
    fs::write(notes.join("protected/old.md"), "old").unwrap();
    let users = UserStore::new(fixture.0.join("config/users.json"));
    users.initialize_admin("alice", "test password").unwrap();
    let registry =
        Arc::new(Registry::open(Arc::new(files::Root::open(&notes).unwrap()), &users).unwrap());
    let owner = registry
        .resolve(
            "default",
            &AuthenticatedUser {
                username: "alice".into(),
                role: Role::Admin,
            },
        )
        .unwrap();
    registry
        .mutate(|catalog| {
            let project = catalog.projects.get_mut("default").unwrap();
            project.shared = Sharing::Read;
            project.folders.insert("protected".into(), Sharing::Private);
            Ok(())
        })
        .unwrap();
    // Both destinations are vacant at the first preflight, then another
    // process creates a file/directory there while backlink edits run.
    for (old, new) in [
        ("protected/old.md", "occupied.md"),
        ("protected", "occupied-folder"),
    ] {
        owner.library.root.check_move(old, new).unwrap();
        if files::is_markdown(new) {
            fs::create_dir(notes.join(new)).unwrap();
        } else {
            fs::write(notes.join(new), "unrelated").unwrap();
        }
        assert_eq!(
            owner.move_entry(old, new).unwrap_err().status,
            axum::http::StatusCode::CONFLICT
        );
        let project = registry.project("default", &owner.identity).unwrap();
        assert!(!project.pages.contains_key(new) && !project.folders.contains_key(new));
    }
    // A post-publication read failure (invalid Markdown) must not clear the
    // deny at the path now occupied by the formerly protected content.
    fs::write(notes.join("protected/old.md"), [0xff]).unwrap();
    assert!(
        owner
            .move_entry("protected/old.md", "published.md")
            .is_err()
    );
    assert!(notes.join("published.md").is_file());
    let project = registry.project("default", &owner.identity).unwrap();
    assert!(project.pages.get("published.md") == Some(&Sharing::Private));
}
