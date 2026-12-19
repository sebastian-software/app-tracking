//! Shared wording of the delegated `telemetry` command. The templates live in
//! `contracts/telemetry-command-messages.json`, which the Node.js client
//! renders too, so both SDKs print identical text.

use crate::client::{Error, UsageBlock};
use serde::Deserialize;
use std::collections::BTreeMap;
use std::sync::LazyLock;

#[derive(Deserialize)]
struct Messages {
    blocked_by: BTreeMap<String, String>,
    enable_blocked: BTreeMap<String, String>,
    status: BTreeMap<String, String>,
    messages: BTreeMap<String, String>,
    errors: BTreeMap<String, String>,
}

static MESSAGES: LazyLock<Messages> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../../fixtures/telemetry-command-messages.json"
    ))
    .expect("valid packaged telemetry command messages")
});

fn lookup<'a>(table: &'a BTreeMap<String, String>, key: &str) -> &'a str {
    table
        .get(key)
        .map(String::as_str)
        .unwrap_or_else(|| panic!("missing telemetry command message {key}"))
}

/// Replace `{name}` placeholders in one pass, so inserted values are never
/// expanded again. Unknown placeholders stay unchanged.
pub(in crate::client) fn render(template: &str, values: &[(&str, &str)]) -> String {
    let mut output = String::with_capacity(template.len());
    let mut rest = template;
    while let Some(start) = rest.find('{') {
        output.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        let replacement = after.find('}').and_then(|end| {
            let name = &after[..end];
            values
                .iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| (*value, end))
        });
        match replacement {
            Some((value, end)) => {
                output.push_str(value);
                rest = &after[end + 1..];
            }
            None => {
                output.push('{');
                rest = after;
            }
        }
    }
    output.push_str(rest);
    output
}

pub(super) fn message(key: &str) -> &'static str {
    lookup(&MESSAGES.messages, key)
}

pub(super) fn status(key: &str) -> &'static str {
    lookup(&MESSAGES.status, key)
}

pub(super) fn error(key: &str) -> &'static str {
    lookup(&MESSAGES.errors, key)
}

pub(super) fn block_key(block: UsageBlock) -> &'static str {
    match block {
        UsageBlock::DeletionPending => "deletion_pending",
        UsageBlock::DoNotTrack => "do_not_track",
        UsageBlock::Environment => "environment",
        UsageBlock::HostSetting => "host_setting",
        UsageBlock::CiAuthorization => "ci_authorization",
        UsageBlock::Disabled => "disabled",
        UsageBlock::Declined => "declined",
        UsageBlock::Undecided => "undecided",
        UsageBlock::Expired => "expired",
        UsageBlock::ConsentOutdated => "consent_outdated",
    }
}

/// Short reason shown in status lines and prerequisite errors.
pub(super) fn block_reason(block: UsageBlock, command: &str) -> String {
    render(
        lookup(&MESSAGES.blocked_by, block_key(block)),
        &[("command", command)],
    )
}

/// Specific error for `enable` or `enable-ci` (`action`) when the block
/// can't be lifted by agreeing.
pub(super) fn enable_blocked(block: UsageBlock, command: &str, action: &str) -> Option<String> {
    MESSAGES
        .enable_blocked
        .get(block_key(block))
        .map(|template| render(template, &[("command", command), ("action", action)]))
}

/// User-facing text for a reporting client error raised by the command.
pub(super) fn client_error(error: &Error) -> String {
    let key = match error {
        Error::Configuration => "configuration",
        Error::State => "state",
        Error::Busy => "busy",
        Error::Clock => "clock",
        Error::Randomness => "randomness",
        Error::PreviousIdentity => "previous_identity",
        Error::Background => "background",
        Error::AdditionalPermission => "additional_permission",
        Error::Interaction => "interaction",
        Error::Offline => "offline",
        Error::Network => "network",
        Error::HttpStatus(status) => {
            return render(
                self::error("http_status"),
                &[("status", &status.to_string())],
            );
        }
        _ => return error.to_string(),
    };
    self::error(key).into()
}

#[cfg(test)]
mod tests {
    use super::render;

    #[test]
    fn render_is_single_pass_and_keeps_unknown_placeholders() {
        assert_eq!(
            render("{a} and {b} {c}", &[("a", "{b}"), ("b", "x")]),
            "{b} and x {c}"
        );
        assert_eq!(render("{unterminated", &[]), "{unterminated");
    }
}
