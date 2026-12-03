#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadConfig } from './config.js';

const USAGE = `Alliesense: two-way sync between HubSpot and Postgres.

  alliesense serve     Web page + sync (http://localhost:3940)
  alliesense demo      Try it with a simulated HubSpot and an embedded Postgres (no accounts needed)
  alliesense setup     Create or upgrade the tables in DATABASE_URL, then exit

Settings come from ./.env or the environment (see .env.example).
`;

const command = process.argv[2];
try {
  if (existsSync(resolve('.env'))) process.loadEnvFile(resolve('.env'));
  if (command === 'serve' || command === undefined) {
    const { serve } = await import('./server.js');
    await serve(loadConfig(process.env));
  } else if (command === 'demo') {
    // A separate folder and a made-up token: the demo never touches real data or a real HubSpot.
    const { serve } = await import('./server.js');
    // The simulated HubSpot lives in memory, so the demo starts fresh each time. Only a folder the demo made
    // itself (it holds a marker file) is ever cleared.
    const dir = resolve(process.env.DEMO_DATA_DIR ?? './data-demo');
    if (existsSync(dir)) {
      if (!existsSync(join(dir, '.alliesense-demo'))) throw new Error(`${dir} exists and is not a demo folder; set DEMO_DATA_DIR to an empty folder.`);
      rmSync(dir, { recursive: true, force: true });
    }
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '.alliesense-demo'), 'Created by alliesense demo; cleared on every demo start.\n');
    const env = { ...process.env, DATA_DIR: dir, DATABASE_URL: '', HUBSPOT_TOKEN: `demo-${randomBytes(8).toString('hex')}`, HUBSPOT_BASE_URL: 'https://api.hubapi.com', POLL_SECONDS: '10', SWEEP_MINUTES: '5' };
    await serve(loadConfig(env, true));
  } else if (command === 'setup') {
    const config = loadConfig(process.env);
    if (!config.databaseUrl) throw new Error('Set DATABASE_URL to the Postgres database to set up.');
    const { connect } = await import('./pg/index.js');
    const { loadMapping } = await import('./mapping.js');
    const { setupSchema } = await import('./schema.js');
    const sql = await connect({ databaseUrl: config.databaseUrl, caFile: config.databaseCaFile });
    await setupSchema(sql, loadMapping(config.mappingFile));
    await sql.close();
    console.log('Tables crm.companies and crm.contacts and the alliesense schema are ready.');
  } else {
    console.log(USAGE);
    process.exit(command === 'help' || command === '--help' ? 0 : 1);
  }
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
