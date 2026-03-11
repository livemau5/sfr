#!/usr/bin/env node

import { Command } from "commander";
import {
  login,
  logout,
  authStatus,
  loadCredentials,
  refreshAccessToken,
} from "./auth.js";
import { buildUrl, formatError } from "./utils.js";
import type { SfConfig } from "./utils.js";
import { API_CATALOG, ALL_TAGS, TAG_DESCRIPTIONS } from "./api-catalog.js";

// ─── Auth-aware GET helper ────────────────────────────────────────────

function getConfig(): SfConfig {
  const creds = loadCredentials();
  if (!creds) {
    console.error("Not authenticated. Run: sfr auth login");
    process.exit(1);
  }
  return {
    instanceUrl: creds.instanceUrl,
    accessToken: creds.accessToken,
    apiVersion: process.env.SF_API_VERSION ?? "66.0",
  };
}

async function sfGet(
  path: string,
  params?: Record<string, string>
): Promise<unknown> {
  const config = getConfig();
  const url = buildUrl(config, path, params);
  const headers = {
    Authorization: `Bearer ${config.accessToken}`,
    "Content-Type": "application/json",
  };

  let res = await fetch(url, { method: "GET", headers });

  // Auto-refresh on 401
  if (res.status === 401) {
    const refreshed = await refreshAccessToken();
    if (refreshed) {
      headers.Authorization = `Bearer ${refreshed.accessToken}`;
      res = await fetch(url, { method: "GET", headers });
    }
    if (res.status === 401) {
      console.error("Session expired. Run: sfr auth login");
      process.exit(1);
    }
  }

  const ct = res.headers.get("content-type") ?? "";
  const data = ct.includes("json") ? await res.json() : await res.text();

  if (!res.ok) {
    console.error(formatError(res.status, data));
    process.exit(1);
  }

  return data;
}

function output(data: unknown): void {
  console.log(JSON.stringify(data, null, 2));
}

// ─── CLI definition ───────────────────────────────────────────────────

const program = new Command();
program
  .name("sfr")
  .description("Read-only Salesforce CLI — query, explore, and inspect your org without risk of modification.")
  .version("1.0.0");

// ─── Auth commands ────────────────────────────────────────────────────

const auth = program
  .command("auth")
  .description("Manage Salesforce authentication");

auth
  .command("login")
  .description("Authenticate with Salesforce via OAuth (opens browser)")
  .option("--sandbox", "Use sandbox login URL (test.salesforce.com)")
  .option("--login-url <url>", "Custom login URL (e.g., your My Domain URL)")
  .option("--client-id <id>", "Connected App Consumer Key")
  .option("--client-secret <secret>", "Connected App Consumer Secret")
  .action(login);

auth
  .command("logout")
  .description("Remove stored credentials")
  .action(logout);

auth
  .command("status")
  .description("Show current authentication status and test token")
  .action(authStatus);

// ─── Query & Search ───────────────────────────────────────────────────

program
  .command("query <soql>")
  .description('Execute a SOQL query (e.g., sfr query "SELECT Id, Name FROM Account LIMIT 5")')
  .action(async (soql: string) => {
    output(await sfGet("/query", { q: soql }));
  });

program
  .command("search <sosl>")
  .description('Execute a SOSL search (e.g., sfr search "FIND {Acme} RETURNING Account(Id,Name)")')
  .action(async (sosl: string) => {
    output(await sfGet("/search", { q: sosl }));
  });

// ─── Records ──────────────────────────────────────────────────────────

program
  .command("get <object> <id>")
  .description("Get a record by SObject type and ID")
  .option("-f, --fields <fields>", "Comma-separated fields to return")
  .action(async (object: string, id: string, opts: { fields?: string }) => {
    const params: Record<string, string> = {};
    if (opts.fields) params.fields = opts.fields;
    output(await sfGet(`/sobjects/${object}/${id}`, params));
  });

program
  .command("related <object> <id> <relationship>")
  .description('Get related records (e.g., sfr related Account 001xx Contacts)')
  .option("-f, --fields <fields>", "Comma-separated fields to return")
  .action(async (object: string, id: string, relationship: string, opts: { fields?: string }) => {
    const params: Record<string, string> = {};
    if (opts.fields) params.fields = opts.fields;
    output(await sfGet(`/sobjects/${object}/${id}/${relationship}`, params));
  });

// ─── Metadata ─────────────────────────────────────────────────────────

program
  .command("objects")
  .description("List all SObject types in the org")
  .action(async () => {
    output(await sfGet("/sobjects"));
  });

program
  .command("describe <object>")
  .description("Get full metadata for an SObject (fields, record types, relationships)")
  .action(async (object: string) => {
    output(await sfGet(`/sobjects/${object}/describe`));
  });

program
  .command("field <object> <field>")
  .description("Get detailed metadata for a specific field on an SObject")
  .action(async (object: string, fieldName: string) => {
    const data = (await sfGet(`/sobjects/${object}/describe`)) as {
      fields?: Array<{ name: string }>;
    };
    const field = data.fields?.find(
      (f) => f.name.toLowerCase() === fieldName.toLowerCase()
    );
    if (!field) {
      console.error(
        `Field "${fieldName}" not found on ${object}. Run: sfr describe ${object}`
      );
      process.exit(1);
    }
    output(field);
  });

program
  .command("record-types <object>")
  .description("List record types for an SObject")
  .action(async (object: string) => {
    const data = (await sfGet(`/sobjects/${object}/describe`)) as {
      recordTypeInfos?: unknown[];
    };
    output(data.recordTypeInfos ?? []);
  });

// ─── Org info ─────────────────────────────────────────────────────────

program
  .command("limits")
  .description("Get org limits and current API usage")
  .action(async () => {
    output(await sfGet("/limits"));
  });

program
  .command("org")
  .description("Get basic org information")
  .action(async () => {
    output(
      await sfGet("/query", {
        q: "SELECT Id, Name, OrganizationType, InstanceName, IsSandbox, LanguageLocaleKey, DefaultLocaleSidKey, TimeZoneSidKey FROM Organization LIMIT 1",
      })
    );
  });

program
  .command("count")
  .description("Get approximate record counts per SObject type")
  .argument("[types]", "Comma-separated SObject types (e.g., Account,Contact)")
  .action(async (types?: string) => {
    const params: Record<string, string> = {};
    if (types) params.sObjects = types;
    output(await sfGet("/limits/recordCount", params));
  });

// ─── Users & Profiles ─────────────────────────────────────────────────

program
  .command("users")
  .description("List Salesforce users")
  .option("-a, --all", "Include inactive users")
  .option("-l, --limit <n>", "Max users to return", "50")
  .action(async (opts: { all?: boolean; limit: string }) => {
    let soql =
      "SELECT Id, Name, Username, Email, Profile.Name, UserRole.Name, IsActive, LastLoginDate FROM User";
    if (!opts.all) soql += " WHERE IsActive = true";
    soql += ` ORDER BY Name ASC LIMIT ${opts.limit}`;
    output(await sfGet("/query", { q: soql }));
  });

program
  .command("profiles")
  .description("List user profiles")
  .option("-l, --limit <n>", "Max profiles to return", "50")
  .action(async (opts: { limit: string }) => {
    output(
      await sfGet("/query", {
        q: `SELECT Id, Name, UserLicense.Name, UserType FROM Profile ORDER BY Name ASC LIMIT ${opts.limit}`,
      })
    );
  });

// ─── Reports & Dashboards ─────────────────────────────────────────────

program
  .command("reports")
  .description("List Salesforce reports")
  .option("--folder <name>", "Filter by folder name")
  .option("-l, --limit <n>", "Max reports to return", "20")
  .action(async (opts: { folder?: string; limit: string }) => {
    let soql =
      "SELECT Id, Name, DeveloperName, FolderName, Format, LastRunDate FROM Report";
    if (opts.folder) {
      soql += ` WHERE FolderName = '${opts.folder.replace(/'/g, "\\'")}'`;
    }
    soql += ` ORDER BY LastRunDate DESC NULLS LAST LIMIT ${opts.limit}`;
    output(await sfGet("/query", { q: soql }));
  });

program
  .command("report <id>")
  .description("Run a report and get results")
  .action(async (id: string) => {
    output(await sfGet(`/analytics/reports/${id}`));
  });

program
  .command("dashboards")
  .description("List Salesforce dashboards")
  .option("-l, --limit <n>", "Max dashboards to return", "20")
  .action(async (opts: { limit: string }) => {
    output(await sfGet("/analytics/dashboards", { pageSize: opts.limit }));
  });

program
  .command("dashboard <id>")
  .description("Get dashboard details and component data")
  .action(async (id: string) => {
    output(await sfGet(`/analytics/dashboards/${id}`));
  });

// ─── Recent & Misc ────────────────────────────────────────────────────

program
  .command("recent")
  .description("Get recently viewed records")
  .option("-l, --limit <n>", "Max records to return", "20")
  .action(async (opts: { limit: string }) => {
    output(await sfGet("/recent", { limit: opts.limit }));
  });

program
  .command("versions")
  .description("List available Salesforce REST API versions")
  .action(async () => {
    output(await sfGet("/services/data/"));
  });

// ─── Raw execute ──────────────────────────────────────────────────────

program
  .command("execute <path>")
  .description('Execute a raw GET request to any API path (e.g., sfr execute /sobjects/Account/describe)')
  .option("-p, --param <kv...>", "Query params as key=value pairs")
  .action(async (path: string, opts: { param?: string[] }) => {
    const params: Record<string, string> = {};
    if (opts.param) {
      for (const kv of opts.param) {
        const eq = kv.indexOf("=");
        if (eq > 0) {
          params[kv.slice(0, eq)] = kv.slice(eq + 1);
        }
      }
    }
    output(await sfGet(path, Object.keys(params).length > 0 ? params : undefined));
  });

// ─── API catalog search ──────────────────────────────────────────────

program
  .command("catalog")
  .description("Search the Salesforce REST API endpoint catalog")
  .argument("[query]", "Search text (path, summary, or tag)")
  .option("-t, --tag <tag>", "Filter by API category")
  .option("-l, --limit <n>", "Max results", "20")
  .action(async (query?: string, opts?: { tag?: string; limit: string }) => {
    const limit = parseInt(opts?.limit ?? "20");

    // Overview mode
    if (!query && !opts?.tag) {
      const tagCounts = new Map<string, number>();
      for (const entry of API_CATALOG) {
        tagCounts.set(entry.tag, (tagCounts.get(entry.tag) ?? 0) + 1);
      }
      console.log(
        `\nSalesforce REST API (read-only) — ${API_CATALOG.length} GET endpoints across ${ALL_TAGS.length} categories\n`
      );
      for (const tag of ALL_TAGS) {
        const count = tagCounts.get(tag) ?? 0;
        const desc = TAG_DESCRIPTIONS[tag] ?? "";
        console.log(
          `  ${tag.padEnd(22)} (${String(count).padStart(2)})  ${desc}`
        );
      }
      console.log(
        `\nUse: sfr catalog <query> or sfr catalog --tag <tag>`
      );
      return;
    }

    let results = [...API_CATALOG];

    if (opts?.tag) {
      const tagLower = opts.tag.toLowerCase();
      results = results.filter((e) => e.tag.toLowerCase() === tagLower);
      if (results.length === 0) {
        console.error(
          `No endpoints for tag "${opts.tag}". Available: ${ALL_TAGS.join(", ")}`
        );
        return;
      }
    }

    if (query) {
      const q = query.toLowerCase();
      const words = q.split(/\s+/).filter(Boolean);
      const scored = results
        .map((entry) => {
          let score = 0;
          const path = entry.path.toLowerCase();
          const summary = entry.summary.toLowerCase();
          const tag = entry.tag.toLowerCase();
          if (path.includes(q)) score += 10;
          if (summary.includes(q)) score += 8;
          if (tag.includes(q)) score += 5;
          for (const w of words) {
            if (path.includes(w)) score += 3;
            if (summary.includes(w)) score += 3;
            if (tag.includes(w)) score += 2;
          }
          return { entry, score };
        })
        .filter(({ score }) => score > 0)
        .sort((a, b) => b.score - a.score);
      results = scored.map(({ entry }) => entry);
    }

    const total = results.length;
    results = results.slice(0, limit);

    if (results.length === 0) {
      console.log(
        `No endpoints found. Try: sfr catalog --tag <tag>\nTags: ${ALL_TAGS.join(", ")}`
      );
      return;
    }

    const header =
      total > results.length
        ? `Found ${total} endpoints (showing ${results.length}):\n`
        : `Found ${results.length} endpoint${results.length === 1 ? "" : "s"}:\n`;

    console.log(header);
    for (const e of results) {
      console.log(`  GET ${e.path}`);
      console.log(`      ${e.summary}`);
      if (e.pathParams.length > 0) {
        console.log(`      Path params: ${e.pathParams.join(", ")}`);
      }
      if (e.queryParams.length > 0) {
        console.log(`      Query params: ${e.queryParams.join(", ")}`);
      }
      console.log();
    }
  });

program.parse();
