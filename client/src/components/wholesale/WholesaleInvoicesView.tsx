import React, { useState, useEffect, useCallback } from 'react';
import {
  BookOpen,
  Search,
  Eye,
  Trash2,
  X,
  Printer,
  Download,
  RefreshCw,
  AlertTriangle,
  Banknote,
  FileText,
  CheckCircle2,
  Clock,
  RotateCcw,
} from 'lucide-react';
import {
  fetchWholesaleInvoices,
  fetchWholesaleInvoiceDetail,
  recordWholesaleInvoicePayment,
  deleteWholesaleInvoice,
  downloadWholesaleInvoicePdf,
  triggerBlobDownload,
  type WholesaleInvoiceRecord,
  type WholesaleInvoicesKpis,
  type WholesaleInvoiceLineRecord,
  type WholesalePaymentRecord,
} from '../../api';
import { formatINR, formatQtyDisplay, toPaise } from './wholesaleCalculations.ts';

export interface WholesaleInvoicesViewProps {
  selectedBranch: string;
  showToast: (msg: string, type?: 'success' | 'error' | 'warning' | 'info') => void;
  onRefreshData?: () => Promise<void> | void;
}

type DatePreset = 'today' | 'yesterday' | 'week' | 'month' | 'custom' | 'all';
type StatusFilter = 'all' | 'posted' | 'unpaid_partial' | 'paid' | 'voided' | 'credit_notes';

function ymdKolkata(d: Date): string {
  return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

function getPresetRange(preset: DatePreset): { from: string; to: string } {
  const now = new Date();
  const today = ymdKolkata(now);
  if (preset === 'today') return { from: today, to: today };
  if (preset === 'yesterday') {
    const y = new Date(now.getTime() - 86400000);
    const ys = ymdKolkata(y);
    return { from: ys, to: ys };
  }
  if (preset === 'week') {
    const w = new Date(now.getTime() - 6 * 86400000);
    return { from: ymdKolkata(w), to: today };
  }
  if (preset === 'month') {
    const [yr, mo] = today.split('-');
    return { from: `${yr}-${mo}-01`, to: today };
  }
  return { from: '', to: '' };
}

export function WholesaleInvoicesView({
  selectedBranch,
  showToast,
  onRefreshData,
}: WholesaleInvoicesViewProps) {
  const [datePreset, setDatePreset] = useState<DatePreset>('all');
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [search, setSearch] = useState('');

  const [kpis, setKpis] = useState<WholesaleInvoicesKpis>({
    postedBilledMinor: 0,
    collectedReceiptsMinor: 0,
    khataOutstandingMinor: 0,
    creditNotesMinor: 0,
    salesCount: 0,
    creditNotesCount: 0,
  });
  const [invoices, setInvoices] = useState<WholesaleInvoiceRecord[]>([]);
  const [loading, setLoading] = useState(false);

  // Detail Drawer
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detail, setDetail] = useState<{
    invoice: WholesaleInvoiceRecord;
    lines: WholesaleInvoiceLineRecord[];
    payments: WholesalePaymentRecord[];
    creditNotes: WholesaleInvoiceRecord[];
  } | null>(null);

  // Quick Receipt Payment in Drawer
  const [payAmtRupees, setPayAmtRupees] = useState('');
  const [payMethod, setPayMethod] = useState<'cash' | 'upi' | 'cheque' | 'bank'>('cash');
  const [payRef, setPayRef] = useState('');
  const [savingPayment, setSavingPayment] = useState(false);

  // Delete Confirmation Modal
  const [deleteTarget, setDeleteTarget] = useState<WholesaleInvoiceRecord | null>(null);
  const [deleting, setDeleting] = useState(false);

  const loadInvoices = useCallback(async () => {
    setLoading(true);
    try {
      const range =
        datePreset === 'custom'
          ? { from: customFrom, to: customTo }
          : getPresetRange(datePreset);
      const res = await fetchWholesaleInvoices({
        from: range.from || undefined,
        to: range.to || undefined,
        status: statusFilter,
        search: search.trim() || undefined,
        branchId: selectedBranch && selectedBranch.toLowerCase() !== 'all' ? selectedBranch : undefined,
      });
      setKpis(res.kpis);
      setInvoices(res.invoices || []);
    } catch (err: any) {
      showToast(err.message || 'Failed to load wholesale invoices', 'error');
    } finally {
      setLoading(false);
    }
  }, [datePreset, customFrom, customTo, statusFilter, search, selectedBranch, showToast]);

  useEffect(() => {
    loadInvoices();
  }, [loadInvoices]);

  const openDetailDrawer = async (inv: WholesaleInvoiceRecord) => {
    setDrawerOpen(true);
    setDetailLoading(true);
    setPayAmtRupees(inv.balanceMinor > 0 ? (inv.balanceMinor / 100).toFixed(2) : '');
    setPayRef('');
    try {
      const res = await fetchWholesaleInvoiceDetail(inv.id);
      setDetail({
        invoice: res.invoice,
        lines: res.lines || [],
        payments: res.payments || [],
        creditNotes: res.creditNotes || [],
      });
    } catch (err: any) {
      showToast(err.message || 'Failed to load invoice details', 'error');
      setDrawerOpen(false);
    } finally {
      setDetailLoading(false);
    }
  };

  const handleRecordPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail) return;
    const amtMinor = toPaise(parseFloat(payAmtRupees || '0'));
    if (amtMinor <= 0) {
      showToast('Enter a valid payment amount greater than 0.', 'error');
      return;
    }
    setSavingPayment(true);
    try {
      await recordWholesaleInvoicePayment(detail.invoice.id, {
        amountMinor: amtMinor,
        method: payMethod,
        reference: payRef.trim() || undefined,
      });
      showToast('Payment recorded successfully!', 'success');
      const refreshed = await fetchWholesaleInvoiceDetail(detail.invoice.id);
      setDetail({
        invoice: refreshed.invoice,
        lines: refreshed.lines || [],
        payments: refreshed.payments || [],
        creditNotes: refreshed.creditNotes || [],
      });
      setPayAmtRupees(refreshed.invoice.balanceMinor > 0 ? (refreshed.invoice.balanceMinor / 100).toFixed(2) : '');
      setPayRef('');
      loadInvoices();
      if (onRefreshData) await onRefreshData();
    } catch (err: any) {
      showToast(err.message || 'Failed to record payment', 'error');
    } finally {
      setSavingPayment(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    try {
      const res = await deleteWholesaleInvoice(deleteTarget.id);
      showToast(
        `Deleted ${res.number}${res.restoredCount > 0 ? ` and restored stock for ${res.restoredCount} item(s)` : ''}.`,
        'success'
      );
      if (detail?.invoice.id === deleteTarget.id) {
        setDrawerOpen(false);
        setDetail(null);
      }
      setDeleteTarget(null);
      await loadInvoices();
      if (onRefreshData) await onRefreshData();
    } catch (err: any) {
      showToast(err.message || 'Failed to delete wholesale invoice', 'error');
    } finally {
      setDeleting(false);
    }
  };

  const handleDownloadPdf = async (inv: WholesaleInvoiceRecord) => {
    try {
      const blob = await downloadWholesaleInvoicePdf(inv.id);
      triggerBlobDownload(blob, `Wholesale_Invoice_${inv.number}.pdf`);
      showToast('PDF downloaded!', 'success');
    } catch (err: any) {
      showToast(err.message || 'Failed to download PDF', 'error');
    }
  };

  const renderStatusPill = (inv: WholesaleInvoiceRecord) => {
    if (inv.status === 'voided' || inv.status === 'cancelled') {
      return <span className="wholesale-status-pill voided">Voided</span>;
    }
    if (inv.kind === 'credit_note') {
      return <span className="wholesale-status-pill partial">Credit Note</span>;
    }
    if (inv.balanceMinor === 0) {
      return <span className="wholesale-status-pill paid">Paid</span>;
    }
    if (inv.paidMinor > 0) {
      return <span className="wholesale-status-pill partial">Partial</span>;
    }
    return <span className="wholesale-status-pill unpaid">Unpaid</span>;
  };

  return (
    <div className="wholesale-billing-container">
      {/* Header Bar */}
      <div className="wholesale-header-bar">
        <div className="wholesale-header-left">
          <div className="wholesale-header-icon">
            <BookOpen size={20} />
          </div>
          <div>
            <h2 className="wholesale-header-title">Wholesale Invoices</h2>
            <div className="wholesale-header-sub">
              Track B2B tax invoices, pending receivables, payment settlements &amp; credit notes
            </div>
          </div>
        </div>
        <div className="wholesale-header-badges">
          <button type="button" className="wholesale-btn-secondary" onClick={loadInvoices} disabled={loading}>
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} /> {loading ? 'Refreshing...' : 'Refresh'}
          </button>
        </div>
      </div>

      {/* 4 KPI Cards */}
      <div className="wholesale-kpi-grid">
        <div className="wholesale-kpi-card">
          <div className="wholesale-kpi-top">
            <div className="wholesale-kpi-label">Posted Billed</div>
            <div className="wholesale-kpi-icon">
              <FileText size={15} />
            </div>
          </div>
          <div className="wholesale-kpi-value">{formatINR(kpis.postedBilledMinor)}</div>
          <div className="wholesale-kpi-sub">{kpis.salesCount} wholesale sale invoice(s)</div>
        </div>
        <div className="wholesale-kpi-card accent-green">
          <div className="wholesale-kpi-top">
            <div className="wholesale-kpi-label">Collected Receipts</div>
            <div className="wholesale-kpi-icon">
              <CheckCircle2 size={15} />
            </div>
          </div>
          <div className="wholesale-kpi-value" style={{ color: 'var(--ws-success)' }}>
            {formatINR(kpis.collectedReceiptsMinor)}
          </div>
          <div className="wholesale-kpi-sub">Realized cash, UPI, cheque &amp; bank</div>
        </div>
        <div className={`wholesale-kpi-card ${kpis.khataOutstandingMinor > 0 ? 'accent-red' : 'accent-green'}`}>
          <div className="wholesale-kpi-top">
            <div className="wholesale-kpi-label">Outstanding Dues</div>
            <div className="wholesale-kpi-icon">
              <Clock size={15} />
            </div>
          </div>
          <div className="wholesale-kpi-value" style={{ color: kpis.khataOutstandingMinor > 0 ? 'var(--ws-danger)' : 'var(--ws-success)' }}>
            {formatINR(kpis.khataOutstandingMinor)}
          </div>
          <div className="wholesale-kpi-sub">Open B2B customer balance</div>
        </div>
        <div className="wholesale-kpi-card accent-amber">
          <div className="wholesale-kpi-top">
            <div className="wholesale-kpi-label">Credit Notes</div>
            <div className="wholesale-kpi-icon">
              <RotateCcw size={15} />
            </div>
          </div>
          <div className="wholesale-kpi-value">{formatINR(kpis.creditNotesMinor)}</div>
          <div className="wholesale-kpi-sub">{kpis.creditNotesCount} wholesale return note(s)</div>
        </div>
      </div>

      {/* Filters & Table Card */}
      <div className="wholesale-card">
        {/* Structured Filter Bar */}
        <div className="wholesale-filter-panel">
          <div className="wholesale-filter-row">
            <div className="wholesale-filter-group">
              <span className="wholesale-filter-tag">Period</span>
              <div className="wholesale-filter-pills">
                {[
                  { id: 'today' as const, label: 'Today' },
                  { id: 'yesterday' as const, label: 'Yesterday' },
                  { id: 'week' as const, label: 'This Week' },
                  { id: 'month' as const, label: 'This Month' },
                  { id: 'custom' as const, label: 'Custom' },
                  { id: 'all' as const, label: 'All' },
                ].map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    className={`wholesale-pill-btn ${datePreset === p.id ? 'active' : ''}`}
                    onClick={() => setDatePreset(p.id)}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>

            <div style={{ position: 'relative', minWidth: '270px', flex: '0 1 340px' }}>
              <Search
                size={14}
                style={{ position: 'absolute', left: '0.78rem', top: '50%', transform: 'translateY(-50%)', color: 'var(--ws-text-muted)' }}
              />
              <input
                type="text"
                className="wholesale-input"
                style={{ paddingLeft: '2.15rem', paddingRight: search ? '2rem' : '0.75rem' }}
                placeholder="Search by Invoice #, Buyer, or GSTIN..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              {search && (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => setSearch('')}
                  style={{
                    position: 'absolute',
                    right: '0.55rem',
                    top: '50%',
                    transform: 'translateY(-50%)',
                    border: 'none',
                    background: 'transparent',
                    color: 'var(--ws-text-muted)',
                    cursor: 'pointer',
                    display: 'inline-flex',
                    padding: 2,
                  }}
                >
                  <X size={14} />
                </button>
              )}
            </div>
          </div>

          {datePreset === 'custom' && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.75rem', alignItems: 'center', paddingLeft: '56px' }}>
              <label style={{ fontSize: '0.78rem', fontWeight: 700, color: 'var(--ws-text-muted)' }}>
                From:{' '}
                <input
                  type="date"
                  className="wholesale-input"
                  style={{ width: 'auto', display: 'inline-block', marginLeft: 4 }}
                  value={customFrom}
                  onChange={(e) => setCustomFrom(e.target.value)}
                />
              </label>
              <label style={{ fontSize: '0.78rem', fontWeight: 700, color: 'var(--ws-text-muted)' }}>
                To:{' '}
                <input
                  type="date"
                  className="wholesale-input"
                  style={{ width: 'auto', display: 'inline-block', marginLeft: 4 }}
                  value={customTo}
                  onChange={(e) => setCustomTo(e.target.value)}
                />
              </label>
            </div>
          )}

          {/* Status Pills */}
          <div className="wholesale-filter-group">
            <span className="wholesale-filter-tag">Status</span>
            <div className="wholesale-filter-pills">
              {[
                { id: 'all' as const, label: 'All' },
                { id: 'posted' as const, label: 'Posted' },
                { id: 'unpaid_partial' as const, label: 'Unpaid / Partial' },
                { id: 'paid' as const, label: 'Paid' },
                { id: 'voided' as const, label: 'Voided' },
                { id: 'credit_notes' as const, label: 'Credit Notes' },
              ].map((s) => (
                <button
                  key={s.id}
                  type="button"
                  className={`wholesale-pill-btn ${statusFilter === s.id ? 'active' : ''}`}
                  onClick={() => setStatusFilter(s.id)}
                >
                  {s.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Invoices Table */}
        <div className="wholesale-table-wrap">
          <table className="wholesale-data-table">
            <thead>
              <tr>
                <th>Invoice #</th>
                <th>Date</th>
                <th>Buyer &amp; GSTIN</th>
                <th>Branch</th>
                <th style={{ textAlign: 'right' }}>Total</th>
                <th style={{ textAlign: 'right' }}>Paid</th>
                <th style={{ textAlign: 'right' }}>Balance Due</th>
                <th>Status</th>
                <th style={{ textAlign: 'right' }}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {loading && invoices.length === 0 ? (
                <tr>
                  <td colSpan={9} style={{ textAlign: 'center', padding: '2.5rem', color: 'var(--ws-text-muted)' }}>
                    Loading wholesale invoices...
                  </td>
                </tr>
              ) : invoices.length === 0 ? (
                <tr>
                  <td colSpan={9}>
                    <div className="wholesale-empty-state">
                      <div className="wholesale-empty-icon">
                        <FileText size={22} />
                      </div>
                      <div style={{ fontWeight: 700, fontSize: '0.94rem', color: 'var(--ws-primary-hover)' }}>
                        No wholesale invoices found
                      </div>
                      <div style={{ fontSize: '0.8rem', color: 'var(--ws-text-muted)', maxWidth: 360 }}>
                        No records match your selected period, status filter, or search query.
                      </div>
                      {(datePreset !== 'all' || statusFilter !== 'all' || search.trim() !== '') && (
                        <button
                          type="button"
                          className="wholesale-btn-secondary"
                          style={{ marginTop: 6 }}
                          onClick={() => {
                            setDatePreset('all');
                            setStatusFilter('all');
                            setSearch('');
                          }}
                        >
                          Reset Filters
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ) : (
                invoices.map((inv) => (
                  <tr key={inv.id}>
                    <td>
                      <button
                        type="button"
                        className="wholesale-inv-link"
                        onClick={() => openDetailDrawer(inv)}
                        title="View invoice details"
                      >
                        {inv.number}
                      </button>
                    </td>
                    <td>{inv.bdate}</td>
                    <td>
                      <div style={{ fontWeight: 700 }}>{inv.customerName}</div>
                      <div style={{ fontSize: '0.73rem', color: 'var(--ws-text-muted)' }}>
                        {inv.customerGstin || 'Unregistered'}
                        {inv.customerPhone ? ` · ${inv.customerPhone}` : ''}
                      </div>
                    </td>
                    <td>{inv.branchName || 'Main'}</td>
                    <td style={{ textAlign: 'right', fontWeight: 700 }}>{formatINR(inv.totalMinor)}</td>
                    <td style={{ textAlign: 'right', color: 'var(--ws-success)', fontWeight: 600 }}>
                      {formatINR(inv.paidMinor)}
                    </td>
                    <td
                      style={{
                        textAlign: 'right',
                        fontWeight: 700,
                        color: inv.balanceMinor > 0 ? 'var(--ws-danger)' : 'var(--ws-text-muted)',
                      }}
                    >
                      {formatINR(inv.balanceMinor)}
                    </td>
                    <td>{renderStatusPill(inv)}</td>
                    <td>
                      <div className="wholesale-row-actions" style={{ justifyContent: 'flex-end' }}>
                        <button type="button" className="wholesale-icon-btn" onClick={() => openDetailDrawer(inv)}>
                          <Eye size={14} /> View
                        </button>
                        <button
                          type="button"
                          className="wholesale-icon-btn danger"
                          onClick={() => setDeleteTarget(inv)}
                        >
                          <Trash2 size={14} /> Delete
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* DETAIL DRAWER */}
      {drawerOpen && (
        <div className="wholesale-drawer-backdrop" onClick={() => setDrawerOpen(false)}>
          <div className="wholesale-drawer-panel" onClick={(e) => e.stopPropagation()}>
            <div className="wholesale-drawer-header">
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '0.55rem', flexWrap: 'wrap' }}>
                  <h3 style={{ margin: 0, fontSize: '1.1rem', color: 'var(--ws-primary-hover)' }}>
                    {detail?.invoice.number || 'Loading...'}
                  </h3>
                  {detail && renderStatusPill(detail.invoice)}
                  {detail && (
                    <span className={`wholesale-pos-badge ${detail.invoice.intra ? 'intra' : 'inter'}`}>
                      {detail.invoice.intra ? 'Intra-State (CGST + SGST)' : 'Inter-State (IGST)'}
                    </span>
                  )}
                </div>
                {detail && (
                  <div style={{ fontSize: '0.78rem', color: 'var(--ws-text-muted)', marginTop: 4 }}>
                    Date: {detail.invoice.bdate} · Buyer: <strong>{detail.invoice.customerName}</strong>
                    {detail.invoice.customerGstin ? ` (${detail.invoice.customerGstin})` : ''}
                  </div>
                )}
              </div>
              <button type="button" className="wholesale-icon-btn" onClick={() => setDrawerOpen(false)}>
                <X size={15} />
              </button>
            </div>

            <div className="wholesale-drawer-body">
              {detailLoading || !detail ? (
                <div style={{ textAlign: 'center', padding: '2rem', color: 'var(--ws-text-muted)' }}>
                  Loading invoice details...
                </div>
              ) : (
                <>
                  {/* Quick Print / PDF Actions */}
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
                    <button
                      type="button"
                      className="wholesale-icon-btn"
                      onClick={() => window.open(`/api/wholesale/invoices/${detail.invoice.id}/print?paper=thermal80&autoprint=true`, '_blank')}
                    >
                      <Printer size={14} /> Thermal 80mm
                    </button>
                    <button
                      type="button"
                      className="wholesale-pill-btn active"
                      onClick={() => window.open(`/api/wholesale/invoices/${detail.invoice.id}/print?paper=wholesale_a4&autoprint=true`, '_blank')}
                    >
                      <Printer size={14} /> Print A4
                    </button>
                    <button
                      type="button"
                      className="wholesale-icon-btn"
                      onClick={() => handleDownloadPdf(detail.invoice)}
                    >
                      <Download size={14} /> Download PDF
                    </button>
                  </div>

                  {/* Billing & Shipping Addresses */}
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: '1fr 1fr',
                      gap: '0.75rem',
                      padding: '0.85rem',
                      background: 'var(--ws-bg-muted)',
                      border: '1px solid var(--ws-border)',
                      borderRadius: '10px',
                      fontSize: '0.8rem',
                    }}
                  >
                    <div>
                      <div style={{ fontWeight: 700, color: 'var(--ws-primary)', marginBottom: 3 }}>Billing Address</div>
                      <div style={{ color: 'var(--ws-text-main)' }}>
                        {detail.invoice.billingAddress || 'Not specified'}
                      </div>
                    </div>
                    <div>
                      <div style={{ fontWeight: 700, color: 'var(--ws-primary)', marginBottom: 3 }}>Shipping Address</div>
                      <div style={{ color: 'var(--ws-text-main)' }}>
                        {detail.invoice.shippingAddress || detail.invoice.billingAddress || 'Not specified'}
                      </div>
                    </div>
                  </div>

                  {/* Line Items Table */}
                  <div>
                    <div style={{ fontWeight: 800, fontSize: '0.82rem', color: 'var(--ws-primary)', marginBottom: 6 }}>
                      Line Items ({detail.lines.length})
                    </div>
                    <div className="wholesale-table-wrap">
                      <table className="wholesale-data-table">
                        <thead>
                          <tr>
                            <th>Item</th>
                            <th>Qty</th>
                            <th>Rate</th>
                            <th>GST</th>
                            <th style={{ textAlign: 'right' }}>Total</th>
                          </tr>
                        </thead>
                        <tbody>
                          {detail.lines.map((l) => (
                            <tr key={l.id}>
                              <td>
                                <div style={{ fontWeight: 700 }}>{l.name}</div>
                                <div style={{ fontSize: '0.72rem', color: 'var(--ws-text-muted)' }}>
                                  HSN: {l.hsn || '—'} {l.discountMinor > 0 ? `· Disc: ${formatINR(l.discountMinor)}` : ''}
                                </div>
                              </td>
                              <td>{formatQtyDisplay(l.qtyMilli, l.unit)}</td>
                              <td>{formatINR(l.priceMinor)}</td>
                              <td>{(l.taxRateBp / 100).toFixed(0)}%</td>
                              <td style={{ textAlign: 'right', fontWeight: 700 }}>{formatINR(l.totalMinor)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  {/* Summary Breakdown */}
                  <div
                    style={{
                      padding: '0.85rem',
                      border: '1px solid var(--ws-border)',
                      borderRadius: '10px',
                      background: '#fff',
                    }}
                  >
                    <div className="wholesale-summary-row">
                      <span>Subtotal</span>
                      <strong>{formatINR(detail.invoice.subtotalMinor)}</strong>
                    </div>
                    <div className="wholesale-summary-row">
                      <span>Discounts</span>
                      <strong>- {formatINR(detail.invoice.discountMinor)}</strong>
                    </div>
                    <div className="wholesale-summary-row">
                      <span>Net Taxable</span>
                      <strong>{formatINR(detail.invoice.taxableMinor)}</strong>
                    </div>
                    {detail.invoice.intra ? (
                      <>
                        <div className="wholesale-summary-row">
                          <span>CGST</span>
                          <strong>{formatINR(detail.invoice.cgstMinor)}</strong>
                        </div>
                        <div className="wholesale-summary-row">
                          <span>SGST</span>
                          <strong>{formatINR(detail.invoice.sgstMinor)}</strong>
                        </div>
                      </>
                    ) : (
                      <div className="wholesale-summary-row">
                        <span>IGST</span>
                        <strong>{formatINR(detail.invoice.igstMinor)}</strong>
                      </div>
                    )}
                    <div className="wholesale-summary-row">
                      <span>Round-off</span>
                      <strong>{formatINR(detail.invoice.roundOffMinor)}</strong>
                    </div>
                    <div className="wholesale-grand-total" style={{ marginBottom: 0 }}>
                      <span>Total / Paid / Due</span>
                      <span>
                        {formatINR(detail.invoice.totalMinor)} / {formatINR(detail.invoice.paidMinor)} /{' '}
                        {formatINR(detail.invoice.balanceMinor)}
                      </span>
                    </div>
                  </div>

                  {/* Settle Balance (if unpaid/partial) */}
                  {detail.invoice.status === 'posted' &&
                    detail.invoice.kind === 'sale' &&
                    detail.invoice.balanceMinor > 0 && (
                      <form
                        onSubmit={handleRecordPayment}
                        style={{
                          padding: '0.85rem',
                          border: '1px solid var(--ws-border-strong)',
                          background: 'var(--ws-primary-soft)',
                          borderRadius: '10px',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: '0.55rem',
                        }}
                      >
                        <div style={{ fontWeight: 800, fontSize: '0.82rem', color: 'var(--ws-primary)', display: 'flex', alignItems: 'center', gap: 6 }}>
                          <Banknote size={15} /> Record Receipt Payment
                        </div>
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.5rem' }}>
                          <input
                            type="number"
                            min="0.01"
                            step="0.01"
                            className="wholesale-input"
                            placeholder="Amount (₹)"
                            value={payAmtRupees}
                            onChange={(e) => setPayAmtRupees(e.target.value)}
                          />
                          <select
                            className="wholesale-input"
                            value={payMethod}
                            onChange={(e) => setPayMethod(e.target.value as any)}
                          >
                            <option value="cash">Cash</option>
                            <option value="upi">UPI</option>
                            <option value="cheque">Cheque</option>
                            <option value="bank">Bank / NEFT</option>
                          </select>
                        </div>
                        <div style={{ display: 'flex', gap: '0.5rem' }}>
                          <input
                            type="text"
                            className="wholesale-input"
                            placeholder="UTR / Cheque Reference (optional)"
                            value={payRef}
                            onChange={(e) => setPayRef(e.target.value)}
                          />
                          <button type="submit" className="wholesale-pill-btn active" disabled={savingPayment}>
                            {savingPayment ? 'Saving...' : 'Collect'}
                          </button>
                        </div>
                      </form>
                    )}

                  {/* Payments & Receipts History */}
                  <div>
                    <div style={{ fontWeight: 800, fontSize: '0.82rem', color: 'var(--ws-primary)', marginBottom: 6 }}>
                      Payments &amp; Receipts History ({detail.payments.length})
                    </div>
                    {detail.payments.length === 0 ? (
                      <div style={{ fontSize: '0.8rem', color: 'var(--ws-text-muted)' }}>
                        No receipts recorded yet (On Credit).
                      </div>
                    ) : (
                      <div className="wholesale-table-wrap">
                        <table className="wholesale-data-table">
                          <thead>
                            <tr>
                              <th>Date</th>
                              <th>Method</th>
                              <th>Reference</th>
                              <th style={{ textAlign: 'right' }}>Amount</th>
                            </tr>
                          </thead>
                          <tbody>
                            {detail.payments.map((p) => (
                              <tr key={p.id}>
                                <td>{p.bdate || p.createdAt.slice(0, 10)}</td>
                                <td style={{ textTransform: 'uppercase', fontWeight: 700 }}>{p.method}</td>
                                <td>{p.reference || '—'}</td>
                                <td style={{ textAlign: 'right', fontWeight: 700, color: 'var(--ws-success)' }}>
                                  {formatINR(p.amountMinor)}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>

                  {/* Returns / Credit Notes History */}
                  <div>
                    <div style={{ fontWeight: 800, fontSize: '0.82rem', color: 'var(--ws-primary)', marginBottom: 6 }}>
                      Returns / Credit Notes History ({detail.creditNotes.length})
                    </div>
                    {detail.creditNotes.length === 0 ? (
                      <div style={{ fontSize: '0.8rem', color: 'var(--ws-text-muted)' }}>
                        No returns or credit notes issued against this invoice.
                      </div>
                    ) : (
                      <div className="wholesale-table-wrap">
                        <table className="wholesale-data-table">
                          <thead>
                            <tr>
                              <th>Credit Note #</th>
                              <th>Date</th>
                              <th>Status</th>
                              <th style={{ textAlign: 'right' }}>Amount</th>
                            </tr>
                          </thead>
                          <tbody>
                            {detail.creditNotes.map((cn) => (
                              <tr key={cn.id}>
                                <td style={{ fontWeight: 700 }}>{cn.number}</td>
                                <td>{cn.bdate}</td>
                                <td>{cn.status}</td>
                                <td style={{ textAlign: 'right', fontWeight: 700 }}>{formatINR(cn.totalMinor)}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* CONFIRM DELETE MODAL */}
      {deleteTarget && (
        <div className="wholesale-modal-overlay" onClick={() => !deleting && setDeleteTarget(null)}>
          <div className="wholesale-modal-box" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem', color: 'var(--ws-danger)', marginBottom: '0.75rem' }}>
              <AlertTriangle size={22} />
              <h3 style={{ margin: 0, fontSize: '1.06rem' }}>Delete Wholesale Invoice {deleteTarget.number}?</h3>
            </div>
            <p style={{ fontSize: '0.86rem', color: 'var(--ws-text-muted)', lineHeight: 1.5, marginBottom: '1rem' }}>
              This permanently deletes invoice <strong>{deleteTarget.number}</strong> ({formatINR(deleteTarget.totalMinor)})
              and its payment receipts.{' '}
              {deleteTarget.status === 'posted' && deleteTarget.kind === 'sale'
                ? 'Any un-restocked item quantities from this invoice will be atomically restored back to branch stock.'
                : ''}
            </p>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.55rem' }}>
              <button type="button" className="wholesale-icon-btn" disabled={deleting} onClick={() => setDeleteTarget(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="wholesale-icon-btn danger"
                style={{ background: 'var(--ws-danger)', color: '#fff', borderColor: 'var(--ws-danger)' }}
                disabled={deleting}
                onClick={handleConfirmDelete}
              >
                {deleting ? 'Deleting...' : 'Delete Permanently'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
