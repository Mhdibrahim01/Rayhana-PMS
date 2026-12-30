'use strict';

/**
 * Rayhana Suites ERP — Master Zero-Tolerance Financial & Full-Application Audit Suite
 *
 * Verifies with 0.00-halala tolerance across the ENTIRE application:
 *  1. Global double-entry & ledger conservation invariants (payments, group_payments,
 *     deposits, monthly_stay_periods, monthly_payment_allocations, internal rebalancing,
 *     companies, reservation_groups, Shift Audit, Night Audit, Monthly Revenue,
 *     Dashboard Stats, Room Revenue Stats).
 *  2. Exact halala rounding & proportional allocation stress matrix (prime divisors,
 *     IEEE-754 edge cases, 0.01 halala boundaries, capped & uncapped distributions).
 *  3. Individual Daily, Day-Use, Monthly (calendar-month clamping + leap year),
 *     Open Contract, Early Checkout, Late Fee, Extension, Cancellation, Void,
 *     Deposit lifecycle (collect/apply/refund/retain/reconcile), and Room Transfers.
 *  4. Corporate Multi-Room Groups:
 *     - Simplified company profile (name, phone, address; zero VAT)
 *     - Billing cycles: multi-month upfront (1 unified receipt) vs 1+1+1 extensions
 *       (separate cycle receipts + consolidated statement + payment overflow FIFO +
 *       refund reconciliation + addRoomsToGroup cycle sync)
 *     - Corporate monthly extensions (full months AND partial extra days -> valid
 *       monthly_stay_periods & checkout contract value)
 *     - Multi-month indivisible discount -> zero halala drift in monthly_stay_periods
 *     - Overdue monthly running total consistency (group folio === checkout preview)
 *     - All 3 corporate checkout modes (contract, smart actual with daily-capped
 *       remainder, Admin-only custom agreed settlement including 0-SAR full waiver)
 *     - Cross-room internal rebalancing ('تسوية داخلية') zero-distortion in Shift
 *       Audit, Night Audit, Monthly Revenue, Dashboard Stats, and Corporate Invoice
 *     - Shift Audit consolidation (1 payment, 1 booking, 1 deposit row under Company Name)
 *  5. Voucher / Receipt / Invoice / Account / Branding Numbering & Rendered HTML Audit
 *     (REC-, GREC-, GRP-, SND-, SND-GRP-, CR numbers, zero 15% VAT on corporate HTML).
 *  6. 5-Day Multi-Booking Full-Hotel End-to-End Simulation with Daily Night Audits
 *     reconciling every report to 0.00 halala.
 *  7. Complete IPC Authentication & RBAC Enforcement Matrix.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { withSafeDatabase, assertDatabaseIntegrity } = require('./helpers/safe-temp-db');
const { FakeIpcMain, createFakeDeps } = require('./helpers/fake-ipc');
const { registerAllIpcHandlers } = require('../ipc');

function round2(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  const r = Math.round((n + Number.EPSILON) * 100) / 100;
  return r === 0 ? 0 : r;
}

function addDays(isoDate, days) {
  const [y, m, d] = String(isoDate).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

function advanceDays(db, days) {
  let cur = db.getCurrentBusinessDate();
  for (let i = 0; i < days; i++) {
    const res = db.runNightAudit(1, cur);
    assert.equal(res.success, true, `Night audit failed on ${cur}`);
    cur = res.currentBusinessDate;
  }
  return cur;
}

/**
 * Exhaustive zero-tolerance database & cross-report accounting auditor.
 * Asserts 0.00 halala drift across every table and every report provider.
 */
function assertGlobalZeroDriftAccounting(db, conn, label = 'audit') {
  // 1. Core FK, receipt uniqueness, and reservations.paid_amount === SUM(payments.amount)
  assertDatabaseIntegrity(conn, label);

  // 2. Receipt & Voucher Numbering Format & Uniqueness
  const allPayments = conn.queryAll('SELECT id, receipt_number, reservation_id, group_payment_id, amount, payment_method, business_date FROM payments ORDER BY id ASC');
  const seenRec = new Set();
  for (const p of allPayments) {
    assert.ok(p.receipt_number && /^REC-\d{4}-\d{4}-\d{2,}$/.test(p.receipt_number),
      `${label}: invalid payment receipt format: ${p.receipt_number}`);
    assert.equal(seenRec.has(p.receipt_number), false, `${label}: duplicate receipt_number ${p.receipt_number}`);
    seenRec.add(p.receipt_number);
    assert.ok(p.business_date && /^\d{4}-\d{2}-\d{2}$/.test(p.business_date),
      `${label}: payment #${p.id} missing valid business_date`);
  }

  const allGroupPayments = conn.queryAll('SELECT id, master_receipt_number, group_id, amount, business_date FROM group_payments ORDER BY id ASC');
  const seenGrec = new Set();
  for (const gp of allGroupPayments) {
    assert.ok(gp.master_receipt_number && /^GREC-\d{4}-\d{4}-\d{2,}$/.test(gp.master_receipt_number),
      `${label}: invalid master receipt format: ${gp.master_receipt_number}`);
    assert.equal(seenGrec.has(gp.master_receipt_number), false, `${label}: duplicate master_receipt_number ${gp.master_receipt_number}`);
    seenGrec.add(gp.master_receipt_number);

    // Master payment MUST equal exact sum of linked child payment rows (0.00 halala drift)
    const childSum = round2(conn.queryOne('SELECT COALESCE(SUM(amount), 0) AS s FROM payments WHERE group_payment_id = ?', [gp.id]).s);
    assert.equal(childSum, round2(gp.amount),
      `${label}: group_payment #${gp.id} (${gp.master_receipt_number}) amount ${gp.amount} !== child sum ${childSum}`);
  }

  const allGroups = conn.queryAll('SELECT id, group_code FROM reservation_groups ORDER BY id ASC');
  const seenGrp = new Set();
  for (const g of allGroups) {
    assert.ok(g.group_code && /^GRP-\d{4}-\d{4,}$/.test(g.group_code), `${label}: invalid group_code ${g.group_code}`);
    assert.equal(seenGrp.has(g.group_code), false, `${label}: duplicate group_code ${g.group_code}`);
    seenGrp.add(g.group_code);
  }

  // 3. Internal rebalancing ('تسوية داخلية') MUST always net to exact 0.00
  const internalNet = round2(conn.queryOne("SELECT COALESCE(SUM(amount), 0) AS s FROM payments WHERE payment_method = 'تسوية داخلية'").s);
  assert.equal(internalNet, 0, `${label}: internal rebalancing net must be 0.00, got ${internalNet}`);

  // 4. Deposit ledger integrity: reservations.deposit_amount === net deposit_movements balance >= 0
  const depositRows = conn.queryAll(`
    SELECT r.id, r.deposit_amount,
      COALESCE(SUM(CASE WHEN dm.movement_type IN ('collected', 'reconciled') THEN dm.amount ELSE -dm.amount END), 0) AS net_bal,
      COUNT(dm.id) AS mv_count
    FROM reservations r
    LEFT JOIN deposit_movements dm ON dm.reservation_id = r.id
    GROUP BY r.id
  `);
  for (const d of depositRows) {
    if (d.mv_count > 0) {
      assert.ok(round2(d.net_bal) >= 0, `${label}: reservation #${d.id} negative deposit balance ${d.net_bal}`);
      assert.equal(round2(d.deposit_amount), round2(d.net_bal),
        `${label}: reservation #${d.id} deposit_amount ${d.deposit_amount} !== ledger ${d.net_bal}`);
    }
  }

  // 5. Monthly stay periods integrity: valid ISO dates (never 'undefined' / blank) and exact net_amount reconciliation
  const monthlyResRows = conn.queryAll(`
    SELECT id, total_price, late_checkout_fee, discount_amount, status, checkout_policy
    FROM reservations
    WHERE booking_type = 'حجز شهري' AND status != 'ملغي'
  `);
  for (const mr of monthlyResRows) {
    const periods = conn.queryAll('SELECT * FROM monthly_stay_periods WHERE reservation_id = ? ORDER BY id ASC', [mr.id]);
    if (periods.length > 0) {
      for (const per of periods) {
        assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(String(per.period_start_date || '')),
          `${label}: monthly_stay_period #${per.id} invalid start date '${per.period_start_date}'`);
        assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(String(per.period_end_date || '')),
          `${label}: monthly_stay_period #${per.id} invalid end date '${per.period_end_date}'`);
        assert.equal(round2(per.net_amount), Math.max(0, round2(per.gross_amount - per.discount_amount)),
          `${label}: monthly_stay_period #${per.id} net !== gross - discount`);
      }
      const periodNetSum = round2(periods.reduce((s, x) => s + Number(x.net_amount || 0), 0));
      const expectedAccommodationNet = Math.max(0, round2((mr.total_price || 0) - (mr.late_checkout_fee || 0)));
      assert.equal(periodNetSum, expectedAccommodationNet,
        `${label}: monthly reservation #${mr.id} periods net sum ${periodNetSum} !== accommodation net ${expectedAccommodationNet}`);
    }
  }

  // 6. Monthly payment allocations cannot exceed payment amount or be non-positive
  const badAllocs = conn.queryAll(`
    SELECT mpa.payment_id, p.amount, SUM(mpa.allocated_amount) AS alloc_sum
    FROM monthly_payment_allocations mpa
    JOIN payments p ON p.id = mpa.payment_id
    GROUP BY mpa.payment_id
    HAVING ROUND(SUM(mpa.allocated_amount), 2) > ROUND(p.amount, 2) + 0.005
  `);
  assert.deepEqual(badAllocs, [], `${label}: monthly_payment_allocations exceeded payment amount`);

  // 7. Cross-Report Conservation of Money
  const stats = db.getDashboardStats();
  const dbExpectedTotal = round2(conn.queryOne("SELECT COALESCE(SUM(total_price), 0) AS s FROM reservations WHERE status != 'ملغي'").s);
  const dbCollectedTotal = round2(conn.queryOne("SELECT COALESCE(SUM(amount), 0) AS s FROM payments WHERE payment_method NOT IN ('من التأمين', 'تسوية داخلية')").s);
  assert.equal(stats.totalRevenue, dbExpectedTotal, `${label}: DashboardStats.totalRevenue mismatch`);
  assert.equal(stats.collectedRevenue, dbCollectedTotal, `${label}: DashboardStats.collectedRevenue mismatch`);

  const monthlyRev = db.getMonthlyRevenue();
  const monthlyExpectedSum = round2(monthlyRev.reduce((s, m) => s + Number(m.expected || 0), 0));
  const monthlyCollectedSum = round2(monthlyRev.reduce((s, m) => s + Number(m.collected || 0), 0));
  assert.equal(monthlyExpectedSum, dbExpectedTotal, `${label}: MonthlyRevenue expected sum mismatch`);
  assert.equal(monthlyCollectedSum, dbCollectedTotal, `${label}: MonthlyRevenue collected sum mismatch`);

  // 8. Current business day Shift Audit === Current Shift Summary === Sum of consolidated payment rows
  const today = db.getCurrentBusinessDate();
  const curSummary = db.getCurrentShiftRevenueSummary();
  const todayAudit = db.getShiftAuditReport(today, today);
  assert.equal(curSummary.totalRevenue, todayAudit.financials.totalRevenue, `${label}: ShiftSummary vs ShiftAudit totalRevenue`);
  assert.equal(curSummary.cashTotal, todayAudit.financials.cashTotal, `${label}: ShiftSummary vs ShiftAudit cashTotal`);
  assert.equal(curSummary.cardTotal, todayAudit.financials.cardTotal, `${label}: ShiftSummary vs ShiftAudit cardTotal`);
  assert.equal(curSummary.transferTotal, todayAudit.financials.transferTotal, `${label}: ShiftSummary vs ShiftAudit transferTotal`);

  const auditMethodSum = round2(
    todayAudit.financials.cashTotal +
    todayAudit.financials.cardTotal +
    todayAudit.financials.transferTotal +
    todayAudit.financials.otherTotal
  );
  assert.equal(auditMethodSum, todayAudit.financials.totalRevenue, `${label}: ShiftAudit payment method breakdown mismatch`);
  assert.equal(
    todayAudit.financials.expectedCashInDrawer,
    round2(todayAudit.financials.cashTotal + todayAudit.financials.depositCashCollected - todayAudit.financials.depositCashRefunded),
    `${label}: ShiftAudit expectedCashInDrawer formula mismatch`
  );
  const consolidatedPaySum = round2(todayAudit.payments.reduce((s, p) => s + Number(p.amount || 0), 0));
  assert.equal(consolidatedPaySum, todayAudit.financials.totalRevenue, `${label}: ShiftAudit consolidated payments sum mismatch`);

  // 9. Corporate Group Folio, Billing Cycles & Company Rollup Reconciliation
  const allGroupSummaries = db.getAllReservationGroups();
  const groupSummaryMap = new Map(allGroupSummaries.map((gs) => [gs.id, gs]));
  for (const g of allGroups) {
    const detail = db.getReservationGroupById(g.id);
    const childPaidSum = round2(detail.rooms.reduce((s, r) => s + Number(r.ledger_paid_amount || 0), 0));
    assert.equal(detail.financials.totalPaid, childPaidSum, `${label}: group #${g.id} totalPaid mismatch`);
    assert.equal(
      round2(detail.financials.totalCollected - detail.financials.totalRefunded),
      detail.financials.totalPaid,
      `${label}: group #${g.id} collected - refunded !== totalPaid`
    );
    const expectedRem = Math.max(0, round2(detail.financials.grandTotal - detail.financials.totalPaid));
    assert.equal(detail.financials.remainingBalance, expectedRem, `${label}: group #${g.id} remainingBalance mismatch`);

    // Billing cycles MUST conserve netAmount, paidAmount & remainingBalance with 0.00 halala drift
    if (Array.isArray(detail.billingCycles) && detail.billingCycles.length > 0) {
      const cycNetSum = round2(detail.billingCycles.reduce((s, c) => s + Number(c.netAmount || 0), 0));
      const cycPaidSum = round2(detail.billingCycles.reduce((s, c) => s + Number(c.paidAmount || 0), 0));
      const cycRemSum = round2(detail.billingCycles.reduce((s, c) => s + Number(c.remainingBalance || 0), 0));
      assert.equal(cycNetSum, detail.financials.grandTotal, `${label}: group #${g.id} SUM(billingCycles.netAmount) ${cycNetSum} !== grandTotal ${detail.financials.grandTotal}`);
      assert.equal(cycPaidSum, detail.financials.totalPaid, `${label}: group #${g.id} SUM(billingCycles.paidAmount) ${cycPaidSum} !== totalPaid ${detail.financials.totalPaid}`);
      assert.equal(cycRemSum, detail.financials.remainingBalance, `${label}: group #${g.id} SUM(billingCycles.remainingBalance) ${cycRemSum} !== remainingBalance ${detail.financials.remainingBalance}`);
    }

    // List summary status must match folio status for closed groups (including 0-SAR waivers)
    const gs = groupSummaryMap.get(g.id);
    if (gs && (detail.group.status === 'مكتمل' || detail.group.status === 'ملغي')) {
      assert.equal(gs.payment_status, detail.financials.paymentStatus,
        `${label}: group #${g.id} getAllReservationGroups payment_status (${gs.payment_status}) !== detail (${detail.financials.paymentStatus})`);
    }
  }
}

// ============================================================================
// SUITE 1: Exact Halala Rounding & Proportional Allocator Stress Matrix
// ============================================================================
test('Suite 1: Exact halala rounding & proportional allocator stress test (0.00 halala drift across 50+ prime & edge splits)', () => {
  const db = require('../db');

  // IEEE-754 floating-point traps
  assert.equal(db.roundMoney(0.1 + 0.2), 0.3);
  assert.equal(db.roundMoney(19.99 * 3), 59.97);
  assert.equal(db.roundMoney(1.005), 1.01);
  assert.equal(db.roundMoney(-0.001), 0);
  assert.equal(Object.is(db.roundMoney(-0.001), -0), false, 'must normalize -0 to +0');
  assert.equal(db.roundMoney(-1850.55), -1850.55);
  assert.equal(db.roundMoney(NaN), 0);
  assert.equal(db.roundMoney(Infinity), 0);

  // Stress test distributeAmountAcrossItems across prime room counts & tricky amounts
  const amounts = [0.01, 0.02, 0.05, 0.99, 1.00, 10.00, 100.00, 333.33, 999.99, 1000.00, 12345.67, 99999.99];
  const counts = [1, 2, 3, 5, 7, 11, 13];
  for (const amt of amounts) {
    for (const n of counts) {
      const items = Array.from({ length: n }, (_, i) => ({
        id: i + 1,
        weight: (i + 1) * 137.33,
        cap: amt + 500
      }));
      const allocs = db.distributeAmountAcrossItems(amt, items);
      const sumCents = allocs.reduce((s, a) => s + Math.round(a.allocated * 100), 0);
      assert.equal(sumCents, Math.round(amt * 100), `Exact halala mismatch splitting ${amt} across ${n} rooms`);
      for (const a of allocs) {
        assert.ok(a.allocated >= 0, 'Allocated amount must never be negative');
        assert.ok(a.allocated <= a.cap + 0.0001, 'Allocated amount must never exceed cap');
      }
    }
  }

  // Tight uneven caps: room 1 cap=10, room 2 cap=20, room 3 cap=100, distribute 100
  const tight = db.distributeAmountAcrossItems(100, [
    { id: 1, weight: 50, cap: 10 },
    { id: 2, weight: 50, cap: 20 },
    { id: 3, weight: 50, cap: 100 }
  ]);
  assert.deepEqual(tight.map((x) => x.allocated), [10, 20, 70]);

  // Exceeding total cap throws when allowUncapped=false
  assert.throws(() => {
    db.distributeAmountAcrossItems(130.01, [
      { id: 1, weight: 50, cap: 10 },
      { id: 2, weight: 50, cap: 20 },
      { id: 3, weight: 50, cap: 100 }
    ]);
  }, /يتجاوز إجمالي الحد المسموح/);
});

// ============================================================================
// SUITE 2: Individual Daily, Day-Use, Early Checkout, Extension, Transfer & Void
// ============================================================================
test('Suite 2: Individual Daily, Day-Use, Early Checkout, Extensions, Transfers, Deposits & Void — 0.00 halala drift', async () => {
  await withSafeDatabase(async (db, conn) => {
    const day0 = db.getCurrentBusinessDate(); // 2026-08-01
    const r1 = db.addRoom({ room_number: 'D-101', type: 'مفردة', price_per_night: 133.33, monthly_price: 2999.99 });
    const r2 = db.addRoom({ room_number: 'D-102', type: 'مزدوجة', price_per_night: 250.50, monthly_price: 4500.00 });
    const r3 = db.addRoom({ room_number: 'D-103', type: 'جناح', price_per_night: 400.00, monthly_price: 7500.00 });
    const r4 = db.addRoom({ room_number: 'D-104', type: 'مفردة', price_per_night: 199.99, monthly_price: 3500.00 });

    // 2A. Fractional halala daily booking (3 nights x 133.33 = 399.99 - 20.00 discount = 379.99), paid 379.99 + 150 deposit
    const daily1 = db.createReservation({
      guestName: 'أحمد الفردي',
      guestPhone: '0501110001',
      guestIdNumber: '1011110001',
      roomId: r1.id,
      checkInDate: day0,
      checkOutDate: addDays(day0, 3),
      totalPrice: 379.99,
      paidAmount: 379.99,
      depositAmount: 150,
      discountAmount: 20,
      discountReason: 'خصم 3 ليالٍ',
      paymentMethod: 'نقداً',
      userId: 1
    });
    assert.equal(daily1.success, true);
    assert.match(daily1.receiptNumber, /^REC-\d{4}-\d{4}-01$/);

    // 2B. Day-use ('استخدام يومي') must enforce checkOut === checkIn, and collide with same-day booking
    assert.throws(() => {
      db.createReservation({
        guestName: 'خطأ يومي',
        guestPhone: '0501110002',
        roomId: r2.id,
        bookingType: 'استخدام يومي',
        checkInDate: day0,
        checkOutDate: addDays(day0, 1),
        totalPrice: 250.50,
        paidAmount: 250.50
      });
    }, /نفس تاريخ الوصول/);

    const dayUse = db.createReservation({
      guestName: 'سالم استخدام يومي',
      guestPhone: '0501110002',
      roomId: r2.id,
      bookingType: 'استخدام يومي',
      checkInDate: day0,
      checkOutDate: day0,
      totalPrice: 250.50,
      paidAmount: 100.50,
      depositAmount: 50,
      paymentMethod: 'بطاقة / مدى',
      userId: 1
    });
    assert.equal(dayUse.success, true);

    // Checkout Day-Use on same day applying 50 deposit + collecting 100 cash + 25 late fee = 125 collected
    const duOut = db.checkoutReservation(dayUse.reservationId, {
      settleMode: 'collect',
      collectAmount: 125,
      lateCheckoutFee: 25,
      depositDisposition: 'apply',
      paymentMethod: 'نقداً',
      userId: 1
    });
    assert.equal(duOut.success, true);
    assert.equal(duOut.finalTotal, 275.50);
    assert.equal(duOut.depositApplied, 50);
    assert.equal(duOut.paidAmount, 275.50);

    // 2C. Same-day walk-in void cancellation refunds full advance + deposit & frees room back to 'متاحة'
    const voidRes = db.createReservation({
      guestName: 'ملغي نفس اليوم',
      guestPhone: '0501110003',
      roomId: r4.id,
      checkInDate: day0,
      checkOutDate: addDays(day0, 2),
      totalPrice: 399.98,
      paidAmount: 200,
      depositAmount: 100,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });
    const cancelRes = db.cancelReservation(voidRes.reservationId, null, undefined, 1);
    assert.equal(cancelRes.success, true);
    assert.equal(cancelRes.refundDue, 200);
    assert.equal(cancelRes.depositRefunded, 100);
    assert.equal(db.getAllRooms().find((x) => x.id === r4.id).status, 'متاحة');

    // 2D. Advance 1 night (Day 1 = 2026-08-02): Early checkout on daily1 -> strict rate reversion!
    // Consumed: 1 night x 133.33 = 133.33 (20 discount reverted!). Paid = 379.99 -> Refund = 246.66!
    advanceDays(db, 1);
    const prevEarly = db.computeCheckoutSettlement(daily1.reservationId);
    assert.equal(prevEarly.actualNights, 1);
    assert.equal(prevEarly.baseCharge, 133.33);
    assert.equal(prevEarly.discountApplied, 0, 'Strict rate reversion must cancel booking discount');
    assert.equal(prevEarly.netCharge, 133.33);
    assert.equal(prevEarly.difference, -246.66);

    // Retain 50 of 150 deposit for damage, refund remaining 100 deposit + 246.66 stay overpayment
    const earlyOut = db.checkoutReservation(daily1.reservationId, {
      settleMode: 'refund',
      refundAmount: 246.66,
      paymentMethod: 'نقداً',
      depositDisposition: 'retain',
      depositRetainAmount: 50,
      depositRetainReason: 'كسر مصباح الغرفة',
      depositRefundMethod: 'نقداً',
      userId: 1
    });
    assert.equal(earlyOut.success, true);
    assert.equal(earlyOut.depositRetained, 50);
    assert.equal(earlyOut.depositRefunded, 100);
    assert.equal(earlyOut.paidAmount, 133.33);

    // 2E. Room Transfer (upgrade_pay_difference) + Extension + Daily Overpayment Guard + Multi-Segment Checkout
    const day1 = db.getCurrentBusinessDate();
    const xferRes = db.createReservation({
      guestName: 'نزيل النقل والتمديد',
      guestPhone: '0501110004',
      roomId: r4.id, // 199.99/night
      checkInDate: day1,
      checkOutDate: addDays(day1, 4), // 4 nights = 799.96
      totalPrice: 799.96,
      paidAmount: 400,
      paymentMethod: 'نقداً',
      userId: 1
    });

    // Advance 1 night (1 night @ 199.99 in D-104), then upgrade to D-103 (400/night) for remaining 3 nights
    advanceDays(db, 1);
    const xferExec = db.executeRoomTransfer({
      reservationId: xferRes.reservationId,
      targetRoomId: r3.id,
      mode: 'upgrade_pay_difference',
      reasonCategory: 'guest_request',
      reasonDetails: 'ترقية إلى جناح',
      userId: 1,
      userRole: 'Staff'
    });
    assert.equal(xferExec.success, true);
    // Expected total: 199.99 (1 night D-104) + 3 * 400 (D-103) = 1399.99
    assert.equal(xferExec.newTotalPrice, 1399.99);

    // Extend by 1 extra night (+400 -> 1799.99); overpayment above remaining (1399.99) MUST be rejected!
    assert.throws(() => {
      db.extendReservation({
        reservationId: xferRes.reservationId,
        newCheckOutDate: addDays(day1, 5),
        settleAmount: 1500, // exceeds remaining 1399.99!
        paymentMethod: 'نقداً',
        userId: 1
      });
    }, /يتجاوز الرصيد المتبقي/);

    const extOk = db.extendReservation({
      reservationId: xferRes.reservationId,
      newCheckOutDate: addDays(day1, 5),
      settleAmount: 400,
      paymentMethod: 'بطاقة / مدى',
      userId: 1
    });
    assert.equal(extOk.success, true);
    assert.equal(extOk.reservation.total_price, 1799.99);

    // Advance remaining 4 nights to scheduled checkout (total 5 nights: 1 @ 199.99 + 4 @ 400 = 1799.99)
    advanceDays(db, 4);
    const xferPrev = db.computeCheckoutSettlement(xferRes.reservationId);
    assert.equal(xferPrev.actualNights, 5);
    assert.equal(xferPrev.netCharge, 1799.99);
    assert.equal(xferPrev.paidAmount, 800);
    assert.equal(xferPrev.difference, 999.99);

    const xferOut = db.checkoutReservation(xferRes.reservationId, {
      settleMode: 'collect',
      collectAmount: 999.99,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });
    assert.equal(xferOut.success, true);

    // Verify Room Revenue Stats split transferred segment cleanly: D-104 gets 199.99, D-103 gets 1600.00!
    const statsR4 = db.getRoomRevenueStats(r4.id);
    const statsR3 = db.getRoomRevenueStats(r3.id);
    assert.equal(statsR4.total_expected, 199.99);
    assert.equal(statsR3.total_expected, 1600.00);
    assert.equal(round2(statsR4.total_expected + statsR3.total_expected), 1799.99);

    assertGlobalZeroDriftAccounting(db, conn, 'suite-2-daily-dayuse-transfer');
  }, { businessDate: '2026-08-01' });
});

// ============================================================================
// SUITE 3: Individual Monthly Bookings (Calendar Clamping, Leap Year,
//          Overdue Running Total, Multi-Month Extensions & Early Checkout RBAC)
// ============================================================================
test('Suite 3: Individual Monthly — Calendar clamping, leap year, overdue running_total, extensions & early checkout RBAC', async () => {
  await withSafeDatabase(async (db, conn) => {
    const ipcMain = new FakeIpcMain();
    const deps = createFakeDeps();
    registerAllIpcHandlers(ipcMain, deps);

    const rm1 = db.addRoom({ room_number: 'M-201', type: 'غرفة شهري', price_per_night: 200, monthly_price: 3000 });
    const rm2 = db.addRoom({ room_number: 'M-202', type: 'غرفة شهري', price_per_night: 200, monthly_price: 3000 });
    const rm3 = db.addRoom({ room_number: 'M-203', type: 'غرفة شهري', price_per_night: 200, monthly_price: 3000 });

    // 3A. Month-end clamping in leap year 2028: 2028-01-31 -> 2028-02-29 (29 days, flat 3,000 SAR)
    const leapRes = db.createReservation({
      guestName: 'نزيل سنة كبيسة',
      guestPhone: '0502220001',
      roomId: rm1.id,
      bookingType: 'حجز شهري',
      checkInDate: '2028-01-31',
      monthsCount: 1,
      paidAmount: 1500,
      paymentMethod: 'نقداً',
      userId: 1
    });
    const leapRow = db.getReservationById(leapRes.reservationId);
    assert.equal(leapRow.check_out_date, '2028-02-29');
    assert.equal(leapRow.total_price, 3000);
    // Cancel future leap booking cleanly to keep room free
    db.cancelReservation(leapRes.reservationId, null, undefined, 1);

    // 3B. Active 1-month booking (2026-08-01 -> 2026-09-01), monthly=3000, daily=200, discount=200/mo -> 2800
    const mRes = db.createReservation({
      guestName: 'نزيل شهري 1',
      guestPhone: '0502220002',
      roomId: rm2.id,
      bookingType: 'حجز شهري',
      checkInDate: '2026-08-01',
      monthsCount: 1,
      discountAmount: 200,
      discountReason: 'خصم شهري',
      paidAmount: 2800,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });

    // Extend by 1 month (2026-09-01 -> 2026-10-01) with 100 discount (= 2900), unpaid initially, then pay in 2 splits
    const mExt = db.extendReservation({
      reservationId: mRes.reservationId,
      newCheckOutDate: '2026-10-01',
      discountAmount: 100,
      settleAmount: 0,
      userId: 1
    });
    assert.equal(mExt.success, true);
    assert.equal(mExt.additionalCost, 2900);
    const periods = db.getMonthlyBillingPeriods(mRes.reservationId);
    assert.equal(periods.length, 2);
    assert.equal(periods[0].remaining, 0);
    assert.equal(periods[1].remaining, 2900);

    // Pay period 2 in 2 installments -> verify sub-receipt numbers -02 and -03
    const p2a = db.addPaymentToReservation({
      reservationId: mRes.reservationId,
      amount: 1400,
      paymentMethod: 'نقداً',
      monthlyPeriodId: periods[1].id,
      userId: 1
    });
    const p2b = db.addPaymentToReservation({
      reservationId: mRes.reservationId,
      amount: 1500,
      paymentMethod: 'بطاقة / مدى',
      monthlyPeriodId: periods[1].id,
      userId: 1
    });
    assert.match(p2a.receiptNumber, /-02$/);
    assert.match(p2b.receiptNumber, /-03$/);

    // 3C. Active 1-month booking on rm3 -> test OVERDUE running_total consistency!
    const mOverdue = db.createReservation({
      guestName: 'نزيل شهري متأخر',
      guestPhone: '0502220003',
      roomId: rm3.id,
      bookingType: 'حجز شهري',
      checkInDate: '2026-08-01',
      monthsCount: 1,
      paidAmount: 3000,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });

    // Advance 33 days: 2026-08-01 -> 2026-09-03 (2 days overdue past 2026-09-01)
    advanceDays(db, 33);
    assert.equal(db.getCurrentBusinessDate(), '2026-09-03');

    // Overdue monthly running_total MUST be 3,000 + (2 * 200) = 3,400 (NOT 33 * 200 = 6,600!)
    const overdueRow = db.getReservationById(mOverdue.reservationId);
    assert.equal(overdueRow.running_total, 3400, 'Overdue monthly running_total must be monthly package + overdue nights * dailyRate');

    // 3D. Early checkout RBAC on mRes (currently at 2026-09-03, booked until 2026-10-01 -> early!)
    deps.session.currentUser = { id: 2, username: 'staff', role: 'User' };
    const staffPrev = await ipcMain.invoke('reservations:checkout-preview', {}, mRes.reservationId, {
      checkoutPolicy: 'actual',
      discountAmount: 500
    });
    assert.equal(staffPrev.success, true);
    assert.equal(staffPrev.data.canChoosePolicy, false);
    assert.equal(staffPrev.data.contractValue, 5700);
    assert.equal(staffPrev.data.contractValueMismatch, false);

    // Staff attempting 'actual' checkout MUST be forced to 'contract' (5700, paid 5700 -> settled)
    const staffOut = await ipcMain.invoke('reservations:checkout', {}, mRes.reservationId, {
      checkoutPolicy: 'actual',
      checkoutPolicyReason: 'محاولة موظف',
      settleMode: 'defer'
    });
    assert.equal(staffOut.success, true);
    assert.equal(staffOut.checkoutPolicy, 'contract');
    assert.equal(staffOut.finalTotal, 5700);
    assert.equal(staffOut.bookedCheckOutDate, '2026-10-01');

    assertGlobalZeroDriftAccounting(db, conn, 'suite-3-individual-monthly');
  }, { businessDate: '2026-08-01' });
});

// ============================================================================
// SUITE 4: Corporate Multi-Room Reservations — Regression & Edge-Case Audit
//          (Extensions, Partial Days, Indivisible Multi-Month Discount,
//           Overdue Monthly Consistency, Cycle Payment Overflow & Refunds,
//           Add-Room Cycle Sync, 0-SAR Custom Waiver, Internal Rebalancing)
// ============================================================================
test('Suite 4: Corporate Groups — Monthly extensions (full + partial days), indivisible discounts, overdue parity, cycle overflow/refunds, 0-SAR waiver & internal rebalancing', async () => {
  await withSafeDatabase(async (db, conn) => {
    const day0 = db.getCurrentBusinessDate(); // 2026-08-01
    const rooms = [];
    for (let i = 1; i <= 8; i++) {
      rooms.push(db.addRoom({
        room_number: `C-${300 + i}`,
        type: 'وحدة شركات',
        price_per_night: 200,
        monthly_price: 3000
      }));
    }

    const comp = db.addCustomer({
      name: 'عميل الدقة المحاسبية',
      phone: '0553334445',
      id_number: '1033445566',
      nationality: 'سعودي'
    });

    // 4A. Indivisible multi-month group discount: 2 rooms x 3 months x 3000 = 18,000 - 200 discount (100/room / 3 months = 33.333...)
    const grpDisc = db.createGroupReservation({
      guestId: comp.id,
      bookingType: 'حجز شهري',
      checkInDate: day0,
      monthsCount: 3,
      rooms: [
        { roomId: rooms[0].id, monthlyPrice: 3000 },
        { roomId: rooms[1].id, monthlyPrice: 3000 }
      ],
      groupDiscountAmount: 200,
      groupDiscountReason: 'خصم 3 أشهر غير قابل للقسمة على 3',
      paidAmount: 17800,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });
    assert.equal(grpDisc.grandTotal, 17800);
    // Verify ZERO halala drift in monthly_stay_periods for both rooms!
    for (const rid of grpDisc.reservationIds) {
      const sumRow = conn.queryOne('SELECT SUM(gross_amount) AS g, SUM(discount_amount) AS d, SUM(net_amount) AS n FROM monthly_stay_periods WHERE reservation_id = ?', [rid]);
      assert.equal(round2(sumRow.g), 9000);
      assert.equal(round2(sumRow.d), 100, '3-month discount sum must equal exact 100.00 (not 99.99)');
      assert.equal(round2(sumRow.n), 8900, '3-month net sum must equal exact 8900.00 (not 8900.01)');
    }

    // 4B. Corporate Monthly Partial-Day Extension + Full-Month Extension:
    //     Book 2 rooms x 1 month (6,000), UNPAID -> Extend +1 month (6,000) & pay 9,000 (overflows Cycle 2 into Cycle 1!)
    //     -> Extend +5 extra days at daily rate (2 * 5 * 200 = 2,000) -> Total = 14,000!
    const grpExt = db.createGroupReservation({
      guestId: comp.id,
      bookingType: 'حجز شهري',
      checkInDate: day0,
      monthsCount: 1,
      rooms: [
        { roomId: rooms[2].id, monthlyPrice: 3000 },
        { roomId: rooms[3].id, monthlyPrice: 3000 }
      ],
      paidAmount: 0,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });

    // Full-month extension (+1 month -> 2026-10-01) with 9,000 SAR payment (> cycle 2 cost 6,000!)
    const extFull = db.extendGroupReservation({
      groupId: grpExt.groupId,
      extendMonths: 1,
      additionalPaidAmount: 9000,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });
    assert.equal(extFull.success, true);
    assert.equal(extFull.newCheckOutDate, '2026-10-01');

    // Verify monthly_stay_periods dates are valid ISO (NEVER 'undefined')!
    for (const rid of grpExt.reservationIds) {
      const mps = conn.queryAll('SELECT * FROM monthly_stay_periods WHERE reservation_id = ? ORDER BY period_index ASC', [rid]);
      assert.equal(mps.length, 2);
      assert.equal(mps[0].period_start_date, '2026-08-01');
      assert.equal(mps[0].period_end_date, '2026-09-01');
      assert.equal(mps[1].period_start_date, '2026-09-01');
      assert.equal(mps[1].period_end_date, '2026-10-01');
    }

    // Verify cycle payment overflow spilled cleanly: Cycle 2 capped at 6,000 paid, remaining 3,000 credited to Cycle 1!
    let detailExt = db.getReservationGroupById(grpExt.groupId);
    assert.equal(detailExt.billingCycles.length, 2);
    assert.equal(detailExt.billingCycles[1].paidAmount, 6000, 'Cycle 2 paidAmount must be capped at its net 6,000');
    assert.equal(detailExt.billingCycles[1].remainingBalance, 0);
    assert.equal(detailExt.billingCycles[0].paidAmount, 3000, 'Overflow 3,000 must spill FIFO to unpaid Cycle 1');
    assert.equal(detailExt.billingCycles[0].remainingBalance, 3000);
    assert.equal(
      round2(detailExt.billingCycles.reduce((s, c) => s + c.paidAmount, 0)),
      detailExt.financials.totalPaid,
      'SUM(billingCycles.paidAmount) must equal financials.totalPaid'
    );

    // Now extend by 5 PARTIAL DAYS (2026-10-01 -> 2026-10-06): 2 rooms x 5 days x 200 = +2,000 SAR!
    const extPartial = db.extendGroupReservation({
      groupId: grpExt.groupId,
      newCheckOutDate: '2026-10-06',
      additionalPaidAmount: 2000,
      paymentMethod: 'نقداً',
      userId: 1
    });
    assert.equal(extPartial.success, true);
    assert.equal(extPartial.totalAddedCost, 2000);

    // Verify partial_nights rows were ACTUALLY inserted into monthly_stay_periods and checkout contract value includes them (14,000)!
    for (const rid of grpExt.reservationIds) {
      const partialPeriod = conn.queryOne("SELECT * FROM monthly_stay_periods WHERE reservation_id = ? AND period_kind = 'partial_nights'", [rid]);
      assert.ok(partialPeriod, 'Partial-night corporate monthly extension MUST insert partial_nights period');
      assert.equal(partialPeriod.period_start_date, '2026-10-01');
      assert.equal(partialPeriod.period_end_date, '2026-10-06');
      assert.equal(partialPeriod.net_amount, 1000);
    }

    // 4C. Add a 3rd room via addRoomsToGroup -> billingCycles netAmount MUST stay reconciled with grandTotal!
    const grpAdd = db.createGroupReservation({
      guestId: comp.id,
      bookingType: 'عادي',
      checkInDate: day0,
      checkOutDate: addDays(day0, 2),
      rooms: [{ roomId: rooms[4].id, customNightlyPrice: 200 }],
      paidAmount: 400,
      paymentMethod: 'نقداً',
      userId: 1
    });
    db.addRoomsToGroup(grpAdd.groupId, [{ roomId: rooms[5].id, customNightlyPrice: 250 }], { userId: 1 });
    const addDetail = db.getReservationGroupById(grpAdd.groupId);
    assert.equal(addDetail.financials.grandTotal, 900);
    assert.equal(
      round2(addDetail.billingCycles.reduce((s, c) => s + c.netAmount, 0)),
      900,
      'SUM(billingCycles.netAmount) must equal grandTotal after addRoomsToGroup'
    );

    // 4D. Cross-room internal rebalancing ('تسوية داخلية') + Zero distortion in Invoice, Shift Audit & Night Audit
    //     grpAdd: Room 4 (400 total, paid 400), Room 5 (500 total, paid 0).
    //     Now checkout on Day 1 (early -> 1 night consumed: Room 4 = 200 [overpaid +200], Room 5 = 250 [owes 250]).
    //     Net due = 50 SAR! Internal rebalancing MUST shift 200 from Room 4 -> Room 5 silently!
    const day1 = advanceDays(db, 1);
    const rebPrev = db.previewGroupCheckout(grpAdd.groupId, { settlementMode: 'actual' });
    assert.equal(rebPrev.adjustedActiveTotal, 450);
    assert.equal(rebPrev.activePaid, 400);
    assert.equal(rebPrev.netDueAtCheckout, 50);
    assert.equal(rebPrev.refundDueFromOverpayment, 0);

    const rebOut = db.checkoutGroupReservation(grpAdd.groupId, {
      settlementMode: 'actual',
      paidNow: 50,
      paymentMethod: 'نقداً',
      userId: 1
    });
    assert.equal(rebOut.success, true);
    assert.equal(rebOut.remainingBalance, 0);

    // Verify internal rebalancing rows exist and net to 0, but DO NOT distort corporate invoice OR Shift Audit OR Night Audit!
    const internalRows = conn.queryAll("SELECT * FROM payments WHERE payment_method = 'تسوية داخلية'");
    assert.equal(internalRows.length, 2, 'Cross-room rebalancing must create paired -200 and +200 rows');
    const rebDetail = db.getReservationGroupById(grpAdd.groupId);
    assert.equal(rebDetail.individualPayments.length, 0, 'Internal rebalancing must NOT appear as customer individual receipts');
    assert.equal(rebDetail.financials.totalCollected, 450, 'Internal rebalancing must NOT inflate totalCollected');
    assert.equal(rebDetail.financials.totalRefunded, 0, 'Internal rebalancing must NOT create fake totalRefunded');

    const auditDay1 = db.getShiftAuditReport(day1, day1);
    assert.equal(auditDay1.financials.totalRevenue, 50);
    assert.equal(auditDay1.payments.length, 1);

    // Run Night Audit on day1 and assert payment_count === 1 (NOT 3!), paymentsCollected === 50 (NOT 250!), paymentsRefunded === 0!
    const naDay1 = db.runNightAudit(1, day1);
    assert.equal(naDay1.audit.payment_count, 1, 'Night audit must exclude تسوية داخلية from payment_count');
    assert.equal(naDay1.audit.payment_net, 50);
    const naSummary = JSON.parse(naDay1.audit.summary_json);
    assert.equal(naSummary.paymentsCollected, 50, 'Night audit must exclude تسوية داخلية from paymentsCollected');
    assert.equal(naSummary.paymentsRefunded, 0, 'Night audit must exclude تسوية داخلية from paymentsRefunded');
    assert.equal(naSummary.paymentsByMethod['تسوية داخلية'], undefined, 'Night audit must exclude تسوية داخلية from paymentsByMethod');

    // 4E. 0-SAR Custom Agreed Settlement (Admin full waiver/comp) -> refunds all paid & marks 'مدفوع بالكامل'
    const grpZero = db.createGroupReservation({
      guestId: comp.id,
      bookingType: 'عادي',
      checkInDate: db.getCurrentBusinessDate(),
      checkOutDate: addDays(db.getCurrentBusinessDate(), 2),
      rooms: [
        { roomId: rooms[6].id, customNightlyPrice: 200 },
        { roomId: rooms[7].id, customNightlyPrice: 200 }
      ],
      paidAmount: 800,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });
    const zeroOut = db.checkoutGroupReservation(grpZero.groupId, {
      settlementMode: 'custom',
      customTotalAmount: 0,
      settlementReason: 'إعفاء كامل بموافقة الإدارة بسبب عطل كهربائي',
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });
    assert.equal(zeroOut.success, true);
    assert.equal(zeroOut.adjustedActiveTotal, 0);
    assert.equal(zeroOut.refundedAmount, 800);
    const zeroDetail = db.getReservationGroupById(grpZero.groupId);
    assert.equal(zeroDetail.financials.paymentStatus, 'مدفوع بالكامل');
    assert.equal(zeroDetail.rooms.every((r) => r.payment_status === 'مدفوع بالكامل'), true);
    assert.equal(
      round2(zeroDetail.billingCycles.reduce((s, c) => s + c.paidAmount, 0)),
      0,
      'Refunded group billingCycles paidAmount must reconcile down to 0'
    );

    // 4F. Overdue Monthly Corporate Group Parity:
    //     Advance to 2026-10-08 (2 days past grpExt's 2026-10-06 checkout date!)
    //     grpExt total stored = 14,000 + (2 rooms x 2 overdue days x 200 = 800) = 14,800!
    //     Both getReservationGroupById AND previewGroupCheckout MUST agree on 14,800 (NOT 68 * 200 * 2 = 27,200)!
    const daysToOct8 = db.countNights(db.getCurrentBusinessDate(), '2026-10-08');
    advanceDays(db, daysToOct8);
    assert.equal(db.getCurrentBusinessDate(), '2026-10-08');

    const overdueGroupDetail = db.getReservationGroupById(grpExt.groupId);
    const overdueGroupPrev = db.previewGroupCheckout(grpExt.groupId);
    assert.equal(overdueGroupDetail.financials.grandTotal, 14800, 'Overdue monthly corporate folio must equal stored + overdue nights * dailyRate');
    assert.equal(overdueGroupPrev.adjustedActiveTotal, 14800, 'Overdue monthly corporate checkout preview must match folio to exact halala');
    assert.equal(overdueGroupPrev.netDueAtCheckout, 3800); // 14,800 - 11,000 paid

    const overdueOut = db.checkoutGroupReservation(grpExt.groupId, {
      paidNow: 3800,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });
    assert.equal(overdueOut.success, true);
    assert.equal(overdueOut.remainingBalance, 0);

    // Checkout grpDisc early (2026-08-01 -> 2026-10-08 = 2 full months + 7 days -> 2*3000 + 7*200 = 7400/room = 14800 total, paid 17800 -> refund 3000!)
    const discActualPrev = db.previewGroupCheckout(grpDisc.groupId, { settlementMode: 'actual' });
    assert.equal(discActualPrev.actualStayTotal, 14800);
    assert.equal(discActualPrev.refundDueFromOverpayment, 3000);
    const discActualOut = db.checkoutGroupReservation(grpDisc.groupId, {
      settlementMode: 'actual',
      settlementReason: 'انتهاء المشروع قبل نهاية الشهر الثالث',
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });
    assert.equal(discActualOut.success, true);
    assert.equal(discActualOut.refundedAmount, 3000);

    assertGlobalZeroDriftAccounting(db, conn, 'suite-4-corporate-edge-cases');
  }, { businessDate: '2026-08-01' });
});

// ============================================================================
// SUITE 5: Invoice Recording, Voucher/Receipt/Account Numbers & Rendered HTML
//          (Zero 15% VAT on Corporate, Single vs Multi-Cycle Receipts, Branding)
// ============================================================================
test('Suite 5: Invoice recording, voucher/receipt/account numbers, branding CR/VAT profiles & rendered corporate invoice HTML verification', async () => {
  await withSafeDatabase(async (db, conn) => {
    const day0 = db.getCurrentBusinessDate(); // 2026-08-01
    const rooms = db.getAllRooms().slice(0, 4);
    for (const rm of rooms) {
      db.updateRoom({ id: rm.id, room_number: rm.room_number, type: rm.type, price_per_night: 200, monthly_price: 3000, status: rm.status });
    }

    const company = db.addCustomer({
      name: 'عميل البناء الحديثة',
      phone: '0557778889',
      id_number: '1077889900',
      nationality: 'سعودي'
    });

    // Group 1: 3 months booked TOGETHER upfront -> 1 single cycle receipt
    const g1 = db.createGroupReservation({
      guestId: company.id,
      bookingType: 'حجز شهري',
      checkInDate: day0,
      monthsCount: 3,
      rooms: [
        { roomId: rooms[0].id, monthlyPrice: 3000, guestName: 'مهندس 1' },
        { roomId: rooms[1].id, monthlyPrice: 3000, guestName: 'مهندس 2' }
      ],
      groupDiscountAmount: 600,
      groupDiscountReason: 'خصم 3 أشهر مقدم',
      paidAmount: 17400,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });

    // Group 2: 1+1+1 month-by-month -> 3 separate cycle receipts + 1 consolidated statement
    const g2 = db.createGroupReservation({
      guestId: company.id,
      bookingType: 'حجز شهري',
      checkInDate: day0,
      monthsCount: 1,
      rooms: [
        { roomId: rooms[2].id, monthlyPrice: 3000, guestName: 'فني 1' },
        { roomId: rooms[3].id, monthlyPrice: 3000, guestName: 'فني 2' }
      ],
      paidAmount: 6000,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });
    const g2Ext2 = db.extendGroupReservation({ groupId: g2.groupId, extendMonths: 1, additionalPaidAmount: 6000, paymentMethod: 'نقداً', userId: 1 });
    const g2Ext3 = db.extendGroupReservation({ groupId: g2.groupId, extendMonths: 1, additionalPaidAmount: 3000, paymentMethod: 'بطاقة / مدى', userId: 1 });

    // Verify all receipt & document numbers
    const inv1 = db.getGroupInvoiceData(g1.groupId);
    const inv2 = db.getGroupInvoiceData(g2.groupId);
    assert.match(inv1.invoiceNumber, /^SND-GRP-\d{4}-00001$/);
    assert.match(inv2.invoiceNumber, /^SND-GRP-\d{4}-00002$/);
    assert.match(g1.groupCode, /^GRP-\d{4}-0001$/);
    assert.match(g2.groupCode, /^GRP-\d{4}-0002$/);
    assert.match(g1.masterReceiptNumber, /^GREC-\d{4}-0001-01$/);
    assert.match(g2.masterReceiptNumber, /^GREC-\d{4}-0002-01$/);
    assert.match(g2Ext2.masterReceiptNumber, /^GREC-\d{4}-0002-02$/);
    assert.match(g2Ext3.masterReceiptNumber, /^GREC-\d{4}-0002-03$/);

    // Verify every individual child payment can be retrieved via getPaymentReceipt by both receipt_number and id
    const allChildPay = conn.queryAll('SELECT id, receipt_number, amount FROM payments ORDER BY id ASC');
    for (const cp of allChildPay) {
      const byNo = db.getPaymentReceipt(cp.receipt_number);
      const byId = db.getPaymentReceipt(cp.id);
      assert.ok(byNo && byId, `Receipt lookup failed for ${cp.receipt_number}`);
      assert.equal(byNo.receipt_number, cp.receipt_number);
      assert.equal(byId.amount, cp.amount);
    }

    // Execute real dashboard-companies.js invoice HTML renderer inside sandboxed VM to verify UI output!
    const elements = new Map();
    const makeEl = (id) => {
      const listeners = new Map();
      const el = {
        id,
        innerHTML: '',
        textContent: '',
        value: '',
        style: {},
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
        addEventListener(ev, fn) {
          const list = listeners.get(ev) || [];
          list.push(fn);
          listeners.set(ev, list);
        },
        _dispatch(ev, evtObj) {
          for (const fn of (listeners.get(ev) || [])) fn(evtObj);
        },
        querySelector: () => null,
        querySelectorAll: () => [],
        focus() {}
      };
      elements.set(id, el);
      return el;
    };
    for (const id of [
      'corp-invoice-modal', 'corp-invoice-printable', 'corp-inv-subtitle',
      'corp-inv-tabs-bar', 'corp-inv-tabs-container', 'corp-inv-active-tab-indicator',
      'corp-inv-brand-profile', 'companies-table-body', 'groups-table-body',
      'corp-booking-modal'
    ]) {
      makeEl(id);
    }

    const brandingJson = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'branding.json'), 'utf8'));
    const activeBrand = brandingJson.brands[brandingJson.activeBrand];
    assert.ok(activeBrand.crNumber, 'Active brand must have daily CR number');
    assert.ok(activeBrand.monthlyCrNumber, 'Active brand must have monthly CR number');
    assert.equal(activeBrand.monthlyVatNumber || '', '', 'Monthly branding profile must have empty VAT number');

    let invoiceDataMap = { [g1.groupId]: inv1, [g2.groupId]: inv2 };
    const sandboxWindow = {
      DashboardApp: {
        State: { businessDate: day0 },
        Helpers: {
          getActiveBrand: () => activeBrand,
          getHotelTimezone: () => 'Asia/Riyadh',
          getLocalDateString: () => day0,
          roundMoney: round2,
          escapeHtml: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
          showToast: () => {}
        }
      },
      api: {
        getGroupInvoiceData: async (gid) => ({ success: true, data: invoiceDataMap[gid] }),
        getReceiptStayPolicies: async () => ({ success: true, data: db.getReceiptStayPolicies() })
      },
      addEventListener() {}
    };
    const sandboxDoc = {
      readyState: 'complete',
      getElementById: (id) => elements.get(id) || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      createElement: () => makeEl('dyn'),
      body: { insertAdjacentHTML() {}, appendChild() {} }
    };
    const groupsCode = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/dashboard-groups.js'), 'utf8');
    vm.runInNewContext(groupsCode, {
      window: sandboxWindow,
      document: sandboxDoc,
      console,
      Intl,
      Date,
      Math,
      Number,
      String,
      Boolean,
      Array,
      Object,
      Set,
      Map,
      JSON,
      parseInt,
      parseFloat,
      isNaN,
      setTimeout: () => 0,
      clearTimeout: () => {}
    });

    const visibleText = (html) => String(html || '')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<[^>]+>/g, ' ');

    // Render Group 1 (3 months upfront): MUST have ZERO VAT, hidden tabs bar, exact 17,400 net, company name/phone/address
    await sandboxWindow.DashboardApp.Helpers.openGroupInvoiceModal(g1.groupId);
    const html1 = elements.get('corp-invoice-printable').innerHTML;
    const text1 = visibleText(html1);
    assert.equal(elements.get('corp-inv-tabs-bar').style.display, 'none', '3 months booked together must hide cycle tabs bar');
    assert.ok(html1.includes(inv1.invoiceNumber), 'Invoice HTML must display SND-GRP document number');
    assert.ok(html1.includes(g1.groupCode), 'Invoice HTML must display GRP code');
    assert.ok(html1.includes(g1.masterReceiptNumber), 'Invoice HTML must display GREC master receipt number');
    assert.ok(html1.includes('عميل البناء الحديثة'), 'Invoice HTML must display customer name');
    assert.ok(html1.includes('0557778889'), 'Invoice HTML must display customer phone');
    assert.ok(html1.includes('1077889900'), 'Invoice HTML must display customer ID number');
    assert.ok(html1.includes('18,000.00'), 'Invoice HTML must display exact gross subtotal');
    assert.ok(html1.includes('600.00'), 'Invoice HTML must display exact discount');
    assert.ok(html1.includes('17,400.00'), 'Invoice HTML must display exact net total & paid');
    assert.equal(/15%|ضريبة القيمة المضافة|الرقم الضريبي|\bVAT\b/i.test(text1), false, 'Corporate invoice visible text must have ZERO 15% VAT / tax lines');

    // Render Group 2 (1+1+1 extensions): MUST show tabs bar with 3 cycle tabs + consolidated tab, exact 18,000 / 15,000 / 3,000
    await sandboxWindow.DashboardApp.Helpers.openGroupInvoiceModal(g2.groupId);
    const html2 = elements.get('corp-invoice-printable').innerHTML;
    const text2 = visibleText(html2);
    const tabsHtml = elements.get('corp-inv-tabs-container').innerHTML;
    assert.equal(elements.get('corp-inv-tabs-bar').style.display, 'flex', '1+1+1 extensions must show cycle tabs bar');
    assert.ok(tabsHtml.includes('سند الشهر 1'));
    assert.ok(tabsHtml.includes('سند الشهر 2'));
    assert.ok(tabsHtml.includes('سند الشهر 3'));
    assert.ok(tabsHtml.includes('كشف الحساب المجمع للكل'));
    assert.ok(html2.includes('18,000.00'), 'Consolidated 1+1+1 statement must show 18,000.00 total');
    assert.ok(html2.includes('15,000.00'), 'Consolidated 1+1+1 statement must show 15,000.00 paid');
    assert.ok(html2.includes('3,000.00'), 'Consolidated 1+1+1 statement must show 3,000.00 remaining');
    assert.equal(/15%|ضريبة القيمة المضافة|الرقم الضريبي|\bVAT\b/i.test(text2), false, 'Consolidated corporate statement must have ZERO 15% VAT');

    // Click Cycle 3 tab (index 2) and assert single-cycle receipt shows ONLY Month 3 (6,000 net / 3,000 paid / 3,000 remaining & GREC-...-03)!
    elements.get('corp-inv-tabs-container')._dispatch('click', {
      target: { closest: () => ({ dataset: { corpCycleIndex: '2' } }) }
    });
    const htmlCycle3 = elements.get('corp-invoice-printable').innerHTML;
    const textCycle3 = visibleText(htmlCycle3);
    assert.ok(htmlCycle3.includes('سند الشهر 3'), 'Single cycle tab must display Month 3 badge');
    assert.ok(htmlCycle3.includes(g2Ext3.masterReceiptNumber), 'Single cycle tab must display Month 3 GREC receipt number');
    assert.ok(htmlCycle3.includes('6,000.00'), 'Single cycle tab must show 6,000.00 net for Month 3');
    assert.ok(htmlCycle3.includes('3,000.00'), 'Single cycle tab must show 3,000.00 paid & remaining for Month 3');
    assert.equal(/15%|ضريبة القيمة المضافة|الرقم الضريبي|\bVAT\b/i.test(textCycle3), false, 'Single cycle receipt must have ZERO 15% VAT');

    assertGlobalZeroDriftAccounting(db, conn, 'suite-5-invoices-vouchers-html');
  }, { businessDate: '2026-08-01' });
});

// ============================================================================
// SUITE 6: 5-Day Full-Hotel End-to-End Multi-Entity Stress Simulation
//          (Every booking type + Daily Night Audits + Shift Audit Range Parity)
// ============================================================================
test('Suite 6: 5-Day full-hotel end-to-end simulation — every booking type, daily Night Audits & 5-day Shift Audit range match to 0.00 halala', async () => {
  await withSafeDatabase(async (db, conn) => {
    const rooms = [];
    for (let i = 1; i <= 12; i++) {
      rooms.push(db.addRoom({
        room_number: `SIM-${400 + i}`,
        type: i <= 6 ? 'مفردة' : 'جناح',
        price_per_night: i <= 6 ? 200 : 350,
        monthly_price: i <= 6 ? 3000 : 5000
      }));
    }
    const comp1 = db.addCustomer({ name: 'عميل المحاكاة الأولى', phone: '0550001001', id_number: '1000001001' });
    const comp2 = db.addCustomer({ name: 'عميل المحاكاة الثانية', phone: '0550002002', id_number: '1000002002' });

    const dayDates = [];
    const dayAuditSnapshots = [];

    // ---------------- DAY 1 (2026-08-01) ----------------
    const d1 = db.getCurrentBusinessDate();
    dayDates.push(d1);

    // 1) Individual daily: 3 nights @ 200 = 600, paid 300 cash + 100 cash deposit
    const indDaily = db.createReservation({
      guestName: 'نزيل محاكاة يومي',
      guestPhone: '0509000001',
      roomId: rooms[0].id,
      checkInDate: d1,
      checkOutDate: addDays(d1, 3),
      totalPrice: 600,
      paidAmount: 300,
      depositAmount: 100,
      paymentMethod: 'نقداً',
      userId: 1
    });

    // 2) Individual open contract: 200/night, advance credit 1000 transfer
    const indOpen = db.createReservation({
      guestName: 'نزيل محاكاة مفتوح',
      guestPhone: '0509000002',
      roomId: rooms[1].id,
      bookingType: 'عقد مفتوح',
      checkInDate: d1,
      totalPrice: 0,
      paidAmount: 1000,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });

    // 3) Individual monthly: 1 month @ 3000, paid 1500 card + 500 cash deposit
    const indMonthly = db.createReservation({
      guestName: 'نزيل محاكاة شهري',
      guestPhone: '0509000003',
      roomId: rooms[2].id,
      bookingType: 'حجز شهري',
      checkInDate: d1,
      monthsCount: 1,
      paidAmount: 1500,
      depositAmount: 500,
      paymentMethod: 'بطاقة / مدى',
      userId: 1
    });

    // 4) 3-room corporate monthly group: 3 rooms x 3000 = 9000, paid 9000 transfer + 900 cash deposit
    const corpMonthly = db.createGroupReservation({
      guestId: comp1.id,
      bookingType: 'حجز شهري',
      checkInDate: d1,
      monthsCount: 1,
      rooms: [
        { roomId: rooms[3].id, monthlyPrice: 3000, guestName: 'موظف أ' },
        { roomId: rooms[4].id, monthlyPrice: 3000, guestName: 'موظف ب' },
        { roomId: rooms[5].id, monthlyPrice: 3000, guestName: 'موظف ج' }
      ],
      paidAmount: 9000,
      depositAmount: 900,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });

    // 5) 2-room corporate daily group: 2 rooms x 4 nights x 350 = 2800 - 200 disc = 2600, paid 1300 cash
    const corpDaily = db.createGroupReservation({
      guestId: comp2.id,
      bookingType: 'عادي',
      checkInDate: d1,
      checkOutDate: addDays(d1, 4),
      rooms: [
        { roomId: rooms[6].id, customNightlyPrice: 350 },
        { roomId: rooms[7].id, customNightlyPrice: 350 }
      ],
      groupDiscountAmount: 200,
      groupDiscountReason: 'خصم مجموعة يومي',
      paidAmount: 1300,
      paymentMethod: 'نقداً',
      userId: 1
    });

    // Verify Day 1 Shift Audit consolidation & exact totals
    const shiftD1 = db.getShiftAuditReport(d1, d1);
    assert.equal(shiftD1.financials.totalRevenue, 13100); // 300 + 1000 + 1500 + 9000 + 1300
    assert.equal(shiftD1.financials.cashTotal, 1600);
    assert.equal(shiftD1.financials.cardTotal, 1500);
    assert.equal(shiftD1.financials.transferTotal, 10000);
    assert.equal(shiftD1.financials.depositActivity.collected, 1500); // 100 + 500 + 900
    // Consolidated payments: 3 individual + 2 corporate groups = 5 (NOT 8!)
    assert.equal(shiftD1.payments.length, 5);
    assert.equal(shiftD1.transactions.length, 5);
    assertGlobalZeroDriftAccounting(db, conn, 'sim-day1');
    dayAuditSnapshots.push({ date: d1, shift: shiftD1, night: db.runNightAudit(1, d1) });

    // ---------------- DAY 2 (2026-08-02) ----------------
    const d2 = db.getCurrentBusinessDate();
    dayDates.push(d2);

    // Individual daily pays remaining 300 by card; individual monthly pays remaining 1500 by transfer
    db.addPaymentToReservation({ reservationId: indDaily.reservationId, amount: 300, paymentMethod: 'بطاقة / مدى', userId: 1 });
    const mPeriods = db.getMonthlyBillingPeriods(indMonthly.reservationId);
    db.addPaymentToReservation({ reservationId: indMonthly.reservationId, amount: 1500, paymentMethod: 'تحويل بنكي', monthlyPeriodId: mPeriods[0].id, userId: 1 });

    // Same-day day-use on room 9 (paid 350 cash) + checked out same day
    const du2 = db.createReservation({
      guestName: 'استخدام يومي يوم 2',
      guestPhone: '0509000004',
      roomId: rooms[8].id,
      bookingType: 'استخدام يومي',
      checkInDate: d2,
      checkOutDate: d2,
      totalPrice: 350,
      paidAmount: 350,
      paymentMethod: 'نقداً',
      userId: 1
    });
    db.checkoutReservation(du2.reservationId, { settleMode: 'defer', userId: 1 });

    // Corporate daily group gets uneven payment on room 1 (400 cash)
    db.addPaymentToReservation({ reservationId: corpDaily.reservationIds[0], amount: 400, paymentMethod: 'نقداً', userId: 1 });

    const shiftD2 = db.getShiftAuditReport(d2, d2);
    assert.equal(shiftD2.financials.totalRevenue, 2550); // 300 + 1500 + 350 + 400
    assertGlobalZeroDriftAccounting(db, conn, 'sim-day2');
    dayAuditSnapshots.push({ date: d2, shift: shiftD2, night: db.runNightAudit(1, d2) });

    // ---------------- DAY 3 (2026-08-03) ----------------
    const d3 = db.getCurrentBusinessDate();
    dayDates.push(d3);

    // Open contract checks out after 2 nights (2 * 200 = 400, paid 1000 -> refund 600 transfer)
    const openOut = db.checkoutReservation(indOpen.reservationId, {
      finalTotalPrice: 400,
      settleMode: 'refund',
      refundAmount: 600,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });
    assert.equal(openOut.success, true);

    // Corporate daily group checks out EARLY on Day 3 (2 nights consumed = 2 * 2 * 350 = 1400, booking disc reverted;
    // paid = 1300 + 400 = 1700 -> internal rebalancing + 300 cash refund!)
    const corpDailyOut = db.checkoutGroupReservation(corpDaily.groupId, {
      settlementMode: 'actual',
      paymentMethod: 'نقداً',
      userId: 1
    });
    assert.equal(corpDailyOut.success, true);
    assert.equal(corpDailyOut.adjustedActiveTotal, 1400);
    assert.equal(corpDailyOut.refundedAmount, 300);

    const shiftD3 = db.getShiftAuditReport(d3, d3);
    assert.equal(shiftD3.financials.totalRevenue, -900); // -600 transfer - 300 cash
    assertGlobalZeroDriftAccounting(db, conn, 'sim-day3');
    dayAuditSnapshots.push({ date: d3, shift: shiftD3, night: db.runNightAudit(1, d3) });

    // ---------------- DAY 4 (2026-08-04) ----------------
    const d4 = db.getCurrentBusinessDate();
    dayDates.push(d4);

    // Individual daily checks out on scheduled day 4 (3 nights = 600, paid 600) with 75 cash late fee & refunds 100 deposit
    const dailyOut = db.checkoutReservation(indDaily.reservationId, {
      settleMode: 'collect',
      collectAmount: 75,
      lateCheckoutFee: 75,
      depositDisposition: 'refund',
      depositRefundMethod: 'نقداً',
      paymentMethod: 'نقداً',
      userId: 1
    });
    assert.equal(dailyOut.success, true);

    // Corporate monthly group extends +1 month (+9000) and pays 9000 transfer
    const corpExt = db.extendGroupReservation({
      groupId: corpMonthly.groupId,
      extendMonths: 1,
      additionalPaidAmount: 9000,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });
    assert.equal(corpExt.success, true);

    const shiftD4 = db.getShiftAuditReport(d4, d4);
    assert.equal(shiftD4.financials.totalRevenue, 9075);
    assert.equal(shiftD4.financials.lateCheckoutFeesCollected, 75);
    assert.equal(shiftD4.financials.depositActivity.refunded, 100);
    assertGlobalZeroDriftAccounting(db, conn, 'sim-day4');
    dayAuditSnapshots.push({ date: d4, shift: shiftD4, night: db.runNightAudit(1, d4) });

    // ---------------- DAY 5 (2026-08-05) ----------------
    const d5 = db.getCurrentBusinessDate();
    dayDates.push(d5);

    // Individual monthly early checkout (Admin actual: 4 nights x 200 = 800, paid 3000 -> refund 2200 transfer, refund 500 cash deposit)
    const indMonthOut = db.checkoutReservation(indMonthly.reservationId, {
      checkoutPolicy: 'actual',
      checkoutPolicyReason: 'سفر اضطراري بموافقة المدير',
      settleMode: 'refund',
      refundAmount: 2200,
      paymentMethod: 'تحويل بنكي',
      depositDisposition: 'refund',
      depositRefundMethod: 'نقداً',
      userId: 1
    });
    assert.equal(indMonthOut.success, true);

    // Corporate monthly group early checkout (Admin custom agreed = 6000, paid 18000 -> refund 12000 transfer, retain 900 deposit)
    const corpMonthOut = db.checkoutGroupReservation(corpMonthly.groupId, {
      settlementMode: 'custom',
      customTotalAmount: 6000,
      settlementReason: 'اتفاق إنهاء عقد مبكر بمبلغ 6000 ريال',
      depositAction: 'retain',
      depositReason: 'تلفيات تعاقدية',
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });
    assert.equal(corpMonthOut.success, true);
    assert.equal(corpMonthOut.refundedAmount, 12000);

    const shiftD5 = db.getShiftAuditReport(d5, d5);
    assert.equal(shiftD5.financials.totalRevenue, -14200);
    assert.equal(shiftD5.financials.depositActivity.refunded, 500);
    assert.equal(shiftD5.financials.depositActivity.retained, 900);
    assertGlobalZeroDriftAccounting(db, conn, 'sim-day5');
    dayAuditSnapshots.push({ date: d5, shift: shiftD5, night: db.runNightAudit(1, d5) });

    // ---------------- FINAL 5-DAY RECONCILIATION ----------------
    // 1. Every Night Audit record MUST match that day's Shift Audit to 0.00 halala
    for (const snap of dayAuditSnapshots) {
      assert.equal(snap.night.audit.payment_net, snap.shift.financials.totalRevenue,
        `NightAudit payment_net mismatch on ${snap.date}`);
      const expectedDepNet = round2(
        snap.shift.financials.depositActivity.collected
        - snap.shift.financials.depositActivity.refunded
        - snap.shift.financials.depositActivity.applied
        - snap.shift.financials.depositActivity.retained
      );
      assert.equal(snap.night.audit.deposit_net, expectedDepNet,
        `NightAudit deposit_net mismatch on ${snap.date}`);
    }

    // 2. 5-Day Shift Audit Range MUST equal exact sum of Days 1..5 across ALL KPIs
    const rangeAudit = db.getShiftAuditReport(d1, d5);
    const sumField = (fn) => round2(dayAuditSnapshots.reduce((s, x) => s + fn(x.shift.financials), 0));
    assert.equal(rangeAudit.financials.totalRevenue, sumField((f) => f.totalRevenue));
    assert.equal(rangeAudit.financials.cashTotal, sumField((f) => f.cashTotal));
    assert.equal(rangeAudit.financials.cashCollected, sumField((f) => f.cashCollected));
    assert.equal(rangeAudit.financials.cashRefunded, sumField((f) => f.cashRefunded));
    assert.equal(rangeAudit.financials.cardTotal, sumField((f) => f.cardTotal));
    assert.equal(rangeAudit.financials.transferTotal, sumField((f) => f.transferTotal));
    assert.equal(rangeAudit.financials.lateCheckoutFeesCollected, sumField((f) => f.lateCheckoutFeesCollected));
    assert.equal(rangeAudit.financials.depositCashCollected, sumField((f) => f.depositCashCollected));
    assert.equal(rangeAudit.financials.depositCashRefunded, sumField((f) => f.depositCashRefunded));
    assert.equal(rangeAudit.financials.expectedCashInDrawer, sumField((f) => f.expectedCashInDrawer));

    // Daily breakdown array sums exactly to range totalRevenue
    const breakdownSum = round2(rangeAudit.dailyBreakdown.reduce((s, b) => s + Number(b.revenue || 0), 0));
    assert.equal(breakdownSum, rangeAudit.financials.totalRevenue);

    // Every single reservation is closed and paid 100%, so Dashboard totalRevenue === collectedRevenue === 9625!
    // Check hand-calculated total:
    //  indDaily: 600 + 75 late fee = 675
    //  indOpen: 400
    //  indMonthly: 800
    //  du2: 350
    //  corpDaily: 1400
    //  corpMonthly: 6000
    //  Grand Total = 675 + 400 + 800 + 350 + 1400 + 6000 = 9,625.00 SAR!
    const finalStats = db.getDashboardStats();
    assert.equal(finalStats.totalRevenue, 9625);
    assert.equal(finalStats.collectedRevenue, 9625);
    assert.equal(rangeAudit.financials.totalRevenue, 9625);

    assertGlobalZeroDriftAccounting(db, conn, 'sim-final-5day-reconciliation');
  }, { businessDate: '2026-08-01' });
});

// ============================================================================
// SUITE 7: Complete IPC Authentication, RBAC & Admin-Only Guards Matrix
// ============================================================================
test('Suite 7: Complete IPC security & RBAC enforcement matrix (unauthenticated, Staff vs Admin)', async () => {
  await withSafeDatabase(async (db, conn) => {
    const ipcMain = new FakeIpcMain();
    const deps = createFakeDeps();
    registerAllIpcHandlers(ipcMain, deps);

    // 7A. Unauthenticated requests MUST fail on all financial & operational channels
    deps.session.currentUser = null;
    const protectedChannels = [
      ['reservations:get-all', []],
      ['reservations:create', [{}]],
      ['reservations:checkout-preview', [1, {}]],
      ['reservations:checkout', [1, {}]],
      ['reservations:add-payment', [{}]],
      ['reservations:update-receipt', [{}]],
      ['guests:get-statement', [{ guestId: 1 }]],
      ['groups:get-all', [{}]],
      ['groups:create', [{}]],
      ['groups:add-payment', [{}]],
      ['groups:checkout-preview', [1, {}]],
      ['groups:checkout', [1, {}]],
      ['groups:extend', [{}]],
      ['groups:cancel', [{}]],
      ['reports:get-shift-audit', []],
      ['hotel-business-day:run-audit', []],
      ['deposits:reconcile-legacy', [{}]]
    ];
    for (const [channel, args] of protectedChannels) {
      const res = await ipcMain.invoke(channel, {}, ...args);
      assert.equal(res.success, false, `Channel ${channel} must deny unauthenticated caller`);
    }

    // Seed data as Admin
    deps.session.currentUser = { id: 1, username: 'admin', role: 'Admin' };
    const day0 = db.getCurrentBusinessDate();
    const rm1 = db.addRoom({ room_number: 'RB-1', type: 'مفردة', price_per_night: 200, monthly_price: 3000 });
    const rm2 = db.addRoom({ room_number: 'RB-2', type: 'مفردة', price_per_night: 200, monthly_price: 3000 });
    const comp = db.addCustomer({ name: 'عميل اختبار الصلاحيات', phone: '0551231234' });
    db.setGuestBanStatus(comp.id, true, 'تأخر سداد سابق');

    // 7B. Staff CANNOT override banned customer, CANNOT access Shift Audit, CANNOT run Night Audit, CANNOT edit receipts
    deps.session.currentUser = { id: 2, username: 'staff', role: 'User' };
    const staffBanTry = await ipcMain.invoke('groups:create', {}, {
      guestId: comp.id,
      bookingType: 'عادي',
      checkInDate: day0,
      checkOutDate: addDays(day0, 2),
      rooms: [{ roomId: rm1.id, customNightlyPrice: 200 }],
      overrideBan: true
    });
    assert.equal(staffBanTry.success, false, 'Staff must NOT be able to override banned customer');
    assert.match(staffBanTry.error, /محظور/);

    const staffShift = await ipcMain.invoke('reports:get-shift-audit', {}, day0, day0);
    assert.equal(staffShift.success, false, 'Staff must NOT access Shift Audit report');

    const staffNightAudit = await ipcMain.invoke('hotel-business-day:run-audit', {}, day0);
    assert.equal(staffNightAudit.success, false, 'Staff must NOT run Night Audit');

    const staffEditRec = await ipcMain.invoke('reservations:update-receipt', {}, { reservationId: 1, totalPrice: 10, paidAmount: 10 });
    assert.equal(staffEditRec.success, false, 'Staff must NOT edit receipts');

    // 7C. Admin CAN override banned customer, then verify Staff CANNOT apply custom settlement or checkout discount
    deps.session.currentUser = { id: 1, username: 'admin', role: 'Admin' };
    const adminGrp = await ipcMain.invoke('groups:create', {}, {
      guestId: comp.id,
      bookingType: 'حجز شهري',
      checkInDate: day0,
      monthsCount: 1,
      rooms: [
        { roomId: rm1.id, monthlyPrice: 3000 },
        { roomId: rm2.id, monthlyPrice: 3000 }
      ],
      paidAmount: 6000,
      overrideBan: true
    });
    assert.equal(adminGrp.success, true);

    advanceDays(db, 3);
    deps.session.currentUser = { id: 2, username: 'staff', role: 'User' };
    const staffCorpCheckout = await ipcMain.invoke('groups:checkout', {}, adminGrp.groupId, {
      settlementMode: 'custom',
      customTotalAmount: 1000,
      settlementReason: 'تجاوز غير مصرح',
      discountAmount: 2000,
      discountReason: 'خصم غير مصرح'
    });
    assert.equal(staffCorpCheckout.success, true);
    assert.equal(staffCorpCheckout.settlementMode, 'contract', 'IPC must strip custom mode for Staff');
    assert.equal(staffCorpCheckout.adjustedActiveTotal, 6000, 'IPC must strip discount & enforce contract 6000 for Staff');
    assert.equal(staffCorpCheckout.refundedAmount, 0);

    assertGlobalZeroDriftAccounting(db, conn, 'suite-7-ipc-rbac');
  }, { businessDate: '2026-08-01' });
});

// ============================================================================
// SUITE 8: Receipt Editing Deltas, Legacy Deposit Reconciliation, System
//          Rollover Reconciliation, Bulk Import & Month-End Clamped Actual Math
// ============================================================================
test('Suite 8: Receipt edits, legacy deposit reconciliation, system rollover audit, bulk import & month-end clamped corporate early checkout', async () => {
  await withSafeDatabase(async (db, conn) => {
    const day0 = db.getCurrentBusinessDate(); // 2026-01-31 (month-end clamping start!)
    const rm1 = db.addRoom({ room_number: 'E-501', type: 'مفردة', price_per_night: 200, monthly_price: 3000 });
    const rm2 = db.addRoom({ room_number: 'E-502', type: 'مفردة', price_per_night: 200, monthly_price: 3000 });
    const rm3 = db.addRoom({ room_number: 'E-503', type: 'مفردة', price_per_night: 200, monthly_price: 3000 });
    const rm4 = db.addRoom({ room_number: 'E-504', type: 'مفردة', price_per_night: 250, monthly_price: 3500 });

    // 8A. Receipt editing (updateReservationReceipt): positive delta, negative delta (refund), monthly sync, rate guard
    const editTarget = db.createReservation({
      guestName: 'نزيل تعديل السند',
      guestPhone: '0508880001',
      roomId: rm4.id,
      bookingType: 'حجز شهري',
      checkInDate: day0,
      monthsCount: 1,
      paidAmount: 2000,
      paymentMethod: 'نقداً',
      userId: 1
    });
    // Increase paid from 2000 -> 3000 (+1000 delta receipt -02)
    db.updateReservationReceipt({
      reservationId: editTarget.reservationId,
      totalPrice: 3500,
      paidAmount: 3000,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });
    // Decrease paid from 3000 -> 2500 (-500 refund delta receipt -03) & apply 500 discount -> total 3000
    db.updateReservationReceipt({
      reservationId: editTarget.reservationId,
      totalPrice: 3000,
      paidAmount: 2500,
      discountAmount: 500,
      discountReason: 'خصم إداري من تعديل السند',
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });
    const editPays = db.getReservationPayments(editTarget.reservationId);
    assert.equal(editPays.length, 3);
    assert.equal(editPays[0].amount, 2000);
    assert.equal(editPays[1].amount, 1000);
    assert.equal(editPays[2].amount, -500);
    assert.equal(editPays[2].payment_type, 'refund');
    assert.equal(round2(editPays.reduce((s, p) => s + p.amount, 0)), 2500);

    // 8B. Legacy unreconciled deposit reconciliation
    conn.db.run('UPDATE reservations SET deposit_amount = 400 WHERE id = ?', [editTarget.reservationId]);
    assert.throws(() => {
      db.reconcileLegacyDeposit({ reservationId: editTarget.reservationId, amount: 300, paymentMethod: 'نقداً', userId: 1 });
    }, /يطابق مبلغ التأمين التاريخي/);
    const recDep = db.reconcileLegacyDeposit({ reservationId: editTarget.reservationId, amount: 400, paymentMethod: 'نقداً', userId: 1 });
    assert.equal(recDep.success, true);
    assert.equal(recDep.reconciledAmount, 400);

    // 8C. Bulk Import creates ledger-consistent payment rows
    const imp = db.bulkImportReservations([
      {
        guest_name: 'مستورد إكسل 1',
        guest_phone: '0508880099',
        room_number: '101',
        check_in_date: '2026-01-10',
        check_out_date: '2026-01-12',
        total_price: 500,
        paid_amount: 350
      }
    ]);
    assert.equal(imp.inserted, 1);

    // 8D. Month-end clamped smart actual early checkout (Jan 31 -> Apr 30 = 3 months)
    const comp = db.addCustomer({ name: 'عميل التقويم الدقيق', phone: '0558881112' });
    const grpA = db.createGroupReservation({
      guestId: comp.id,
      bookingType: 'حجز شهري',
      checkInDate: '2026-01-31',
      monthsCount: 3,
      rooms: [{ roomId: rm1.id, monthlyPrice: 3000 }],
      paidAmount: 9000,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });
    const grpB = db.createGroupReservation({
      guestId: comp.id,
      bookingType: 'حجز شهري',
      checkInDate: '2026-01-31',
      monthsCount: 3,
      rooms: [{ roomId: rm2.id, monthlyPrice: 3000 }],
      paidAmount: 9000,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });
    const grpC = db.createGroupReservation({
      guestId: comp.id,
      bookingType: 'حجز شهري',
      checkInDate: '2026-01-31',
      monthsCount: 3,
      rooms: [{ roomId: rm3.id, monthlyPrice: 3000 }],
      paidAmount: 9000,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });
    assert.equal(db.getReservationGroupById(grpA.groupId).group.check_out_date, '2026-04-30');

    // 8E. System auto-rollover with an open employee login flags shift_reconciliation_required, then Admin clears it
    const logId = db.logEmployeeLogin(2);
    assert.ok(logId > 0);
    const sysAudit = db.runNightAudit(null, '2026-01-31', { closedBy: 'system' });
    assert.equal(sysAudit.success, true);
    assert.equal(sysAudit.shiftReconciliationRequired, true);
    const pending = db.getPendingShiftReconciliationAudits();
    assert.equal(pending.length, 1);
    db.markShiftAuditReconciled(pending[0].id, 1);
    assert.equal(db.getPendingShiftReconciliationAudits().length, 0);
    db.logEmployeeLogout(logId);

    // Advance to 2026-02-28 (exact clamped 1 full calendar month from 2026-01-31 = 28 days -> 1 * 3000 = 3000!)
    advanceDays(db, db.countNights(db.getCurrentBusinessDate(), '2026-02-28'));
    assert.equal(db.getCurrentBusinessDate(), '2026-02-28');
    const prevA = db.previewGroupCheckout(grpA.groupId, { settlementMode: 'actual' });
    assert.equal(prevA.actualStayTotal, 3000, 'Jan 31 -> Feb 28 clamped calendar month must charge exactly 1 monthlyRate (3000)');
    assert.equal(prevA.refundDueFromOverpayment, 6000);
    db.checkoutGroupReservation(grpA.groupId, {
      settlementMode: 'actual',
      settlementReason: 'إنهاء بعد شهر تقويمي مكتمل (فبراير 28 يوم)',
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });

    // Advance to 2026-03-05 (1 full month + 5 days -> 3000 + 5*200 = 4000!)
    advanceDays(db, db.countNights(db.getCurrentBusinessDate(), '2026-03-05'));
    const prevB = db.previewGroupCheckout(grpB.groupId, { settlementMode: 'actual' });
    assert.equal(prevB.actualStayTotal, 4000, '1 full month (3000) + 5 remainder days x 200 (1000) = 4000');
    assert.equal(prevB.refundDueFromOverpayment, 5000);
    db.checkoutGroupReservation(grpB.groupId, {
      settlementMode: 'actual',
      settlementReason: 'إنهاء بعد شهر و5 أيام',
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });

    // Advance to 2026-03-25 (1 full month + 25 days -> 25*200=5000 capped at 3000 -> total 6000!)
    advanceDays(db, db.countNights(db.getCurrentBusinessDate(), '2026-03-25'));
    const prevC = db.previewGroupCheckout(grpC.groupId, { settlementMode: 'actual' });
    assert.equal(prevC.actualStayTotal, 6000, '1 full month (3000) + 25 remainder days capped at 1 monthlyRate (3000) = 6000');
    assert.equal(prevC.refundDueFromOverpayment, 3000);
    db.checkoutGroupReservation(grpC.groupId, {
      settlementMode: 'actual',
      settlementReason: 'إنهاء بعد شهر و25 يوم بسقف شهر واحد للأيام الزائدة',
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });

    assertGlobalZeroDriftAccounting(db, conn, 'suite-8-edits-legacy-clamping-system-rollover');
  }, { businessDate: '2026-01-31' });
});

// ============================================================================
// SUITE 9: Deep Regression Audit — Overdue Monthly Payments & Checkout Parity,
//          Overdue Transferred Daily Payments, Daily Early-Checkout Reverted
//          Discount Storage, Monthly Late-Fee Receipt Edit, Staggered Corporate
//          Lifecycle & Billing-Cycle Conservation, 0-SAR Waiver Cross-Report Parity
// ============================================================================
test('Suite 9: Deep regression audit — overdue monthly & transferred payments, individual overdue checkout, reverted discount storage, late-fee edit, staggered corporate billing cycles & waiver parity', async () => {
  await withSafeDatabase(async (db, conn) => {
    const r1 = db.addRoom({ room_number: 'R-601', type: 'مفردة', price_per_night: 200, monthly_price: 3000 });
    const r2 = db.addRoom({ room_number: 'R-602', type: 'مفردة', price_per_night: 200, monthly_price: 3000 });
    const r3 = db.addRoom({ room_number: 'R-603', type: 'مفردة', price_per_night: 200, monthly_price: 3000 });
    const r4 = db.addRoom({ room_number: 'R-604', type: 'جناح', price_per_night: 400, monthly_price: 6000 });
    const r5 = db.addRoom({ room_number: 'R-605', type: 'مفردة', price_per_night: 200, monthly_price: 3000 });
    const r6 = db.addRoom({ room_number: 'R-606', type: 'مفردة', price_per_night: 200, monthly_price: 3000 });
    const r7 = db.addRoom({ room_number: 'R-607', type: 'مفردة', price_per_night: 200, monthly_price: 3000 });
    const comp = db.addCustomer({ name: 'عميل المراجعة العميقة', phone: '0556667778' });

    // 9A. Overdue monthly group addGroupPayment MUST NOT double-count overdue charge,
    //     and previewGroupExtend MUST match extendGroupReservation to 0.00 halala!
    const grpOv = db.createGroupReservation({
      guestId: comp.id,
      bookingType: 'حجز شهري',
      checkInDate: '2026-08-01',
      monthsCount: 1,
      rooms: [{ roomId: r1.id, monthlyPrice: 3000 }, { roomId: r2.id, monthlyPrice: 3000 }],
      paidAmount: 0,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });

    // Advance 33 days -> 2026-09-03 (2 days overdue: 6000 + 800 = 6800)
    advanceDays(db, 33);
    assert.equal(db.getCurrentBusinessDate(), '2026-09-03');

    const beforePay = db.getReservationGroupById(grpOv.groupId);
    assert.equal(beforePay.financials.grandTotal, 6800);
    assert.equal(beforePay.financials.remainingBalance, 6800);

    // previewGroupExtend on overdue group must forecast 6000 + 6000 = 12000 (NOT 6800 + 6000 = 12800!)
    const prevExtOv = db.previewGroupExtend({ groupId: grpOv.groupId, extendMonths: 1 });
    assert.equal(prevExtOv.previousGroupTotal, 6000);
    assert.equal(prevExtOv.totalAddedCost, 6000);
    assert.equal(prevExtOv.newGroupTotal, 12000);

    // Pay FULL 6800 via addGroupPayment -> MUST stay 6800 total, 6800 paid, 0 remaining, 'مدفوع بالكامل' (ZERO double-count!)
    const payOv = db.addGroupPayment({ groupId: grpOv.groupId, amount: 6800, paymentMethod: 'تحويل بنكي', userId: 1 });
    assert.equal(payOv.grandTotal, 6800, 'addGroupPayment must NOT double-count overdue monthly charge');
    assert.equal(payOv.newTotalPaid, 6800);
    assert.equal(payOv.remainingBalance, 0);
    assert.equal(payOv.paymentStatus, 'مدفوع بالكامل');
    // Checkout immediately -> 0 due, 0 refund, periods reconcile to 6800!
    const ovOut = db.checkoutGroupReservation(grpOv.groupId, { paidNow: 0, paymentMethod: 'تحويل بنكي', userId: 1 });
    assert.equal(ovOut.success, true);
    assert.equal(ovOut.adjustedActiveTotal, 6800);
    assert.equal(ovOut.refundedAmount, 0);
    assert.equal(ovOut.remainingBalance, 0);

    // 9B. Overdue transferred daily addPaymentToReservation MUST compute multi-segment total accurately!
    const d0 = db.getCurrentBusinessDate(); // 2026-09-03
    const indXfer = db.createReservation({
      guestName: 'نقل متأخر دقيق',
      guestPhone: '0501234567',
      roomId: r3.id, // 200/night
      checkInDate: d0,
      checkOutDate: addDays(d0, 2), // 2026-09-05
      totalPrice: 400,
      paidAmount: 200,
      paymentMethod: 'نقداً',
      userId: 1
    });
    advanceDays(db, 1); // 1 night in r3 @ 200
    db.executeRoomTransfer({
      reservationId: indXfer.reservationId,
      targetRoomId: r4.id, // 400/night
      mode: 'upgrade_pay_difference',
      reasonCategory: 'guest_request',
      userId: 1,
      userRole: 'Admin'
    });
    advanceDays(db, 2); // 2026-09-06: 1 night @ 200 + 2 nights @ 400 = 1000! (NOT 3 * 400 = 1200!)
    assert.equal(db.getReservationById(indXfer.reservationId).running_total, 1000);
    const payXfer = db.addPaymentToReservation({
      reservationId: indXfer.reservationId,
      amount: 800,
      paymentMethod: 'نقداً',
      userId: 1
    });
    assert.equal(payXfer.remainingBalance, 0, 'Overdue transferred daily payment must settle exact multi-segment balance');
    assert.equal(payXfer.paymentStatus, 'مدفوع بالكامل');
    assert.equal(payXfer.isFullyPaid, true);
    db.checkoutReservation(indXfer.reservationId, { settleMode: 'defer', userId: 1 });

    // 9C. Individual daily early checkout strict rate reversion clears stored discount_amount & discount_reason!
    const curC = db.getCurrentBusinessDate();
    const indEarlyDisc = db.createReservation({
      guestName: 'خصم مرتد يومي',
      guestPhone: '0502223334',
      roomId: r3.id,
      checkInDate: curC,
      checkOutDate: addDays(curC, 3),
      totalPrice: 550, // 3*200 - 50
      paidAmount: 550,
      discountAmount: 50,
      discountReason: 'خصم 3 ليال',
      paymentMethod: 'نقداً',
      userId: 1
    });
    advanceDays(db, 1); // 1 night consumed -> 200, discount reverted to 0, refund 350
    db.checkoutReservation(indEarlyDisc.reservationId, {
      settleMode: 'refund',
      refundAmount: 350,
      paymentMethod: 'نقداً',
      userId: 1
    });
    const earlyRow = db.getReservationById(indEarlyDisc.reservationId);
    assert.equal(earlyRow.total_price, 200);
    assert.equal(earlyRow.discount_amount, 0, 'Reverted booking discount must be stored as 0 so invoice line items reconcile');
    assert.equal(earlyRow.discount_reason, '');
    const reconEarly = db.countNights(earlyRow.check_in_date, earlyRow.check_out_date) * earlyRow.price_per_night - earlyRow.discount_amount + (earlyRow.late_checkout_fee || 0);
    assert.equal(reconEarly, earlyRow.total_price);

    // 9D. Individual overdue monthly checkout parity (running_total === computeCheckoutSettlement === checkoutReservation)
    //     + updateReservationReceipt preserving monthly_stay_periods when late_checkout_fee > 0!
    const curD = db.getCurrentBusinessDate(); // 2026-09-07
    const indMonthOv = db.createReservation({
      guestName: 'شهري فردي متأخر',
      guestPhone: '0503334445',
      roomId: r3.id, // 200/day, 3000/mo
      bookingType: 'حجز شهري',
      checkInDate: curD,
      monthsCount: 1,
      paidAmount: 3000,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });
    // Advance to 2026-10-09 (2 days overdue past 2026-10-07 -> 3000 + 2*200 = 3400!)
    advanceDays(db, db.countNights(curD, '2026-10-09'));
    assert.equal(db.getReservationById(indMonthOv.reservationId).running_total, 3400);
    const prevIndOv = db.computeCheckoutSettlement(indMonthOv.reservationId, { lateCheckoutFee: 100 });
    assert.equal(prevIndOv.accommodationNetCharge, 3400);
    assert.equal(prevIndOv.netCharge, 3500);
    assert.equal(prevIndOv.difference, 500);
    const outIndOv = db.checkoutReservation(indMonthOv.reservationId, {
      settleMode: 'collect',
      collectAmount: 500,
      lateCheckoutFee: 100,
      paymentMethod: 'نقداً',
      userId: 1
    });
    assert.equal(outIndOv.success, true);
    assert.equal(outIndOv.finalTotal, 3500);
    // Edit receipt (guest name only) -> monthly_stay_periods MUST stay 3400 (NOT 3500 including late fee!)
    db.updateReservationReceipt({
      reservationId: indMonthOv.reservationId,
      totalPrice: 3500,
      paidAmount: 3500,
      paymentMethod: 'نقداً',
      guestName: 'شهري فردي متأخر معدل',
      userId: 1
    });
    const perSumAfterEdit = round2(conn.queryOne('SELECT SUM(net_amount) AS s FROM monthly_stay_periods WHERE reservation_id = ?', [indMonthOv.reservationId]).s);
    assert.equal(perSumAfterEdit, 3400, 'updateReservationReceipt must exclude late_checkout_fee from monthly_stay_periods');

    // 9E. Staggered 3-room corporate group: Room 1 cancelled same day, Room 2 early-checked-out,
    //     Room 3 extended +1 month -> billingCycles & Shift Audit MUST reconcile with 0.00 drift!
    const curE = db.getCurrentBusinessDate(); // 2026-10-09
    const grpStag = db.createGroupReservation({
      guestId: comp.id,
      bookingType: 'حجز شهري',
      checkInDate: curE,
      monthsCount: 1,
      rooms: [
        { roomId: r5.id, monthlyPrice: 3000 },
        { roomId: r6.id, monthlyPrice: 3000 },
        { roomId: r7.id, monthlyPrice: 3000 }
      ],
      paidAmount: 9000,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });
    // Cancel Room 1 same day (-3000 refund)
    db.cancelReservation(grpStag.reservationIds[0], null, undefined, 1);
    let stagDet = db.getReservationGroupById(grpStag.groupId);
    assert.equal(stagDet.financials.grandTotal, 6000);
    assert.equal(stagDet.billingCycles[0].netAmount, 6000);
    assert.equal(stagDet.billingCycles[0].paidAmount, 6000);
    assert.equal(stagDet.billingCycles[0].remainingBalance, 0);
    assert.equal(stagDet.billingCycles[0].paymentStatus, 'مدفوع بالكامل');

    // Advance 5 days, checkout Room 2 individually with actual policy (5 * 200 = 1000, refund 2000)
    advanceDays(db, 5);
    db.checkoutReservation(grpStag.reservationIds[1], {
      checkoutPolicy: 'actual',
      checkoutPolicyReason: 'مغادرة مبكرة لغرفة واحدة',
      settleMode: 'refund',
      refundAmount: 2000,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });
    // Extend group (+1 month for remaining active Room 3 -> +3000 paid 3000)
    db.extendGroupReservation({
      groupId: grpStag.groupId,
      extendMonths: 1,
      additionalPaidAmount: 3000,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });
    stagDet = db.getReservationGroupById(grpStag.groupId);
    assert.equal(stagDet.financials.grandTotal, 7000);
    assert.equal(stagDet.financials.totalPaid, 7000);
    assert.equal(stagDet.financials.remainingBalance, 0);
    assert.equal(stagDet.billingCycles.length, 2);
    assert.equal(stagDet.billingCycles[0].netAmount, 4000, 'Cycle 1 net must reflect Room 1 cancelled (0) + Room 2 actual (1000) + Room 3 (3000)');
    assert.equal(stagDet.billingCycles[0].paidAmount, 4000);
    assert.equal(stagDet.billingCycles[0].remainingBalance, 0);
    assert.equal(stagDet.billingCycles[0].paymentStatus, 'مدفوع بالكامل');
    assert.equal(stagDet.billingCycles[1].netAmount, 3000, 'Cycle 2 net must equal Room 3 extension (3000)');
    assert.equal(stagDet.billingCycles[1].paidAmount, 3000, 'Cycle 2 payment must NOT be wiped out by Room 1/2 Cycle 1 refunds');
    assert.equal(stagDet.billingCycles[1].remainingBalance, 0);
    assert.equal(stagDet.billingCycles[1].paymentStatus, 'مدفوع بالكامل');

    // 9F. 0-SAR Custom Waiver consistency across detail, getAllReservationGroups, Shift Audit & billingCycles
    const curF = db.getCurrentBusinessDate();
    const grpWaive = db.createGroupReservation({
      guestId: comp.id,
      bookingType: 'عادي',
      checkInDate: curF,
      checkOutDate: addDays(curF, 2),
      rooms: [{ roomId: r1.id, customNightlyPrice: 200 }],
      paidAmount: 400,
      paymentMethod: 'نقداً',
      userId: 1
    });
    db.checkoutGroupReservation(grpWaive.groupId, {
      settlementMode: 'custom',
      customTotalAmount: 0,
      settlementReason: 'إعفاء كامل',
      paymentMethod: 'نقداً',
      userId: 1
    });
    const wDetail = db.getReservationGroupById(grpWaive.groupId);
    const wList = db.getAllReservationGroups().find((x) => x.id === grpWaive.groupId);
    const wShift = db.getShiftAuditReport(curF, curF).transactions.find((x) => x.is_multi_room_group && x.id === grpWaive.groupId);
    assert.equal(wDetail.financials.paymentStatus, 'مدفوع بالكامل');
    assert.equal(wList.payment_status, 'مدفوع بالكامل');
    assert.equal(wShift.payment_status, 'مدفوع بالكامل');
    assert.equal(wDetail.billingCycles[0].netAmount, 0);
    assert.equal(wDetail.billingCycles[0].remainingBalance, 0);
    assert.equal(wDetail.billingCycles[0].paymentStatus, 'مدفوع بالكامل');

    assertGlobalZeroDriftAccounting(db, conn, 'suite-9-deep-regressions');
  }, { businessDate: '2026-08-01' });
});

// ============================================================================
// SUITE 10: Individual Invoice Modal (dashboard.js openInvoiceModal) —
//           End-to-End Calculation & Rendered HTML Verification
//           (Daily, Monthly + Cycle Tabs, Early Checkout w/ Reverted Discount,
//            Daily & Monthly Late Fees, Corporate Child Rooms After Internal
//            Rebalancing [pure shift + shift w/ real refund], Room Transfer)
// ============================================================================
test('Suite 10: Individual invoice rendering & math (daily, monthly, early checkout reverted discount, late fee, corporate child internal rebalancing & transfer)', async () => {
  await withSafeDatabase(async (db, conn) => {
    const day0 = db.getCurrentBusinessDate(); // 2026-08-01
    const rDaily = db.addRoom({ room_number: 'INV-101', type: 'مفردة', price_per_night: 133.33, monthly_price: 2999.99 });
    const rMonthly = db.addRoom({ room_number: 'INV-102', type: 'غرفة شهري', price_per_night: 200, monthly_price: 3000 });
    const rEarly = db.addRoom({ room_number: 'INV-103', type: 'مفردة', price_per_night: 200, monthly_price: 3000 });
    const rLateDaily = db.addRoom({ room_number: 'INV-104', type: 'مفردة', price_per_night: 200, monthly_price: 3000 });
    const rLateMonth = db.addRoom({ room_number: 'INV-105', type: 'غرفة شهري', price_per_night: 200, monthly_price: 3000 });
    const rCorpA = db.addRoom({ room_number: 'INV-201', type: 'مفردة', price_per_night: 200, monthly_price: 3000 });
    const rCorpB = db.addRoom({ room_number: 'INV-202', type: 'مزدوجة', price_per_night: 250, monthly_price: 3500 });
    const rCorpC = db.addRoom({ room_number: 'INV-203', type: 'جناح', price_per_night: 350, monthly_price: 5000 });
    const rCorpD = db.addRoom({ room_number: 'INV-204', type: 'جناح', price_per_night: 350, monthly_price: 5000 });
    const rXfer1 = db.addRoom({ room_number: 'INV-301', type: 'مفردة', price_per_night: 200, monthly_price: 3000 });
    const rXfer2 = db.addRoom({ room_number: 'INV-302', type: 'جناح', price_per_night: 400, monthly_price: 6000 });
    const rCorpMA = db.addRoom({ room_number: 'INV-401', type: 'غرفة شهري', price_per_night: 200, monthly_price: 3000 });
    const rCorpMB = db.addRoom({ room_number: 'INV-402', type: 'غرفة شهري', price_per_night: 200, monthly_price: 3000 });
    const rDayUse = db.addRoom({ room_number: 'INV-501', type: 'مفردة', price_per_night: 200, monthly_price: 3000 });
    const rEdited = db.addRoom({ room_number: 'INV-502', type: 'مفردة', price_per_night: 200, monthly_price: 3000 });

    // --- Seed 2: Monthly booking (2 cycles with different discounts & split payments) ---
    const resMonthly = db.createReservation({
      guestName: 'نزيل فاتورة شهرية',
      guestPhone: '0507000002',
      roomId: rMonthly.id,
      bookingType: 'حجز شهري',
      checkInDate: day0,
      monthsCount: 1,
      discountAmount: 200,
      discountReason: 'خصم شهري',
      paidAmount: 2800,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });
    db.extendReservation({
      reservationId: resMonthly.reservationId,
      newCheckOutDate: '2026-10-01',
      discountAmount: 100,
      settleAmount: 0,
      userId: 1
    });
    const monthlyPeriods = db.getMonthlyBillingPeriods(resMonthly.reservationId);
    const mPay2a = db.addPaymentToReservation({
      reservationId: resMonthly.reservationId,
      amount: 1400,
      paymentMethod: 'نقداً',
      monthlyPeriodId: monthlyPeriods[1].id,
      userId: 1
    });
    db.addPaymentToReservation({
      reservationId: resMonthly.reservationId,
      amount: 1500,
      paymentMethod: 'بطاقة / مدى',
      monthlyPeriodId: monthlyPeriods[1].id,
      userId: 1
    });

    // --- Seed 3: Daily early checkout with reverted discount ---
    const resEarly = db.createReservation({
      guestName: 'نزيل خروج مبكر بخصم مرتد',
      guestPhone: '0507000003',
      roomId: rEarly.id,
      checkInDate: day0,
      checkOutDate: addDays(day0, 3),
      totalPrice: 550, // 3*200 - 50
      paidAmount: 550,
      discountAmount: 50,
      discountReason: 'خصم 3 ليال',
      paymentMethod: 'نقداً',
      userId: 1
    });

    // --- Seed 4a: Daily booking with late checkout fee ---
    const resLateDaily = db.createReservation({
      guestName: 'نزيل يومي برسوم تأخير',
      guestPhone: '0507000004',
      roomId: rLateDaily.id,
      checkInDate: day0,
      checkOutDate: addDays(day0, 2),
      totalPrice: 400,
      paidAmount: 400,
      paymentMethod: 'نقداً',
      userId: 1
    });

    // --- Seed 4b: Monthly overdue booking with late checkout fee ---
    const resLateMonth = db.createReservation({
      guestName: 'نزيل شهري برسوم تأخير',
      guestPhone: '0507000005',
      roomId: rLateMonth.id,
      bookingType: 'حجز شهري',
      checkInDate: day0,
      monthsCount: 1,
      paidAmount: 3000,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });

    // --- Seed 5a: Corporate group with PURE internal rebalancing (zero customer refund) ---
    const comp = db.addCustomer({ name: 'عميل فواتير الغرف الفرعية', phone: '0557001122' });
    const grpPureReb = db.createGroupReservation({
      guestId: comp.id,
      bookingType: 'عادي',
      checkInDate: day0,
      checkOutDate: addDays(day0, 2),
      rooms: [{ roomId: rCorpA.id, customNightlyPrice: 200, guestName: 'نزيل شركة أ' }],
      paidAmount: 400,
      paymentMethod: 'نقداً',
      userId: 1
    });
    const addedB = db.addRoomsToGroup(grpPureReb.groupId, [{ roomId: rCorpB.id, customNightlyPrice: 250, guestName: 'نزيل شركة ب' }], { userId: 1 });
    const corpRoomAId = grpPureReb.reservationIds[0];
    const corpRoomBId = addedB.addedReservationIds[0];

    // --- Seed 5b: Corporate group with internal rebalancing AND real cash refund ---
    const grpRebAndRefund = db.createGroupReservation({
      guestId: comp.id,
      bookingType: 'عادي',
      checkInDate: day0,
      checkOutDate: addDays(day0, 4),
      rooms: [
        { roomId: rCorpC.id, customNightlyPrice: 350, guestName: 'نزيل شركة ج' },
        { roomId: rCorpD.id, customNightlyPrice: 350, guestName: 'نزيل شركة د' }
      ],
      groupDiscountAmount: 200,
      groupDiscountReason: 'خصم مجموعة',
      paidAmount: 1300, // 650 each
      paymentMethod: 'نقداً',
      userId: 1
    });
    const corpRoomCId = grpRebAndRefund.reservationIds[0];
    const corpRoomDId = grpRebAndRefund.reservationIds[1];
    // Uneven extra payment on Room C (+400 -> Room C paid 1050, Room D paid 650)
    db.addPaymentToReservation({ reservationId: corpRoomCId, amount: 400, paymentMethod: 'نقداً', userId: 1 });

    // --- Seed 6: Daily booking with Room Transfer (upgrade_pay_difference) ---
    const resXfer = db.createReservation({
      guestName: 'نزيل نقل غرفة',
      guestPhone: '0507000006',
      roomId: rXfer1.id, // 200/night
      checkInDate: day0,
      checkOutDate: addDays(day0, 3),
      totalPrice: 600,
      paidAmount: 200,
      paymentMethod: 'نقداً',
      userId: 1
    });

    // Advance 1 day (Day 1 = 2026-08-02)
    advanceDays(db, 1);

    // Execute early checkout with reverted discount (1 night = 200, refund 350)
    db.checkoutReservation(resEarly.reservationId, {
      settleMode: 'refund',
      refundAmount: 350,
      paymentMethod: 'نقداً',
      userId: 1
    });

    // Execute corporate pure internal rebalancing checkout (Room A = 200 [paid 400 -> -200 internal], Room B = 250 [+200 internal + 50 cash])
    db.checkoutGroupReservation(grpPureReb.groupId, {
      settlementMode: 'actual',
      paidNow: 50,
      paymentMethod: 'نقداً',
      userId: 1
    });

    // Execute room transfer after 1 night @ 200 -> upgrade to 400/night for remaining 2 nights (= 1000 total)
    db.executeRoomTransfer({
      reservationId: resXfer.reservationId,
      targetRoomId: rXfer2.id,
      mode: 'upgrade_pay_difference',
      reasonCategory: 'guest_request',
      userId: 1,
      userRole: 'Admin'
    });

    // Advance 1 more day (Day 2 = 2026-08-03)
    advanceDays(db, 1);

    // Checkout daily with 75 SAR late fee (400 + 75 = 475)
    db.checkoutReservation(resLateDaily.reservationId, {
      settleMode: 'collect',
      collectAmount: 75,
      lateCheckoutFee: 75,
      paymentMethod: 'نقداً',
      userId: 1
    });

    // Checkout grpRebAndRefund early (2 nights x 350 = 700 each: Room C paid 1050 -> -50 internal to Room D + -300 real cash refund -> net 700!)
    db.checkoutGroupReservation(grpRebAndRefund.groupId, {
      settlementMode: 'actual',
      paymentMethod: 'نقداً',
      userId: 1
    });

    // Advance 1 more day (Day 3 = 2026-08-04): Checkout resXfer (1*200 + 2*400 = 1000)
    advanceDays(db, 1);
    db.checkoutReservation(resXfer.reservationId, {
      settleMode: 'collect',
      collectAmount: 800,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });

    // Advance to 2026-09-03 (2 days overdue for resLateMonth: 3000 + 2*200 + 100 late fee = 3500)
    advanceDays(db, db.countNights(db.getCurrentBusinessDate(), '2026-09-03'));
    db.checkoutReservation(resLateMonth.reservationId, {
      settleMode: 'collect',
      collectAmount: 500,
      lateCheckoutFee: 100,
      paymentMethod: 'نقداً',
      userId: 1
    });

    // --- Seed 1: Active on-schedule daily booking on 2026-09-03 (fractional halalas, discount & active deposit) ---
    const curDay = db.getCurrentBusinessDate();
    const resDaily = db.createReservation({
      guestName: 'نزيل فاتورة يومية',
      guestPhone: '0507000001',
      guestIdNumber: '1070000001',
      roomId: rDaily.id,
      checkInDate: curDay,
      checkOutDate: addDays(curDay, 3),
      totalPrice: 379.99,
      paidAmount: 379.99,
      depositAmount: 150,
      discountAmount: 20,
      discountReason: 'خصم 3 ليال',
      paymentMethod: 'نقداً',
      userId: 1
    });

    // --- Seed 7: Monthly corporate group undergoing cross-room internal rebalancing + real cash refund ---
    // Room MA paid 3000 cash, Room MB added later with 0 direct payment; custom 2000 total (1000 each)
    // -> Room MA gets -1000 'تسوية داخلية' + -1000 real cash refund; Room MB gets ONLY +1000 'تسوية داخلية'
    const grpMonthlyReb = db.createGroupReservation({
      guestId: comp.id,
      bookingType: 'حجز شهري',
      checkInDate: curDay,
      monthsCount: 1,
      rooms: [{ roomId: rCorpMA.id, monthlyPrice: 3000, guestName: 'نزيل شهري شركة أ' }],
      paidAmount: 3000,
      paymentMethod: 'نقداً',
      userId: 1
    });
    const addedMB = db.addRoomsToGroup(
      grpMonthlyReb.groupId,
      [{ roomId: rCorpMB.id, monthlyPrice: 3000, guestName: 'نزيل شهري شركة ب' }],
      { userId: 1 }
    );
    const corpMonthAId = grpMonthlyReb.reservationIds[0];
    const corpMonthBId = addedMB.addedReservationIds[0];
    db.checkoutGroupReservation(grpMonthlyReb.groupId, {
      settlementMode: 'custom',
      customTotalAmount: 2000,
      settlementReason: 'تسوية شهرية خاصة',
      paymentMethod: 'نقداً',
      userId: 1
    });

    // --- Seed 8: Day-Use booking (room rate 200/night, agreed day-use total 120) ---
    const resDayUse = db.createReservation({
      guestName: 'نزيل استخدام يومي',
      guestPhone: '0507000008',
      roomId: rDayUse.id,
      bookingType: 'استخدام يومي',
      checkInDate: curDay,
      checkOutDate: curDay,
      totalPrice: 120,
      paidAmount: 120,
      paymentMethod: 'نقداً',
      userId: 1
    });

    // --- Seed 9: Admin-edited daily invoice (2 nights @ 200 = 400 -> edited to 350 with 50 refund) ---
    const resEdited = db.createReservation({
      guestName: 'نزيل سند معدل',
      guestPhone: '0507000009',
      roomId: rEdited.id,
      checkInDate: curDay,
      checkOutDate: addDays(curDay, 2),
      totalPrice: 400,
      paidAmount: 400,
      paymentMethod: 'نقداً',
      userId: 1
    });
    db.updateReservationReceipt({
      reservationId: resEdited.reservationId,
      totalPrice: 350,
      paidAmount: 350,
      paymentMethod: 'نقداً',
      userId: 1
    });

    // ---------------- Mount REAL dashboard.js inside sandboxed VM ----------------
    const brandingJson = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config', 'branding.json'), 'utf8'));
    const activeBrand = brandingJson.brands[brandingJson.activeBrand];
    const dashboardAppSrc = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/dashboard-app.js'), 'utf8');
    const dashboardSrc = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/dashboard.js'), 'utf8');

    const domMap = new Map();
    const createStubEl = (id = '') => {
      const listeners = new Map();
      const dynamicButtons = [];
      let _innerHTML = '';
      const el = {
        id,
        value: '',
        textContent: '',
        title: '',
        hidden: false,
        disabled: false,
        checked: false,
        dataset: {},
        style: {},
        children: [],
        parentNode: null,
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
        setAttribute() {},
        getAttribute: () => null,
        removeAttribute() {},
        appendChild(child) { this.children.push(child); return child; },
        removeChild() {},
        insertAdjacentHTML() {},
        focus() {},
        select() {},
        click() { this._dispatch('click', { target: this, preventDefault() {}, stopPropagation() {} }); },
        addEventListener(ev, fn) {
          const list = listeners.get(ev) || [];
          list.push(fn);
          listeners.set(ev, list);
        },
        _dispatch(ev, evtObj) {
          for (const fn of (listeners.get(ev) || [])) fn(evtObj);
        },
        querySelector: () => null,
        querySelectorAll(selector) {
          if (selector === 'button[data-cycle-index]') return dynamicButtons;
          return [];
        },
        getBoundingClientRect: () => ({ width: 800, height: 600, top: 0, left: 0, right: 800, bottom: 600 }),
        get innerHTML() { return _innerHTML; },
        set innerHTML(html) {
          _innerHTML = String(html ?? '');
          dynamicButtons.length = 0;
          const regex = /data-cycle-index="(-?\d+)"/g;
          let m;
          while ((m = regex.exec(_innerHTML)) !== null) {
            const btn = createStubEl(`cycle-btn-${m[1]}`);
            btn.dataset = { cycleIndex: m[1] };
            dynamicButtons.push(btn);
          }
        }
      };
      if (id) domMap.set(id, el);
      return el;
    };
    const getOrCreateEl = (id) => {
      if (!domMap.has(id)) createStubEl(id);
      return domMap.get(id);
    };

    const storage = new Map([['currentUserRole', 'Admin'], ['currentUsername', 'admin'], ['currentUserId', '1']]);
    const localStorageStub = {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k)
    };

    const sandboxDoc = {
      readyState: 'complete',
      title: 'Rayhana Test',
      body: createStubEl('__body'),
      documentElement: createStubEl('__html'),
      getElementById: (id) => getOrCreateEl(id),
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: () => createStubEl(),
      addEventListener() {}
    };

    const sandboxWindow = {
      document: sandboxDoc,
      localStorage: localStorageStub,
      location: { href: '', reload() {} },
      innerWidth: 1280,
      innerHeight: 800,
      addEventListener() {},
      removeEventListener() {},
      setInterval: () => 0,
      clearInterval: () => {},
      setTimeout: () => 0,
      clearTimeout: () => {},
      requestAnimationFrame: () => 0,
      cancelAnimationFrame: () => {},
      matchMedia: () => ({ matches: false, addEventListener() {} }),
      api: {
        getAppInfo: async () => ({ user: { id: 1, username: 'admin', role: 'Admin' }, dbPath: 'test.db' }),
        getDailyBackupStatus: async () => ({ success: false }),
        getHotelBusinessState: async () => ({ success: true, data: db.getHotelBusinessState() }),
        getBusinessDaySettings: async () => ({ success: true, data: db.getBusinessDaySettings() }),
        getPendingShiftReconciliationAudits: async () => ({ success: true, data: [] }),
        getInvoiceData: async (rid) => {
          const data = db.getReservationById(rid);
          if (!data) return { success: false, error: 'not found' };
          if (data.booking_type === 'حجز شهري') data.monthly_billing_periods = db.getMonthlyBillingPeriods(rid);
          return { success: true, data };
        },
        getReservationPayments: async (rid) => ({ success: true, data: db.getReservationPayments(rid) }),
        getReservationDepositMovements: async (rid) => ({ success: true, data: db.getReservationDepositMovements(rid) }),
        getReceiptStayPolicies: async () => ({ success: true, data: db.getReceiptStayPolicies() })
      }
    };

    const vmContext = vm.createContext({
      window: sandboxWindow,
      document: sandboxDoc,
      localStorage: localStorageStub,
      navigator: { userAgent: 'node-test' },
      console: { log() {}, info() {}, warn() {}, error() {}, assert() {} },
      Intl,
      Date,
      Math,
      Number,
      String,
      Boolean,
      Array,
      Object,
      Set,
      Map,
      JSON,
      RegExp,
      Error,
      Promise,
      parseInt,
      parseFloat,
      isNaN,
      isFinite,
      encodeURIComponent,
      decodeURIComponent,
      setTimeout: () => 0,
      clearTimeout: () => {},
      setInterval: () => 0,
      clearInterval: () => {},
      requestAnimationFrame: () => 0
    });

    vm.runInContext(dashboardAppSrc, vmContext, { filename: 'dashboard-app.js' });
    sandboxWindow.DashboardApp.Helpers.getActiveBrand = () => activeBrand;
    sandboxWindow.DashboardApp.State.businessDate = db.getCurrentBusinessDate();
    vm.runInContext(dashboardSrc, vmContext, { filename: 'dashboard.js' });

    const stripTags = (html) => String(html || '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    const extractTotalsMap = (html) => {
      const result = new Map();
      const lineRegex = /<div class="receipt-total-line[^"]*"[^>]*>[\s\S]*?<span>([\s\S]*?)<\/span>[\s\S]*?<span[^>]*>([\s\S]*?)<\/span>[\s\S]*?<\/div>/g;
      let match;
      while ((match = lineRegex.exec(html)) !== null) {
        const label = stripTags(match[1]).replace(/:$/, '').trim();
        const value = stripTags(match[2]).trim();
        result.set(label, value);
      }
      return result;
    };

    const printableEl = getOrCreateEl('invoice-printable-area');
    const tabsBarEl = getOrCreateEl('invoice-receipt-tabs-bar');
    const tabsContainerEl = getOrCreateEl('invoice-receipt-tabs-container');

    // ---------------- ASSERT 1: Daily Invoice (fractional halalas + discount + deposit) ----------------
    await sandboxWindow.openInvoiceModal(resDaily.reservationId);
    const htmlDaily = printableEl.innerHTML;
    const totalsDaily = extractTotalsMap(htmlDaily);
    assert.equal(tabsBarEl.style.display, 'none', 'Daily invoice must hide monthly tabs bar');
    assert.ok(htmlDaily.includes('نزيل فاتورة يومية'));
    assert.ok(htmlDaily.includes('399.99'), 'Daily items table must show 3 x 133.33 = 399.99');
    assert.equal(totalsDaily.get('المجموع قبل الخصم'), '399.99 ر.س');
    assert.equal(totalsDaily.get('الخصم المعتمد'), '- 20.00 ر.س');
    assert.equal(totalsDaily.get('الإجمالي الصافي'), '379.99 ر.س');
    assert.equal(totalsDaily.get('المبلغ المدفوع'), '379.99 ر.س');
    assert.equal(totalsDaily.get('المبلغ المتبقي'), '0.00 ر.س');
    assert.equal(totalsDaily.has('المبلغ المسترد'), false);
    assert.ok(htmlDaily.includes('150.00 ر.س'), 'Daily invoice must display 150.00 deposit balance');
    assert.ok(htmlDaily.includes('سجل حركات التأمين'), 'Daily invoice must include deposit movement ledger');

    // ---------------- ASSERT 2: Monthly Invoice (consolidated + single-cycle tab) ----------------
    await sandboxWindow.openInvoiceModal(resMonthly.reservationId);
    const htmlMonthlyAll = printableEl.innerHTML;
    const totalsMonthlyAll = extractTotalsMap(htmlMonthlyAll);
    assert.equal(tabsBarEl.style.display, 'flex', 'Monthly 2-cycle invoice must show tabs bar');
    assert.ok(htmlMonthlyAll.includes('عقد إيجار'), 'Monthly invoice must render عقد إيجار header');
    assert.equal(totalsMonthlyAll.get('المجموع قبل الخصم'), '6,000.00 ر.س');
    assert.equal(totalsMonthlyAll.get('الخصم المعتمد'), '- 300.00 ر.س');
    assert.equal(totalsMonthlyAll.get('الإجمالي الصافي'), '5,700.00 ر.س');
    assert.equal(totalsMonthlyAll.get('المبلغ المدفوع'), '5,700.00 ر.س');
    assert.equal(totalsMonthlyAll.get('المبلغ المتبقي'), '0.00 ر.س');

    // Click Month 2 tab (cycleIndex = 1)
    const cycle2Btn = tabsContainerEl.querySelectorAll('button[data-cycle-index]').find((b) => b.dataset.cycleIndex === '1');
    assert.ok(cycle2Btn, 'Month 2 cycle tab button must exist');
    cycle2Btn.click();
    const htmlMonthlyC2 = printableEl.innerHTML;
    const totalsMonthlyC2 = extractTotalsMap(htmlMonthlyC2);
    assert.ok(htmlMonthlyC2.includes(mPay2a.receiptNumber), 'Month 2 tab must display Month 2 receipt number');
    assert.equal(totalsMonthlyC2.get('المجموع قبل الخصم'), '3,000.00 ر.س');
    assert.equal(totalsMonthlyC2.get('الخصم المعتمد'), '- 100.00 ر.س');
    assert.equal(totalsMonthlyC2.get('الإجمالي الصافي'), '2,900.00 ر.س');
    assert.equal(totalsMonthlyC2.get('المبلغ المدفوع'), '2,900.00 ر.س');
    assert.equal(totalsMonthlyC2.get('المبلغ المتبقي'), '0.00 ر.س');

    // ---------------- ASSERT 3: Daily Early Checkout with Reverted Discount ----------------
    await sandboxWindow.openInvoiceModal(resEarly.reservationId);
    const htmlEarly = printableEl.innerHTML;
    const totalsEarly = extractTotalsMap(htmlEarly);
    assert.equal(totalsEarly.has('الخصم المعتمد'), false, 'Reverted early-checkout discount must NOT appear on invoice');
    assert.equal(totalsEarly.get('الإجمالي الصافي'), '200.00 ر.س');
    assert.equal(totalsEarly.get('المبلغ المسدد مسبقا'), '550.00 ر.س');
    assert.equal(totalsEarly.get('المبلغ المسترد'), '- 350.00 ر.س');
    assert.equal(totalsEarly.get('صافي المدفوع'), '200.00 ر.س');
    assert.equal(totalsEarly.get('المبلغ المتبقي'), '0.00 ر.س');

    // ---------------- ASSERT 4a: Daily Invoice with Late Checkout Fee ----------------
    await sandboxWindow.openInvoiceModal(resLateDaily.reservationId);
    const htmlLateDaily = printableEl.innerHTML;
    const totalsLateDaily = extractTotalsMap(htmlLateDaily);
    assert.ok(htmlLateDaily.includes('مبلغ إضافي لتأخير المغادرة'), 'Daily invoice must render late checkout fee row');
    assert.ok(htmlLateDaily.includes('+ 75.00 ر.س'), 'Daily late checkout fee row must show + 75.00');
    assert.equal(totalsLateDaily.get('الإجمالي الصافي'), '475.00 ر.س');
    assert.equal(totalsLateDaily.get('المبلغ المدفوع'), '475.00 ر.س');
    assert.equal(totalsLateDaily.get('المبلغ المتبقي'), '0.00 ر.س');

    // ---------------- ASSERT 4b: Monthly Overdue Invoice with Late Checkout Fee ----------------
    await sandboxWindow.openInvoiceModal(resLateMonth.reservationId);
    const htmlLateMonth = printableEl.innerHTML;
    const totalsLateMonth = extractTotalsMap(htmlLateMonth);
    assert.ok(htmlLateMonth.includes('3,400.00 ر.س'), 'Monthly overdue invoice must render 3,400.00 accommodation period row (3,000 + 2 overdue days)');
    assert.ok(htmlLateMonth.includes('+ 100.00 ر.س'), 'Monthly late checkout invoice must render + 100.00 late fee row');
    assert.equal(totalsLateMonth.get('المجموع قبل الخصم'), '3,500.00 ر.س', 'Monthly totals card gross must equal total + discount (including late fee)');
    assert.equal(totalsLateMonth.get('الخصم المعتمد'), '- 0.00 ر.س');
    assert.equal(totalsLateMonth.get('الإجمالي الصافي'), '3,500.00 ر.س');
    assert.equal(totalsLateMonth.get('المبلغ المدفوع'), '3,500.00 ر.س');
    assert.equal(totalsLateMonth.get('المبلغ المتبقي'), '0.00 ر.س');

    // ---------------- ASSERT 5a: Corporate Child Rooms After PURE Internal Rebalancing ----------------
    // Room A had +400 cash & -200 'تسوية داخلية' (net paid 200, ZERO customer refund!)
    await sandboxWindow.openInvoiceModal(corpRoomAId);
    const htmlCorpA = printableEl.innerHTML;
    const totalsCorpA = extractTotalsMap(htmlCorpA);
    assert.equal(totalsCorpA.get('الإجمالي الصافي'), '200.00 ر.س');
    assert.equal(totalsCorpA.get('المبلغ المدفوع'), '200.00 ر.س');
    assert.equal(totalsCorpA.get('المبلغ المتبقي'), '0.00 ر.س');
    assert.equal(totalsCorpA.has('المبلغ المسترد'), false, 'Internal rebalancing -200 must NOT render as customer refund');
    assert.equal(totalsCorpA.has('المبلغ المسدد مسبقا'), false, 'Internal rebalancing must NOT trigger pre-refund collected row');
    assert.equal(htmlCorpA.includes('تسوية داخلية'), false, 'Internal rebalancing method must NOT appear on individual invoice');

    // Room B had +200 'تسوية داخلية' & +50 cash (net paid 250, ZERO refund)
    await sandboxWindow.openInvoiceModal(corpRoomBId);
    const htmlCorpB = printableEl.innerHTML;
    const totalsCorpB = extractTotalsMap(htmlCorpB);
    assert.equal(totalsCorpB.get('الإجمالي الصافي'), '250.00 ر.س');
    assert.equal(totalsCorpB.get('المبلغ المدفوع'), '250.00 ر.س');
    assert.equal(totalsCorpB.get('المبلغ المتبقي'), '0.00 ر.س');
    assert.equal(totalsCorpB.has('المبلغ المسترد'), false);
    assert.equal(htmlCorpB.includes('تسوية داخلية'), false);

    // ---------------- ASSERT 5b: Corporate Child Room After Internal Rebalancing + Real Cash Refund ----------------
    // Room C had +650, +400, -50 ('تسوية داخلية'), -300 (real cash refund) -> net paid 700
    await sandboxWindow.openInvoiceModal(corpRoomCId);
    const htmlCorpC = printableEl.innerHTML;
    const totalsCorpC = extractTotalsMap(htmlCorpC);
    assert.equal(totalsCorpC.get('الإجمالي الصافي'), '700.00 ر.س');
    assert.equal(totalsCorpC.get('المبلغ المسدد مسبقا'), '1,000.00 ر.س', 'Pre-refund collected must adjust by internal shift so 1,000 - 300 === 700');
    assert.equal(totalsCorpC.get('المبلغ المسترد'), '- 300.00 ر.س', 'Refunded total must show ONLY real 300 cash refund (excluding -50 internal shift)');
    assert.equal(totalsCorpC.get('صافي المدفوع'), '700.00 ر.س');
    assert.equal(totalsCorpC.get('المبلغ المتبقي'), '0.00 ر.س');
    assert.equal(htmlCorpC.includes('تسوية داخلية'), false);

    // Room D had +650 cash & +50 ('تسوية داخلية') -> net paid 700, zero refund
    await sandboxWindow.openInvoiceModal(corpRoomDId);
    const htmlCorpD = printableEl.innerHTML;
    const totalsCorpD = extractTotalsMap(htmlCorpD);
    assert.equal(totalsCorpD.get('الإجمالي الصافي'), '700.00 ر.س');
    assert.equal(totalsCorpD.get('المبلغ المدفوع'), '700.00 ر.س');
    assert.equal(totalsCorpD.get('المبلغ المتبقي'), '0.00 ر.س');
    assert.equal(totalsCorpD.has('المبلغ المسترد'), false);

    // ---------------- ASSERT 6: Transferred Daily Room Invoice (multi-segment reconciliation) ----------------
    await sandboxWindow.openInvoiceModal(resXfer.reservationId);
    const htmlXfer = printableEl.innerHTML;
    const totalsXfer = extractTotalsMap(htmlXfer);
    assert.ok(htmlXfer.includes('سجل حركات نقل وترقية الغرف خلال الإقامة'), 'Transferred invoice must display room transfer history table');
    assert.equal(htmlXfer.includes('1,200.00'), false, 'Transferred invoice must NOT display naive 3 x 400 = 1,200.00 subtotal');
    assert.equal(totalsXfer.get('الإجمالي الصافي'), '1,000.00 ر.س');
    assert.equal(totalsXfer.get('المبلغ المدفوع'), '1,000.00 ر.س');
    assert.equal(totalsXfer.get('المبلغ المتبقي'), '0.00 ر.س');

    // ---------------- ASSERT 7: Monthly Corporate Child Rooms After Internal Rebalancing (Consolidated + Single-Cycle Tabs) ----------------
    // DB layer itself must NOT leak 'تسوية داخلية' into period paymentMethod or receiptNumber
    const dbPeriodsMA = db.getMonthlyBillingPeriods(corpMonthAId);
    const dbPeriodsMB = db.getMonthlyBillingPeriods(corpMonthBId);
    assert.equal(dbPeriodsMA[0].amount, 1000);
    assert.equal(dbPeriodsMA[0].paymentMethod, 'نقداً', 'DB period paymentMethod must ignore internal rebalancing and resolve cleanly to نقداً');
    assert.equal(dbPeriodsMB[0].amount, 1000);
    assert.equal(dbPeriodsMB[0].paymentMethod, '', 'DB period with ONLY internal rebalancing must not leak تسوية داخلية');
    assert.equal(dbPeriodsMB[0].receiptNumber, null, 'DB period with ONLY internal rebalancing must not expose internal shift voucher');

    // Room MA: paid 3000 cash, -1000 internal shift, -1000 real cash refund -> net 1000
    await sandboxWindow.openInvoiceModal(corpMonthAId);
    const htmlCorpMAAll = printableEl.innerHTML;
    const totalsCorpMAAll = extractTotalsMap(htmlCorpMAAll);
    assert.equal(htmlCorpMAAll.includes('تسوية داخلية'), false);
    assert.equal(totalsCorpMAAll.get('المجموع قبل الخصم'), '3,000.00 ر.س');
    assert.equal(totalsCorpMAAll.get('الخصم المعتمد'), '- 2,000.00 ر.س');
    assert.equal(totalsCorpMAAll.get('الإجمالي الصافي'), '1,000.00 ر.س');
    assert.equal(totalsCorpMAAll.get('المبلغ المسدد مسبقا'), '2,000.00 ر.س');
    assert.equal(totalsCorpMAAll.get('المبلغ المسترد'), '- 1,000.00 ر.س');
    assert.equal(totalsCorpMAAll.get('صافي المدفوع'), '1,000.00 ر.س');
    assert.equal(totalsCorpMAAll.get('المبلغ المتبقي'), '0.00 ر.س');
    // Switch Room MA to Month 1 single-cycle tab
    const maCycle1Btn = tabsContainerEl.querySelectorAll('button[data-cycle-index]').find((b) => b.dataset.cycleIndex === '0');
    assert.ok(maCycle1Btn, 'Monthly corporate child Room MA must expose Month 1 tab');
    maCycle1Btn.click();
    const htmlCorpMAC1 = printableEl.innerHTML;
    const totalsCorpMAC1 = extractTotalsMap(htmlCorpMAC1);
    assert.equal(htmlCorpMAC1.includes('تسوية داخلية'), false);
    assert.equal(totalsCorpMAC1.get('الإجمالي الصافي'), '1,000.00 ر.س');
    assert.equal(totalsCorpMAC1.get('المبلغ المدفوع'), '1,000.00 ر.س');
    assert.equal(totalsCorpMAC1.get('المبلغ المتبقي'), '0.00 ر.س');

    // Room MB: 0 direct payment, +1000 internal shift ONLY -> consolidated + Month 1 single-cycle view
    const internalOnlyShiftReceipt = db.getReservationPayments(corpMonthBId)[0].receipt_number;
    await sandboxWindow.openInvoiceModal(corpMonthBId, { receiptNumber: internalOnlyShiftReceipt });
    const htmlCorpMBAll = printableEl.innerHTML;
    const totalsCorpMBAll = extractTotalsMap(htmlCorpMBAll);
    assert.equal(htmlCorpMBAll.includes('تسوية داخلية'), false, 'Monthly corporate child funded only by internal shift must never show تسوية داخلية');
    assert.equal(htmlCorpMBAll.includes(internalOnlyShiftReceipt), false, 'Internal shift receipt must NOT be displayed on monthly child invoice');
    assert.equal(totalsCorpMBAll.get('المجموع قبل الخصم'), '3,000.00 ر.س');
    assert.equal(totalsCorpMBAll.get('الخصم المعتمد'), '- 2,000.00 ر.س');
    assert.equal(totalsCorpMBAll.get('الإجمالي الصافي'), '1,000.00 ر.س');
    assert.equal(totalsCorpMBAll.get('المبلغ المدفوع'), '1,000.00 ر.س');
    assert.equal(totalsCorpMBAll.get('المبلغ المتبقي'), '0.00 ر.س');
    assert.equal(totalsCorpMBAll.has('المبلغ المسترد'), false);
    const mbCycle1Btn = tabsContainerEl.querySelectorAll('button[data-cycle-index]').find((b) => b.dataset.cycleIndex === '0');
    assert.ok(mbCycle1Btn, 'Monthly corporate child Room MB must expose Month 1 tab');
    mbCycle1Btn.click();
    const htmlCorpMBC1 = printableEl.innerHTML;
    const totalsCorpMBC1 = extractTotalsMap(htmlCorpMBC1);
    assert.equal(htmlCorpMBC1.includes('تسوية داخلية'), false);
    assert.equal(htmlCorpMBC1.includes(internalOnlyShiftReceipt), false, 'Single-cycle tab must NOT display internal shift voucher number');
    assert.equal(totalsCorpMBC1.get('الإجمالي الصافي'), '1,000.00 ر.س');
    assert.equal(totalsCorpMBC1.get('المبلغ المدفوع'), '1,000.00 ر.س');
    assert.equal(totalsCorpMBC1.get('المبلغ المتبقي'), '0.00 ر.س');

    // ---------------- ASSERT 8: Day-Use Invoice (line-item rate & subtotal reconcile with agreed 120.00) ----------------
    await sandboxWindow.openInvoiceModal(resDayUse.reservationId);
    const htmlDayUse = printableEl.innerHTML;
    const totalsDayUse = extractTotalsMap(htmlDayUse);
    assert.equal(htmlDayUse.includes('200.00 ر.س'), false, 'Day-use invoice must NOT show room nightly rate 200.00 when agreed day-use price is 120.00');
    assert.ok(htmlDayUse.includes('120.00 ر.س'), 'Day-use invoice items table must display 120.00');
    assert.equal(totalsDayUse.get('الإجمالي الصافي'), '120.00 ر.س');
    assert.equal(totalsDayUse.get('المبلغ المدفوع'), '120.00 ر.س');
    assert.equal(totalsDayUse.get('المبلغ المتبقي'), '0.00 ر.س');

    // ---------------- ASSERT 9: Admin-Edited Daily Invoice (items table reconciles to edited 350.00, not 2x200=400) ----------------
    await sandboxWindow.openInvoiceModal(resEdited.reservationId);
    const htmlEdited = printableEl.innerHTML;
    const totalsEdited = extractTotalsMap(htmlEdited);
    const editedTableBody = (htmlEdited.match(/<table class="receipt-items-table"[\s\S]*?<tbody>([\s\S]*?)<\/tbody>/) || [])[1] || '';
    assert.equal(editedTableBody.includes('400.00 ر.س'), false, 'Edited receipt items table must NOT show stale 400.00 subtotal');
    assert.ok(editedTableBody.includes('350.00 ر.س'), 'Edited receipt items table must show updated 350.00 subtotal');
    assert.equal(totalsEdited.get('الإجمالي الصافي'), '350.00 ر.س');
    assert.equal(totalsEdited.get('المبلغ المسدد مسبقا'), '400.00 ر.س');
    assert.equal(totalsEdited.get('المبلغ المسترد'), '- 50.00 ر.س');
    assert.equal(totalsEdited.get('صافي المدفوع'), '350.00 ر.س');
    assert.equal(totalsEdited.get('المبلغ المتبقي'), '0.00 ر.س');

    assertGlobalZeroDriftAccounting(db, conn, 'suite-10-individual-invoice-rendering');
  }, { businessDate: '2026-08-01' });
});
