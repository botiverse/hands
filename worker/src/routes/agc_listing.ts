import { insertAuditLog } from "../lib/permissions";
import { AGC_APP_INFO_FIELDS, agcAppInfoTypeError, containsRedactedPlaceholder, getAgcAppInfo, requestAgcUpload, testVersionListingFromDraft, updateAgcAppInfo, updateAgcFileInfo, updateAgcLanguageInfo, updateAgcTestVersionListing, uploadAgcObject, type AgcAppInfoField, type AgcAuth } from "../lib/agc_api";
import { agcError, resolveAgcAuth, resolveAgcExternalApp, type AdminContext } from "./agc_testing";

/**
 * AppGallery store-listing draft (releaseType 1): per-language store text and
 * per-device icon/screenshots. These are the metadata Huawei checks before it
 * accepts an invitation-test or store review ("version multidevice info is empty").
 * Nothing here submits anything for review.
 */

// Huawei documents lang as String(8): zh-CN, en-US, ...
const AGC_LANG_RE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,4})?$/;
const AGC_TEXT_LIMITS = { name: 64, description: 8000, brief: 80, new_features: 1000 } as const;
type TextField = keyof typeof AGC_TEXT_LIMITS;

/** PUT { name?, description?, brief?, new_features? } — store text for :lang. */
export async function handleUpdateAgcListingLanguage(c: AdminContext) {
  const lang = c.req.param("lang") ?? "";
  if (!AGC_LANG_RE.test(lang)) return c.json({ error: "lang must be a language code such as zh-CN or en-US" }, 400);
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== "object" || Array.isArray(body)) return c.json({ error: "invalid request" }, 400);
  const text: Partial<Record<TextField, string>> = {};
  for (const field of Object.keys(AGC_TEXT_LIMITS) as TextField[]) {
    const value = body[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string" || !value.trim()) return c.json({ error: `${field} must be non-empty text` }, 400);
    if ([...value].length > AGC_TEXT_LIMITS[field]) return c.json({ error: `${field} is longer than ${AGC_TEXT_LIMITS[field]} characters` }, 400);
    text[field] = value;
  }
  const unknown = Object.keys(body).filter((key) => !(key in AGC_TEXT_LIMITS));
  if (unknown.length) return c.json({ error: `unknown field: ${unknown[0]}` }, 400);
  if (Object.keys(text).length === 0) return c.json({ error: "set at least one of name, description, brief, new_features" }, 400);
  // Huawei rejects a description, summary and what's-new that repeat each other.
  const longTexts = [text.description, text.brief, text.new_features].filter((v): v is string => v !== undefined).map((v) => v.trim());
  if (new Set(longTexts).size !== longTexts.length) return c.json({ error: "description, brief and new_features must differ from each other" }, 400);
  try {
    const { auth, externalAppId } = await resolveAgcExternalApp(c, { unique: true });
    await updateAgcLanguageInfo(auth, externalAppId, {
      lang, appName: text.name, appDesc: text.description, briefInfo: text.brief, newFeatures: text.new_features,
    });
    await insertAuditLog(c.env.DB, c, { app_id: c.req.param("appId") ?? "", action: "agc_listing.language", payload: { agc_app_id: externalAppId, lang, fields: Object.keys(text) } });
    return c.json({ agc_app_id: externalAppId, lang, updated: Object.keys(text), language: await readBackLanguage(auth, externalAppId, lang) });
  } catch (error) {
    return agcError(c, error, "AppGallery store text update failed");
  }
}

export const AGC_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const AGC_SCREENSHOT_MAX = 10;
// The whole multipart body is buffered by formData(); keep it well inside the
// Worker's 128 MB isolate (each image is then read once more while uploading).
export const AGC_IMAGES_REQUEST_MAX_BYTES = 24 * 1024 * 1024;

function imageType(bytes: Uint8Array): "png" | "jpg" | null {
  if (bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "png";
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpg";
  return null;
}
/** Width and height from a PNG IHDR chunk; null for JPEG or a truncated file. */
export function pngSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (imageType(bytes) !== "png" || bytes.length < 24) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}
async function sha256Hex(bytes: Uint8Array) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * POST multipart: `request` = JSON { lang, kind: "icon"|"screenshots",
 * device_type?: number (default 4, phone), show_type?: 0|1 (screenshots:
 * 0 portrait, 1 landscape) } and one `file` part per image, in display order.
 * Sets the icon or the screenshots of that language and device type; the
 * response carries AGC's readback of that language.
 */
export async function handleUploadAgcListingImages(c: AdminContext) {
  const contentType = c.req.header("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("multipart/form-data")) return c.json({ error: "send the images as multipart/form-data" }, 400);
  const declared = Number(c.req.header("content-length") ?? "");
  if (!Number.isFinite(declared) || declared <= 0) return c.json({ error: "Content-Length is required" }, 411);
  if (declared > AGC_IMAGES_REQUEST_MAX_BYTES) return c.json({ error: "request is larger than 24 MB; upload fewer images at a time" }, 413);
  let form: FormData;
  try {
    form = await c.req.raw.formData();
  } catch {
    return c.json({ error: "multipart body could not be parsed" }, 400);
  }
  let request: Record<string, unknown> | null = null;
  try {
    const raw = form.get("request");
    request = typeof raw === "string" ? JSON.parse(raw) : null;
  } catch { /* handled below */ }
  if (!request || typeof request !== "object" || Array.isArray(request)) return c.json({ error: "request part must be JSON" }, 400);
  const lang = typeof request.lang === "string" ? request.lang : "";
  if (!AGC_LANG_RE.test(lang)) return c.json({ error: "lang must be a language code such as zh-CN or en-US" }, 400);
  const kind = request.kind;
  if (kind !== "icon" && kind !== "screenshots") return c.json({ error: "kind must be icon or screenshots" }, 400);
  const deviceType = request.device_type ?? 4;
  if (typeof deviceType !== "number" || !Number.isInteger(deviceType) || deviceType < 1 || deviceType > 999) return c.json({ error: "device_type must be a positive integer" }, 400);
  const showType = request.show_type ?? 0;
  if (showType !== 0 && showType !== 1) return c.json({ error: "show_type must be 0 (portrait) or 1 (landscape)" }, 400);

  // Only the header bytes are read here; each image is read in full once, while uploading.
  const files: Array<{ name: string; file: File; ext: "png" | "jpg"; size: { width: number; height: number } | null }> = [];
  for (const entry of form.getAll("file")) {
    const value = entry as unknown as string | File;
    if (typeof value === "string") return c.json({ error: "file parts must be files" }, 400);
    if (value.size > AGC_IMAGE_MAX_BYTES) return c.json({ error: `${value.name || "image"} is larger than 5 MB` }, 413);
    const head = new Uint8Array(await value.slice(0, 32).arrayBuffer());
    const ext = imageType(head);
    if (!ext) return c.json({ error: `${value.name || "image"} is not a PNG or JPEG image` }, 400);
    files.push({ name: value.name || `image.${ext}`, file: value, ext, size: pngSize(head) });
  }
  if (kind === "icon" && files.length !== 1) return c.json({ error: "send exactly one icon file" }, 400);
  if (kind === "screenshots" && (files.length < 1 || files.length > AGC_SCREENSHOT_MAX)) return c.json({ error: "send 1-10 screenshot files" }, 400);
  // HarmonyOS apps take a 1024×1024 icon; refuse early instead of leaving an orphaned upload.
  const iconSize = kind === "icon" ? files[0]?.size : null;
  if (iconSize && (iconSize.width !== 1024 || iconSize.height !== 1024)) return c.json({ error: `the icon is ${iconSize.width}×${iconSize.height}; AppGallery needs 1024×1024` }, 400);

  try {
    const { auth, externalAppId } = await resolveAgcExternalApp(c, { unique: true });
    const objectIds: string[] = [];
    for (const [index, file] of files.entries()) {
      const fileName = `${kind === "icon" ? "icon" : "screenshot"}-${lang}-${deviceType}-${index + 1}.${file.ext}`;
      const bytes = new Uint8Array(await file.file.arrayBuffer());
      const upload = await requestAgcUpload(auth, externalAppId, fileName, await sha256Hex(bytes), bytes.byteLength);
      await uploadAgcObject(upload, bytes, fetch, "image");
      objectIds.push(upload.objectId);
    }
    const entry = { lang, fileInfoList: [{ deviceType, objectIdList: objectIds, ...(kind === "screenshots" ? { showType } : {}) }] };
    await updateAgcFileInfo(auth, externalAppId, kind === "icon" ? { appIconList: [entry] } : { screenShotList: [entry] });
    await insertAuditLog(c.env.DB, c, { app_id: c.req.param("appId") ?? "", action: "agc_listing.images", payload: { agc_app_id: externalAppId, lang, kind, device_type: deviceType, show_type: kind === "screenshots" ? showType : null, count: files.length } });
    return c.json({
      agc_app_id: externalAppId, lang, kind, device_type: deviceType,
      images: files.map((file, index) => ({ file: file.name, bytes: file.file.size, ...file.size, object_id: objectIds[index] })),
      language: await readBackLanguage(auth, externalAppId, lang),
    });
  } catch (error) {
    return agcError(c, error, "AppGallery image upload failed");
  }
}

/** The listing draft's entry for one language after a write; null when the read fails (the write itself succeeded). */
async function readBackLanguage(auth: AgcAuth, appId: string, lang: string) {
  try {
    const info = await getAgcAppInfo(auth, appId, 1);
    const languages = Array.isArray(info.languages) ? info.languages as Array<Record<string, unknown>> : [];
    return languages.find((item) => item?.lang === lang) ?? null;
  } catch {
    return null;
  }
}

/** Attempts whose test version exists and was not yet submitted for review. */
const COPYABLE_STATES = new Set(["processing", "ready"]);

/**
 * POST — copy the store-listing draft (text, icon, screenshots per language and
 * device, device types) into the invitation-test version of a Hands
 * submission, then read that version back. Huawei checks these before it
 * accepts the invitation-test review ("version multidevice info is empty").
 */
export async function handleCopyAgcListingToTest(c: AdminContext) {
  const appId = c.req.param("appId") ?? "";
  const sub = await c.env.DB.prepare("SELECT state, external_app_id, external_version_id, external_package_id FROM market_submissions WHERE id=?1 AND app_id=?2")
    .bind(c.req.param("submissionId") ?? "", appId).first<{ state: string; external_app_id: string | null; external_version_id: string | null; external_package_id: string | null }>();
  if (!sub?.external_app_id || !sub.external_version_id) return c.json({ error: "submission not found or has no AGC test version" }, 404);
  if (!COPYABLE_STATES.has(sub.state)) return c.json({ error: "the listing can only be copied before the test version is submitted for review" }, 409);
  try {
    const auth = await resolveAgcAuth(c);
    const draft = await getAgcAppInfo(auth, sub.external_app_id, 1);
    const listing = testVersionListingFromDraft(draft);
    if (!listing.languages.some((l) => l.deviceMaterials?.some((m) => m.appIcon && m.screenShots?.length))) {
      return c.json({ error: "the store-listing draft has no icon and screenshots yet; fill it in with hands agc listing first" }, 409);
    }
    await updateAgcTestVersionListing(auth, sub.external_app_id, sub.external_version_id, sub.state === "ready" ? sub.external_package_id : null, listing);
    await insertAuditLog(c.env.DB, c, { app_id: appId, action: "agc_test.copy_listing", payload: {
      submission_id: c.req.param("submissionId"), version_id: sub.external_version_id,
      languages: listing.languages.map((l) => ({ lang: l.language, devices: (l.deviceMaterials ?? []).map((m) => m.deviceType) })),
      device_types: listing.deviceTypes.map((d) => d.deviceType),
      ext_info: Object.keys(listing.extInfo), countries: listing.distCountryList?.split(",").length ?? 0,
    } });
    let languages: unknown = null;
    try {
      const after = await getAgcAppInfo(auth, sub.external_app_id, 6, sub.external_version_id);
      languages = Array.isArray(after.languages) ? after.languages : null;
    } catch { /* the write succeeded; the caller can re-read with app-info */ }
    return c.json({
      agc_app_id: sub.external_app_id, version_id: sub.external_version_id,
      copied: listing.languages.map((l) => ({ lang: l.language, device_types: (l.deviceMaterials ?? []).map((m) => m.deviceType) })),
      device_types: listing.deviceTypes, ext_info: [...Object.keys(listing.extInfo), ...(listing.distCountryList ? ["distCountryList"] : [])], languages,
    });
  } catch (error) {
    return agcError(c, error, "Copying the listing to the AppGallery test version failed");
  }
}

/**
 * PUT { <app-info field>: value, … } — app-level store information of the
 * listing draft: categories, distribution countries, encryption, developer,
 * customer-service and review contacts, filing (备案) and AI declarations.
 * Unknown fields are refused. Huawei requires publishCountry and encrypted on
 * every update; when not given they are taken from the current draft, as are
 * the device types.
 */
export async function handleUpdateAgcListingInfo(c: AdminContext) {
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== "object" || Array.isArray(body)) return c.json({ error: "invalid request" }, 400);
  const allowed = new Set<string>(AGC_APP_INFO_FIELDS);
  const unknown = Object.keys(body).filter((key) => !allowed.has(key));
  if (unknown.length) return c.json({ error: `unknown or unsupported field: ${unknown[0]}` }, 400);
  const fields = Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined && v !== null)) as Partial<Record<AgcAppInfoField, unknown>>;
  if (Object.keys(fields).length === 0) return c.json({ error: "set at least one app info field" }, 400);
  for (const [key, value] of Object.entries(fields)) {
    const typeError = agcAppInfoTypeError(key, value);
    if (typeError) return c.json({ error: typeError }, 400);
  }
  // A value copied from a redacted read must never be written back as the placeholder.
  if (containsRedactedPlaceholder(fields)) return c.json({ error: "a value is a [redacted] placeholder; set that field explicitly" }, 400);
  if (fields.encrypted !== undefined && fields.encrypted !== 0 && fields.encrypted !== 1) return c.json({ error: "encrypted must be 0 or 1" }, 400);
  if (fields.publishCountry !== undefined && (typeof fields.publishCountry !== "string" || !fields.publishCountry.trim() || fields.publishCountry.trim() === "OTHER")) {
    return c.json({ error: "publishCountry must be comma-separated country codes (not only OTHER)" }, 400);
  }
  try {
    const { auth, externalAppId } = await resolveAgcExternalApp(c, { unique: true });
    const current = await getAgcAppInfo(auth, externalAppId, 1);
    const currentInfo = (current.appInfo && typeof current.appInfo === "object" ? current.appInfo : {}) as Record<string, unknown>;
    const publishCountry = fields.publishCountry ?? currentInfo.publishCountry;
    const encrypted = fields.encrypted ?? currentInfo.encrypted;
    if (typeof publishCountry !== "string" || !publishCountry.trim()) return c.json({ error: "publishCountry is required: AppGallery has none for this app yet" }, 400);
    if (encrypted !== 0 && encrypted !== 1) return c.json({ error: "encrypted is required: AppGallery has none for this app yet" }, 400);
    // Device types are sent back unchanged so an update that omits them cannot clear them.
    const deviceTypes = Array.isArray(currentInfo.deviceTypes) && currentInfo.deviceTypes.length ? { deviceTypes: currentInfo.deviceTypes } : {};
    await updateAgcAppInfo(auth, externalAppId, { ...deviceTypes, ...fields, publishCountry, encrypted });
    await insertAuditLog(c.env.DB, c, { app_id: c.req.param("appId") ?? "", action: "agc_listing.info", payload: { agc_app_id: externalAppId, fields: Object.keys(fields) } });
    let after: Record<string, unknown> | null = null;
    try {
      const info = (await getAgcAppInfo(auth, externalAppId, 1)).appInfo;
      after = info && typeof info === "object" ? info as Record<string, unknown> : null;
    } catch { /* the write succeeded */ }
    // Fields whose read-back value differs from what was sent (Huawei may ignore a field silently).
    const missing = after ? Object.keys(fields).filter((key) => canonicalJson(after![key]) !== canonicalJson((fields as Record<string, unknown>)[key])) : null;
    return c.json({ agc_app_id: externalAppId, updated: Object.keys(fields), not_kept: missing, app_info: after });
  } catch (error) {
    return agcError(c, error, "AppGallery app information update failed");
  }
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}
