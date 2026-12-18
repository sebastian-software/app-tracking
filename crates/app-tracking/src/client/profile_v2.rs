//! Optional shared v2 random local profiles, interoperable with the Node.js
//! client. Construction never reads profile state.
use super::profile::{
    PROFILE_CONSENT_REVISION, PROFILE_NOTICE, ProfileChoice, ProfilePermissionStatus,
};
use super::{Client, Collection, Error, PermissionOutcome, Store, hash, now, random};
use serde::{Deserialize, Serialize};
use std::fs;
#[cfg(unix)]
use std::fs::File;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::time::Duration;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct SharedState {
    schema_version: u8,
    origin: String,
    profile_id: String,
    token: String,
    reset_pending: bool,
}
impl SharedState {
    fn new(origin: &str) -> Result<Self, Error> {
        Ok(Self {
            schema_version: 2,
            origin: origin.into(),
            profile_id: random()?,
            token: random()?,
            reset_pending: false,
        })
    }
}
// This lock is deliberately never stolen. Recovery requires stopping every client.
struct ProfileLock(PathBuf);
impl ProfileLock {
    fn acquire(path: PathBuf) -> Result<Self, Error> {
        match fs::create_dir(&path) {
            Ok(()) => Ok(Self(path)),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Err(Error::Busy),
            Err(_) => Err(Error::State),
        }
    }
}
impl Drop for ProfileLock {
    fn drop(&mut self) {
        let _ = fs::remove_dir(&self.0);
    }
}
struct ProfileFile {
    _lock: ProfileLock,
    directory: PathBuf,
    state: SharedState,
}
impl ProfileFile {
    fn open(client: &Client, create: bool) -> Result<Option<Self>, Error> {
        if client.policy.ci {
            return Err(Error::AdditionalPermission);
        }
        let root = client
            .profile_v2_root
            .as_ref()
            .ok_or(Error::Configuration)?;
        let directory = root
            .join("profiles-v2")
            .join(hash(client.origin.as_bytes()));
        #[cfg(unix)]
        super::state::check_parent_safety(&directory)?;
        match fs::symlink_metadata(&directory) {
            Ok(meta) => {
                if !meta.is_dir() || meta.file_type().is_symlink() {
                    return Err(Error::State);
                }
                #[cfg(unix)]
                {
                    use std::os::unix::fs::{MetadataExt, PermissionsExt};
                    if meta.permissions().mode() & 0o077 != 0
                        || meta.uid() != rustix::process::geteuid().as_raw()
                    {
                        return Err(Error::State);
                    }
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                if !create {
                    return Ok(None);
                }
                let mut builder = fs::DirBuilder::new();
                builder.recursive(true);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::DirBuilderExt;
                    builder.mode(0o700);
                }
                builder.create(&directory).map_err(|_| Error::State)?;
            }
            Err(_) => return Err(Error::State),
        }
        let guard = ProfileLock::acquire(directory.join("profile.lock"))?;
        let path = directory.join("profile.json");
        let state = match fs::symlink_metadata(&path) {
            Ok(_) => {
                let mut bytes = Vec::new();
                super::state::private_file(&path, false)?
                    .take(4097)
                    .read_to_end(&mut bytes)
                    .map_err(|_| Error::State)?;
                if bytes.len() > 4096 {
                    return Err(Error::State);
                }
                serde_json::from_slice::<SharedState>(&bytes).map_err(|_| Error::State)?
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                if !create {
                    return Ok(None);
                }
                SharedState::new(&client.origin)?
            }
            Err(_) => return Err(Error::State),
        };
        let hex = |value: &str| {
            value.len() == 64
                && value
                    .bytes()
                    .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
        };
        if state.schema_version != 2
            || state.origin != client.origin
            || !hex(&state.profile_id)
            || !hex(&state.token)
        {
            return Err(Error::State);
        }
        let file = Self {
            _lock: guard,
            directory,
            state,
        };
        if create {
            file.save()?;
        }
        Ok(Some(file))
    }
    fn save(&self) -> Result<(), Error> {
        let path = self.directory.join("profile.json");
        if fs::symlink_metadata(&path).is_ok() {
            drop(super::state::private_file(&path, false)?);
        }
        let mut temporary =
            tempfile::NamedTempFile::new_in(&self.directory).map_err(|_| Error::State)?;
        temporary
            .write_all(&serde_json::to_vec(&self.state).map_err(|_| Error::State)?)
            .map_err(|_| Error::State)?;
        temporary.as_file().sync_all().map_err(|_| Error::State)?;
        temporary.persist(path).map_err(|_| Error::State)?;
        #[cfg(unix)]
        File::open(&self.directory)
            .and_then(|f| f.sync_all())
            .map_err(|_| Error::State)?;
        Ok(())
    }
}

fn settings_request(
    method: &str,
    url: &str,
    token: &str,
    tool: &str,
    body: Option<&str>,
) -> Option<(u16, String)> {
    let agent: ureq::Agent = crate::wire::http_config()
        .timeout_global(Some(Duration::from_secs(5)))
        .max_redirects(0)
        .max_response_header_size(16_384)
        .http_status_as_error(false)
        .build()
        .into();
    let response = if method == "PUT" {
        agent
            .put(url)
            .header("Authorization", format!("Bearer {token}"))
            .header("App-Tracking-Tool", tool)
            .header("Content-Type", "application/json")
            .send(body?.as_bytes())
    } else {
        agent
            .delete(url)
            .header("Authorization", format!("Bearer {token}"))
            .call()
    };
    let mut response = response.ok()?;
    if response
        .headers()
        .get("cache-control")
        .is_none_or(|value| value != "no-store")
    {
        return None;
    }
    let status = response.status().as_u16();
    let body = response
        .body_mut()
        .with_config()
        .limit(2048)
        .read_to_string()
        .ok()?;
    Some((status, body))
}
fn deserialize_present_option<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::<String>::deserialize(deserializer)
}

#[derive(Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct LinkReceipt {
    schema_version: u8,
    revision: String,
    enabled: bool,
    changed_at: u64,
    #[serde(deserialize_with = "deserialize_present_option")]
    profile_id: Option<String>,
}
#[derive(Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct ResetReceipt {
    schema_version: u8,
    revision: String,
    profile_id: String,
    status: String,
}
impl Client {
    /// Select one private user-profile root shared by participating tools. No I/O.
    /// CI is never linked, including explicitly opted-in isolated CI reporting.
    ///
    /// This is the recommended profile API. The v2 format is shared with the
    /// Node.js client's `sharedProfileRoot`; the unsuffixed methods such as
    /// [`Client::with_shared_profile`] operate on the legacy Rust-only v1 format.
    pub fn with_shared_profile_v2(mut self, root: impl Into<PathBuf>) -> Self {
        self.profile_v2_root = Some(root.into());
        self
    }

    /// Save a separate linking choice locally; ordinary usage consent is required.
    /// No existing reporting identity is linked until explicit synchronization.
    pub fn set_profile_linking_v2(&self, enabled: bool) -> Result<(), Error> {
        if self.policy.ci {
            return Err(Error::AdditionalPermission);
        }
        let Some(mut store) = Store::open(self, !enabled)? else {
            return Err(Error::AdditionalPermission);
        };
        let _network = store.network_guard()?;
        self.save_profile_choice_v2(&mut store, enabled)
    }
    fn save_profile_choice_v2(&self, store: &mut Store, enabled: bool) -> Result<(), Error> {
        if enabled && !self.allowed(&store.state, Collection::OptIn) {
            return Err(Error::AdditionalPermission);
        }
        let profile = if enabled {
            Some(ProfileFile::open(self, true)?.ok_or(Error::State)?)
        } else {
            None
        };
        if profile
            .as_ref()
            .is_some_and(|file| file.state.reset_pending)
        {
            return Err(Error::PreviousIdentity);
        }
        let id = profile.as_ref().map(|file| file.state.profile_id.clone());
        let mut timestamp = now()?;
        if let Some(choice) = &store.state.profile_v2 {
            if choice.revision == PROFILE_CONSENT_REVISION
                && choice.enabled == enabled
                && choice.profile_id == id
                && (choice.confirmed || timestamp.saturating_sub(choice.changed_at) < 7_776_000_000)
            {
                return Ok(());
            }
            timestamp = timestamp.max(choice.changed_at.saturating_add(1));
        }
        store.state.profile_v2 = Some(ProfileChoice {
            revision: PROFILE_CONSENT_REVISION.into(),
            enabled,
            changed_at: timestamp,
            confirmed: store.state.identity.is_none(),
            profile_id: id,
        });
        store.state.generation = store.state.generation.saturating_add(1);
        store.state.job = None;
        store.save()
    }
    /// Inspect the saved v2 cross-tool profile linking status without network I/O.
    pub fn profile_status_v2(&self) -> Result<ProfilePermissionStatus, Error> {
        if self.policy.ci {
            return Ok(ProfilePermissionStatus {
                decision: super::OptInDecision::Undecided,
                pending: false,
                reset_pending: false,
            });
        }
        let store = Store::open(self, false)?;
        let choice = store
            .as_ref()
            .and_then(|store| store.state.profile_v2.as_ref());
        if choice.is_none_or(|choice| !choice.enabled) {
            return Ok(ProfilePermissionStatus {
                decision: super::OptInDecision::from(choice.map(|choice| choice.enabled)),
                pending: choice.is_some_and(|choice| !choice.confirmed),
                reset_pending: false,
            });
        }
        let profile = ProfileFile::open(self, false)?;
        let reset_pending = profile
            .as_ref()
            .is_some_and(|profile| profile.state.reset_pending);
        let matches = profile.as_ref().is_some_and(|profile| {
            choice.is_some_and(|choice| choice.revision == PROFILE_CONSENT_REVISION)
                && Some(&profile.state.profile_id)
                    == choice.and_then(|choice| choice.profile_id.as_ref())
        });
        Ok(ProfilePermissionStatus {
            decision: if matches
                && !reset_pending
                && choice.is_some_and(|choice| {
                    choice.confirmed
                        || now()
                            .is_ok_and(|at| at.saturating_sub(choice.changed_at) < 7_776_000_000)
                }) {
                super::OptInDecision::Granted
            } else {
                super::OptInDecision::Undecided
            },
            pending: choice.is_some_and(|choice| !choice.confirmed) || reset_pending,
            reset_pending,
        })
    }
    /// The library owns the optional dialog; saved refusals remain effective.
    pub fn request_profile_linking_v2(&self, reason: &str) -> Result<PermissionOutcome, Error> {
        self.request_profile_linking_v2_with(
            reason,
            false,
            super::permission::terminal(),
            |prompt| {
                super::permission::ask(
                    &mut std::io::stdin().lock(),
                    &mut std::io::stderr().lock(),
                    prompt,
                )
            },
        )
    }

    /// Ask from an explicit settings action. Unlike
    /// [`Self::request_profile_linking_v2`], a saved refusal or unlink for this
    /// tool is reconsidered with a fresh terminal answer. A pending shared
    /// reset, vetoes, and unattended modes still block the dialog.
    pub fn request_profile_linking_v2_in_settings(
        &self,
        reason: &str,
    ) -> Result<PermissionOutcome, Error> {
        self.request_profile_linking_v2_with(
            reason,
            true,
            super::permission::terminal(),
            |prompt| {
                super::permission::ask(
                    &mut std::io::stdin().lock(),
                    &mut std::io::stderr().lock(),
                    prompt,
                )
            },
        )
    }

    pub(super) fn request_profile_linking_v2_with(
        &self,
        reason: &str,
        reconsider: bool,
        interactive: bool,
        answer: impl FnOnce(&str) -> Result<Option<bool>, Error>,
    ) -> Result<PermissionOutcome, Error> {
        if reason.trim().is_empty()
            || reason.len() > 4096
            || reason
                .chars()
                .any(|c| c.is_control() && c != '\n' && c != '\t')
        {
            return Err(Error::Configuration);
        }
        if self.policy.ci || self.profile_v2_root.is_none() || self.is_background_worker() {
            return Ok(PermissionOutcome::Unavailable);
        }
        let Some(store) = Store::open(self, false)? else {
            return Ok(PermissionOutcome::Unavailable);
        };
        if !self.allowed(&store.state, Collection::OptIn) {
            return Ok(PermissionOutcome::Unavailable);
        }
        let generation = store.state.generation;
        drop(store);
        let status = self.profile_status_v2()?;
        if !reconsider && matches!(status.decision, super::OptInDecision::Declined) {
            return Ok(PermissionOutcome::Declined);
        }
        if matches!(status.decision, super::OptInDecision::Granted) {
            return Ok(PermissionOutcome::Granted);
        }
        // A shared reset blocks linking even when this tool's own choice is
        // declined, so its status alone doesn't show it.
        if status.reset_pending
            || self.profile_reset_pending_v2()?
            || self.interaction != super::Interaction::Terminal
            || !interactive
        {
            return Ok(PermissionOutcome::Unavailable);
        }
        let prompt = format!(
            "\nOptional cross-tool profile linking for {}\n\n{}\n\n{}\n\nAllow profile linking? [y/N] ",
            self.tool,
            reason.trim(),
            PROFILE_NOTICE
        );
        let Some(enabled) = answer(&prompt)? else {
            return Ok(PermissionOutcome::Unavailable);
        };
        // Check under the same state lock that saves the new choice.
        let Some(mut store) = Store::open(self, false)? else {
            return Ok(PermissionOutcome::Unavailable);
        };
        let _network = store.network_guard()?;
        if !self.allowed(&store.state, Collection::OptIn)
            || (enabled && store.state.generation != generation)
        {
            return Ok(PermissionOutcome::Unavailable);
        }
        self.save_profile_choice_v2(&mut store, enabled)?;
        Ok(if enabled {
            PermissionOutcome::Granted
        } else {
            PermissionOutcome::Declined
        })
    }
    /// Explicit settings-network operation; failed/offline choices stay pending.
    pub fn sync_profile_linking_v2(&self) -> Result<bool, Error> {
        self.sync_profile_with_v2(|url, token, body| {
            settings_request("PUT", url, token, &self.tool, Some(body))
        })
    }
    fn sync_profile_with_v2(
        &self,
        send: impl FnOnce(&str, &str, &str) -> Option<(u16, String)>,
    ) -> Result<bool, Error> {
        if self.policy.offline || self.policy.ci {
            return Ok(false);
        }
        let Some(store) = Store::open(self, false)? else {
            return Ok(false);
        };
        let _network = store.network_guard()?;
        let Some(choice) = store.state.profile_v2.clone() else {
            return Ok(false);
        };
        if choice.enabled
            && (choice.revision != PROFILE_CONSENT_REVISION
                || !self.allowed(&store.state, Collection::OptIn))
        {
            return Ok(false);
        }
        if choice.enabled
            && !choice.confirmed
            && now()?.saturating_sub(choice.changed_at) >= 7_776_000_000
        {
            return Ok(false);
        }
        let token = if choice.enabled {
            let profile = ProfileFile::open(self, false)?;
            let Some(profile) = profile.filter(|profile| {
                !profile.state.reset_pending
                    && Some(&profile.state.profile_id) == choice.profile_id.as_ref()
            }) else {
                return Ok(false);
            };
            Some(profile.state.token.clone())
        } else {
            None
        };
        if choice.confirmed {
            return Ok(true);
        }
        let Some(identity) = store.state.identity.clone() else {
            return Ok(false);
        };
        let generation = store.state.generation;
        // Release state.lock (and profile.lock above) before the network call
        // while keeping network.lock so concurrent controls/recording never block
        // on HTTP and a killed process cannot leave a stale profile.lock behind.
        drop(store);
        let body=serde_json::json!({"schema_version":1,"revision":PROFILE_CONSENT_REVISION,"enabled":choice.enabled,"changed_at":choice.changed_at,"profile_id":choice.profile_id,"profile_token":token}).to_string();
        let Some((200, receipt)) = send(
            &format!("{}/v1/profile-links/events/{}", self.origin, identity.id),
            &identity.token,
            &body,
        ) else {
            return Ok(false);
        };
        let expected = LinkReceipt {
            schema_version: 1,
            revision: PROFILE_CONSENT_REVISION.into(),
            enabled: choice.enabled,
            changed_at: choice.changed_at,
            profile_id: choice.profile_id.clone(),
        };
        if serde_json::from_str::<LinkReceipt>(&receipt).ok().as_ref() != Some(&expected) {
            return Ok(false);
        }
        let Some(mut store) = Store::open(self, false)? else {
            return Ok(false);
        };
        if store.state.generation != generation {
            return Ok(false);
        }
        let Some(current) = store.state.profile_v2.as_mut() else {
            return Ok(false);
        };
        if current.enabled != choice.enabled
            || current.changed_at != choice.changed_at
            || current.profile_id != choice.profile_id
        {
            return Ok(false);
        }
        current.confirmed = true;
        store.save()?;
        Ok(true)
    }
    /// Explicit shared-reset status, including after this tool has opted out.
    pub fn profile_reset_pending_v2(&self) -> Result<bool, Error> {
        if self.policy.ci || self.profile_v2_root.is_none() {
            return Ok(false);
        }
        Ok(ProfileFile::open(self, false)?.is_some_and(|profile| profile.state.reset_pending))
    }
    /// Queue a shared-profile reset locally. Independent tool reports remain.
    pub fn request_profile_reset_v2(&self) -> Result<(), Error> {
        if let Some(mut profile) = ProfileFile::open(self, false)? {
            profile.state.reset_pending = true;
            profile.save()?;
        }
        Ok(())
    }
    /// Synchronize a pending v2 shared-profile reset with the service.
    /// Returns `Ok(true)` when no reset is pending or the service confirmed deletion.
    pub fn sync_profile_reset_v2(&self) -> Result<bool, Error> {
        self.reset_profile_with_v2(|url, token| {
            settings_request("DELETE", url, token, &self.tool, None)
        })
    }
    fn reset_profile_with_v2(
        &self,
        send: impl FnOnce(&str, &str) -> Option<(u16, String)>,
    ) -> Result<bool, Error> {
        if self.policy.ci {
            return Ok(false);
        }
        let Some(profile) = ProfileFile::open(self, false)? else {
            return Ok(false);
        };
        if !profile.state.reset_pending {
            return Ok(true);
        }
        if self.policy.offline {
            return Ok(false);
        }
        let profile_id = profile.state.profile_id.clone();
        let token = profile.state.token.clone();
        // Release profile.lock before network I/O so interruption cannot strand
        // the shared lock across tools.
        drop(profile);
        let Some((status, body)) = send(
            &format!("{}/v1/shared-profiles/{}", self.origin, profile_id),
            &token,
        ) else {
            return Ok(false);
        };
        let expected = ResetReceipt {
            schema_version: 1,
            revision: PROFILE_CONSENT_REVISION.into(),
            profile_id: profile_id.clone(),
            status: "deleted".into(),
        };
        let deleted = status == 200
            && serde_json::from_str::<ResetReceipt>(&body).ok().as_ref() == Some(&expected);
        if !deleted {
            return Ok(false);
        }
        let Some(mut profile) = ProfileFile::open(self, false)? else {
            return Ok(false);
        };
        if profile.state.profile_id != profile_id || !profile.state.reset_pending {
            return Ok(false);
        }
        profile.state = SharedState::new(&self.origin)?;
        profile.save()?;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::super::{Interaction, OptInDecision};
    use super::*;
    fn client(root: &std::path::Path, shared: &std::path::Path, tool: &str) -> Client {
        Client::registered("https://example.test", root, tool, "1.0.0")
            .unwrap()
            .with_shared_profile_v2(shared)
            .with_interaction(Interaction::Never)
    }
    fn acknowledge(_: &str, _: &str, body: &str) -> Option<(u16, String)> {
        let mut value: serde_json::Value = serde_json::from_str(body).unwrap();
        value.as_object_mut().unwrap().remove("profile_token");
        Some((200, value.to_string()))
    }
    #[test]
    fn additional_grants_share_only_the_profile_and_reset_never_regrants_other_tools() {
        let root = tempfile::tempdir().unwrap();
        let shared = root.path().join("shared");
        let dalo = client(&root.path().join("dalo"), &shared, "dalo");
        let palamedes = client(&root.path().join("palamedes"), &shared, "palamedes");
        assert!(dalo.set_profile_linking_v2(true).is_err());
        assert!(!shared.exists());
        dalo.set_opt_in(true).unwrap();
        palamedes.set_opt_in(true).unwrap();
        assert!(!shared.exists());
        assert_eq!(
            dalo.request_profile_linking_v2("Understand tool overlap.")
                .unwrap(),
            PermissionOutcome::Unavailable
        );
        dalo.set_profile_linking_v2(true).unwrap();
        palamedes.set_profile_linking_v2(true).unwrap();
        let one = Store::open(&dalo, false).unwrap().unwrap();
        let two = Store::open(&palamedes, false).unwrap().unwrap();
        assert_ne!(
            one.state.identity.as_ref().unwrap().id,
            two.state.identity.as_ref().unwrap().id
        );
        assert_ne!(
            one.state.identity.as_ref().unwrap().token,
            two.state.identity.as_ref().unwrap().token
        );
        assert_eq!(
            one.state.profile_v2.as_ref().unwrap().profile_id,
            two.state.profile_v2.as_ref().unwrap().profile_id
        );
        let old_id = one
            .state
            .profile_v2
            .as_ref()
            .unwrap()
            .profile_id
            .clone()
            .unwrap();
        drop(one);
        drop(two);
        assert!(!dalo.preview().unwrap().contains(&old_id));
        assert!(
            !dalo
                .sync_profile_with_v2(|_, _, body| Some((200, body.into())))
                .unwrap()
        ); // echoing the secret is not an acknowledgement.
        assert!(dalo.profile_status_v2().unwrap().pending);
        assert!(dalo.sync_profile_with_v2(acknowledge).unwrap());
        assert!(palamedes.sync_profile_with_v2(acknowledge).unwrap());
        assert_eq!(
            dalo.request_profile_linking_v2("Understand overlap.")
                .unwrap(),
            PermissionOutcome::Granted
        );
        dalo.set_profile_linking_v2(false).unwrap();
        assert!(
            dalo.sync_profile_with_v2(|url, token, body| {
                assert!(url.contains("profile-links/events/"));
                assert!(!body.contains(token));
                let value: serde_json::Value = serde_json::from_str(body).unwrap();
                assert!(value["profile_id"].is_null());
                assert!(value["profile_token"].is_null());
                acknowledge(url, token, body)
            })
            .unwrap()
        );
        assert!(matches!(
            palamedes.profile_status_v2().unwrap().decision,
            OptInDecision::Granted
        ));
        palamedes.request_profile_reset_v2().unwrap();
        assert!(palamedes.profile_status_v2().unwrap().reset_pending);
        assert!(
            !palamedes
                .reset_profile_with_v2(|_, _| Some((404, "{\"error\":\"not_found\"}".into())))
                .unwrap()
        );
        assert!(palamedes.reset_profile_with_v2(|url,token|{
            assert!(url.ends_with(&old_id));assert_eq!(token.len(),64);
            Some((200,serde_json::json!({"schema_version":1,"revision":PROFILE_CONSENT_REVISION,"profile_id":old_id,"status":"deleted"}).to_string()))
        }).unwrap());
        assert!(matches!(
            palamedes.profile_status_v2().unwrap().decision,
            OptInDecision::Undecided
        ));
        assert!(
            !palamedes
                .sync_profile_with_v2(|_, _, _| panic!("reset must not silently relink"))
                .unwrap()
        );
        assert!(palamedes.status().unwrap().opt_in);
        assert_eq!(
            dalo.request_profile_linking_v2("Understand overlap.")
                .unwrap(),
            PermissionOutcome::Declined
        );
    }
    #[test]
    fn offline_withdrawal_ci_and_saved_refusals_do_not_touch_a_shared_identity() {
        let root = tempfile::tempdir().unwrap();
        let shared = root.path().join("shared");
        let dalo = client(&root.path().join("tool"), &shared, "dalo");
        dalo.set_profile_linking_v2(false).unwrap();
        dalo.set_opt_in(true).unwrap();
        assert_eq!(
            dalo.request_profile_linking_v2("Understand overlap.")
                .unwrap(),
            PermissionOutcome::Declined
        );
        assert!(!shared.exists());
        dalo.set_profile_linking_v2(true).unwrap();
        let offline = dalo.with_policy(crate::telemetry::Policy {
            offline: true,
            ..Default::default()
        });
        offline.set_opt_in(false).unwrap();
        assert!(matches!(
            offline.profile_status_v2().unwrap().decision,
            OptInDecision::Declined
        ));
        assert!(offline.profile_status_v2().unwrap().pending);
        offline.request_profile_reset_v2().unwrap();
        assert!(offline.profile_reset_pending_v2().unwrap());
        assert!(
            !offline
                .sync_profile_with_v2(|_, _, _| panic!("offline must not send"))
                .unwrap()
        );
        let ci = client(
            &root.path().join("ci-tool"),
            &root.path().join("ci-shared"),
            "dalo",
        )
        .with_policy(crate::telemetry::Policy {
            ci: true,
            isolated_ci_state: true,
            ..Default::default()
        });
        assert!(ci.set_profile_linking_v2(true).is_err());
        assert_eq!(
            ci.request_profile_linking_v2("Understand overlap.")
                .unwrap(),
            PermissionOutcome::Unavailable
        );
        assert!(ci.request_profile_reset_v2().is_err());
        assert!(!root.path().join("ci-shared").exists());
    }
    #[test]
    fn creation_is_locked_and_existing_state_survives_upgrades_and_missing_state() {
        let root = tempfile::tempdir().unwrap();
        let shared = root.path().join("shared");
        let one = client(&root.path().join("a"), &shared, "dalo");
        let two = client(&root.path().join("b"), &shared, "palamedes");
        one.set_opt_in(true).unwrap();
        two.set_opt_in(true).unwrap();
        one.set_profile_linking_v2(true).unwrap();
        let locked = ProfileFile::open(&one, false).unwrap().unwrap();
        let id = locked.state.profile_id.clone();
        assert!(matches!(two.set_profile_linking_v2(true), Err(Error::Busy)));
        drop(locked);
        two.set_profile_linking_v2(true).unwrap();
        assert_eq!(
            ProfileFile::open(&two, false)
                .unwrap()
                .unwrap()
                .state
                .profile_id,
            id
        );
        let upgraded = Client::registered(
            "https://example.test",
            root.path().join("b"),
            "palamedes",
            "2.0.0",
        )
        .unwrap()
        .with_shared_profile_v2(&shared);
        assert!(matches!(
            upgraded.profile_status_v2().unwrap().decision,
            OptInDecision::Granted
        ));
        let path = ProfileFile::open(&two, false)
            .unwrap()
            .unwrap()
            .directory
            .join("profile.json");
        fs::remove_file(path).unwrap();
        assert!(matches!(
            two.profile_status_v2().unwrap().decision,
            OptInDecision::Undecided
        ));
        assert!(
            !two.sync_profile_with_v2(|_, _, _| panic!("missing profile state must not relink"))
                .unwrap()
        );
    }
    #[test]
    fn changed_scope_and_expired_pending_grants_need_another_explicit_choice() {
        let root = tempfile::tempdir().unwrap();
        let client = client(
            &root.path().join("tool"),
            &root.path().join("shared"),
            "dalo",
        );
        client.set_opt_in(true).unwrap();
        client.set_profile_linking_v2(true).unwrap();
        {
            let mut store = Store::open(&client, false).unwrap().unwrap();
            store.state.profile_v2.as_mut().unwrap().changed_at = now().unwrap() - 91 * 86_400_000;
            store.save().unwrap();
        }
        assert!(matches!(
            client.profile_status_v2().unwrap().decision,
            OptInDecision::Undecided
        ));
        assert_eq!(
            client
                .request_profile_linking_v2("Understand overlap.")
                .unwrap(),
            PermissionOutcome::Unavailable
        );
        client.set_profile_linking_v2(true).unwrap();
        assert!(matches!(
            client.profile_status_v2().unwrap().decision,
            OptInDecision::Granted
        ));
        {
            let mut store = Store::open(&client, false).unwrap().unwrap();
            store.state.profile_v2.as_mut().unwrap().revision = "different-scope".into();
            store.save().unwrap();
        }
        assert!(matches!(
            client.profile_status_v2().unwrap().decision,
            OptInDecision::Undecided
        ));
        assert!(
            !client
                .sync_profile_with_v2(|_, _, _| panic!("unknown scope must not link"))
                .unwrap()
        );
        client.set_profile_linking_v2(false).unwrap();
        assert!(client.sync_profile_with_v2(acknowledge).unwrap());
    }
    #[test]
    fn copied_state_represents_the_same_profile_but_never_supplies_tool_consent() {
        let root = tempfile::tempdir().unwrap();
        let one = client(
            &root.path().join("one"),
            &root.path().join("shared-one"),
            "dalo",
        );
        one.set_opt_in(true).unwrap();
        one.set_profile_linking_v2(true).unwrap();
        let original = ProfileFile::open(&one, false).unwrap().unwrap();
        let id = original.state.profile_id.clone();
        let two = client(
            &root.path().join("two"),
            &root.path().join("shared-two"),
            "palamedes",
        );
        let copy = ProfileFile::open(&two, true).unwrap().unwrap();
        fs::copy(
            original.directory.join("profile.json"),
            copy.directory.join("profile.json"),
        )
        .unwrap();
        drop(copy);
        drop(original);
        two.set_opt_in(true).unwrap();
        assert!(matches!(
            two.profile_status_v2().unwrap().decision,
            OptInDecision::Undecided
        ));
        two.set_profile_linking_v2(true).unwrap();
        assert_eq!(
            ProfileFile::open(&two, false)
                .unwrap()
                .unwrap()
                .state
                .profile_id,
            id
        );
    }
    #[test]
    fn legacy_profile_and_choice_are_not_migrated_or_reset() {
        let root = tempfile::tempdir().unwrap();
        let shared = root.path().join("shared");
        let c = client(&root.path().join("state"), &shared, "dalo").with_shared_profile(&shared);
        c.set_opt_in(true).unwrap();
        c.set_profile_linking(true).unwrap();
        let legacy = shared
            .join("profiles-v1")
            .join(hash(b"https://example.test"))
            .join("profile.json");
        let before = fs::read(&legacy).unwrap();
        assert!(matches!(
            c.profile_status_v2().unwrap().decision,
            OptInDecision::Undecided
        ));
        c.set_profile_linking_v2(true).unwrap();
        c.request_profile_reset_v2().unwrap();
        assert!(
            !c.reset_profile_with_v2(|_, _| Some((404, "{}".into())))
                .unwrap()
        );
        assert_eq!(fs::read(legacy).unwrap(), before);
        assert!(matches!(
            c.profile_status().unwrap().decision,
            OptInDecision::Granted
        ));
    }
    #[test]
    fn copied_profile_reset_requires_server_ack_even_if_original_linked_later() {
        let root = tempfile::tempdir().unwrap();
        let original = client(
            &root.path().join("one"),
            &root.path().join("shared-one"),
            "dalo",
        );
        let copied = client(
            &root.path().join("two"),
            &root.path().join("shared-two"),
            "palamedes",
        );
        original.set_opt_in(true).unwrap();
        original.set_profile_linking_v2(true).unwrap();
        let first = ProfileFile::open(&original, false).unwrap().unwrap();
        let id = first.state.profile_id.clone();
        let target = ProfileFile::open(&copied, true).unwrap().unwrap();
        fs::copy(
            first.directory.join("profile.json"),
            target.directory.join("profile.json"),
        )
        .unwrap();
        drop(target);
        drop(first);
        assert!(original.sync_profile_with_v2(acknowledge).unwrap());
        copied.request_profile_reset_v2().unwrap();
        assert!(
            !copied
                .reset_profile_with_v2(|_, _| Some((404, "{}".into())))
                .unwrap()
        );
        let state = ProfileFile::open(&copied, false).unwrap().unwrap();
        assert_eq!(state.state.profile_id, id);
        assert!(state.state.reset_pending);
    }
    #[test]
    fn profile_sync_and_reset_release_locks_before_network_io() {
        let root = tempfile::tempdir().unwrap();
        let shared = root.path().join("shared");
        let c = client(&root.path().join("tool"), &shared, "dalo");
        c.set_opt_in(true).unwrap();
        c.set_profile_linking_v2(true).unwrap();
        // During sync, both state.lock and profile.lock are released so status() and
        // profile_status_v2() do not fail with Busy.
        assert!(
            c.sync_profile_with_v2(|url, token, body| {
                assert!(c.status().is_ok());
                assert!(c.profile_status_v2().is_ok());
                acknowledge(url, token, body)
            })
            .unwrap()
        );
        c.request_profile_reset_v2().unwrap();
        assert!(
            c.reset_profile_with_v2(|url, _| {
                assert!(c.profile_status_v2().is_ok());
                let profile_id = url.rsplit('/').next().unwrap();
                Some((
                    200,
                    serde_json::json!({
                        "schema_version": 1,
                        "revision": PROFILE_CONSENT_REVISION,
                        "profile_id": profile_id,
                        "status": "deleted"
                    })
                    .to_string(),
                ))
            })
            .unwrap()
        );
    }
    #[test]
    fn unlink_receipt_must_include_explicit_null_profile_id() {
        let root = tempfile::tempdir().unwrap();
        let shared = root.path().join("shared");
        let c = client(&root.path().join("tool"), &shared, "dalo");
        c.set_opt_in(true).unwrap();
        c.set_profile_linking_v2(true).unwrap();
        c.set_profile_linking_v2(false).unwrap();
        // Omitting profile_id entirely must be rejected.
        assert!(
            !c.sync_profile_with_v2(|_, _, body| {
                let mut value: serde_json::Value = serde_json::from_str(body).unwrap();
                value.as_object_mut().unwrap().remove("profile_token");
                value.as_object_mut().unwrap().remove("profile_id");
                Some((200, value.to_string()))
            })
            .unwrap()
        );
        assert!(c.profile_status_v2().unwrap().pending);
        // Explicit "profile_id": null is accepted.
        assert!(c.sync_profile_with_v2(acknowledge).unwrap());
        assert!(!c.profile_status_v2().unwrap().pending);
    }
}
