// Full Supabase backup -> one ZIP on your laptop.
// Contains: every table in the public schema (JSON) + every file in every Storage bucket.
//
// Usage:  npm run backup
// Needs in .env:
//   VITE_SUPABASE_URL=...
//   SUPABASE_SERVICE_ROLE_KEY=...   (Dashboard > Project Settings > API > service_role)
// Never prefix the service role key with VITE_ (it would be exposed to the browser).

import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import { createClient } from '@supabase/supabase-js';

// Minimal .env loader (no extra dependency)
// .env.backup (git-ignored) holds the secret key; .env holds the URL.
for (const file of ['.env.backup', '.env']) {
  if (!fs.existsSync(file)) continue;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
}

const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) {
  console.error('Missing VITE_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in .env');
  process.exit(1);
}

const supabase = createClient(url, key, { auth: { persistSession: false } });
const zip = new JSZip();
const PAGE = 1000;

// ---------- Tables ----------
async function listTables() {
  // PostgREST publishes its schema as OpenAPI at /rest/v1/
  const res = await fetch(`${url}/rest/v1/`, { headers: { apikey: key, Authorization: `Bearer ${key}` } });
  if (!res.ok) throw new Error(`Could not list tables: HTTP ${res.status}`);
  const spec = await res.json();
  return Object.keys(spec.paths || {})
    .filter((p) => p !== '/' && !p.startsWith('/rpc/'))
    .map((p) => p.slice(1));
}

async function backupTable(table) {
  const rows = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase.from(table).select('*').range(from, from + PAGE - 1);
    if (error) throw new Error(`${table}: ${error.message}`);
    rows.push(...data);
    if (data.length < PAGE) break;
  }
  zip.file(`database/${table}.json`, JSON.stringify(rows, null, 2));
  return rows.length;
}

// ---------- Storage ----------
async function listAllFiles(bucket, prefix = '') {
  const files = [];
  for (let offset = 0; ; offset += 100) {
    const { data, error } = await supabase.storage.from(bucket).list(prefix, { limit: 100, offset });
    if (error) throw new Error(`${bucket}/${prefix}: ${error.message}`);
    for (const item of data) {
      const full = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.id === null) files.push(...(await listAllFiles(bucket, full))); // folder
      else files.push(full);
    }
    if (data.length < 100) break;
  }
  return files;
}

async function backupBucket(bucket) {
  const files = await listAllFiles(bucket);
  let ok = 0;
  for (const f of files) {
    const { data, error } = await supabase.storage.from(bucket).download(f);
    if (error) {
      console.warn(`  ! skipped ${bucket}/${f}: ${error.message}`);
      continue;
    }
    zip.file(`storage/${bucket}/${f}`, Buffer.from(await data.arrayBuffer()));
    ok++;
    if (ok % 25 === 0) console.log(`  ${bucket}: ${ok}/${files.length}`);
  }
  return { ok, total: files.length };
}

// ---------- Run ----------
const started = new Date();
const summary = { createdAt: started.toISOString(), tables: {}, buckets: {} };

console.log('Backing up tables...');
for (const t of await listTables()) {
  try {
    summary.tables[t] = await backupTable(t);
    console.log(`  ${t}: ${summary.tables[t]} rows`);
  } catch (e) {
    summary.tables[t] = `ERROR: ${e.message}`;
    console.warn(`  ! ${e.message}`);
  }
}

console.log('Backing up storage...');
const { data: buckets, error: bErr } = await supabase.storage.listBuckets();
if (bErr) console.warn(`  ! could not list buckets: ${bErr.message}`);
for (const b of buckets || []) {
  console.log(`  bucket ${b.name}`);
  summary.buckets[b.name] = await backupBucket(b.name);
}

zip.file('backup-summary.json', JSON.stringify(summary, null, 2));

const stamp = started.toISOString().replace(/[:T]/g, '-').slice(0, 19);
const outDir = process.env.BACKUP_DIR || 'backups';
fs.mkdirSync(outDir, { recursive: true });
const outFile = path.resolve(outDir, `supabase-backup-${stamp}.zip`);
fs.writeFileSync(outFile, await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
console.log(`\nDone: ${outFile}`);
