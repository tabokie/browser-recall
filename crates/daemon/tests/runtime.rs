use browser_recall_daemon::runtime::{install_remote_files, ReplayTransaction};
use browser_recall_daemon::storage::Storage;
use browser_recall_replay::{generate_slug_from_url, LogEntry};
use tempfile::tempdir;

#[tokio::test]
async fn local_transaction_appends_entries_and_updates_the_projection() {
    let dir = tempdir().expect("tempdir");
    let storage = Storage::new(dir.path());
    storage
        .ensure_layout("device-a")
        .await
        .expect("storage layout");

    let url = "https://example.com/runtime-local";
    let mut transaction = ReplayTransaction::begin(&storage, "device-a")
        .await
        .expect("begin transaction");
    let entry_effects = transaction
        .apply(LogEntry::VisitPage {
            timestamp: 1_710_000_000_000,
            url: url.to_string(),
            title: Some("Runtime Local".to_string()),
            referrer_url: None,
        })
        .await
        .expect("apply visit");
    assert_eq!(entry_effects.len(), 1);
    let result = transaction.commit().await.expect("commit transaction");

    assert_eq!(result.entry_count, 1);
    assert_eq!(result.effects, entry_effects);
    let slug = generate_slug_from_url(url).expect("slug");
    let page = storage
        .load_page(&slug)
        .await
        .expect("load page")
        .expect("page is visible from projection cache");
    assert_eq!(page.title.as_deref(), Some("Runtime Local"));

    let mut log_files = tokio::fs::read_dir(dir.path().join("logs").join("device-a"))
        .await
        .expect("device log directory");
    let log_path = log_files
        .next_entry()
        .await
        .expect("read log directory")
        .expect("canonical log file")
        .path();
    let log = tokio::fs::read_to_string(log_path)
        .await
        .expect("canonical log appended");
    assert_eq!(log.lines().count(), 1);
    assert!(!log.contains("bodyPreview"));
}

#[tokio::test]
async fn remote_file_install_replays_without_reappending_downloaded_logs() {
    let dir = tempdir().expect("tempdir");
    let storage = Storage::new(dir.path());
    storage
        .ensure_layout("device-a")
        .await
        .expect("storage layout");

    let url = "https://example.com/runtime-remote";
    let entry = LogEntry::VisitPage {
        timestamp: 1_710_000_000_000,
        url: url.to_string(),
        title: Some("Runtime Remote".to_string()),
        referrer_url: None,
    };
    let log_content = format!(
        "{}\n",
        serde_json::to_string(&entry).expect("serialize remote entry")
    );
    let files = vec![("logs/device-b/2024-03-09.jsonl".to_string(), log_content)];

    let result = install_remote_files(&storage, "device-b", &files, vec![entry])
        .await
        .expect("install remote files");
    assert_eq!(result.entry_count, 1);

    let remote_log_path = dir
        .path()
        .join("logs")
        .join("device-b")
        .join("2024-03-09.jsonl");
    let installed_log = tokio::fs::read_to_string(remote_log_path)
        .await
        .expect("remote log installed");
    assert_eq!(installed_log.lines().count(), 1);

    let slug = generate_slug_from_url(url).expect("slug");
    let page = storage
        .load_page(&slug)
        .await
        .expect("load page")
        .expect("remote page is visible from projection cache");
    assert_eq!(page.title.as_deref(), Some("Runtime Remote"));
}

#[tokio::test]
async fn transaction_rejects_storage_read_errors_instead_of_treating_them_as_missing() {
    let dir = tempdir().expect("tempdir");
    let storage = Storage::new(dir.path());
    storage
        .ensure_layout("device-a")
        .await
        .expect("storage layout");
    tokio::fs::create_dir_all(
        dir.path()
            .join("views")
            .join("manifest")
            .join("settings.json"),
    )
    .await
    .expect("block settings file with a directory");

    let mut transaction = ReplayTransaction::begin(&storage, "device-a")
        .await
        .expect("begin transaction");
    let error = transaction
        .apply(LogEntry::UpdateSetting {
            timestamp: 1_710_000_000_000,
            key: "theme".to_string(),
            value: serde_json::json!("dark"),
        })
        .await
        .expect_err("storage read error must be explicit");
    assert!(error.contains("replay entity load failed"));

    let mut logs = tokio::fs::read_dir(dir.path().join("logs").join("device-a"))
        .await
        .expect("device log directory");
    assert!(logs
        .next_entry()
        .await
        .expect("read log directory")
        .is_none());
}

#[tokio::test]
async fn remote_install_validates_replay_before_writing_downloaded_files() {
    let dir = tempdir().expect("tempdir");
    let storage = Storage::new(dir.path());
    storage
        .ensure_layout("device-a")
        .await
        .expect("storage layout");
    tokio::fs::create_dir_all(
        dir.path()
            .join("views")
            .join("manifest")
            .join("settings.json"),
    )
    .await
    .expect("block settings file with a directory");

    let remote_path = "logs/device-b/2026-07-04.jsonl";
    let files = vec![(remote_path.to_string(), "downloaded\n".to_string())];
    let entry = LogEntry::UpdateSetting {
        timestamp: 1_720_000_000_000,
        key: "theme".to_string(),
        value: serde_json::json!("dark"),
    };

    install_remote_files(&storage, "device-b", &files, vec![entry])
        .await
        .expect_err("replay validation must fail");
    assert!(
        !dir.path().join(remote_path).exists(),
        "failed validation must not install remote files"
    );
}

#[tokio::test]
async fn pinning_visited_page_preserves_visit_dates_after_remote_sync_and_unpin() {
    use browser_recall_daemon::commands::{self, CreateListAndPinInput, ToggleListPinInput};
    use browser_recall_daemon::read_projections::ReadProjections;
    use browser_recall_daemon::runtime::commit_local_entries;

    let dir = tempdir().expect("tempdir");
    let storage = Storage::new(dir.path());
    storage
        .ensure_layout("device-a")
        .await
        .expect("storage layout");

    let url = "https://example.com/visited-before-sync";
    let slug = generate_slug_from_url(url).expect("slug");
    let visit_ts = 1_710_000_000_000;
    let earlier_visit_ts = visit_ts - 2 * 86_400_000;
    commands::replay_entry(
        &storage,
        "device-a",
        LogEntry::VisitPage {
            timestamp: earlier_visit_ts,
            url: url.to_string(),
            title: Some("Visited Before Sync".to_string()),
            referrer_url: None,
        },
    )
    .await
    .expect("commit earlier visit");
    storage
        .flush_checkpoints()
        .await
        .expect("flush earlier visit");
    storage.reset_cache();

    commit_local_entries(
        &storage,
        "device-a",
        vec![LogEntry::VisitPage {
            timestamp: visit_ts,
            url: url.to_string(),
            title: Some("Visited Before Sync".to_string()),
            referrer_url: None,
        }],
    )
    .await
    .expect("commit visit");
    let expected_visit_dates = storage
        .load_page(&slug)
        .await
        .expect("load visited page")
        .expect("visited page in cache")
        .visit_dates;
    assert_eq!(expected_visit_dates.len(), 1);

    // Syncing an unrelated remote log file must not evict active visit-only pages from cache.
    let remote_entry = LogEntry::VisitPage {
        timestamp: visit_ts + 10_000,
        url: "https://example.com/other-device-page".to_string(),
        title: Some("Other Device".to_string()),
        referrer_url: None,
    };
    let remote_log = format!(
        "{}\n",
        serde_json::to_string(&remote_entry).expect("serialize remote entry")
    );
    install_remote_files(
        &storage,
        "device-b",
        &[("logs/device-b/2024-03-09.jsonl".to_string(), remote_log)],
        vec![remote_entry],
    )
    .await
    .expect("install unrelated remote log");

    // Pinning the local visited page after sync must preserve its visitDates.
    let created = commands::create_list_and_pin(
        &storage,
        "device-a",
        CreateListAndPinInput {
            name: "Reading".to_string(),
            url: url.to_string(),
            title: Some("Visited Before Sync".to_string()),
        },
    )
    .await
    .expect("create list and pin");
    let list_id = created["listId"].as_str().expect("listId").to_string();
    storage
        .flush_checkpoints()
        .await
        .expect("flush checkpoints");

    let pinned_page = storage
        .load_page(&slug)
        .await
        .expect("load pinned page")
        .expect("pinned page exists");
    assert_eq!(
        pinned_page.visit_dates, expected_visit_dates,
        "pinning after remote log sync must preserve visitDates"
    );
    let projections = ReadProjections::new(storage.clone());
    let pinned_timeline = projections.timeline_pages().await.expect("pinned Timeline");
    assert_eq!(pinned_timeline[&slug].list_slugs, [list_id.as_str()]);

    // Unpinning removes the disk checkpoint but keeps the visited page in memory,
    // so re-pinning in the same session still preserves visitDates.
    commands::toggle_list_pin(
        &storage,
        "device-a",
        ToggleListPinInput {
            list_id: list_id.clone(),
            url: Some(url.to_string()),
            title: None,
            id: None,
        },
    )
    .await
    .expect("unpin page");
    storage.flush_checkpoints().await.expect("flush unpin");

    let unpinned_page = storage
        .load_page(&slug)
        .await
        .expect("load unpinned page")
        .expect("visited page remains cached after unpin");
    assert_eq!(unpinned_page.visit_dates, expected_visit_dates);

    let history_files = storage
        .list_history_files(false)
        .await
        .expect("history files");
    let mut logged_visit_timestamps: Vec<_> = storage
        .load_history_batch(&history_files.files)
        .await
        .expect("history batch")
        .iter()
        .filter(|entry| entry["url"] == url && entry["action"] == "visit_page")
        .map(|entry| entry["timestamp"].as_i64().expect("visit timestamp"))
        .collect();
    logged_visit_timestamps.sort_unstable();
    assert_eq!(logged_visit_timestamps, [earlier_visit_ts, visit_ts]);
    let unpinned_timeline = projections
        .timeline_pages()
        .await
        .expect("unpinned Timeline");
    assert!(
        !unpinned_timeline.contains_key(&slug),
        "Timeline must count both dates from the logs for a page without a checkpoint"
    );
    let unpinned_context = projections
        .page_context(std::slice::from_ref(&slug))
        .await
        .expect("unpinned page context");
    assert!(
        !unpinned_context.contains_key(&slug),
        "page_context must omit uncheckpointed visit-only pages so Search falls back to logs"
    );

    commands::toggle_list_pin(
        &storage,
        "device-a",
        ToggleListPinInput {
            list_id,
            url: Some(url.to_string()),
            title: Some("Visited Before Sync".to_string()),
            id: None,
        },
    )
    .await
    .expect("repin after unpin");
    storage.flush_checkpoints().await.expect("flush repin");

    let repinned = storage
        .load_page(&slug)
        .await
        .expect("load repinned page")
        .expect("repinned page exists");
    assert_eq!(
        repinned.visit_dates, expected_visit_dates,
        "re-pinning after unpin must preserve visitDates"
    );

    // Syncing objects/notes/<slug>.json evicts that note from cache without clearing visit-only pages.
    let mut cached_note = browser_recall_replay::entities::NoteEntity::new("sync-note".to_string());
    cached_note.excerpt = Some(serde_json::json!(["Highlighted excerpt"]));
    cached_note.css_path = Some(serde_json::json!(["p"]));
    cached_note.note = Some("before sync".to_string());
    storage
        .save_note("sync-note", &cached_note)
        .await
        .expect("save cached note");
    let visit_only_url = "https://example.com/visit-only-during-note-sync";
    let visit_only_slug = generate_slug_from_url(visit_only_url).expect("visit-only slug");
    commit_local_entries(
        &storage,
        "device-a",
        vec![LogEntry::VisitPage {
            timestamp: visit_ts + 20_000,
            url: visit_only_url.to_string(),
            title: Some("Visit Only During Note Sync".to_string()),
            referrer_url: None,
        }],
    )
    .await
    .expect("commit visit-only page");

    let mut synced_note = cached_note.clone();
    synced_note.note = Some("after sync".to_string());
    storage
        .write_sync_files(&[(
            "objects/notes/sync-note.json".to_string(),
            serde_json::to_string(&synced_note).expect("serialize synced note"),
        )])
        .await
        .expect("write synced note object");
    assert_eq!(
        storage
            .load_note("sync-note")
            .await
            .expect("reload synced note")
            .and_then(|note| note.note),
        Some("after sync".to_string()),
        "objects/notes write must evict the updated note key from cache"
    );
    assert!(
        storage
            .load_page(&visit_only_slug)
            .await
            .expect("visit-only page still cached after note sync")
            .is_some(),
        "objects/notes write must not clear unrelated visit-only pages from cache"
    );

    // Direct view/manifest writes (e.g., seeded checkpoints) still clear the entity cache.
    storage
        .write_sync_files(&[(
            "views/manifest/replay-progress.json".to_string(),
            "{}".to_string(),
        )])
        .await
        .expect("write manifest file");
    assert!(
        storage
            .load_page(&visit_only_slug)
            .await
            .expect("check uncheckpointed page after manifest write")
            .is_none(),
        "manifest write must clear uncheckpointed entries from EntityCache"
    );
    assert!(
        storage
            .load_page(&slug)
            .await
            .expect("reload pinned checkpoint from disk")
            .is_some(),
        "pinned page checkpoint still reloads from disk after manifest write"
    );
}
