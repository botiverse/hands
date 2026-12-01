import type { Command } from "commander";
import { readFile } from "node:fs/promises";
import { apiPostMultipart, apiRequest, QuiverApiError } from "../lib/api.js";
import { jsonRequested } from "../lib/json_output.js";
import { recoveryGuidance } from "../lib/recovery_guidance.js";

type AppRow = { id: string; slug: string };
export type AgcSubmission = {
  id: string;
  build_id: string;
  state: string;
  external_app_id: string | null;
  external_version_id: string | null;
  external_package_id: string | null;
  error_message: string | null;
  provider_state: Record<string, unknown>;
  created_at: number;
  updated_at: number;
};
type AgcGroup = { groupId: string; groupName?: string | null; addedTestersNum?: number | null };
export type AgcTesterRow = { id: string; hwAccount?: string | null; nickName?: string | null; versionName?: string | null; versionCode?: number | string | null };
type AgcTesterAddResult = { added: number; failed: number; results: Array<{ account: string; ok: boolean; error?: string }> };

export function formatAgcTester(t: AgcTesterRow): string {
  const installed = t.versionName ? `${t.versionName}${t.versionCode != null ? ` (${t.versionCode})` : ""}` : "not installed";
  return [t.id, t.hwAccount ?? "-", t.nickName || "-", installed].join("\t");
}

/**
 * `hands agc …` — AppGallery Connect invitation testing for OHOS builds
 * (Huawei App Testing, releaseType 6), including test groups and testers.
 * `agc listing` edits the store-listing draft; store review submission and phased release are not automated. Every `status` read makes the server re-read Huawei while the
 * review outcome is open.
 */
export function registerAgcCommands(program: Command): void {
  const agc = program.command("agc").description("AppGallery Connect packages and invitation testing for HarmonyOS builds.");
  const wantsJson = (opts: { json?: boolean }) => Boolean(jsonRequested(program, opts.json) || program.opts<{ json?: boolean }>().json);

  agc
    .command("upload-market <appIdOrSlug> <buildId>")
    .description("Upload a signed HarmonyOS .app to AppGallery formal package management; does not submit review.")
    .requiredOption("--package-name <name>", "HarmonyOS bundle name.")
    .option("--json", "Output JSON.", false)
    .action(async (app: string, buildId: string, opts: { packageName: string; json?: boolean }) => {
      const appId = await resolveAppId(app);
      const result = await apiRequest(`/api/apps/${appId}/builds/${encodeURIComponent(buildId)}/agc-market-package`, {
        method: "POST", body: { package_name: opts.packageName }, retryOnUnauthorized: false,
      });
      console.log(JSON.stringify(result, null, 2));
      if (!wantsJson(opts)) console.log(`Check parsing: hands agc market-status ${app} ${buildId}`);
    });
  agc
    .command("market-status <appIdOrSlug> <buildId>")
    .description("Refresh formal package parsing status (may record a state transition and notification; ready means selectable, not published).")
    .option("--json", "Output JSON.", false)
    .action(async (app: string, buildId: string) => {
      const appId = await resolveAppId(app);
      // A terminal parsing observation may persist a package transition and outbox entry.
      console.log(JSON.stringify(await apiRequest(`/api/apps/${appId}/builds/${encodeURIComponent(buildId)}/agc-market-package`, { retryOnUnauthorized: false }), null, 2));
    });

  agc
    .command("groups <appIdOrSlug>")
    .description("List AGC test user groups (group id, name, tester count). External groups by default.")
    .option("--internal", "List internal (AppTest-only) groups instead.", false)
    .option("--json", "Output JSON.", false)
    .action(async (appIdOrSlug: string, opts: { internal?: boolean; json?: boolean }) => {
      const appId = await resolveAppId(appIdOrSlug);
      const res = await apiRequest<{ groups: AgcGroup[] }>(`/api/apps/${appId}/agc-test-groups${opts.internal ? "?type=internal" : ""}`);
      if (wantsJson(opts)) return void console.log(JSON.stringify(res, null, 2));
      if (res.groups.length === 0) return void console.log(`No ${opts.internal ? "internal" : "external"} AGC test groups. Create one with \`hands agc group-create ${appIdOrSlug} --name <name>\`.`);
      for (const g of res.groups) console.log([g.groupId, g.groupName ?? "-", `${g.addedTestersNum ?? "?"} testers`].join("\t"));
    });

  agc
    .command("app-info <appIdOrSlug>")
    .description("Show AppGallery's app/version metadata (languages, device types, files, audit) as JSON. Read-only; secret-named fields are redacted, contact details are shown.")
    .option("--submission <submissionId>", "Read the invitation-test version of this Hands submission (release type 6).")
    .option("--release-type <n>", "1 = store listing (default), 6 = invitation test (needs --version-id or --submission).")
    .option("--version-id <id>", "AGC version id (for release type 6).")
    .action(async (appIdOrSlug: string, opts: { submission?: string; releaseType?: string; versionId?: string }) => {
      const appId = await resolveAppId(appIdOrSlug);
      const query = new URLSearchParams();
      if (opts.submission) query.set("submission_id", opts.submission);
      if (opts.releaseType) query.set("release_type", opts.releaseType);
      if (opts.versionId) query.set("version_id", opts.versionId);
      const qs = query.toString();
      console.log(JSON.stringify(await apiRequest(`/api/apps/${appId}/agc-app-info${qs ? `?${qs}` : ""}`), null, 2));
    });

  const listing = agc.command("listing").description("Edit the AppGallery store-listing draft: store text, icon and screenshots per language. Does not submit for review.");
  listing
    .command("language <appIdOrSlug>")
    .description("Set the store text of one language (only the options given change). Description, brief and new features must differ from each other.")
    .requiredOption("--lang <code>", "Language code, e.g. zh-CN or en-US.")
    .option("--name <text>", "App name (up to 64 characters).")
    .option("--description <text>", "Full description (up to 8000 characters).")
    .option("--description-file <path>", "Read the full description from a UTF-8 file.")
    .option("--brief <text>", "One-line summary (up to 80 characters).")
    .option("--new-features <text>", "What's new in this version (up to 1000 characters).")
    .option("--new-features-file <path>", "Read what's new from a UTF-8 file.")
    .option("--json", "Output JSON.", false)
    .action(async (appIdOrSlug: string, opts: { lang: string; name?: string; description?: string; descriptionFile?: string; brief?: string; newFeatures?: string; newFeaturesFile?: string; json?: boolean }) => {
      if (opts.description !== undefined && opts.descriptionFile) throw new Error("Use --description or --description-file, not both.");
      if (opts.newFeatures !== undefined && opts.newFeaturesFile) throw new Error("Use --new-features or --new-features-file, not both.");
      const body: Record<string, string> = {};
      if (opts.name !== undefined) body.name = opts.name;
      const description = opts.descriptionFile ? (await readFile(opts.descriptionFile, "utf8")).trim() : opts.description;
      if (description !== undefined) body.description = description;
      if (opts.brief !== undefined) body.brief = opts.brief;
      const newFeatures = opts.newFeaturesFile ? (await readFile(opts.newFeaturesFile, "utf8")).trim() : opts.newFeatures;
      if (newFeatures !== undefined) body.new_features = newFeatures;
      if (Object.keys(body).length === 0) throw new Error("Give at least one of --name, --description, --brief, --new-features.");
      const appId = await resolveAppId(appIdOrSlug);
      const res = await apiRequest<{ updated: string[]; language: AgcListingLanguage | null }>(`/api/apps/${appId}/agc-listing/languages/${encodeURIComponent(opts.lang)}`, {
        method: "PUT", body,
      });
      if (wantsJson(opts)) return void console.log(JSON.stringify(res, null, 2));
      console.log(`✔ Updated ${res.updated.join(", ")} for ${opts.lang} in the AppGallery listing draft.`);
      if (!res.language) console.log("  (could not read the listing back from AppGallery; check with hands agc app-info)");
    });
  const uploadImages = async (appIdOrSlug: string, files: string[], request: Record<string, unknown>, json: boolean) => {
    const appId = await resolveAppId(appIdOrSlug);
    const res = await apiPostMultipart<{ images: Array<{ file: string; width?: number; height?: number; object_id: string }>; language: AgcListingLanguage | null }>(
      `/api/apps/${appId}/agc-listing/images`,
      { request: JSON.stringify(request) },
      files.map((path) => ({ field: "file", path })),
      { retryOnUnauthorized: false },
    );
    if (json) return void console.log(JSON.stringify(res, null, 2));
    for (const image of res.images) console.log(`✔ ${image.file}${image.width ? ` (${image.width}×${image.height})` : ""} → ${image.object_id}`);
    console.log(`AppGallery listing draft, ${String(request.lang)}:`);
    for (const line of formatAgcDeviceMaterials(res.language)) console.log(line);
  };
  listing
    .command("icon <appIdOrSlug> <file>")
    .description("Upload the store icon (PNG/JPEG, 1024×1024 for HarmonyOS apps) for one language and device type. Prints what AppGallery holds afterwards.")
    .requiredOption("--lang <code>", "Language code, e.g. zh-CN or en-US.")
    .option("--device-type <n>", "AGC device type (4 = phone).", "4")
    .option("--json", "Output JSON.", false)
    .action(async (appIdOrSlug: string, file: string, opts: { lang: string; deviceType: string; json?: boolean }) => {
      await uploadImages(appIdOrSlug, [file], { lang: opts.lang, kind: "icon", device_type: parseDeviceType(opts.deviceType) }, wantsJson(opts));
    });
  listing
    .command("screenshots <appIdOrSlug> <files...>")
    .description("Upload the store screenshots (PNG/JPEG, up to 5 MB each, in display order) for one language and device type. Prints what AppGallery holds afterwards.")
    .requiredOption("--lang <code>", "Language code, e.g. zh-CN or en-US.")
    .option("--device-type <n>", "AGC device type (4 = phone).", "4")
    .option("--landscape", "Screenshots are landscape (default portrait).", false)
    .option("--json", "Output JSON.", false)
    .action(async (appIdOrSlug: string, files: string[], opts: { lang: string; deviceType: string; landscape?: boolean; json?: boolean }) => {
      await uploadImages(appIdOrSlug, files, { lang: opts.lang, kind: "screenshots", device_type: parseDeviceType(opts.deviceType), show_type: opts.landscape ? 1 : 0 }, wantsJson(opts));
    });

  listing
    .command("info <appIdOrSlug>")
    .description("Set app-level store information of the listing draft: developer and contacts, filing, distribution countries, encryption, AI declaration, categories. Copy from another app with --from and/or set fields with --set.")
    .option("--from <appIdOrSlug>", `Copy these fields from another app's AppGallery listing (you need admin on both): ${AGC_INFO_COPY_FIELDS.join(", ")}.`)
    .option("--set <field=value...>", "Set a field. Number, array and object fields take JSON (kindMainTag=15000007 'kindSubTags=[15000005]'); text fields take the text as is.")
    .option("--dry-run", "Only print the fields and values that would be written.", false)
    .option("--json", "Output JSON.", false)
    .action(async (appIdOrSlug: string, opts: { from?: string; set?: string[]; dryRun?: boolean; json?: boolean }) => {
      const fields: Record<string, unknown> = {};
      if (opts.from) {
        const sourceId = await resolveAppId(opts.from);
        const source = await apiRequest<{ app_info: { appInfo?: Record<string, unknown> } }>(`/api/apps/${sourceId}/agc-app-info`);
        Object.assign(fields, pickAgcInfoFields(source.app_info?.appInfo ?? {}));
      }
      for (const entry of opts.set ?? []) {
        const [key, value] = parseAgcInfoAssignment(entry);
        fields[key] = value;
      }
      if (Object.keys(fields).length === 0) throw new Error("Nothing to set: give --from and/or --set.");
      if (opts.dryRun) {
        console.log(`Would set on ${appIdOrSlug}:`);
        for (const [key, value] of Object.entries(fields)) console.log(`  ${key} = ${JSON.stringify(value)}`);
        return;
      }
      const appId = await resolveAppId(appIdOrSlug);
      const res = await apiRequest<{ updated: string[]; not_kept: string[] | null }>(`/api/apps/${appId}/agc-listing/info`, { method: "PUT", body: fields });
      if (wantsJson(opts)) return void console.log(JSON.stringify(res, null, 2));
      console.log(`✔ Updated ${res.updated.join(", ")} in the AppGallery listing draft.`);
      if (res.not_kept === null) console.log("  (could not read the listing back; check with hands agc app-info)");
      else if (res.not_kept.length) console.log(`  AppGallery did not keep: ${res.not_kept.join(", ")}`);
    });
  listing
    .command("copy-to-test <appIdOrSlug>")
    .description("Copy the store-listing draft (text, icon, screenshots, device types, privacy policy links, release countries) into the invitation-test version of a submission, before it is submitted. A test version keeps its own copy; run this after editing the listing.")
    .requiredOption("--submission <submissionId>", "Hands submission whose AGC test version receives the listing (state processing or ready).")
    .option("--json", "Output JSON.", false)
    .action(async (appIdOrSlug: string, opts: { submission: string; json?: boolean }) => {
      if (!opts.submission.trim()) throw new Error("--submission needs a submission id.");
      const appId = await resolveAppId(appIdOrSlug);
      const res = await apiRequest<{ version_id: string; copied: Array<{ lang: string; device_types: number[] }>; ext_info?: string[]; languages: AgcListingLanguage[] | null }>(
        `/api/apps/${appId}/agc-submissions/${encodeURIComponent(opts.submission.trim())}/copy-listing`,
        { method: "POST", body: {}, retryOnUnauthorized: false },
      );
      if (wantsJson(opts)) return void console.log(JSON.stringify(res, null, 2));
      console.log(`✔ Copied ${res.copied.map((l) => l.lang).join(", ")} to AGC test version ${res.version_id}.`);
      if (res.ext_info?.length) console.log(`  Also copied: ${res.ext_info.join(", ")}`);
      if (!res.languages) console.log("  (could not read the test version back; check with hands agc app-info --submission)");
      for (const language of res.languages ?? []) {
        console.log(`${String(language.lang ?? "?")}:`);
        for (const line of formatAgcDeviceMaterials(language)) console.log(line);
      }
      console.log(`Submit: hands agc submit ${appIdOrSlug} ${opts.submission.trim()} --group <groupId>`);
    });

  agc
    .command("group-create <appIdOrSlug>")
    .description("Create an AGC invitation-test group (external by default; internal groups need AppTest invitations enabled by Huawei).")
    .requiredOption("--name <name>", "Group name (1-50 characters, unique in the app).")
    .option("--internal", "Create an internal group instead of an external one.", false)
    .option("--json", "Output JSON.", false)
    .action(async (appIdOrSlug: string, opts: { name: string; internal?: boolean; json?: boolean }) => {
      const appId = await resolveAppId(appIdOrSlug);
      const res = await apiRequest<{ group: { groupId: string; groupName: string; groupType: string } }>(`/api/apps/${appId}/agc-test-groups`, {
        method: "POST",
        body: { name: opts.name, type: opts.internal ? "internal" : "external" },
        retryOnUnauthorized: false,
      });
      if (wantsJson(opts)) return void console.log(JSON.stringify(res, null, 2));
      console.log(`✔ Created ${res.group.groupType} AGC test group ${res.group.groupId} (${res.group.groupName}).`);
      console.log(`  Add testers: hands agc tester-add ${appIdOrSlug} ${res.group.groupId} <account...>`);
    });

  agc
    .command("group-delete <appIdOrSlug> <groupId>")
    .description("Delete an AGC test group.")
    .option("--json", "Output JSON.", false)
    .action(async (appIdOrSlug: string, groupId: string, opts: { json?: boolean }) => {
      const appId = await resolveAppId(appIdOrSlug);
      const res = await apiRequest(`/api/apps/${appId}/agc-test-groups/${encodeURIComponent(groupId)}`, { method: "DELETE", retryOnUnauthorized: false });
      if (wantsJson(opts)) return void console.log(JSON.stringify(res, null, 2));
      console.log(`✔ Deleted AGC test group ${groupId}.`);
    });

  agc
    .command("testers <appIdOrSlug> <groupId>")
    .description("List members of an AGC test group (tester id, account, nickname, installed version).")
    .option("--json", "Output JSON.", false)
    .action(async (appIdOrSlug: string, groupId: string, opts: { json?: boolean }) => {
      const appId = await resolveAppId(appIdOrSlug);
      const res = await apiRequest<{ testers: AgcTesterRow[]; truncated?: boolean }>(`/api/apps/${appId}/agc-test-groups/${encodeURIComponent(groupId)}/testers`);
      if (wantsJson(opts)) return void console.log(JSON.stringify(res, null, 2));
      if (res.testers.length === 0) return void console.log("No testers in this group.");
      for (const t of res.testers) console.log(formatAgcTester(t));
      if (res.truncated) console.log("(list truncated; more testers exist)");
    });

  agc
    .command("tester-add <appIdOrSlug> <groupId> <accounts...>")
    .description("Add testers to an AGC test group by Huawei account, email or phone (external groups: 86-<phone>; internal groups: 0086<phone> and --uid).")
    .option("--nickname <name>", "Nickname for the tester (only with a single account).")
    .option("--uid <uid>", "Huawei account id; required by AGC for internal groups (only with a single account).")
    .option("--json", "Output JSON.", false)
    .action(async (appIdOrSlug: string, groupId: string, accounts: string[], opts: { nickname?: string; uid?: string; json?: boolean }) => {
      if ((opts.nickname || opts.uid) && accounts.length !== 1) throw new Error("--nickname and --uid apply to a single account; add accounts one at a time to set them.");
      const testers = accounts.map((account) => ({ account, ...(opts.nickname ? { nickname: opts.nickname } : {}), ...(opts.uid ? { uid: opts.uid } : {}) }));
      const appId = await resolveAppId(appIdOrSlug);
      let res: AgcTesterAddResult;
      try {
        res = await apiRequest<AgcTesterAddResult>(`/api/apps/${appId}/agc-test-groups/${encodeURIComponent(groupId)}/testers`, {
          method: "POST",
          body: { testers },
          retryOnUnauthorized: false,
        });
      } catch (error) {
        // All additions failed: the server answers 502 with per-account results.
        const body = error instanceof QuiverApiError ? (error.body as AgcTesterAddResult | undefined) : undefined;
        if (!body?.results) throw error;
        res = body;
      }
      if (wantsJson(opts)) console.log(JSON.stringify(res, null, 2));
      else for (const r of res.results) console.log(r.ok ? `✔ ${r.account}` : `✖ ${r.account}: ${r.error ?? "failed"}`);
      if (res.failed > 0) process.exitCode = 1;
    });

  agc
    .command("tester-remove <appIdOrSlug> <groupId> <testerIds...>")
    .description("Remove testers from an AGC test group by tester id (see `hands agc testers`).")
    .option("--json", "Output JSON.", false)
    .action(async (appIdOrSlug: string, groupId: string, testerIds: string[], opts: { json?: boolean }) => {
      const appId = await resolveAppId(appIdOrSlug);
      const res = await apiRequest<{ removed: number }>(`/api/apps/${appId}/agc-test-groups/${encodeURIComponent(groupId)}/testers/remove`, {
        method: "POST",
        body: { tester_ids: testerIds },
        retryOnUnauthorized: false,
      });
      if (wantsJson(opts)) return void console.log(JSON.stringify(res, null, 2));
      console.log(`✔ Removed ${res.removed} tester(s) from ${groupId}.`);
    });

  agc
    .command("upload <appIdOrSlug> <buildId>")
    .description("Upload the build's signed .app to AGC and create an invitation-test version (reuse open attempt; repeats after failed/rejected/stopped start a new attempt). A new test version starts without the store listing; copy it with hands agc listing copy-to-test before submitting.")
    .requiredOption("--package-name <name>", "HarmonyOS bundle name, e.g. build.raft.mobile.")
    .option("--test-desc <text>", "Test description shown to testers.")
    .option("--fresh", "Replace an attempt that was never submitted for review (processing/ready) with a new AGC test version; Hands stops tracking the old one.", false)
    .option("--wait", "Poll until Huawei finishes compiling (ready or failed).", false)
    .option("--timeout <seconds>", "Max seconds for --wait.", "600")
    .option("--json", "Output JSON.", false)
    .action(async (appIdOrSlug: string, buildId: string, opts: { packageName: string; testDesc?: string; fresh?: boolean; wait?: boolean; timeout: string; json?: boolean }) => {
      const appId = await resolveAppId(appIdOrSlug);
      let started: { submission_id?: string; submission?: AgcSubmission; state?: string };
      try {
        started = await apiRequest(
          `/api/apps/${appId}/builds/${encodeURIComponent(buildId)}/agc-invitation-test`,
          { method: "POST", body: { package_name: opts.packageName, ...(opts.testDesc ? { test_desc: opts.testDesc } : {}), ...(opts.fresh ? { fresh: true } : {}) }, retryOnUnauthorized: false },
        );
      } catch (error) {
        // A 409 refusal changed nothing; no recovery hint needed.
        if (error instanceof QuiverApiError && error.status === 409) throw error;
        const body = error instanceof QuiverApiError && error.body && typeof error.body === "object"
          ? error.body as { submission_id?: unknown } : null;
        const knownId = typeof body?.submission_id === "string" && body.submission_id ? body.submission_id : null;
        const command = knownId
          ? recoveryGuidance("agc status", ["--", { field: "appId", value: appId }, { field: "submissionId", value: knownId }])
          : recoveryGuidance("agc status", ["--build", "--", { field: "appId", value: appId }, { field: "buildId", value: buildId }]);
        console.error(`AppGallery upload did not return a confirmed result and may have started. Inspect it with ${command} and check Huawei before retrying upload.`);
        throw error;
      }
      const submissionId = started.submission_id ?? started.submission?.id;
      if (!submissionId) {
        const command = recoveryGuidance("agc status", ["--build", "--", { field: "appId", value: appId }, { field: "buildId", value: buildId }]);
        throw new Error(`AppGallery upload returned no submission id and may have started. Inspect it with ${command} and check Huawei before retrying upload.`);
      }
      let result: StatusResponse;
      try {
        result = await getStatus(appId, submissionId);
        if (opts.wait) result = await waitFor(appId, submissionId, (s) => s !== "uploading" && s !== "processing", Number(opts.timeout));
      } catch (error) {
        const command = recoveryGuidance("agc status", ["--", { field: "appId", value: appId }, { field: "submissionId", value: submissionId }]);
        console.error(`AppGallery returned a submission, but its status could not be confirmed. Inspect it with ${command} before retrying upload.`);
        throw error;
      }
      if (wantsJson(opts)) return void console.log(JSON.stringify(result, null, 2));
      console.log(formatSubmission(result.submission, result.sync_error));
      if (result.submission.state === "ready") console.log(`Next: hands agc submit ${appIdOrSlug} ${submissionId} --group <groupId>`);
    });

  agc
    .command("submit <appIdOrSlug> <submissionId>")
    .description("Submit a ready test version to Huawei review for the given test group(s). Required when the app has more than one group.")
    .option("--group <groupId...>", "AGC test group id(s); see `hands agc groups`.")
    .option("--json", "Output JSON.", false)
    .action(async (appIdOrSlug: string, submissionId: string, opts: { group?: string[]; json?: boolean }) => {
      const appId = await resolveAppId(appIdOrSlug);
      const res = await apiRequest<{ submission?: AgcSubmission; group_ids?: string[] }>(
        `/api/apps/${appId}/agc-submissions/${encodeURIComponent(submissionId)}/submit`,
        { method: "POST", body: opts.group?.length ? { group_ids: opts.group } : {}, retryOnUnauthorized: false },
      );
      if (wantsJson(opts)) return void console.log(JSON.stringify(res, null, 2));
      console.log(`✔ Submitted ${submissionId} to AppGallery invitation-test review (groups: ${(res.group_ids ?? []).join(", ") || "-"}).`);
      console.log(`Check the outcome: hands agc status ${appIdOrSlug} ${submissionId}`);
    });

  agc
    .command("status <appIdOrSlug> <submissionIdOrBuildId>")
    .description("Refresh a submission from Huawei (may bind a compiled package). Accepts a submission id, or a full build id with --build.")
    .option("--build", "Treat the id as a build id and show its latest submission.", false)
    .option("--events", "Include the state history.", false)
    .option("--json", "Output JSON.", false)
    .action(async (appIdOrSlug: string, id: string, opts: { build?: boolean; events?: boolean; json?: boolean }) => {
      const appId = await resolveAppId(appIdOrSlug);
      let submissionId = id;
      if (opts.build) {
        const latest = await apiRequest<{ submission: AgcSubmission | null }>(`/api/apps/${appId}/builds/${encodeURIComponent(id)}/agc-invitation-test`);
        if (!latest.submission) throw new Error(`No AppGallery submission for build ${id}`);
        submissionId = latest.submission.id;
      }
      const res = await getStatus(appId, submissionId);
      if (wantsJson(opts)) return void console.log(JSON.stringify(res, null, 2));
      console.log(formatSubmission(res.submission, res.sync_error));
      if (opts.events) for (const e of res.events) console.log(`  ${new Date(e.created_at).toISOString()}\t${e.state}`);
    });
}

type StatusResponse = { submission: AgcSubmission; events: Array<{ state: string; detail_json: string; created_at: number }>; sync_error?: string };

async function getStatus(appId: string, submissionId: string): Promise<StatusResponse> {
  // A processing status can bind the compiled package at Huawei before replying.
  return apiRequest<StatusResponse>(`/api/apps/${appId}/agc-submissions/${encodeURIComponent(submissionId)}`, { retryOnUnauthorized: false });
}

async function waitFor(appId: string, submissionId: string, done: (state: string) => boolean, timeoutSeconds: number, intervalMs = 5000): Promise<StatusResponse> {
  const deadline = Date.now() + Math.max(1, timeoutSeconds) * 1000;
  for (;;) {
    const res = await getStatus(appId, submissionId);
    if (done(res.submission.state) || Date.now() >= deadline) return res;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

type AgcListingLanguage = Record<string, unknown> & { deviceMaterials?: Array<Record<string, unknown>> };
/** One line per device type from AGC's readback: which materials it now holds. */
export function formatAgcDeviceMaterials(language: AgcListingLanguage | null): string[] {
  if (!language) return ["  (could not read the listing back from AppGallery; check with hands agc app-info)"];
  const materials = Array.isArray(language.deviceMaterials) ? language.deviceMaterials : [];
  if (materials.length === 0) return ["  AppGallery shows no icon or screenshots for this language yet."];
  return materials.map((m) => {
    const filled = Object.entries(m)
      .filter(([key, value]) => key !== "deviceType" && value !== null && value !== "" && !(Array.isArray(value) && value.length === 0))
      .map(([key, value]) => (Array.isArray(value) ? `${key}×${value.length}` : key));
    return `  device type ${String(m.deviceType)}: ${filled.length ? filled.join(", ") : "empty"}`;
  });
}

export function formatSubmission(sub: AgcSubmission, syncError?: string): string {
  const ps = sub.provider_state ?? {};
  const lines = [`${sub.id}\t${sub.state}\tbuild ${sub.build_id}`];
  if (typeof ps.release_state === "number") lines.push(`  huawei releaseState: ${ps.release_state}`);
  if (typeof ps.audit_opinion === "string" && ps.audit_opinion) lines.push(`  huawei opinion:     ${ps.audit_opinion}`);
  if (Array.isArray(ps.group_ids) && ps.group_ids.length) lines.push(`  groups:             ${ps.group_ids.join(", ")}`);
  if (sub.error_message) lines.push(`  error:              ${sub.error_message}`);
  if (syncError) lines.push(`  (could not refresh from Huawei: ${syncError})`);
  return lines.join("\n");
}

/** App-level fields `listing info --from` copies: identity, contacts, filing and distribution, not app-specific categories or ratings. */
export const AGC_INFO_COPY_FIELDS = [
  "developerNameCn", "developerNameEn", "developerWebsite", "customInfo",
  "privacyPolicy", "privacyRightsUrl", "userAgreementUrl",
  "appReviewName", "appReviewPhoneInfo", "appReviewEmailInfo",
  "registeredDclType", "registeredIdType", "registeredIdNumber", "registeredEntity", "registeredEntityName",
  "publishCountry", "encrypted", "isAiGenerate", "aiTypes",
] as const;

export function pickAgcInfoFields(info: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of AGC_INFO_COPY_FIELDS) {
    const value = info[key];
    if (value === undefined || value === null || value === "" || value === "[redacted]") continue;
    if (Array.isArray(value) && value.length === 0) continue;
    out[key] = value;
  }
  return out;
}

/** Fields whose `--set` value is JSON (numbers, arrays, objects); every other field keeps the text as is, so an ID number stays exact. */
const AGC_INFO_JSON_FIELDS = new Set([
  "deviceTypes", "harmonyChildType", "kindMainTag", "kindSubTags", "appNetType", "encrypted", "customInfo",
  "registeredDclType", "registeredIdType", "registeredEntity", "isAiGenerate", "aiTypes", "appReviewPhoneInfo", "appReviewEmailInfo",
]);
export function parseAgcInfoAssignment(entry: string): [string, unknown] {
  const at = entry.indexOf("=");
  if (at <= 0) throw new Error(`--set expects field=value, got ${entry}`);
  const key = entry.slice(0, at).trim();
  const raw = entry.slice(at + 1);
  if (!AGC_INFO_JSON_FIELDS.has(key)) return [key, raw];
  try { return [key, JSON.parse(raw)]; } catch { throw new Error(`--set ${key} needs a JSON value (number, array or object), got ${raw}`); }
}

function parseDeviceType(raw: string): number {
  if (!/^[1-9][0-9]{0,2}$/.test(raw)) throw new Error(`--device-type must be a positive integer, got ${raw}`);
  return Number(raw);
}

async function resolveAppId(input: string): Promise<string> {
  if (/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(input)) return input;
  const { apps } = await apiRequest<{ apps: AppRow[] }>("/api/apps");
  const app = apps.find((item) => item.slug === input);
  if (!app) throw new Error(`App not found: ${input}`);
  return app.id;
}
