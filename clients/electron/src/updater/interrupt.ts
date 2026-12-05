// Why a patch download did not finish, as a closed class, from its error's
// text. The text itself stays local (the fallback event's `detail`); the class
// and the HTTP status are safe to report.
//
// Same classification as Raft Desktop's update trace, so the two agree on
// what an `interrupt` means.

/**
 * Why a download did not finish:
 *   - `stalled`: no response data for the request's idle timeout;
 *   - `timeout`: the network stack's own timeout;
 *   - `network`: connection refused, DNS, offline;
 *   - `connection_reset`: the connection was reset or closed under the request;
 *   - `tls`: the TLS handshake or certificate check failed;
 *   - `proxy`: the proxy refused or could not carry the request;
 *   - `http_status`: the server answered 4xx / 5xx (`httpStatus` says which);
 *   - `disk` / `permission`: the file could not be written;
 *   - `integrity`: what arrived was not the expected hash;
 *   - `unknown`: anything else.
 */
export type PatchDownloadInterrupt =
  | "stalled"
  | "timeout"
  | "network"
  | "connection_reset"
  | "tls"
  | "proxy"
  | "http_status"
  | "disk"
  | "permission"
  | "integrity"
  | "unknown";

// electron-updater's HttpError (builder-util-runtime createHttpError): "<status> <reason>\nHeaders: {...}"
// (the reason may be empty on HTTP/2). The headers are the server's words, not the failure's: nothing
// after the status is read for a class. Without the Headers line, only a bare "<status> <Reason Phrase>"
// counts, so text that merely starts with a number ("500 ms without data") is not a status.
const LEADING_HTTP_STATUS = /^\s*([45]\d\d)(?: [^\r\n]*)?\r?\nHeaders:|^\s*([45]\d\d)(?: [A-Z][A-Za-z'-]*(?: [A-Za-z'-]+)*)?\s*$/;
const HTTP_STATUS_IN_TEXT = /\bstatus(?: ?code)?:? ([45]\d\d)\b|HttpError:? ([45]\d\d)\b/i;
const TLS_FAILURE = /ERR_CERT_|ERR_SSL_|ERR_BAD_SSL_CLIENT_AUTH_CERT|UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT|CERT_HAS_EXPIRED|certificate|\bSSL\b|\bTLS\b/i;
const PROXY_FAILURE = /ERR_PROXY_|ERR_TUNNEL_CONNECTION_FAILED|ERR_MANDATORY_PROXY_CONFIGURATION_FAILED|\bproxy\b/i;
const CONNECTION_RESET = /ECONNRESET|ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|socket hang up/i;

/** Why a download did not finish, from its error's text. */
export function downloadInterruptReason(message: string): PatchDownloadInterrupt {
  if (LEADING_HTTP_STATUS.test(message)) return "http_status";
  // An idle timeout on the request (no response data for a while) is a stall, not the network stack's timeout.
  if (/idle timeout|stopped making progress|no progress/i.test(message)) return "stalled";
  if (/ENOSPC|no space left/i.test(message)) return "disk";
  if (/EACCES|EPERM|EROFS|permission denied|read-only file system/i.test(message)) return "permission";
  if (/sha512|checksum|integrity/i.test(message)) return "integrity";
  if (/timed? ?out|ETIMEDOUT|ERR_TIMED_OUT/i.test(message)) return "timeout";
  if (/HttpError/i.test(message) || HTTP_STATUS_IN_TEXT.test(message)) return "http_status";
  // A TLS-inspecting proxy or antivirus shows up as one of these three, where a plain outage stays network.
  if (TLS_FAILURE.test(message)) return "tls";
  if (PROXY_FAILURE.test(message)) return "proxy";
  if (CONNECTION_RESET.test(message)) return "connection_reset";
  if (/net::|ENOTFOUND|ECONN|EAI_AGAIN|ENETUNREACH|EPIPE|aborted/i.test(message)) return "network";
  return "unknown";
}

/** The HTTP status (400-599) a download's error carries, if any: the number only. */
export function downloadHttpStatusCode(message: string): number | undefined {
  const lead = LEADING_HTTP_STATUS.exec(message);
  const m = lead ? [lead[0], lead[1] ?? lead[2]] : HTTP_STATUS_IN_TEXT.exec(message);
  const code = m ? Number(m[1] ?? m[2]) : NaN;
  return Number.isInteger(code) && code >= 400 && code <= 599 ? code : undefined;
}
