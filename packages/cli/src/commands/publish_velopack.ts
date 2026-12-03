/**
 * `hands builds publish-velopack`: publish one version of a Velopack app from the
 * output directory of `vpk pack`.
 *
 * One Hands release holds the version for every Velopack channel packed into the
 * directory (osx, win, linux, ...). Packages (full and delta .nupkg) are served as the
 * Velopack feed at /velopack/<app>/<channel>/releases.<velopack channel>.json; installers
 * and portable archives are served next to them under their own names.
 *
 * Nothing is created on Hands until every listed file exists and its package metadata
 * reads, so a wrong directory cannot leave a half-published build.
 */

import type { Command } from "commander";
import { basename } from "node:path";
import { apiRequest } from "../lib/api.js";
import { assertActiveReleaseAllowed } from "../lib/release_preflight.js";
import { jsonRequested } from "../lib/json_output.js";
import {
  filetypeOf,
  packChannels,
  platformOfChannel,
  readNuspec,
  readPackAssets,
  sha1File,
  type VelopackPackFile,
} from "../lib/velopack.js";
import {
  createAdmittedPublishBuild,
  createReleaseOrTerminalizeVersionConflict,
  parseChangelogOptions,
  resolveAppId,
  resolveChannelId,
  shouldOutputJson,
  uploadDirectBuildAsset,
} from "./builds.js";

export const VELOPACK_PRODUCT_TYPE = "velopack";
export const VELOPACK_PACKAGE_KIND = "velopack-package";

export interface PlannedVelopackAsset {
  path: string;
  channel: string;
  type: VelopackPackFile["type"];
  artifact_kind: string;
  platform: string;
  arch: null;
  variant: string;
  filetype: string;
  metadata_json: Record<string, unknown>;
}

/**
 * Every file to upload, with its slot and metadata. All packages must be one version of
 * one package id; that version is the release's version name.
 */
export async function planVelopackPublish(
  dir: string,
  channels: string[],
): Promise<{ version: string; packageId: string; assets: PlannedVelopackAsset[] }> {
  const chosen = channels.length > 0 ? channels : packChannels(dir);
  if (chosen.length === 0) throw new Error(`no assets.<channel>.json in ${dir}: run vpk pack with --outputDir ${dir} first`);
  const assets: PlannedVelopackAsset[] = [];
  let version: string | null = null;
  let packageId: string | null = null;
  const names = new Set<string>();
  for (const channel of chosen) {
    for (const file of readPackAssets(dir, channel)) {
      const name = basename(file.path);
      if (names.has(name)) throw new Error(`${name} is listed for more than one channel; give each channel its own file names (vpk pack --channel)`);
      names.add(name);
      const isPackage = file.type === "Full" || file.type === "Delta";
      let metadata: Record<string, unknown> = { filename: name, velopack_channel: channel, velopack_type: file.type };
      if (isPackage) {
        const nuspec = await readNuspec(file.path);
        if (version !== null && nuspec.version !== version) {
          throw new Error(`${name} is version ${nuspec.version}, but other packages here are ${version}: publish one version at a time`);
        }
        if (packageId !== null && nuspec.id !== packageId) {
          throw new Error(`${name} is package ${nuspec.id}, but other packages here are ${packageId}`);
        }
        version = nuspec.version;
        packageId = nuspec.id;
        metadata = {
          ...metadata,
          asset: {
            PackageId: nuspec.id,
            Version: nuspec.version,
            Type: file.type,
            FileName: name,
            SHA1: await sha1File(file.path),
            NotesMarkdown: nuspec.releaseNotes,
            NotesHtml: nuspec.releaseNotesHtml,
          },
        };
      }
      assets.push({
        path: file.path,
        channel,
        type: file.type,
        artifact_kind: isPackage ? VELOPACK_PACKAGE_KIND : "installable",
        platform: platformOfChannel(channel),
        arch: null,
        variant: `${channel}/${file.type.toLowerCase()}`,
        filetype: isPackage ? "nupkg" : filetypeOf(file.path),
        metadata_json: metadata,
      });
    }
  }
  if (version === null || packageId === null) throw new Error(`no Velopack packages found in ${dir}`);
  return { version, packageId, assets };
}

export function registerPublishVelopackCommand(builds: Command, program: Command): void {
  builds
    .command("publish-velopack <appIdOrSlug>")
    .description(
      "Publish one version of a Velopack app from vpk pack's output directory: full and delta packages, " +
        "installers and portable archives for every packed Velopack channel, served as the Velopack feed " +
        "at /velopack/<app>/<channel>.",
    )
    .requiredOption("--releases-dir <dir>", "vpk pack's --outputDir (default Releases).")
    .requiredOption("--version-code <int>", "Monotonic integer version code for Hands' ordering.")
    .option(
      "--velopack-channel <name>",
      "Velopack channel to publish (vpk pack --channel). Repeatable. Default: every assets.<channel>.json in the directory.",
      (value: string, previous: string[] = []) => [...previous, value],
      [],
    )
    .option("--channel <slug>", "Hands release channel.", "main")
    .option("--release-type <type>", "Release type metadata.", "stable")
    .option("--changelog <text>", "Inline changelog. Repeatable with lang=text.", (v: string, p: string[] = []) => [...p, v], [])
    .option("--changelog-file <path>", "Changelog file. Repeatable with lang=path.", (v: string, p: string[] = []) => [...p, v], [])
    .option("--source-commit <sha>", "Source commit SHA.")
    .option("--source-branch <branch>", "Source branch.")
    .option("--ci-provider <name>", "CI provider name.")
    .option("--ci-run-id <id>", "CI run id.")
    .option("--ci-url <url>", "CI run URL.")
    .option("--draft", "Create a draft release instead of an active one.", false)
    .option("--json", "Output JSON.", false)
    .action(async (appIdOrSlug: string, opts: {
      releasesDir: string;
      versionCode: string;
      velopackChannel: string[];
      channel: string;
      releaseType: string;
      changelog?: string[];
      changelogFile?: string[];
      sourceCommit?: string;
      sourceBranch?: string;
      ciProvider?: string;
      ciRunId?: string;
      ciUrl?: string;
      draft?: boolean;
      json?: boolean;
    }) => {
      await assertActiveReleaseAllowed(opts.draft);
      const versionCode = Number(opts.versionCode);
      if (!Number.isSafeInteger(versionCode) || versionCode < 0) throw new Error("--version-code must be a non-negative integer");

      const plan = await planVelopackPublish(opts.releasesDir, opts.velopackChannel);
      const appId = await resolveAppId(appIdOrSlug);
      const channelId = await resolveChannelId(appId, opts.channel);
      const changelog = parseChangelogOptions(opts);
      const provenance = {
        source_commit: opts.sourceCommit ?? null,
        source_branch: opts.sourceBranch ?? null,
        build_time: new Date().toISOString(),
        ci_provider: opts.ciProvider ?? null,
        ci_run_id: opts.ciRunId ?? null,
        ci_url: opts.ciUrl ?? null,
      };
      const channels = [...new Set(plan.assets.map((a) => a.channel))];

      const build = await createAdmittedPublishBuild({
        appId,
        channelId,
        productType: VELOPACK_PRODUCT_TYPE,
        releaseType: opts.releaseType,
        versionName: plan.version,
        versionCode,
        buildBody: {
          changelog,
          source: "cli",
          status: "pending",
          asset_ingest_protocol_version: 1,
          required_asset_slots_json: plan.assets.map((a) => ({
            artifact_kind: a.artifact_kind,
            platform: a.platform,
            arch: a.arch,
            variant: a.variant,
            filetype: a.filetype,
          })),
          build_metadata_json: { hosted: true, velopack: { package_id: plan.packageId, channels } },
          provenance_json: provenance,
        },
      });

      const uploaded: Array<{ file_hash: string; size_bytes: number }> = [];
      for (const a of plan.assets) {
        uploaded.push(await uploadDirectBuildAsset(appId, build.id, a.path, {
          artifact_kind: a.artifact_kind,
          platform: a.platform,
          arch: a.arch,
          filetype: a.filetype,
          variant: a.variant,
          metadata_json: a.metadata_json,
        }));
      }

      await apiRequest(`/api/apps/${appId}/builds/${build.id}`, { method: "PATCH", body: { status: "succeeded" } });

      const release = await createReleaseOrTerminalizeVersionConflict({
        appId,
        buildId: build.id,
        provenance,
        releaseBody: {
          build_id: build.id,
          channel_id: channelId,
          product_type: VELOPACK_PRODUCT_TYPE,
          release_type: opts.releaseType,
          status: opts.draft ? "draft" : "active",
          changelog,
          provenance_json: provenance,
          scopes: [{ scope_type: "full", scope_value: "all" }],
        },
      });

      const result = {
        app_id: appId,
        build_id: build.id,
        release_id: release.id,
        channel: opts.channel,
        package_id: plan.packageId,
        version_name: plan.version,
        version_code: versionCode,
        velopack_channels: channels,
        status: opts.draft ? "draft" : "active",
        assets: plan.assets.map((a, i) => ({
          file: basename(a.path),
          velopack_channel: a.channel,
          type: a.type,
          file_hash: uploaded[i]?.file_hash ?? "",
          size_bytes: uploaded[i]?.size_bytes ?? 0,
        })),
      };
      if (shouldOutputJson(program, jsonRequested(program, opts.json))) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      console.log(`Published Velopack release ${plan.packageId} ${plan.version} (${versionCode})`);
      console.log(`  build:    ${build.id}`);
      console.log(`  release:  ${release.id}${opts.draft ? " (draft)" : ""}`);
      console.log(`  channel:  ${opts.channel}`);
      for (const a of result.assets) console.log(`  ${a.velopack_channel} ${a.type}: ${a.file} (${a.size_bytes} bytes)`);
    });
}
