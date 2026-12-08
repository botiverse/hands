#!/usr/bin/env node
/**
 * quiver CLI — entry point.
 *
 * Subcommands are registered via the registry module. This file only
 * handles top-level commander setup + global flags (--api, --json, --verbose).
 *
 * Auth model: the CLI stores the same signed Hands JWT as the admin SPA.
 * Two ways to "log in":
 *   - `quiver login` — prints a URL to visit in any browser; the user
 *     completes Raft OAuth there, then copies the JWT from the callback page.
 *   - `hands login --token <jwt>` — paste an existing Hands JWT.
 *
 * For CI: set `HANDS_AUTH_TOKEN` or use an app-scoped deploy token.
 *
 * Token storage: ~/.config/quiver/auth.json (or $XDG_CONFIG_HOME/quiver/auth.json).
 */

import { Command } from "commander";
import { registerAppCommands } from "./commands/apps.js";
import { registerBuildCommands } from "./commands/builds.js";
import { registerLoginCommands } from "./commands/login.js";
import { registerReleaseCommands } from "./commands/releases.js";
import { registerFeedbackCommands } from "./commands/feedback.js";
import { registerDeployTokenCommands } from "./commands/deploy_tokens.js";
import { registerTrustedPublisherCommands } from "./commands/trusted_publishers.js";
import { registerSigningCommands } from "./commands/signing.js";
import { registerOrgTokenCommands } from "./commands/org_tokens.js";
import { registerWhoamiCommand } from "./commands/whoami.js";
import { registerDeviceIdCommand } from "./commands/device_id.js";
import { registerLogsCommands } from "./commands/logs.js";
import { registerDeviceGroupCommands } from "./commands/device_groups.js";
import { registerChannelCommands } from "./commands/channels.js";
import { registerWebhookCommands } from "./commands/webhooks.js";
import { registerTestflightCommands } from "./commands/testflight.js";
import { registerAgcCommands } from "./commands/agc.js";
import { registerStoreProductsCommands } from "./commands/store_products.js";
import { registerStoreListingCommands } from "./commands/store_listing.js";
import { registerAppStoreCommands } from "./commands/app_store.js";
import { registerPlayCommands } from "./commands/play.js";
import { registerStatsCommands } from "./commands/stats.js";
import { registerQuotaCommands } from "./commands/quota.js";
import { registerApiCommand } from "./commands/api.js";
import { registerElectronCommands } from "./commands/electron.js";
import { getConfig } from "./lib/config.js";
import { redactForLog } from "./lib/redact_for_log.js";
import { clearLastError, recordLastError } from "./lib/last_error.js";
import { readEnv } from "./lib/env.js";
import { setApiBase, AgentEnvironmentError, isConnectFailure, isTransportFailure } from "./lib/api.js";
import { recordCliEvent } from "./lib/logging.js";
import { createRequire } from "node:module";
import { startUpdateCheck } from "./lib/update_check.js";
import { DeviceIdError } from "@botiverse/hands-node";
import { upstreamFromBody, upstreamLine } from "./lib/upstream.js";

// Single source of truth for the CLI version: read it from package.json at runtime so
// `--version` can never drift from the published package version. (Previously the string
// was hardcoded here and had to be bumped in lockstep with package.json by hand.)
const { version: CLI_VERSION } = createRequire(import.meta.url)(
  "../package.json",
) as { version: string };

const program = new Command();

program
  .name("hands")
  .description("Hands CLI — manage apps, builds, releases from the terminal.")
  .version(CLI_VERSION)
  .option(
    "--api <url>",
    "Hands business API URL (default: https://hands.build or $HANDS_API)",
  )
  .option("--json", "Output machine-readable JSON (suppresses human output)", false)
  .option("--verbose", "Print HTTP request details for debugging", false)
  .addHelpText(
    "after",
    `
Common recipes:
  hands whoami                                        Who am I / is my auth valid?
  hands apps create --slug <s> --name <n> --platform web
                                                       Create an app in my current org
  hands apps list                                     Apps I can access
  hands apps client-key <app>                         Read public SDK client key (admin)
  hands feedback list <app> --kind crash              Newest crash tickets
  hands feedback show <app> <ticketId>                One ticket: device context + attachments
  hands feedback download-attachment <app> <t> <a>    Pull a crash log / screenshot
  hands feedback send "<message>"                     Report a problem with Hands itself
  hands releases list <app>                           Release history
  hands channels list <app>                            Release channels
  hands channels update <app> <ch> --name <n>          Rename / reconfigure a channel (admin)
  hands channels delete <app> <ch>                     Delete a channel (admin)
  hands webhooks create <app> --url <u> --events release:new
                                                       App webhook (app admin; secret generated or --secret-stdin)
  hands builds testflight-status <app> <build>        Apple processing / beta review state
  hands testflight crashes <app> --build <n> --download
                                                       Tester-shared TestFlight crashes + .ips logs
  hands testflight feedback <app> --build <n>          TestFlight screenshot feedback
  hands testflight close <app> crash|feedback <id>    Close it on Apple's side (deletes in ASC)
  hands testflight beta-groups create <app> --name "Public Beta" --public-link
                                                       External beta group with a public TestFlight link (admin)
  hands testflight review-detail set <app> --contact-email <e> --demo-account-password-stdin
                                                       Beta App Review contact / demo account (admin)
  hands agc upload <app> <build> --package-name <n> --wait
                                                       OHOS .app → AppGallery invitation-test version
  hands agc submit <app> <submission> --group <id>    Submit it to Huawei review for a test group
  hands agc status <app> <submission>                 Huawei review / testing state (refreshed)
  hands store-products apply <app> --file products.json [--commit]
                                                       Preview or reconcile subscription products
  hands store-listing pull <app> --out listing.json   Google Play listing text as JSON
  hands store-listing push <app> --listing listing.json [--commit]
                                                       Dry-run (default) or commit listing text to Play
  hands play api <app> GET reviews                    Call Google Play Android Publisher v3 API via Hands
  hands play api <app> POST edits/<id>/tracks/production --input track.json
  hands stats [app]                                   Unified downloads, active devices & store stats
  hands app-store prepare <app> --version-name 1.17.0 --build <ascBuildId> [--commit]
                                                       Create, reuse, or rename the App Store version (dry run by default)
  hands app-store screenshots push <app> --version-name 1.17.0 --dir shots [--commit]
                                                       shots/<locale>/<display_type>/NN.png; identical sets skipped
  hands app-store localizations push <app> --version-name 1.17.0 --file listing.json [--commit]
  hands app-store submit|withdraw <app> --version-name 1.17.0 [--commit]
  hands app-store release <app> <versionId> --version-name 1.17.0 [--build <ascBuildId>] [--commit]
                                                       Release an approved version (irreversible; dry run by default)
  hands electron make-patches <app> --version-name 1.2.3 --dir release --update-feed release/latest-mac.yml
                                                       macOS update patches from the newest releases (verified)
  hands logs collect                                  Bundle local CLI logs for a bug report

Every command supports --json for scripts/agents. Full docs:
  https://hands.build/docs/cli-reference
  https://hands.build/docs/agent-cli-feedback   (crash/feedback triage guide)`,
  );

// Re-read global options after parse to wire into the API client.
// Set before each action, so a failure names the command that failed.
let runningCommand: string | undefined;

program.hook("preAction", (_rootCommand, actionCommand) => {
  const names: string[] = [];
  for (let command: Command | null = actionCommand; command && command !== program; command = command.parent) {
    names.unshift(command.name());
  }
  runningCommand = names.join(" ");
  const opts = program.opts<{ api?: string; json?: boolean; verbose?: boolean }>();
  const cfg = getConfig();
  const apiBase = opts.api ?? readEnv("API") ?? cfg.apiBase;
  if (apiBase) setApiBase(apiBase);
  if (opts.verbose) process.env.HANDS_VERBOSE = "1";
  recordCliEvent("info", "command_start", "CLI command started", {
    command: actionCommand.name(),
  });
});

program.hook("postAction", (_rootCommand, actionCommand) => {
  if (runningCommand !== "feedback send") clearLastError();
  recordCliEvent("info", "command_success", "CLI command completed", {
    command: actionCommand.name(),
  });
});

// --- Subcommand groups ---
registerLoginCommands(program);
registerWhoamiCommand(program);
registerDeviceIdCommand(program);
registerAppCommands(program);
registerBuildCommands(program);
registerReleaseCommands(program);
registerDeviceGroupCommands(program);
registerChannelCommands(program);
registerWebhookCommands(program);
registerTestflightCommands(program);
registerAgcCommands(program);
registerStoreListingCommands(program);
registerStoreProductsCommands(program);
registerAppStoreCommands(program);
registerPlayCommands(program);
registerStatsCommands(program);
registerQuotaCommands(program);
registerFeedbackCommands(program);
registerDeployTokenCommands(program);
registerTrustedPublisherCommands(program);
registerSigningCommands(program);
registerOrgTokenCommands(program);
registerLogsCommands(program);
registerElectronCommands(program);
registerApiCommand(program);

program
  .command("version")
  .description("Print Hands CLI version")
  .action(() => {
    console.log(program.version());
  });

const updateCheck = startUpdateCheck(CLI_VERSION);

program.parseAsync(process.argv).then(() => updateCheck.finish(), async (err) => {
  await updateCheck.finish();
  recordCliEvent("error", "command_error", "CLI command failed", {
    command: program.args[0] ?? "unknown",
    error_name: err instanceof Error ? err.name : "unknown",
  });
  rememberFailure(err);
    if (err instanceof AgentEnvironmentError) {
      // The environment is wrong, not the credential. Say so plainly and give the way
      // out, so this is never mistaken for an expired token.
      console.error(`Error: ${err.message}`);
      process.exit(1);
    }
  if (err instanceof Error && err.name === "QuiverApiError") {
    // Admin-native, actionable error print (mirrors the Raft CLI discipline):
    // surface the server's stable Code and Next action so an agent knows what
    // to do — request a role, or have an admin act — not just "forbidden".
    const body = (err as { body?: unknown }).body;
    const info =
      body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    console.error(`Error: ${err.message}`);
    // What Google / Apple / Huawei said, when the failure came from them.
    const said = upstreamLine(upstreamFromBody(body));
    if (said) console.error(said);
    if (typeof info.code === "string") console.error(`Code: ${info.code}`);
    if (typeof info.next_action === "string") {
      console.error(`Next action: ${info.next_action}`);
    } else if (typeof info.manage_url === "string") {
      console.error(`Next action: see ${info.manage_url}`);
    }
    // A non-JSON error body is the one case where the response did not come from our
    // Worker: every Hands error is `c.json({...})` with a code, so raw text means an
    // intermediary answered (a Cloudflare 5xx carries an HTML page). Printing a bounded,
    // redacted excerpt is the only way to tell those apart from a single CI run -- and
    // without it the body is discarded and the failure is unattributable.
    // >= 400, not >= 500: an intermediary can answer a 4xx too, and those bodies are
    // the same HTML (a Cloudflare 413 for an oversized body, a 403 for a block). Our own
    // 4xx all come from `c.json`, so they never reach here. The exception is the public
    // history routes, which do return plain text -- the CLI does not call them today, so
    // if one of them is ever wired in, narrow this rather than accept the noise.
    const status = (err as { status?: unknown }).status;
    if (typeof status === "number" && status >= 400 && typeof body === "string") {
      console.error(`Status: ${status}`);
      console.error(`Body (first 500 bytes): ${redactForLog(body).slice(0, 500)}`);
    }
    if (readEnv("VERBOSE") === "1" && err.stack) {
      console.error(err.stack);
    }
    if (typeof status === "number" && (status >= 500 || typeof body === "string")) printReportHint();
    process.exit(1);
  }
  if (err instanceof DeviceIdError) {
    console.error(`Error: ${err.message}`);
    console.error(`Code: ${err.code}`);
    process.exit(1);
  }
  console.error(err instanceof Error ? err.message : String(err));
  // Node's fetch reports every transport failure as "fetch failed"; the reason
  // (reset, timeout, DNS, TLS) is in the cause.
  const cause = err instanceof Error ? err.cause : undefined;
  if (cause instanceof Error) {
    const code = (cause as { code?: unknown }).code;
    const detail = [cause.message, typeof code === "string" && !cause.message.includes(code) ? code : ""].filter(Boolean).join(" ");
    if (detail) console.error(`Cause: ${detail}`);
  }
  // A transport failure or a crash in the CLI, not a validation error it raised on purpose.
  if (isTransportFailure(err) || isConnectFailure(err) || !(err instanceof Error) ||
    err instanceof TypeError || err instanceof RangeError || err instanceof ReferenceError) {
    printReportHint();
  }
  process.exit(1);
});

/** The subcommand names only (never arguments or option values, which can hold secrets). */
function commandPath(): string {
  return runningCommand ?? "unknown";
}

function rememberFailure(err: unknown): void {
  const command = commandPath();
  if (command === "feedback send") return;
  const apiError = err instanceof Error && err.name === "QuiverApiError"
    ? (err as Error & { status?: number; body?: unknown; requestId?: string })
    : undefined;
  const body = apiError?.body && typeof apiError.body === "object" ? (apiError.body as Record<string, unknown>) : {};
  recordLastError({
    command,
    error_name: err instanceof Error ? err.name : typeof err,
    ...(typeof apiError?.status === "number" ? { status: apiError.status } : {}),
    ...(typeof body.code === "string" ? { code: body.code } : {}),
    ...(apiError?.requestId ? { request_id: apiError.requestId } : {}),
  });
}

// For failures that look like Hands' fault (a 5xx, an intermediary's page, a crash or
// a transport error), not for a missing role, a bad argument or a missing file.
function printReportHint(): void {
  if (commandPath() === "feedback send") return;
  console.error('If this looks like a problem in Hands, report it: hands feedback send "<what you were doing>" (includes this error)');
}
