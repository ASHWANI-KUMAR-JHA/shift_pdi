import { supabase } from './supabase';
import { readSheetRows, extractIdList } from './spreadsheet';

// Table names in Supabase.
export const WORK_ORDERS_TABLE = 'work_orders';
export const WORK_ORDER_ITEMS_TABLE = 'work_order_items';

// The three equipment categories a work order tracks.
export const WO_CATEGORIES = [
  { key: 'module', label: 'Solar Panel', csvLabel: 'Module Serial' },
  { key: 'battery', label: 'Battery', csvLabel: 'Battery Serial' },
  { key: 'luminaire', label: 'Luminaire', csvLabel: 'Luminaire Serial' },
];

export const CATEGORY_LABELS = WO_CATEGORIES.reduce((acc, c) => {
  acc[c.key] = c.label;
  return acc;
}, {});

// ===== Work orders =====

// List all work orders (most recent first).
export async function fetchWorkOrders() {
  const { data, error } = await supabase
    .from(WORK_ORDERS_TABLE)
    .select('*')
    .order('created_at', { ascending: false });
  if (error) throw error;
  return data || [];
}

// Normalize a list of order numbers: trim, drop blanks, de-duplicate
// (case-insensitive) while preserving first-seen casing and order.
export function normalizeOrderNumbers(list) {
  const seen = new Set();
  const out = [];
  for (const raw of list || []) {
    const num = String(raw || '').trim();
    if (!num) continue;
    const key = num.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(num);
  }
  return out;
}

// Create a work order and return the created row.
// `orderNumbers` is the array of individual work order numbers this batch
// covers; the shared serial pool is reachable by any one of them.
export async function createWorkOrder({ name, description = '', createdBy = '', orderNumbers = [] }) {
  const clean = String(name || '').trim();
  if (!clean) throw new Error('Work order name is required.');
  const nums = normalizeOrderNumbers(orderNumbers);
  const { data, error } = await supabase
    .from(WORK_ORDERS_TABLE)
    .insert([{
      name: clean,
      order_numbers: nums,
      description: description || null,
      created_by: createdBy || null,
    }])
    .select();
  if (error) throw error;
  return data?.[0] || null;
}

// Find an existing work order by name (case-insensitive) or create it if it
// doesn't exist. When creating, `orderNumbers` is stored as an array; when a
// match is found, any new order numbers are merged into the existing row.
export async function findOrCreateWorkOrder({ name, description = '', createdBy = '', orderNumbers = [] }) {
  const clean = String(name || '').trim();
  if (!clean) throw new Error('Work order name is required.');
  const nums = normalizeOrderNumbers(orderNumbers);

  // First, try to find existing work order
  const { data: existing, error: findError } = await supabase
    .from(WORK_ORDERS_TABLE)
    .select('*')
    .ilike('name', clean)
    .limit(1);

  if (findError) throw findError;

  // If found, merge in any new order numbers, then return it.
  if (existing && existing.length > 0) {
    const row = existing[0];
    const merged = normalizeOrderNumbers([...(row.order_numbers || []), ...nums]);
    if (merged.length !== (row.order_numbers || []).length) {
      const { data: updated, error: updErr } = await supabase
        .from(WORK_ORDERS_TABLE)
        .update({ order_numbers: merged })
        .eq('id', row.id)
        .select();
      if (updErr) throw updErr;
      return updated?.[0] || row;
    }
    return row;
  }

  // Otherwise, create new work order
  return await createWorkOrder({ name: clean, description, createdBy, orderNumbers: nums });
}

// Find a work order whose order_numbers array contains the given number
// (case-insensitive). Returns the row or null. Lets the public form reach the
// shared serial pool by any one of the listed order numbers.
export async function findWorkOrderByOrderNumber(orderNumber) {
  const clean = String(orderNumber || '').trim();
  if (!clean) return null;
  // order_numbers stores original casing, so match case-insensitively by
  // scanning candidates that contain the exact value first, then falling back
  // to a client-side case-insensitive compare.
  const { data, error } = await supabase
    .from(WORK_ORDERS_TABLE)
    .select('*')
    .contains('order_numbers', [clean])
    .limit(1);
  if (error) throw error;
  if (data && data.length > 0) return data[0];

  // Case-insensitive fallback: look across recent orders.
  const { data: all, error: allErr } = await supabase
    .from(WORK_ORDERS_TABLE)
    .select('*')
    .order('created_at', { ascending: false });
  if (allErr) throw allErr;
  const lower = clean.toLowerCase();
  return (all || []).find(
    (o) => (o.order_numbers || []).some((n) => String(n).toLowerCase() === lower)
  ) || null;
}

export async function deleteWorkOrder(id) {
  const { error } = await supabase.from(WORK_ORDERS_TABLE).delete().eq('id', id);
  if (error) throw error;
}

// ===== Work order items (serials) =====

// Fetch every item for a work order, paging past the 1000-row cap.
export async function fetchWorkOrderItems(workOrderId) {
  const batchSize = 1000;
  let from = 0;
  const all = [];
  for (;;) {
    const { data, error } = await supabase
      .from(WORK_ORDER_ITEMS_TABLE)
      .select('*')
      .eq('work_order_id', workOrderId)
      .order('created_at', { ascending: true })
      // Tie-breaker: many rows share one created_at, so without a unique
      // second key paging can repeat or skip rows.
      .order('id', { ascending: true })
      .range(from, from + batchSize - 1);
    if (error) throw error;
    if (!data || data.length === 0) break;
    all.push(...data);
    if (data.length < batchSize) break;
    from += batchSize;
  }
  return all;
}

// Insert serials for one category. Duplicates (same work order + category +
// serial) are ignored so re-uploading a sheet is safe.
export async function insertWorkOrderItems(workOrderId, category, serials) {
  const seen = new Set();
  const payload = [];
  for (const raw of serials) {
    const serial = String(raw || '').trim();
    if (!serial) continue;
    const dedupeKey = serial.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    payload.push({ work_order_id: workOrderId, category, serial });
  }
  if (payload.length === 0) return { inserted: 0 };

  // Ignore rows that collide with the unique index (already imported).
  const { data, error } = await supabase
    .from(WORK_ORDER_ITEMS_TABLE)
    .upsert(payload, {
      onConflict: 'work_order_id,category,serial',
      ignoreDuplicates: true,
    })
    .select();
  if (error) throw error;
  return { inserted: data?.length || 0 };
}

// Mark a single item as used.
export async function markItemUsed(id, usedBy = '') {
  const { data, error } = await supabase
    .from(WORK_ORDER_ITEMS_TABLE)
    .update({ status: 'used', used_by: usedBy || null, used_at: new Date().toISOString() })
    .eq('id', id)
    .select();
  if (error) throw error;
  return data?.[0] || null;
}

// Revert a used item back to available.
export async function markItemAvailable(id) {
  const { data, error } = await supabase
    .from(WORK_ORDER_ITEMS_TABLE)
    .update({ status: 'available', used_by: null, used_at: null })
    .eq('id', id)
    .select();
  if (error) throw error;
  return data?.[0] || null;
}

// Edit a serial and propagate the new text everywhere it is stored.
// Updates the work_order_items row, then every installation (which stores the
// serial as plain text) tied to the same work order with the old serial.
// JCR and the other reports read from installations, so they pick it up.
// `workOrder` is the work_orders row ({ name, order_numbers }).
export async function updateWorkOrderItemSerial(item, newSerialRaw, workOrder) {
  const newSerial = String(newSerialRaw || '').trim();
  const oldSerial = String(item.serial || '').trim();
  if (!newSerial) throw new Error('Serial cannot be empty.');
  if (newSerial === oldSerial) return { installationsUpdated: 0 };

  const { error } = await supabase
    .from(WORK_ORDER_ITEMS_TABLE)
    .update({ serial: newSerial })
    .eq('id', item.id);
  if (error) {
    if (error.code === '23505') {
      throw new Error(`Serial "${newSerial}" already exists in this work order.`);
    }
    throw error;
  }

  const column = { module: 'module_serial', battery: 'battery_serial', luminaire: 'luminaire_serial' }[item.category];
  const orderKeys = normalizeOrderNumbers([workOrder?.name, ...(workOrder?.order_numbers || [])]);
  if (!column || orderKeys.length === 0) return { installationsUpdated: 0 };

  // Installations store the work order as free text; match case-insensitively.
  const { data: candidates, error: findErr } = await supabase
    .from('installations')
    .select(`id, work_order, ${column}`)
    .ilike(column, oldSerial.replace(/[\\%_]/g, '\\$&'));
  // Any failure from here on restores the original serial so the two tables
  // never disagree.
  const rollback = async () => {
    await supabase.from(WORK_ORDER_ITEMS_TABLE).update({ serial: oldSerial }).eq('id', item.id);
  };
  if (findErr) {
    await rollback();
    throw findErr;
  }
  const keys = new Set(orderKeys.map((k) => k.toLowerCase()));
  const ids = (candidates || [])
    .filter((r) => keys.has(String(r.work_order || '').trim().toLowerCase()))
    .map((r) => r.id);
  if (ids.length === 0) return { installationsUpdated: 0 };

  const { data: updated, error: updErr } = await supabase
    .from('installations')
    .update({ [column]: newSerial })
    .in('id', ids)
    .select('id');
  if (updErr) {
    await rollback();
    throw updErr;
  }
  return { installationsUpdated: updated?.length || 0 };
}

export async function deleteWorkOrderItem(id) {
  const { error } = await supabase.from(WORK_ORDER_ITEMS_TABLE).delete().eq('id', id);
  if (error) throw error;
}

// Mark several items as used in a single request. Cuts the per-submission
// request count (previously one UPDATE per serial) down to one.
export async function markItemsUsed(ids, usedBy = '') {
  const list = (ids || []).filter(Boolean);
  if (list.length === 0) return { updated: 0 };
  const { data, error } = await supabase
    .from(WORK_ORDER_ITEMS_TABLE)
    .update({ status: 'used', used_by: usedBy || null, used_at: new Date().toISOString() })
    .in('id', list)
    .select();
  if (error) throw error;
  return { updated: data?.length || 0 };
}

// Compute per-category totals/used counts from a flat items array.
export function summarizeItems(items) {
  const summary = {};
  for (const { key } of WO_CATEGORIES) {
    summary[key] = { total: 0, used: 0 };
  }
  for (const item of items) {
    const bucket = summary[item.category];
    if (!bucket) continue;
    bucket.total += 1;
    if (item.status === 'used') bucket.used += 1;
  }
  const total = Object.values(summary).reduce((s, b) => s + b.total, 0);
  const used = Object.values(summary).reduce((s, b) => s + b.used, 0);
  return { summary, total, used, pending: total - used };
}

// Read a serial list from an uploaded spreadsheet/CSV file.
export async function parseSerialFile(file) {
  const rows = await readSheetRows(file);
  return extractIdList(rows);
}


// Check if a serial number is already used in ANY work order.
// Returns { isUsed: boolean, workOrder: string|null, usedBy: string|null, usedAt: string|null }
export async function checkSerialUsageAcrossWorkOrders(serial, category) {
  const cleanSerial = String(serial || '').trim();
  if (!cleanSerial) return { isUsed: false, workOrder: null, usedBy: null, usedAt: null };

  // Query all work order items with this serial and category
  const { data, error } = await supabase
    .from(WORK_ORDER_ITEMS_TABLE)
    .select(`
      *,
      work_orders:work_order_id (name)
    `)
    .eq('category', category)
    .ilike('serial', cleanSerial)
    .eq('status', 'used')
    .limit(1);

  if (error) throw error;

  if (data && data.length > 0) {
    const item = data[0];
    return {
      isUsed: true,
      workOrder: item.work_orders?.name || 'Unknown',
      usedBy: item.used_by,
      usedAt: item.used_at,
    };
  }

  return { isUsed: false, workOrder: null, usedBy: null, usedAt: null };
}

// Check multiple serial numbers at once for efficiency
// Returns a map: { serial: { isUsed, workOrder, usedBy, usedAt } }
export async function checkMultipleSerialsUsage(serials, category) {
  const cleanSerials = serials.map(s => String(s || '').trim()).filter(Boolean);
  if (cleanSerials.length === 0) return {};

  const { data, error } = await supabase
    .from(WORK_ORDER_ITEMS_TABLE)
    .select(`
      *,
      work_orders:work_order_id (name)
    `)
    .eq('category', category)
    .in('serial', cleanSerials)
    .eq('status', 'used');

  if (error) throw error;

  const result = {};
  for (const serial of cleanSerials) {
    result[serial] = { isUsed: false, workOrder: null, usedBy: null, usedAt: null };
  }

  for (const item of data || []) {
    result[item.serial] = {
      isUsed: true,
      workOrder: item.work_orders?.name || 'Unknown',
      usedBy: item.used_by,
      usedAt: item.used_at,
    };
  }

  return result;
}

// Mark several items as available in a single request (reverse of markItemsUsed).
export async function markItemsAvailable(ids) {
  const list = (ids || []).filter(Boolean);
  if (list.length === 0) return { updated: 0 };
  const { data, error } = await supabase
    .from(WORK_ORDER_ITEMS_TABLE)
    .update({ status: 'available', used_by: null, used_at: null })
    .in('id', list)
    .select();
  if (error) throw error;
  return { updated: data?.length || 0 };
}

// Release the work order item serials consumed by an installation record,
// marking them back to "available". Called when an installation is deleted so
// its module / battery / luminaire serials become usable again.
// `installation` is a row with work_order + the three *_serial fields.
export async function releaseInstallationWorkOrderItems(installation) {
  if (!installation) return { released: 0 };
  const workOrderNo = String(installation.work_order || '').trim();
  if (!workOrderNo) return { released: 0 };

  // Locate the shared serial pool for this work order number.
  const workOrder = await findWorkOrderByOrderNumber(workOrderNo);
  if (!workOrder) return { released: 0 };

  const wanted = [
    { category: 'module', serial: String(installation.module_serial || '').trim() },
    { category: 'battery', serial: String(installation.battery_serial || '').trim() },
    { category: 'luminaire', serial: String(installation.luminaire_serial || '').trim() },
  ].filter((w) => w.serial);
  if (wanted.length === 0) return { released: 0 };

  const items = await fetchWorkOrderItems(workOrder.id);
  const ids = [];
  for (const { category, serial } of wanted) {
    const lower = serial.toLowerCase();
    const match = items.find(
      (it) =>
        it.category === category &&
        String(it.serial).toLowerCase() === lower &&
        it.status === 'used'
    );
    if (match) ids.push(match.id);
  }

  const { updated } = await markItemsAvailable(ids);
  return { released: updated };
}

// ===== Bulk Status Update =====
// Parse a spreadsheet with columns: Serial Number, Status, Name of User
// Updates the status of work order items and records who updated them.
export async function parseStatusUpdateFile(file) {
  const { readSheetRows } = await import('./spreadsheet');
  const rows = await readSheetRows(file);
  if (!rows.length) return { updates: [], errors: [] };

  // Find header row (looks for columns like "serial", "status", "user", "name")
  let headerRowIdx = -1;
  let serialColIdx = -1;
  let statusColIdx = -1;
  let userColIdx = -1;

  for (let i = 0; i < Math.min(rows.length, 5); i++) {
    const row = rows[i];
    for (let j = 0; j < row.length; j++) {
      const cell = String(row[j] || '').toLowerCase().trim();
      if (/^serial\s*(number|no\.?)?$|^s\.?\s*no\.?$/.test(cell)) serialColIdx = j;
      if (/^status$/.test(cell)) statusColIdx = j;
      if (/^(name\s*of\s*)?user$|^updated\s*by$|^assigned\s*to$/.test(cell)) userColIdx = j;
    }
    if (serialColIdx >= 0 && statusColIdx >= 0) {
      headerRowIdx = i;
      break;
    }
  }

  if (headerRowIdx < 0 || serialColIdx < 0 || statusColIdx < 0) {
    return {
      updates: [],
      errors: [
        'Could not find required columns: "Serial Number", "Status", and optionally "Name of User". ' +
        'Please ensure your Excel file has these column headers.',
      ],
    };
  }

  const updates = [];
  const errors = [];
  
  // Parse data rows (skip header and empty rows)
  for (let i = headerRowIdx + 1; i < rows.length; i++) {
    const row = rows[i];
    const serial = String(row[serialColIdx] || '').trim();
    const status = String(row[statusColIdx] || '').trim().toLowerCase();
    const user = userColIdx >= 0 ? String(row[userColIdx] || '').trim() : '';

    if (!serial) continue; // Skip empty rows

    // Validate status
    if (!['available', 'used', 'pending'].includes(status)) {
      errors.push(`Row ${i + 1}: Invalid status "${status}". Must be "available", "used", or "pending".`);
      continue;
    }

    updates.push({
      serial,
      status,
      usedBy: user || null,
      rowNum: i + 1,
    });
  }

  if (updates.length === 0 && errors.length === 0) {
    errors.push('No valid data rows found in the spreadsheet.');
  }

  return { updates, errors };
}

// Apply bulk status updates to work order items
// `workOrderId` - the work order to update
// `updates` - array of { serial, status, usedBy } objects
// Returns { successful: number, failed: number, errors: [] }
export async function applyBulkStatusUpdates(workOrderId, updates) {
  if (!updates || updates.length === 0) {
    return { successful: 0, failed: 0, errors: [] };
  }

  const items = await fetchWorkOrderItems(workOrderId);
  const errors = [];
  let successful = 0;
  let failed = 0;

  for (const update of updates) {
    try {
      const serial = String(update.serial || '').trim();
      const status = String(update.status || '').trim().toLowerCase();
      const usedBy = update.usedBy || null;

      // Find matching item (case-insensitive serial match)
      const item = items.find(
        (it) => String(it.serial || '').toLowerCase() === serial.toLowerCase()
      );

      if (!item) {
        errors.push(`Serial "${serial}" not found in this work order.`);
        failed += 1;
        continue;
      }

      // Update the item
      let updateData = { status };
      if (status === 'used') {
        updateData.used_by = usedBy;
        updateData.used_at = new Date().toISOString();
      } else if (status === 'available') {
        updateData.used_by = null;
        updateData.used_at = null;
      }
      // For 'pending', just update status, leave used_by and used_at as is

      const { error } = await supabase
        .from(WORK_ORDER_ITEMS_TABLE)
        .update(updateData)
        .eq('id', item.id);

      if (error) {
        errors.push(`Serial "${serial}": Failed to update - ${error.message}`);
        failed += 1;
      } else {
        successful += 1;
      }
    } catch (err) {
      errors.push(`Serial "${update.serial}": ${err.message}`);
      failed += 1;
    }
  }

  return { successful, failed, errors };
}

// ===== Export Work Order Items =====
// Status display options available in the system
export const STATUS_OPTIONS = [
  { value: 'available', label: 'Available', description: 'Unit is in stock and ready to use' },
  { value: 'used', label: 'Used', description: 'Unit has been deployed/installed' },
  { value: 'pending', label: 'Pending', description: 'Unit is in transit or awaiting deployment' },
];

// Export work order items as CSV format (Serial Number, Status, Name of User)
export function exportWorkOrderItemsAsCSV(items, workOrderName) {
  const header = ['Serial Number', 'Status', 'Name of User'];
  const lines = [header.join(',')];

  for (const item of items) {
    const serial = String(item.serial || '').replace(/"/g, '""');
    const status = String(item.status || '').replace(/"/g, '""');
    const usedBy = String(item.used_by || '').replace(/"/g, '""');

    // Escape fields with commas or quotes
    const escapedSerial = /[",\n]/.test(serial) ? `"${serial}"` : serial;
    const escapedStatus = /[",\n]/.test(status) ? `"${status}"` : status;
    const escapedUsedBy = /[",\n]/.test(usedBy) ? `"${usedBy}"` : usedBy;

    lines.push(`${escapedSerial},${escapedStatus},${escapedUsedBy}`);
  }

  // Add BOM (Byte Order Mark) for Excel to handle UTF-8 properly
  const csv = '\uFEFF' + lines.join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  
  // Create filename from work order name
  const safeName = (workOrderName || 'work_order').replace(/[^\w\-]+/g, '_').substring(0, 50);
  link.download = `${safeName}_status_export_${new Date().toISOString().split('T')[0]}.csv`;
  
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

// Get status display info
export function getStatusInfo(status) {
  return STATUS_OPTIONS.find(opt => opt.value === status) || { value: status, label: status, description: '' };
}
