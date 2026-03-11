import { createServer, type IncomingMessage, type ServerResponse } from "http";
import { exec } from "child_process";
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  existsSync,
  unlinkSync,
} from "fs";
import { join } from "path";
import { homedir, platform } from "os";

const CONFIG_DIR = join(homedir(), ".sfr");
const CONFIG_FILE = join(CONFIG_DIR, "config.json");
const CREDS_FILE = join(CONFIG_DIR, "credentials.json");
const CALLBACK_PORT = 8484;
const REDIRECT_URI = `http://localhost:${CALLBACK_PORT}/callback`;

export interface SfrConfig {
  clientId: string;
  clientSecret: string;
  loginUrl: string;
}

export interface SfrCredentials {
  instanceUrl: string;
  accessToken: string;
  refreshToken: string;
  issuedAt: string;
}

function ensureConfigDir(): void {
  if (!existsSync(CONFIG_DIR)) {
    mkdirSync(CONFIG_DIR, { recursive: true });
  }
}

export function loadConfig(): SfrConfig | null {
  try {
    return JSON.parse(readFileSync(CONFIG_FILE, "utf-8"));
  } catch {
    return null;
  }
}

function saveConfig(config: SfrConfig): void {
  ensureConfigDir();
  writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), "utf-8");
}

export function loadCredentials(): SfrCredentials | null {
  try {
    return JSON.parse(readFileSync(CREDS_FILE, "utf-8"));
  } catch {
    return null;
  }
}

function saveCredentials(creds: SfrCredentials): void {
  ensureConfigDir();
  writeFileSync(CREDS_FILE, JSON.stringify(creds, null, 2), {
    mode: 0o600,
    encoding: "utf-8",
  });
}

function openBrowser(url: string): void {
  const plat = platform();
  const cmd =
    plat === "darwin" ? "open" : plat === "win32" ? "start" : "xdg-open";
  exec(`${cmd} "${url}"`);
}

function waitForCallback(): Promise<string> {
  return new Promise((resolve, reject) => {
    const server = createServer(
      (req: IncomingMessage, res: ServerResponse) => {
        const url = new URL(req.url!, `http://localhost:${CALLBACK_PORT}`);

        if (url.pathname === "/callback") {
          const code = url.searchParams.get("code");
          const error = url.searchParams.get("error");
          const errorDesc = url.searchParams.get("error_description");

          if (error) {
            res.writeHead(200, { "Content-Type": "text/html" });
            res.end(
              `<html><body><h2>Authentication failed</h2><p>${errorDesc ?? error}</p><p>You can close this window.</p></body></html>`
            );
            server.close();
            reject(new Error(`OAuth error: ${error} — ${errorDesc ?? ""}`));
            return;
          }

          if (code) {
            res.writeHead(200, { "Content-Type": "text/html" });
            res.end(
              "<html><body><h2>Authentication successful!</h2><p>You can close this window and return to the terminal.</p></body></html>"
            );
            server.close();
            resolve(code);
            return;
          }
        }

        res.writeHead(404);
        res.end();
      }
    );

    server.listen(CALLBACK_PORT, () => {
      setTimeout(() => {
        server.close();
        reject(new Error("Authentication timed out (2 minutes). Try again."));
      }, 120_000);
    });

    server.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE") {
        reject(
          new Error(
            `Port ${CALLBACK_PORT} is in use. Close the process using it and try again.`
          )
        );
      } else {
        reject(err);
      }
    });
  });
}

export async function login(options: {
  sandbox?: boolean;
  loginUrl?: string;
  clientId?: string;
  clientSecret?: string;
}): Promise<void> {
  const stored = loadConfig();
  const clientId = options.clientId ?? stored?.clientId;
  const clientSecret = options.clientSecret ?? stored?.clientSecret;

  if (!clientId || !clientSecret) {
    console.log(
      `\nNo Connected App credentials found.\n` +
        `To authenticate, you need a Salesforce Connected App:\n\n` +
        `  1. In Salesforce Setup, search for "App Manager"\n` +
        `  2. Click "New Connected App"\n` +
        `  3. Fill in:\n` +
        `     - Connected App Name: sfr CLI\n` +
        `     - API Name: sfr_CLI\n` +
        `     - Contact Email: your email\n` +
        `  4. Check "Enable OAuth Settings"\n` +
        `  5. Callback URL: ${REDIRECT_URI}\n` +
        `  6. Selected OAuth Scopes:\n` +
        `     - Access the identity URL service (id, profile, email, address, phone)\n` +
        `     - Manage user data via APIs (api)\n` +
        `     - Perform requests at any time (refresh_token, offline_access)\n` +
        `  7. Save and wait a few minutes for propagation\n` +
        `  8. Get your Consumer Key and Consumer Secret from "Manage Consumer Details"\n\n` +
        `Then run:\n` +
        `  sfr auth login --client-id YOUR_KEY --client-secret YOUR_SECRET\n` +
        `  sfr auth login --client-id YOUR_KEY --client-secret YOUR_SECRET --sandbox\n`
    );
    return;
  }

  const loginUrl =
    options.loginUrl ??
    (options.sandbox
      ? "https://test.salesforce.com"
      : stored?.loginUrl ?? "https://login.salesforce.com");

  // Save for future use
  saveConfig({ clientId, clientSecret, loginUrl });

  const authUrl =
    `${loginUrl}/services/oauth2/authorize` +
    `?response_type=code` +
    `&client_id=${encodeURIComponent(clientId)}` +
    `&redirect_uri=${encodeURIComponent(REDIRECT_URI)}` +
    `&scope=${encodeURIComponent("api refresh_token id")}`;

  console.log("Opening browser for Salesforce login...");
  console.log(`If the browser doesn't open, visit:\n${authUrl}\n`);
  openBrowser(authUrl);

  let code: string;
  try {
    code = await waitForCallback();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }

  console.log("Exchanging authorization code for tokens...");
  const tokenBody = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: REDIRECT_URI,
  });

  const response = await fetch(`${loginUrl}/services/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: tokenBody.toString(),
  });

  if (!response.ok) {
    const err = await response.text();
    console.error(`Authentication failed: ${err}`);
    process.exit(1);
  }

  const data = (await response.json()) as {
    access_token: string;
    refresh_token: string;
    instance_url: string;
    issued_at: string;
  };

  saveCredentials({
    instanceUrl: data.instance_url,
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    issuedAt: new Date(parseInt(data.issued_at)).toISOString(),
  });

  console.log(`\nAuthenticated successfully!`);
  console.log(`Instance: ${data.instance_url}`);
  console.log(`Credentials saved to ${CREDS_FILE}`);
}

export async function logout(): Promise<void> {
  if (existsSync(CREDS_FILE)) {
    unlinkSync(CREDS_FILE);
    console.log("Credentials removed.");
  } else {
    console.log("No stored credentials found.");
  }
}

export async function authStatus(): Promise<void> {
  const config = loadConfig();
  const creds = loadCredentials();

  if (!config) {
    console.log(
      "No Connected App configured. Run: sfr auth login --client-id <id> --client-secret <secret>"
    );
    return;
  }

  console.log(`Connected App: configured`);
  console.log(`Login URL:     ${config.loginUrl}`);

  if (!creds) {
    console.log(`Status:        Not authenticated. Run: sfr auth login`);
    return;
  }

  console.log(`Instance:      ${creds.instanceUrl}`);
  console.log(`Authenticated: ${creds.issuedAt}`);

  try {
    const res = await fetch(
      `${creds.instanceUrl}/services/data/v66.0/limits`,
      { headers: { Authorization: `Bearer ${creds.accessToken}` } }
    );
    if (res.ok) {
      console.log(`Token:         valid`);
    } else if (res.status === 401) {
      console.log(
        `Token:         expired (will auto-refresh on next command)`
      );
    } else {
      console.log(`Token:         unknown status (${res.status})`);
    }
  } catch {
    console.log(`Token:         unable to verify (connection error)`);
  }
}

export async function refreshAccessToken(): Promise<SfrCredentials | null> {
  const config = loadConfig();
  const creds = loadCredentials();
  if (!config || !creds?.refreshToken) return null;

  try {
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: creds.refreshToken,
      client_id: config.clientId,
      client_secret: config.clientSecret,
    });

    const res = await fetch(`${config.loginUrl}/services/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });

    if (!res.ok) return null;

    const data = (await res.json()) as {
      access_token: string;
      instance_url: string;
      issued_at: string;
    };

    const newCreds: SfrCredentials = {
      instanceUrl: data.instance_url,
      accessToken: data.access_token,
      refreshToken: creds.refreshToken,
      issuedAt: new Date(parseInt(data.issued_at)).toISOString(),
    };

    saveCredentials(newCreds);
    return newCreds;
  } catch {
    return null;
  }
}
