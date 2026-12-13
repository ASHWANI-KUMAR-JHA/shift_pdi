import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
  ArrowLeft, LogOut, RefreshCw, Download, Trash2, ShieldCheck, HardDrive,
  AlertTriangle, CheckCircle2, Search, FileText,
} from 'lucide-react';
import Logo from './Logo';
import {
  KINDS, MIN_AGE_DAYS, loadFileItems, downloadItemsAsZips, deleteItemsSafely,
  loadVerifiedKeys, rememberVerifiedKeys, getStorageUsage, getQuotaBytes, formatBytes, isImageItem, itemKey, isProtectedByAge,
} from '../utils/storageManager';
import './StorageManager.css';

const PAGE_SIZE = 200;

function StorageManager({ onBack, onLogout }) {
  // ---- data
  const [items, setItems] = useState([]);
  const [unmanaged, setUnmanaged] = useState(0);
  const [loading, setLoading] = useState(false);
  const [usage, setUsage] = useState(null);
  const [usageLoading, setUsageLoading] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState(null);

  // ---- filters
  const [kinds, setKinds] = useState({
    site_image: true, attachments: true, signed_pdf: false, wo_pdf: true, jcr_file: true,
  });
  const [workOrder, setWorkOrder] = useState('');
  const [search, setSearch] = useState('');
  const [before, setBefore] = useState('');
  const [minMb, setMinMb] = useState('');
  const [sortBy, setSortBy] = useState('size_desc');
  const [showPreviews, setShowPreviews] = useState(false); // previews download the full image
  const [limit, setLimit] = useState(PAGE_SIZE);

  // ---- selection / state
  const [selected, setSelected] = useState(() => new Set());
  const [verified, setVerified] = useState(() => loadVerifiedKeys()); // downloaded + checked (remembered across reloads)
  const [busy, setBusy] = useState(null); // { mode, done, total, label }
  const cancelRef = useRef(false);
  const [report, setReport] = useState(null); // last download/delete result
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmText, setConfirmText] = useState('');
  const [confirmChecked, setConfirmChecked] = useState(false);

  const flash = useCallback((type, text) => {
    setMessage({ type, text });
    setTimeout(() => setMessage(null), 6000);
  }, []);

  const loadUsage = useCallback(async (opts = {}) => {
    setUsageLoading(true);
    try {
      setUsage(await getStorageUsage(opts));
    } catch (err) {
      setUsage(null);
      flash('error', `Could not read storage usage: ${err.message}`);
    } finally {
      setUsageLoading(false);
    }
  }, [flash]);

  const loadFiles = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const r = await loadFileItems();
      setItems(r.items);
      setUnmanaged(r.unmanaged);
      if (r.errors.length) setError(`Some files could not be listed. ${r.errors.join(' | ')}`);
      setSelected(new Set());
    } catch (err) {
      setError(err.message || String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadFiles();
    loadUsage(); // served from a 10-minute cache when possible
  }, [loadFiles, loadUsage]);

  const workOrders = useMemo(
    () => Array.from(new Set(items.map((i) => i.workOrder).filter(Boolean))).sort(),
    [items]
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const beforeT = before ? new Date(`${before}T23:59:59`).getTime() : null;
    const minBytes = Number(minMb) > 0 ? Number(minMb) * 1024 * 1024 : 0;
    const time = (i) => (i.uploadedAt ? new Date(i.uploadedAt).getTime() : 0);
    const list = items.filter((i) => {
      if (!kinds[i.kind]) return false;
      if (workOrder && i.workOrder !== workOrder) return false;
      if (beforeT && (!i.uploadedAt || new Date(i.uploadedAt).getTime() > beforeT)) return false;
      if (minBytes && i.size < minBytes) return false;
      if (q && !`${i.name} ${i.location} ${i.workOrder} ${i.sno}`.toLowerCase().includes(q)) return false;
      return true;
    });
    const sorters = {
      size_desc: (a, b) => b.size - a.size,
      size_asc: (a, b) => a.size - b.size,
      date_desc: (a, b) => time(b) - time(a),
      date_asc: (a, b) => time(a) - time(b),
      name_asc: (a, b) => a.name.localeCompare(b.name),
    };
    return list.sort(sorters[sortBy] || sorters.size_desc);
  }, [items, kinds, workOrder, search, before, minMb, sortBy]);

  useEffect(() => { setLimit(PAGE_SIZE); }, [kinds, workOrder, search, before, minMb, sortBy]);

  const selectedItems = useMemo(
    () => items.filter((i) => selected.has(itemKey(i))),
    [items, selected]
  );
  const selectedBytes = selectedItems.reduce((s, i) => s + i.size, 0);
  const deletable = selectedItems.filter(
    (i) => verified.has(itemKey(i)) && !i.shared && !isProtectedByAge(i)
  );
  const deletableBytes = deletable.reduce((s, i) => s + i.size, 0);

  const toggle = (item) => {
    const k = itemKey(item);
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(k)) next.delete(k); else next.add(k);
      return next;
    });
  };
  const allFilteredSelected = filtered.length > 0 && filtered.every((i) => selected.has(itemKey(i)));
  const toggleAll = () => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (allFilteredSelected) filtered.forEach((i) => next.delete(itemKey(i)));
      else filtered.forEach((i) => next.add(itemKey(i)));
      return next;
    });
  };

  const statusOf = (i) => {
    if (i.shared) return { cls: 'warn', text: 'Shared' };
    if (isProtectedByAge(i)) return { cls: 'info', text: `New (<${MIN_AGE_DAYS}d)` };
    if (verified.has(itemKey(i))) return { cls: 'ok', text: 'Backed up' };
    return { cls: 'muted', text: 'Not backed up' };
  };

  // ---- actions
  const handleDownload = async () => {
    if (busy) {
      flash('error', 'A download or delete is already running. Please wait for it to finish.');
      return;
    }
    if (selectedItems.length === 0) {
      flash('error', 'Select at least one file to download.');
      return;
    }
    cancelRef.current = false;
    setReport(null);
    setBusy({ mode: 'download', done: 0, total: selectedItems.length, label: 'Starting...' });
    try {
      const r = await downloadItemsAsZips(
        selectedItems,
        (p) => setBusy({ mode: 'download', ...p }),
        () => cancelRef.current
      );
      setVerified((prev) => new Set([...prev, ...r.verified]));
      rememberVerifiedKeys([...r.verified]);
      setReport({ type: 'download', ok: r.verified.size, failed: r.failed, zips: r.zips });
      if (r.failed.length === 0 && r.verified.size > 0) {
        flash('success', `Downloaded ${r.verified.size} files in ${r.zips} ZIP file(s). Open them to check before deleting.`);
      }
    } catch (err) {
      flash('error', `Download failed: ${err.message}`);
    } finally {
      setBusy(null);
    }
  };

  const openDelete = () => {
    if (busy) {
      flash('error', 'A download or delete is already running. Please wait for it to finish.');
      return;
    }
    if (selectedItems.length === 0) {
      flash('error', 'Select the files you want to delete first.');
      return;
    }
    if (deletable.length === 0) {
      const notBackedUp = selectedItems.filter((i) => !verified.has(itemKey(i))).length;
      flash(
        'error',
        notBackedUp > 0
          ? `Nothing can be deleted yet: ${notBackedUp} selected file(s) have not been downloaded and verified. Click "Download selected (ZIP)" first.`
          : `Nothing can be deleted: the selected files are protected (uploaded in the last ${MIN_AGE_DAYS} days) or shared by several records.`
      );
      return;
    }
    setConfirmText('');
    setConfirmChecked(false);
    setConfirmOpen(true);
  };

  const handleDelete = async () => {
    const batch = deletable;
    setConfirmOpen(false);
    setReport(null);
    setBusy({ mode: 'delete', done: 0, total: batch.length, label: 'Checking permissions...' });
    try {
      const r = await deleteItemsSafely(batch, verified, (p) => setBusy({ mode: 'delete', ...p }));
      setReport({ type: 'delete', ok: r.deleted.size, failed: r.failed, bytes: batch.filter((b) => r.deleted.has(itemKey(b))).reduce((s, b) => s + b.size, 0) });
      rememberVerifiedKeys([], [...r.deleted]);
      setItems((prev) => prev.filter((i) => !r.deleted.has(itemKey(i))));
      setSelected((prev) => {
        const next = new Set(prev);
        r.deleted.forEach((k) => next.delete(k));
        return next;
      });
      loadUsage();
    } catch (err) {
      flash('error', err.message);
    } finally {
      setBusy(null);
    }
  };

  const quota = getQuotaBytes();
  const used = usage?.totalBytes || 0;
  const pct = Math.min(100, (used / quota) * 100);
  const visible = filtered.slice(0, limit);
  const confirmReady = confirmText.trim().toUpperCase() === 'DELETE' && confirmChecked;

  return (
    <div className="sm-page">
      <header className="sm-header">
        <div className="sm-header-inner">
          <div className="sm-header-left">
            <button className="sm-hbtn" onClick={onBack}><ArrowLeft size={18} /><span>Back</span></button>
            <Logo size="medium" />
            <div>
              <h1>Storage Manager</h1>
              <span className="sm-sub">Download and clean up uploaded files</span>
            </div>
          </div>
          <button className="sm-hbtn logout" onClick={onLogout}><LogOut size={18} /><span>Logout</span></button>
        </div>
      </header>

      <div className="sm-body">
        {message && <div className={`sm-msg ${message.type}`}>{message.text}</div>}
        {error && <div className="sm-msg error">{error}</div>}

        {/* Usage */}
        <section className="sm-card">
          <div className="sm-card-head">
            <h2><HardDrive size={16} /> Supabase storage</h2>
            <button className="sm-btn" onClick={() => loadUsage({ force: true })} disabled={usageLoading}>
              <RefreshCw size={14} className={usageLoading ? 'spin' : ''} /> Refresh
            </button>
          </div>
          {usage?.source === 'unavailable' ? (
            <p className="sm-note">
              Exact usage needs <code>supabase_storage_manager.sql</code> (run once in the Supabase SQL editor).
              Until then you can{' '}
              <button className="sm-btn" onClick={() => loadUsage({ force: true, allowListing: true })} disabled={usageLoading}>
                estimate from file listings
              </button>{' '}
              (makes several requests, so use it sparingly).
            </p>
          ) : usage ? (
            <>
              <div className="sm-usage-line">
                <strong>{formatBytes(used)}</strong> of {formatBytes(quota)} ({pct.toFixed(1)}%)
                {usage.databaseBytes != null && <span className="sm-dim"> · Database: {formatBytes(usage.databaseBytes)}</span>}
              </div>
              <div className="sm-bar"><div className={`sm-bar-fill ${pct > 85 ? 'hot' : ''}`} style={{ width: `${pct}%` }} /></div>
              <table className="sm-mini">
                <thead><tr><th>Bucket</th><th>Files</th><th>Size</th></tr></thead>
                <tbody>
                  {usage.buckets.map((b) => (
                    <tr key={b.bucket}><td>{b.bucket}</td><td>{b.files.toLocaleString()}</td><td>{formatBytes(b.bytes)}</td></tr>
                  ))}
                </tbody>
              </table>
              {usage.source === 'listing' && (
                <p className="sm-note">
                  Estimated from bucket listings. Run <code>supabase_storage_manager.sql</code> for exact totals including the database size.
                </p>
              )}
              <p className="sm-note">Quota shown is {formatBytes(quota)}; set <code>VITE_STORAGE_QUOTA_GB</code> in .env to match your plan.</p>
            </>
          ) : (
            <p className="sm-dim">{usageLoading ? 'Loading...' : 'Usage unavailable.'}</p>
          )}
        </section>

        {/* Safety explainer */}
        <section className="sm-card sm-safety">
          <ShieldCheck size={18} />
          <div>
            <strong>How deletion stays safe</strong>
            <ul>
              <li>Only files listed here can be deleted: installation files, Work Order Tracking files and Work Order PDFs. Nothing else in storage is touched.</li>
              <li>A file is deletable only after you download it here and the ZIP passes an integrity check.</li>
              <li>Files uploaded in the last {MIN_AGE_DAYS} days are protected, so new uploads are never affected.</li>
              <li>The link on the record is cleared first, then the file is removed, so the site never shows a broken image.</li>
            </ul>
          </div>
        </section>

        {/* Filters */}
        <section className="sm-card">
          <div className="sm-filters">
            {KINDS.map((k) => (
              <label key={k.key} className="sm-check">
                <input type="checkbox" checked={!!kinds[k.key]} onChange={(e) => setKinds((p) => ({ ...p, [k.key]: e.target.checked }))} />
                {k.label}
              </label>
            ))}
            <select value={workOrder} onChange={(e) => setWorkOrder(e.target.value)}>
              <option value="">All work orders</option>
              {workOrders.map((w) => <option key={w} value={w}>{w}</option>)}
            </select>
            <label className="sm-date">Uploaded on or before
              <input type="date" value={before} onChange={(e) => setBefore(e.target.value)} />
            </label>
            <label className="sm-date">Sort
              <select value={sortBy} onChange={(e) => setSortBy(e.target.value)}>
                <option value="size_desc">Size: largest first</option>
                <option value="size_asc">Size: smallest first</option>
                <option value="date_desc">Uploaded: newest first</option>
                <option value="date_asc">Uploaded: oldest first</option>
                <option value="name_asc">Name A-Z</option>
              </select>
            </label>
            <label className="sm-date">Min size (MB)
              <input type="number" min="0" step="0.1" value={minMb} onChange={(e) => setMinMb(e.target.value)} style={{ width: 80 }} />
            </label>
            <label className="sm-check" title="Loads the full-size image for each visible row, which uses download bandwidth">
              <input type="checkbox" checked={showPreviews} onChange={(e) => setShowPreviews(e.target.checked)} />
              Show previews
            </label>
            <div className="sm-search"><Search size={14} />
              <input placeholder="Search name, location, S.No" value={search} onChange={(e) => setSearch(e.target.value)} />
            </div>
            <button className="sm-btn" onClick={loadFiles} disabled={loading || !!busy}>
              <RefreshCw size={14} className={loading ? 'spin' : ''} /> Reload
            </button>
          </div>
        </section>

        {/* Action bar */}
        <section className="sm-actions">
          <div>
            <strong>{filtered.length.toLocaleString()}</strong> files match ·{' '}
            <strong>{selectedItems.length.toLocaleString()}</strong> selected ({formatBytes(selectedBytes)}) ·{' '}
            <strong>{deletable.length.toLocaleString()}</strong> ready to delete ({formatBytes(deletableBytes)})
          </div>
          <div className="sm-actions-btns">
<button className="sm-btn primary" title={`Uses about ${formatBytes(selectedBytes)} of download bandwidth`} onClick={handleDownload}>
              <Download size={14} /> Download selected (ZIP)
            </button>
            <button className="sm-btn danger" onClick={openDelete}>
              <Trash2 size={14} /> Delete backed-up ({deletable.length})
            </button>
          </div>
        </section>

        {busy && (
          <section className="sm-card">
            <div className="sm-usage-line">{busy.label}</div>
            <div className="sm-bar"><div className="sm-bar-fill" style={{ width: `${busy.total ? (busy.done / busy.total) * 100 : 0}%` }} /></div>
            {busy.mode === 'download' && (
              <button className="sm-btn" onClick={() => { cancelRef.current = true; }}>Cancel after current ZIP part</button>
            )}
          </section>
        )}

        {report && (
          <section className={`sm-card sm-report ${report.failed.length ? 'has-fail' : ''}`}>
            <h2>{report.failed.length ? <AlertTriangle size={16} /> : <CheckCircle2 size={16} />}{' '}
              {report.type === 'download' ? 'Download result' : 'Delete result'}</h2>
            <p>
              {report.type === 'download'
                ? `${report.ok} file(s) downloaded and verified in ${report.zips} ZIP file(s).`
                : `${report.ok} file(s) deleted, ${formatBytes(report.bytes)} freed.`}
              {report.failed.length > 0 && ` ${report.failed.length} not processed:`}
            </p>
            {report.failed.length > 0 && (
              <ul className="sm-fails">
                {report.failed.slice(0, 50).map((f, i) => (
                  <li key={i}>{f.item.name} ({f.item.workOrder || 'no work order'}): {f.error}</li>
                ))}
                {report.failed.length > 50 && <li>...and {report.failed.length - 50} more</li>}
              </ul>
            )}
          </section>
        )}

        {/* Table */}
        <section className="sm-card sm-table-card">
          {loading ? <p className="sm-dim">Loading files...</p> : (
            <table className="sm-table">
              <thead>
                <tr>
                  <th><input type="checkbox" checked={allFilteredSelected} onChange={toggleAll} disabled={!filtered.length} /></th>
                  <th>Preview</th><th>File</th><th>Type</th><th>Work order</th><th>S.No</th>
                  <th>Location</th><th>Size</th><th>Uploaded</th><th>Status</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((i) => {
                  const k = itemKey(i);
                  const st = statusOf(i);
                  return (
                    <tr key={k} className={selected.has(k) ? 'sel' : ''}>
                      <td><input type="checkbox" checked={selected.has(k)} onChange={() => toggle(i)} /></td>
                      <td>
                        {isImageItem(i) && showPreviews
                          ? <img className="sm-thumb" src={i.url} alt="" loading="lazy" />
                          : <FileText size={22} className="sm-dim" />}
                      </td>
                      <td className="sm-name"><a href={i.url} target="_blank" rel="noreferrer">{i.name}</a></td>
                      <td>{KINDS.find((x) => x.key === i.kind)?.label}</td>
                      <td>{i.workOrder || '-'}</td>
                      <td>{i.sno || '-'}</td>
                      <td>{i.location || '-'}</td>
                      <td>{formatBytes(i.size)}</td>
                      <td>{i.uploadedAt ? new Date(i.uploadedAt).toLocaleDateString() : '-'}</td>
                      <td><span className={`sm-chip ${st.cls}`}>{st.text}</span></td>
                    </tr>
                  );
                })}
                {visible.length === 0 && <tr><td colSpan={10} className="sm-dim sm-empty">No files match.</td></tr>}
              </tbody>
            </table>
          )}
          {filtered.length > limit && (
            <button className="sm-btn" onClick={() => setLimit((l) => l + PAGE_SIZE)}>
              Show more ({filtered.length - limit} remaining)
            </button>
          )}
          {unmanaged > 0 && (
            <p className="sm-note">{unmanaged} file reference(s) were skipped because their storage path is missing or outside the managed folders.</p>
          )}
        </section>
      </div>

      {confirmOpen && (
        <div className="sm-modal-bg" onClick={() => setConfirmOpen(false)}>
          <div className="sm-modal" onClick={(e) => e.stopPropagation()}>
            <h3><AlertTriangle size={18} /> Permanently delete {deletable.length} file(s)?</h3>
            <p>This frees about <strong>{formatBytes(deletableBytes)}</strong>. The files will be removed from storage and unlinked from their installation records. Only your downloaded ZIP copies will remain.</p>
            {deletable.some((i) => i.kind === 'wo_pdf') && (
              <p className="sm-note">Work order PDFs will disappear from the PDF list on the Work Orders page.</p>
            )}
            {deletable.some((i) => i.kind === 'jcr_file') && (
              <p className="sm-note">Tracking files will be removed from the file list on the Work Order Tracking page.</p>
            )}
            <label className="sm-check">
              <input type="checkbox" checked={confirmChecked} onChange={(e) => setConfirmChecked(e.target.checked)} />
              I opened the downloaded ZIP file(s) and the files are there.
            </label>
            <label>Type <strong>DELETE</strong> to confirm
              <input className="sm-confirm-input" value={confirmText} onChange={(e) => setConfirmText(e.target.value)} autoFocus />
            </label>
            <div className="sm-modal-btns">
              <button className="sm-btn" onClick={() => setConfirmOpen(false)}>Cancel</button>
              <button className="sm-btn danger" disabled={!confirmReady} onClick={handleDelete}>Delete permanently</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default StorageManager;
