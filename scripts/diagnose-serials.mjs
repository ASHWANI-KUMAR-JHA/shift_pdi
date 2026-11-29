// READ-ONLY diagnostic: why do "used" work order serials exceed installations?
// Only runs SELECT queries. Nothing is written or changed.
//
// Usage: node scripts/diagnose-serials.mjs
// Uses the same .env / .env.backup keys as scripts/backup.mjs.

import fs from 'node:fs';
import { createClient } from '@supabase/supabase-js';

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
  console.error('Missing VITE_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY');
  process.exit(1);
}
const supabase = createClient(url, key, { auth: { persistSession: false } });

async function fetchAll(table) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase.from(table).select('*').range(from, from + 999);
    if (error) throw new Error(`${table}: ${error.message}`);
    rows.push(...data);
    if (data.length < 1000) break;
  }
  return rows;
}

const CATS = [
  { key: 'battery', col: 'battery_serial' },
  { key: 'module', col: 'module_serial' },
  { key: 'luminaire', col: 'luminaire_serial' },
];
const norm = (s) => String(s ?? '').trim().toLowerCase();
const fmt = (d) => (d ? new Date(d).toISOString().replace('T', ' ').slice(0, 19) : '-');

const [orders, items, installs] = await Promise.all([
  fetchAll('work_orders'),
  fetchAll('work_order_items'),
  fetchAll('installations'),
]);

console.log(`work_orders: ${orders.length}, work_order_items: ${items.length}, installations: ${installs.length}\n`);

for (const wo of orders) {
  const keys = new Set([wo.name, ...(wo.order_numbers || [])].map(norm));
  const woItems = items.filter((i) => i.work_order_id === wo.id);
  const woInst = installs.filter((r) => keys.has(norm(r.work_order)));
  const otherInst = installs.filter((r) => !keys.has(norm(r.work_order)));

  console.log('='.repeat(70));
  console.log(`WORK ORDER: ${wo.name}  (order numbers: ${(wo.order_numbers || []).join(', ') || '-'})`);
  console.log(`Installations matched to this work order: ${woInst.length}`);

  for (const { key: cat, col } of CATS) {
    const catItems = woItems.filter((i) => i.category === cat);
    const used = catItems.filter((i) => i.status === 'used');
    const instSerials = woInst.map((r) => norm(r[col])).filter(Boolean);
    const instSet = new Set(instSerials);

    console.log(`\n--- ${cat.toUpperCase()} ---`);
    console.log(`items: ${catItems.length}, used: ${used.length}, installations with a ${cat} serial: ${instSerials.length} (distinct ${instSet.size})`);
    if (used.length === instSerials.length && cat !== 'battery') { console.log('Counts match.'); }

    // 1. Used items with no installation carrying that serial (orphans)
    const orphans = used.filter((i) => !instSet.has(norm(i.serial)));
    console.log(`\n[A] Used but NO installation has this serial: ${orphans.length}`);
    for (const o of orphans) {
      // Is the serial present in installations of a different work order?
      const elsewhere = otherInst.find((r) => norm(r[col]) === norm(o.serial));
      console.log(`    ${o.serial}  used_by=${o.used_by || '-'}  used_at=${fmt(o.used_at)}${elsewhere ? `  (found in installation of work order "${elsewhere.work_order}")` : ''}`);
    }

    // 2. Same serial on more than one installation
    const counts = new Map();
    for (const s of instSerials) counts.set(s, (counts.get(s) || 0) + 1);
    const dups = [...counts].filter(([, n]) => n > 1);
    console.log(`\n[B] Serials on more than one installation: ${dups.length}`);
    for (const [s, n] of dups) console.log(`    ${s} x${n}`);

    // 3. Installation serials with no matching item, or item still 'available'
    const itemBySerial = new Map(catItems.map((i) => [norm(i.serial), i]));
    const notItem = [...instSet].filter((s) => !itemBySerial.has(s));
    const notMarked = [...instSet].filter((s) => itemBySerial.get(s) && itemBySerial.get(s).status !== 'used');
    console.log(`\n[C] Installation serials not in the work order list: ${notItem.length}${notItem.length ? ' -> ' + notItem.slice(0, 15).join(', ') : ''}`);
    console.log(`[D] Installation serials whose item is still 'available': ${notMarked.length}${notMarked.length ? ' -> ' + notMarked.slice(0, 15).join(', ') : ''}`);

    // 4. Whitespace / case variants stored in items
    const odd = catItems.filter((i) => i.serial !== String(i.serial).trim());
    if (odd.length) console.log(`[E] Items with leading/trailing spaces: ${odd.length}`);

    // 5. Orphan timing: clusters hint at bulk delete / edit
    if (orphans.length) {
      const byDay = {};
      for (const o of orphans) {
        const d = o.used_at ? fmt(o.used_at).slice(0, 10) : 'unknown';
        byDay[d] = (byDay[d] || 0) + 1;
      }
      const byUser = {};
      for (const o of orphans) byUser[o.used_by || '-'] = (byUser[o.used_by || '-'] || 0) + 1;
      console.log('\n[F] Orphans by day used:', JSON.stringify(byDay));
      console.log('    Orphans by user:', JSON.stringify(byUser));
    }
  }

  // Installations in this work order with blank serials, and look-alike work_order text
  const variants = new Set(installs.map((r) => r.work_order).filter(Boolean));
  console.log(`\nDistinct work_order texts in installations: ${[...variants].join(' | ')}`);
}

console.log(`
HOW TO READ THIS
[A] Used items with no installation:
    - Installation was deleted but the serial was not released (deletes made before the
      release logic existed, deletes done directly in Supabase, or the release failed silently).
    - Installation serial was edited afterwards: old serial stays 'used', new one never marked.
    - Serial was in a different work order's installation (shown in brackets).
[B] Same serial on two installations: the operator typed/scanned one battery twice.
    Two installations but only one 'used' item, so this makes used LOWER, not higher.
[C]/[D] Mismatches (typos, case, spaces) between the form and the master list.
[F] Orphans clustered on one day/user point to a bulk delete or one operator's mistakes.
`);
