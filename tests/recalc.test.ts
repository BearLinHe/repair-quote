import assert from "node:assert/strict";
import test from "node:test";
import { calculateTotals, CaseTotalTooLarge, repairSubtotal } from "../src/lib/recalc";
import { parseAmountCents } from "../src/lib/utils";

const defaults = {
  parts_subtotal_cents: 10_000,
  labor_subtotal_cents: 20_000,
  cleaning_rate_bps: 1_000,
  cleaning_cap_cents: 20_000,
  tax_rate_bps: 1_075,
  apply_cleaning: true,
  apply_tax: true,
};

test("uses the default 10.75% tax rate after cleaning fee", () => {
  assert.deepEqual(calculateTotals(defaults), {
    cleaning_fee_cents: 3_000,
    tax_cents: 3_548,
    grand_total_cents: 36_548,
  });
});

test("caps the cleaning fee at $200", () => {
  const result = calculateTotals({
    ...defaults,
    parts_subtotal_cents: 150_000,
    labor_subtotal_cents: 100_000,
  });
  assert.equal(result.cleaning_fee_cents, 20_000);
});

test("charges repair items once, with the same cleaning and tax settings as parts and labor", () => {
  const items = [{ price_cents: 0 }, { price_cents: 7950 }, { price_cents: 2050 }];
  const input = { ...defaults, repair_subtotal_cents: repairSubtotal(items) };
  assert.deepEqual(calculateTotals(input), {
    cleaning_fee_cents: 4000,
    tax_cents: 4730,
    grand_total_cents: 48730,
  });
  assert.equal(calculateTotals({ ...input, apply_cleaning: false }).grand_total_cents, 44300);
  assert.equal(calculateTotals({ ...input, apply_tax: false }).grand_total_cents, 44000);
  assert.equal(calculateTotals({ ...input, apply_cleaning: false, apply_tax: false }).grand_total_cents, 40000);
  assert.equal(calculateTotals({ ...input, repair_subtotal_cents: 200000 }).cleaning_fee_cents, 20000);
  assert.deepEqual(calculateTotals({ ...input, repair_subtotal_cents: repairSubtotal([]) }), calculateTotals(defaults));
  assert.throws(() => calculateTotals({ ...input, repair_subtotal_cents: 2147483647 }), CaseTotalTooLarge);
});

test("optional price uses exact cents and rejects negative, fractional-cent and oversized amounts", () => {
  assert.equal(parseAmountCents(""), 0);
  assert.equal(parseAmountCents("0.00"), 0);
  assert.equal(parseAmountCents("19.90"), 1990);
  assert.equal(parseAmountCents("1.1"), 110);
  for (const value of ["-1", "0.001", "1e3", "21474836.48"]) {
    assert.equal(parseAmountCents(value), null);
  }
});

test("can disable cleaning and tax independently", () => {
  assert.deepEqual(
    calculateTotals({ ...defaults, apply_cleaning: false, apply_tax: false }),
    {
      cleaning_fee_cents: 0,
      tax_cents: 0,
      grand_total_cents: 30_000,
    },
  );
});
