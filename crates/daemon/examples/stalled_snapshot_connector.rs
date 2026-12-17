use browser_recall_daemon::{
    protocol::{ConnectorMessage, DaemonMessage, CONNECTOR_PROTOCOL_VERSION},
    storage::Storage,
};
use futures_util::{SinkExt, StreamExt};
use std::{
    error::Error,
    io::{self, Read, Write},
    net::{Ipv4Addr, SocketAddr},
    path::PathBuf,
    time::Duration,
};
use tokio::{io::AsyncReadExt, net::TcpSocket, time::timeout};
use tokio_tungstenite::{
    client_async,
    tungstenite::{client::IntoClientRequest, Message},
};

const SLUG: &str = "native-update-stalled-response";
const TIMESTAMP: i64 = 1;
const SNAPSHOT_BYTES: usize = 16 * 1024 * 1024;
const SOCKET_TIMEOUT: Duration = Duration::from_secs(5);

// Test-only connector driven by tests/smoke/stalled-snapshot-response.mjs.
#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn Error>> {
    let [_, port, token, collection] = std::env::args_os()
        .collect::<Vec<_>>()
        .try_into()
        .map_err(|_| "usage: stalled_snapshot_connector <port> <token> <collection>")?;
    let port = port.to_str().ok_or("invalid port")?.parse::<u16>()?;
    let token = token.into_string().map_err(|_| "invalid connector token")?;
    let storage = Storage::new(PathBuf::from(collection));
    storage
        .save_snapshot_html(SLUG, TIMESTAMP, &"x".repeat(SNAPSHOT_BYTES))
        .await?;

    let socket = TcpSocket::new_v4()?;
    // Fix the receive window before connecting so a paused reader cannot
    // absorb the whole response into the operating system's socket buffers.
    socket.set_recv_buffer_size(32 * 1024)?;
    let address = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let mut request = format!("ws://{address}/").into_client_request()?;
    request.headers_mut().insert(
        "Origin",
        "chrome-extension://abcdefghijklmnopabcdefghijklmnop".parse()?,
    );
    let connection = timeout(SOCKET_TIMEOUT, socket.connect(address)).await??;
    let (mut connection, _) = timeout(SOCKET_TIMEOUT, client_async(request, connection)).await??;

    let auth = ConnectorMessage::Auth {
        protocol_version: Some(CONNECTOR_PROTOCOL_VERSION),
        token,
        browser_name: "Chrome".into(),
    };
    timeout(SOCKET_TIMEOUT, async {
        connection
            .send(Message::Text(serde_json::to_string(&auth)?))
            .await?;
        let reply = connection.next().await.ok_or("no authentication reply")??;
        let reply: DaemonMessage = serde_json::from_str(reply.to_text()?)?;
        if !matches!(reply, DaemonMessage::AuthOk { .. }) {
            return Err(format!("snapshot connector authentication failed: {reply:?}").into());
        }
        Ok::<_, Box<dyn Error>>(())
    })
    .await??;

    let request = ConnectorMessage::GetSnapshotHtml {
        slug: SLUG.into(),
        ts: TIMESTAMP,
    };
    let mut header = [0; 10];
    timeout(SOCKET_TIMEOUT, async {
        connection
            .send(Message::Text(serde_json::to_string(&request)?))
            .await?;
        // Read only the WebSocket frame header. The decoder would read payload
        // bytes as well, freeing up space for the daemon to keep writing.
        connection.get_mut().read_exact(&mut header).await?;
        Ok::<_, Box<dyn Error>>(())
    })
    .await??;
    assert_eq!(&header[..2], &[0x81, 127], "expected a large text frame");
    let expected = u64::from_be_bytes(header[2..].try_into()?);
    assert!(
        expected >= SNAPSHOT_BYTES as u64,
        "expected a large snapshot"
    );

    println!("snapshot response started");
    io::stdout().flush()?;
    // The parent releases the reader only after the application has relaunched.
    io::stdin().read_exact(&mut [0])?;

    let mut payload = connection.get_mut().take(expected);
    if let Err(error) = timeout(
        SOCKET_TIMEOUT,
        tokio::io::copy(&mut payload, &mut tokio::io::sink()),
    )
    .await?
    {
        if error.kind() != io::ErrorKind::ConnectionReset {
            return Err(error.into());
        }
    }
    assert!(
        payload.limit() > 0,
        "Expected the old daemon to close the socket mid-response. Received all {expected} payload bytes."
    );
    Ok(())
}
