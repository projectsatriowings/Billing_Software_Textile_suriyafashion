import assert from 'node:assert/strict';
import http from 'node:http';
import test, { after, before } from 'node:test';
import { createApp } from '../src/app.ts';
import { connectDb, migrate, type DB } from '../src/db/index.ts';
import { signToken, hashPassword, passwordStamp } from '../src/security.ts';
import { calculateWholesaleCart, detectInterstate } from '../../client/src/components/wholesale/wholesaleCalculations.ts';

const JWT_SECRET = process.env.JWT_SECRET || 'test-secret-long-enough-32-chars-at-least';
const TEST_TENANT = 't_wh_mod_' + Date.now();
const BRANCH_ID = 'b_wh_main_' + Date.now();

let db: DB;
let server: http.Server;
let base = '';
let ownerToken = '';
let ownerId = '';
let itemIdA = '';
let itemIdB = '';
let buyerIntraId = '';
let buyerInterId = '';

async function req(method: string, path: string, body?: any, token?: string) {
  const res = await fetch(base + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, body: json, text };
}

before(async () => {
  db = await connectDb();
  await migrate(db);
  server = http.createServer(createApp(db, { secret: JWT_SECRET, log: false }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as any).port}`;

  await db.exec(
    `INSERT INTO tenants (id, name, business_type, state_code, gstin, address, phone, gst_enabled)
     VALUES (?, 'Wholesale Module Test Store', 'wholesale', '33', '33AAACT1234A1Z8', 'Chennai, TN', '9876543210', true)`,
    [TEST_TENANT],
  );
  await db.exec(
    `INSERT INTO branches (id, tenant_id, name, code, active) VALUES (?, ?, 'Main Branch', 'MAIN', true)`,
    [BRANCH_ID, TEST_TENANT],
  );

  ownerId = 'u_wh_owner_' + Date.now();
  const pwHash = hashPassword('Password123!');
  await db.exec(
    `INSERT INTO users (id, tenant_id, name, email, password_hash, role, active)
     VALUES (?, ?, 'Wh Owner', ?, ?, 'owner', true)`,
    [ownerId, TEST_TENANT, `wh_owner_${Date.now()}@test.local`, pwHash],
  );
  ownerToken = signToken(
    { sub: ownerId, tid: TEST_TENANT, role: 'owner', ph: passwordStamp(pwHash) },
    JWT_SECRET,
    3600,
  );

  itemIdA = 'it_wh_a_' + Date.now();
  itemIdB = 'it_wh_b_' + Date.now();
  await db.exec(
    `INSERT INTO items (id, tenant_id, branch_id, name, sku, hsn, unit, price_minor, wholesale_price_minor, cost_minor, tax_rate_bp, track_stock, active)
     VALUES (?, ?, ?, 'Cotton Fabric Roll', 'CFR-01', '5208', 'mtr', 20000, 15000, 10000, 500, true, true)`,
    [itemIdA, TEST_TENANT, BRANCH_ID],
  );
  await db.exec(
    `INSERT INTO items (id, tenant_id, branch_id, name, sku, hsn, unit, price_minor, wholesale_price_minor, cost_minor, tax_rate_bp, track_stock, active)
     VALUES (?, ?, ?, 'Silk Saree Bundle', 'SSB-02', '5007', 'pcs', 120000, 100000, 70000, 1200, true, true)`,
    [itemIdB, TEST_TENANT, BRANCH_ID],
  );

  // Add opening stock: 20.000 mtr of A, 10.000 pcs of B
  await db.exec(
    `INSERT INTO stock_moves (id, tenant_id, branch_id, item_id, location, qty_milli, kind, user_id)
     VALUES (?, ?, ?, ?, 'MAIN', 20000, 'opening', ?), (?, ?, ?, ?, 'MAIN', 10000, 'opening', ?)`,
    ['sm_a_' + Date.now(), TEST_TENANT, BRANCH_ID, itemIdA, ownerId, 'sm_b_' + Date.now(), TEST_TENANT, BRANCH_ID, itemIdB, ownerId],
  );

  buyerIntraId = 'wc_intra_' + Date.now();
  buyerInterId = 'wc_inter_' + Date.now();
  await db.exec(
    `INSERT INTO wholesale_customers (id, tenant_id, branch_id, name, company_name, phone, gstin, state_code, billing_address, shipping_address, registration_type, credit_limit_minor, active)
     VALUES
       (?, ?, ?, 'TN Fabrics Pvt Ltd', 'TN Fabrics Pvt Ltd', '9840011111', '33AAACB1234A1Z5', '33', 'Erode, TN', 'Tiruppur, TN', 'registered', 500000, true),
       (?, ?, ?, 'KA Silks Co', 'KA Silks Co', '9845022222', '29AAACK1234A1Z2', '29', 'Bengaluru, KA', 'Bengaluru, KA', 'registered', 0, true)`,
    [buyerIntraId, TEST_TENANT, BRANCH_ID, buyerInterId, TEST_TENANT, BRANCH_ID],
  );
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  try {
    await db.exec('DELETE FROM stock_moves WHERE tenant_id = ?', [TEST_TENANT]);
    await db.exec('DELETE FROM wholesale_payments WHERE tenant_id = ?', [TEST_TENANT]);
    await db.exec('DELETE FROM wholesale_invoice_lines WHERE tenant_id = ?', [TEST_TENANT]);
    await db.exec('DELETE FROM wholesale_invoices WHERE tenant_id = ?', [TEST_TENANT]);
    await db.exec('DELETE FROM number_series WHERE tenant_id = ?', [TEST_TENANT]);
    await db.exec('DELETE FROM wholesale_customers WHERE tenant_id = ?', [TEST_TENANT]);
    await db.exec('DELETE FROM items WHERE tenant_id = ?', [TEST_TENANT]);
    await db.exec('DELETE FROM audit_log WHERE tenant_id = ?', [TEST_TENANT]);
    await db.exec('DELETE FROM users WHERE tenant_id = ?', [TEST_TENANT]);
    await db.exec('DELETE FROM branches WHERE tenant_id = ?', [TEST_TENANT]);
    await db.exec('DELETE FROM tenants WHERE id = ?', [TEST_TENANT]);
  } finally {
    await db.close();
  }
});

test('wholesaleCalculations engine detects interstate and splits CGST/SGST vs IGST accurately', () => {
  assert.equal(detectInterstate('33AAACT1234A1Z8', '33AAACB1234A1Z5', '33'), false);
  assert.equal(detectInterstate('33AAACT1234A1Z8', '29AAACK1234A1Z2', '29'), true);

  const intraTotals = calculateWholesaleCart(
    [{ itemId: '1', name: 'Cloth', hsn: '5208', unit: 'mtr', qty: 1.5, maxStock: 10, rateRupees: 100, discountRupees: 0, gstRateBp: 500 }],
    0,
    false,
  );
  assert.equal(intraTotals.netTaxableRupees, 150);
  assert.equal(intraTotals.cgstRupees, 3.75);
  assert.equal(intraTotals.sgstRupees, 3.75);
  assert.equal(intraTotals.igstRupees, 0);
  assert.equal(intraTotals.roundedTotalRupees, 158);
  assert.equal(intraTotals.totalPaise, 15800);

  const interTotals = calculateWholesaleCart(
    [{ itemId: '2', name: 'Silk', hsn: '5007', unit: 'pcs', qty: 2, maxStock: 10, rateRupees: 500, discountRupees: 0, gstRateBp: 1200 }],
    0,
    true,
  );
  assert.equal(interTotals.cgstRupees, 0);
  assert.equal(interTotals.sgstRupees, 0);
  assert.equal(interTotals.igstRupees, 120);
  assert.equal(interTotals.roundedTotalRupees, 1120);
});

test('full wholesale lifecycle: create invoice, credit limit enforcement, ledger KPIs, Khata payment, PDF/print, analytics & delete stock restore', async () => {
  // 1. Create Intra-State partial-credit invoice (qty 2.5 mtr @ Rs.150, 5% GST = 375 + 18.75 -> rounded 394; pay 100, balance 294 <= 5000 limit)
  const createRes = await req('POST', '/api/wholesale/invoices', {
    branchId: BRANCH_ID,
    wholesaleCustomerId: buyerIntraId,
    intra: true,
    applyGst: true,
    billDiscountMinor: 0,
    paidMinor: 10000,
    paymentMethod: 'upi',
    reference: 'UTR-WH-01',
    lines: [
      { itemId: itemIdA, qtyMilli: 2500, priceMinor: 15000, discountMinor: 0, taxRateBp: 500 },
    ],
  }, ownerToken);

  assert.equal(createRes.status, 200, `Create failed: ${createRes.text}`);
  const inv1 = createRes.body.invoice;
  assert.equal(inv1.number, 'WH-1001');
  assert.equal(inv1.totalMinor, 39400);
  assert.equal(inv1.paidMinor, 10000);
  assert.equal(inv1.balanceMinor, 29400);
  assert.equal(inv1.paymentStatus, 'partial');
  assert.equal(inv1.intra, true);

  // Verify branch stock dropped by 2.5 mtr (20 -> 17.5)
  const stock1 = await req('GET', `/api/inventory/branch-stock?branchId=${BRANCH_ID}`, undefined, ownerToken);
  assert.equal(stock1.body.stock[itemIdA], 17.5);

  // 2. Credit limit enforcement: limit is Rs.5000, dues are Rs.294, available is Rs.4706. Try Rs.5000 credit!
  const overLimitRes = await req('POST', '/api/wholesale/invoices', {
    branchId: BRANCH_ID,
    wholesaleCustomerId: buyerIntraId,
    intra: true,
    applyGst: true,
    billDiscountMinor: 0,
    paidMinor: 0,
    paymentMethod: 'credit',
    lines: [
      { itemId: itemIdB, qtyMilli: 5000, priceMinor: 100000, discountMinor: 0, taxRateBp: 1200 },
    ],
  }, ownerToken);
  assert.equal(overLimitRes.status, 400);
  assert.equal(overLimitRes.body.error?.code, 'CREDIT_LIMIT_EXCEEDED');

  // 3. Create Inter-State invoice for KA Silks Co (qty 2 pcs @ Rs.1000, 12% IGST = 2000 + 240 = 2240)
  const interRes = await req('POST', '/api/wholesale/invoices', {
    branchId: BRANCH_ID,
    wholesaleCustomerId: buyerInterId,
    intra: false,
    applyGst: true,
    billDiscountMinor: 0,
    paidMinor: 224000,
    paymentMethod: 'cheque',
    reference: 'CHQ-9988',
    lines: [
      { itemId: itemIdB, qtyMilli: 2000, priceMinor: 100000, discountMinor: 0, taxRateBp: 1200 },
    ],
  }, ownerToken);
  assert.equal(interRes.status, 200);
  const inv2 = interRes.body.invoice;
  assert.equal(inv2.number, 'WH-1002');
  assert.equal(inv2.intra, false);
  assert.equal(inv2.igstMinor, 24000);
  assert.equal(inv2.balanceMinor, 0);

  // 4. List & KPIs
  const listRes = await req('GET', `/api/wholesale/invoices?branchId=${BRANCH_ID}`, undefined, ownerToken);
  assert.equal(listRes.status, 200);
  assert.equal(listRes.body.invoices.length, 2);
  assert.equal(listRes.body.kpis.postedBilledMinor, 39400 + 224000);
  assert.equal(listRes.body.kpis.collectedReceiptsMinor, 10000 + 224000);
  assert.equal(listRes.body.kpis.khataOutstandingMinor, 29400);

  // 5. Record Khata Payment on inv1
  const payRes = await req('POST', `/api/wholesale/invoices/${inv1.id}/payments`, {
    amountMinor: 29400,
    method: 'cash',
    reference: 'KHATA-CLEAR',
  }, ownerToken);
  assert.equal(payRes.status, 200);
  assert.equal(payRes.body.invoice.balanceMinor, 0);
  assert.equal(payRes.body.invoice.paymentStatus, 'paid');

  // 6. Detail Drawer fetch
  const detailRes = await req('GET', `/api/wholesale/invoices/${inv1.id}`, undefined, ownerToken);
  assert.equal(detailRes.status, 200);
  assert.equal(detailRes.body.lines.length, 1);
  assert.equal(detailRes.body.payments.length, 2);

  // 7. Sales Analysis
  const analysisRes = await req('GET', `/api/wholesale/sales-analysis?branchId=${BRANCH_ID}`, undefined, ownerToken);
  assert.equal(analysisRes.status, 200);
  assert.equal(analysisRes.body.kpis.invoiceCount, 2);
  assert.equal(analysisRes.body.kpis.grossSalesMinor, 39400 + 224000);
  assert.equal(analysisRes.body.topBuyers.length, 2);
  assert.equal(analysisRes.body.topSkus.length, 2);

  // 8. Print Thermal 80mm, Print A4, Download PDF
  const thermRes = await req('GET', `/api/wholesale/invoices/${inv1.id}/print?paper=thermal80`);
  assert.equal(thermRes.status, 200);
  assert.ok(thermRes.text.includes('WH-1001'));
  assert.ok(thermRes.text.includes('th-footer') && !thermRes.text.includes('copy wholesale-a4'));

  const a4Res = await req('GET', `/api/wholesale/invoices/${inv1.id}/print?paper=wholesale_a4`);
  assert.equal(a4Res.status, 200);
  assert.ok(a4Res.text.includes('wholesale-a4'));

  const pdfRes = await fetch(`${base}/api/wholesale/invoices/${inv1.id}/download-pdf`, {
    headers: { authorization: `Bearer ${ownerToken}` },
  });
  assert.equal(pdfRes.status, 200);
  const pdfText = await pdfRes.text();
  assert.ok(pdfText.startsWith('%PDF-'));

  // 9. Delete inv1 -> restores 2.5 mtr back to branch stock (17.5 -> 20)
  const delRes = await req('DELETE', `/api/wholesale/invoices/${inv1.id}`, undefined, ownerToken);
  assert.equal(delRes.status, 200);
  assert.equal(delRes.body.restoredCount, 1);

  const stockAfterDel = await req('GET', `/api/inventory/branch-stock?branchId=${BRANCH_ID}`, undefined, ownerToken);
  assert.equal(stockAfterDel.body.stock[itemIdA], 20);
});
