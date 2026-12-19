use super::{Duration, Error, SystemTime};
use std::io::ErrorKind;

/// Keep the retry decision private. Existing callers still get the same public errors.
pub(super) struct Failure {
    pub error: Error,
    minimum: Option<Duration>,
}

impl From<Error> for Failure {
    fn from(error: Error) -> Self {
        Self {
            error,
            minimum: None,
        }
    }
}

impl Failure {
    pub fn delay(&self, attempt: u32, remaining: Duration) -> Option<Duration> {
        if attempt >= 2 {
            return None;
        }
        let wait = self.minimum?.max(Duration::from_millis(250 << attempt));
        (wait <= Duration::from_secs(5) && wait < remaining).then_some(wait)
    }

    pub fn response(error: Error, headers: &ureq::http::HeaderMap, now: SystemTime) -> Self {
        if !matches!(error, Error::HttpStatus(408 | 429 | 500..=599)) {
            return error.into();
        }
        let mut values = headers.get_all("retry-after").iter();
        let minimum = match (values.next(), values.next()) {
            (None, _) => Some(Duration::ZERO),
            (Some(value), None) => value.to_str().ok().and_then(|s| retry_after(s.trim(), now)),
            _ => None,
        };
        Self { error, minimum }
    }

    fn network(transient: bool) -> Self {
        Self {
            error: Error::Network,
            minimum: transient.then_some(Duration::ZERO),
        }
    }

    pub fn transport(error: ureq::Error) -> Self {
        match error {
            ureq::Error::Io(e) => Self::io(e),
            ureq::Error::Timeout(_) | ureq::Error::ConnectionFailed => Self::network(true),
            _ => Self::network(false),
        }
    }

    pub fn io(error: std::io::Error) -> Self {
        Self::network(matches!(
            error.kind(),
            ErrorKind::TimedOut
                | ErrorKind::Interrupted
                | ErrorKind::WouldBlock
                | ErrorKind::ConnectionRefused
                | ErrorKind::ConnectionReset
                | ErrorKind::ConnectionAborted
                | ErrorKind::UnexpectedEof
                | ErrorKind::BrokenPipe
                | ErrorKind::NotConnected
                | ErrorKind::NetworkDown
                | ErrorKind::NetworkUnreachable
                | ErrorKind::HostUnreachable
        ))
    }
}

fn retry_after(value: &str, now: SystemTime) -> Option<Duration> {
    if !value.is_empty() && value.bytes().all(|c| c.is_ascii_digit()) {
        return value.parse().ok().map(Duration::from_secs);
    }
    let date = httpdate::parse_http_date(value).ok()?;
    Some(date.duration_since(now).unwrap_or_default())
}
