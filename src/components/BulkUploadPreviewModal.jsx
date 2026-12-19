import React, { useState } from 'react';
import {
  X, AlertCircle, CheckCircle, AlertTriangle, Package,
  RefreshCw, Eye, EyeOff, Trash2, Download,
} from 'lucide-react';
import './BulkUploadPreviewModal.css';

function BulkUploadPreviewModal({
  isOpen,
  onClose,
  onConfirm,
  onRevert,
  previewData,
  loading = false,
  confirming = false,
}) {
  const [expandedSection, setExpandedSection] = useState(null);
  const [filterCategory, setFilterCategory] = useState('all');

  if (!isOpen || !previewData) return null;

  const { summary, items, details } = previewData;
  const hasErrors = items.cannotUse > 0 || items.duplicates > 0;
  const canProceed = !hasErrors;

  const toggleSection = (section) => {
    setExpandedSection(expandedSection === section ? null : section);
  };

  const getSeverityClass = (conflictCount) => {
    if (conflictCount === 0) return 'success';
    if (conflictCount < 5) return 'warning';
    return 'error';
  };

  return (
    <div className="bulk-upload-modal-overlay" onClick={onClose}>
      <div className="bulk-upload-modal" onClick={(e) => e.stopPropagation()}>
        {/* Header */}
        <div className="bulk-upload-header">
          <div className="bulk-upload-title">
            <Package size={20} />
            <h2>Bulk Upload Preview</h2>
          </div>
          <button className="modal-close" onClick={onClose} disabled={confirming}>
            <X size={20} />
          </button>
        </div>

        {/* Loading State */}
        {loading && (
          <div className="bulk-upload-loading">
            <RefreshCw size={24} className="spin" />
            <p>Analyzing your data and work order inventory...</p>
          </div>
        )}

        {/* Main Content */}
        {!loading && (
          <div className="bulk-upload-content">
            {/* Summary Section */}
            <div className="summary-section">
              <div className="summary-cards">
                <div className="card card-info">
                  <div className="card-icon">📊</div>
                  <div className="card-content">
                    <div className="card-label">Installation Entries</div>
                    <div className="card-value">{summary.totalRows}</div>
                    <div className="card-hint">{summary.validRows} with data • {summary.emptyRows} empty</div>
                  </div>
                </div>

                <div className={`card card-${getSeverityClass(items.cannotUse)}`}>
                  <div className="card-icon">
                    {hasErrors ? <AlertTriangle size={20} /> : <CheckCircle size={20} />}
                  </div>
                  <div className="card-content">
                    <div className="card-label">Status</div>
                    <div className="card-value">
                      {hasErrors ? 'Review Issues' : 'Ready to Upload'}
                    </div>
                    <div className="card-hint">
                      {items.cannotUse > 0 && `${items.cannotUse} conflicting items • `}
                      {items.systemItems > 0 && `${items.systemItems} system items • `}
                      {items.duplicates > 0 && `${items.duplicates} duplicates`}
                    </div>
                  </div>
                </div>

                <div className="card card-primary">
                  <div className="card-icon">✅</div>
                  <div className="card-content">
                    <div className="card-label">Items to Use</div>
                    <div className="card-value">{items.willUse.total}</div>
                    <div className="card-hint">
                      🔆 {items.willUse.solar_panels} panels • 
                      🔋 {items.willUse.batteries} batteries • 
                      💡 {items.willUse.luminaries} lights
                    </div>
                  </div>
                </div>
              </div>
            </div>

            {/* Items to Be Used */}
            {items.willUse.total > 0 && (
              <div className="detail-section">
                <button
                  className="section-toggle"
                  onClick={() => toggleSection('items')}
                >
                  <span>
                    {expandedSection === 'items' ? <EyeOff size={16} /> : <Eye size={16} />}
                    Items to Mark as Used ({items.willUse.total})
                  </span>
                  <span className="toggle-arrow">{expandedSection === 'items' ? '▼' : '▶'}</span>
                </button>

                {expandedSection === 'items' && (
                  <div className="section-content">
                    {items.willUse.solar_panels > 0 && (
                      <div className="item-category">
                        <div className="category-title">🔆 Solar Panels ({items.willUse.solar_panels})</div>
                        <div className="item-list">
                          {details.itemsToBeUsed.module.map((item, idx) => (
                            <div key={`module-${idx}`} className="item-entry">
                              <span className="item-serial">{item.serial}</span>
                              <span className="item-hint">Row {item.rowNumber} • {item.currentStatus}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {items.willUse.batteries > 0 && (
                      <div className="item-category">
                        <div className="category-title">🔋 Batteries ({items.willUse.batteries})</div>
                        <div className="item-list">
                          {details.itemsToBeUsed.battery.map((item, idx) => (
                            <div key={`battery-${idx}`} className="item-entry">
                              <span className="item-serial">{item.serial}</span>
                              <span className="item-hint">Row {item.rowNumber} • {item.currentStatus}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {items.willUse.luminaries > 0 && (
                      <div className="item-category">
                        <div className="category-title">💡 Luminaries ({items.willUse.luminaries})</div>
                        <div className="item-list">
                          {details.itemsToBeUsed.luminaire.map((item, idx) => (
                            <div key={`luminaire-${idx}`} className="item-entry">
                              <span className="item-serial">{item.serial}</span>
                              <span className="item-hint">Row {item.rowNumber} • {item.currentStatus}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* System Items (Not in this work order) */}
            {items.systemItems > 0 && (
              <div className="detail-section">
                <button
                  className="section-toggle warning"
                  onClick={() => toggleSection('system')}
                >
                  <span>
                    {expandedSection === 'system' ? <EyeOff size={16} /> : <Eye size={16} />}
                    System Items — Not in This Work Order ({items.systemItems})
                  </span>
                  <span className="toggle-arrow">{expandedSection === 'system' ? '▼' : '▶'}</span>
                </button>

                {expandedSection === 'system' && (
                  <div className="section-content">
                    <div className="warning-message">
                      <AlertCircle size={16} />
                      <span>
                        These items are not found in this work order's inventory.
                        They may belong to another work order or be manually managed.
                      </span>
                    </div>
                    <div className="conflict-list">
                      {details.systemItems.map((item, idx) => (
                        <div key={`system-${idx}`} className="conflict-item">
                          <div className="conflict-header">
                            <span className="conflict-category">{item.category}</span>
                            <span className="conflict-serial">{item.serial}</span>
                            <span className="conflict-row">Row {item.rowNumber}</span>
                          </div>
                          <div className="conflict-reason">{item.reason}</div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Conflicts (Already Used) */}
            {items.cannotUse > 0 && (
              <div className="detail-section">
                <button
                  className="section-toggle error"
                  onClick={() => toggleSection('conflicts')}
                >
                  <span>
                    {expandedSection === 'conflicts' ? <EyeOff size={16} /> : <Eye size={16} />}
                    ⚠️ Conflicts — Items Already Used ({items.cannotUse})
                  </span>
                  <span className="toggle-arrow">{expandedSection === 'conflicts' ? '▼' : '▶'}</span>
                </button>

                {expandedSection === 'conflicts' && (
                  <div className="section-content">
                    <div className="error-message">
                      <AlertCircle size={16} />
                      <span>
                        These items are already marked as used. Resolve conflicts before uploading.
                      </span>
                    </div>
                    <div className="conflict-list">
                      {details.conflicts.map((item, idx) => (
                        <div key={`conflict-${idx}`} className="conflict-item error">
                          <div className="conflict-header">
                            <span className="conflict-category">{item.category}</span>
                            <span className="conflict-serial">{item.serial}</span>
                            <span className="conflict-row">Row {item.rowNumber}</span>
                          </div>
                          <div className="conflict-reason">{item.reason}</div>
                          {item.usedBy && (
                            <div className="conflict-detail">Used by: {item.usedBy}</div>
                          )}
                          {item.usedAt && (
                            <div className="conflict-detail">Used at: {new Date(item.usedAt).toLocaleDateString()}</div>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Duplicates */}
            {items.duplicates > 0 && (
              <div className="detail-section">
                <button
                  className="section-toggle error"
                  onClick={() => toggleSection('duplicates')}
                >
                  <span>
                    {expandedSection === 'duplicates' ? <EyeOff size={16} /> : <Eye size={16} />}
                    🔁 Duplicates in Upload ({items.duplicates})
                  </span>
                  <span className="toggle-arrow">{expandedSection === 'duplicates' ? '▼' : '▶'}</span>
                </button>

                {expandedSection === 'duplicates' && (
                  <div className="section-content">
                    <div className="error-message">
                      <AlertCircle size={16} />
                      <span>
                        Remove duplicate entries before uploading. Each item can only be used once.
                      </span>
                    </div>
                    <div className="conflict-list">
                      {details.duplicates.map((item, idx) => (
                        <div key={`dup-${idx}`} className="conflict-item error">
                          <div className="conflict-header">
                            <span className="conflict-category">{item.category}</span>
                            <span className="conflict-serial">{item.serial}</span>
                            <span className="conflict-row">Row {item.rowNumber}</span>
                          </div>
                          <div className="conflict-reason">{item.reason}</div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Warnings */}
            {details.warnings.length > 0 && (
              <div className="warnings-section">
                {details.warnings.map((warning, idx) => (
                  <div key={`warn-${idx}`} className="warning-banner">
                    <AlertTriangle size={16} />
                    <span>{warning}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Footer Actions */}
        {!loading && (
          <div className="bulk-upload-footer">
            <div className="footer-info">
              {hasErrors && (
                <div className="error-info">
                  <AlertCircle size={16} />
                  <span>Resolve all conflicts and duplicates before uploading</span>
                </div>
              )}
              {!hasErrors && items.willUse.total > 0 && (
                <div className="success-info">
                  <CheckCircle size={16} />
                  <span>All validations passed. Ready to upload!</span>
                </div>
              )}
            </div>

            <div className="footer-actions">
              <button
                className="btn-secondary"
                onClick={onRevert}
                disabled={confirming}
                title="Cancel and return to edit uploaded data"
              >
                <Trash2 size={16} /> Revert Upload
              </button>

              <button
                className="btn-primary"
                onClick={onConfirm}
                disabled={confirming || hasErrors}
                title={hasErrors ? 'Fix errors before proceeding' : 'Confirm and save to database'}
              >
                {confirming ? (
                  <>
                    <RefreshCw size={16} className="spin" /> Uploading…
                  </>
                ) : (
                  <>
                    <CheckCircle size={16} /> Confirm & Save
                  </>
                )}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export default BulkUploadPreviewModal;
