use std::sync::Arc;

use crate::{CLOCK_SKEW, DAY, Error, HOUR, NETWORK_BUDGET, Tool, cache::State};

use serde::{Deserialize, Serialize};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use ureq::http::Uri;

pub(crate) fn http_config() -> ureq::config::ConfigBuilder<ureq::typestate::AgentScope> {
    http_config_with_roots(ureq::tls::RootCerts::WebPki)
}

pub(crate) fn http_config_with_roots(
    roots: ureq::tls::RootCerts,
) -> ureq::config::ConfigBuilder<ureq::typestate::AgentScope> {
    // Honor the host application's provider and retain ring as the fallback.
    #[expect(
        deprecated,
        reason = "Keep the ring fallback without adding AWS-LC build requirements"
    )]
    let provider = rustls::crypto::CryptoProvider::get_default()
        .cloned()
        .unwrap_or_else(|| Arc::new(rustls::crypto::ring::default_provider()));
    ureq::Agent::config_builder().tls_config(
        ureq::tls::TlsConfig::builder()
            .root_certs(roots)
            .unversioned_rustls_crypto_provider(provider)
            .build(),
    )
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub(crate) struct Release {
    schema_version: u32,
    tool_id: String,
    distribution: String,
    channel: String,
    pub latest_version: String,
    published_at: String,
    pub release_url: String,
    checked_at: String,
    pub stale: bool,
}

fn timestamp(value: &str) -> Result<u64, Error> {
    if !value.ends_with('Z') {
        return Err(Error::InvalidResponse);
    }
    let date = OffsetDateTime::parse(value, &Rfc3339).map_err(|_| Error::InvalidResponse)?;
    u64::try_from(date.unix_timestamp()).map_err(|_| Error::InvalidResponse)
}

impl Release {
    pub fn checked_seconds(&self) -> Result<u64, Error> {
        timestamp(&self.checked_at)
    }

    pub fn validate(&self, tool: &Tool, now: u64) -> Result<(), Error> {
        let version =
            semver::Version::parse(&self.latest_version).map_err(|_| Error::InvalidResponse)?;
        let checked = self.checked_seconds()?;
        let published = timestamp(&self.published_at)?;
        let url: Uri = self
            .release_url
            .parse()
            .map_err(|_| Error::InvalidResponse)?;
        if self.schema_version != 1
            || self.tool_id != tool.id
            || self.distribution != tool.distribution
            || self.channel != tool.channel
            || !version.pre.is_empty()
            || url.scheme_str() != Some("https")
            || !self.release_url.starts_with("https://")
            || self.release_url.starts_with("https:///")
            || url.authority().is_none_or(|a| a.as_str().contains('@'))
            || self
                .release_url
                .bytes()
                .any(|b| !(0x21..=0x7e).contains(&b) || b == b'\\' || b == b'#')
            || checked > now.saturating_add(CLOCK_SKEW)
            || published > checked.saturating_add(CLOCK_SKEW)
            || now.saturating_sub(checked) >= DAY
        {
            return Err(Error::InvalidResponse);
        }
        Ok(())
    }
}

pub(crate) fn valid_etag(value: &str) -> bool {
    let tag = value.strip_prefix("W/").unwrap_or(value);
    value.len() <= 256
        && tag.len() >= 2
        && tag.starts_with('"')
        && tag.ends_with('"')
        && tag[1..tag.len() - 1]
            .bytes()
            .all(|b| b == 0x21 || (0x23..=0x7e).contains(&b))
}

pub(crate) const CI_FLAGS: [&str; 8] = [
    "CI",
    "CONTINUOUS_INTEGRATION",
    "GITHUB_ACTIONS",
    "GITLAB_CI",
    "BUILDKITE",
    "CIRCLECI",
    "JENKINS_URL",
    "TF_BUILD",
];

pub(crate) fn detect_ci(read: impl Fn(&str) -> Option<String>) -> bool {
    CI_FLAGS.iter().any(|name| {
        read(name)
            .is_some_and(|value| !matches!(value.to_ascii_lowercase().as_str(), "" | "0" | "false"))
    })
}

pub(crate) fn env_ci() -> bool {
    detect_ci(|name| std::env::var_os(name).map(|value| value.to_string_lossy().into_owned()))
}

pub(crate) fn canonical_product(tool: &str) -> String {
    tool.split('-')
        .map(|part| {
            let mut chars = part.chars();
            match chars.next() {
                Some(first) => {
                    let mut segment = String::with_capacity(part.len());
                    segment.push(first.to_ascii_uppercase());
                    segment.push_str(chars.as_str());
                    segment
                }
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join("-")
}

pub(crate) fn nodejs_major(value: &str) -> Option<u16> {
    let n: u16 = value.parse().ok()?;
    (n > 0
        && n <= 999
        && value.bytes().all(|byte| byte.is_ascii_digit())
        && !value.starts_with('0'))
    .then_some(n)
}

pub(crate) fn launcher_nodejs_major(
    tool_id: &str,
    read: impl Fn(&str) -> Option<String>,
) -> Option<u16> {
    if let Some(value) = read("APP_TRACKING_NPM_NODE_MAJOR") {
        return nodejs_major(&value);
    }
    if tool_id == "palamedes"
        && let Some(value) = read("PALAMEDES_NPM_NODE_MAJOR")
    {
        return nodejs_major(&value);
    }
    None
}

pub(crate) fn fetch(
    resource: &str,
    tool: &Tool,
    state: &State,
    now: u64,
    service_metrics: bool,
    repository_origin: impl FnOnce() -> crate::project::Origin,
) -> Result<(Release, Option<String>), Error> {
    let deadline = std::time::Instant::now() + NETWORK_BUDGET;
    let version = &tool.installed;
    let extended_metrics = service_metrics
        && version.pre.is_empty()
        && version.build.is_empty()
        && [version.major, version.minor, version.patch]
            .into_iter()
            .all(|n| n <= 9999);
    let user_agent = if extended_metrics {
        let product = canonical_product(&tool.id);
        let os = crate::client::update_platform();
        let ci = u8::from(env_ci());
        let nodejs = launcher_nodejs_major(&tool.id, |name| std::env::var(name).ok())
            .map(|major| format!("; nodejs/{major}"))
            .unwrap_or_default();
        format!("{product}/{version} ({os}; ci={ci}{nodejs})")
    } else {
        "app-tracking-update-client".into()
    };
    let pair = if extended_metrics {
        crate::repository_device::pair(
            &tool.id,
            repository_origin(),
            crate::repository_device::machine_id,
        )
    } else {
        None
    };
    let remaining = deadline.saturating_duration_since(std::time::Instant::now());
    if remaining.is_zero() {
        return Err(Error::Network);
    }
    let agent: ureq::Agent = http_config()
        .timeout_global(Some(remaining))
        .max_redirects(0)
        .http_status_as_error(false)
        .max_response_header_size(16_384)
        .user_agent(&user_agent)
        .build()
        .into();
    let mut request = agent.get(resource).header("Accept", "application/json");
    if !service_metrics {
        request = request.header("DNT", "1");
    }
    if let Some(pair) = pair {
        request = request.header("App-Tracking-Repository-Device", pair);
    }
    let cached = state
        .release
        .as_ref()
        .filter(|release| release.validate(tool, now).is_ok());
    if cached.is_some()
        && let Some(etag) = &state.etag
    {
        request = request.header("If-None-Match", etag);
    }
    let mut response = request.call().map_err(|_| Error::Network)?;
    let etag = response
        .headers()
        .get("etag")
        .and_then(|v| v.to_str().ok())
        .filter(|v| valid_etag(v))
        .map(str::to_owned);
    let release = match response.status().as_u16() {
        200 => {
            let content_type = response
                .headers()
                .get("content-type")
                .and_then(|h| h.to_str().ok())
                .unwrap_or("");
            if content_type.split(';').next().map(str::trim) != Some("application/json") {
                return Err(Error::InvalidResponse);
            }
            let bytes = response
                .body_mut()
                .with_config()
                .limit(16_384)
                .read_to_vec()
                .map_err(|_| Error::Network)?;
            serde_json::from_slice::<Release>(&bytes).map_err(|_| Error::InvalidResponse)?
        }
        304 => cached.cloned().ok_or(Error::InvalidResponse)?,
        status => return Err(Error::HttpStatus(status)),
    };
    release.validate(tool, now)?;
    // A stale flag must never turn an expired/future result into a fresh success.
    if !release.stale && now.saturating_sub(release.checked_seconds()?) >= HOUR + CLOCK_SKEW {
        return Err(Error::InvalidResponse);
    }
    Ok((
        release,
        etag.or_else(|| {
            state
                .etag
                .clone()
                .filter(|_| response.status().as_u16() == 304)
        }),
    ))
}
