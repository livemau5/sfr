import { execSync } from "child_process";
import { readFileSync } from "fs";
import { join } from "path";
import { homedir } from "os";

const MAX_RESPONSE_BYTES = 50_000;

export interface SfConfig {
  instanceUrl: string;
  accessToken: string;
  apiVersion: string;
}

/**
 * Resolve Salesforce connection config.
 * Priority: env vars (SF_INSTANCE_URL + SF_ACCESS_TOKEN) > SF CLI auto-detect (SF_ORG_ALIAS).
 */
export function resolveConfig(): SfConfig {
  const apiVersion = process.env.SF_API_VERSION ?? "66.0";

  // Option 1: Explicit env vars
  const instanceUrl = process.env.SF_INSTANCE_URL;
  const accessToken = process.env.SF_ACCESS_TOKEN;
  if (instanceUrl && accessToken) {
    return { instanceUrl: instanceUrl.replace(/\/$/, ""), accessToken, apiVersion };
  }

  // Option 2: SF CLI auto-detect
  const alias = process.env.SF_ORG_ALIAS;
  if (alias) {
    return { ...detectFromCli(alias), apiVersion };
  }

  // Option 3: Stored credentials from sfr CLI (~/.sfr/credentials.json)
  try {
    const sfrCreds = JSON.parse(
      readFileSync(join(homedir(), ".sfr", "credentials.json"), "utf-8")
    );
    if (sfrCreds.instanceUrl && sfrCreds.accessToken) {
      return {
        instanceUrl: (sfrCreds.instanceUrl as string).replace(/\/$/, ""),
        accessToken: sfrCreds.accessToken as string,
        apiVersion,
      };
    }
  } catch {
    // No stored credentials
  }

  console.error(
    "Error: No Salesforce credentials found.\n" +
      "Provide either:\n" +
      "  1. SF_INSTANCE_URL + SF_ACCESS_TOKEN environment variables, or\n" +
      "  2. SF_ORG_ALIAS environment variable (requires `sf` CLI authenticated), or\n" +
      "  3. Run `sfr auth login` to authenticate via OAuth"
  );
  process.exit(1);
}

/**
 * Run `sf org display` to extract instanceUrl + accessToken from the CLI.
 */
function detectFromCli(alias: string): { instanceUrl: string; accessToken: string } {
  try {
    const raw = execSync(`sf org display --target-org ${alias} --json`, {
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 15_000,
    });
    const parsed = JSON.parse(raw);
    const result = parsed.result;
    if (!result?.instanceUrl || !result?.accessToken) {
      throw new Error("Missing instanceUrl or accessToken in sf org display output");
    }
    return {
      instanceUrl: (result.instanceUrl as string).replace(/\/$/, ""),
      accessToken: result.accessToken as string,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Error: Failed to detect Salesforce org from alias "${alias}".\n${msg}`);
    process.exit(1);
  }
}

/**
 * Build a full URL for the Salesforce REST API.
 * Relative paths get `/services/data/v{version}` prepended.
 * Absolute paths starting with `/services/` are used as-is.
 */
export function buildUrl(
  config: SfConfig,
  path: string,
  params?: Record<string, string>
): string {
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const fullPath = normalizedPath.startsWith("/services/")
    ? normalizedPath
    : `/services/data/v${config.apiVersion}${normalizedPath}`;
  const url = new URL(`${config.instanceUrl}${fullPath}`);
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, value);
    }
  }
  return url.toString();
}

export function buildAuthHeader(config: SfConfig): string {
  return `Bearer ${config.accessToken}`;
}

export function formatResponse(data: unknown): string {
  const json = JSON.stringify(data, null, 2);
  if (json.length > MAX_RESPONSE_BYTES) {
    const truncated = json.slice(0, MAX_RESPONSE_BYTES);
    return (
      truncated +
      `\n\n... [Response truncated at ${MAX_RESPONSE_BYTES} bytes. Use SOQL LIMIT/OFFSET to paginate, or follow nextRecordsUrl for query results.]`
    );
  }
  return json;
}

export function formatError(status: number, body: unknown): string {
  // Salesforce returns errors as an array: [{message, errorCode}]
  if (Array.isArray(body)) {
    const messages = body.map(
      (e: { message?: string; errorCode?: string }) =>
        `${e.errorCode ?? "UNKNOWN"}: ${e.message ?? "Unknown error"}`
    );
    let msg = `Error ${status}:\n${messages.join("\n")}`;
    if (status === 401) msg += "\n\nHint: Your access token may be expired. Re-authenticate with `sf org login` or refresh SF_ACCESS_TOKEN.";
    if (status === 403) msg += "\n\nHint: Insufficient permissions. Check your user profile/permission sets.";
    return msg;
  }
  if (typeof body === "object" && body !== null) {
    const err = body as Record<string, unknown>;
    let msg = `Error ${status}: ${err.message ?? err.error ?? "Unknown error"}`;
    if (err.error_description) msg += `\n${err.error_description}`;
    if (status === 401) msg += "\n\nHint: Your access token may be expired. Re-authenticate with `sf org login` or refresh SF_ACCESS_TOKEN.";
    return msg;
  }
  return `Error ${status}: ${String(body)}`;
}
