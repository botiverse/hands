// Render the download edge Worker's production config (wrangler.dl-edge.jsonc) with the
// production bucket name, the same repository variable the business Worker uses.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "jsonc-parser";

const workerDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const bucket = process.env.HANDS_R2_BUCKET_NAME?.trim();
if (!bucket) throw new Error("Missing required environment value HANDS_R2_BUCKET_NAME");

const errors = [];
const config = parse(readFileSync(resolve(workerDir, "wrangler.dl-edge.jsonc"), "utf8"), errors);
if (errors.length) throw new Error("wrangler.dl-edge.jsonc does not parse");
const r2 = config.r2_buckets?.find((binding) => binding.binding === "APK_BUCKET");
if (!r2) throw new Error("wrangler.dl-edge.jsonc has no APK_BUCKET binding");
r2.bucket_name = bucket;

const output = resolve(workerDir, "wrangler.dl-edge.generated.jsonc");
writeFileSync(output, `${JSON.stringify(config, null, 2)}\n`);
console.log(`Rendered download edge Wrangler config: ${output}`);
