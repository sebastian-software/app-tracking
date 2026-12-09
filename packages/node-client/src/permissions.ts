import notice from "../../../contracts/hosted-reporting-notice.json" with { type: "json" };

/** Disclosure for consumers of the hosted Sebastian Software service. */
export const HOSTED_REPORTING_NOTICE = notice.notice;
/** Default API origin for the hosted Sebastian Software reporting service. */
export const HOSTED_REPORTING_ORIGIN = notice.origin;
/** Reminder template containing `{command}` for the host's telemetry command prefix. */
export const HOSTED_REPORTING_REMINDER_TEMPLATE = notice.reminder_template;

/** Format the hosted opt-in reminder disclosure using the host's purpose and command prefix. */
export function hostedReportingReminderMessage(purpose: string, commandName: string): string {
  const management = HOSTED_REPORTING_REMINDER_TEMPLATE.replaceAll("{command}", commandName.trim());
  return `${purpose.trim()}\n\n${management}\n\n${HOSTED_REPORTING_NOTICE}`;
}

export const HISTORY_CONSENT_REVISION = "monthly-history-v1";
export const HISTORY_NOTICE =
  "Sebastian Software GmbH uses monthly summaries to understand usage trends and plan product maintenance. Detailed reports remain limited to 90 days. With this separate permission, screened monthly counts and monthly installation/project totals may be retained for 24 months after the month ends. These are not counts of people or a guarantee of anonymity. Only reports from the UTC date after acknowledgement are eligible. This choice does not authorize public release or cross-tool profile linking. You can withdraw this permission separately in the tool's settings. Acknowledged withdrawal invalidates affected monthly summaries; offline changes remain pending. Declining does not limit the tool or update checks. Privacy and rights: https://sebastian-software.com/privacy#tool-usage-history (contact: info@sebastian-software.de).";
export const PUBLIC_USAGE_CONSENT_REVISION = "public-usage-v1";
export const PUBLIC_USAGE_NOTICE =
  "Sebastian Software GmbH would like to publish monthly usage totals so that users can understand adoption of our tools. This separate choice requires monthly-history permission. Only future reports from the UTC date after acknowledgement can contribute. Published figures contain month, tool, reporting stream, metric, local/CI context, and counts rounded down to tens, for up to 24 months after month end. They contain no installation/profile/repository identifiers, unique counts, or command/version/system breakdowns. Each published group needs at least 20 installations and 20 known repositories; no installation or repository may contribute more than 10 percent. These checks reduce disclosure risks but do not guarantee anonymity or prevent someone combining figures with other knowledge. Anyone can download and copy public figures, including through oss-metrics. You can withdraw this permission separately: after acknowledgement we remove affected published summaries, but cannot recall copies held by others. Offline withdrawal remains pending. Declining does not limit the tool, update checks, ordinary reporting, or internal monthly summaries. Privacy and rights: https://sebastian-software.com/privacy#tool-usage-public (contact: info@sebastian-software.de).";

export const PROFILE_CONSENT_REVISION = "profile-linking-v1";
export const PROFILE_NOTICE =
  "Sebastian Software GmbH uses optional profile linking to understand which of our tools are used together and plan product improvements. A random identifier in your private local profile can link future opt-in reports from participating tools, each requiring its own permission. It is not a verified person or physical machine; copied profile files represent the same profile. Tool credentials stay separate. Linking starts from the UTC date after acknowledgement, is local-use only, and does not grant longer retention or public release. Detailed usage remains limited to 90 days. You can unlink this tool or reset the shared profile for all tools. Reset removes links, not the tools' independent usage reports. Offline changes remain pending until acknowledged. Active profile metadata lasts while active links remain; inactive/reset metadata expires after 90 days, with physical cleanup within another 24 hours. Declining does not limit the tool or update checks. Privacy and rights: https://sebastian-software.com/privacy#tool-usage-profiles (contact: info@sebastian-software.de).";
