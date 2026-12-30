use serde::Serialize;
use thiserror::Error;

use crate::validate::PathValidationError;

/// Structured error returned by RapidSuite backend operations and commands.
#[derive(Debug, Error)]
pub enum AppError {
    /// Failed to persist `config.json` to disk.
    #[error("failed to save configuration: {0}")]
    ConfigWrite(#[source] std::io::Error),

    /// Failed to serialize configuration as JSON.
    #[error("failed to serialize configuration: {0}")]
    ConfigSerialize(#[source] serde_json::Error),

    /// Rejects saving or launching a path that did not pass validation.
    #[error("invalid application path: {0:?}")]
    InvalidPath(PathValidationError),

    /// Failed to spawn the target application process.
    #[error("failed to launch application: {0}")]
    LaunchFailed(String),

    /// App has no release download URL in the registry yet.
    #[error("application has no release URL yet")]
    NoReleaseUrl,

    /// Failed to open the registry download URL in the default browser.
    #[error("failed to open URL: {0}")]
    OpenUrlFailed(String),

    /// Internal state lock was poisoned.
    #[error("internal state lock poisoned")]
    StatePoisoned,

    /// A background worker task panicked or was cancelled.
    #[error("background task failed: {0}")]
    TaskFailed(String),
}

impl AppError {
    /// Returns the stable machine-readable error code translated by the frontend.
    pub fn code(&self) -> &'static str {
        match self {
            Self::ConfigWrite(_) | Self::ConfigSerialize(_) => "configWrite",
            Self::InvalidPath(PathValidationError::NotFound) => "notFound",
            Self::InvalidPath(PathValidationError::NotExecutable) => "notExecutable",
            Self::LaunchFailed(_) => "launchFailed",
            Self::NoReleaseUrl => "noReleaseUrl",
            Self::OpenUrlFailed(_) => "openUrlFailed",
            Self::StatePoisoned => "unknown",
            Self::TaskFailed(_) => "taskFailed",
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ErrorPayload<'a> {
    code: &'a str,
    message: String,
}

impl Serialize for AppError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        ErrorPayload {
            code: self.code(),
            message: self.to_string(),
        }
        .serialize(serializer)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serializes_error_with_stable_code() {
        let err = AppError::ConfigWrite(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "denied",
        ));
        let json = serde_json::to_value(&err).unwrap();
        assert_eq!(json["code"], "configWrite");
        assert!(json["message"].as_str().unwrap().contains("denied"));
    }

    #[test]
    fn maps_all_error_variants_to_expected_codes() {
        assert_eq!(
            AppError::InvalidPath(PathValidationError::NotFound).code(),
            "notFound"
        );
        assert_eq!(
            AppError::InvalidPath(PathValidationError::NotExecutable).code(),
            "notExecutable"
        );
        assert_eq!(
            AppError::LaunchFailed("spawn error".to_owned()).code(),
            "launchFailed"
        );
        assert_eq!(AppError::NoReleaseUrl.code(), "noReleaseUrl");
        assert_eq!(
            AppError::OpenUrlFailed("opener error".to_owned()).code(),
            "openUrlFailed"
        );
        assert_eq!(AppError::StatePoisoned.code(), "unknown");
        assert_eq!(
            AppError::TaskFailed("worker panicked".to_owned()).code(),
            "taskFailed"
        );

        let task_json = serde_json::to_value(AppError::TaskFailed("panic".to_owned())).unwrap();
        assert_eq!(task_json["code"], "taskFailed");
        assert!(task_json["message"].as_str().unwrap().contains("panic"));
    }
}
