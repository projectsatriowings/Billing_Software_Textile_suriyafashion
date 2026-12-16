import { requireUser } from '../auth.ts';
import { audit } from '../audit.ts';
import { resolveBranchScope } from '../branchScope.ts';
import { j, type DB } from '../db/index.ts';
import { bad, forbidden, notFound, FileResponse, HtmlResponse, V, type Router } from '../http.ts';
import { newId } from '../security.ts';
import { requireModule } from './moduleManagement.ts';
import { invalidateTodayDashboardCache } from './dashboard.ts';
import { generateInvoicePdf } from '../services/invoicePdfGenerator.ts';
import { getItemBranchStockMilli, resolveCanonicalBranch, syncItemStockStatus } from '../services/stockStatus.ts';
import { renderBillDoc, type PrintableBill } from '../../../shared/bill.ts';
import { qrSvg, upiUri } from '../../../shared/qr.ts';
import { stateName } from '../../../shared/states.ts';
import { DEFAULT_CONFIG } from '../../../shared/types.ts';
import { normalizePhone } from '../../../shared/whatsapp.ts';

function toKolkataYMD(date: Date = new Date()): string {
  return date.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

function assertNonCashier(ctx: any) {
  if (ctx.user?.role === 'cashier') {
    throw forbidden('Cashiers cannot access Wholesale B2B module.');
  }
}

export interface WholesaleInvoiceLineInput {
  itemId: string;
  name?: string;
  hsn?: string;
  unit?: string;
  qtyMilli: number;
  priceMinor: number;
  discountMinor: number;
  taxRateBp: number;
}

export interface PostWholesaleInvoiceInput {
  tenantId: string;
  branchId: string;
  userId: string;
  wholesaleCustomerId: string;
  intra?: boolean;
  applyGst?: boolean;
  billDiscountMinor: number;
  lines: WholesaleInvoiceLineInput[];
  paidMinor: number;
  paymentMethod: 'cash' | 'upi' | 'cheque' | 'credit' | 'bank';
  reference?: string;
  shippingAddress?: string;
  paymentTerms?: string;
  bdate?: string;
}

export async function postWholesaleInvoiceTx(db: DB, input: PostWholesaleInvoiceInput) {
  if (!input.lines || input.lines.length === 0) {
    throw bad('At least one product line is required to create a wholesale invoice.', 'EMPTY_CART');
  }

  return db.tx(async (q) => {
    const shop = await q.one<any>('SELECT * FROM tenants WHERE id = ?', [input.tenantId]);
    if (!shop) throw notFound('Tenant');

    // Resolve canonical branch
    let targetBranchId = input.branchId;
    if (!targetBranchId) {
      const fallback = await q.one<{ id: string }>(
        "SELECT id FROM branches WHERE tenant_id = ? AND deleted_at IS NULL ORDER BY (code = 'MAIN') DESC, created_at ASC LIMIT 1",
        [input.tenantId],
      );
      if (!fallback) throw bad('No active branch found for wholesale billing.', 'BRANCH_REQUIRED');
      targetBranchId = fallback.id;
    }
    const { branchId, branchCode } = await resolveCanonicalBranch(q, input.tenantId, targetBranchId);
    const location = branchCode || 'MAIN';

    // Lock wholesale customer & compute current unpaid dues atomically
    const cust = await q.one<any>(
      `SELECT wc.*,
              COALESCE(
                (SELECT SUM(wi.balance_minor) FROM wholesale_invoices wi
                 WHERE wi.wholesale_customer_id = wc.id AND wi.tenant_id = wc.tenant_id
                   AND wi.status = 'posted' AND wi.kind = 'sale'),
                0
              )::bigint AS dues
       FROM wholesale_customers wc
       WHERE wc.id = ? AND wc.tenant_id = ?
       FOR UPDATE`,
      [input.wholesaleCustomerId, input.tenantId],
    );
    if (!cust) throw notFound('Wholesale customer');

    const rawShopProfiles = shop.invoiceProfiles ?? shop.invoice_profiles;
    const shopProfiles = typeof rawShopProfiles === 'string' ? JSON.parse(rawShopProfiles) : (rawShopProfiles || {});
    const wholesaleProfile = shopProfiles?.wholesale || {};

    const shopGstin = String(wholesaleProfile?.gstin || shop.gstin || '').trim().toUpperCase();
    const shopState = shopGstin.length >= 2
      ? shopGstin.slice(0, 2)
      : String(wholesaleProfile?.stateCode || shop.stateCode || shop.state_code || '33').padStart(2, '0');
    const custGstin = cust.gstin ? String(cust.gstin).trim().toUpperCase() : null;
    const custStateRaw = custGstin && custGstin.length >= 2
      ? custGstin.slice(0, 2)
      : (cust.stateCode ?? cust.state_code ?? null);
    const custState = custStateRaw ? String(custStateRaw).padStart(2, '0') : null;
    const computedIntra = !(custState && custState !== shopState);
    const isIntra = input.intra !== undefined ? Boolean(input.intra) : computedIntra;
    const applyGst = input.applyGst !== false;
    const bdate = input.bdate || toKolkataYMD();

    // Aggregate requested qty per itemId for strict atomic branch stock verification
    const requestedByItem = new Map<string, number>();
    for (const line of input.lines) {
      if (!line.itemId) throw bad('Each wholesale line must reference a valid itemId.', 'INVALID_ITEM');
      if (!Number.isInteger(line.qtyMilli) || line.qtyMilli <= 0) {
        throw bad('Line quantity must be greater than zero.', 'INVALID_QTY');
      }
      if (!Number.isInteger(line.priceMinor) || line.priceMinor < 0) {
        throw bad('Line rate cannot be negative.', 'INVALID_PRICE');
      }
      if (!Number.isInteger(line.discountMinor) || line.discountMinor < 0) {
        throw bad('Line discount cannot be negative.', 'INVALID_DISCOUNT');
      }
      requestedByItem.set(line.itemId, (requestedByItem.get(line.itemId) || 0) + line.qtyMilli);
    }

    // Lock items FOR UPDATE and validate live branch stock
    const lockedItems = new Map<string, any>();
    for (const [itemId, totalReqMilli] of requestedByItem.entries()) {
      const itemRow = await q.one<any>(
        'SELECT id, name, sku, hsn, unit, cost_minor, tax_rate_bp, track_stock FROM items WHERE id = ? AND tenant_id = ? FOR UPDATE',
        [itemId, input.tenantId],
      );
      if (!itemRow) throw notFound(`Item (${itemId})`);
      lockedItems.set(itemId, itemRow);

      const trackStock = itemRow.trackStock !== false && itemRow.track_stock !== false;
      if (trackStock) {
        const stockMilli = await getItemBranchStockMilli(q, input.tenantId, itemId, branchId, location);
        if (stockMilli < BigInt(totalReqMilli)) {
          const availUnits = Math.max(0, Number(stockMilli) / 1000);
          throw bad(
            `Insufficient stock in branch ${location} for "${itemRow.name}". Available: ${availUnits}, Requested: ${totalReqMilli / 1000}.`,
            'INSUFFICIENT_STOCK',
            { itemId, itemName: itemRow.name, availableMilli: Number(stockMilli), requestedMilli: totalReqMilli },
          );
        }
      }
    }

    // Compute exact integer arithmetic totals
    let subtotalMinor = 0;
    let lineDiscountMinorSum = 0;
    let taxableSumMinor = 0;
    let cgstTotalMinor = 0;
    let sgstTotalMinor = 0;
    let igstTotalMinor = 0;

    const preparedLines: Array<{
      id: string;
      pos: number;
      itemId: string;
      name: string;
      sku: string | null;
      hsn: string | null;
      unit: string | null;
      qtyMilli: number;
      costMinor: number;
      priceMinor: number;
      discountMinor: number;
      taxRateBp: number;
      taxableMinor: number;
      cgstMinor: number;
      sgstMinor: number;
      igstMinor: number;
      totalMinor: number;
      profitMinor: number;
      trackStock: boolean;
    }> = [];

    for (let i = 0; i < input.lines.length; i++) {
      const line = input.lines[i];
      const itemRow = lockedItems.get(line.itemId)!;
      const grossMinor = Math.round((line.qtyMilli * line.priceMinor) / 1000);
      const lineDisc = Math.min(grossMinor, Math.max(0, line.discountMinor));
      const lineTaxableMinor = Math.max(0, grossMinor - lineDisc);
      const effectiveTaxBp = applyGst ? Math.max(0, Math.round(line.taxRateBp ?? Number(itemRow.taxRateBp ?? itemRow.tax_rate_bp ?? 0))) : 0;

      let cgstMinor = 0;
      let sgstMinor = 0;
      let igstMinor = 0;
      if (effectiveTaxBp > 0) {
        if (isIntra) {
          const halfBp = Math.floor(effectiveTaxBp / 2);
          cgstMinor = Math.round((lineTaxableMinor * halfBp) / 10000);
          sgstMinor = Math.round((lineTaxableMinor * (effectiveTaxBp - halfBp)) / 10000);
        } else {
          igstMinor = Math.round((lineTaxableMinor * effectiveTaxBp) / 10000);
        }
      }

      const lineTotalMinor = lineTaxableMinor + cgstMinor + sgstMinor + igstMinor;
      const unitCostMinor = Number(itemRow.costMinor ?? itemRow.cost_minor ?? 0);
      const lineCogsMinor = Math.round((line.qtyMilli * unitCostMinor) / 1000);
      const profitMinor = lineTaxableMinor - lineCogsMinor;

      subtotalMinor += grossMinor;
      lineDiscountMinorSum += lineDisc;
      taxableSumMinor += lineTaxableMinor;
      cgstTotalMinor += cgstMinor;
      sgstTotalMinor += sgstMinor;
      igstTotalMinor += igstMinor;

      preparedLines.push({
        id: newId('wil'),
        pos: i + 1,
        itemId: line.itemId,
        name: (line.name || itemRow.name || '').trim(),
        sku: itemRow.sku || null,
        hsn: (line.hsn ?? itemRow.hsn ?? null) || null,
        unit: (line.unit ?? itemRow.unit ?? 'pcs') || 'pcs',
        qtyMilli: line.qtyMilli,
        costMinor: unitCostMinor,
        priceMinor: line.priceMinor,
        discountMinor: lineDisc,
        taxRateBp: effectiveTaxBp,
        taxableMinor: lineTaxableMinor,
        cgstMinor,
        sgstMinor,
        igstMinor,
        totalMinor: lineTotalMinor,
        profitMinor,
        trackStock: itemRow.trackStock !== false && itemRow.track_stock !== false,
      });
    }

    const billDiscountMinor = Math.min(taxableSumMinor, Math.max(0, Math.round(input.billDiscountMinor || 0)));
    const netTaxableMinor = Math.max(0, taxableSumMinor - billDiscountMinor);
    const totalDiscountMinor = lineDiscountMinorSum + billDiscountMinor;
    const rawTotalMinor = netTaxableMinor + cgstTotalMinor + sgstTotalMinor + igstTotalMinor;
    const totalMinor = Math.round(rawTotalMinor / 100) * 100;
    const roundOffMinor = totalMinor - rawTotalMinor;

    const paidMinor = input.paymentMethod === 'credit'
      ? 0
      : Math.min(totalMinor, Math.max(0, Math.round(input.paidMinor || 0)));
    const balanceMinor = Math.max(0, totalMinor - paidMinor);

    // Credit Limit Enforcement
    const creditLimitMinor = Number(cust.creditLimitMinor ?? cust.credit_limit_minor ?? 0);
    const duesMinor = Number(cust.dues ?? 0);
    const availableCreditMinor = Math.max(0, creditLimitMinor - duesMinor);
    if (creditLimitMinor > 0 && balanceMinor > availableCreditMinor) {
      throw bad(
        `Credit limit exceeded for "${cust.name}". Available credit: ₹${(availableCreditMinor / 100).toFixed(2)}, requested credit balance: ₹${(balanceMinor / 100).toFixed(2)}.`,
        'CREDIT_LIMIT_EXCEEDED',
        { creditLimitMinor, duesMinor, availableCreditMinor, requestedBalanceMinor: balanceMinor },
      );
    }

    // Generate sequential WH-1001 via atomic number_series
    const prefix = String(wholesaleProfile?.invoicePrefix || 'WH').trim().toUpperCase() || 'WH';
    let assignedNumber = '';
    while (true) {
      const seriesRow = await q.one<{ assignedNo?: number; assigned_no?: number }>(
        `INSERT INTO number_series (tenant_id, branch_id, series, next_no)
         VALUES (?, ?, ?, 2)
         ON CONFLICT (tenant_id, branch_id, series) DO UPDATE SET next_no = number_series.next_no + 1
         RETURNING (next_no - 1) AS assigned_no`,
        [input.tenantId, branchId, prefix],
      );
      const seqNo = Number(seriesRow?.assignedNo ?? seriesRow?.assigned_no ?? 1);
      const candidate = `${prefix}-${1000 + seqNo}`;
      const collisionWh = await q.one('SELECT id FROM wholesale_invoices WHERE tenant_id = ? AND number = ? LIMIT 1', [input.tenantId, candidate]);
      const collisionInv = collisionWh ? collisionWh : await q.one('SELECT id FROM invoices WHERE tenant_id = ? AND number = ? LIMIT 1', [input.tenantId, candidate]);
      if (!collisionWh && !collisionInv) {
        assignedNumber = candidate;
        break;
      }
    }

    const invoiceId = newId('winv');
    const shareToken = newId('wtok');
    const paymentStatus = balanceMinor === 0 ? 'paid' : (paidMinor > 0 ? 'partial' : 'unpaid');
    const billingAddress = cust.billingAddress ?? cust.billing_address ?? null;
    const shippingAddress = (input.shippingAddress ?? '').trim() || (cust.shippingAddress ?? cust.shipping_address ?? billingAddress);
    const contactPerson = cust.contactPerson ?? cust.contact_person ?? null;
    const paymentTerms = input.paymentTerms || (balanceMinor > 0 ? '30 Days Credit' : 'Due on Receipt');
    const placeState = custState || shopState;

    const customMeta = {
      invoiceType: 'wholesale',
      paymentTerms,
      billingAddress,
      shippingAddress,
      contactPerson,
      customerGstin: custGstin,
      customerStateCode: custState,
      customerState: custState ? stateName(custState) : null,
    };

    await q.exec(
      `INSERT INTO wholesale_invoices (
        id, tenant_id, branch_id, number, kind, status, bdate, wholesale_customer_id,
        customer_name, customer_phone, customer_gstin, customer_state_code,
        billing_address, shipping_address, contact_person, place_state, intra, apply_gst,
        subtotal_minor, line_discount_minor, bill_discount_minor, discount_minor,
        taxable_minor, cgst_minor, sgst_minor, igst_minor, round_off_minor,
        total_minor, paid_minor, balance_minor, payment_status, payment_terms,
        share_token, profile_snapshot, custom, created_by, created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, 'sale', 'posted', ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?::jsonb, ?::jsonb, ?, now(), now()
      )`,
      [
        invoiceId,
        input.tenantId,
        branchId,
        assignedNumber,
        bdate,
        cust.id,
        cust.name,
        cust.phone ?? null,
        custGstin,
        custState,
        billingAddress,
        shippingAddress,
        contactPerson,
        placeState,
        isIntra,
        applyGst,
        subtotalMinor,
        lineDiscountMinorSum,
        billDiscountMinor,
        totalDiscountMinor,
        netTaxableMinor,
        cgstTotalMinor,
        sgstTotalMinor,
        igstTotalMinor,
        roundOffMinor,
        totalMinor,
        paidMinor,
        balanceMinor,
        paymentStatus,
        paymentTerms,
        shareToken,
        j(wholesaleProfile),
        j(customMeta),
        input.userId,
      ],
    );

    // Insert lines and deduct branch stock via stock_moves
    const billedItemIds: string[] = [];
    for (const pl of preparedLines) {
      await q.exec(
        `INSERT INTO wholesale_invoice_lines (
          id, tenant_id, wholesale_invoice_id, pos, item_id, name, sku, hsn, unit,
          qty_milli, cost_minor, price_minor, discount_minor, tax_rate_bp,
          taxable_minor, cgst_minor, sgst_minor, igst_minor, total_minor, profit_minor
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          pl.id,
          input.tenantId,
          invoiceId,
          pl.pos,
          pl.itemId,
          pl.name,
          pl.sku,
          pl.hsn,
          pl.unit,
          pl.qtyMilli,
          pl.costMinor,
          pl.priceMinor,
          pl.discountMinor,
          pl.taxRateBp,
          pl.taxableMinor,
          pl.cgstMinor,
          pl.sgstMinor,
          pl.igstMinor,
          pl.totalMinor,
          pl.profitMinor,
        ],
      );

      if (pl.trackStock) {
        await q.exec(
          `INSERT INTO stock_moves (id, tenant_id, branch_id, item_id, location, qty_milli, kind, ref_type, ref_id, ref_line_id, user_id, bdate, notes)
           VALUES (?, ?, ?, ?, ?, ?, 'sale', 'wholesale_invoice', ?, ?, ?, ?, ?)`,
          [
            newId('sm'),
            input.tenantId,
            branchId,
            pl.itemId,
            location,
            -pl.qtyMilli,
            invoiceId,
            pl.id,
            input.userId,
            bdate,
            `Wholesale Invoice ${assignedNumber}`,
          ],
        );
        billedItemIds.push(pl.itemId);
      }
    }

    if (billedItemIds.length > 0) {
      await syncItemStockStatus(q, input.tenantId, billedItemIds, branchId);
    }

    // Insert initial payment receipt if paidMinor > 0
    const createdPayments: any[] = [];
    if (paidMinor > 0) {
      const method = input.paymentMethod === 'credit' ? 'cash' : input.paymentMethod;
      const payId = newId('wpay');
      await q.exec(
        `INSERT INTO wholesale_payments (
          id, tenant_id, branch_id, wholesale_invoice_id, wholesale_customer_id,
          kind, method, amount_minor, reference, bdate, status, created_by, created_at
        ) VALUES (?, ?, ?, ?, ?, 'receipt', ?, ?, ?, ?, 'posted', ?, now())`,
        [
          payId,
          input.tenantId,
          branchId,
          invoiceId,
          cust.id,
          method,
          paidMinor,
          input.reference?.trim() || null,
          bdate,
          input.userId,
        ],
      );
      createdPayments.push({
        id: payId,
        kind: 'receipt',
        method,
        amountMinor: paidMinor,
        reference: input.reference?.trim() || null,
        bdate,
      });
    }

    invalidateTodayDashboardCache(input.tenantId);

    const invoice = await q.one('SELECT * FROM wholesale_invoices WHERE id = ?', [invoiceId]);
    return {
      invoice,
      lines: preparedLines,
      payments: createdPayments,
      shareToken,
      totalMinor,
      balanceMinor,
    };
  });
}

function mapWholesaleInvoiceRow(r: any) {
  const customObj = typeof r.custom === 'string' ? JSON.parse(r.custom || '{}') : (r.custom || {});
  return {
    id: r.id,
    tenantId: r.tenantId ?? r.tenant_id,
    branchId: r.branchId ?? r.branch_id ?? null,
    branchName: r.branchName ?? r.branch_name ?? null,
    number: r.number,
    kind: r.kind || 'sale',
    status: r.status || 'posted',
    bdate: r.bdate,
    wholesaleCustomerId: r.wholesaleCustomerId ?? r.wholesale_customer_id ?? null,
    customerName: r.customerName ?? r.customer_name ?? 'Wholesale Buyer',
    customerPhone: r.customerPhone ?? r.customer_phone ?? null,
    customerGstin: r.customerGstin ?? r.customer_gstin ?? null,
    customerStateCode: r.customerStateCode ?? r.customer_state_code ?? null,
    billingAddress: r.billingAddress ?? r.billing_address ?? null,
    shippingAddress: r.shippingAddress ?? r.shipping_address ?? null,
    contactPerson: r.contactPerson ?? r.contact_person ?? null,
    placeState: r.placeState ?? r.place_state ?? null,
    intra: Boolean(r.intra !== false),
    applyGst: Boolean(r.applyGst ?? r.apply_gst ?? true),
    subtotalMinor: Number(r.subtotalMinor ?? r.subtotal_minor ?? 0),
    lineDiscountMinor: Number(r.lineDiscountMinor ?? r.line_discount_minor ?? 0),
    billDiscountMinor: Number(r.billDiscountMinor ?? r.bill_discount_minor ?? 0),
    discountMinor: Number(r.discountMinor ?? r.discount_minor ?? 0),
    taxableMinor: Number(r.taxableMinor ?? r.taxable_minor ?? 0),
    cgstMinor: Number(r.cgstMinor ?? r.cgst_minor ?? 0),
    sgstMinor: Number(r.sgstMinor ?? r.sgst_minor ?? 0),
    igstMinor: Number(r.igstMinor ?? r.igst_minor ?? 0),
    roundOffMinor: Number(r.roundOffMinor ?? r.round_off_minor ?? 0),
    totalMinor: Number(r.totalMinor ?? r.total_minor ?? 0),
    paidMinor: Number(r.paidMinor ?? r.paid_minor ?? 0),
    balanceMinor: Number(r.balanceMinor ?? r.balance_minor ?? 0),
    paymentStatus: r.paymentStatus ?? r.payment_status ?? 'unpaid',
    paymentTerms: r.paymentTerms ?? r.payment_terms ?? null,
    linkedWholesaleInvoiceId: r.linkedWholesaleInvoiceId ?? r.linked_wholesale_invoice_id ?? null,
    shareToken: r.shareToken ?? r.share_token ?? null,
    custom: customObj,
    createdAt: r.createdAt ?? r.created_at,
    updatedAt: r.updatedAt ?? r.updated_at,
  };
}

export async function loadPrintableWholesaleInvoice(db: DB, invoiceId: string, queryPaper?: string) {
  const inv = await db.one<any>('SELECT * FROM wholesale_invoices WHERE id = ?', [invoiceId]);
  if (!inv) throw notFound('Wholesale invoice');

  const shop = await db.one<any>('SELECT * FROM tenants WHERE id = ?', [inv.tenantId ?? inv.tenant_id]);
  if (!shop) throw notFound('Shop');

  const lines = await db.query<any>(
    `SELECT wil.*, it.custom AS item_custom
     FROM wholesale_invoice_lines wil
     LEFT JOIN items it ON it.id = wil.item_id
     WHERE wil.wholesale_invoice_id = ?
     ORDER BY wil.pos ASC`,
    [inv.id],
  );
  const payments = await db.query<any>(
    'SELECT * FROM wholesale_payments WHERE wholesale_invoice_id = ? ORDER BY created_at ASC',
    [inv.id],
  );

  const wcId = inv.wholesaleCustomerId ?? inv.wholesale_customer_id;
  const wcRow = wcId
    ? await db.one<any>(
        'SELECT name, company_name, phone, email, gstin, state_code, billing_address, shipping_address, contact_person FROM wholesale_customers WHERE id = ?',
        [wcId],
      )
    : null;

  const customObj = typeof inv.custom === 'string' ? JSON.parse(inv.custom || '{}') : (inv.custom || {});
  const profileSnapshot = typeof inv.profileSnapshot === 'string'
    ? JSON.parse(inv.profileSnapshot)
    : (inv.profileSnapshot ?? (typeof inv.profile_snapshot === 'string' ? JSON.parse(inv.profile_snapshot) : (inv.profile_snapshot || null)));
  const shopProfiles = typeof shop.invoiceProfiles === 'string'
    ? JSON.parse(shop.invoiceProfiles)
    : (shop.invoiceProfiles ?? (typeof shop.invoice_profiles === 'string' ? JSON.parse(shop.invoice_profiles) : (shop.invoice_profiles || {})));
  const wholesaleProfile = profileSnapshot || shopProfiles?.wholesale || {};

  const requestedPaper = (queryPaper === 'thermal80' || queryPaper === 'thermal58') ? queryPaper : 'wholesale_a4';

  const finalCustName = (wcRow?.company_name || wcRow?.companyName || wcRow?.name || inv.customerName || inv.customer_name || '').trim();
  const finalCustPhone = (wcRow?.phone || inv.customerPhone || inv.customer_phone || '').trim();
  const finalCustGstin = (wcRow?.gstin || inv.customerGstin || inv.customer_gstin || '').trim().toUpperCase();
  const finalCustAddress = (inv.billingAddress || inv.billing_address || wcRow?.billing_address || wcRow?.billingAddress || '').trim();
  const finalCustShipping = (inv.shippingAddress || inv.shipping_address || wcRow?.shipping_address || wcRow?.shippingAddress || finalCustAddress).trim();
  const finalContactPerson = (inv.contactPerson || inv.contact_person || wcRow?.contact_person || wcRow?.contactPerson || '').trim();
  const finalStateCode = (inv.customerStateCode || inv.customer_state_code || wcRow?.state_code || (finalCustGstin.length >= 2 ? finalCustGstin.slice(0, 2) : '') || inv.placeState || inv.place_state || '').trim();
  const finalStateName = finalStateCode ? stateName(finalStateCode) : (customObj?.customerState || '');

  const wholesaleDisplayName = (
    wholesaleProfile?.displayName ||
    shop.wholesaleBusinessName ||
    shop.wholesale_business_name ||
    ''
  ).trim();
  const wholesaleLegalName = (wholesaleProfile?.legalName || '').trim();

  const wholesaleMeta = {
    invoiceType: 'wholesale' as const,
    displayName: wholesaleDisplayName || wholesaleLegalName || shop.name,
    legalName: wholesaleLegalName || null,
    logoUrl: wholesaleProfile?.logoUrl || null,
    phone: wholesaleProfile?.phone || shop.phone || null,
    email: wholesaleProfile?.email || null,
    gstin: wholesaleProfile?.gstin || shop.gstin || null,
    address: wholesaleProfile?.address || shop.address || null,
    paymentTerms: inv.paymentTerms || inv.payment_terms || customObj?.paymentTerms || 'Due on Receipt',
    billingAddress: finalCustAddress || null,
    shippingAddress: finalCustShipping || null,
    contactPerson: finalContactPerson || null,
    customerState: finalStateName || null,
    customerStateCode: finalStateCode || null,
    terms: wholesaleProfile?.terms || null,
    jurisdiction: wholesaleProfile?.jurisdiction || null,
  };

  const createdAt = inv.createdAt ?? inv.created_at ?? inv.bdate;
  const printable: PrintableBill = {
    number: inv.number,
    kind: (inv.kind === 'credit_note' ? 'credit_note' : 'sale'),
    invoiceType: 'wholesale',
    status: inv.status,
    dateText: new Date(createdAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }),
    shop: {
      name: wholesaleDisplayName || wholesaleLegalName || shop.name,
      address: wholesaleProfile?.address || shop.address,
      phone: wholesaleProfile?.phone || shop.phone,
      gstin: wholesaleProfile?.gstin || shop.gstin,
      upiId: shop.upiId ?? shop.upi_id,
      logoUrl: wholesaleProfile?.logoUrl || shop.logoUrl || shop.logo_url || null,
    },
    customer: finalCustName ? {
      name: finalCustName,
      phone: finalCustPhone || null,
      gstin: finalCustGstin || null,
      address: finalCustAddress || null,
      shippingAddress: finalCustShipping || null,
      contactPerson: finalContactPerson || null,
      stateCode: finalStateCode || null,
      stateName: finalStateName || null,
    } : null,
    lines: lines.map((l: any) => {
      const priceMinor = Number(l.priceMinor ?? l.price_minor ?? 0);
      const discountMinor = Number(l.discountMinor ?? l.discount_minor ?? 0);
      const qtyMilli = Number(l.qtyMilli ?? l.qty_milli ?? 0);
      return {
        name: l.name,
        hsn: l.hsn,
        unit: l.unit,
        qtyMilli,
        priceMinor,
        mrpMinor: priceMinor,
        discountMinor,
        taxRateBp: Number(l.taxRateBp ?? l.tax_rate_bp ?? 0),
        taxableMinor: Number(l.taxableMinor ?? l.taxable_minor ?? 0),
        cgstMinor: Number(l.cgstMinor ?? l.cgst_minor ?? 0),
        sgstMinor: Number(l.sgstMinor ?? l.sgst_minor ?? 0),
        igstMinor: Number(l.igstMinor ?? l.igst_minor ?? 0),
        totalMinor: Number(l.totalMinor ?? l.total_minor ?? 0),
      };
    }),
    totals: {
      subtotalMinor: Number(inv.subtotalMinor ?? inv.subtotal_minor ?? 0),
      discountMinor: Number(inv.discountMinor ?? inv.discount_minor ?? 0),
      taxableMinor: Number(inv.taxableMinor ?? inv.taxable_minor ?? 0),
      cgstMinor: Number(inv.cgstMinor ?? inv.cgst_minor ?? 0),
      sgstMinor: Number(inv.sgstMinor ?? inv.sgst_minor ?? 0),
      igstMinor: Number(inv.igstMinor ?? inv.igst_minor ?? 0),
      roundOffMinor: Number(inv.roundOffMinor ?? inv.round_off_minor ?? 0),
      totalMinor: Number(inv.totalMinor ?? inv.total_minor ?? 0),
      paidMinor: Number(inv.paidMinor ?? inv.paid_minor ?? 0),
      balanceMinor: Number(inv.balanceMinor ?? inv.balance_minor ?? 0),
    },
    payments: payments.map((p: any) => ({
      method: p.method,
      amountMinor: Number(p.amountMinor ?? p.amount_minor ?? 0),
    })),
    tender: null,
    customFields: [
      ...(finalContactPerson ? [{ label: 'Attn', value: finalContactPerson }] : []),
    ],
    intra: Boolean(inv.intra !== false),
    placeState: inv.placeState ?? inv.place_state ?? null,
    wholesale: wholesaleMeta,
  };

  return { printable, paper: requestedPaper, shop, inv };
}

export function registerWholesale(r: Router) {
  // 1. POST /api/wholesale/invoices — Atomic B2B Wholesale Invoice Creation
  r.post('/api/wholesale/invoices', requireUser, requireModule('wholesale.billing'), async (ctx) => {
    assertNonCashier(ctx);
    const tenantId = ctx.user!.tenantId;
    const scope = await resolveBranchScope(ctx);
    const b = ctx.body || {};

    const wholesaleCustomerId = V.str(b.wholesaleCustomerId ?? b.customerId, 'Wholesale customer', { required: true });
    const branchId = String(b.branchId || scope.branchId || '').trim();
    const billDiscountMinor = Math.max(0, Math.round(Number(b.billDiscountMinor ?? 0)));
    const paidMinor = Math.max(0, Math.round(Number(b.paidMinor ?? 0)));
    const paymentMethod = V.oneOf(
      String(b.paymentMethod || 'cash').toLowerCase(),
      'Payment method',
      ['cash', 'upi', 'cheque', 'credit', 'bank'] as const,
      'cash',
    );
    const reference = b.reference ? String(b.reference).trim().slice(0, 120) : undefined;
    const shippingAddress = b.shippingAddress ? String(b.shippingAddress).trim().slice(0, 500) : undefined;
    const paymentTerms = b.paymentTerms ? String(b.paymentTerms).trim().slice(0, 80) : undefined;
    const applyGst = b.applyGst !== false;
    const intra = b.intra !== undefined ? Boolean(b.intra) : undefined;

    if (!Array.isArray(b.lines) || b.lines.length === 0) {
      throw bad('Order cart cannot be empty.', 'EMPTY_CART');
    }

    const lines: WholesaleInvoiceLineInput[] = b.lines.map((l: any) => ({
      itemId: String(l.itemId || '').trim(),
      name: l.name ? String(l.name).trim() : undefined,
      hsn: l.hsn ? String(l.hsn).trim() : undefined,
      unit: l.unit ? String(l.unit).trim() : undefined,
      qtyMilli: Math.round(Number(l.qtyMilli ?? 0)),
      priceMinor: Math.round(Number(l.priceMinor ?? 0)),
      discountMinor: Math.max(0, Math.round(Number(l.discountMinor ?? 0))),
      taxRateBp: Math.max(0, Math.round(Number(l.taxRateBp ?? 0))),
    }));

    const result = await postWholesaleInvoiceTx(ctx.db, {
      tenantId,
      branchId,
      userId: ctx.user!.id,
      wholesaleCustomerId,
      intra,
      applyGst,
      billDiscountMinor,
      lines,
      paidMinor,
      paymentMethod,
      reference,
      shippingAddress,
      paymentTerms,
      bdate: b.bdate ? String(b.bdate) : undefined,
    });

    await audit(ctx.db, ctx, {
      action: 'wholesale_invoice.create',
      entity: 'wholesale_invoice',
      entityId: result.invoice.id,
      detail: {
        number: result.invoice.number,
        wholesaleCustomerId,
        totalMinor: result.totalMinor,
        paidMinor: result.invoice.paidMinor ?? result.invoice.paid_minor,
        balanceMinor: result.balanceMinor,
      },
    });

    return {
      invoice: mapWholesaleInvoiceRow(result.invoice),
      lines: result.lines,
      payments: result.payments,
      shareToken: result.shareToken,
    };
  });

  // 2. GET /api/wholesale/invoices — Invoices & Khata Ledger list + 4 KPI cards
  r.get('/api/wholesale/invoices', requireUser, requireModule('wholesale.invoices'), async (ctx) => {
    assertNonCashier(ctx);
    const tenantId = ctx.user!.tenantId;
    const scope = await resolveBranchScope(ctx);

    const from = typeof ctx.query.from === 'string' ? ctx.query.from.trim() : '';
    const to = typeof ctx.query.to === 'string' ? ctx.query.to.trim() : '';
    const statusFilter = typeof ctx.query.status === 'string' ? ctx.query.status.trim().toLowerCase() : 'all';
    const search = typeof ctx.query.search === 'string' ? ctx.query.search.trim().toLowerCase() : '';
    const customerId = typeof ctx.query.customerId === 'string' ? ctx.query.customerId.trim() : '';

    const whereParts: string[] = ['wi.tenant_id = ?'];
    const params: unknown[] = [tenantId];

    if (!scope.isSuperAdminAll && scope.branchId) {
      whereParts.push('wi.branch_id = ?');
      params.push(scope.branchId);
    }
    if (from) {
      whereParts.push('wi.bdate >= ?');
      params.push(from);
    }
    if (to) {
      whereParts.push('wi.bdate <= ?');
      params.push(to);
    }
    if (customerId) {
      whereParts.push('wi.wholesale_customer_id = ?');
      params.push(customerId);
    }

    // KPI summary across date + branch scope (before status pill narrowing so KPI cards stay informative)
    const kpiWhere = whereParts.join(' AND ');
    const kpiRow = await ctx.db.one<any>(
      `SELECT
         COALESCE(SUM(CASE WHEN wi.status = 'posted' AND wi.kind = 'sale' THEN wi.total_minor ELSE 0 END), 0)::bigint AS posted_billed_minor,
         COALESCE(SUM(CASE WHEN wi.status = 'posted' AND wi.kind = 'sale' THEN wi.paid_minor ELSE 0 END), 0)::bigint AS collected_receipts_minor,
         COALESCE(SUM(CASE WHEN wi.status = 'posted' AND wi.kind = 'sale' THEN wi.balance_minor ELSE 0 END), 0)::bigint AS khata_outstanding_minor,
         COALESCE(SUM(CASE WHEN wi.status = 'posted' AND wi.kind = 'credit_note' THEN wi.total_minor ELSE 0 END), 0)::bigint AS credit_notes_minor,
         COUNT(CASE WHEN wi.status = 'posted' AND wi.kind = 'sale' THEN 1 END)::int AS sales_count,
         COUNT(CASE WHEN wi.status = 'posted' AND wi.kind = 'credit_note' THEN 1 END)::int AS credit_notes_count
       FROM wholesale_invoices wi
       WHERE ${kpiWhere}`,
      params,
    );

    const listWhereParts = [...whereParts];
    const listParams = [...params];

    if (search) {
      listWhereParts.push(
        `(lower(wi.number) LIKE ? OR lower(COALESCE(wi.customer_name, '')) LIKE ? OR lower(COALESCE(wi.customer_gstin, '')) LIKE ? OR COALESCE(wi.customer_phone, '') LIKE ?)`,
      );
      const pat = `%${search}%`;
      listParams.push(pat, pat, pat, pat);
    }

    if (statusFilter === 'posted') {
      listWhereParts.push(`wi.status = 'posted' AND wi.kind = 'sale'`);
    } else if (statusFilter === 'unpaid_partial' || statusFilter === 'unpaid') {
      listWhereParts.push(`wi.status = 'posted' AND wi.kind = 'sale' AND wi.balance_minor > 0`);
    } else if (statusFilter === 'paid') {
      listWhereParts.push(`wi.status = 'posted' AND wi.kind = 'sale' AND wi.balance_minor = 0`);
    } else if (statusFilter === 'voided') {
      listWhereParts.push(`wi.status IN ('voided', 'cancelled')`);
    } else if (statusFilter === 'credit_notes') {
      listWhereParts.push(`wi.kind = 'credit_note'`);
    }

    const rows = await ctx.db.query<any>(
      `SELECT wi.*, b.name AS branch_name
       FROM wholesale_invoices wi
       LEFT JOIN branches b ON b.id = wi.branch_id
       WHERE ${listWhereParts.join(' AND ')}
       ORDER BY wi.created_at DESC
       LIMIT 500`,
      listParams,
    );

    return {
      kpis: {
        postedBilledMinor: Number(kpiRow?.postedBilledMinor ?? kpiRow?.posted_billed_minor ?? 0),
        collectedReceiptsMinor: Number(kpiRow?.collectedReceiptsMinor ?? kpiRow?.collected_receipts_minor ?? 0),
        khataOutstandingMinor: Number(kpiRow?.khataOutstandingMinor ?? kpiRow?.khata_outstanding_minor ?? 0),
        creditNotesMinor: Number(kpiRow?.creditNotesMinor ?? kpiRow?.credit_notes_minor ?? 0),
        salesCount: Number(kpiRow?.salesCount ?? kpiRow?.sales_count ?? 0),
        creditNotesCount: Number(kpiRow?.creditNotesCount ?? kpiRow?.credit_notes_count ?? 0),
      },
      invoices: rows.map(mapWholesaleInvoiceRow),
    };
  });

  // 3. GET /api/wholesale/invoices/:id — Full Detail Drawer payload
  r.get('/api/wholesale/invoices/:id', requireUser, requireModule('wholesale.invoices'), async (ctx) => {
    assertNonCashier(ctx);
    const tenantId = ctx.user!.tenantId;
    const inv = await ctx.db.one<any>(
      `SELECT wi.*, b.name AS branch_name
       FROM wholesale_invoices wi
       LEFT JOIN branches b ON b.id = wi.branch_id
       WHERE wi.id = ? AND wi.tenant_id = ?`,
      [ctx.params.id, tenantId],
    );
    if (!inv) throw notFound('Wholesale invoice');

    const [lines, payments, creditNotes, customer] = await Promise.all([
      ctx.db.query<any>(
        'SELECT * FROM wholesale_invoice_lines WHERE wholesale_invoice_id = ? ORDER BY pos ASC',
        [inv.id],
      ),
      ctx.db.query<any>(
        'SELECT * FROM wholesale_payments WHERE wholesale_invoice_id = ? ORDER BY created_at DESC',
        [inv.id],
      ),
      ctx.db.query<any>(
        `SELECT * FROM wholesale_invoices WHERE linked_wholesale_invoice_id = ? AND tenant_id = ? ORDER BY created_at DESC`,
        [inv.id, tenantId],
      ),
      (inv.wholesaleCustomerId ?? inv.wholesale_customer_id)
        ? ctx.db.one<any>('SELECT * FROM wholesale_customers WHERE id = ? AND tenant_id = ?', [inv.wholesaleCustomerId ?? inv.wholesale_customer_id, tenantId])
        : Promise.resolve(null),
    ]);

    return {
      invoice: mapWholesaleInvoiceRow(inv),
      customer,
      lines: lines.map((l: any) => ({
        id: l.id,
        pos: Number(l.pos),
        itemId: l.itemId ?? l.item_id,
        name: l.name,
        sku: l.sku ?? null,
        hsn: l.hsn ?? null,
        unit: l.unit ?? null,
        qtyMilli: Number(l.qtyMilli ?? l.qty_milli ?? 0),
        costMinor: Number(l.costMinor ?? l.cost_minor ?? 0),
        priceMinor: Number(l.priceMinor ?? l.price_minor ?? 0),
        discountMinor: Number(l.discountMinor ?? l.discount_minor ?? 0),
        taxRateBp: Number(l.taxRateBp ?? l.tax_rate_bp ?? 0),
        taxableMinor: Number(l.taxableMinor ?? l.taxable_minor ?? 0),
        cgstMinor: Number(l.cgstMinor ?? l.cgst_minor ?? 0),
        sgstMinor: Number(l.sgstMinor ?? l.sgst_minor ?? 0),
        igstMinor: Number(l.igstMinor ?? l.igst_minor ?? 0),
        totalMinor: Number(l.totalMinor ?? l.total_minor ?? 0),
        profitMinor: Number(l.profitMinor ?? l.profit_minor ?? 0),
      })),
      payments: payments.map((p: any) => ({
        id: p.id,
        kind: p.kind,
        method: p.method,
        amountMinor: Number(p.amountMinor ?? p.amount_minor ?? 0),
        reference: p.reference ?? null,
        bdate: p.bdate ?? null,
        note: p.note ?? null,
        status: p.status,
        createdAt: p.createdAt ?? p.created_at,
      })),
      creditNotes: creditNotes.map(mapWholesaleInvoiceRow),
    };
  });

  // 4. POST /api/wholesale/invoices/:id/payments — Record Khata receipt settlement
  r.post('/api/wholesale/invoices/:id/payments', requireUser, requireModule('wholesale.invoices'), async (ctx) => {
    assertNonCashier(ctx);
    const tenantId = ctx.user!.tenantId;
    const b = ctx.body || {};
    const amountMinor = V.int(b.amountMinor, 'Payment amount', { min: 1 });
    const method = V.oneOf(
      String(b.method || 'cash').toLowerCase(),
      'Payment method',
      ['cash', 'upi', 'cheque', 'bank'] as const,
      'cash',
    );
    const reference = b.reference ? String(b.reference).trim().slice(0, 120) : null;
    const note = b.note ? String(b.note).trim().slice(0, 250) : null;

    const updated = await ctx.db.tx(async (q) => {
      const inv = await q.one<any>(
        'SELECT * FROM wholesale_invoices WHERE id = ? AND tenant_id = ? FOR UPDATE',
        [ctx.params.id, tenantId],
      );
      if (!inv) throw notFound('Wholesale invoice');
      if (inv.status !== 'posted' || inv.kind !== 'sale') {
        throw bad('Payments can only be recorded against posted sale invoices.', 'INVALID_INVOICE_STATE');
      }
      const curBalance = Number(inv.balanceMinor ?? inv.balance_minor ?? 0);
      if (curBalance <= 0) {
        throw bad('This invoice is already fully paid.', 'ALREADY_PAID');
      }
      const appliedMinor = Math.min(curBalance, amountMinor);
      const nextPaid = Number(inv.paidMinor ?? inv.paid_minor ?? 0) + appliedMinor;
      const nextBalance = Math.max(0, curBalance - appliedMinor);
      const nextStatus = nextBalance === 0 ? 'paid' : 'partial';
      const bdate = toKolkataYMD();

      await q.exec(
        `INSERT INTO wholesale_payments (
          id, tenant_id, branch_id, wholesale_invoice_id, wholesale_customer_id,
          kind, method, amount_minor, reference, bdate, note, status, created_by, created_at
        ) VALUES (?, ?, ?, ?, ?, 'receipt', ?, ?, ?, ?, ?, 'posted', ?, now())`,
        [
          newId('wpay'),
          tenantId,
          inv.branchId ?? inv.branch_id ?? null,
          inv.id,
          inv.wholesaleCustomerId ?? inv.wholesale_customer_id ?? null,
          method,
          appliedMinor,
          reference,
          bdate,
          note,
          ctx.user!.id,
        ],
      );

      await q.exec(
        `UPDATE wholesale_invoices
         SET paid_minor = ?, balance_minor = ?, payment_status = ?, updated_at = now()
         WHERE id = ? AND tenant_id = ?`,
        [nextPaid, nextBalance, nextStatus, inv.id, tenantId],
      );

      // Keep legacy mirrored row in sync if it exists
      await q.exec(
        `UPDATE invoices SET paid_minor = ?, balance_minor = ?, payment_status = ? WHERE id = ? AND tenant_id = ?`,
        [nextPaid, nextBalance, nextStatus, inv.id, tenantId],
      );

      return q.one('SELECT * FROM wholesale_invoices WHERE id = ?', [inv.id]);
    });

    await audit(ctx.db, ctx, {
      action: 'wholesale_payment.create',
      entity: 'wholesale_invoice',
      entityId: ctx.params.id,
      detail: { amountMinor, method, reference },
    });

    return { ok: true, invoice: mapWholesaleInvoiceRow(updated) };
  });

  // 5. DELETE /api/wholesale/invoices/:id — Lock row, restore unrestocked stock if posted, and permanently delete
  r.delete('/api/wholesale/invoices/:id', requireUser, requireModule('wholesale.invoices'), async (ctx) => {
    assertNonCashier(ctx);
    const tenantId = ctx.user!.tenantId;

    const deletedSummary = await ctx.db.tx(async (q) => {
      const inv = await q.one<any>(
        'SELECT * FROM wholesale_invoices WHERE id = ? AND tenant_id = ? FOR UPDATE',
        [ctx.params.id, tenantId],
      );
      if (!inv) throw notFound('Wholesale invoice');

      const restoredItems: string[] = [];
      const invBranchId = inv.branchId ?? inv.branch_id ?? null;

      if (inv.status === 'posted' && inv.kind === 'sale') {
        const lines = await q.query<any>(
          'SELECT * FROM wholesale_invoice_lines WHERE wholesale_invoice_id = ?',
          [inv.id],
        );

        let location = 'MAIN';
        let canonicalBranchId = invBranchId;
        if (invBranchId) {
          const br = await resolveCanonicalBranch(q, tenantId, invBranchId);
          canonicalBranchId = br.branchId;
          location = br.branchCode || 'MAIN';
        }

        for (const line of lines) {
          const itemId = line.itemId ?? line.item_id;
          const billedQtyMilli = Number(line.qtyMilli ?? line.qty_milli ?? 0);
          if (!itemId || billedQtyMilli <= 0) continue;

          const retRow = await q.one<{ returnedMilli: number }>(
            `SELECT COALESCE(SUM(cl.qty_milli), 0)::bigint AS "returnedMilli"
             FROM wholesale_invoice_lines cl
             JOIN wholesale_invoices cn ON cn.id = cl.wholesale_invoice_id
             WHERE cn.tenant_id = ?
               AND cn.linked_wholesale_invoice_id = ?
               AND cn.kind = 'credit_note'
               AND cn.status = 'posted'
               AND (cl.orig_line_id = ? OR cl.item_id = ?)`,
            [tenantId, inv.id, line.id, itemId],
          );
          const alreadyReturned = Number(retRow?.returnedMilli ?? 0);
          const unrestocked = Math.max(0, billedQtyMilli - alreadyReturned);

          if (unrestocked > 0) {
            const itemExists = await q.one('SELECT id, track_stock FROM items WHERE id = ? AND tenant_id = ?', [itemId, tenantId]);
            if (itemExists && itemExists.trackStock !== false && itemExists.track_stock !== false) {
              await q.exec(
                `INSERT INTO stock_moves (id, tenant_id, branch_id, item_id, location, qty_milli, kind, ref_type, ref_id, user_id, bdate, notes)
                 VALUES (?, ?, ?, ?, ?, ?, 'return', 'wholesale_invoice_delete', ?, ?, ?, ?)`,
                [
                  newId('sm'),
                  tenantId,
                  canonicalBranchId,
                  itemId,
                  location,
                  unrestocked,
                  inv.id,
                  ctx.user!.id,
                  toKolkataYMD(),
                  `Restored stock on delete of wholesale invoice ${inv.number}`,
                ],
              );
              restoredItems.push(itemId);
            }
          }
        }

        if (restoredItems.length > 0 && canonicalBranchId) {
          await syncItemStockStatus(q, tenantId, restoredItems, canonicalBranchId);
        }
      }

      // Delete invoice (ON DELETE CASCADE removes wholesale_invoice_lines & wholesale_payments)
      await q.exec('DELETE FROM wholesale_invoices WHERE id = ? AND tenant_id = ?', [inv.id, tenantId]);

      // Remove legacy mirrored row in invoices if this invoice originated before migration 99
      const legacy = await q.one('SELECT id FROM invoices WHERE id = ? AND tenant_id = ?', [inv.id, tenantId]);
      if (legacy) {
        await q.exec('DELETE FROM payments WHERE invoice_id = ? AND tenant_id = ?', [inv.id, tenantId]);
        await q.exec('DELETE FROM invoice_lines WHERE invoice_id = ? AND tenant_id = ?', [inv.id, tenantId]);
        await q.exec('DELETE FROM invoices WHERE id = ? AND tenant_id = ?', [inv.id, tenantId]);
      }

      return { id: inv.id, number: inv.number, restoredCount: restoredItems.length };
    });

    invalidateTodayDashboardCache(tenantId);

    await audit(ctx.db, ctx, {
      action: 'wholesale_invoice.delete',
      entity: 'wholesale_invoice',
      entityId: deletedSummary.id,
      detail: deletedSummary,
    });

    return { ok: true, deleted: deletedSummary.id, number: deletedSummary.number, restoredCount: deletedSummary.restoredCount };
  });

  // 6. GET /api/wholesale/sales-analysis — 6 KPIs + Top Buyers + Top SKUs
  r.get('/api/wholesale/sales-analysis', requireUser, requireModule('wholesale.analysis'), async (ctx) => {
    assertNonCashier(ctx);
    const tenantId = ctx.user!.tenantId;
    const scope = await resolveBranchScope(ctx);

    const from = typeof ctx.query.from === 'string' ? ctx.query.from.trim() : '';
    const to = typeof ctx.query.to === 'string' ? ctx.query.to.trim() : '';

    const whereParts: string[] = ['wi.tenant_id = ?'];
    const params: unknown[] = [tenantId];

    if (!scope.isSuperAdminAll && scope.branchId) {
      whereParts.push('wi.branch_id = ?');
      params.push(scope.branchId);
    }
    if (from) {
      whereParts.push('wi.bdate >= ?');
      params.push(from);
    }
    if (to) {
      whereParts.push('wi.bdate <= ?');
      params.push(to);
    }

    const whereSql = whereParts.join(' AND ');

    const [summaryRow, lineProfitRow, topBuyersRows, topSkusRows] = await Promise.all([
      ctx.db.one<any>(
        `SELECT
           COALESCE(SUM(CASE WHEN wi.status = 'posted' AND wi.kind = 'sale' THEN wi.total_minor ELSE 0 END), 0)::bigint AS gross_sales_minor,
           COALESCE(SUM(CASE WHEN wi.status = 'posted' AND wi.kind = 'sale' THEN wi.taxable_minor ELSE 0 END), 0)::bigint AS net_taxable_minor,
           COALESCE(SUM(CASE WHEN wi.status = 'posted' AND wi.kind = 'sale' THEN wi.cgst_minor ELSE 0 END), 0)::bigint AS cgst_minor,
           COALESCE(SUM(CASE WHEN wi.status = 'posted' AND wi.kind = 'sale' THEN wi.sgst_minor ELSE 0 END), 0)::bigint AS sgst_minor,
           COALESCE(SUM(CASE WHEN wi.status = 'posted' AND wi.kind = 'sale' THEN wi.igst_minor ELSE 0 END), 0)::bigint AS igst_minor,
           COALESCE(SUM(CASE WHEN wi.status = 'posted' AND wi.kind = 'sale' THEN wi.bill_discount_minor ELSE 0 END), 0)::bigint AS bill_discounts_minor,
           COALESCE(SUM(CASE WHEN wi.status = 'posted' AND wi.kind = 'sale' THEN wi.balance_minor ELSE 0 END), 0)::bigint AS outstanding_receivables_minor,
           COALESCE(SUM(CASE WHEN wi.status = 'posted' AND wi.kind = 'credit_note' THEN wi.total_minor ELSE 0 END), 0)::bigint AS returns_minor,
           COUNT(CASE WHEN wi.status = 'posted' AND wi.kind = 'sale' THEN 1 END)::int AS invoice_count,
           COUNT(CASE WHEN wi.status = 'posted' AND wi.kind = 'credit_note' THEN 1 END)::int AS returns_count
         FROM wholesale_invoices wi
         WHERE ${whereSql}`,
        params,
      ),
      ctx.db.one<any>(
        `SELECT
           COALESCE(SUM(ROUND((wil.qty_milli::numeric * wil.cost_minor::numeric) / 1000.0)), 0)::bigint AS cogs_minor,
           COALESCE(SUM(wil.profit_minor), 0)::bigint AS line_profit_minor
         FROM wholesale_invoice_lines wil
         JOIN wholesale_invoices wi ON wi.id = wil.wholesale_invoice_id
         WHERE ${whereSql} AND wi.status = 'posted' AND wi.kind = 'sale'`,
        params,
      ),
      ctx.db.query<any>(
        `SELECT
           COALESCE(wi.wholesale_customer_id, wi.customer_name, 'WALK-IN') AS buyer_key,
           MAX(wi.wholesale_customer_id) AS buyer_id,
           MAX(COALESCE(wc.company_name, wc.name, wi.customer_name, 'Wholesale Buyer')) AS buyer_name,
           MAX(COALESCE(wc.gstin, wi.customer_gstin)) AS gstin,
           COUNT(wi.id)::int AS invoice_count,
           COALESCE(SUM(wi.total_minor), 0)::bigint AS total_sales_minor,
           COALESCE(SUM(wi.paid_minor), 0)::bigint AS paid_minor,
           COALESCE(SUM(wi.balance_minor), 0)::bigint AS balance_minor
         FROM wholesale_invoices wi
         LEFT JOIN wholesale_customers wc ON wc.id = wi.wholesale_customer_id
         WHERE ${whereSql} AND wi.status = 'posted' AND wi.kind = 'sale'
         GROUP BY COALESCE(wi.wholesale_customer_id, wi.customer_name, 'WALK-IN')
         ORDER BY total_sales_minor DESC
         LIMIT 10`,
        params,
      ),
      ctx.db.query<any>(
        `SELECT
           COALESCE(wil.item_id, wil.name) AS item_key,
           MAX(wil.item_id) AS item_id,
           MAX(wil.name) AS name,
           MAX(wil.sku) AS sku,
           MAX(wil.hsn) AS hsn,
           MAX(wil.unit) AS unit,
           COALESCE(SUM(wil.qty_milli), 0)::bigint AS qty_milli,
           COALESCE(SUM(wil.taxable_minor), 0)::bigint AS taxable_minor,
           COALESCE(SUM(wil.total_minor), 0)::bigint AS total_minor,
           COALESCE(SUM(wil.profit_minor), 0)::bigint AS profit_minor
         FROM wholesale_invoice_lines wil
         JOIN wholesale_invoices wi ON wi.id = wil.wholesale_invoice_id
         WHERE ${whereSql} AND wi.status = 'posted' AND wi.kind = 'sale'
         GROUP BY COALESCE(wil.item_id, wil.name)
         ORDER BY taxable_minor DESC
         LIMIT 10`,
        params,
      ),
    ]);

    const grossSalesMinor = Number(summaryRow?.grossSalesMinor ?? summaryRow?.gross_sales_minor ?? 0);
    const netTaxableMinor = Number(summaryRow?.netTaxableMinor ?? summaryRow?.net_taxable_minor ?? 0);
    const cgstMinor = Number(summaryRow?.cgstMinor ?? summaryRow?.cgst_minor ?? 0);
    const sgstMinor = Number(summaryRow?.sgstMinor ?? summaryRow?.sgst_minor ?? 0);
    const igstMinor = Number(summaryRow?.igstMinor ?? summaryRow?.igst_minor ?? 0);
    const totalGstMinor = cgstMinor + sgstMinor + igstMinor;
    const cogsMinor = Number(lineProfitRow?.cogsMinor ?? lineProfitRow?.cogs_minor ?? 0);
    const grossProfitMinor = netTaxableMinor - cogsMinor;
    const marginPercent = netTaxableMinor > 0 ? Number(((grossProfitMinor / netTaxableMinor) * 100).toFixed(2)) : 0;

    return {
      kpis: {
        grossSalesMinor,
        netTaxableMinor,
        totalGstMinor,
        cgstMinor,
        sgstMinor,
        igstMinor,
        cogsMinor,
        grossProfitMinor,
        marginPercent,
        outstandingReceivablesMinor: Number(summaryRow?.outstandingReceivablesMinor ?? summaryRow?.outstanding_receivables_minor ?? 0),
        returnsMinor: Number(summaryRow?.returnsMinor ?? summaryRow?.returns_minor ?? 0),
        invoiceCount: Number(summaryRow?.invoiceCount ?? summaryRow?.invoice_count ?? 0),
        returnsCount: Number(summaryRow?.returnsCount ?? summaryRow?.returns_count ?? 0),
      },
      topBuyers: topBuyersRows.map((b: any) => ({
        buyerId: b.buyerId ?? b.buyer_id ?? null,
        buyerName: b.buyerName ?? b.buyer_name ?? 'Wholesale Buyer',
        gstin: b.gstin ?? null,
        invoiceCount: Number(b.invoiceCount ?? b.invoice_count ?? 0),
        totalSalesMinor: Number(b.totalSalesMinor ?? b.total_sales_minor ?? 0),
        paidMinor: Number(b.paidMinor ?? b.paid_minor ?? 0),
        balanceMinor: Number(b.balanceMinor ?? b.balance_minor ?? 0),
      })),
      topSkus: topSkusRows.map((s: any) => {
        const taxable = Number(s.taxableMinor ?? s.taxable_minor ?? 0);
        const profit = Number(s.profitMinor ?? s.profit_minor ?? 0);
        return {
          itemId: s.itemId ?? s.item_id ?? null,
          name: s.name,
          sku: s.sku ?? null,
          hsn: s.hsn ?? null,
          unit: s.unit ?? 'pcs',
          qtyMilli: Number(s.qtyMilli ?? s.qty_milli ?? 0),
          taxableMinor: taxable,
          totalMinor: Number(s.totalMinor ?? s.total_minor ?? 0),
          profitMinor: profit,
          marginPercent: taxable > 0 ? Number(((profit / taxable) * 100).toFixed(1)) : 0,
        };
      }),
    };
  });

  // 7. Print (HTML Thermal 80mm or Wholesale A4) + PDF download
  r.get('/api/wholesale/invoices/:id/print', async (ctx) => {
    const { printable, paper, shop, inv } = await loadPrintableWholesaleInvoice(ctx.db, ctx.params.id, ctx.query.paper);

    if (ctx.query.format === 'pdf' || ctx.query.download === 'true') {
      const pdfBuffer = await generateInvoicePdf(printable);
      const safeNumber = (printable.number || 'WH').replace(/[^a-zA-Z0-9_-]/g, '_');
      return new FileResponse(pdfBuffer, 'application/pdf', `Wholesale_Invoice_${safeNumber}.pdf`);
    }

    const autoPrint = ctx.query.autoprint === 'true';
    let qrSvgMarkup = '';
    const upiId = shop.upiId ?? shop.upi_id;
    if (upiId) {
      const upi = upiUri({ vpa: upiId, name: shop.name, amountMinor: printable.totals.totalMinor, note: `Invoice ${inv.number}` });
      qrSvgMarkup = qrSvg(upi, { size: 120 });
    }

    const html = renderBillDoc(
      printable,
      { ...DEFAULT_CONFIG.template, paper: paper as any },
      { qrSvg: qrSvgMarkup, qrCaption: 'Scan UPI to pay', autoPrint, forcePaper: paper as any },
    );
    return new HtmlResponse(html);
  });

  r.get('/api/wholesale/invoices/:id/download-pdf', requireUser, async (ctx) => {
    const { printable, inv } = await loadPrintableWholesaleInvoice(ctx.db, ctx.params.id, ctx.query.paper);
    if ((inv.tenantId ?? inv.tenant_id) !== ctx.user!.tenantId) {
      throw forbidden('You cannot access this invoice');
    }
    const pdfBuffer = await generateInvoicePdf(printable);
    const safeNumber = (printable.number || 'WH').replace(/[^a-zA-Z0-9_-]/g, '_');
    return new FileResponse(pdfBuffer, 'application/pdf', `Wholesale_Invoice_${safeNumber}.pdf`);
  });

  r.post('/api/wholesale/invoices/:id/whatsapp-track', requireUser, async (ctx) => {
    const tenantId = ctx.user!.tenantId;
    const inv = await ctx.db.one<any>('SELECT * FROM wholesale_invoices WHERE id = ? AND tenant_id = ?', [ctx.params.id, tenantId]);
    if (!inv) throw notFound('Wholesale invoice');

    const b = ctx.body ?? {};
    const rawPhone = V.str(b.phone, 'Customer phone', { required: true, max: 30 });
    const normalized = normalizePhone(rawPhone);
    if (!normalized) throw bad('Invalid phone number. Must be a valid 10-digit mobile number.');

    await audit(ctx.db, ctx, {
      action: 'wholesale_invoice.whatsapp_share',
      entity: 'wholesale_invoice',
      entityId: inv.id,
      detail: { number: inv.number, phone: normalized },
    });

    return { ok: true, phone: normalized };
  });
}
