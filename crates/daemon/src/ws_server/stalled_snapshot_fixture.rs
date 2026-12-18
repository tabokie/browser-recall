use std::{
    io,
    pin::Pin,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    task::{Context, Poll},
};
use tokio::{
    io::{AsyncRead, AsyncWrite, ReadBuf},
    net::TcpStream,
};

// The old application in the native update fixture writes a real WebSocket
// header and payload prefix, then its socket stays pending until shutdown.
pub(super) struct FixtureStream {
    stream: TcpStream,
    stall_snapshot: Arc<AtomicBool>,
    remaining: usize,
}

impl FixtureStream {
    pub(super) fn new(stream: TcpStream) -> (Self, Arc<AtomicBool>) {
        let stall_snapshot = Arc::new(AtomicBool::new(false));
        (
            Self {
                stream,
                stall_snapshot: stall_snapshot.clone(),
                remaining: 64,
            },
            stall_snapshot,
        )
    }
}

impl AsyncRead for FixtureStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stream).poll_read(cx, buf)
    }
}

impl AsyncWrite for FixtureStream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bytes: &[u8],
    ) -> Poll<io::Result<usize>> {
        if !self.stall_snapshot.load(Ordering::Relaxed) {
            return Pin::new(&mut self.stream).poll_write(cx, bytes);
        }
        if self.remaining == 0 {
            return Poll::Pending;
        }
        let prefix = &bytes[..bytes.len().min(self.remaining)];
        let written = std::task::ready!(Pin::new(&mut self.stream).poll_write(cx, prefix))?;
        self.remaining -= written;
        Poll::Ready(Ok(written))
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stream).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stream).poll_shutdown(cx)
    }
}
