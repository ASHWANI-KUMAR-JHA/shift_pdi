/**
 * Bulk Upload Preview Utility
 * 
 * Handles:
 * - Validating installations against work order inventory
 * - Tracking which items (solar panels, batteries, luminaries) will be used
 * - Detecting conflicts and system items
 * - Generating preview data for user confirmation
 */

import { supabase } from './supabase';
import { WORK_ORDER_ITEMS_TABLE } from './workorders';

// Categories to track
export const ITEM_CATEGORIES = {
  MODULE: 'module',
  BATTERY: 'battery',
  LUMINAIRE: 'luminaire',
};

export const CATEGORY_LABELS = {
  [ITEM_CATEGORIES.MODULE]: 'Solar Panel',
  [ITEM_CATEGORIES.BATTERY]: 'Battery',
  [ITEM_CATEGORIES.LUMINAIRE]: 'Luminaire',
};

export const SERIAL_MAPPING = {
  [ITEM_CATEGORIES.MODULE]: 'module_serial',
  [ITEM_CATEGORIES.BATTERY]: 'battery_serial',
  [ITEM_CATEGORIES.LUMINAIRE]: 'luminaire_serial',
};

/**
 * Analyze installations for preview display.
 * Returns detailed info about what will be imported and what items will be used.
 */
export async function analyzeInstallationsForPreview(installations, workOrderId) {
  const analysis = {
    totalRows: installations.length,
    validRows: 0,
    warnings: [],
    itemsToBeUsed: {
      [ITEM_CATEGORIES.MODULE]: [],
      [ITEM_CATEGORIES.BATTERY]: [],
      [ITEM_CATEGORIES.LUMINAIRE]: [],
    },
    conflicts: [],
    systemItems: [],
  };

  // Fetch existing work order items to track usage
  let workOrderItems = {};
  if (workOrderId) {
    try {
      const { data, error } = await supabase
        .from(WORK_ORDER_ITEMS_TABLE)
        .select('*')
        .eq('work_order_id', workOrderId);
      
      if (!error && data) {
        workOrderItems = data.reduce((acc, item) => {
          const key = `${item.category}:${item.serial}`;
          acc[key] = item;
          return acc;
        }, {});
      }
    } catch (err) {
      console.error('Failed to fetch work order items:', err);
      analysis.warnings.push('Could not validate items against inventory');
    }
  }

  // Analyze each installation
  for (let i = 0; i < installations.length; i++) {
    const inst = installations[i];
    let hasData = false;

    // Check each category
    for (const [category, serialKey] of Object.entries(SERIAL_MAPPING)) {
      const serial = (inst[serialKey] || '').trim();
      if (!serial) continue;

      hasData = true;

      // Check if item exists in work order
      const itemKey = `${category}:${serial}`;
      const workOrderItem = workOrderItems[itemKey];

      if (!workOrderItem) {
        // Item not found in work order - could be:
        // 1. System item (not in this work order)
        // 2. Invalid serial
        analysis.systemItems.push({
          rowNumber: i + 1,
          category: CATEGORY_LABELS[category],
          serial,
          reason: 'Not found in this work order inventory',
        });
        continue;
      }

      if (workOrderItem.status === 'used') {
        // Item already used
        analysis.conflicts.push({
          rowNumber: i + 1,
          category: CATEGORY_LABELS[category],
          serial,
          reason: 'Already marked as used in another installation',
          usedAt: workOrderItem.used_at,
          usedBy: workOrderItem.used_by,
        });
      } else {
        // Item will be used
        analysis.itemsToBeUsed[category].push({
          rowNumber: i + 1,
          serial,
          currentStatus: workOrderItem.status,
        });
      }
    }

    if (hasData) {
      analysis.validRows++;
    }
  }

  return analysis;
}

/**
 * Generate Excel template for bulk upload
 * Optionally pre-fill with existing installation data for editing
 */
export async function downloadBulkUploadTemplate(filename = 'Installation_Template.xlsx', prefillData = null) {
  const XLSX = await import('xlsx');
  
  const columns = [
    { key: 'sno', label: 'S.No' },
    { key: 'exact_location', label: 'Location (Landmark)' },
    { key: 'latitude', label: 'Latitude' },
    { key: 'longitude', label: 'Longitude' },
    { key: 'village', label: 'Village / Gram Panchayat' },
    { key: 'block', label: 'Block' },
    { key: 'assembly_constituency', label: 'Assembly Constituency' },
    { key: 'commissioning_date', label: 'Date of Commissioning (YYYY-MM-DD)' },
    { key: 'module_serial', label: 'Module Serial Number' },
    { key: 'battery_serial', label: 'Battery Serial Number' },
    { key: 'luminaire_serial', label: 'Luminaire Serial Number' },
    { key: 'rms', label: 'RMS (YES/NO)' },
  ];

  const header = columns.map((c) => c.label);
  const aoa = [header];

  // Add pre-fill data if provided
  if (prefillData && Array.isArray(prefillData)) {
    for (const row of prefillData) {
      aoa.push(columns.map((c) => (row?.[c.key] ?? '')));
    }
  } else {
    // Add 10 empty rows for new entries
    for (let i = 0; i < 10; i++) {
      aoa.push(columns.map(() => ''));
    }
  }

  const ws = XLSX.utils.aoa_to_sheet(aoa);
  
  // Set column widths
  ws['!cols'] = [
    { wch: 8 },   // S.No
    { wch: 25 },  // Location
    { wch: 12 },  // Latitude
    { wch: 12 },  // Longitude
    { wch: 25 },  // Village
    { wch: 15 },  // Block
    { wch: 25 },  // Assembly
    { wch: 20 },  // Commissioning Date
    { wch: 20 },  // Module Serial
    { wch: 20 },  // Battery Serial
    { wch: 20 },  // Luminaire Serial
    { wch: 8 },   // RMS
  ];

  // Freeze header row
  ws['!freeze'] = { xSplit: 0, ySplit: 1 };

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Installations');
  XLSX.writeFile(wb, filename.endsWith('.xlsx') ? filename : `${filename}.xlsx`);
}

/**
 * Validate item serials are not duplicated within the upload batch
 */
export function validateNoDuplicateSerials(installations) {
  const serials = {
    [ITEM_CATEGORIES.MODULE]: new Set(),
    [ITEM_CATEGORIES.BATTERY]: new Set(),
    [ITEM_CATEGORIES.LUMINAIRE]: new Set(),
  };

  const duplicates = [];

  for (let i = 0; i < installations.length; i++) {
    const inst = installations[i];

    for (const [category, serialKey] of Object.entries(SERIAL_MAPPING)) {
      const serial = (inst[serialKey] || '').trim();
      if (!serial) continue;

      if (serials[category].has(serial)) {
        duplicates.push({
          rowNumber: i + 1,
          category: CATEGORY_LABELS[category],
          serial,
          reason: 'Duplicate serial within this upload',
        });
      } else {
        serials[category].add(serial);
      }
    }
  }

  return duplicates;
}

/**
 * Categorize preview results for UI display
 */
export function categorizePreviewResults(analysis, duplicates = []) {
  return {
    summary: {
      totalRows: analysis.totalRows,
      validRows: analysis.validRows,
      emptyRows: analysis.totalRows - analysis.validRows,
    },
    items: {
      willUse: {
        solar_panels: analysis.itemsToBeUsed[ITEM_CATEGORIES.MODULE].length,
        batteries: analysis.itemsToBeUsed[ITEM_CATEGORIES.BATTERY].length,
        luminaries: analysis.itemsToBeUsed[ITEM_CATEGORIES.LUMINAIRE].length,
        total: (
          analysis.itemsToBeUsed[ITEM_CATEGORIES.MODULE].length +
          analysis.itemsToBeUsed[ITEM_CATEGORIES.BATTERY].length +
          analysis.itemsToBeUsed[ITEM_CATEGORIES.LUMINAIRE].length
        ),
      },
      cannotUse: analysis.conflicts.length,
      systemItems: analysis.systemItems.length,
      duplicates: duplicates.length,
    },
    details: {
      itemsToBeUsed: analysis.itemsToBeUsed,
      conflicts: analysis.conflicts,
      systemItems: analysis.systemItems,
      duplicates: duplicates,
      warnings: analysis.warnings,
    },
  };
}
