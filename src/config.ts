import { z } from "zod";
import type { ViciApi } from "./adapters/vicidial.js";

const flag = (fallback: boolean) =>
  z
    .string()
    .optional()
    .transform((value) => {
      const text = value?.trim().toLowerCase();
      if (!text) return fallback;
      return text === "true" || text === "1" || text === "yes";
    });

const envSchema = z.object({
  DATABASE_URL: z.string().optional(),
  PORT: z.coerce.number().int().positive().default(3000),
  NODE_ENV: z.string().default("development"),
  ADMIN_EMAIL: z.string().optional(),
  ADMIN_PASSWORD: z.string().optional(),
  ADMIN_NAME: z.string().optional(),
  // Off unless someone turns it on. No adapter may write to or spend on an outside system
  // without checking this first.
  EXTERNAL_WRITES_ENABLED: flag(false),
  APPROVALS_REQUIRE_SECOND_PERSON: flag(false),
  MAX_UPLOAD_MB: z.coerce.number().positive().default(25),
  MAX_IMPORT_ROWS: z.coerce.number().int().positive().default(100_000),
  // Read-only access to Octoparse: list tasks and read the rows they collected.
  OCTOPARSE_API_KEY: z.string().optional(),
  // Apify, for enrichment. A run spends money, and only starts after an admin approved it.
  APIFY_API_TOKEN: z.string().optional(),
  // VICIdial's Non-Agent API (the address ends in non_agent_api.php) and an API user. Used to look
  // up whether a phone number is already in VICIdial. All three are needed, or the check is off.
  VICI_API_URL: z.string().optional(),
  VICI_API_USER: z.string().optional(),
  VICI_API_PASS: z.string().optional(),
});

export type Config = {
  databaseUrl: string | null;
  port: number;
  production: boolean;
  adminEmail: string | null;
  adminPassword: string | null;
  adminName: string | null;
  externalWritesEnabled: boolean;
  requireSecondApprover: boolean;
  maxUploadBytes: number;
  maxImportRows: number;
  octoparseApiKey: string | null;
  apifyApiToken: string | null;
  viciApi: ViciApi | null;
};

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = envSchema.parse(env);
  const production = parsed.NODE_ENV === "production";
  const databaseUrl = parsed.DATABASE_URL?.trim() || null;

  if (production && !databaseUrl) {
    throw new Error("DATABASE_URL is required in production. The file database is for local work only.");
  }

  const viciUrl = parsed.VICI_API_URL?.trim() || "";
  const viciUser = parsed.VICI_API_USER?.trim() || "";
  const viciPass = parsed.VICI_API_PASS || "";

  return {
    databaseUrl,
    port: parsed.PORT,
    production,
    adminEmail: parsed.ADMIN_EMAIL?.trim().toLowerCase() || null,
    adminPassword: parsed.ADMIN_PASSWORD || null,
    adminName: parsed.ADMIN_NAME?.trim() || null,
    externalWritesEnabled: parsed.EXTERNAL_WRITES_ENABLED,
    requireSecondApprover: parsed.APPROVALS_REQUIRE_SECOND_PERSON,
    maxUploadBytes: Math.floor(parsed.MAX_UPLOAD_MB * 1024 * 1024),
    maxImportRows: parsed.MAX_IMPORT_ROWS,
    octoparseApiKey: parsed.OCTOPARSE_API_KEY?.trim() || null,
    apifyApiToken: parsed.APIFY_API_TOKEN?.trim() || null,
    viciApi: /^https?:\/\//i.test(viciUrl) && viciUser && viciPass ? { url: viciUrl, user: viciUser, pass: viciPass } : null,
  };
}

export function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    databaseUrl: null,
    port: 0,
    production: false,
    adminEmail: null,
    adminPassword: null,
    adminName: null,
    externalWritesEnabled: false,
    requireSecondApprover: false,
    maxUploadBytes: 25 * 1024 * 1024,
    maxImportRows: 100_000,
    octoparseApiKey: null,
    apifyApiToken: null,
    viciApi: null,
    ...overrides,
  };
}
