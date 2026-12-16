import React, { useState, useMemo, useEffect, useRef, useCallback, useContext } from 'react';
import {
  Users,
  UserPlus,
  Package,
  Search,
  ShoppingCart,
  Phone,
  AlertTriangle,
  Trash2,
  Banknote,
  QrCode,
  FileText,
  Clock,
  FileCheck,
  X,
  CheckCircle2,
  Printer,
  Download,
  ChevronDown,
  Building2,
  MapPin,
  Share2,
  BookOpen,
} from 'lucide-react';
import type { User, Shop, Item, Branch, WholesaleCustomer } from '../../api';
import {
  api,
  fetchWholesaleCustomers,
  createWholesaleCustomer,
  createWholesaleInvoice,
  downloadWholesaleInvoicePdf,
  trackWholesaleWhatsapp,
  triggerBlobDownload,
} from '../../api';
import { BranchContext } from '../../contexts/BranchContext';
import { STATES } from '../../../../shared/states.ts';
import { DEFAULT_INVOICE_PROFILES } from '../../../../shared/types.ts';
import {
  calculateWholesaleCart,
  detectInterstate,
  formatINR,
  toMilli,
  toPaise,
  type WholesaleCartLine,
} from './wholesaleCalculations.ts';

export function formatStockUnit(qty: number, rawUnit?: string | null): string {
  const u = (rawUnit || 'pcs').trim();
  if (!u) return 'Pcs';
  const lower = u.toLowerCase();

  if (lower === 'pcs' || lower === 'piece' || lower === 'pieces' || lower === 'pc') return qty === 1 ? 'Pc' : 'Pcs';
  if (lower === 'bag' || lower === 'bags') return qty === 1 ? 'Bag' : 'Bags';
  if (lower === 'pouch' || lower === 'pouches') return qty === 1 ? 'Pouch' : 'Pouches';
  if (lower === 'box' || lower === 'boxes') return qty === 1 ? 'Box' : 'Boxes';
  if (lower === 'pack' || lower === 'packs') return qty === 1 ? 'Pack' : 'Packs';
  if (lower === 'bottle' || lower === 'bottles') return qty === 1 ? 'Bottle' : 'Bottles';
  if (lower === 'can' || lower === 'cans') return qty === 1 ? 'Can' : 'Cans';
  if (lower === 'kg' || lower === 'kgs' || lower === 'kilogram' || lower === 'kilograms') return 'Kg';
  if (lower === 'gm' || lower === 'gms' || lower === 'gram' || lower === 'grams') return 'Gm';
  if (lower === 'ltr' || lower === 'liter' || lower === 'litre' || lower === 'litres' || lower === 'liters') return 'Ltr';
  if (lower === 'ml' || lower === 'mls') return 'Ml';
  if (lower === 'mtr' || lower === 'meter' || lower === 'meters' || lower === 'metre' || lower === 'metres') return 'Mtr';

  const capitalized = u.charAt(0).toUpperCase() + u.slice(1);
  if (qty !== 1 && !capitalized.endsWith('s')) return `${capitalized}s`;
  return capitalized;
}

export interface WholesaleBillingViewProps {
  user: User;
  shop: Shop | null;
  items: Item[];
  branches: Branch[];
  selectedBranch: string;
  onRefreshData?: () => Promise<void> | void;
  showToast: (msg: string, type?: 'success' | 'error' | 'warning' | 'info') => void;
  onNavigateToSettings?: () => void;
  onNavigateToInvoices?: () => void;
}

const GST_OPTIONS = [
  { label: '0%', bp: 0 },
  { label: '5%', bp: 500 },
  { label: '12%', bp: 1200 },
  { label: '18%', bp: 1800 },
  { label: '28%', bp: 2800 },
];

export function WholesaleBillingView({
  user,
  shop,
  items,
  branches,
  selectedBranch,
  onRefreshData,
  showToast,
  onNavigateToInvoices,
}: WholesaleBillingViewProps) {
  const profiles = shop?.invoiceProfiles || DEFAULT_INVOICE_PROFILES;
  const wholesaleProfile = profiles.wholesale;

  const branchCtx = useContext(BranchContext);
  const isSuperAdmin = Boolean(
    user && (user.role === 'owner' || user.role === 'admin' || String(user.role).toUpperCase() === 'SUPER_ADMIN')
  );

  const activeBranchObj = useMemo(() => {
    if (!isSuperAdmin) {
      const managerBranch = user.branchId || user.assignedLocation;
      return (
        branches.find(
          (b) => b.id === managerBranch || (b.code && b.code.toUpperCase() === (managerBranch || '').toUpperCase())
        ) || branches[0] || null
      );
    }
    const currentScope = branchCtx?.selectedBranch || selectedBranch || '';
    const isAll = !currentScope || currentScope.toLowerCase() === 'all';
    if (!isAll) {
      const match = branches.find(
        (b) => b.id === currentScope || (b.code && b.code.toUpperCase() === currentScope.toUpperCase())
      );
      if (match) return match;
    }
    return branchCtx?.activeBranch || branches[0] || null;
  }, [branches, selectedBranch, user, isSuperAdmin, branchCtx?.selectedBranch, branchCtx?.activeBranch]);

  const [branchStockMap, setBranchStockMap] = useState<Record<string, number>>({});
  const [catalogItems, setCatalogItems] = useState<Item[]>([]);
  const [isLoadingStock, setIsLoadingStock] = useState(false);

  const fetchBranchCatalog = useCallback(async () => {
    const branchIdToQuery = activeBranchObj?.id;
    if (!branchIdToQuery) return;
    try {
      const res = await api<{ items: Item[] }>(
        `/api/items?includeInactive=0&branchId=${encodeURIComponent(branchIdToQuery)}&limit=500`
      );
      if (res && Array.isArray(res.items)) {
        setCatalogItems(res.items);
      }
    } catch (err) {
      console.error('[WholesaleBilling] Failed to fetch branch catalog:', err);
    }
  }, [activeBranchObj?.id]);

  const fetchBranchStock = useCallback(async () => {
    const branchIdToQuery = activeBranchObj?.id;
    if (!branchIdToQuery) return;
    try {
      setIsLoadingStock(true);
      const res = await api<{ branchId: string; stock: Record<string, number> }>(
        `/api/inventory/branch-stock?branchId=${encodeURIComponent(branchIdToQuery)}`
      );
      if (res && res.stock) {
        setBranchStockMap(res.stock);
      }
    } catch (err) {
      console.error('[WholesaleBilling] Failed to fetch branch stock:', err);
    } finally {
      setIsLoadingStock(false);
    }
  }, [activeBranchObj?.id]);

  useEffect(() => {
    fetchBranchCatalog();
    fetchBranchStock();
    const onScopeChange = () => {
      fetchBranchCatalog();
      fetchBranchStock();
    };
    window.addEventListener('branch_scope_changed', onScopeChange);
    return () => window.removeEventListener('branch_scope_changed', onScopeChange);
  }, [fetchBranchCatalog, fetchBranchStock]);

  useEffect(() => {
    fetchBranchCatalog();
    fetchBranchStock();
  }, [fetchBranchCatalog, fetchBranchStock, branchCtx?.branchVersion, items]);

  const effectiveCatalog = useMemo(() => {
    if (catalogItems.length > 0) return catalogItems;
    if (!activeBranchObj) return [];
    return items.filter((it) => {
      const itBranch = it.branchId || (it as any).branch_id;
      if (!itBranch) return true;
      return (
        itBranch === activeBranchObj.id ||
        itBranch === activeBranchObj.code ||
        (activeBranchObj.code && String(itBranch).toUpperCase() === activeBranchObj.code.toUpperCase())
      );
    });
  }, [catalogItems, items, activeBranchObj]);

  // Wholesale Buyers
  const [wholesaleCustomers, setWholesaleCustomers] = useState<WholesaleCustomer[]>([]);
  const [isLoadingCustomers, setIsLoadingCustomers] = useState(false);

  const loadWholesaleCustomers = useCallback(async () => {
    setIsLoadingCustomers(true);
    try {
      const res = await fetchWholesaleCustomers();
      setWholesaleCustomers(res.customers || []);
    } catch (err: any) {
      showToast(err.message || 'Failed to load wholesale customers', 'error');
    } finally {
      setIsLoadingCustomers(false);
    }
  }, [showToast]);

  useEffect(() => {
    loadWholesaleCustomers();
  }, [loadWholesaleCustomers]);

  const [selectedCustomerId, setSelectedCustomerId] = useState<string>(() => {
    try {
      return localStorage.getItem('wholesale_selected_customer_id') || '';
    } catch {
      return '';
    }
  });

  useEffect(() => {
    try {
      if (selectedCustomerId) localStorage.setItem('wholesale_selected_customer_id', selectedCustomerId);
      else localStorage.removeItem('wholesale_selected_customer_id');
    } catch {}
  }, [selectedCustomerId]);

  const [customerSearch, setCustomerSearch] = useState('');
  const [comboboxOpen, setComboboxOpen] = useState(false);
  const comboboxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (comboboxRef.current && !comboboxRef.current.contains(e.target as Node)) {
        setComboboxOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, []);

  const selectedCustomer = useMemo(
    () => wholesaleCustomers.find((c) => c.id === selectedCustomerId) || null,
    [wholesaleCustomers, selectedCustomerId]
  );

  const filteredCustomers = useMemo(() => {
    const q = customerSearch.trim().toLowerCase();
    if (!q) return wholesaleCustomers;
    return wholesaleCustomers.filter((c) => {
      const company = (c.companyName || '').toLowerCase();
      const name = (c.name || '').toLowerCase();
      const contact = (c.contactPerson || '').toLowerCase();
      const phone = (c.phone || '').toLowerCase();
      const gstin = (c.gstin || '').toLowerCase();
      return name.includes(q) || company.includes(q) || contact.includes(q) || phone.includes(q) || gstin.includes(q);
    });
  }, [wholesaleCustomers, customerSearch]);

  const [shippingAddress, setShippingAddress] = useState('');
  useEffect(() => {
    if (selectedCustomer) {
      setShippingAddress(
        selectedCustomer.shippingAddress || selectedCustomer.billingAddress || selectedCustomer.address || ''
      );
    } else {
      setShippingAddress('');
    }
  }, [selectedCustomer]);

  // Shop & Buyer State Code / Place of Supply
  const activeShopGstin = (wholesaleProfile?.gstin || shop?.gstin || '').trim().toUpperCase();
  const shopFallbackState = String(wholesaleProfile?.stateCode || (shop as any)?.stateCode || (shop as any)?.state_code || '33').padStart(2, '0');

  const customerStateCode = useMemo(() => {
    if (selectedCustomer?.gstin && selectedCustomer.gstin.trim().length >= 2) {
      return selectedCustomer.gstin.trim().toUpperCase().slice(0, 2);
    }
    if (selectedCustomer?.stateCode) {
      return String(selectedCustomer.stateCode).padStart(2, '0');
    }
    return null;
  }, [selectedCustomer]);

  const customerStateName = useMemo(() => {
    if (!customerStateCode) return '';
    return STATES.find((s) => s.code === customerStateCode)?.name || '';
  }, [customerStateCode]);

  const isInterstate = useMemo(
    () => detectInterstate(activeShopGstin, selectedCustomer?.gstin, customerStateCode, shopFallbackState),
    [activeShopGstin, selectedCustomer?.gstin, customerStateCode, shopFallbackState]
  );

  // Cart State
  const [cart, setCart] = useState<WholesaleCartLine[]>(() => {
    try {
      const raw = localStorage.getItem('wholesale_active_cart_v2');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed;
      }
    } catch {}
    return [];
  });

  useEffect(() => {
    try {
      if (cart.length > 0) localStorage.setItem('wholesale_active_cart_v2', JSON.stringify(cart));
      else localStorage.removeItem('wholesale_active_cart_v2');
    } catch {}
  }, [cart]);

  const getLiveStockForItem = useCallback(
    (item: Item): number => {
      if (item.trackStock === false) return 999999;
      if (branchStockMap[item.id] !== undefined) return branchStockMap[item.id];
      return Math.max(0, Number(item.currentStockMilli ?? 0) / 1000);
    },
    [branchStockMap]
  );

  useEffect(() => {
    if (cart.length === 0) return;
    setCart((prev) =>
      prev.map((line) => {
        const found = effectiveCatalog.find((i) => i.id === line.itemId) || items.find((i) => i.id === line.itemId);
        if (!found) return line;
        const freshMax = getLiveStockForItem(found);
        return freshMax !== line.maxStock ? { ...line, maxStock: freshMax } : line;
      })
    );
  }, [branchStockMap, effectiveCatalog, items, getLiveStockForItem]);

  // Product Search & Catalog Picker Modal
  const [productSearch, setProductSearch] = useState('');
  const [isProductPickerOpen, setIsProductPickerOpen] = useState(false);

  const filteredProducts = useMemo(() => {
    const q = productSearch.trim().toLowerCase();
    if (!q) return effectiveCatalog;
    return effectiveCatalog.filter(
      (it) =>
        it.name.toLowerCase().includes(q) ||
        (it.sku && it.sku.toLowerCase().includes(q)) ||
        (it.barcode && it.barcode.toLowerCase().includes(q))
    );
  }, [effectiveCatalog, productSearch]);

  const handleAddItem = (item: Item) => {
    const liveStock = getLiveStockForItem(item);
    const tracked = item.trackStock !== false;
    if (tracked && liveStock <= 0) {
      showToast(`"${item.name}" is out of stock in ${activeBranchObj?.name || 'this branch'}.`, 'warning');
      return;
    }

    const rateMinor =
      item.wholesalePriceMinor !== undefined && item.wholesalePriceMinor !== null
        ? item.wholesalePriceMinor
        : item.priceMinor;
    const rateRupees = Number((rateMinor / 100).toFixed(2));
    const minQty = item.minWholesaleQtyMilli ? item.minWholesaleQtyMilli / 1000 : 1;
    const initialQty = tracked ? Math.min(liveStock, minQty) : minQty;

    setCart((prev) => {
      const idx = prev.findIndex((l) => l.itemId === item.id);
      if (idx >= 0) {
        const copy = [...prev];
        const nextQty = Number((copy[idx].qty + 1).toFixed(3));
        if (tracked && nextQty > liveStock) {
          showToast(`Cannot exceed branch stock (${liveStock} ${copy[idx].unit}) for "${item.name}".`, 'warning');
          return prev;
        }
        copy[idx] = { ...copy[idx], qty: nextQty, maxStock: liveStock };
        return copy;
      }
      return [
        ...prev,
        {
          itemId: item.id,
          name: item.name,
          hsn: item.hsn || '',
          unit: item.unit || 'pcs',
          qty: initialQty,
          maxStock: liveStock,
          rateRupees,
          discountRupees: 0,
          gstRateBp: Number(item.taxRateBp ?? 500),
        },
      ];
    });

    setProductSearch('');
    setIsProductPickerOpen(false);
    showToast(`Added "${item.name}" to wholesale order`);
  };

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const q = productSearch.trim().toLowerCase();
      if (!q) return;
      const exact =
        effectiveCatalog.find(
          (it) =>
            (it.barcode && it.barcode.toLowerCase() === q) ||
            (it.sku && it.sku.toLowerCase() === q) ||
            it.name.toLowerCase() === q
        ) || filteredProducts[0];
      if (exact) handleAddItem(exact);
    }
  };

  const updateCartLine = (itemId: string, patch: Partial<WholesaleCartLine>) => {
    setCart((prev) =>
      prev.map((line) => {
        if (line.itemId !== itemId) return line;
        const merged = { ...line, ...patch };
        if (patch.qty !== undefined) {
          const itemObj = effectiveCatalog.find((i) => i.id === itemId);
          const tracked = itemObj ? itemObj.trackStock !== false : true;
          if (tracked && merged.qty > merged.maxStock) {
            showToast(`Stock limit reached: max ${merged.maxStock} ${merged.unit} available in branch.`, 'warning');
            merged.qty = merged.maxStock;
          }
          if (merged.qty < 0.001) merged.qty = 0.001;
        }
        if (merged.rateRupees < 0) merged.rateRupees = 0;
        if (merged.discountRupees < 0) merged.discountRupees = 0;
        return merged;
      })
    );
  };

  const removeCartLine = (itemId: string) => {
    setCart((prev) => prev.filter((l) => l.itemId !== itemId));
  };

  // Summary & Payment state
  const [billDiscountRupees, setBillDiscountRupees] = useState<number>(() => {
    try {
      const n = Number(localStorage.getItem('wholesale_bill_discount') || 0);
      return Number.isFinite(n) && n >= 0 ? n : 0;
    } catch {
      return 0;
    }
  });
  useEffect(() => {
    try {
      if (billDiscountRupees > 0) localStorage.setItem('wholesale_bill_discount', String(billDiscountRupees));
      else localStorage.removeItem('wholesale_bill_discount');
    } catch {}
  }, [billDiscountRupees]);

  const [paymentMode, setPaymentMode] = useState<'cash' | 'upi' | 'cheque' | 'credit'>('cash');
  const [paidAmountRupees, setPaidAmountRupees] = useState<string>('');
  const [paymentReference, setPaymentReference] = useState('');

  const totals = useMemo(
    () => calculateWholesaleCart(cart, billDiscountRupees, isInterstate),
    [cart, billDiscountRupees, isInterstate]
  );

  const paidNumeric = useMemo(() => {
    if (paymentMode === 'credit') return 0;
    if (!paidAmountRupees.trim()) return totals.roundedTotalRupees;
    const parsed = parseFloat(paidAmountRupees);
    if (!Number.isFinite(parsed) || parsed < 0) return 0;
    return Math.min(totals.roundedTotalRupees, parsed);
  }, [paymentMode, paidAmountRupees, totals.roundedTotalRupees]);

  const balanceOnCredit = useMemo(
    () => Math.max(0, Number((totals.roundedTotalRupees - paidNumeric).toFixed(2))),
    [totals.roundedTotalRupees, paidNumeric]
  );

  const creditStatus = useMemo(() => {
    if (!selectedCustomer) return null;
    const limitMinor = Number(selectedCustomer.creditLimitMinor || 0);
    const duesMinor = Number(selectedCustomer.duesMinor ?? selectedCustomer.unpaidInvoicesMinor ?? 0);
    const availableMinor = Math.max(0, limitMinor - duesMinor);
    const newBalanceMinor = toPaise(balanceOnCredit);
    const isExceeded = limitMinor > 0 && newBalanceMinor > availableMinor;
    return { limitMinor, duesMinor, availableMinor, isExceeded };
  }, [selectedCustomer, balanceOnCredit]);

  // Quick Add New Wholesale Customer Modal
  const [showAddCustomerModal, setShowAddCustomerModal] = useState(false);
  const [newName, setNewName] = useState('');
  const [newContact, setNewContact] = useState('');
  const [newPhone, setNewPhone] = useState('');
  const [newEmail, setNewEmail] = useState('');
  const [newGstin, setNewGstin] = useState('');
  const [newBillingAddr, setNewBillingAddr] = useState('');
  const [newShippingAddr, setNewShippingAddr] = useState('');
  const [newCreditLimit, setNewCreditLimit] = useState('');
  const [isSavingCustomer, setIsSavingCustomer] = useState(false);

  const handleCreateCustomer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) {
      showToast('Please enter company / buyer name.', 'error');
      return;
    }
    if (!newPhone.trim()) {
      showToast('Please enter mobile number.', 'error');
      return;
    }
    const cleanGstin = newGstin.trim().toUpperCase();
    if (cleanGstin && cleanGstin.length !== 15) {
      showToast('GSTIN must be 15 characters when provided.', 'error');
      return;
    }

    setIsSavingCustomer(true);
    try {
      const res = await createWholesaleCustomer({
        name: newName.trim(),
        companyName: newName.trim(),
        contactPerson: newContact.trim() || null,
        phone: newPhone.trim(),
        email: newEmail.trim() || null,
        gstin: cleanGstin || null,
        billingAddress: newBillingAddr.trim() || null,
        shippingAddress: newShippingAddr.trim() || newBillingAddr.trim() || null,
        creditLimitMinor: newCreditLimit ? toPaise(parseFloat(newCreditLimit)) : 0,
        branchId: activeBranchObj?.id || null,
      });

      const created = res.customer;
      setWholesaleCustomers((prev) => [created, ...prev.filter((c) => c.id !== created.id)]);
      setSelectedCustomerId(created.id);
      setCustomerSearch('');
      setShowAddCustomerModal(false);
      setNewName('');
      setNewContact('');
      setNewPhone('');
      setNewEmail('');
      setNewGstin('');
      setNewBillingAddr('');
      setNewShippingAddr('');
      setNewCreditLimit('');
      showToast(`Wholesale buyer "${created.name}" created!`, 'success');
      loadWholesaleCustomers();
    } catch (err: any) {
      showToast(err.message || 'Failed to create wholesale buyer', 'error');
    } finally {
      setIsSavingCustomer(false);
    }
  };

  // Invoice Submission & Success Modal
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isDownloadingPdf, setIsDownloadingPdf] = useState(false);
  const [generatedInvoice, setGeneratedInvoice] = useState<{
    id: string;
    number: string;
    totalMinor: number;
    balanceMinor: number;
    shareToken: string;
    customerName: string;
    customerPhone: string;
  } | null>(null);
  const [whatsappPhone, setWhatsappPhone] = useState('');
  const [isSendingWhatsapp, setIsSendingWhatsapp] = useState(false);

  const handleGenerateInvoice = async () => {
    if (cart.length === 0) {
      showToast('Order cart is empty. Add at least one product.', 'warning');
      return;
    }
    if (!selectedCustomer) {
      showToast('Please select a wholesale buyer first.', 'warning');
      return;
    }
    if (creditStatus?.isExceeded) {
      showToast(
        `Credit limit exceeded! Available credit: ${formatINR(creditStatus.availableMinor)}, Balance due: ₹${balanceOnCredit.toFixed(2)}.`,
        'error'
      );
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await createWholesaleInvoice({
        branchId: activeBranchObj?.id,
        wholesaleCustomerId: selectedCustomer.id,
        intra: !isInterstate,
        applyGst: true,
        billDiscountMinor: toPaise(billDiscountRupees),
        paidMinor: paymentMode === 'credit' ? 0 : toPaise(paidNumeric),
        paymentMethod: paymentMode,
        reference: paymentReference.trim() || undefined,
        shippingAddress: shippingAddress.trim() || undefined,
        paymentTerms: paymentMode === 'credit' || balanceOnCredit > 0 ? '30 Days Credit' : 'Due on Receipt',
        lines: cart.map((l) => ({
          itemId: l.itemId,
          name: l.name,
          hsn: l.hsn || undefined,
          unit: l.unit || undefined,
          qtyMilli: toMilli(l.qty),
          priceMinor: toPaise(l.rateRupees),
          discountMinor: toPaise(l.discountRupees),
          taxRateBp: l.gstRateBp,
        })),
      });

      setGeneratedInvoice({
        id: res.invoice.id,
        number: res.invoice.number,
        totalMinor: res.invoice.totalMinor,
        balanceMinor: res.invoice.balanceMinor,
        shareToken: res.shareToken || res.invoice.shareToken || '',
        customerName: selectedCustomer.companyName || selectedCustomer.name,
        customerPhone: selectedCustomer.phone || '',
      });
      setWhatsappPhone((selectedCustomer.phone || '').replace(/\D/g, '').slice(-10));
      showToast(`Wholesale Invoice ${res.invoice.number} generated!`, 'success');

      setCart([]);
      setBillDiscountRupees(0);
      setPaidAmountRupees('');
      setPaymentReference('');
      setSelectedCustomerId('');
      fetchBranchCatalog();
      fetchBranchStock();
      loadWholesaleCustomers();
      if (onRefreshData) await onRefreshData();
    } catch (err: any) {
      showToast(err.message || 'Failed to generate wholesale invoice', 'error');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDownloadPdf = async (invoiceId: string, invoiceNumber: string) => {
    if (isDownloadingPdf) return;
    setIsDownloadingPdf(true);
    try {
      const blob = await downloadWholesaleInvoicePdf(invoiceId);
      triggerBlobDownload(blob, `Wholesale_Invoice_${invoiceNumber}.pdf`);
      showToast('Wholesale invoice PDF downloaded!', 'success');
    } catch (err: any) {
      showToast(err.message || 'Failed to download PDF', 'error');
    } finally {
      setIsDownloadingPdf(false);
    }
  };

  const handleWhatsappShare = async () => {
    if (!generatedInvoice) return;
    const digits = whatsappPhone.replace(/\D/g, '');
    if (digits.length < 10) {
      showToast('Enter a valid 10-digit WhatsApp mobile number.', 'error');
      return;
    }
    setIsSendingWhatsapp(true);
    try {
      await trackWholesaleWhatsapp(generatedInvoice.id, digits);
      const origin = typeof window !== 'undefined' ? window.location.origin : '';
      const billUrl = generatedInvoice.shareToken ? `${origin}/b/${generatedInvoice.shareToken}` : '';
      const text = [
        `*${wholesaleProfile?.displayName || shop?.name || 'Wholesale B2B Tax Invoice'}*`,
        `Invoice: *${generatedInvoice.number}*`,
        `Buyer: ${generatedInvoice.customerName}`,
        `Total Amount: *${formatINR(generatedInvoice.totalMinor)}*`,
        generatedInvoice.balanceMinor > 0 ? `Balance Due (Credit): *${formatINR(generatedInvoice.balanceMinor)}*` : `Status: *PAID*`,
        billUrl ? `View / Download Tax Invoice PDF: ${billUrl}` : '',
      ]
        .filter(Boolean)
        .join('\n');
      const targetPhone = digits.length === 10 ? `91${digits}` : digits;
      window.open(`https://wa.me/${targetPhone}?text=${encodeURIComponent(text)}`, '_blank', 'noopener');
    } catch (err: any) {
      showToast(err.message || 'Failed to prepare WhatsApp share', 'error');
    } finally {
      setIsSendingWhatsapp(false);
    }
  };

  return (
    <div className="wholesale-billing-container">
      {/* Header Bar */}
      <div className="wholesale-header-bar">
        <div className="wholesale-header-left">
          <div className="wholesale-header-icon">
            <Building2 size={20} />
          </div>
          <div>
            <h2 className="wholesale-header-title">Wholesale B2B Billing</h2>
            <div className="wholesale-header-sub">
              GST-compliant B2B Tax Invoices, Multi-Branch Stock Allocation &amp; Buyer Credit Control
            </div>
          </div>
        </div>
        <div className="wholesale-header-badges">
          <span className="wholesale-meta-badge">
            <MapPin size={14} /> Branch: {activeBranchObj?.name || 'Main Branch'}{' '}
            {activeBranchObj?.code ? `(${activeBranchObj.code})` : ''}
          </span>
          <span className="wholesale-meta-badge">
            GSTIN: {activeShopGstin || 'Not Configured'}
          </span>
          {onNavigateToInvoices && (
            <button type="button" className="wholesale-btn-secondary" onClick={onNavigateToInvoices}>
              <BookOpen size={14} /> Wholesale Invoices
            </button>
          )}
        </div>
      </div>

      {/* 2-Column Responsive Workspace */}
      <div className="wholesale-billing-grid">
        {/* LEFT COLUMN */}
        <div className="wholesale-left-col">
          {/* Step 1: Select Wholesale Buyer */}
          <div className="wholesale-step-card">
            <div className="wholesale-step-header">
              <div className="wholesale-step-title">
                <span className="wholesale-step-pill">1</span>
                <Users size={17} />
                <span>Select Wholesale Buyer / B2B Customer</span>
              </div>
              <button
                type="button"
                className="wholesale-btn-secondary"
                onClick={() => setShowAddCustomerModal(true)}
              >
                <UserPlus size={14} /> + New Wholesale Customer
              </button>
            </div>

            {/* Searchable Combobox */}
            <div className="wholesale-combobox-wrap" ref={comboboxRef}>
              <button
                type="button"
                className={`wholesale-combobox-trigger ${comboboxOpen ? 'open' : ''}`}
                onClick={() => setComboboxOpen((o) => !o)}
              >
                <span>
                  {isLoadingCustomers
                    ? 'Loading wholesale buyers...'
                    : selectedCustomer
                      ? `${selectedCustomer.companyName || selectedCustomer.name}${selectedCustomer.phone ? ` · ${selectedCustomer.phone}` : ''}${selectedCustomer.gstin ? ` · ${selectedCustomer.gstin}` : ''}`
                      : 'Search & select wholesale buyer by business name, contact, phone or GSTIN...'}
                </span>
                <ChevronDown size={16} />
              </button>

              {comboboxOpen && (
                <div className="wholesale-combobox-menu">
                  <div className="wholesale-combobox-search">
                    <Search
                      size={14}
                      style={{ position: 'absolute', left: '1.15rem', top: '50%', transform: 'translateY(-50%)', color: 'var(--ws-text-muted)' }}
                    />
                    <input
                      type="text"
                      autoFocus
                      className="wholesale-input"
                      style={{ paddingLeft: '2rem' }}
                      placeholder="Filter by Business Name, Contact Person, Phone, or GSTIN..."
                      value={customerSearch}
                      onChange={(e) => setCustomerSearch(e.target.value)}
                    />
                  </div>
                  <div className="wholesale-combobox-list">
                    {filteredCustomers.length === 0 ? (
                      <div style={{ padding: '1rem', textAlign: 'center', fontSize: '0.84rem', color: 'var(--ws-text-muted)' }}>
                        No matching wholesale buyers found.
                      </div>
                    ) : (
                      filteredCustomers.map((c) => {
                        const isSelected = c.id === selectedCustomerId;
                        const dues = Number(c.duesMinor ?? c.unpaidInvoicesMinor ?? 0);
                        return (
                          <button
                            key={c.id}
                            type="button"
                            className={`wholesale-combobox-option ${isSelected ? 'selected' : ''}`}
                            onClick={() => {
                              setSelectedCustomerId(c.id);
                              setComboboxOpen(false);
                            }}
                          >
                            <div>
                              <div style={{ fontWeight: 700, fontSize: '0.86rem', color: 'var(--ws-text-main)' }}>
                                {c.companyName || c.name}
                              </div>
                              <div style={{ fontSize: '0.75rem', color: 'var(--ws-text-muted)', marginTop: 2 }}>
                                {c.contactPerson ? `${c.contactPerson} · ` : ''}
                                {c.phone || 'No Phone'} · {c.gstin ? `GSTIN: ${c.gstin}` : 'Unregistered'}
                              </div>
                            </div>
                            <div style={{ textAlign: 'right', fontSize: '0.74rem' }}>
                              <div style={{ fontWeight: 700, color: dues > 0 ? 'var(--ws-danger)' : 'var(--ws-success)' }}>
                                Dues: {formatINR(dues)}
                              </div>
                              {Number(c.creditLimitMinor || 0) > 0 && (
                                <div style={{ color: 'var(--ws-text-muted)' }}>
                                  Limit: {formatINR(Number(c.creditLimitMinor || 0))}
                                </div>
                              )}
                            </div>
                          </button>
                        );
                      })
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* Selected Buyer Summary & Shipping Override */}
            {selectedCustomer && (
              <div className="wholesale-buyer-card">
                <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '0.5rem' }}>
                  <div>
                    <strong style={{ fontSize: '0.94rem', color: 'var(--ws-primary-hover)' }}>
                      {selectedCustomer.companyName || selectedCustomer.name}
                    </strong>
                    {selectedCustomer.contactPerson && (
                      <span style={{ fontSize: '0.8rem', color: 'var(--ws-text-muted)', marginLeft: '0.5rem' }}>
                        Attn: {selectedCustomer.contactPerson}
                      </span>
                    )}
                  </div>
                  {selectedCustomer.phone && (
                    <span style={{ fontSize: '0.8rem', color: 'var(--ws-text-muted)', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                      <Phone size={13} /> {selectedCustomer.phone}
                    </span>
                  )}
                </div>

                <div className="wholesale-badge-row">
                  <span className={`wholesale-chip ${selectedCustomer.gstin ? 'registered' : 'unregistered'}`}>
                    {selectedCustomer.gstin ? `GST Registered (${selectedCustomer.gstin})` : 'Unregistered Buyer'}
                  </span>
                  <span className="wholesale-chip">
                    State Code: {customerStateCode || shopFallbackState}
                    {customerStateName ? ` (${customerStateName})` : ''}
                  </span>
                  <span className="wholesale-chip dues">
                    Current Unpaid Dues: {formatINR(creditStatus?.duesMinor || 0)}
                  </span>
                  <span className="wholesale-chip credit-ok">
                    {creditStatus && creditStatus.limitMinor > 0
                      ? `Available Credit: ${formatINR(creditStatus.availableMinor)} / ${formatINR(creditStatus.limitMinor)}`
                      : 'Credit Limit: Unlimited'}
                  </span>
                </div>

                <div style={{ marginTop: '0.8rem' }}>
                  <label style={{ display: 'block', fontSize: '0.76rem', fontWeight: 700, color: 'var(--ws-text-muted)', marginBottom: 4 }}>
                    Shipping Address Override (for this invoice)
                  </label>
                  <textarea
                    rows={2}
                    className="wholesale-input"
                    value={shippingAddress}
                    onChange={(e) => setShippingAddress(e.target.value)}
                    placeholder="Delivery / consignee shipping address..."
                  />
                </div>
              </div>
            )}
          </div>

          {/* Step 2: Add Bulk Products & Order Cart */}
          <div className="wholesale-step-card">
            <div className="wholesale-step-header">
              <div className="wholesale-step-title">
                <span className="wholesale-step-pill">2</span>
                <Package size={17} />
                <span>Add Bulk Products &amp; Order Cart</span>
              </div>
              <button
                type="button"
                className="wholesale-btn-secondary"
                onClick={() => setIsProductPickerOpen(true)}
              >
                <Search size={14} /> Browse Branch Catalog ({effectiveCatalog.length})
              </button>
            </div>

            {/* Product Search Input */}
            <div style={{ position: 'relative', marginBottom: '0.9rem' }}>
              <Search
                size={15}
                style={{ position: 'absolute', left: '0.8rem', top: '50%', transform: 'translateY(-50%)', color: 'var(--ws-text-muted)' }}
              />
              <input
                type="text"
                className="wholesale-input"
                style={{ paddingLeft: '2.2rem' }}
                placeholder="Scan barcode or type product name / SKU and press Enter..."
                value={productSearch}
                onChange={(e) => setProductSearch(e.target.value)}
                onKeyDown={handleSearchKeyDown}
              />
              {productSearch.trim() && filteredProducts.length > 0 && (
                <div className="wholesale-combobox-menu">
                  <div className="wholesale-combobox-list">
                    {filteredProducts.slice(0, 12).map((it) => {
                      const stock = getLiveStockForItem(it);
                      const rate =
                        it.wholesalePriceMinor !== undefined && it.wholesalePriceMinor !== null
                          ? it.wholesalePriceMinor
                          : it.priceMinor;
                      return (
                        <button
                          key={it.id}
                          type="button"
                          className="wholesale-combobox-option"
                          onClick={() => handleAddItem(it)}
                        >
                          <div>
                            <div style={{ fontWeight: 700, fontSize: '0.85rem' }}>{it.name}</div>
                            <div style={{ fontSize: '0.74rem', color: 'var(--ws-text-muted)' }}>
                              {it.sku ? `SKU: ${it.sku} · ` : ''}
                              {it.hsn ? `HSN: ${it.hsn} · ` : ''}
                              GST: {((it.taxRateBp || 0) / 100).toFixed(0)}%
                            </div>
                          </div>
                          <div style={{ textAlign: 'right' }}>
                            <div style={{ fontWeight: 700, color: 'var(--ws-primary)' }}>{formatINR(rate)}</div>
                            <div style={{ fontSize: '0.74rem', color: stock > 0 ? 'var(--ws-success)' : 'var(--ws-danger)' }}>
                              {it.trackStock === false ? 'Unlim.' : `Stock: ${stock} ${it.unit || 'pcs'}`}
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            {/* Editable Cart Table */}
            <div className="wholesale-cart-table-wrap">
              <table className="wholesale-cart-table">
                <thead>
                  <tr>
                    <th>Item / HSN / Unit</th>
                    <th style={{ width: '95px' }}>Qty</th>
                    <th style={{ width: '115px' }}>Rate (₹)</th>
                    <th style={{ width: '105px' }}>Disc (₹)</th>
                    <th style={{ width: '85px' }}>GST %</th>
                    <th style={{ textAlign: 'right', width: '115px' }}>Line Total</th>
                    <th style={{ width: '48px' }}></th>
                  </tr>
                </thead>
                <tbody>
                  {cart.length === 0 ? (
                    <tr>
                      <td colSpan={7} style={{ textAlign: 'center', padding: '2rem 1rem', color: 'var(--ws-text-muted)' }}>
                        No products in cart yet. Search above or open Branch Catalog to add wholesale items.
                      </td>
                    </tr>
                  ) : (
                    cart.map((line) => {
                      const gross = line.qty * line.rateRupees;
                      const base = Math.max(0, gross - line.discountRupees);
                      const gstAmt = (base * line.gstRateBp) / 10000;
                      const lineTotal = base + gstAmt;
                      return (
                        <tr key={line.itemId}>
                          <td>
                            <div style={{ fontWeight: 700, color: 'var(--ws-text-main)' }}>{line.name}</div>
                            <div style={{ fontSize: '0.73rem', color: 'var(--ws-text-muted)' }}>
                              HSN: {line.hsn || '—'} · Unit: {line.unit} · Avail: {line.maxStock >= 999999 ? '∞' : line.maxStock}
                            </div>
                          </td>
                          <td>
                            <input
                              type="number"
                              min="0.001"
                              step="any"
                              max={line.maxStock >= 999999 ? undefined : line.maxStock}
                              className="wholesale-cell-input"
                              value={line.qty}
                              onChange={(e) => updateCartLine(line.itemId, { qty: parseFloat(e.target.value) || 0 })}
                            />
                          </td>
                          <td>
                            <input
                              type="number"
                              min="0"
                              step="0.01"
                              className="wholesale-cell-input"
                              value={line.rateRupees}
                              onChange={(e) => updateCartLine(line.itemId, { rateRupees: parseFloat(e.target.value) || 0 })}
                            />
                          </td>
                          <td>
                            <input
                              type="number"
                              min="0"
                              step="0.01"
                              className="wholesale-cell-input"
                              value={line.discountRupees}
                              onChange={(e) => updateCartLine(line.itemId, { discountRupees: parseFloat(e.target.value) || 0 })}
                            />
                          </td>
                          <td>
                            <select
                              className="wholesale-cell-input"
                              value={line.gstRateBp}
                              onChange={(e) => updateCartLine(line.itemId, { gstRateBp: Number(e.target.value) })}
                            >
                              {GST_OPTIONS.map((opt) => (
                                <option key={opt.bp} value={opt.bp}>
                                  {opt.label}
                                </option>
                              ))}
                              {!GST_OPTIONS.some((o) => o.bp === line.gstRateBp) && (
                                <option value={line.gstRateBp}>{(line.gstRateBp / 100).toFixed(1)}%</option>
                              )}
                            </select>
                          </td>
                          <td style={{ textAlign: 'right', fontWeight: 700, color: 'var(--ws-primary-hover)' }}>
                            ₹{lineTotal.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                          </td>
                          <td>
                            <button
                              type="button"
                              className="wholesale-icon-btn danger"
                              title="Remove item"
                              onClick={() => removeCartLine(line.itemId)}
                            >
                              <Trash2 size={14} />
                            </button>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>

        {/* RIGHT STICKY PANEL */}
        <div className="wholesale-summary-card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.85rem' }}>
            <strong style={{ fontSize: '0.96rem', color: 'var(--ws-primary-hover)', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <ShoppingCart size={16} /> B2B Invoice Summary
            </strong>
            <span className={`wholesale-pos-badge ${isInterstate ? 'inter' : 'intra'}`}>
              {isInterstate ? 'Inter-State (IGST)' : 'Intra-State (CGST + SGST)'}
            </span>
          </div>

          <div className="wholesale-summary-row">
            <span>Subtotal ({totals.totalQty} units)</span>
            <strong>₹{totals.subtotalRupees.toFixed(2)}</strong>
          </div>
          <div className="wholesale-summary-row">
            <span>Line Discounts</span>
            <strong>- ₹{totals.lineDiscountsRupees.toFixed(2)}</strong>
          </div>
          <div className="wholesale-summary-row" style={{ gap: '0.5rem' }}>
            <span>Bill Discount (₹)</span>
            <input
              type="number"
              min="0"
              step="0.01"
              className="wholesale-cell-input"
              style={{ width: '110px', textAlign: 'right' }}
              value={billDiscountRupees || ''}
              placeholder="0.00"
              onChange={(e) => setBillDiscountRupees(Math.max(0, parseFloat(e.target.value) || 0))}
            />
          </div>
          <div className="wholesale-summary-row">
            <span>Net Taxable Value</span>
            <strong>₹{totals.netTaxableRupees.toFixed(2)}</strong>
          </div>

          {!isInterstate ? (
            <>
              <div className="wholesale-summary-row">
                <span>CGST</span>
                <strong>₹{totals.cgstRupees.toFixed(2)}</strong>
              </div>
              <div className="wholesale-summary-row">
                <span>SGST</span>
                <strong>₹{totals.sgstRupees.toFixed(2)}</strong>
              </div>
            </>
          ) : (
            <div className="wholesale-summary-row">
              <span>IGST</span>
              <strong>₹{totals.igstRupees.toFixed(2)}</strong>
            </div>
          )}

          <div className="wholesale-summary-row">
            <span>Round-off</span>
            <strong>{totals.roundOffDiffRupees >= 0 ? '+' : ''}₹{totals.roundOffDiffRupees.toFixed(2)}</strong>
          </div>

          <div className="wholesale-grand-total">
            <span>Grand Total</span>
            <span>₹{totals.roundedTotalRupees.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</span>
          </div>

          {/* Payment Mode Pills */}
          <div style={{ fontSize: '0.77rem', fontWeight: 700, color: 'var(--ws-text-muted)', marginBottom: 6 }}>
            Payment Mode
          </div>
          <div className="wholesale-payment-modes">
            {[
              { id: 'cash' as const, label: 'CASH', icon: Banknote },
              { id: 'upi' as const, label: 'UPI', icon: QrCode },
              { id: 'cheque' as const, label: 'CHEQUE', icon: FileText },
              { id: 'credit' as const, label: 'CREDIT', icon: Clock },
            ].map((m) => {
              const Icon = m.icon;
              return (
                <button
                  key={m.id}
                  type="button"
                  className={`wholesale-mode-pill ${paymentMode === m.id ? 'active' : ''}`}
                  onClick={() => {
                    setPaymentMode(m.id);
                    if (m.id === 'credit') setPaidAmountRupees('0');
                  }}
                >
                  <Icon size={15} /> {m.label}
                </button>
              );
            })}
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.65rem', marginBottom: '1rem' }}>
            <div>
              <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 700, color: 'var(--ws-text-muted)', marginBottom: 4 }}>
                Paid Amount Now (₹) {paymentMode === 'credit' ? '(Full Credit)' : '(Leave blank for full)'}
              </label>
              <input
                type="number"
                min="0"
                step="0.01"
                className="wholesale-input"
                value={paidAmountRupees}
                disabled={paymentMode === 'credit'}
                placeholder={paymentMode === 'credit' ? '0.00' : totals.roundedTotalRupees.toFixed(2)}
                onChange={(e) => setPaidAmountRupees(e.target.value)}
              />
            </div>

            <div>
              <label style={{ display: 'block', fontSize: '0.78rem', fontWeight: 700, color: 'var(--ws-text-muted)', marginBottom: 4 }}>
                Reference / UTR / Cheque No.
              </label>
              <input
                type="text"
                className="wholesale-input"
                value={paymentReference}
                placeholder="e.g. UTR123456 / Chq #4412"
                onChange={(e) => setPaymentReference(e.target.value)}
              />
            </div>

            {balanceOnCredit > 0 && (
              <div className="wholesale-alert-warn">
                <span>Balance Due (Credit):</span>
                <strong>₹{balanceOnCredit.toFixed(2)}</strong>
              </div>
            )}

            {creditStatus?.isExceeded && (
              <div className="wholesale-alert-danger">
                <AlertTriangle size={16} style={{ flexShrink: 0, marginTop: 2 }} />
                <div>
                  <strong>Credit Limit Blocked:</strong> Available credit is {formatINR(creditStatus.availableMinor)}, but credit
                  balance requested is ₹{balanceOnCredit.toFixed(2)}. Increase paid amount to proceed.
                </div>
              </div>
            )}
          </div>

          <button
            type="button"
            className="btn-wholesale-submit"
            disabled={isSubmitting || cart.length === 0 || !selectedCustomer || Boolean(creditStatus?.isExceeded)}
            onClick={handleGenerateInvoice}
          >
            <FileCheck size={18} />
            {isSubmitting ? 'Generating Wholesale Invoice...' : 'Generate Wholesale Invoice'}
          </button>
        </div>
      </div>

      {/* BRANCH CATALOG PICKER MODAL */}
      {isProductPickerOpen && (
        <div className="wholesale-modal-overlay" onClick={() => setIsProductPickerOpen(false)}>
          <div className="wholesale-modal-box" style={{ width: 'min(760px, 100%)' }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.85rem' }}>
              <h3 style={{ margin: 0, fontSize: '1.05rem', color: 'var(--ws-primary-hover)' }}>
                Branch Product Catalog — {activeBranchObj?.name || 'Main'}
              </h3>
              <button type="button" className="wholesale-icon-btn" onClick={() => setIsProductPickerOpen(false)}>
                <X size={15} />
              </button>
            </div>

            <input
              type="text"
              className="wholesale-input"
              style={{ marginBottom: '0.75rem' }}
              placeholder="Search products by name, SKU, or barcode..."
              value={productSearch}
              onChange={(e) => setProductSearch(e.target.value)}
            />

            <div className="wholesale-table-wrap" style={{ maxHeight: '420px', overflowY: 'auto' }}>
              <table className="wholesale-data-table">
                <thead>
                  <tr>
                    <th>Product</th>
                    <th>HSN / GST</th>
                    <th>Live Stock</th>
                    <th>Wholesale Rate</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {isLoadingStock && effectiveCatalog.length === 0 ? (
                    <tr>
                      <td colSpan={5} style={{ textAlign: 'center', padding: '1.5rem' }}>
                        Loading branch stock...
                      </td>
                    </tr>
                  ) : (
                    filteredProducts.map((it) => {
                      const stock = getLiveStockForItem(it);
                      const rate =
                        it.wholesalePriceMinor !== undefined && it.wholesalePriceMinor !== null
                          ? it.wholesalePriceMinor
                          : it.priceMinor;
                      const outOfStock = it.trackStock !== false && stock <= 0;
                      return (
                        <tr key={it.id}>
                          <td>
                            <div style={{ fontWeight: 700 }}>{it.name}</div>
                            <div style={{ fontSize: '0.73rem', color: 'var(--ws-text-muted)' }}>
                              {it.sku || it.barcode || 'No SKU'}
                            </div>
                          </td>
                          <td>
                            {it.hsn || '—'} · {((it.taxRateBp || 0) / 100).toFixed(0)}%
                          </td>
                          <td style={{ fontWeight: 700, color: outOfStock ? 'var(--ws-danger)' : 'var(--ws-success)' }}>
                            {it.trackStock === false ? 'Unlimited' : `${stock} ${it.unit || 'pcs'}`}
                          </td>
                          <td style={{ fontWeight: 700 }}>{formatINR(rate)}</td>
                          <td style={{ textAlign: 'right' }}>
                            <button
                              type="button"
                              className="wholesale-pill-btn active"
                              disabled={outOfStock}
                              onClick={() => handleAddItem(it)}
                            >
                              + Add
                            </button>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* NEW WHOLESALE CUSTOMER MODAL */}
      {showAddCustomerModal && (
        <div className="wholesale-modal-overlay" onClick={() => setShowAddCustomerModal(false)}>
          <div className="wholesale-modal-box" style={{ width: 'min(540px, 100%)' }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem' }}>
              <h3 style={{ margin: 0, fontSize: '1.08rem', color: 'var(--ws-primary-hover)' }}>
                + New Wholesale B2B Buyer
              </h3>
              <button type="button" className="wholesale-icon-btn" onClick={() => setShowAddCustomerModal(false)}>
                <X size={15} />
              </button>
            </div>

            <form onSubmit={handleCreateCustomer} style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
              <div>
                <label style={{ fontSize: '0.78rem', fontWeight: 700 }}>Company / Business Name *</label>
                <input className="wholesale-input" required value={newName} onChange={(e) => setNewName(e.target.value)} />
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.65rem' }}>
                <div>
                  <label style={{ fontSize: '0.78rem', fontWeight: 700 }}>Contact Person</label>
                  <input className="wholesale-input" value={newContact} onChange={(e) => setNewContact(e.target.value)} />
                </div>
                <div>
                  <label style={{ fontSize: '0.78rem', fontWeight: 700 }}>Phone *</label>
                  <input className="wholesale-input" required value={newPhone} onChange={(e) => setNewPhone(e.target.value)} />
                </div>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.65rem' }}>
                <div>
                  <label style={{ fontSize: '0.78rem', fontWeight: 700 }}>Email</label>
                  <input type="email" className="wholesale-input" value={newEmail} onChange={(e) => setNewEmail(e.target.value)} />
                </div>
                <div>
                  <label style={{ fontSize: '0.78rem', fontWeight: 700 }}>15-Char GSTIN</label>
                  <input
                    className="wholesale-input"
                    maxLength={15}
                    placeholder="33AAACT1234A1Z8"
                    value={newGstin}
                    onChange={(e) => setNewGstin(e.target.value.toUpperCase())}
                  />
                </div>
              </div>
              <div>
                <label style={{ fontSize: '0.78rem', fontWeight: 700 }}>Credit Limit (₹)</label>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  className="wholesale-input"
                  placeholder="0 for unlimited"
                  value={newCreditLimit}
                  onChange={(e) => setNewCreditLimit(e.target.value)}
                />
              </div>
              <div>
                <label style={{ fontSize: '0.78rem', fontWeight: 700 }}>Billing Address</label>
                <textarea rows={2} className="wholesale-input" value={newBillingAddr} onChange={(e) => setNewBillingAddr(e.target.value)} />
              </div>
              <div>
                <label style={{ fontSize: '0.78rem', fontWeight: 700 }}>Shipping Address</label>
                <textarea rows={2} className="wholesale-input" value={newShippingAddr} onChange={(e) => setNewShippingAddr(e.target.value)} />
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem', marginTop: '0.4rem' }}>
                <button type="button" className="wholesale-icon-btn" onClick={() => setShowAddCustomerModal(false)}>
                  Cancel
                </button>
                <button type="submit" className="wholesale-pill-btn active" disabled={isSavingCustomer}>
                  {isSavingCustomer ? 'Saving...' : 'Save Wholesale Buyer'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* INVOICE SUCCESS MODAL (Print Thermal 80mm, Print A4, Download PDF, WhatsApp Share) */}
      {generatedInvoice && (
        <div className="wholesale-modal-overlay" onClick={() => setGeneratedInvoice(null)}>
          <div
            className="wholesale-modal-box"
            style={{ width: 'min(940px, 100%)', display: 'flex', flexDirection: 'column', gap: '0.85rem' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.75rem' }}>
              <div>
                <h3 style={{ margin: 0, fontSize: '1.15rem', color: 'var(--ws-success)', display: 'flex', alignItems: 'center', gap: 8 }}>
                  <CheckCircle2 size={20} /> Wholesale Tax Invoice {generatedInvoice.number} Generated
                </h3>
                <div style={{ fontSize: '0.82rem', color: 'var(--ws-text-muted)', marginTop: 2 }}>
                  Buyer: <strong>{generatedInvoice.customerName}</strong> · Grand Total:{' '}
                  <strong>{formatINR(generatedInvoice.totalMinor)}</strong>
                  {generatedInvoice.balanceMinor > 0 && ` · Balance Due: ${formatINR(generatedInvoice.balanceMinor)}`}
                </div>
              </div>

              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
                <button
                  type="button"
                  className="wholesale-icon-btn"
                  onClick={() => window.open(`/api/wholesale/invoices/${generatedInvoice.id}/print?paper=thermal80&autoprint=true`, '_blank')}
                >
                  <Printer size={14} /> Print Thermal 80mm
                </button>
                <button
                  type="button"
                  className="wholesale-pill-btn active"
                  onClick={() => window.open(`/api/wholesale/invoices/${generatedInvoice.id}/print?paper=wholesale_a4&autoprint=true`, '_blank')}
                >
                  <Printer size={14} /> Print A4
                </button>
                <button
                  type="button"
                  className="wholesale-icon-btn"
                  disabled={isDownloadingPdf}
                  onClick={() => handleDownloadPdf(generatedInvoice.id, generatedInvoice.number)}
                >
                  <Download size={14} /> {isDownloadingPdf ? 'Downloading...' : 'Download PDF'}
                </button>
                <button type="button" className="wholesale-icon-btn" onClick={() => setGeneratedInvoice(null)}>
                  <X size={14} /> Close
                </button>
              </div>
            </div>

            {/* WhatsApp Share Bar */}
            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                gap: '0.6rem',
                padding: '0.65rem 0.85rem',
                background: '#ecfdf5',
                border: '1px solid #a7f3d0',
                borderRadius: '10px',
              }}
            >
              <Share2 size={15} style={{ color: '#047857' }} />
              <strong style={{ fontSize: '0.82rem', color: '#047857' }}>WhatsApp Share:</strong>
              <input
                type="tel"
                className="wholesale-input"
                style={{ width: '170px', background: '#fff' }}
                placeholder="10-digit WhatsApp #"
                value={whatsappPhone}
                onChange={(e) => setWhatsappPhone(e.target.value)}
              />
              <button
                type="button"
                className="wholesale-pill-btn active"
                style={{ background: '#047857', borderColor: '#047857' }}
                disabled={isSendingWhatsapp}
                onClick={handleWhatsappShare}
              >
                {isSendingWhatsapp ? 'Opening...' : 'Send via WhatsApp'}
              </button>
            </div>

            {/* Live A4 Invoice Preview */}
            <div style={{ height: '500px', border: '1px solid var(--ws-border)', borderRadius: '10px', overflow: 'hidden' }}>
              <iframe
                src={`/api/wholesale/invoices/${generatedInvoice.id}/print?paper=wholesale_a4`}
                title={`Wholesale Invoice ${generatedInvoice.number}`}
                style={{ width: '100%', height: '100%', border: 'none' }}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
