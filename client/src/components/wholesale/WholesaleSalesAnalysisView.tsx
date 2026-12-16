import React, { useState, useEffect, useCallback } from 'react';
import { TrendingUp, RefreshCw } from 'lucide-react';
import { fetchWholesaleSalesAnalysis, type WholesaleSalesAnalysisResponse } from '../../api';
import { formatINR, formatQtyDisplay } from './wholesaleCalculations.ts';

export interface WholesaleSalesAnalysisViewProps {
  selectedBranch: string;
  showToast: (msg: string, type?: 'success' | 'error' | 'warning' | 'info') => void;
}

type PeriodKey = 'today' | 'yesterday' | 'week' | 'month' | 'custom' | 'all';

function ymdKolkata(d: Date): string {
  return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

function getPeriodRange(period: PeriodKey): { from: string; to: string } {
  const now = new Date();
  const today = ymdKolkata(now);
  if (period === 'today') return { from: today, to: today };
  if (period === 'yesterday') {
    const y = ymdKolkata(new Date(now.getTime() - 86400000));
    return { from: y, to: y };
  }
  if (period === 'week') {
    const w = ymdKolkata(new Date(now.getTime() - 6 * 86400000));
    return { from: w, to: today };
  }
  if (period === 'month') {
    const [y, m] = today.split('-');
    return { from: `${y}-${m}-01`, to: today };
  }
  return { from: '', to: '' };
}

export function WholesaleSalesAnalysisView({
  selectedBranch,
  showToast,
}: WholesaleSalesAnalysisViewProps) {
  const [period, setPeriod] = useState<PeriodKey>('month');
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<WholesaleSalesAnalysisResponse | null>(null);

  const loadAnalysis = useCallback(async () => {
    setLoading(true);
    try {
      const range = period === 'custom' ? { from: customFrom, to: customTo } : getPeriodRange(period);
      const res = await fetchWholesaleSalesAnalysis({
        from: range.from || undefined,
        to: range.to || undefined,
        branchId: selectedBranch && selectedBranch.toLowerCase() !== 'all' ? selectedBranch : undefined,
      });
      setData(res);
    } catch (err: any) {
      showToast(err.message || 'Failed to load wholesale sales analysis', 'error');
    } finally {
      setLoading(false);
    }
  }, [period, customFrom, customTo, selectedBranch, showToast]);

  useEffect(() => {
    loadAnalysis();
  }, [loadAnalysis]);

  const kpis = data?.kpis;

  return (
    <div className="wholesale-billing-container">
      {/* Header */}
      <div className="wholesale-header-bar">
        <div className="wholesale-header-left">
          <div className="wholesale-header-icon">
            <TrendingUp size={20} />
          </div>
          <div>
            <h2 className="wholesale-header-title">Wholesale Sales Analysis</h2>
            <div className="wholesale-header-sub">
              B2B gross revenue, GST tax split, COGS, gross margin %, receivables &amp; top buyers/SKUs
            </div>
          </div>
        </div>
        <div className="wholesale-header-badges">
          <button type="button" className="wholesale-btn-secondary" onClick={loadAnalysis} disabled={loading}>
            <RefreshCw size={14} /> {loading ? 'Refreshing...' : 'Refresh'}
          </button>
        </div>
      </div>

      {/* Period Selector */}
      <div className="wholesale-card" style={{ marginBottom: '1.15rem', padding: '0.9rem 1.15rem' }}>
        <div className="wholesale-toolbar" style={{ marginBottom: period === 'custom' ? '0.75rem' : 0 }}>
          <div className="wholesale-filter-pills">
            {[
              { id: 'today' as const, label: 'Today' },
              { id: 'yesterday' as const, label: 'Yesterday' },
              { id: 'week' as const, label: 'This Week' },
              { id: 'month' as const, label: 'This Month' },
              { id: 'custom' as const, label: 'Custom' },
              { id: 'all' as const, label: 'All Time' },
            ].map((p) => (
              <button
                key={p.id}
                type="button"
                className={`wholesale-pill-btn ${period === p.id ? 'active' : ''}`}
                onClick={() => setPeriod(p.id)}
              >
                {p.label}
              </button>
            ))}
          </div>
        </div>

        {period === 'custom' && (
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.75rem', alignItems: 'center' }}>
            <label style={{ fontSize: '0.78rem', fontWeight: 700 }}>
              From:{' '}
              <input
                type="date"
                className="wholesale-input"
                style={{ width: 'auto', display: 'inline-block', marginLeft: 4 }}
                value={customFrom}
                onChange={(e) => setCustomFrom(e.target.value)}
              />
            </label>
            <label style={{ fontSize: '0.78rem', fontWeight: 700 }}>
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
      </div>

      {/* 6 KPI Cards */}
      <div className="wholesale-kpi-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))' }}>
        <div className="wholesale-kpi-card">
          <div className="wholesale-kpi-label">Gross Sales</div>
          <div className="wholesale-kpi-value">{formatINR(kpis?.grossSalesMinor ?? 0)}</div>
          <div className="wholesale-kpi-sub">{kpis?.invoiceCount ?? 0} posted B2B invoice(s)</div>
        </div>

        <div className="wholesale-kpi-card accent-blue">
          <div className="wholesale-kpi-label">Net Taxable</div>
          <div className="wholesale-kpi-value">{formatINR(kpis?.netTaxableMinor ?? 0)}</div>
          <div className="wholesale-kpi-sub">Revenue excluding GST taxes</div>
        </div>

        <div className="wholesale-kpi-card">
          <div className="wholesale-kpi-label">Total GST Collected</div>
          <div className="wholesale-kpi-value">{formatINR(kpis?.totalGstMinor ?? 0)}</div>
          <div className="wholesale-kpi-sub">
            CGST {formatINR(kpis?.cgstMinor ?? 0)} · SGST {formatINR(kpis?.sgstMinor ?? 0)} · IGST{' '}
            {formatINR(kpis?.igstMinor ?? 0)}
          </div>
        </div>

        <div className="wholesale-kpi-card accent-green">
          <div className="wholesale-kpi-label">COGS &amp; Gross Profit</div>
          <div className="wholesale-kpi-value" style={{ color: 'var(--ws-success)' }}>
            {formatINR(kpis?.grossProfitMinor ?? 0)}
          </div>
          <div className="wholesale-kpi-sub">
            COGS: {formatINR(kpis?.cogsMinor ?? 0)} · Margin:{' '}
            <strong>{(kpis?.marginPercent ?? 0).toFixed(1)}%</strong>
          </div>
        </div>

        <div className={`wholesale-kpi-card ${(kpis?.outstandingReceivablesMinor ?? 0) > 0 ? 'accent-red' : 'accent-green'}`}>
          <div className="wholesale-kpi-label">Outstanding Receivables</div>
          <div
            className="wholesale-kpi-value"
            style={{ color: (kpis?.outstandingReceivablesMinor ?? 0) > 0 ? 'var(--ws-danger)' : 'var(--ws-success)' }}
          >
            {formatINR(kpis?.outstandingReceivablesMinor ?? 0)}
          </div>
          <div className="wholesale-kpi-sub">Unpaid B2B credit dues</div>
        </div>

        <div className="wholesale-kpi-card accent-amber">
          <div className="wholesale-kpi-label">Returns / Credit Notes</div>
          <div className="wholesale-kpi-value">{formatINR(kpis?.returnsMinor ?? 0)}</div>
          <div className="wholesale-kpi-sub">{kpis?.returnsCount ?? 0} return credit note(s)</div>
        </div>
      </div>

      {/* Top Buyers & Top SKUs */}
      <div className="wholesale-analysis-grid">
        <div className="wholesale-card">
          <div style={{ fontWeight: 800, fontSize: '0.95rem', color: 'var(--ws-primary-hover)', marginBottom: '0.85rem' }}>
            Top Wholesale Buyers
          </div>
          <div className="wholesale-table-wrap">
            <table className="wholesale-data-table">
              <thead>
                <tr>
                  <th>Buyer &amp; GSTIN</th>
                  <th style={{ textAlign: 'right' }}>Bills</th>
                  <th style={{ textAlign: 'right' }}>Total Sales</th>
                  <th style={{ textAlign: 'right' }}>Due</th>
                </tr>
              </thead>
              <tbody>
                {!data || data.topBuyers.length === 0 ? (
                  <tr>
                    <td colSpan={4} style={{ textAlign: 'center', padding: '1.5rem', color: 'var(--ws-text-muted)' }}>
                      No wholesale sales recorded for this period.
                    </td>
                  </tr>
                ) : (
                  data.topBuyers.map((b, idx) => (
                    <tr key={`${b.buyerId || b.buyerName}-${idx}`}>
                      <td>
                        <div style={{ fontWeight: 700 }}>{b.buyerName}</div>
                        <div style={{ fontSize: '0.73rem', color: 'var(--ws-text-muted)' }}>
                          {b.gstin || 'Unregistered'}
                        </div>
                      </td>
                      <td style={{ textAlign: 'right' }}>{b.invoiceCount}</td>
                      <td style={{ textAlign: 'right', fontWeight: 700 }}>{formatINR(b.totalSalesMinor)}</td>
                      <td
                        style={{
                          textAlign: 'right',
                          fontWeight: 700,
                          color: b.balanceMinor > 0 ? 'var(--ws-danger)' : 'var(--ws-success)',
                        }}
                      >
                        {formatINR(b.balanceMinor)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>

        <div className="wholesale-card">
          <div style={{ fontWeight: 800, fontSize: '0.95rem', color: 'var(--ws-primary-hover)', marginBottom: '0.85rem' }}>
            Top Wholesale SKUs
          </div>
          <div className="wholesale-table-wrap">
            <table className="wholesale-data-table">
              <thead>
                <tr>
                  <th>Product / HSN</th>
                  <th style={{ textAlign: 'right' }}>Qty</th>
                  <th style={{ textAlign: 'right' }}>Taxable Sales</th>
                  <th style={{ textAlign: 'right' }}>Profit (Margin)</th>
                </tr>
              </thead>
              <tbody>
                {!data || data.topSkus.length === 0 ? (
                  <tr>
                    <td colSpan={4} style={{ textAlign: 'center', padding: '1.5rem', color: 'var(--ws-text-muted)' }}>
                      No SKU sales data for this period.
                    </td>
                  </tr>
                ) : (
                  data.topSkus.map((s, idx) => (
                    <tr key={`${s.itemId || s.name}-${idx}`}>
                      <td>
                        <div style={{ fontWeight: 700 }}>{s.name}</div>
                        <div style={{ fontSize: '0.73rem', color: 'var(--ws-text-muted)' }}>
                          {s.sku ? `SKU: ${s.sku} · ` : ''}HSN: {s.hsn || '—'}
                        </div>
                      </td>
                      <td style={{ textAlign: 'right' }}>{formatQtyDisplay(s.qtyMilli, s.unit)}</td>
                      <td style={{ textAlign: 'right', fontWeight: 700 }}>{formatINR(s.taxableMinor)}</td>
                      <td style={{ textAlign: 'right', fontWeight: 700, color: 'var(--ws-success)' }}>
                        {formatINR(s.profitMinor)} ({s.marginPercent.toFixed(1)}%)
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}
