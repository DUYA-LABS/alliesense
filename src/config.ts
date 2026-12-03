import { z } from 'zod';
import type { Policy } from './sync/merge.js';

export type Config = {
  port: number;
  dataDir: string;
  publicUrl: string | null;
  allowedHosts: string[];
  trustProxy: boolean;
  /** A real Postgres (Supabase or any other). Without it, an embedded Postgres in DATA_DIR/pg. */
  databaseUrl: string | null;
  databaseCaFile: string | null;
  hubspot: { token: string; baseUrl: string } | null;
  pollSeconds: number;
  pushSeconds: number;
  sweepMinutes: number;
  policy: Policy;
  propagateDeletes: boolean;
  mappingFile: string | null;
  /** Set by "alliesense demo": HubSpot is the built-in simulator. */
  simulated: boolean;
};

const opt = z.string().trim().min(1).optional();
const bool = z.enum(['true', 'false', '1', '0']).default('false').transform((v) => v === 'true' || v === '1');

const schema = z.object({
  PORT: z.coerce.number().int().positive().default(3940),
  DATA_DIR: z.string().default('./data'),
  PUBLIC_URL: z.url({ error: 'PUBLIC_URL must be a full address like https://sync.example.com' }).optional(),
  ALLOWED_HOSTS: opt,
  TRUST_PROXY: bool,
  DATABASE_URL: z.string().trim().regex(/^postgres(ql)?:\/\//, 'DATABASE_URL must start with postgres:// or postgresql://').optional(),
  DATABASE_CA_FILE: opt,
  HUBSPOT_TOKEN: opt,
  HUBSPOT_BASE_URL: z.url().default('https://api.hubapi.com'),
  POLL_SECONDS: z.coerce.number().int().min(10).max(3600).default(60),
  PUSH_SECONDS: z.coerce.number().int().min(1).max(600).default(3),
  SWEEP_MINUTES: z.coerce.number().int().min(5).max(1440).default(60),
  CONFLICT_POLICY: z.enum(['newest-wins', 'hubspot-wins', 'postgres-wins']).default('newest-wins'),
  PROPAGATE_DELETES: bool,
  MAPPING_FILE: opt,
});

export function loadConfig(env: Record<string, string | undefined>, simulated = false): Config {
  const clean = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v.trim() !== ''));
  const parsed = schema.safeParse(clean);
  // Messages name the setting, never its value (DATABASE_URL and HUBSPOT_TOKEN hold secrets).
  if (!parsed.success) throw new Error(`Invalid configuration:\n${parsed.error.issues.map((i) => `- ${i.path.join('.')}: ${i.message}`).join('\n')}`);
  const e = parsed.data;
  return {
    port: e.PORT,
    dataDir: e.DATA_DIR,
    publicUrl: e.PUBLIC_URL?.replace(/\/+$/, '') ?? null,
    allowedHosts: [...(e.ALLOWED_HOSTS ?? '').split(',').map((s) => s.trim()).filter(Boolean), ...(e.PUBLIC_URL ? [new URL(e.PUBLIC_URL).hostname] : [])],
    trustProxy: e.TRUST_PROXY,
    databaseUrl: e.DATABASE_URL ?? null,
    databaseCaFile: e.DATABASE_CA_FILE ?? null,
    hubspot: e.HUBSPOT_TOKEN ? { token: e.HUBSPOT_TOKEN, baseUrl: e.HUBSPOT_BASE_URL } : null,
    pollSeconds: e.POLL_SECONDS,
    pushSeconds: e.PUSH_SECONDS,
    sweepMinutes: e.SWEEP_MINUTES,
    policy: e.CONFLICT_POLICY,
    propagateDeletes: e.PROPAGATE_DELETES,
    mappingFile: e.MAPPING_FILE ?? null,
    simulated,
  };
}
