// Restore a backup ZIP (made by `npm run backup`) into Supabase.
//
//   npm run restore                      -> DRY RUN on the latest ZIP in ./backups (changes nothing)
//   npm run restore -- --apply           -> really restore (asks you to confirm)
//
// Options:
//   --file <path.zip>     use a specific backup (default: newest in ./backups)
//   --only-missing        never overwrite rows/files that already exist, only add the missing ones
//   --tables a,b          restore only these tables
//   --buckets a,b         restore only these buckets
//   --no-db / --no-storage  skip the database or the files
//   --yes                 skip the confirmation prompt (for scripts)
//
// Safe by design: it only inserts/updates (upsert by "id") and uploads files. It NEVER deletes anything.
// The tables must already exist (run the supabase_*.sql files first when restoring into a new project).
// To restore into a different project, set VITE_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY for that project.

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import JSZip from 'jszip';
import { createClient } from '@supabase/supabase-js';

for (const file of ['.env.backup', '.env']) {
  if (!fs.existsSync(file)) continue;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
}

// ---------- args ----------
const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const val = (f) => {
  const i = argv.indexOf(f);
  return i >= 0 ? argv[i + 1] : undefined;
};
const list = (f) => (val(f) ? val(f).split(',').map((s) => s.trim()).filter(Boolean) : null);

const APPLY = has('--apply');
const ONLY_MISSING = has('--only-missing');
const DO_DB = !has('--no-db');
const DO_STORAGE = !has('--no-storage');
const TABLE_FILTER = list('--tables');
const BUCKET_FILTER = list('--buckets');

const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) {
  console.error('Missing VITE_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY (.env / .env.backup)');
  process.exit(1);
}
const supabase = createClient(url, key, { auth: { persistSession: false } });

// Parents before children. installations first so that its triggers (which touch
// jcr_work_orders) are overwritten afterwards by the backed-up jcr_work_orders rows.
const TABLE_ORDER = [
  'app_users',
  'letter_templates',
  'work_orders',
  'work_order_items',
  'installations',
  'jcr_work_orders',
  'jcr_comments',
  'jcr_files',
];

const MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  svg: 'image/svg+xml', pdf: 'application/pdf', txt: 'text/plain', csv: 'text/csv',
  json: 'application/json', doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  zip: 'application/zip',
};
const mimeOf = (name) => MIME[name.split('.').pop().toLowerCase()] || 'application/octet-stream';

// ---------- locate + read backup ----------
function latestBackup() {
  const dir = process.env.BACKUP_DIR || 'backups';
  if (!fs.existsSync(dir)) return null;
  const zips = fs.readdirSync(dir).filter((f) => /^supabase-backup-.*\.zip$/.test(f)).sort();
  return zips.length ? path.resolve(dir, zips[zips.length - 1]) : null;
}
const zipPath = val('--file') ? path.resolve(val('--file')) : latestBackup();
if (!zipPath || !fs.existsSync(zipPath)) {
  console.error('No backup ZIP found. Pass --file <path> or run `npm run backup` first.');
  process.exit(1);
}

console.log(`Backup : ${zipPath}`);
console.log(`Target : ${url}`);
console.log(`Mode   : ${APPLY ? 'APPLY (writes data)' : 'DRY RUN (no changes)'}${ONLY_MISSING ? ', only-missing' : ', upsert (overwrite existing ids)'}\n`);

const zip = await JSZip.loadAsync(fs.readFileSync(zipPath));

// tables in the zip
const tableFiles = Object.keys(zip.files).filter((n) => /^database\/[^/]+\.json$/.test(n));
let tables = tableFiles.map((n) => n.slice('database/'.length, -'.json'.length));
tables.sort((a, b) => {
  const ia = TABLE_ORDER.indexOf(a), ib = TABLE_ORDER.indexOf(b);
  return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib) || a.localeCompare(b);
});
if (TABLE_FILTER) tables = tables.filter((t) => TABLE_FILTER.includes(t));

// files in the zip grouped by bucket
const bucketFiles = {};
for (const [name, entry] of Object.entries(zip.files)) {
  if (entry.dir) continue;
  const m = name.match(/^storage\/([^/]+)\/(.+)$/);
  if (!m) continue;
  (bucketFiles[m[1]] ||= []).push({ zipName: name, objectPath: m[2] });
}
let buckets = Object.keys(bucketFiles);
if (BUCKET_FILTER) buckets = buckets.filter((b) => BUCKET_FILTER.includes(b));

// ---------- helpers ----------
async function existingIds(table) {
  const ids = new Set();
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase.from(table).select('id').range(from, from + 999);
    if (error) throw new Error(error.message);
    data.forEach((r) => ids.add(r.id));
    if (data.length < 1000) break;
  }
  return ids;
}

async function listAllFiles(bucket, prefix = '') {
  const out = [];
  for (let offset = 0; ; offset += 100) {
    const { data, error } = await supabase.storage.from(bucket).list(prefix, { limit: 100, offset });
    if (error) throw new Error(error.message);
    for (const item of data) {
      const full = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.id === null) out.push(...(await listAllFiles(bucket, full)));
      else out.push(full);
    }
    if (data.length < 100) break;
  }
  return out;
}

const problems = [];

// ---------- plan (always shown) ----------
const plan = { tables: {}, buckets: {} };

if (DO_DB) {
  console.log('Database plan:');
  for (const t of tables) {
    const rows = JSON.parse(await zip.file(`database/${t}.json`).async('string'));
    let existing = null;
    try {
      existing = await existingIds(t);
    } catch (e) {
      console.log(`  ${t}: ${rows.length} rows in backup, cannot read table (${e.message}) - does it exist?`);
      problems.push(`${t}: ${e.message}`);
      plan.tables[t] = { rows, missing: rows.length };
      continue;
    }
    const missing = rows.filter((r) => !existing.has(r.id)).length;
    plan.tables[t] = { rows, missing };
    console.log(`  ${t}: ${rows.length} in backup, ${existing.size} in database now, ${missing} missing`);
  }
}

if (DO_STORAGE) {
  console.log('\nStorage plan:');
  const { data: liveBuckets, error } = await supabase.storage.listBuckets();
  if (error) {
    console.error(`  cannot list buckets: ${error.message}`);
    process.exit(1);
  }
  const liveNames = new Set(liveBuckets.map((b) => b.name));
  for (const b of buckets) {
    let missing = bucketFiles[b].length;
    if (liveNames.has(b)) {
      const have = new Set(await listAllFiles(b));
      missing = bucketFiles[b].filter((f) => !have.has(f.objectPath)).length;
    }
    plan.buckets[b] = { missing };
    console.log(`  ${b}: ${bucketFiles[b].length} files in backup, ${missing} missing${liveNames.has(b) ? '' : ' (bucket will be created, public)'}`);
  }
}

if (!APPLY) {
  console.log('\nDry run only. Nothing was changed. Add --apply to restore.');
  process.exit(0);
}

// ---------- confirm ----------
if (!has('--yes')) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const host = new URL(url).hostname;
  const answer = await rl.question(`\nType the project host "${host}" to confirm the restore: `);
  rl.close();
  if (answer.trim() !== host) {
    console.log('Not confirmed. Nothing changed.');
    process.exit(1);
  }
}

// ---------- restore database ----------
const BATCH = 200;
const result = { tables: {}, files: {} };

if (DO_DB) {
  console.log('\nRestoring database...');
  for (const t of tables) {
    const { rows } = plan.tables[t];
    let ok = 0, failed = 0;
    for (let i = 0; i < rows.length; i += BATCH) {
      const batch = rows.slice(i, i + BATCH);
      const opts = { onConflict: 'id', ignoreDuplicates: ONLY_MISSING };
      const { error } = await supabase.from(t).upsert(batch, opts);
      if (!error) {
        ok += batch.length;
        continue;
      }
      // isolate the bad row(s)
      for (const row of batch) {
        const { error: e2 } = await supabase.from(t).upsert([row], opts);
        if (e2) {
          failed++;
          problems.push(`${t} id=${row.id}: ${e2.message}`);
        } else ok++;
      }
    }
    result.tables[t] = { ok, failed };
    console.log(`  ${t}: ${ok} ok, ${failed} failed`);
  }
}

// ---------- restore storage ----------
if (DO_STORAGE) {
  console.log('\nRestoring storage...');
  const { data: liveBuckets } = await supabase.storage.listBuckets();
  const liveNames = new Set((liveBuckets || []).map((b) => b.name));
  for (const b of buckets) {
    if (!liveNames.has(b)) {
      const { error } = await supabase.storage.createBucket(b, { public: true });
      if (error) {
        problems.push(`bucket ${b}: ${error.message}`);
        console.log(`  ${b}: cannot create bucket (${error.message})`);
        continue;
      }
    }
    let ok = 0, skipped = 0, failed = 0, n = 0;
    for (const f of bucketFiles[b]) {
      const body = await zip.file(f.zipName).async('nodebuffer');
      const { error } = await supabase.storage.from(b).upload(f.objectPath, body, {
        contentType: mimeOf(f.objectPath),
        upsert: !ONLY_MISSING,
      });
      if (!error) ok++;
      else if (ONLY_MISSING && /already exists|Duplicate/i.test(error.message)) skipped++;
      else {
        failed++;
        problems.push(`${b}/${f.objectPath}: ${error.message}`);
      }
      if (++n % 25 === 0) console.log(`  ${b}: ${n}/${bucketFiles[b].length}`);
    }
    result.files[b] = { ok, skipped, failed };
    console.log(`  ${b}: ${ok} uploaded, ${skipped} already there, ${failed} failed`);
  }
}

// ---------- verify ----------
console.log('\nVerifying...');
if (DO_DB) {
  for (const t of tables) {
    const { count, error } = await supabase.from(t).select('*', { count: 'exact', head: true });
    const expected = plan.tables[t].rows.length;
    const good = !error && count >= expected;
    console.log(`  ${t}: database has ${error ? '?' : count}, backup had ${expected} ${good ? 'OK' : 'CHECK'}`);
    if (!good) problems.push(`verify ${t}: expected at least ${expected}, got ${error ? error.message : count}`);
  }
}
if (DO_STORAGE) {
  for (const b of buckets) {
    try {
      const have = new Set(await listAllFiles(b));
      const gone = bucketFiles[b].filter((f) => !have.has(f.objectPath)).length;
      console.log(`  ${b}: ${gone} files still missing ${gone === 0 ? 'OK' : 'CHECK'}`);
      if (gone) problems.push(`verify ${b}: ${gone} files still missing`);
    } catch (e) {
      problems.push(`verify ${b}: ${e.message}`);
    }
  }
}

if (problems.length) {
  console.log(`\nFinished WITH PROBLEMS:`);
  problems.slice(0, 50).forEach((p) => console.log(`  ! ${p}`));
  if (problems.length > 50) console.log(`  ... and ${problems.length - 50} more`);
  process.exit(2);
}
console.log('\nRestore finished with no problems.');
