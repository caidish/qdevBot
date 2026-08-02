/**
 * JupyterLab URL construction. runtime.jupyterLabUrl carries a token in the
 * query (e.g. http://127.0.0.1:8888/lab?token=abc123) — file URLs must be
 * built by REPLACING the URL pathname and preserving query/hash, never by
 * string-appending after the token. Only loopback http(s) URLs are accepted,
 * matching the contract's local-server guarantee.
 */

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function parseLoopbackLabUrl(labUrl: string): URL | null {
  let url: URL;
  try {
    url = new URL(labUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (!LOOPBACK_HOSTS.has(url.hostname)) return null;
  return url;
}

/** "/lab/tree/<encoded labPath>" with the token query preserved. */
export function buildLabFileUrl(labUrl: string, labPath: string): string | null {
  const url = parseLoopbackLabUrl(labUrl);
  if (!url) return null;
  const segments = labPath
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment));
  url.pathname = segments.length > 0 ? `/lab/tree/${segments.join("/")}` : "/lab";
  return url.toString();
}

/**
 * JupyterLab single-document URL for an embedded Experiment notebook.
 * The /doc route starts with the side areas collapsed, so the notebook—not
 * File Browser—is the default WebView surface. A named workspace isolates
 * each Experiment's document/layout state: JupyterLab explicitly does not
 * support opening one workspace in multiple browser frames at once.
 */
export function buildLabDocumentUrl(
  labUrl: string,
  labPath: string,
  workspaceId?: string,
): string | null {
  const url = parseLoopbackLabUrl(labUrl);
  if (!url) return null;
  if (workspaceId !== undefined && !/^[A-Za-z0-9_-]{1,200}$/.test(workspaceId)) return null;
  const segments = labPath
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment));
  const workspacePath = workspaceId ? `/workspaces/${workspaceId}` : "";
  url.pathname = segments.length > 0
    ? `/doc${workspacePath}/tree/${segments.join("/")}`
    : `/doc${workspacePath}`;
  return url.toString();
}

/** The validated lab root URL (for the plain "Expand JupyterLab" view). */
export function labRootUrl(labUrl: string): string | null {
  const url = parseLoopbackLabUrl(labUrl);
  return url ? url.toString() : null;
}
