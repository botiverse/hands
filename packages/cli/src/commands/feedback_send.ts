/**
 * `hands feedback send` — report a problem with Hands itself (CLI, API, console)
 * to the Hands team. Tickets land in Hands' own `hands` app, whose new tickets
 * are posted to the team's Raft channel.
 */
import type { Command } from "commander";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { arch, platform, release } from "node:os";
import { basename } from "node:path";
import { apiRequest, getApiBase } from "../lib/api.js";
import { readEnv } from "../lib/env.js";
import { jsonRequested } from "../lib/json_output.js";
import { readRecentLastError } from "../lib/last_error.js";

export const SELF_FEEDBACK_APP = "hands";
// A public client key (the Sentry-DSN model every Hands SDK ships in its app): it
// only lets a caller submit tickets to this one app, rate limited per caller.
export const SELF_FEEDBACK_CLIENT_KEY = "qk_56f8f10bc739e05faa833a8ba4c9f338071fd2f5";
const SEND_KINDS = ["feedback", "bug"] as const;
const IDENTITY_TIMEOUT_MS = 3000;

interface MeResponse {
  deploy_token?: { name: string; app_slug: string; role: string | null };
  account?: { principal_type: "human" | "agent"; username: string | null; server_slug: string | null };
}

/**
 * Who is reporting, from the CLI's own login (a stored token, HANDS_BEARER_TOKEN or a
 * managed agent's session); omitted when not logged in, expired or offline.
 */
async function reporterIdentity(): Promise<Record<string, string> | null> {
  try {
    const me = await apiRequest<MeResponse>("/api/me", { signal: AbortSignal.timeout(IDENTITY_TIMEOUT_MS), retryOnUnauthorized: false });
    if (me.account) {
      return Object.fromEntries(Object.entries({
        principal_type: me.account.principal_type,
        username: me.account.username ?? "",
        server: me.account.server_slug ?? "",
      }).filter(([, value]) => value));
    }
    if (me.deploy_token) {
      return { principal_type: "deploy_token", deploy_token: me.deploy_token.name, app: me.deploy_token.app_slug };
    }
  } catch {
    // Reporting must still work when the login is expired or the API is down.
  }
  return null;
}

function contactLine(identity: Record<string, string> | null): string {
  if (!identity) return "";
  if (identity.principal_type === "deploy_token") return `deploy token ${identity.deploy_token} (${identity.app})`;
  const who = identity.username ?? "unknown";
  return `${who} (${identity.principal_type}${identity.server ? `, ${identity.server}` : ""})`;
}

export function registerFeedbackSendCommand(program: Command, feedback: Command): void {
  feedback
    .command("send <message...>")
    .description("Report a problem or idea about Hands itself (CLI, API, console) to the Hands team.")
    .option("--kind <kind>", "feedback | bug.", "feedback")
    .option("--attach <file...>", "Attach files such as logs or screenshots.")
    .option("--no-context", "Do not include the CLI version, platform, login identity or your last failed command.")
    .option("--json", "Output JSON.", false)
    .action(async (words: string[], opts: { kind: string; attach?: string[]; context: boolean; json?: boolean }) => {
      const message = words.join(" ").trim();
      if (!message) throw new Error("Describe what happened, e.g. hands feedback send \"releases publish returned 500\".");
      if (!(SEND_KINDS as readonly string[]).includes(opts.kind)) {
        throw new Error(`--kind must be one of: ${SEND_KINDS.join(", ")}`);
      }
      const files = await Promise.all((opts.attach ?? []).map(async (path) => ({ name: basename(path), bytes: await readFile(path) })));
      const app = readEnv("SELF_FEEDBACK_APP") ?? SELF_FEEDBACK_APP;
      const clientKey = readEnv("SELF_FEEDBACK_CLIENT_KEY") ?? SELF_FEEDBACK_CLIENT_KEY;
      const metadata: Record<string, unknown> = { version_name: program.version() ?? "unknown", source: "hands-cli" };
      let contact = "";
      if (opts.context) {
        const identity = await reporterIdentity();
        contact = contactLine(identity);
        Object.assign(metadata, {
          os: `${platform()} ${release()}`,
          arch: arch(),
          node: process.version,
          api_base: new URL(getApiBase()).origin,
          ...(identity ? { reporter: identity } : {}),
        });
        const lastError = readRecentLastError();
        if (lastError) metadata.last_error = lastError;
      }

      const form = new FormData();
      form.append("message", message);
      form.append("kind", opts.kind);
      form.append("submission_id", randomUUID());
      form.append("metadata", JSON.stringify(metadata));
      if (contact) form.append("contact", contact);
      for (const file of files) form.append("attachments", new Blob([file.bytes]), file.name);
      // The public intake route: the client key identifies the app, so no login
      // token is sent to it.
      const res = await fetch(new URL(`/public/v2/apps/${encodeURIComponent(app)}/feedback`, getApiBase()), {
        method: "POST",
        headers: { accept: "application/json", "X-Hands-Client-Key": clientKey },
        body: form,
      });
      const text = await res.text();
      let data: { id?: string; error?: string } = {};
      try { data = JSON.parse(text) as typeof data; } catch { /* non-JSON error page */ }
      if (!res.ok || !data.id) {
        const requestId = res.headers.get("x-request-id") ?? res.headers.get("cf-ray");
        const retryAfter = res.status === 429 ? res.headers.get("retry-after") : null;
        throw new Error(`Could not send feedback: ${data.error ?? `HTTP ${res.status}`}` +
          `${retryAfter ? `; retry after ${retryAfter} s` : ""}${requestId ? ` (request-id ${requestId})` : ""}`);
      }
      if (jsonRequested(program, opts.json)) {
        console.log(JSON.stringify({ id: data.id, app, kind: opts.kind, context: opts.context, attachments: files.length }, null, 2));
        return;
      }
      console.log(`Sent to the Hands team (ticket ${data.id}).`);
      if (opts.context && metadata.last_error) console.log("Included your last failed command and its request id.");
    });
}
