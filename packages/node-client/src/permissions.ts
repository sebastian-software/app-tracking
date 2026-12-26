import online from "../../../contracts/online-services.json" with { type: "json" };
import type { OnlineServices } from "./types.ts";
import notice from "../../../contracts/hosted-reporting-notice.json" with { type: "json" };
import { TrackingError } from "./types.ts";

interface PromptMetricDefinition {
  collection: string;
  dimensions: Record<string, readonly string[]>;
  system: string;
  project?: boolean;
}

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

/** Current consent revision identifier for 24-month monthly summary retention. */
export const HISTORY_CONSENT_REVISION = "monthly-history-v1";
/** Standard privacy disclosure for optional 24-month monthly summary retention. */
export const HISTORY_NOTICE =
  "Sebastian Software GmbH uses monthly summaries to understand usage trends and plan product maintenance. Detailed reports remain limited to 90 days. With this separate permission, screened monthly counts and monthly installation/project totals may be retained for 24 months after the month ends. These are not counts of people or a guarantee of anonymity. Only reports from the UTC date after acknowledgement are eligible. This choice does not authorize public release or cross-tool profile linking. You can withdraw this permission separately in the tool's settings. Acknowledged withdrawal invalidates affected monthly summaries; offline changes remain pending. Declining does not limit the tool or update checks. Privacy and rights: https://app-tracking.sebastian-software.com/privacy#tool-usage-history (contact: info@sebastian-software.de).";
/** Current consent revision identifier for public monthly usage totals. */
export const PUBLIC_USAGE_CONSENT_REVISION = "public-usage-v1";
/** Standard privacy disclosure for optional public monthly usage totals. */
export const PUBLIC_USAGE_NOTICE =
  "Sebastian Software GmbH would like to publish monthly usage totals so that users can understand adoption of our tools. This separate choice requires monthly-history permission. Only future reports from the UTC date after acknowledgement can contribute. Published figures contain month, tool, reporting stream, metric, local/CI context, and counts rounded down to tens, for up to 24 months after month end. They contain no installation/profile/repository identifiers, unique counts, or command/version/system breakdowns. Each published group needs at least 20 installations and 20 known repositories; no installation or repository may contribute more than 10 percent. These checks reduce disclosure risks but do not guarantee anonymity or prevent someone combining figures with other knowledge. Anyone can download and copy public figures, including through oss-metrics. You can withdraw this permission separately: after acknowledgement we remove affected published summaries, but cannot recall copies held by others. Offline withdrawal remains pending. Declining does not limit the tool, update checks, ordinary reporting, or internal monthly summaries. Privacy and rights: https://app-tracking.sebastian-software.com/privacy#tool-usage-public (contact: info@sebastian-software.de).";

/** Current consent revision identifier for local cross-tool profile linking. */
export const PROFILE_CONSENT_REVISION = "profile-linking-v1";
/** Standard privacy disclosure for optional local cross-tool profile linking. */
export const PROFILE_NOTICE =
  "Sebastian Software GmbH uses optional profile linking to understand which of our tools are used together and plan product improvements. A random identifier in your private local profile can link future opt-in reports from participating tools, each requiring its own permission. It is not a verified person or physical machine; copied profile files represent the same profile. Tool credentials stay separate. Linking starts from the UTC date after acknowledgement, is local-use only, and does not grant longer retention or public release. Detailed usage remains limited to 90 days. You can unlink this tool or reset the shared profile for all tools. Reset removes links, not the tools' independent usage reports. Offline changes remain pending until acknowledged. Active profile metadata lasts while active links remain; inactive/reset metadata expires after 90 days, with physical cleanup within another 24 hours. Declining does not limit the tool or update checks. Privacy and rights: https://app-tracking.sebastian-software.com/privacy#tool-usage-profiles (contact: info@sebastian-software.de).";

function usageDisclosure(
  tool: string,
  reason: string,
  metrics: Record<string, PromptMetricDefinition>,
): string {
  const optInMetrics = Object.entries(metrics)
    .filter(([, def]) => def.collection === "opt_in")
    .sort(([a], [b]) => a.localeCompare(b));
  let text = `\nOptional usage reporting for ${tool}\n\n${reason.trim()}\n\nData: usage counts, tool version, and a random reporting ID for this tool/profile.\n`;
  for (const [id, def] of optInMetrics) {
    const dims = Object.keys(def.dimensions).sort((a, b) => a.localeCompare(b));
    text += dims.length ? `  ${id} (categories: ${dims.join(", ")})\n` : `  ${id}\n`;
  }
  if (optInMetrics.some(([, def]) => def.system === "full")) {
    text +=
      "Also: OS family/version, executable architecture, CPU family/generation, and on Linux the distribution and kernel version.\n";
  } else if (optInMetrics.some(([, def]) => def.system === "platform")) {
    text += "Also: OS family and executable architecture.\n";
  }
  if (optInMetrics.some(([, def]) => def.project)) {
    text +=
      "When supplied: SHA-256 of the normalized repository URL, which can be guessed from a known URL.\n";
  }
  return text;
}

/** @internal */
export function formatUsageReportingPrompt(
  tool: string,
  reason: string,
  metrics: Record<string, PromptMetricDefinition>,
  reminderDays?: number,
): string {
  const disclosure = usageDisclosure(tool, reason, metrics);
  if (reminderDays === undefined) {
    return `${disclosure}Your answer is saved for this tool/profile. You can change it in the tool's settings.\n\nAllow optional usage reporting? [y/N] `;
  }
  const unit = reminderDays === 1 ? "day" : "days";
  return `\nIs ${tool} working well for you?\nYou can help shape its next improvements by sharing optional usage statistics.\n${disclosure}Your choice does not affect how you use the tool. You can change it in the tool's settings.\n\nWould you like to share optional usage statistics?\n\n  yes    Allow optional usage reporting\n  later  Ask again in ${reminderDays} ${unit} (default)\n  never  Do not ask again\n\nYour choice [later]: `;
}

/** @internal */
export function formatAdditionalPrompt(
  kind: "history" | "publicUsage" | "profile",
  tool: string,
  reason: string,
): string {
  if (kind === "history") {
    return `\nOptional monthly summaries for ${tool}\n\n${reason.trim()}\n\n${HISTORY_NOTICE}\n\nAllow monthly summaries? [y/N] `;
  }
  if (kind === "publicUsage") {
    return `\nOptional public usage totals for ${tool}\n\n${reason.trim()}\n\n${PUBLIC_USAGE_NOTICE}\n\nAllow public usage totals? [y/N] `;
  }
  return `\nOptional cross-tool profile linking for ${tool}\n\n${reason.trim()}\n\n${PROFILE_NOTICE}\n\nAllow profile linking? [y/N] `;
}

interface PromptInput {
  on(event: "data", listener: (chunk: Uint8Array | string) => void): unknown;
  off(event: "data", listener: (chunk: Uint8Array | string) => void): unknown;
  once(event: "end", listener: () => void): unknown;
  off(event: "end", listener: () => void): unknown;
  resume(): unknown;
  pause(): unknown;
}

interface PromptOutput {
  write(chunk: string): unknown;
}

/** @internal */
export function promptTerminalAnswer(
  prompt: string,
  mode: "yes_no" | "reminder",
  input: PromptInput = process.stdin,
  output: PromptOutput = process.stderr,
): Promise<boolean | undefined> {
  return readAnswers<boolean>(prompt, input, output, (value, finish) => {
    if (value === "y" || value === "yes") return finish(true);
    if (mode === "reminder") {
      if (value === "never") return finish(false);
      if (value === "" || value === "l" || value === "later") return finish(undefined);
      output.write("Please choose yes, later, or never: ");
    } else {
      if (value === "" || value === "n" || value === "no") return finish(false);
      output.write("Please answer yes or no. [y/N] ");
    }
  });
}

type Answer = OnlineServices & { reports: boolean };

/** @internal Resolve once, after a complete answer. A partial customization grants nothing. */
export function promptOnlineServices(
  tool: string,
  purpose: string,
  command: string,
): Promise<Answer | undefined> {
  const values = { tool, command: command.trim(), purpose: purpose.trim() };
  const prompt = online.prompt.replace(
    /\{(tool|purpose|command)\}/g,
    (_, key: keyof typeof values) => values[key],
  );
  const result: Answer = {
    updates: false,
    downloads: false,
    statistics: false,
    repositoryDevice: false,
    reports: false,
  };
  const questions: Record<keyof Answer, string> = {
    updates: online.updates,
    downloads: online.downloads,
    statistics: online.statistics,
    repositoryDevice: online.pair,
    reports: online.reports,
  };
  let step: keyof Answer | undefined;
  return readAnswers<Answer>(prompt, process.stdin, process.stderr, (value, finish) => {
    const yes = value === "y" || value === "yes";
    const no = value === "" || value === "n" || value === "no";
    if (!step) {
      if (yes)
        return finish({
          updates: true,
          downloads: true,
          statistics: true,
          repositoryDevice: true,
          reports: true,
        });
      if (no) return finish(result);
      if (value !== "c" && value !== "customize") {
        process.stderr.write(online.retry);
        return;
      }
      step = "updates";
    } else {
      if (!yes && !no) {
        process.stderr.write("Please answer yes or no. [y/N] ");
        return;
      }
      result[step] = yes;
      switch (step) {
        case "updates":
          step = "downloads";
          break;
        case "downloads":
          step = result.updates ? "statistics" : "reports";
          break;
        case "statistics":
          step = yes ? "repositoryDevice" : "reports";
          break;
        case "repositoryDevice":
          step = "reports";
          break;
        case "reports":
          return finish(result);
      }
    }
    process.stderr.write(questions[step]);
  });
}

function readAnswers<T>(
  prompt: string,
  input: PromptInput,
  output: PromptOutput,
  accept: (value: string, finish: (answer: T | undefined) => void) => void,
): Promise<T | undefined> {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  return new Promise<T | undefined>((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    let settled = false;
    const finish = (answer: T | undefined, invalid = false) => {
      if (settled) return;
      settled = true;
      input.off("data", onData);
      input.off("end", onEnd);
      input.pause();
      if (invalid) reject(new TrackingError("Interaction"));
      else resolve(answer);
    };
    const onEnd = () => finish(undefined);
    const onData = (chunk: Uint8Array | string) => {
      buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
      for (;;) {
        const newline = buffer.indexOf(10);
        if (newline < 0) {
          if (buffer.length > 256) finish(undefined, true);
          return;
        }
        if (newline + 1 > 256) {
          finish(undefined, true);
          return;
        }
        const line = buffer.subarray(0, newline);
        let value: string;
        try {
          value = decoder.decode(line);
        } catch {
          finish(undefined, true);
          return;
        }
        value = value.trim().toLowerCase();
        buffer = buffer.subarray(newline + 1);
        accept(value, finish);
        if (settled) return;
      }
    };
    input.on("data", onData);
    input.once("end", onEnd);
    output.write(prompt);
    input.resume();
  });
}
