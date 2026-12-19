use super::{Client, Collection, Error, State, Store, SystemContext};
use serde::Serialize;
use std::io::{BufRead, IsTerminal, Read, Write};

const DAY_MS: u64 = 86_400_000;
const REMINDER_DELAYS: [u64; 6] = [1, 3, 7, 14, 30, 90];
const LEGACY_REMINDER_STEP: usize = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ReminderAnswer {
    Allow,
    Later,
    Never,
}

/// Whether an explicit permission request may open a terminal dialog.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Interaction {
    /// Ask only when stdin and stderr are terminals, outside CI and workers.
    Terminal,
    /// Use for JSON output, editor integrations, and other unattended contexts.
    Never,
}

/// The saved decision, independent of temporary process restrictions.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum OptInDecision {
    /// No decision has been recorded yet.
    Undecided,
    /// The user explicitly granted opt-in permission.
    Granted,
    /// The user explicitly declined or withdrew opt-in permission.
    Declined,
}

impl From<Option<bool>> for OptInDecision {
    fn from(value: Option<bool>) -> Self {
        match value {
            None => Self::Undecided,
            Some(true) => Self::Granted,
            Some(false) => Self::Declined,
        }
    }
}

/// Why opt-in usage reporting is not collecting, in reporting precedence.
///
/// [`Client`] status shows the saved decision; this explains the effective
/// state, for example a saved grant overridden by `DO_NOT_TRACK`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum UsageBlock {
    /// Authenticated deletion is queued and awaiting server confirmation.
    DeletionPending,
    /// `DO_NOT_TRACK` is set in the environment.
    DoNotTrack,
    /// `APP_TRACKING_TELEMETRY` is set to a value other than `on`.
    Environment,
    /// The host's own telemetry setting or environment variable turned reporting off.
    HostSetting,
    /// CI was detected without an isolated CI state root and `APP_TRACKING_CI=telemetry-v1`.
    CiAuthorization,
    /// Reporting was turned off with a saved `disabled` setting.
    Disabled,
    /// The saved decision is a refusal or withdrawal.
    Declined,
    /// No decision has been saved yet.
    Undecided,
    /// The grant expired after 90 days without accepted reports.
    Expired,
    /// The saved grant covers a different set of opt-in metrics and needs a new confirmation.
    ConsentOutdated,
}

/// An effective answer to an explicit permission request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PermissionOutcome {
    /// Permission was granted (either newly or from a saved decision).
    Granted,
    /// Permission was declined (either newly or from a saved refusal).
    Declined,
    /// No eligible saved answer and no dialog, or the dialog ended without one.
    Unavailable,
}

impl Client {
    /// Disable dialogs for machine-readable or unattended host modes. Saved
    /// decisions still apply. This does not change collection policy.
    pub fn with_interaction(mut self, interaction: Interaction) -> Self {
        self.interaction = interaction;
        self
    }

    /// Explain the tool's purpose, ask yes/no, and persist the answer once.
    ///
    /// Reuses both saved grants and refusals without asking again.
    /// `record` and `download` never ask.
    /// No dialog opens in CI, a worker, or without terminal stdin and stderr.
    /// An empty submitted answer declines; EOF leaves the decision unchanged.
    /// Use `Interaction::Never` for tool-specific JSON/agent output modes.
    pub fn request_opt_in(&self, message: &str) -> Result<PermissionOutcome, Error> {
        self.request_in_terminal(message, false)
    }

    /// Ask from an explicit settings action. A saved refusal or disabled
    /// setting can be reconsidered with a fresh affirmative terminal answer.
    /// Pending deletion, current vetoes, and unattended modes still block the
    /// dialog. An existing effective grant is reused.
    pub fn request_opt_in_in_settings(&self, message: &str) -> Result<PermissionOutcome, Error> {
        self.request_in_terminal(message, true)
    }

    fn request_in_terminal(
        &self,
        message: &str,
        reconsider: bool,
    ) -> Result<PermissionOutcome, Error> {
        let interactive = self.interaction == Interaction::Terminal
            && !self.policy.ci
            && std::io::stdin().is_terminal()
            && std::io::stderr().is_terminal();
        self.request_with_mode(message, interactive, reconsider, |prompt| {
            ask(
                &mut std::io::stdin().lock(),
                &mut std::io::stderr().lock(),
                prompt,
            )
        })
    }

    /// Offer optional reporting now or on eligible calls after successive delays.
    /// Deferrals wait 1, 3, 7, 14, 30, and 90 days, then repeat the schedule.
    ///
    /// Reuses existing grants and refusals. A blank answer chooses "later";
    /// "never" permanently declines further reminders. Because "no" could mean
    /// either "later" or "never", the dialog asks again instead of guessing. Only a later
    /// eligible host call can show a due reminder; no timer or network is used.
    /// Minimal local prompt timing is saved before display, including on EOF.
    /// CI, workers, nonterminals, and `Interaction::Never` never open a dialog.
    pub fn request_opt_in_reminder(&self, message: &str) -> Result<PermissionOutcome, Error> {
        let interactive = self.interaction == Interaction::Terminal
            && !self.policy.ci
            && std::io::stdin().is_terminal()
            && std::io::stderr().is_terminal();
        self.request_reminder_with(message, interactive, super::now()?, |prompt| {
            ask_reminder(
                &mut std::io::stdin().lock(),
                &mut std::io::stderr().lock(),
                prompt,
            )
        })
    }

    fn request_reminder_with(
        &self,
        message: &str,
        interactive: bool,
        at: u64,
        answer: impl FnOnce(&str) -> Result<Option<ReminderAnswer>, Error>,
    ) -> Result<PermissionOutcome, Error> {
        validate_message(message)?;
        if self.veto()
            || self.is_background_worker()
            || !self
                .metrics
                .values()
                .any(|m| m.collection == Collection::OptIn)
        {
            return Ok(PermissionOutcome::Unavailable);
        }
        {
            let store = Store::open(self, false)?;
            if let Some(store) = &store
                && let Some(outcome) = self.permission(&store.state)
            {
                return Ok(outcome);
            }
        }
        if !interactive || self.interaction == Interaction::Never || self.policy.ci {
            return Ok(PermissionOutcome::Unavailable);
        }
        let delay_days = {
            let mut store = Store::open(self, true)?.ok_or(Error::State)?;
            if let Some(outcome) = self.permission(&store.state) {
                return Ok(outcome);
            }
            let last = store.state.last_permission_prompt_at;
            let previous = store
                .permission_reminder()?
                .filter(|reminder| last.is_none_or(|last| reminder.at >= last))
                .or_else(|| {
                    last.map(|at| super::state::PermissionReminder {
                        at,
                        step: LEGACY_REMINDER_STEP,
                    })
                });
            let step = if let Some(previous) = previous {
                let delay = REMINDER_DELAYS.get(previous.step).ok_or(Error::State)?;
                if at.saturating_sub(previous.at) < delay * DAY_MS {
                    return Ok(PermissionOutcome::Unavailable);
                }
                (previous.step + 1) % REMINDER_DELAYS.len()
            } else {
                0
            };
            // Save the claim before display. The separate file keeps older
            // clients able to read choices and lets a newer claim survive an
            // interruption before saving the legacy timestamp.
            store.save_permission_reminder(super::state::PermissionReminder { at, step })?;
            store.state.last_permission_prompt_at = Some(at);
            store.save()?;
            REMINDER_DELAYS[step]
        };
        // Reuse the ordinary grant/refusal race handling and scope checks.
        self.request_with(message, interactive, |_| {
            Ok(match answer(&self.reminder_message(message, delay_days))? {
                Some(ReminderAnswer::Allow) => Some(true),
                Some(ReminderAnswer::Never) => Some(false),
                Some(ReminderAnswer::Later) | None => None,
            })
        })
    }

    pub(super) fn is_background_worker(&self) -> bool {
        std::env::args_os().nth(1).is_some_and(|argument| {
            argument == super::BACKGROUND_WORKER_ARGUMENT
                || argument == crate::telemetry::BACKGROUND_WORKER_ARGUMENT
                || argument == super::cli::UPDATE_WORKER_ARGUMENT
        })
    }

    fn permission(&self, state: &State) -> Option<PermissionOutcome> {
        if state.disabled || state.deleting {
            return Some(PermissionOutcome::Unavailable);
        }
        match state.opt_in {
            Some(false) => Some(PermissionOutcome::Declined),
            Some(true) if state.opt_in_scope.as_ref() != Some(&self.opt_in_scope) => None,
            Some(true) => Some(if self.allowed(state, Collection::OptIn) {
                PermissionOutcome::Granted
            } else {
                PermissionOutcome::Unavailable
            }),
            None => None,
        }
    }

    fn request_with(
        &self,
        message: &str,
        interactive: bool,
        answer: impl FnOnce(&str) -> Result<Option<bool>, Error>,
    ) -> Result<PermissionOutcome, Error> {
        self.request_with_mode(message, interactive, false, answer)
    }

    fn request_with_mode(
        &self,
        message: &str,
        interactive: bool,
        reconsider: bool,
        answer: impl FnOnce(&str) -> Result<Option<bool>, Error>,
    ) -> Result<PermissionOutcome, Error> {
        validate_message(message)?;
        if self.veto()
            || self.is_background_worker()
            || !self
                .metrics
                .values()
                .any(|m| m.collection == Collection::OptIn)
        {
            return Ok(PermissionOutcome::Unavailable);
        }
        let generation = {
            let store = Store::open(self, false)?;
            if let Some(store) = &store
                && !(reconsider
                    && !store.state.deleting
                    && (store.state.disabled || store.state.opt_in == Some(false)))
                && let Some(outcome) = self.permission(&store.state)
            {
                return Ok(outcome);
            }
            store.map_or(0, |s| s.state.generation)
        }; // Never keep a state or network lock while waiting for a person.
        if !interactive || self.interaction == Interaction::Never || self.policy.ci {
            return Ok(PermissionOutcome::Unavailable);
        }
        let Some(enabled) = answer(&self.permission_message(message))? else {
            return Ok(PermissionOutcome::Unavailable);
        };
        let mut store = Store::open(self, true)?.ok_or(Error::State)?;
        let _network = store.network_guard()?;
        if reconsider {
            if store.state.deleting || (enabled && store.state.generation != generation) {
                return Ok(PermissionOutcome::Unavailable);
            }
            self.save_settings_choice(&mut store, enabled)?;
            return Ok(if enabled {
                PermissionOutcome::Granted
            } else {
                PermissionOutcome::Declined
            });
        }
        // Refusal wins in either completion order when two dialogs race.
        if !enabled && !store.state.disabled && !store.state.deleting {
            self.save_choice(&mut store, false)?;
            return Ok(PermissionOutcome::Declined);
        }
        // An affirmative answer cannot overwrite a concurrent settings change.
        if let Some(outcome) = self.permission(&store.state) {
            return Ok(outcome);
        }
        if store.state.generation != generation {
            return Ok(PermissionOutcome::Unavailable);
        }
        self.save_choice(&mut store, enabled)?;
        Ok(if enabled {
            PermissionOutcome::Granted
        } else {
            PermissionOutcome::Declined
        })
    }

    fn permission_message(&self, reason: &str) -> String {
        let mut text = self.permission_disclosure(reason);
        text.push_str("Your answer is saved for this tool/profile. You can change it in the tool's settings.\n\nAllow optional usage reporting? [y/N] ");
        text
    }

    fn reminder_message(&self, reason: &str, delay_days: u64) -> String {
        let mut text = format!(
            "\nIs {} working well for you?\nYou can help shape its next improvements by sharing optional usage statistics.\n",
            self.tool
        );
        text.push_str(&self.permission_disclosure(reason));
        let unit = if delay_days == 1 { "day" } else { "days" };
        text.push_str(&format!("Your choice does not affect how you use the tool. You can change it in the tool's settings.\n\nWould you like to share optional usage statistics?\n\n  yes    Allow optional usage reporting\n  later  Ask again in {delay_days} {unit} (default)\n  never  Do not ask again\n\nYour choice [later]: "));
        text
    }

    fn permission_disclosure(&self, reason: &str) -> String {
        let metrics: Vec<_> = self
            .metrics
            .values()
            .filter(|m| m.collection == Collection::OptIn)
            .collect();
        let mut text = format!(
            "\nOptional usage reporting for {}\n\n{}\n\n",
            self.tool,
            reason.trim()
        );
        text.push_str(
            "Data: usage counts, tool version, and a random reporting ID for this tool/profile.\n",
        );
        for metric in &metrics {
            text.push_str(&format!("  {}", metric.id));
            if !metric.dimensions.is_empty() {
                text.push_str(" (categories: ");
                text.push_str(
                    &metric
                        .dimensions
                        .keys()
                        .cloned()
                        .collect::<Vec<_>>()
                        .join(", "),
                );
                text.push(')');
            }
            text.push('\n');
        }
        if metrics.iter().any(|m| m.system == SystemContext::Full) {
            text.push_str(
                "Also: OS family/version, executable architecture, CPU family/generation, and on Linux the distribution and kernel version.\n",
            );
        } else if metrics.iter().any(|m| m.system == SystemContext::Platform) {
            text.push_str("Also: OS family and executable architecture.\n");
        }
        if metrics.iter().any(|m| m.project) {
            text.push_str(
                "When supplied: SHA-256 of the normalized repository URL, which can be guessed from a known URL.\n",
            );
        }
        text
    }
}

pub(super) fn validate_message(message: &str) -> Result<(), Error> {
    if message.trim().is_empty()
        || message.len() > 4096
        || message
            .chars()
            .any(|c| c.is_control() && c != '\n' && c != '\t')
    {
        return Err(Error::Configuration);
    }
    Ok(())
}

pub(super) fn answer_line(input: &mut impl BufRead) -> Result<Option<String>, Error> {
    let mut line = Vec::new();
    let length = Read::take(input, 257)
        .read_until(b'\n', &mut line)
        .map_err(|_| Error::Interaction)?;
    if length > 256 {
        return Err(Error::Interaction);
    }
    if length == 0 || line.last() != Some(&b'\n') {
        return Ok(None);
    }
    Ok(Some(
        std::str::from_utf8(&line)
            .map_err(|_| Error::Interaction)?
            .trim()
            .to_ascii_lowercase(),
    ))
}

fn ask_reminder(
    input: &mut impl BufRead,
    output: &mut impl Write,
    prompt: &str,
) -> Result<Option<ReminderAnswer>, Error> {
    output
        .write_all(prompt.as_bytes())
        .map_err(|_| Error::Interaction)?;
    loop {
        output.flush().map_err(|_| Error::Interaction)?;
        let Some(answer) = answer_line(input)? else {
            return Ok(None);
        };
        match answer.as_str() {
            "y" | "yes" => return Ok(Some(ReminderAnswer::Allow)),
            "" | "l" | "later" => return Ok(Some(ReminderAnswer::Later)),
            // "no" is ambiguous between "later" and "never", so ask again.
            "never" => return Ok(Some(ReminderAnswer::Never)),
            _ => output
                .write_all(b"Please choose yes, later, or never: ")
                .map_err(|_| Error::Interaction)?,
        }
    }
}

/// Whether stdin and stderr are both terminals, so a dialog can be shown.
pub(super) fn terminal() -> bool {
    std::io::stdin().is_terminal() && std::io::stderr().is_terminal()
}

pub(super) fn ask(
    input: &mut impl BufRead,
    output: &mut impl Write,
    prompt: &str,
) -> Result<Option<bool>, Error> {
    output
        .write_all(prompt.as_bytes())
        .map_err(|_| Error::Interaction)?;
    loop {
        output.flush().map_err(|_| Error::Interaction)?;
        let Some(answer) = answer_line(input)? else {
            return Ok(None);
        };
        match answer.as_str() {
            "y" | "yes" => return Ok(Some(true)),
            "" | "n" | "no" => return Ok(Some(false)),
            _ => output
                .write_all(b"Please answer yes or no. [y/N] ")
                .map_err(|_| Error::Interaction)?,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn explicit_settings_reconsideration_requires_a_fresh_answer() {
        let directory = tempfile::tempdir().unwrap();
        let client = super::super::tests::client(directory.path());
        client.set_opt_in(false).unwrap();
        assert_eq!(
            client
                .request_with("Purpose", true, |_| panic!("saved refusal"))
                .unwrap(),
            PermissionOutcome::Declined
        );
        assert_eq!(
            client
                .request_with_mode("Purpose", false, true, |_| panic!("no terminal"))
                .unwrap(),
            PermissionOutcome::Unavailable
        );

        // A fresh refusal must invalidate an affirmative answer already in progress.
        let stale = client
            .request_with_mode("Purpose", true, true, |_| {
                assert_eq!(
                    client.request_with_mode("Purpose", true, true, |_| Ok(Some(false)))?,
                    PermissionOutcome::Declined
                );
                Ok(Some(true))
            })
            .unwrap();
        let withdrawn = client
            .request_with_mode("Purpose", true, true, |_| {
                client.set_opt_in(false)?;
                Ok(Some(true))
            })
            .unwrap();
        assert_eq!(withdrawn, PermissionOutcome::Unavailable);
        assert_eq!(stale, PermissionOutcome::Unavailable);
        assert_eq!(client.status().unwrap().decision, OptInDecision::Declined);

        client.set_disabled(true).unwrap();
        assert_eq!(
            client
                .request_with_mode("Purpose", true, true, |prompt| {
                    assert!(prompt.contains("Purpose"));
                    Ok(Some(true))
                })
                .unwrap(),
            PermissionOutcome::Granted
        );
        assert!(client.status().unwrap().collect_opt_in);
        assert!(!client.status().unwrap().disabled);
        client.delete().unwrap();
        assert_eq!(
            client
                .request_with_mode("Purpose", true, true, |_| panic!("pending deletion"))
                .unwrap(),
            PermissionOutcome::Unavailable
        );
    }

    #[test]
    fn reminder_deferrals_follow_the_shared_schedule_and_remain_private() {
        let directory = tempfile::tempdir().unwrap();
        let delays: Vec<u64> = serde_json::from_str(include_str!(
            "../../../../contracts/reminder-schedule.fixture.json"
        ))
        .unwrap();
        let mut at = 1_000_000;
        for days in delays {
            let client = super::super::tests::client(directory.path());
            assert_eq!(
                client
                    .request_reminder_with("Help prioritize improvements.", true, at, |text| {
                        assert!(text.contains("Data: usage counts"));
                        assert!(text.contains("never  Do not ask again"));
                        let unit = if days == 1 { "day" } else { "days" };
                        assert!(
                            text.contains(&format!("later  Ask again in {days} {unit} (default)"))
                        );
                        Ok(Some(ReminderAnswer::Later))
                    })
                    .unwrap(),
                PermissionOutcome::Unavailable
            );
            let state = Store::open(&client, false).unwrap().unwrap().state;
            assert_eq!(state.last_permission_prompt_at, Some(at));
            assert!(state.opt_in.is_none() && state.identity.is_none());
            assert!(state.open.is_empty() && state.batches.is_empty() && state.job.is_none());
            for time in [at - 1, at, at + days * DAY_MS - 1] {
                assert_eq!(
                    client
                        .request_reminder_with("Purpose", true, time, |_| panic!(
                            "cooldown must survive reconstruction and clock rollback"
                        ))
                        .unwrap(),
                    PermissionOutcome::Unavailable
                );
            }
            at += days * DAY_MS;
        }
        let client = super::super::tests::client(directory.path());
        assert_eq!(
            client
                .request_reminder_with("Purpose", true, at, |_| Ok(Some(ReminderAnswer::Allow)))
                .unwrap(),
            PermissionOutcome::Granted
        );
        assert_eq!(
            client
                .request_reminder_with("Purpose", true, at + 100 * DAY_MS, |_| panic!(
                    "an existing grant must not be requested again"
                ))
                .unwrap(),
            PermissionOutcome::Granted
        );
    }

    #[test]
    fn reminder_retains_the_legacy_cooldown_and_recovers_partial_writes() {
        let directory = tempfile::tempdir().unwrap();
        let client = super::super::tests::client(directory.path());
        let at = 1_000_000;
        {
            let mut store = Store::open(&client, true).unwrap().unwrap();
            store.state.last_permission_prompt_at = Some(at);
            store.save().unwrap();
        }
        let due = at + 14 * DAY_MS;
        assert_eq!(
            client
                .request_reminder_with("Purpose", true, due - 1, |_| panic!("legacy cooldown"))
                .unwrap(),
            PermissionOutcome::Unavailable
        );
        assert_eq!(
            client
                .request_reminder_with("Purpose", true, due, |text| {
                    assert!(text.contains("Ask again in 30 days"));
                    Ok(Some(ReminderAnswer::Later))
                })
                .unwrap(),
            PermissionOutcome::Unavailable
        );

        // Simulate a crash after the next claim is saved but before the legacy timestamp.
        let interrupted_at = due + 30 * DAY_MS;
        {
            let store = Store::open(&client, false).unwrap().unwrap();
            store
                .save_permission_reminder(super::super::state::PermissionReminder {
                    at: interrupted_at,
                    step: 5,
                })
                .unwrap();
        }
        assert_eq!(
            client
                .request_reminder_with("Purpose", true, interrupted_at + 89 * DAY_MS, |_| {
                    panic!("newer claim should survive the crash")
                })
                .unwrap(),
            PermissionOutcome::Unavailable
        );
        assert_eq!(
            client
                .request_reminder_with("Purpose", true, interrupted_at + 90 * DAY_MS, |text| {
                    assert!(text.contains("Ask again in 1 day (default)"));
                    Ok(Some(ReminderAnswer::Later))
                })
                .unwrap(),
            PermissionOutcome::Unavailable
        );
    }

    #[test]
    fn reminders_preserve_explicit_refusals_settings_and_withdrawals() {
        for existing in [false, true] {
            let directory = tempfile::tempdir().unwrap();
            let client = super::super::tests::client(directory.path());
            if existing {
                client.set_opt_in(false).unwrap();
            }
            assert_eq!(
                client
                    .request_reminder_with("Purpose", true, 1_000_000, |_| {
                        assert!(!existing);
                        Ok(Some(ReminderAnswer::Never))
                    })
                    .unwrap(),
                PermissionOutcome::Declined
            );
            assert_eq!(
                client
                    .request_reminder_with("Purpose", true, 100 * DAY_MS, |_| panic!(
                        "a refusal must not expire"
                    ))
                    .unwrap(),
                PermissionOutcome::Declined
            );
        }
        let directory = tempfile::tempdir().unwrap();
        let client = super::super::tests::client(directory.path());
        client.set_opt_in(true).unwrap();
        client.set_opt_in(false).unwrap();
        assert_eq!(
            client
                .request_reminder_with("Purpose", true, 100 * DAY_MS, |_| panic!(
                    "withdrawal must not trigger reminders"
                ))
                .unwrap(),
            PermissionOutcome::Declined
        );
    }

    #[test]
    fn reminder_claim_handles_abandoned_dialogs_and_concurrent_invocations() {
        for failure in [false, true] {
            let directory = tempfile::tempdir().unwrap();
            let client = super::super::tests::client(directory.path());
            let result = client.request_reminder_with("Purpose", true, 1_000_000, |_| {
                assert_eq!(
                    client
                        .request_reminder_with("Purpose", true, 1_000_000, |_| panic!(
                            "concurrent dialog"
                        ))
                        .unwrap(),
                    PermissionOutcome::Unavailable
                );
                if failure {
                    Err(Error::Interaction)
                } else {
                    Ok(None)
                }
            });
            if failure {
                assert!(matches!(result, Err(Error::Interaction)));
            } else {
                assert_eq!(result.unwrap(), PermissionOutcome::Unavailable);
            }
            assert_eq!(client.status().unwrap().decision, OptInDecision::Undecided);
            assert_eq!(
                client
                    .request_reminder_with("Purpose", true, 1_000_001, |_| panic!(
                        "an interrupted dialog must respect the cooldown"
                    ))
                    .unwrap(),
                PermissionOutcome::Unavailable
            );
        }
        let directory = tempfile::tempdir().unwrap();
        let client = super::super::tests::client(directory.path());
        assert_eq!(
            client
                .request_reminder_with("Purpose", true, 1_000_000, |_| {
                    client.set_opt_in(false)?;
                    Ok(Some(ReminderAnswer::Allow))
                })
                .unwrap(),
            PermissionOutcome::Declined
        );
    }

    #[test]
    fn unattended_reminders_create_no_timing_state() {
        let directory = tempfile::tempdir().unwrap();
        let client = super::super::tests::client(directory.path());
        assert_eq!(
            client
                .request_reminder_with("Purpose", false, 1_000_000, |_| panic!("nonterminal"))
                .unwrap(),
            PermissionOutcome::Unavailable
        );
        let client = client.with_interaction(Interaction::Never);
        assert_eq!(
            client
                .request_reminder_with("Purpose", true, 1_000_000, |_| panic!("unattended"))
                .unwrap(),
            PermissionOutcome::Unavailable
        );
        let client =
            client
                .with_interaction(Interaction::Terminal)
                .with_policy(crate::telemetry::Policy {
                    ci: true,
                    isolated_ci_state: true,
                    ci_revision: Some("telemetry-v1".into()),
                    ..Default::default()
                });
        assert_eq!(
            client
                .request_reminder_with("Purpose", true, 1_000_000, |_| panic!(
                    "even authorized CI never prompts"
                ))
                .unwrap(),
            PermissionOutcome::Unavailable
        );
        assert!(!client.directory.exists());
    }

    #[test]
    fn reminder_answers_never_infer_a_grant_from_satisfaction_or_empty_input() {
        for (input, expected) in [
            ("\n", Some(ReminderAnswer::Later)),
            ("later\n", Some(ReminderAnswer::Later)),
            ("yes\n", Some(ReminderAnswer::Allow)),
            // "no" is ambiguous, so the dialog asks again instead of choosing.
            ("no\n", None),
            ("n\nlater\n", Some(ReminderAnswer::Later)),
            ("no\nnever\n", Some(ReminderAnswer::Never)),
            ("never\n", Some(ReminderAnswer::Never)),
            ("", None),
            ("yes", None),
        ] {
            assert_eq!(
                ask_reminder(&mut Cursor::new(input), &mut Vec::new(), "prompt").unwrap(),
                expected
            );
        }
        let mut output = Vec::new();
        assert_eq!(
            ask_reminder(&mut Cursor::new("private\nlater\n"), &mut output, "prompt").unwrap(),
            Some(ReminderAnswer::Later)
        );
        assert!(!String::from_utf8(output).unwrap().contains("private"));
        assert!(matches!(
            ask_reminder(&mut Cursor::new(vec![b'x'; 257]), &mut Vec::new(), "prompt"),
            Err(Error::Interaction)
        ));
    }

    #[test]
    fn terminal_answers_are_explicit_bounded_and_do_not_echo_input() {
        for (input, expected) in [
            ("YES\n", Some(true)),
            (" n \r\n", Some(false)),
            ("\n", Some(false)),
            ("", None),
            ("y", None),
            ("secret\nyes\n", Some(true)),
        ] {
            let mut output = Vec::new();
            assert_eq!(
                ask(&mut Cursor::new(input), &mut output, "prompt ").unwrap(),
                expected
            );
            assert!(!String::from_utf8(output).unwrap().contains("secret"));
        }
        assert!(matches!(
            ask(&mut Cursor::new(vec![b'x'; 257]), &mut Vec::new(), ""),
            Err(Error::Interaction)
        ));
    }

    #[test]
    fn prompt_and_decision_are_owned_by_the_library_and_reused() {
        for enabled in [true, false] {
            let directory = tempfile::tempdir().unwrap();
            let client = super::super::tests::client(directory.path());
            assert_eq!(client.status().unwrap().decision, OptInDecision::Undecided);
            let outcome = client
                .request_with("Help improve this tool.", true, |prompt| {
                    assert!(prompt.contains("Help improve this tool."));
                    assert!(prompt.contains("rich (categories: format)"));
                    assert!(prompt.contains("CPU family/generation"));
                    assert!(!prompt.contains("basic"));
                    assert!(!client.directory.exists());
                    Ok(Some(enabled))
                })
                .unwrap();
            assert_eq!(
                outcome,
                if enabled {
                    PermissionOutcome::Granted
                } else {
                    PermissionOutcome::Declined
                }
            );
            let client = super::super::tests::client(directory.path());
            assert_eq!(
                client
                    .request_with("Purpose", false, |_| panic!("saved answer must not ask"))
                    .unwrap(),
                outcome
            );
            assert_eq!(
                client.status().unwrap().decision,
                if enabled {
                    OptInDecision::Granted
                } else {
                    OptInDecision::Declined
                }
            );
        }
    }

    #[test]
    fn a_saved_grant_does_not_silently_cover_expanded_metric_scope() {
        let directory = tempfile::tempdir().unwrap();
        let original = super::super::tests::client(directory.path());
        original.set_opt_in(true).unwrap();
        original
            .record("rich", super::super::tests::values)
            .unwrap();
        let expanded = Client::new(
            "https://tracking.example",
            directory.path(),
            "fixture",
            "2.1.0",
            [super::super::Metric::counter("extra", Collection::OptIn).unwrap()],
        )
        .unwrap();
        assert!(!expanded.status().unwrap().collect_opt_in);
        assert_eq!(
            expanded
                .record("extra", || panic!("new scope not granted"))
                .unwrap(),
            super::super::Recorded::Suppressed
        );
        assert_eq!(
            expanded
                .request_with("New purpose", false, |_| panic!("unattended"))
                .unwrap(),
            PermissionOutcome::Unavailable
        );
        assert_eq!(
            expanded
                .request_with("New purpose", true, |prompt| {
                    assert!(prompt.contains("extra"));
                    Ok(Some(true))
                })
                .unwrap(),
            PermissionOutcome::Granted
        );
        assert!(expanded.status().unwrap().collect_opt_in);
    }

    #[test]
    fn unavailable_does_not_manufacture_a_refusal_or_create_state() {
        let directory = tempfile::tempdir().unwrap();
        let client = super::super::tests::client(directory.path());
        assert_eq!(
            client
                .request_with("Purpose", false, |_| panic!("no dialog"))
                .unwrap(),
            PermissionOutcome::Unavailable
        );
        assert_eq!(
            client.request_with("Purpose", true, |_| Ok(None)).unwrap(),
            PermissionOutcome::Unavailable
        );
        assert!(!client.directory.exists());
        assert_eq!(client.status().unwrap().decision, OptInDecision::Undecided);
        for message in ["", " \n", "reason\u{1b}[31m"] {
            assert!(matches!(
                client.request_with(message, true, |_| panic!("invalid message")),
                Err(Error::Configuration)
            ));
        }
    }

    #[test]
    fn prompt_holds_no_locks_and_a_concurrent_refusal_wins() {
        for (concurrent, answer) in [(false, true), (true, false)] {
            let directory = tempfile::tempdir().unwrap();
            let client = super::super::tests::client(directory.path());
            assert_eq!(
                client
                    .request_with("Purpose", true, |_| {
                        client.set_opt_in(concurrent)?;
                        Ok(Some(answer))
                    })
                    .unwrap(),
                PermissionOutcome::Declined
            );
            assert!(!client.status().unwrap().opt_in);
        }
    }

    #[test]
    fn machine_modes_and_process_restrictions_never_open_a_dialog() {
        let directory = tempfile::tempdir().unwrap();
        let client =
            super::super::tests::client(directory.path()).with_interaction(Interaction::Never);
        assert_eq!(
            client
                .request_with("Purpose", true, |_| panic!("no dialog"))
                .unwrap(),
            PermissionOutcome::Unavailable
        );
        client.set_opt_in(true).unwrap();
        assert_eq!(
            client.request_opt_in("Purpose").unwrap(),
            PermissionOutcome::Granted
        );
        let client = client.with_policy(crate::telemetry::Policy {
            do_not_track: true,
            ..Default::default()
        });
        assert_eq!(
            client
                .request_with("Purpose", true, |_| panic!("no dialog"))
                .unwrap(),
            PermissionOutcome::Unavailable
        );
        let directory = tempfile::tempdir().unwrap();
        let client =
            super::super::tests::client(directory.path()).with_policy(crate::telemetry::Policy {
                ci: true,
                ..Default::default()
            });
        assert_eq!(
            client
                .request_with("Purpose", true, |_| panic!("no dialog"))
                .unwrap(),
            PermissionOutcome::Unavailable
        );
    }
}

#[cfg(test)]
mod expiry_tests {
    use super::*;
    #[test]
    fn active_grants_do_not_expire_on_a_calendar_schedule() {
        let directory = tempfile::tempdir().unwrap();
        let client = super::super::tests::client(directory.path());
        client.set_opt_in(true).unwrap();
        {
            let mut store = Store::open(&client, false).unwrap().unwrap();
            let identity = store.state.identity.as_mut().unwrap();
            identity.consented_at = super::super::now().unwrap() - 91 * 86_400_000;
            identity.last_accepted_at = super::super::now().unwrap();
            store.save().unwrap();
        }
        assert_eq!(
            client.request_opt_in("Purpose").unwrap(),
            PermissionOutcome::Granted
        );
        {
            let mut store = Store::open(&client, false).unwrap().unwrap();
            let identity = store.state.identity.as_mut().unwrap();
            identity.last_accepted_at = identity.consented_at;
            store.save().unwrap();
        }
        assert_eq!(
            client
                .request_with("Purpose", true, |_| panic!("must not silently renew"))
                .unwrap(),
            PermissionOutcome::Unavailable
        );
        assert!(matches!(
            client.set_opt_in(true),
            Err(Error::PreviousIdentity)
        ));
    }

    #[test]
    fn shared_consent_prompt_contract_fixtures() {
        let contract: serde_json::Value =
            serde_json::from_str(include_str!("../../fixtures/consent-prompts.json")).unwrap();
        let reprompt_yes_no = contract["reprompt_yes_no"].as_str().unwrap();
        let reprompt_reminder = contract["reprompt_reminder"].as_str().unwrap();
        let dir = tempfile::tempdir().unwrap();
        for case in contract["prompts"].as_array().unwrap() {
            let kind = case["kind"].as_str().unwrap();
            let tool = case["tool"].as_str().unwrap();
            let reason = case["reason"].as_str().unwrap();
            let c = Client::registered("https://example.test", dir.path(), tool, "1.0.0").unwrap();
            match kind {
                "usage" => {
                    assert_eq!(
                        c.permission_message(reason),
                        case["expected"].as_str().unwrap(),
                        "{case}"
                    );
                }
                "reminder" => {
                    let delay = case["delay_days"].as_u64().unwrap();
                    assert_eq!(
                        c.reminder_message(reason, delay),
                        case["expected"].as_str().unwrap(),
                        "{case}"
                    );
                }
                "history" => {
                    let text = format!(
                        "\nOptional monthly summaries for {}\n\n{}\n\n{}\n\nAllow monthly summaries? [y/N] ",
                        tool,
                        reason.trim(),
                        super::super::history::HISTORY_NOTICE
                    );
                    assert!(text.starts_with(case["expected_prefix"].as_str().unwrap()));
                    assert!(text.ends_with(case["expected_suffix"].as_str().unwrap()));
                }
                "public_usage" => {
                    let text = format!(
                        "\nOptional public usage totals for {}\n\n{}\n\n{}\n\nAllow public usage totals? [y/N] ",
                        tool,
                        reason.trim(),
                        super::super::public_usage::PUBLIC_USAGE_NOTICE
                    );
                    assert!(text.starts_with(case["expected_prefix"].as_str().unwrap()));
                    assert!(text.ends_with(case["expected_suffix"].as_str().unwrap()));
                }
                "profile" => {
                    let text = format!(
                        "\nOptional cross-tool profile linking for {}\n\n{}\n\n{}\n\nAllow profile linking? [y/N] ",
                        tool,
                        reason.trim(),
                        super::super::profile::PROFILE_NOTICE
                    );
                    assert!(text.starts_with(case["expected_prefix"].as_str().unwrap()));
                    assert!(text.ends_with(case["expected_suffix"].as_str().unwrap()));
                }
                other => panic!("unexpected prompt kind: {other}"),
            }
        }
        for case in contract["answer_cases"].as_array().unwrap() {
            let mode = case["mode"].as_str().unwrap();
            let input = case["input"].as_str().unwrap();
            let expected = case["outcome"].as_str().unwrap();
            let reprompts = case["reprompts"].as_u64().unwrap() as usize;
            let mut cursor = std::io::Cursor::new(input.as_bytes());
            let mut output = Vec::new();
            let actual = match mode {
                "yes_no" => match ask(&mut cursor, &mut output, "PROMPT: ").unwrap() {
                    Some(true) => "yes",
                    Some(false) => "no",
                    None => "eof",
                },
                "reminder" => match ask_reminder(&mut cursor, &mut output, "PROMPT: ").unwrap() {
                    Some(ReminderAnswer::Allow) => "yes",
                    Some(ReminderAnswer::Never) => "no",
                    Some(ReminderAnswer::Later) => "later",
                    None => "eof",
                },
                other => panic!("unexpected mode: {other}"),
            };
            assert_eq!(actual, expected, "{case}");
            let rendered = String::from_utf8(output).unwrap();
            let needle = if mode == "yes_no" {
                reprompt_yes_no
            } else {
                reprompt_reminder
            };
            assert_eq!(rendered.matches(needle).count(), reprompts, "{case}");
        }
    }
}
