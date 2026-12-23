const REQUEST_URL_BASE = "http://wbo";

/**
 * @param {string | string[] | undefined} header
 * @returns {string | undefined}
 */
function firstForwardedValue(header) {
  const value = Array.isArray(header) ? header[0] : header;
  return value?.split(",", 1)[0]?.trim();
}

/**
 * Resolve the public origin used in HTML links. A null result means the
 * selected headers did not describe an HTTP(S) origin.
 *
 * @param {import("node:http").IncomingMessage} request
 * @param {boolean} trustForwarded
 * @returns {string | null}
 */
export function requestOrigin(request, trustForwarded) {
  const protocol = (
    (trustForwarded &&
      firstForwardedValue(request.headers["x-forwarded-proto"])) ||
    ("encrypted" in request.socket && request.socket.encrypted
      ? "https"
      : "http")
  ).toLowerCase();
  const host =
    (trustForwarded &&
      firstForwardedValue(request.headers["x-forwarded-host"])) ||
    (request.headers.host ?? "localhost");
  if (
    (protocol !== "http" && protocol !== "https") ||
    !host ||
    /[\s,/\\?#@]/u.test(host)
  ) {
    return null;
  }
  return URL.parse(`${protocol}://${host}`)?.origin ?? null;
}

/**
 * @template T
 * @typedef {{ok: true, value: T} | {ok: false, reason: string}} ParseResult
 */

/**
 * @param {string | null | undefined} requestUrl
 * @returns {string}
 */
function normalizeTarget(requestUrl) {
  return typeof requestUrl === "string" && requestUrl !== "" ? requestUrl : "/";
}

/**
 * Parse a request target using the app's expected origin-form contract.
 *
 * @param {string | null | undefined} requestUrl
 * @returns {ParseResult<URL>}
 */
export function validateRequestUrl(requestUrl) {
  const target = normalizeTarget(requestUrl);
  if (!target.startsWith("/")) {
    return { ok: false, reason: "non_origin_form_request_target" };
  }
  if (target.startsWith("//")) {
    return { ok: false, reason: "invalid_request_target" };
  }

  try {
    return { ok: true, value: new URL(`${REQUEST_URL_BASE}${target}`) };
  } catch {
    return { ok: false, reason: "invalid_request_target" };
  }
}

/**
 * Tolerant parser used by observability code so malformed request targets do
 * not crash logging before the handler returns 400.
 *
 * @param {string | null | undefined} requestUrl
 * @returns {URL}
 */
export function parseRequestUrl(requestUrl) {
  const validated = validateRequestUrl(requestUrl);
  if (validated.ok) return validated.value;
  return new URL(`${REQUEST_URL_BASE}/`);
}

/** @param {import("../../types/server-runtime.d.ts").ServerConfig} config @param {string} pathname */
export function publicPath(config, pathname) {
  return `${config.BASE_PATH}${pathname}`;
}
