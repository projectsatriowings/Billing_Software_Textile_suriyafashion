import React, { useState, useEffect } from 'react';
import type { Item, Role } from '../../api.ts';
import { adjustStock, can } from '../../api.ts';
import {
  SlidersIcon,
  LockIcon,
  AlertTriangleIcon,
  XIcon,
  PlusIcon,
  MinusIcon,
  ClipboardCheckIcon,
} from './InventoryIcons.tsx';

interface StockAdjustmentModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: (resultingStockMilli: number, itemName: string) => void;
  items: Item[];
  preselectedItem?: Item | null;
  preselectedVariantId?: string | null;
  userRole?: Role;
  allowNegativeStock?: boolean;
}

export const StockAdjustmentModal: React.FC<StockAdjustmentModalProps> = ({
  isOpen,
  onClose,
  onSuccess,
  items,
  preselectedItem,
  preselectedVariantId,
  userRole,
  allowNegativeStock = false,
}) => {
  const [selectedItemId, setSelectedItemId] = useState<string>('');
  const [selectedVariantId, setSelectedVariantId] = useState<string>('');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [adjustmentType, setAdjustmentType] = useState<'quantity' | 'physical_count'>('quantity');
  const [qtyInput, setQtyInput] = useState<string>('');
  const [variantInputs, setVariantInputs] = useState<Record<string, string>>({});
  const [totalInput, setTotalInput] = useState<string>('');
  const [reason, setReason] = useState<string>('correction');
  const [notes, setNotes] = useState<string>('');
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [showConfirm, setShowConfirm] = useState<boolean>(false);

  const initAllVariantsInputs = (item: Item | undefined, mode: 'quantity' | 'physical_count') => {
    if (!item?.variants?.length) {
      setVariantInputs({});
      setTotalInput('');
      return;
    }
    const next: Record<string, string> = {};
    let totalMilli = 0;
    for (const v of item.variants) {
      const m = v.stockMilli ?? 0;
      totalMilli += m;
      next[v.id] = mode === 'physical_count' ? String(Number((m / 1000).toFixed(3))) : '0';
    }
    setVariantInputs(next);
    setTotalInput(mode === 'physical_count' ? String(Number((totalMilli / 1000).toFixed(3))) : '0');
  };

  useEffect(() => {
    if (preselectedItem) {
      setSelectedItemId(preselectedItem.id);
      setSearchQuery(preselectedItem.name);
      if (preselectedVariantId) {
        setSelectedVariantId(preselectedVariantId);
      } else if (preselectedItem.variants && preselectedItem.variants.length > 0) {
        setSelectedVariantId(preselectedItem.variants[0].id);
      } else {
        setSelectedVariantId('');
      }
      initAllVariantsInputs(preselectedItem, 'quantity');
    } else {
      setSelectedItemId('');
      setSearchQuery('');
      setSelectedVariantId('');
      setVariantInputs({});
      setTotalInput('');
    }
    setAdjustmentType('quantity');
    setQtyInput('');
    setReason('correction');
    setNotes('');
    setError(null);
    setShowConfirm(false);
  }, [isOpen, preselectedItem, preselectedVariantId]);

  if (!isOpen) return null;

  const isAuthorized = can(userRole, 'stock.adjust');
  const selectedItem = items.find((i) => i.id === selectedItemId);
  const hasVariants = Boolean(selectedItem?.variants && selectedItem.variants.length > 0);
  const isAllVariantsMode = hasVariants && selectedVariantId === '__ALL__';
  const activeVariant = !isAllVariantsMode
    ? selectedItem?.variants?.find((v) => v.id === selectedVariantId) || null
    : null;

  const allVariantsTotalMilli = hasVariants
    ? (selectedItem!.variants || []).reduce((sum, v) => sum + (v.stockMilli ?? 0), 0)
    : 0;

  const currentStockMilli = isAllVariantsMode
    ? allVariantsTotalMilli
    : activeVariant
    ? (activeVariant.stockMilli ?? 0)
    : (selectedItem ? selectedItem.currentStockMilli : 0);
  const currentUnits = currentStockMilli / 1000;
  const unit = selectedItem?.unit || 'pcs';

  const displaySku = activeVariant?.sku || selectedItem?.sku || null;
  const displayBarcode = activeVariant?.barcode || selectedItem?.barcode || null;

  // Compute per-variant changes when in All Variants mode
  const allVariantChanges = isAllVariantsMode && selectedItem?.variants
    ? selectedItem.variants.map((v) => {
        const curMilli = v.stockMilli ?? 0;
        const raw = variantInputs[v.id] ?? '';
        const parsed = parseFloat(raw);
        const valMilli = isNaN(parsed) ? 0 : Math.round(parsed * 1000);
        const targetMilli = adjustmentType === 'physical_count' ? Math.max(0, valMilli) : curMilli + valMilli;
        const deltaMilli = targetMilli - curMilli;
        return { variant: v, curMilli, targetMilli, deltaMilli };
      })
    : [];

  const enteredUnits = parseFloat(qtyInput) || 0;
  const enteredMilli = Math.round(enteredUnits * 1000);

  let newStockMilli = currentStockMilli;
  let changeMilli = 0;

  if (isAllVariantsMode) {
    newStockMilli = allVariantChanges.reduce((sum, c) => sum + c.targetMilli, 0);
    changeMilli = newStockMilli - currentStockMilli;
  } else if (adjustmentType === 'physical_count') {
    newStockMilli = Math.max(0, enteredMilli);
    changeMilli = newStockMilli - currentStockMilli;
  } else {
    changeMilli = enteredMilli;
    newStockMilli = currentStockMilli + changeMilli;
  }

  const newUnits = newStockMilli / 1000;
  const changeUnits = changeMilli / 1000;
  const willBeNegative = isAllVariantsMode
    ? allVariantChanges.some((c) => c.targetMilli < 0)
    : newStockMilli < 0;

  const handleTotalInputChange = (val: string) => {
    setTotalInput(val);
    if (!selectedItem?.variants?.length) return;
    const parsed = parseFloat(val);
    if (isNaN(parsed)) return;

    const variants = selectedItem.variants;
    const n = variants.length;
    const totalMilli = Math.round(parsed * 1000);

    if (adjustmentType === 'physical_count') {
      const clampedTotal = Math.max(0, totalMilli);
      const totalUnitsInt = Math.round(clampedTotal / 1000);
      const isWhole = Math.abs(clampedTotal - totalUnitsInt * 1000) < 1;
      const next: Record<string, string> = {};
      if (isWhole) {
        const base = Math.floor(totalUnitsInt / n);
        let rem = totalUnitsInt - base * n;
        for (const v of variants) {
          const share = base + (rem > 0 ? 1 : 0);
          if (rem > 0) rem--;
          next[v.id] = String(share);
        }
      } else {
        const each = Number((clampedTotal / 1000 / n).toFixed(3));
        for (const v of variants) {
          next[v.id] = String(each);
        }
      }
      setVariantInputs(next);
    } else {
      const deltaUnitsInt = Math.round(totalMilli / 1000);
      const isWhole = Math.abs(totalMilli - deltaUnitsInt * 1000) < 1;
      const next: Record<string, string> = {};
      if (isWhole) {
        const sign = deltaUnitsInt < 0 ? -1 : 1;
        const absVal = Math.abs(deltaUnitsInt);
        const base = Math.floor(absVal / n);
        let rem = absVal - base * n;
        for (const v of variants) {
          const share = (base + (rem > 0 ? 1 : 0)) * sign;
          if (rem > 0) rem--;
          next[v.id] = String(share);
        }
      } else {
        const each = Number((totalMilli / 1000 / n).toFixed(3));
        for (const v of variants) {
          next[v.id] = String(each);
        }
      }
      setVariantInputs(next);
    }
  };

  const handleSingleVariantInputChange = (variantId: string, val: string) => {
    const next = { ...variantInputs, [variantId]: val };
    setVariantInputs(next);
    if (!selectedItem?.variants?.length) return;
    let sumUnits = 0;
    for (const v of selectedItem.variants) {
      const parsed = parseFloat(next[v.id] ?? '0');
      sumUnits += isNaN(parsed) ? 0 : parsed;
    }
    setTotalInput(String(Number(sumUnits.toFixed(3))));
  };

  // Filter items for searchable dropdown
  const filteredItems = items.filter(
    (i) =>
      i.active !== false &&
      (i.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
        (i.sku && i.sku.toLowerCase().includes(searchQuery.toLowerCase())) ||
        (i.barcode && i.barcode.toLowerCase().includes(searchQuery.toLowerCase()))),
  );

  const handleValidateAndPromptConfirm = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (!isAuthorized) {
      setError('You do not have permission to perform stock adjustments. Ask a store manager or owner.');
      return;
    }

    if (!selectedItemId) {
      setError('Please select a product to adjust.');
      return;
    }

    if (isAllVariantsMode) {
      const changed = allVariantChanges.filter((c) => c.deltaMilli !== 0);
      if (changed.length === 0) {
        setError('No variant stock values were changed.');
        return;
      }
      if (willBeNegative && !allowNegativeStock) {
        setError('One or more variants would have negative stock, which is forbidden by store policy.');
        return;
      }
      setShowConfirm(true);
      return;
    }

    if (qtyInput === '' || isNaN(enteredUnits)) {
      setError('Please enter a valid quantity.');
      return;
    }

    if (changeMilli === 0) {
      setError('Adjustment amount cannot be zero (counted stock already matches system stock).');
      return;
    }

    if (willBeNegative && !allowNegativeStock) {
      setError(`Adjustment would cause negative stock (${newUnits} ${unit}), which is forbidden by store policy.`);
      return;
    }

    setShowConfirm(true);
  };

  const handleConfirmSubmit = async () => {
    if (!selectedItem) return;
    setIsSubmitting(true);
    setError(null);

    try {
      if (isAllVariantsMode) {
        const changed = allVariantChanges.filter((c) => c.deltaMilli !== 0);
        for (const c of changed) {
          const payload: any = {
            itemId: selectedItem.id,
            variantId: c.variant.id,
            adjustmentType,
            reason,
            notes: notes.trim(),
          };
          if (adjustmentType === 'physical_count') {
            payload.newQtyMilli = c.targetMilli;
          } else {
            payload.changeQtyMilli = c.deltaMilli;
          }
          await adjustStock(payload);
        }
        setIsSubmitting(false);
        setShowConfirm(false);
        onSuccess(newStockMilli, `${selectedItem.name} (All Variants)`);
        onClose();
        return;
      }

      const payload: any = {
        itemId: selectedItem.id,
        variantId: activeVariant?.id || undefined,
        adjustmentType,
        reason,
        notes: notes.trim(),
      };

      if (adjustmentType === 'physical_count') {
        payload.newQtyMilli = newStockMilli;
      } else {
        payload.changeQtyMilli = changeMilli;
      }

      const res = await adjustStock(payload);
      setIsSubmitting(false);
      setShowConfirm(false);
      const adjustedName = activeVariant ? `${selectedItem.name} (Size: ${activeVariant.size || 'Variant'})` : selectedItem.name;
      onSuccess(res.resultingStockMilli, adjustedName);
      onClose();
    } catch (err: any) {
      setIsSubmitting(false);
      setError(err?.message || 'Failed to record stock adjustment. Please check inputs and retry.');
    }
  };

  const themeClass =
    (userRole as string) === 'manager' || (userRole as string) === 'store_manager'
      ? 'theme-manager'
      : userRole === 'cashier'
      ? 'theme-cashier'
      : '';

  return (
    <div className={`modal-overlay modal-backdrop ${themeClass}`} onClick={onClose} style={{ zIndex: 10000 }}>
      <div
        className={`modal-content inventory-modal-card ${themeClass}`}
        onClick={(e) => e.stopPropagation()}
        style={{ maxWidth: '580px', width: '92%' }}
      >
        <div className="modal-header">
          <div className="modal-title-wrap">
            <span className="modal-icon-badge stock-adjust-icon-badge"><SlidersIcon size={20} /></span>
            <div>
              <h2 className="modal-title">Manual Stock Adjustment</h2>
              <p className="modal-subtitle">Record damaged, expired, missing or counted variance</p>
            </div>
          </div>
          <button type="button" className="btn-close-modal" onClick={onClose} aria-label="Close modal">
            <XIcon size={18} />
          </button>
        </div>

        {!isAuthorized ? (
          <div className="permission-warning-banner" style={{ margin: '1.5rem', padding: '1.25rem' }}>
            <span className="warning-icon"><LockIcon size={20} /></span>
            <div>
              <h4 style={{ margin: '0 0 0.25rem 0', color: '#991b1b' }}>Access Restricted</h4>
              <p style={{ margin: 0, fontSize: '0.88rem', color: '#7f1d1d' }}>
                Cashiers cannot perform direct inventory adjustments. Only owners and managers are permitted to modify
                stock positions.
              </p>
            </div>
          </div>
        ) : (
          <form onSubmit={handleValidateAndPromptConfirm} className="modal-form-body">
            {error && (
              <div className="form-error-alert" style={{ marginBottom: '1rem' }}>
                <span className="error-icon"><AlertTriangleIcon size={16} /></span>
                <span>{error}</span>
              </div>
            )}

            {/* Product Selection */}
            <div className="form-group" style={{ marginBottom: '1rem' }}>
              <label className="field-label required">Select Product</label>
              {!preselectedItem ? (
                <div style={{ position: 'relative' }}>
                  <input
                    type="text"
                    className="form-input"
                    placeholder="Search product by name, barcode, or SKU..."
                    value={searchQuery}
                    onChange={(e) => {
                      setSearchQuery(e.target.value);
                      setSelectedItemId('');
                    }}
                  />
                  {searchQuery && !selectedItemId && filteredItems.length > 0 && (
                    <div className="product-search-dropdown-list">
                      {filteredItems.slice(0, 8).map((it) => (
                        <div
                          key={it.id}
                          className="search-item-row"
                          onClick={() => {
                            setSelectedItemId(it.id);
                            setSearchQuery(it.name);
                            if (it.variants && it.variants.length > 0) {
                              setSelectedVariantId(it.variants[0].id);
                            } else {
                              setSelectedVariantId('');
                            }
                            initAllVariantsInputs(it, adjustmentType);
                          }}
                        >
                          <div style={{ fontWeight: 600 }}>{it.name}</div>
                          <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                            Current: {(it.currentStockMilli / 1000).toFixed(1)} {it.unit}
                            {it.barcode ? ` • Barcode: ${it.barcode}` : ''}
                            {it.sku ? ` • SKU: ${it.sku}` : ''}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <div className="selected-item-pill-card">
                  <div>
                    <div style={{ fontWeight: 700, fontSize: '1rem', display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <span>{selectedItem?.name}</span>
                      {isAllVariantsMode ? (
                        <span className="badge badge-purple" style={{ fontSize: '0.75rem', padding: '2px 8px' }}>
                          All Variants ({selectedItem?.variants?.length})
                        </span>
                      ) : activeVariant?.size && (
                        <span className="badge badge-purple" style={{ fontSize: '0.75rem', padding: '2px 8px' }}>
                          Size: {activeVariant.size}
                        </span>
                      )}
                    </div>
                    <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                      {displaySku ? `SKU: ${displaySku} • ` : ''}
                      {displayBarcode ? `Barcode: ${displayBarcode} • ` : ''}
                      Category: {selectedItem?.category || 'General'}
                    </div>
                  </div>
                  <div className="item-stock-stat-badge">
                    <span className="badge-lbl">
                      {isAllVariantsMode ? 'Total Stock' : activeVariant ? `Size ${activeVariant.size} Stock` : 'Current Stock'}
                    </span>
                    <span className="badge-val">
                      {currentUnits.toFixed(1)} {unit}
                    </span>
                  </div>
                </div>
              )}
            </div>

            {selectedItem && (
              <>
                {/* Variant Selector (if item has variants) */}
                {selectedItem.variants && selectedItem.variants.length > 0 && (
                  <div
                    style={{
                      background: '#f8fafc',
                      border: '1px solid #e2e8f0',
                      borderRadius: '10px',
                      padding: '0.75rem 0.9rem',
                      marginBottom: '1rem',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.5rem' }}>
                      <span style={{ fontWeight: 700, fontSize: '0.82rem', color: '#334155' }}>
                        Select Size / Variant to Adjust:
                      </span>
                      <span style={{ fontSize: '0.75rem', color: '#64748b' }}>
                        {selectedItem.variants.length} Variants Available
                      </span>
                    </div>
                    <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedVariantId('__ALL__');
                          initAllVariantsInputs(selectedItem, adjustmentType);
                          setError(null);
                        }}
                        style={{
                          padding: '6px 12px',
                          borderRadius: '8px',
                          border: isAllVariantsMode ? '2px solid #582C4D' : '1px solid #cbd5e1',
                          background: isAllVariantsMode ? '#582C4D' : '#ffffff',
                          color: isAllVariantsMode ? '#ffffff' : '#1e293b',
                          fontWeight: 700,
                          fontSize: '0.82rem',
                          cursor: 'pointer',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '6px',
                          transition: 'all 0.15s ease',
                          boxShadow: isAllVariantsMode ? '0 2px 4px rgba(88,44,77,0.25)' : 'none',
                        }}
                      >
                        <span>All Variants (Total)</span>
                        <span
                          style={{
                            fontSize: '0.72rem',
                            padding: '1px 6px',
                            borderRadius: '9999px',
                            background: isAllVariantsMode ? 'rgba(255,255,255,0.25)' : '#f1f5f9',
                            color: isAllVariantsMode ? '#ffffff' : '#64748b',
                            fontWeight: 700,
                          }}
                        >
                          {(allVariantsTotalMilli / 1000).toFixed(1)} {unit}
                        </span>
                      </button>
                      {selectedItem.variants.map((v) => {
                        const isSelected = v.id === selectedVariantId;
                        const vUnits = ((v.stockMilli ?? 0) / 1000);
                        return (
                          <button
                            key={v.id}
                            type="button"
                            onClick={() => {
                              setSelectedVariantId(v.id);
                              setQtyInput('');
                              setError(null);
                            }}
                            style={{
                              padding: '6px 12px',
                              borderRadius: '8px',
                              border: isSelected ? '2px solid #582C4D' : '1px solid #cbd5e1',
                              background: isSelected ? '#582C4D' : '#ffffff',
                              color: isSelected ? '#ffffff' : '#1e293b',
                              fontWeight: 600,
                              fontSize: '0.82rem',
                              cursor: 'pointer',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '6px',
                              transition: 'all 0.15s ease',
                              boxShadow: isSelected ? '0 2px 4px rgba(88,44,77,0.25)' : 'none',
                            }}
                          >
                            <span>Size {v.size || 'Free'}</span>
                            <span
                              style={{
                                fontSize: '0.72rem',
                                padding: '1px 6px',
                                borderRadius: '9999px',
                                background: isSelected ? 'rgba(255,255,255,0.25)' : '#f1f5f9',
                                color: isSelected ? '#ffffff' : '#64748b',
                                fontWeight: 700,
                              }}
                            >
                              {vUnits.toFixed(1)} {unit}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                    {activeVariant && (
                      <div style={{ marginTop: '0.55rem', fontSize: '0.78rem', color: '#475569', display: 'flex', gap: '12px', flexWrap: 'wrap' }}>
                        <span>Selected SKU: <strong style={{ fontFamily: 'monospace' }}>{activeVariant.sku || '—'}</strong></span>
                        <span>Barcode: <strong style={{ fontFamily: 'monospace' }}>{activeVariant.barcode || '—'}</strong></span>
                        <span>Price: <strong>₹{((activeVariant.priceMinor || 0) / 100).toFixed(2)}</strong></span>
                      </div>
                    )}
                  </div>
                )}

                {/* Current Stock Banner */}
                <div className="current-stock-info-banner">
                  <div className="info-stat">
                    <span className="stat-label">
                      {isAllVariantsMode
                        ? 'Total Stock Balance (All Variants)'
                        : activeVariant
                        ? `Size "${activeVariant.size}" Stock Balance`
                        : 'System Stock Balance'}
                    </span>
                    <span className="stat-number">
                      {currentUnits.toFixed(1)} <small>{unit}</small>
                    </span>
                  </div>
                  <div className="info-stat">
                    <span className="stat-label">Stock Status</span>
                    <span
                      className={`status-pill ${
                        currentUnits <= 0 ? 'red' : currentUnits <= (selectedItem.reorderMilli || 0) / 1000 ? 'amber' : 'green'
                      }`}
                    >
                      {currentUnits <= 0
                        ? 'Out of Stock'
                        : currentUnits <= (selectedItem.reorderMilli || 0) / 1000
                        ? 'Low Stock'
                        : 'In Stock'}
                    </span>
                  </div>
                </div>

                {/* Adjustment Mode Switcher */}
                <div className="form-group" style={{ marginBottom: '1rem' }}>
                  <label className="field-label">Adjustment Mode</label>
                  <div className="mode-segmented-control">
                    <button
                      type="button"
                      className={`segment-btn ${adjustmentType === 'quantity' ? 'active' : ''}`}
                      onClick={() => {
                        setAdjustmentType('quantity');
                        initAllVariantsInputs(selectedItem, 'quantity');
                      }}
                    >
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                        <PlusIcon size={13} />
                        <MinusIcon size={13} />
                        Delta Adjustment
                      </span>
                      <small>Add or deduct quantity</small>
                    </button>
                    <button
                      type="button"
                      className={`segment-btn ${adjustmentType === 'physical_count' ? 'active' : ''}`}
                      onClick={() => {
                        setAdjustmentType('physical_count');
                        initAllVariantsInputs(selectedItem, 'physical_count');
                      }}
                    >
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                        <ClipboardCheckIcon size={14} />
                        Physical Counted Quantity
                      </span>
                      <small>Set final stock count</small>
                    </button>
                  </div>
                </div>

                {/* Quantity Input */}
                <div className="form-row-2col" style={{ marginBottom: '1rem' }}>
                  <div className="form-group">
                    <label className="field-label required">
                      {isAllVariantsMode
                        ? adjustmentType === 'quantity'
                          ? 'Total Adjustment (+/-)'
                          : 'Total Stock Count'
                        : adjustmentType === 'quantity'
                        ? 'Adjustment Quantity (+/-)'
                        : 'Actual Physical Count'}
                    </label>
                    <div className="input-with-unit">
                      <input
                        type="number"
                        step="any"
                        className="form-input"
                        placeholder={
                          isAllVariantsMode
                            ? adjustmentType === 'quantity'
                              ? 'e.g. +16 or -8'
                              : `e.g. ${currentUnits.toFixed(0)}`
                            : adjustmentType === 'quantity'
                            ? 'e.g. -2 for damage, +5 for found'
                            : 'e.g. 24'
                        }
                        value={isAllVariantsMode ? totalInput : qtyInput}
                        onChange={(e) =>
                          isAllVariantsMode
                            ? handleTotalInputChange(e.target.value)
                            : setQtyInput(e.target.value)
                        }
                        required={!isAllVariantsMode}
                        autoFocus
                      />
                      <span className="input-unit-tag">{unit}</span>
                    </div>
                    <span className="field-helper">
                      {isAllVariantsMode
                        ? adjustmentType === 'quantity'
                          ? 'Distributes delta across all variants, or edit each variant below'
                          : 'Set total stock across all variants, or edit each variant below'
                        : adjustmentType === 'quantity'
                        ? 'Use negative numbers (e.g. -5) for lost/damaged stock'
                        : 'Enter the exact quantity counted on the shelf'}
                    </span>
                  </div>

                  <div className="form-group">
                    <label className="field-label required">Reason for Adjustment</label>
                    <select
                      className="form-input select"
                      value={reason}
                      onChange={(e) => setReason(e.target.value)}
                      required
                    >
                      <option value="correction">Stock Count Correction</option>
                      <option value="damaged">Damaged / Breakage</option>
                      <option value="expired">Expired / Past Date</option>
                      <option value="missing">Missing / Shrinkage / Theft</option>
                      <option value="found">Found / Unrecorded Stock</option>
                      <option value="other">Other Adjustment</option>
                    </select>
                  </div>
                </div>

                {/* Per-Variant Stock Count Grid (All Variants Mode) */}
                {isAllVariantsMode && selectedItem.variants && (
                  <div
                    style={{
                      background: '#f8fafc',
                      border: '1px solid #e2e8f0',
                      borderRadius: '10px',
                      padding: '0.75rem 0.9rem',
                      marginBottom: '1rem',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.55rem' }}>
                      <span style={{ fontWeight: 700, fontSize: '0.82rem', color: '#334155' }}>
                        {adjustmentType === 'physical_count' ? 'Variant Stock Counts' : 'Variant Adjustments (+/-)'}
                      </span>
                      <span style={{ fontSize: '0.75rem', color: '#64748b' }}>
                        Sum updates Total Stock Count automatically
                      </span>
                    </div>
                    <div
                      style={{
                        display: 'grid',
                        gridTemplateColumns: 'repeat(auto-fill, minmax(175px, 1fr))',
                        gap: '8px',
                      }}
                    >
                      {allVariantChanges.map(({ variant: v, curMilli, targetMilli }) => {
                        const curU = curMilli / 1000;
                        const newU = targetMilli / 1000;
                        return (
                          <div
                            key={v.id}
                            style={{
                              background: '#ffffff',
                              border: '1px solid #cbd5e1',
                              borderRadius: '8px',
                              padding: '6px 8px',
                              display: 'flex',
                              flexDirection: 'column',
                              gap: '4px',
                            }}
                          >
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.76rem' }}>
                              <strong style={{ color: '#1e293b' }}>
                                Size {v.size || 'Free'}{v.colour ? ` • ${v.colour}` : ''}
                              </strong>
                              <span style={{ color: '#64748b' }}>Now: {curU.toFixed(1)}</span>
                            </div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                              <input
                                type="number"
                                step="any"
                                className="form-input"
                                style={{ padding: '4px 6px', fontSize: '0.82rem', height: '30px' }}
                                value={variantInputs[v.id] ?? ''}
                                onChange={(e) => handleSingleVariantInputChange(v.id, e.target.value)}
                              />
                              <span style={{ fontSize: '0.72rem', color: '#64748b', whiteSpace: 'nowrap' }}>
                                → <strong>{newU.toFixed(1)}</strong>
                              </span>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Change Preview Box */}
                {(isAllVariantsMode ? changeMilli !== 0 : qtyInput !== '' && !isNaN(enteredUnits)) && (
                  <div className={`adjustment-preview-box ${willBeNegative ? 'negative-alert' : ''}`}>
                    <div className="preview-flow">
                      <div className="preview-step">
                        <span className="step-lbl">Current</span>
                        <span className="step-val">{currentUnits.toFixed(1)}</span>
                      </div>
                      <div className="preview-arrow">
                        {changeMilli >= 0 ? `+${changeUnits.toFixed(1)}` : `${changeUnits.toFixed(1)}`}
                      </div>
                      <div className="preview-step highlight">
                        <span className="step-lbl">Resulting Stock</span>
                        <span className={`step-val ${willBeNegative ? 'text-red' : 'text-stock-result'}`}>
                          {newUnits.toFixed(1)} {unit}
                        </span>
                      </div>
                    </div>
                    {willBeNegative && (
                      <div className="negative-warning-text" style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                        <AlertTriangleIcon size={14} /> Store rules do not permit negative stock balances.
                      </div>
                    )}
                  </div>
                )}

                {/* Notes Input */}
                <div className="form-group" style={{ marginBottom: '1.25rem' }}>
                  <label className="field-label">Notes & Audit Memo</label>
                  <textarea
                    className="form-input"
                    rows={2}
                    placeholder="Provide specific notes or inspection reference (optional)..."
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    maxLength={500}
                  />
                </div>
              </>
            )}

            <div className="modal-actions-footer">
              <button type="button" className="btn btn-secondary" onClick={onClose} disabled={isSubmitting}>
                Cancel
              </button>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={
                  isSubmitting ||
                  !selectedItem ||
                  (isAllVariantsMode ? allVariantChanges.every((c) => c.deltaMilli === 0) : qtyInput === '') ||
                  (willBeNegative && !allowNegativeStock)
                }
              >
                Review & Save Adjustment
              </button>
            </div>
          </form>
        )}

        {/* Confirmation Dialog Overlay */}
        {showConfirm && selectedItem && (
          <div className="sub-modal-backdrop">
            <div className="confirm-modal-box">
              <div className="confirm-icon-wrap amber"><AlertTriangleIcon size={24} /></div>
              <h3 className="confirm-title">Confirm Stock Adjustment</h3>
              <p className="confirm-desc">
                You are about to record a permanent stock movement for{' '}
                <strong>
                  {selectedItem.name}
                  {isAllVariantsMode
                    ? ` (${allVariantChanges.filter((c) => c.deltaMilli !== 0).length} variants)`
                    : activeVariant?.size
                    ? ` (Size: ${activeVariant.size})`
                    : ''}
                </strong>.
              </p>

              <div className="confirm-summary-list">
                <div className="summary-row">
                  <span>Current Balance:</span>
                  <strong>
                    {currentUnits.toFixed(1)} {unit}
                  </strong>
                </div>
                <div className="summary-row">
                  <span>Adjustment:</span>
                  <strong style={{ color: changeMilli >= 0 ? '#10b981' : '#f43f5e' }}>
                    {changeMilli >= 0 ? `+${changeUnits.toFixed(1)}` : `${changeUnits.toFixed(1)}`} {unit}
                  </strong>
                </div>
                <div className="summary-row highlight">
                  <span>New Balance:</span>
                  <strong>
                    {newUnits.toFixed(1)} {unit}
                  </strong>
                </div>
                <div className="summary-row">
                  <span>Reason:</span>
                  <span className="reason-tag">{reason.toUpperCase()}</span>
                </div>
              </div>

              <div className="confirm-actions">
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setShowConfirm(false)}
                  disabled={isSubmitting}
                >
                  Go Back
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={handleConfirmSubmit}
                  disabled={isSubmitting}
                >
                  {isSubmitting ? 'Saving Movement...' : 'Yes, Apply Adjustment'}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
