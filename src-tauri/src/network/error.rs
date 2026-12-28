use std::{fmt, io};

/// Never retain a reqwest error: its Display and Debug can contain a signed
/// URL, a proxy password or a query string supplied by the user.
#[derive(Debug)]
pub enum NetworkError {
    Http(u16),
    Network,
    Timeout,
    InvalidRequest,
    InvalidProxy,
    FileSystem(io::Error),
    ChecksumMismatch,
    Integrity,
    Cancelled,
}

impl NetworkError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Http(_) => "http",
            Self::Network => "network",
            Self::Timeout => "timeout",
            Self::InvalidRequest => "invalid_request",
            Self::InvalidProxy => "invalid_proxy",
            Self::FileSystem(_) => "filesystem",
            Self::ChecksumMismatch => "checksum",
            Self::Integrity => "integrity",
            Self::Cancelled => "cancelled",
        }
    }

    pub fn status(&self) -> Option<u16> {
        match self {
            Self::Http(status) => Some(*status),
            _ => None,
        }
    }
}

impl fmt::Display for NetworkError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Http(status) => write!(f, "HTTP {status}"),
            Self::Network => f.write_str("Network error"),
            Self::Timeout => f.write_str("Network timeout"),
            Self::InvalidRequest => f.write_str("Invalid HTTP request"),
            Self::InvalidProxy => f.write_str("Invalid network proxy"),
            Self::FileSystem(error) => write!(f, "File system error: {}", error.kind()),
            Self::ChecksumMismatch => f.write_str("Checksum mismatch"),
            Self::Integrity => f.write_str("Invalid response body"),
            Self::Cancelled => f.write_str("Download cancelled"),
        }
    }
}

impl std::error::Error for NetworkError {}

impl From<reqwest::Error> for NetworkError {
    fn from(error: reqwest::Error) -> Self {
        if error.is_timeout() {
            Self::Timeout
        } else if let Some(status) = error.status() {
            Self::Http(status.as_u16())
        } else if error.is_builder() || error.is_redirect() {
            Self::InvalidRequest
        } else {
            Self::Network
        }
    }
}

impl From<io::Error> for NetworkError {
    fn from(error: io::Error) -> Self {
        Self::FileSystem(error)
    }
}
