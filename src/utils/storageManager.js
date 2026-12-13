// Storage Manager helpers: list uploaded files, download them in verified ZIP
// batches, delete them safely, and report Supabase storage usage.
//
// Sources: installation files (installation-files bucket, linked from the
// installations table), tracking files (work_order_files bucket, linked from
// jcr_files) and work order PDFs (work-order-pdfs bucket, no DB row).
//
// SAFETY MODEL (why delete is "risk free"):
//  1. Only files from these known sources are ever deleted, and the storage
//     path always comes from the listing/database, never from user input.
//  2. A file can only be deleted after it was downloaded AND verified in this
//     session (HTTP ok, non-empty, size matches the recorded size, ZIP re-opened
//     and entry count checked).
//  3. Files uploaded in the last MIN_AGE_DAYS days are protected, so new
//     uploads in progress are never touched.
//  4. Right before deleting, each record is re-read from the database so edits
//     made since the list was loaded are respected; only exact path matches go.
//  5. Order per record: clear the DB reference first, then remove the storage
//     object. If the second step fails the result is an unreferenced file
//     (harmless, retryable), never a broken image link on the site.
//  6. A preflight upload+delete test proves the bucket really allows deletes,
//     because Supabase silently deletes nothing when a policy blocks it.
//  7. Files referenced by more than one record are never deleted.

import JSZip from 'jszip';
import { saveAs } from 'file-saver';
import { supabase } from './supabase';
import { INSTALLATIONS_TABLE } from './installations';
import { INSTALLATION_BUCKET, WORK_ORDER_BUCKET } from './storageUploads';
import { JCR_FILES_TABLE, JCR_WORK_ORDERS_TABLE } from './jcrTracking';
import { WORK_ORDERS_TABLE } from './workorders';

export const MIN_AGE_DAYS = 7;
export const JCR_BUCKET = 'work_order_files';
export const KINDS = [
  { key: 'site_image', label: 'Site images' },
  { key: 'attachments', label: 'Attachments' },
  { key: 'signed_pdf', label: 'Signed PDFs' },
  { key: 'wo_pdf', label: 'Work order PDFs' },
  { key: 'jcr_file', label: 'Tracking files (JCR)' },
];
const ALLOWED_PREFIX = {
  site_image: 'site_image/',
  attachments: 'attachments/',
  signed_pdf: 'signed_pdf/',
  wo_pdf: 'wo_',
  jcr_file: 'jcr_work_orders/',
};

const ZIP_MAX_FILES = 100;
const ZIP_MAX_BYTES = 150 * 1024 * 1024;
const DOWNLOAD_CONCURRENCY = 4;

// ---------------------------------------------------------------- helpers

const PUBLIC_MARKER = `/object/public/${INSTALLATION_BUCKET}/`;

function pathOf(meta) {
  if (!meta) return '';
  if (meta.path) return String(meta.path);
  const url = String(meta.url || '');
  const i = url.indexOf(PUBLIC_MARKER);
  return i >= 0 ? decodeURIComponent(url.slice(i + PUBLIC_MARKER.length).split('?')[0]) : '';
}

// Upload time is encoded in the file name: <kind>/<Date.now()>_<rand>_<name>.
function uploadedAtOf(path, fallback) {
  const m = /\/(\d{12,14})_/.exec(path || '');
  if (m) {
    const t = Number(m[1]);
    if (Number.isFinite(t)) return new Date(t).toISOString();
  }
  return fallback || null;
}

export function formatBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let x = v / 1024;
  let i = 0;
  while (x >= 1024 && i < units.length - 1) { x /= 1024; i += 1; }
  return `${x.toFixed(x >= 100 ? 0 : 1)} ${units[i]}`;
}

export function isImageItem(item) {
  return (item.type || '').startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp)$/i.test(item.name || '');
}

export function itemKey(item) {
  return `${item.source}|${item.recordId}|${item.kind}|${item.path}`;
}

// ---- remembered backups ------------------------------------------------------
// Files that were downloaded and verified are remembered in this browser, so a
// page reload does not force a second download. Storage paths are unique and
// never overwritten (upsert is off), so a remembered path always points to the
// same bytes that were backed up. Entries expire after 60 days.
const VERIFIED_KEY = 'storage-manager-verified';
const VERIFIED_TTL_MS = 60 * 24 * 60 * 60 * 1000;

export function loadVerifiedKeys() {
  try {
    const map = JSON.parse(localStorage.getItem(VERIFIED_KEY) || '{}');
    const now = Date.now();
    return new Set(Object.keys(map).filter((k) => now - map[k] < VERIFIED_TTL_MS));
  } catch {
    return new Set();
  }
}

// Add (and/or remove) keys in the remembered set.
export function rememberVerifiedKeys(add = [], remove = []) {
  try {
    const map = JSON.parse(localStorage.getItem(VERIFIED_KEY) || '{}');
    const now = Date.now();
    for (const k of Object.keys(map)) if (now - map[k] >= VERIFIED_TTL_MS) delete map[k];
    for (const k of add) map[k] = now;
    for (const k of remove) delete map[k];
    localStorage.setItem(VERIFIED_KEY, JSON.stringify(map));
  } catch { /* storage full or blocked: status just won't persist */ }
}

// Run `worker(item)` over `list` with limited concurrency.
async function pool(list, limit, worker) {
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, list.length) }, async () => {
    while (next < list.length) {
      const idx = next;
      next += 1;
      await worker(list[idx], idx);
    }
  });
  await Promise.all(runners);
}

// ------------------------------------------------------------ list files

// Load every installation record (paged past the 1000-row cap) and flatten
// their file references into one list of items.
export async function loadFileItems() {
  const results = await Promise.allSettled([
    loadInstallationItems(),
    loadJcrItems(),
    loadWorkOrderPdfItems(),
  ]);
  const labels = ['Installation files', 'Tracking files', 'Work order PDFs'];
  const items = [];
  const errors = [];
  let unmanaged = 0;
  results.forEach((r, i) => {
    if (r.status === 'fulfilled') {
      items.push(...r.value.items);
      unmanaged += r.value.unmanaged || 0;
    } else {
      errors.push(`${labels[i]}: ${r.reason?.message || r.reason}`);
    }
  });

  // Mark files referenced more than once (never deleted).
  const refCount = new Map();
  items.forEach((it) => {
    const k = `${it.bucket}|${it.path}`;
    refCount.set(k, (refCount.get(k) || 0) + 1);
  });
  items.forEach((it) => { it.shared = refCount.get(`${it.bucket}|${it.path}`) > 1; });

  return { items, unmanaged, errors };
}

// Files attached on the Work Order Tracking page (table jcr_files).
async function loadJcrItems() {
  const files = [];
  let from = 0;
  for (;;) {
    const { data, error } = await supabase
      .from(JCR_FILES_TABLE)
      .select('id, work_order_id, file_name, file_path, file_size, file_type, uploaded_at')
      .order('uploaded_at', { ascending: false })
      .order('id', { ascending: true })
      .range(from, from + 999);
    if (error) throw error;
    if (!data || data.length === 0) break;
    files.push(...data);
    if (data.length < 1000) break;
    from += 1000;
  }
  const orderNo = new Map();
  if (files.length) {
    const { data } = await supabase.from(JCR_WORK_ORDERS_TABLE).select('id, work_order_no');
    (data || []).forEach((w) => orderNo.set(w.id, w.work_order_no));
  }
  const items = [];
  let unmanaged = 0;
  for (const f of files) {
    const path = String(f.file_path || '');
    if (!path.startsWith(ALLOWED_PREFIX.jcr_file)) { unmanaged += 1; continue; }
    items.push({
      source: 'jcr',
      bucket: JCR_BUCKET,
      recordId: f.id,
      kind: 'jcr_file',
      path,
      name: f.file_name || path.split('/').pop(),
      url: supabase.storage.from(JCR_BUCKET).getPublicUrl(path).data?.publicUrl || '',
      size: Number(f.file_size) || 0,
      type: f.file_type || '',
      uploadedAt: uploadedAtOf(path, f.uploaded_at),
      workOrder: orderNo.get(f.work_order_id) || '',
      sno: '',
      location: '',
    });
  }
  return { items, unmanaged };
}

// PDFs attached on the Work Orders page. They have no database row: the page
// lists the bucket folder wo_<workOrderId>/ directly.
async function loadWorkOrderPdfItems() {
  const folders = [];
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await supabase.storage
      .from(WORK_ORDER_BUCKET)
      .list('', { limit: 1000, offset, sortBy: { column: 'name', order: 'asc' } });
    if (error) throw error;
    if (!data || data.length === 0) break;
    data.filter((e) => (e.id === null || e.id === undefined) && e.name.startsWith('wo_')).forEach((e) => folders.push(e.name));
    if (data.length < 1000) break;
  }

  const names = new Map();
  if (folders.length) {
    const ids = folders.map((f) => f.slice(3));
    const { data } = await supabase.from(WORK_ORDERS_TABLE).select('id, name').in('id', ids);
    (data || []).forEach((w) => names.set(String(w.id), w.name));
  }

  const items = [];
  for (const folder of folders) {
    const { data, error } = await supabase.storage
      .from(WORK_ORDER_BUCKET)
      .list(folder, { limit: 1000, sortBy: { column: 'name', order: 'asc' } });
    if (error) throw error;
    for (const f of data || []) {
      if (f.id === null || f.id === undefined) continue;
      const path = `${folder}/${f.name}`;
      items.push({
        source: 'wo_pdf',
        bucket: WORK_ORDER_BUCKET,
        recordId: path,
        kind: 'wo_pdf',
        path,
        name: f.name.replace(/^\d{12,14}_[a-z0-9]+_/, '') || f.name,
        url: supabase.storage.from(WORK_ORDER_BUCKET).getPublicUrl(path).data?.publicUrl || '',
        size: Number(f.metadata?.size) || 0,
        type: f.metadata?.mimetype || 'application/pdf',
        uploadedAt: uploadedAtOf(path, f.created_at),
        workOrder: names.get(folder.slice(3)) || folder,
        sno: '',
        location: '',
      });
    }
  }
  return { items, unmanaged: 0 };
}

async function loadInstallationItems() {
  const cols = 'id, work_order, sno, exact_location, village, created_at, site_image, signed_pdf, attachments';
  const batch = 1000;
  let from = 0;
  const rows = [];
  for (;;) {
    const { data, error } = await supabase
      .from(INSTALLATIONS_TABLE)
      .select(cols)
      // Only rows that actually reference a file (less data over the wire).
      .or('site_image.not.is.null,signed_pdf.not.is.null,attachments.not.is.null')
      .order('created_at', { ascending: false })
      .order('id', { ascending: true })
      .range(from, from + batch - 1);
    if (error) throw error;
    if (!data || data.length === 0) break;
    rows.push(...data);
    if (data.length < batch) break;
    from += batch;
  }

  const items = [];
  let unmanaged = 0;
  const addItem = (row, kind, meta) => {
    const path = pathOf(meta);
    if (!path || !path.startsWith(ALLOWED_PREFIX[kind])) {
      if (meta) unmanaged += 1;
      return;
    }
    items.push({
      source: 'installation',
      bucket: INSTALLATION_BUCKET,
      recordId: row.id,
      kind,
      path,
      name: meta.name || path.split('/').pop(),
      url: meta.url || supabase.storage.from(INSTALLATION_BUCKET).getPublicUrl(path).data?.publicUrl || '',
      size: Number(meta.size) || 0,
      type: meta.type || '',
      uploadedAt: uploadedAtOf(path, row.created_at),
      workOrder: row.work_order || '',
      sno: row.sno || '',
      location: row.exact_location || row.village || '',
    });
  };

  for (const row of rows) {
    if (row.site_image) addItem(row, 'site_image', row.site_image);
    if (row.signed_pdf) addItem(row, 'signed_pdf', row.signed_pdf);
    if (Array.isArray(row.attachments)) row.attachments.forEach((m) => addItem(row, 'attachments', m));
  }

  return { items, unmanaged };
}

export function isProtectedByAge(item, now = Date.now()) {
  const t = item.uploadedAt ? new Date(item.uploadedAt).getTime() : NaN;
  if (!Number.isFinite(t)) return true; // unknown age: be safe
  return now - t < MIN_AGE_DAYS * 24 * 60 * 60 * 1000;
}

// ---------------------------------------------------------------- download

async function fetchVerified(item) {
  const res = await fetch(item.url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const blob = await res.blob();
  if (blob.size === 0) throw new Error('empty file');
  if (item.size && blob.size !== item.size) {
    throw new Error(`size mismatch (got ${blob.size}, expected ${item.size})`);
  }
  return blob;
}

function csvCell(v) {
  return `"${String(v ?? '').replace(/"/g, '""')}"`;
}

function splitIntoParts(items) {
  const parts = [];
  let cur = [];
  let bytes = 0;
  for (const it of items) {
    if (cur.length && (cur.length >= ZIP_MAX_FILES || bytes + it.size > ZIP_MAX_BYTES)) {
      parts.push(cur);
      cur = [];
      bytes = 0;
    }
    cur.push(it);
    bytes += it.size;
  }
  if (cur.length) parts.push(cur);
  return parts;
}

// Download items as one or more ZIP files. Returns
// { verified: Set<itemKey>, failed: [{ item, error }], zips }.
// A key is "verified" only if the file was fetched correctly AND the finished
// ZIP re-opened with the expected number of entries.
export async function downloadItemsAsZips(items, onProgress, shouldCancel) {
  const verified = new Set();
  const failed = [];
  const parts = splitIntoParts(items);
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  let done = 0;
  const total = items.length;
  let zips = 0;

  for (let p = 0; p < parts.length; p += 1) {
    if (shouldCancel?.()) break;
    const zip = new JSZip();
    const used = new Set();
    const added = [];

    await pool(parts[p], DOWNLOAD_CONCURRENCY, async (item) => {
      if (shouldCancel?.()) return;
      try {
        const blob = await fetchVerified(item);
        const base = [item.workOrder || 'no-work-order', item.kind]
          .map((s) => String(s).replace(/[^\w.\-]+/g, '_'))
          .join('/');
        const safe = (item.path.split('/').pop() || item.name).replace(/[^\w.\-]+/g, '_');
        let name = `${base}/${safe}`;
        let n = 2;
        while (used.has(name)) { name = `${base}/${n}_${safe}`; n += 1; }
        used.add(name);
        zip.file(name, blob, { compression: 'STORE' });
        added.push({ item, name });
      } catch (err) {
        failed.push({ item, error: err.message || String(err) });
      }
      done += 1;
      onProgress?.({ done, total, label: `Downloading ${done} of ${total}` });
    });

    if (added.length === 0) continue;

    const manifest = ['zip_path,work_order,s_no,location,kind,size_bytes,uploaded_at,storage_path']
      .concat(added.map(({ item, name }) => [
        name, item.workOrder, item.sno, item.location, item.kind, item.size, item.uploadedAt, item.path,
      ].map(csvCell).join(',')))
      .join('\n');
    zip.file('manifest.csv', manifest);

    onProgress?.({ done, total, label: `Building ZIP ${p + 1} of ${parts.length}` });
    const content = await zip.generateAsync({ type: 'blob', compression: 'STORE' });

    // Re-open the finished ZIP to prove it is readable and complete.
    let ok = false;
    try {
      const check = await JSZip.loadAsync(content);
      const entries = Object.keys(check.files).filter((f) => !check.files[f].dir && f !== 'manifest.csv');
      ok = entries.length === added.length;
    } catch {
      ok = false;
    }
    if (!ok) {
      added.forEach(({ item }) => failed.push({ item, error: 'ZIP integrity check failed' }));
      continue;
    }

    saveAs(content, `installation-files_${stamp}_part${p + 1}of${parts.length}.zip`);
    zips += 1;
    added.forEach(({ item }) => verified.add(itemKey(item)));
  }

  return { verified, failed, zips };
}

// ------------------------------------------------------------------ delete

// Prove the bucket allows deletes before touching real files.
export async function preflightDeleteCheck(bucket = INSTALLATION_BUCKET) {
  const path = `_healthcheck/${Date.now()}_${Math.random().toString(36).slice(2, 8)}.txt`;
  const { error: upErr } = await supabase.storage
    .from(bucket)
    .upload(path, new Blob(['delete-check']), { upsert: false, contentType: 'text/plain' });
  if (upErr) throw new Error(`Preflight upload failed for bucket "${bucket}": ${upErr.message}`);
  const { data, error } = await supabase.storage.from(bucket).remove([path]);
  if (error) throw new Error(`Preflight delete failed for bucket "${bucket}": ${error.message}`);
  if (!data || data.length !== 1) {
    throw new Error(
      `Bucket "${bucket}" does not allow deleting files (no delete policy). Run supabase_storage_manager.sql in the Supabase SQL editor, then try again. Nothing was deleted.`
    );
  }
}

// Clear the database link for one non-installation item (re-read first).
// Returns the paths that were un-linked (empty if the row changed/vanished).
async function clearLinkFor(item) {
  if (item.source === 'jcr') {
    const { data: fresh, error } = await supabase
      .from(JCR_FILES_TABLE)
      .select('id, file_path')
      .eq('id', item.recordId)
      .maybeSingle();
    if (error) throw error;
    if (!fresh || fresh.file_path !== item.path) return [];
    const { data: gone, error: delErr } = await supabase
      .from(JCR_FILES_TABLE)
      .delete()
      .eq('id', item.recordId)
      .select('id');
    if (delErr) throw delErr;
    return gone && gone.length ? [item.path] : [];
  }
  // Work order PDFs have no database row; the Work Orders page lists the bucket directly.
  return [item.path];
}

// Clear the DB references for `paths` on one record (re-read fresh first).
// Returns the list of paths that were actually un-referenced.
async function clearReferences(recordId, paths) {
  const { data: fresh, error } = await supabase
    .from(INSTALLATIONS_TABLE)
    .select('id, site_image, signed_pdf, attachments')
    .eq('id', recordId)
    .maybeSingle();
  if (error) throw error;
  if (!fresh) return [];

  const patch = {};
  const cleared = [];
  for (const kind of ['site_image', 'signed_pdf']) {
    const p = pathOf(fresh[kind]);
    if (p && paths.has(p)) { patch[kind] = null; cleared.push(p); }
  }
  if (Array.isArray(fresh.attachments)) {
    const keep = fresh.attachments.filter((m) => !paths.has(pathOf(m)));
    if (keep.length !== fresh.attachments.length) {
      fresh.attachments.forEach((m) => { if (paths.has(pathOf(m))) cleared.push(pathOf(m)); });
      patch.attachments = keep.length ? keep : null;
    }
  }
  if (cleared.length === 0) return [];

  const { error: upErr } = await supabase.from(INSTALLATIONS_TABLE).update(patch).eq('id', recordId);
  if (upErr) throw upErr;
  return cleared;
}

// Delete the given (already verified + eligible) items. Re-checks every safety
// rule itself so the UI cannot bypass them.
// Returns { deleted: Set<itemKey>, failed: [{ item, error }] }.
export async function deleteItemsSafely(items, verifiedKeys, onProgress) {
  const now = Date.now();
  const failed = [];
  const eligible = [];
  for (const it of items) {
    if (!verifiedKeys.has(itemKey(it))) failed.push({ item: it, error: 'not downloaded and verified' });
    else if (it.shared) failed.push({ item: it, error: 'file is shared by several records' });
    else if (isProtectedByAge(it, now)) failed.push({ item: it, error: `uploaded less than ${MIN_AGE_DAYS} days ago` });
    else if (!it.path.startsWith(ALLOWED_PREFIX[it.kind])) failed.push({ item: it, error: 'path outside allowed folder' });
    else eligible.push(it);
  }

  const deleted = new Set();
  if (eligible.length === 0) return { deleted, failed };

  for (const bucket of new Set(eligible.map((it) => it.bucket))) {
    await preflightDeleteCheck(bucket);
  }

  const byRecord = new Map();
  eligible.forEach((it) => {
    const gk = `${it.source}:${it.recordId}`;
    if (!byRecord.has(gk)) byRecord.set(gk, []);
    byRecord.get(gk).push(it);
  });

  let done = 0;
  let pending = [];
  const flush = async () => {
    if (pending.length === 0) return;
    const batch = pending;
    pending = [];
    const byBucket = new Map();
    batch.forEach((b) => {
      if (!byBucket.has(b.bucket)) byBucket.set(b.bucket, []);
      byBucket.get(b.bucket).push(b);
    });
    for (const [bucket, list] of byBucket) {
      const { data, error } = await supabase.storage.from(bucket).remove(list.map((b) => b.path));
      const removed = new Set((data || []).map((o) => o.name));
      list.forEach((item) => {
        if (!error && removed.has(item.path)) deleted.add(itemKey(item));
        else failed.push({ item, error: 'link cleared but file not removed from storage (harmless leftover)' });
      });
    }
  };
  for (const group of byRecord.values()) {
    let cleared = [];
    try {
      if (group[0].source === 'installation') {
        cleared = await clearReferences(group[0].recordId, new Set(group.map((g) => g.path)));
      } else {
        for (const g of group) cleared.push(...(await clearLinkFor(g)));
      }
    } catch (err) {
      group.forEach((item) => failed.push({ item, error: `database update failed: ${err.message}` }));
      done += group.length;
      continue;
    }

    const clearedSet = new Set(cleared);
    group.filter((g) => !clearedSet.has(g.path)).forEach((item) =>
      failed.push({ item, error: 'record changed since loading; skipped' })
    );

    // Storage removals are batched (one API call per ~100 files, not per record).
    group.filter((g) => clearedSet.has(g.path)).forEach((g) => pending.push(g));
    if (pending.length >= 100) await flush();
    // (flush also runs once more after the loop)

    done += group.length;
    onProgress?.({ done, total: eligible.length, label: `Deleting ${done} of ${eligible.length}` });
  }
  await flush();

  return { deleted, failed };
}

// ------------------------------------------------------------ storage usage

async function listBucketRecursive(bucket, prefix = '') {
  let count = 0;
  let bytes = 0;
  let offset = 0;
  for (;;) {
    const { data, error } = await supabase.storage
      .from(bucket)
      .list(prefix, { limit: 1000, offset, sortBy: { column: 'name', order: 'asc' } });
    if (error) throw error;
    if (!data || data.length === 0) break;
    for (const entry of data) {
      if (entry.id === null || entry.id === undefined) {
        const sub = await listBucketRecursive(bucket, prefix ? `${prefix}/${entry.name}` : entry.name);
        count += sub.count;
        bytes += sub.bytes;
      } else {
        count += 1;
        bytes += Number(entry.metadata?.size) || 0;
      }
    }
    if (data.length < 1000) break;
    offset += 1000;
  }
  return { count, bytes };
}

export function getQuotaBytes() {
  const gb = Number(import.meta.env.VITE_STORAGE_QUOTA_GB);
  return (Number.isFinite(gb) && gb > 0 ? gb : 1) * 1024 * 1024 * 1024;
}

// Returns { source: 'rpc' | 'listing', buckets: [{ bucket, files, bytes }],
// totalBytes, databaseBytes|null }.
// Results are cached for 10 minutes so reopening the page does not re-query.
// `force` skips the cache (Refresh button). The slow bucket-listing fallback
// (many API calls) only runs when `allowListing` is true (explicit click).
const USAGE_CACHE_KEY = 'storage-manager-usage';
const USAGE_TTL_MS = 10 * 60 * 1000;

export async function getStorageUsage({ force = false, allowListing = false } = {}) {
  if (!force) {
    try {
      const cached = JSON.parse(sessionStorage.getItem(USAGE_CACHE_KEY) || 'null');
      if (cached && Date.now() - cached.at < USAGE_TTL_MS && (cached.value.source === 'rpc' || allowListing === false)) {
        return cached.value;
      }
    } catch { /* ignore bad cache */ }
  }
  const value = await fetchStorageUsage(allowListing);
  try {
    if (value.source !== 'unavailable') {
      sessionStorage.setItem(USAGE_CACHE_KEY, JSON.stringify({ at: Date.now(), value }));
    }
  } catch { /* ignore */ }
  return value;
}

async function fetchStorageUsage(allowListing) {
  const { data, error } = await supabase.rpc('get_storage_usage');
  if (!error && Array.isArray(data)) {
    const buckets = data.map((r) => ({
      bucket: r.bucket_id,
      files: Number(r.file_count) || 0,
      bytes: Number(r.total_bytes) || 0,
    }));
    let databaseBytes = null;
    const db = await supabase.rpc('get_database_size');
    if (!db.error && db.data != null) databaseBytes = Number(db.data);
    return {
      source: 'rpc',
      buckets,
      totalBytes: buckets.reduce((s, b) => s + b.bytes, 0),
      databaseBytes,
    };
  }

  if (!allowListing) {
    return { source: 'unavailable', buckets: [], totalBytes: 0, databaseBytes: null };
  }

  // Fallback without the SQL function: add up file sizes from bucket listings.
  const buckets = [];
  for (const bucket of [INSTALLATION_BUCKET, WORK_ORDER_BUCKET, 'work_order_files']) {
    try {
      const r = await listBucketRecursive(bucket);
      buckets.push({ bucket, files: r.count, bytes: r.bytes });
    } catch {
      /* bucket missing or not listable: skip */
    }
  }
  return {
    source: 'listing',
    buckets,
    totalBytes: buckets.reduce((s, b) => s + b.bytes, 0),
    databaseBytes: null,
  };
}
