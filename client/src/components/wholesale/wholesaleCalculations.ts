export interface WholesaleCartLine {
  itemId: string;
  name: string;
  hsn: string;
  unit: string;
  qty: number;
  maxStock: number;
  rateRupees: number;
  discountRupees: number;
  gstRateBp: number; // e.g., 500 = 5%, 1800 = 18%
}

export interface WholesaleTotals {
  totalQty: number;
  subtotalRupees: number;
  lineDiscountsRupees: number;
  netTaxableRupees: number;
  cgstRupees: number;
  sgstRupees: number;
  igstRupees: number;
  totalTaxRupees: number;
  roundOffDiffRupees: number;
  roundedTotalRupees: number;
  totalPaise: number;
}

export function toPaise(rupees: number): number {
  if (!Number.isFinite(rupees)) return 0;
  return Math.round(rupees * 100);
}

export function toMilli(qty: number): number {
  if (!Number.isFinite(qty)) return 0;
  return Math.round(qty * 1000);
}

export function formatINR(minor: number): string {
  const rupees = Number(minor || 0) / 100;
  return `₹${rupees.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function formatQtyDisplay(milli: number, unit?: string | null): string {
  const q = Number(milli || 0) / 1000;
  const qtyStr = Number.isInteger(q) ? String(q) : q.toFixed(3).replace(/\.?0+$/, '');
  return unit ? `${qtyStr} ${unit}` : qtyStr;
}

export function detectInterstate(
  shopGstin?: string | null,
  customerGstin?: string | null,
  customerStateCode?: string | null,
  fallbackShopState = '33'
): boolean {
  const shopState =
    shopGstin && shopGstin.trim().length >= 2
      ? shopGstin.trim().slice(0, 2)
      : fallbackShopState;
  const custState =
    customerGstin && customerGstin.trim().length >= 2
      ? customerGstin.trim().slice(0, 2)
      : customerStateCode
      ? String(customerStateCode).padStart(2, '0')
      : null;
  return Boolean(custState && custState !== shopState);
}

export function calculateWholesaleCart(
  cart: WholesaleCartLine[],
  billDiscountRupees: number,
  isInterstate: boolean
): WholesaleTotals {
  let subtotalRupees = 0;
  let lineDiscountsRupees = 0;
  let taxableRupees = 0;
  let cgstRupees = 0;
  let sgstRupees = 0;
  let igstRupees = 0;
  let totalQty = 0;

  for (const line of cart) {
    const gross = line.qty * line.rateRupees;
    const base = Math.max(0, gross - line.discountRupees);
    subtotalRupees += gross;
    lineDiscountsRupees += line.discountRupees;
    taxableRupees += base;
    totalQty += line.qty;
    if (isInterstate) {
      igstRupees += (base * line.gstRateBp) / 10000;
    } else {
      const halfBp = Math.floor(line.gstRateBp / 2);
      cgstRupees += (base * halfBp) / 10000;
      sgstRupees += (base * (line.gstRateBp - halfBp)) / 10000;
    }
  }

  const netTaxableRupees = Math.max(0, taxableRupees - billDiscountRupees);
  const totalTaxRupees = cgstRupees + sgstRupees + igstRupees;
  const rawTotal = netTaxableRupees + totalTaxRupees;
  const roundedTotalRupees = Math.round(rawTotal);
  const roundOffDiffRupees = Number((roundedTotalRupees - rawTotal).toFixed(2));

  return {
    totalQty,
    subtotalRupees,
    lineDiscountsRupees,
    netTaxableRupees,
    cgstRupees,
    sgstRupees,
    igstRupees,
    totalTaxRupees,
    roundOffDiffRupees,
    roundedTotalRupees,
    totalPaise: Math.round(roundedTotalRupees * 100),
  };
}
