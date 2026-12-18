mod support;

use browser_recall_daemon::{ws_server::start_server, ConfigStore};
use futures_util::{SinkExt, StreamExt};
use serde_json::json;
use std::{
    io::{Cursor, ErrorKind},
    time::Duration,
};
use tempfile::tempdir;
use tokio::io::AsyncReadExt;
use tokio::time::timeout;
use tokio_tungstenite::tungstenite::{protocol::frame::FrameHeader, Message};

#[tokio::test]
async fn shutdown_closes_connected_clients_and_saves_accepted_notes() {
    let directory = tempdir().expect("temporary directory");
    let config = ConfigStore::new(directory.path());
    let server = start_server(support::test_server_options(config.clone()))
        .await
        .expect("server");
    let (mut socket, data_dir, _) = support::paired_socket(server.port(), &config).await;
    let response = server
        .control_handle()
        .run_command(
            "createNote",
            json!({
                "url": "https://shutdown.example/note", "title": "Shutdown",
                "excerpt": ["accepted before shutdown"], "cssPath": ["main > p"], "note": "saved"
            }),
        )
        .await
        .expect("create accepted note");
    let note_slug = response["noteSlug"].as_str().expect("note slug");
    server.shutdown().await.expect("shutdown daemon");
    timeout(Duration::from_secs(1), async {
        while let Some(message) = socket.next().await {
            match message {
                Ok(Message::Close(_)) | Err(_) => break,
                _ => {}
            }
        }
    })
    .await
    .expect("shutdown must close existing connector sessions");
    let note: serde_json::Value = serde_json::from_slice(
        &tokio::fs::read(data_dir.join(format!("objects/notes/{note_slug}.json")))
            .await
            .expect("checkpoint saved before shutdown returns"),
    )
    .expect("note checkpoint");
    assert_eq!(note["note"], "saved");
}

#[tokio::test]
async fn shutdown_reports_checkpoint_write_failure() {
    let directory = tempdir().expect("temporary directory");
    let config = ConfigStore::new(directory.path());
    let server = start_server(support::test_server_options(config))
        .await
        .expect("server");
    let storage = server.storage();
    storage
        .flush_checkpoints()
        .await
        .expect("persist the initial settings checkpoint");
    let settings_path = storage.root().join("views/manifest/settings.json");
    tokio::fs::remove_file(&settings_path)
        .await
        .expect("remove initial settings checkpoint");
    tokio::fs::create_dir(&settings_path)
        .await
        .expect("block replacement of the settings checkpoint");
    server
        .control_handle()
        .run_command(
            "saveSettingsKey",
            json!({ "key": "colorScheme", "value": "mono" }),
        )
        .await
        .expect("accept settings change");

    let error = timeout(Duration::from_secs(2), server.shutdown())
        .await
        .expect("shutdown completes")
        .expect_err("shutdown returns checkpoint write failure");
    assert!(error.to_string().contains("checkpoint persistence failed"));
}

#[tokio::test]
async fn shutdown_completes_when_a_connector_stops_reading_mid_response() {
    let directory = tempdir().expect("temporary directory");
    let config = ConfigStore::new(directory.path());
    let server = start_server(support::test_server_options(config.clone()))
        .await
        .expect("server");
    let (mut socket, _, _) = support::paired_socket(server.port(), &config).await;
    #[cfg(not(feature = "stalled-snapshot-fixture"))]
    let (slug, html) = ("large", "x".repeat(16 * 1024 * 1024));
    #[cfg(feature = "stalled-snapshot-fixture")]
    let (slug, html) = ("native-update-stalled-response", "x".repeat(128 * 1024));
    server
        .storage()
        .save_snapshot_html(slug, 1, &html)
        .await
        .expect("save large snapshot");
    socket
        .send(Message::Text(
            json!({"type": "get_snapshot_html", "slug": slug, "ts": 1}).to_string(),
        ))
        .await
        .expect("request snapshot");

    // Read only the WebSocket frame header so shutdown starts during the send.
    let mut header = [0; 10];
    timeout(
        Duration::from_secs(5),
        socket.get_mut().read_exact(&mut header),
    )
    .await
    .expect("snapshot response started")
    .expect("read frame header");
    let mut header = Cursor::new(header);
    let (_, size) = FrameHeader::parse(&mut header)
        .expect("valid frame header")
        .expect("complete frame header");
    assert_eq!(header.position(), 10, "only the frame header was read");
    assert!(size >= html.len() as u64);
    timeout(Duration::from_secs(2), server.shutdown())
        .await
        .expect("shutdown must not wait for the connector to resume reading")
        .expect("shutdown daemon");

    // The old connection must close mid-frame, proving the response was still blocked.
    let mut payload = socket.get_mut().take(size);
    let drained = timeout(
        Duration::from_secs(2),
        tokio::io::copy(&mut payload, &mut tokio::io::sink()),
    )
    .await
    .expect("closed socket drains buffered bytes");
    if let Err(error) = drained {
        assert_eq!(error.kind(), ErrorKind::ConnectionReset);
    }
    assert!(
        payload.limit() > 0,
        "shutdown should interrupt the response, but received all {size} payload bytes"
    );
}
