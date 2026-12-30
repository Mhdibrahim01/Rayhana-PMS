'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { withSafeDatabase, assertDatabaseIntegrity } = require('./helpers/safe-temp-db');
const { FakeIpcMain, createFakeDeps } = require('./helpers/fake-ipc');
const { registerAllIpcHandlers } = require('../ipc');

function addDays(isoDate, days) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

function advanceBusinessDate(db, conn, days) {
  let current = db.getCurrentBusinessDate();
  for (let i = 0; i < days; i++) {
    const res = db.runNightAudit(1, current);
    assert.equal(res.success, true);
    current = res.currentBusinessDate;
  }
  return current;
}

test('1. Daily early checkout recalculates actual nights, refunds overpayment, updates checkout dates, and stays exact in Shift Audit', async () => {
  await withSafeDatabase(async (db, conn) => {
    const day0 = db.getCurrentBusinessDate();
    const bookedOut = addDays(day0, 5); // 5 nights
    const rooms = db.getAllRooms().slice(0, 5);
    const customer = db.addCustomer({ name: 'عميل المغادرة المبكرة', phone: '0551002003' });

    // Book 5 rooms x 5 nights x 200 = 5,000 SAR, paid 5,000 upfront + 500 deposit
    const created = db.createGroupReservation({
      guestId: customer.id,
      bookingType: 'عادي',
      checkInDate: day0,
      checkOutDate: bookedOut,
      rooms: rooms.map((r) => ({ roomId: r.id, customNightlyPrice: 200 })),
      paidAmount: 5000,
      depositAmount: 500,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });
    assert.equal(created.grandTotal, 5000);

    // Advance 2 nights -> 2 nights consumed (5 * 2 * 200 = 2,000 SAR)
    const day2 = advanceBusinessDate(db, conn, 2);

    const preview = db.previewGroupCheckout(created.groupId, { depositAction: 'refund' });
    assert.equal(preview.hasEarlyCheckout, true);
    assert.equal(preview.adjustedActiveTotal, 2000);
    assert.equal(preview.netDueAtCheckout, 0);
    assert.equal(preview.refundDueFromOverpayment, 3000);
    assert.equal(preview.depositRefunded, 500);

    const out = db.checkoutGroupReservation(created.groupId, {
      depositAction: 'refund',
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });
    assert.equal(out.success, true);
    assert.equal(out.status, 'مكتمل');
    assert.equal(out.hasEarlyCheckout, true);
    assert.equal(out.adjustedActiveTotal, 2000);
    assert.equal(out.refundedAmount, 3000);
    assert.equal(out.depositRefunded, 500);
    assert.ok(out.masterRefundReceipt && out.masterRefundReceipt.startsWith('GREC-'));

    // Verify all 5 rooms updated dates and totals accurately
    const detail = db.getReservationGroupById(created.groupId);
    assert.equal(detail.group.check_out_date, day2);
    assert.equal(detail.financials.grandTotal, 2000);
    assert.equal(detail.financials.totalPaid, 2000);
    assert.equal(detail.financials.remainingBalance, 0);
    assert.equal(detail.financials.totalDeposit, 0);
    for (const r of detail.rooms) {
      assert.equal(r.check_out_date, day2);
      assert.equal(r.booked_check_out_date, bookedOut);
      assert.equal(r.total_price, 400);
      assert.equal(r.ledger_paid_amount, 400);
    }

    // Shift Audit on Day 2 shows exact -3,000 transfer refund and 500 deposit refunded (zero double counting)
    const auditDay2 = db.getShiftAuditReport(day2, day2);
    assert.equal(auditDay2.financials.totalRevenue, -3000);
    assert.equal(auditDay2.financials.transferTotal, -3000);
    assert.equal(auditDay2.financials.depositActivity.refunded, 500);

    assertDatabaseIntegrity(conn, 'daily-early-checkout-refund');
  }, { businessDate: '2026-08-01' });
});

test('2. Daily early checkout enforces strict rate reversion (cancels booking discount) and supports Admin checkout discount', async () => {
  await withSafeDatabase(async (db, conn) => {
    const day0 = db.getCurrentBusinessDate();
    const bookedOut = addDays(day0, 5);
    const rooms = db.getAllRooms().slice(0, 3);
    const customer = db.addCustomer({ name: 'عميل اختبار الخصم', phone: '0552003004' });

    // 3 rooms x 5 nights x 200 = 3,000 gross - 300 group discount = 2,700 net; paid 1,000
    const created = db.createGroupReservation({
      guestId: customer.id,
      bookingType: 'عادي',
      checkInDate: day0,
      checkOutDate: bookedOut,
      rooms: rooms.map((r) => ({ roomId: r.id, customNightlyPrice: 200 })),
      groupDiscountAmount: 300,
      groupDiscountReason: 'خصم إقامة 5 ليالٍ',
      paidAmount: 1000,
      paymentMethod: 'نقداً',
      userId: 1
    });
    assert.equal(created.grandTotal, 2700);

    // Advance 2 nights -> actual base = 3 * 2 * 200 = 1,200 SAR
    advanceBusinessDate(db, conn, 2);

    // Without checkout discount: 300 booking discount is reverted -> net = 1,200, due = 200
    const p1 = db.previewGroupCheckout(created.groupId);
    assert.equal(p1.hasEarlyCheckout, true);
    assert.equal(p1.totalBookingDiscountReverted, 300);
    assert.equal(p1.adjustedActiveTotal, 1200);
    assert.equal(p1.netDueAtCheckout, 200);

    // With explicit Admin checkout discount of 100 -> net = 1,100, due = 100
    const p2 = db.previewGroupCheckout(created.groupId, { discountAmount: 100 });
    assert.equal(p2.adjustedActiveTotal, 1100);
    assert.equal(p2.netDueAtCheckout, 100);

    // Checkout discount without reason must be blocked
    assert.throws(() => {
      db.checkoutGroupReservation(created.groupId, { discountAmount: 100, discountReason: '', paidNow: 100, userId: 1 });
    }, /سبب الخصم مطلوب/);

    const out = db.checkoutGroupReservation(created.groupId, {
      discountAmount: 100,
      discountReason: 'خصم تسوية إدارية للمغادرة المبكرة',
      paidNow: 100,
      paymentMethod: 'نقداً',
      userId: 1
    });
    assert.equal(out.success, true);
    assert.equal(out.adjustedActiveTotal, 1100);
    assert.equal(out.paidNow, 100);
    assert.equal(out.remainingBalance, 0);

    assertDatabaseIntegrity(conn, 'early-checkout-discount-reversion');
  }, { businessDate: '2026-08-01' });
});

test('3. Late / overdue corporate checkout accrues overdue nights AND classifies manual late checkout fee in Shift Audit', async () => {
  await withSafeDatabase(async (db, conn) => {
    const day0 = db.getCurrentBusinessDate();
    const bookedOut = addDays(day0, 2); // 2 nights
    const rooms = db.getAllRooms().slice(0, 3);
    const customer = db.addCustomer({ name: 'عميل التأخير', phone: '0553004005' });

    // 3 rooms x 2 nights x 200 = 1,200 SAR, paid 1,200 upfront
    const created = db.createGroupReservation({
      guestId: customer.id,
      bookingType: 'عادي',
      checkInDate: day0,
      checkOutDate: bookedOut,
      rooms: rooms.map((r) => ({ roomId: r.id, customNightlyPrice: 200 })),
      paidAmount: 1200,
      paymentMethod: 'نقداً',
      userId: 1
    });

    // Advance 4 nights (2 nights overdue -> 3 * 4 * 200 = 2,400 SAR)
    const day4 = advanceBusinessDate(db, conn, 4);

    // Mid-stay check: group folio accurately reflects overdue accrued balance (1,200 remaining)
    const midDetail = db.getReservationGroupById(created.groupId);
    assert.equal(midDetail.financials.grandTotal, 2400);
    assert.equal(midDetail.financials.remainingBalance, 1200);

    // Checkout preview with 150 SAR manual late checkout fee
    const preview = db.previewGroupCheckout(created.groupId, { lateCheckoutFee: 150 });
    assert.equal(preview.hasOverdueRooms, true);
    assert.equal(preview.activeGrandTotalBeforeAdj, 2400);
    assert.equal(preview.extraLateFee, 150);
    assert.equal(preview.adjustedActiveTotal, 2550);
    assert.equal(preview.netDueAtCheckout, 1350);

    const out = db.checkoutGroupReservation(created.groupId, {
      lateCheckoutFee: 150,
      paymentMethod: 'بطاقة / مدى',
      paidNow: 1350,
      userId: 1
    });
    assert.equal(out.success, true);
    assert.equal(out.hasOverdueRooms, true);
    assert.equal(out.adjustedActiveTotal, 2550);
    assert.equal(out.paidNow, 1350);
    assert.ok(out.lateFeeReceiptNumber && out.lateFeeReceiptNumber.startsWith('GREC-'));

    // Shift Audit on Day 4: totalRevenue = 1350, cardTotal = 1350, lateCheckoutFeesCollected = 150!
    const auditDay4 = db.getShiftAuditReport(day4, day4);
    assert.equal(auditDay4.financials.totalRevenue, 1350);
    assert.equal(auditDay4.financials.cardTotal, 1350);
    assert.equal(auditDay4.financials.lateCheckoutFeesCollected, 150);

    const finalDetail = db.getReservationGroupById(created.groupId);
    assert.equal(finalDetail.group.check_out_date, day4);
    assert.equal(finalDetail.financials.totalLateFees, 150);
    assert.equal(finalDetail.financials.remainingBalance, 0);

    assertDatabaseIntegrity(conn, 'overdue-and-late-fee-checkout');
  }, { businessDate: '2026-08-01' });
});

test('4. Monthly corporate early checkout enforces contract policy for Staff and allows Admin actual-nights exception with refund', async () => {
  await withSafeDatabase(async (db, conn) => {
    const ipcMain = new FakeIpcMain();
    const deps = createFakeDeps();
    registerAllIpcHandlers(ipcMain, deps);

    const day0 = db.getCurrentBusinessDate();
    const rooms = db.getAllRooms().slice(0, 2);
    for (const rm of rooms) {
      db.updateRoom({ id: rm.id, room_number: rm.room_number, type: rm.type, price_per_night: 200, monthly_price: 3000, status: rm.status });
    }
    const customer = db.addCustomer({ name: 'عميل العقود الشهرية المبكرة', phone: '0554005006' });

    // Book 2 rooms x 1 month x 3,000 = 6,000 gross - 600 discount = 5,400 net, paid 5,400
    const created = db.createGroupReservation({
      guestId: customer.id,
      bookingType: 'حجز شهري',
      checkInDate: day0,
      monthsCount: 1,
      rooms: rooms.map((r) => ({ roomId: r.id, monthlyPrice: 3000 })),
      groupDiscountAmount: 600,
      groupDiscountReason: 'خصم عقد شهري',
      paidAmount: 5400,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });

    // Advance 5 nights (early departure from 1-month stay)
    advanceBusinessDate(db, conn, 5);

    // A. Staff session attempts 'actual' policy + checkout discount -> IPC MUST strip both and enforce 'contract' (5,400)!
    deps.session.currentUser = { id: 2, username: 'staff', role: 'User' };
    const staffPrev = await ipcMain.invoke('groups:checkout-preview', {}, created.groupId, {
      checkoutPolicy: 'actual',
      discountAmount: 500
    });
    assert.equal(staffPrev.success, true);
    assert.equal(staffPrev.data.canChoosePolicy, false);
    assert.equal(staffPrev.data.checkoutPolicy, 'contract');
    assert.equal(staffPrev.data.adjustedActiveTotal, 5400);
    assert.equal(staffPrev.data.refundDueFromOverpayment, 0);

    // B. Admin session previews 'actual' policy -> 2 rooms x 5 nights x 200 = 2,000 (discount reverted!), refund = 3,400
    deps.session.currentUser = { id: 1, username: 'admin', role: 'Admin' };
    const adminPrev = await ipcMain.invoke('groups:checkout-preview', {}, created.groupId, {
      checkoutPolicy: 'actual'
    });
    assert.equal(adminPrev.success, true);
    assert.equal(adminPrev.data.canChoosePolicy, true);
    assert.equal(adminPrev.data.checkoutPolicy, 'actual');
    assert.equal(adminPrev.data.adjustedActiveTotal, 2000);
    assert.equal(adminPrev.data.refundDueFromOverpayment, 3400);

    // Admin checkout with 'actual' WITHOUT reason must fail
    const noReasonRes = await ipcMain.invoke('groups:checkout', {}, created.groupId, {
      checkoutPolicy: 'actual',
      checkoutPolicyReason: ''
    });
    assert.equal(noReasonRes.success, false);
    assert.match(noReasonRes.error, /سبب الاستثناء مطلوب/);

    // Admin checkout with 'actual' WITH reason succeeds and refunds 3,400 SAR
    const adminOut = await ipcMain.invoke('groups:checkout', {}, created.groupId, {
      checkoutPolicy: 'actual',
      checkoutPolicyReason: 'موافقة الإدارة على إنهاء عقد المشروع مبكراً',
      paymentMethod: 'تحويل بنكي'
    });
    assert.equal(adminOut.success, true);
    assert.equal(adminOut.checkoutPolicy, 'actual');
    assert.equal(adminOut.adjustedActiveTotal, 2000);
    assert.equal(adminOut.refundedAmount, 3400);

    assertDatabaseIntegrity(conn, 'monthly-early-checkout-rbac-actual');
  }, { businessDate: '2026-08-01' });
});

test('5. Checkout discount exceeding paid amount triggers refund, and excessive discount is cleanly rejected', async () => {
  await withSafeDatabase(async (db, conn) => {
    const day0 = db.getCurrentBusinessDate();
    const rooms = db.getAllRooms().slice(0, 2);
    const customer = db.addCustomer({ name: 'عميل تسوية الخصم', phone: '0555006007' });

    // 2 rooms x 2 nights x 200 = 800 SAR, paid 800 upfront
    const created = db.createGroupReservation({
      guestId: customer.id,
      bookingType: 'عادي',
      checkInDate: day0,
      checkOutDate: addDays(day0, 2),
      rooms: rooms.map((r) => ({ roomId: r.id, customNightlyPrice: 200 })),
      paidAmount: 800,
      paymentMethod: 'نقداً',
      userId: 1
    });

    // Advance to scheduled checkout day (Day 2)
    advanceBusinessDate(db, conn, 2);

    // Excessive discount (> 800) rejected cleanly
    assert.throws(() => {
      db.previewGroupCheckout(created.groupId, { discountAmount: 900 });
    }, /خصم المغادرة .* يتجاوز/);

    // Admin grants 200 SAR goodwill discount at checkout -> total becomes 600, paid was 800 -> refunds 200!
    const out = db.checkoutGroupReservation(created.groupId, {
      discountAmount: 200,
      discountReason: 'تعويض صيانة تكييف',
      paymentMethod: 'نقداً',
      userId: 1
    });
    assert.equal(out.success, true);
    assert.equal(out.adjustedActiveTotal, 600);
    assert.equal(out.refundedAmount, 200);
    assert.equal(out.remainingBalance, 0);

    assertDatabaseIntegrity(conn, 'checkout-discount-overpayment-refund');
  }, { businessDate: '2026-08-01' });
});

test('6. Uneven per-room payments + deposit apply rebalances cleanly across sibling rooms with zero cash-drawer distortion', async () => {
  await withSafeDatabase(async (db, conn) => {
    const day0 = db.getCurrentBusinessDate();
    const rooms = db.getAllRooms().slice(0, 2);
    const customer = db.addCustomer({ name: 'عميل التسوية الداخلية', phone: '0556007008' });

    // 2 rooms x 2 nights x 200 = 800 SAR (400/room). Lump-sum paid = 300 (150/room), deposit = 300 (150/room).
    const created = db.createGroupReservation({
      guestId: customer.id,
      bookingType: 'عادي',
      checkInDate: day0,
      checkOutDate: addDays(day0, 2),
      rooms: rooms.map((r) => ({ roomId: r.id, customNightlyPrice: 200 })),
      paidAmount: 300,
      depositAmount: 300,
      paymentMethod: 'نقداً',
      userId: 1
    });

    // Pay 250 directly on Room 1 (so Room 1 is fully paid at 400, Room 2 still paid 150 & owes 250)
    db.addPaymentToReservation({
      reservationId: created.reservationIds[0],
      amount: 250,
      paymentMethod: 'نقداً',
      userId: 1
    });

    // Advance 2 nights to scheduled checkout
    const day2 = advanceBusinessDate(db, conn, 2);

    // Apply deposit: Room 1 owes 0 -> its 150 deposit is REFUNDED; Room 2 owes 250 -> its 150 deposit is APPLIED, leaving 100 due!
    const prev = db.previewGroupCheckout(created.groupId, { depositAction: 'apply' });
    assert.equal(prev.depositApplied, 150);
    assert.equal(prev.depositRefunded, 150);
    assert.equal(prev.netDueAtCheckout, 100);

    const out = db.checkoutGroupReservation(created.groupId, {
      depositAction: 'apply',
      paymentMethod: 'نقداً',
      paidNow: 100,
      userId: 1
    });
    assert.equal(out.success, true);
    assert.equal(out.depositApplied, 150);
    assert.equal(out.depositRefunded, 150);
    assert.equal(out.paidNow, 100);
    assert.equal(out.remainingBalance, 0);

    // Verify Shift Audit on Day 2: +100 cash payment, -150 cash deposit refunded -> net expectedCashInDrawer = -50!
    const audit = db.getShiftAuditReport(day2, day2);
    assert.equal(audit.financials.cashTotal, 100);
    assert.equal(audit.financials.depositCashRefunded, 150);
    assert.equal(audit.financials.expectedCashInDrawer, -50);

    assertDatabaseIntegrity(conn, 'uneven-rooms-deposit-apply');
  }, { businessDate: '2026-08-01' });
});

test('7. Open Contract corporate group accrues nights, refunds advance credit at checkout, and future arrival checkout is blocked', async () => {
  await withSafeDatabase(async (db, conn) => {
    const day0 = db.getCurrentBusinessDate();
    const rooms = db.getAllRooms();
    const customer = db.addCustomer({ name: 'عميل العقد المفتوح', phone: '0557008009' });

    // A. Open contract 2 rooms @ 200/night, advance credit 2,000 SAR
    const openGrp = db.createGroupReservation({
      guestId: customer.id,
      bookingType: 'عقد مفتوح',
      checkInDate: day0,
      rooms: [
        { roomId: rooms[0].id, customNightlyPrice: 200 },
        { roomId: rooms[1].id, customNightlyPrice: 200 }
      ],
      paidAmount: 2000,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });

    // Advance 3 nights -> 2 * 3 * 200 = 1,200 SAR -> 800 SAR refund due!
    const day3 = advanceBusinessDate(db, conn, 3);
    const prev = db.previewGroupCheckout(openGrp.groupId);
    assert.equal(prev.adjustedActiveTotal, 1200);
    assert.equal(prev.netDueAtCheckout, 0);
    assert.equal(prev.refundDueFromOverpayment, 800);

    const out = db.checkoutGroupReservation(openGrp.groupId, {
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });
    assert.equal(out.success, true);
    assert.equal(out.adjustedActiveTotal, 1200);
    assert.equal(out.refundedAmount, 800);
    assert.equal(db.getReservationGroupById(openGrp.groupId).group.check_out_date, day3);

    // B. Future arrival booking cannot be checked out early before check_in_date
    const futureGrp = db.createGroupReservation({
      guestId: customer.id,
      bookingType: 'عادي',
      checkInDate: addDays(day3, 2),
      checkOutDate: addDays(day3, 4),
      rooms: [{ roomId: rooms[2].id, customNightlyPrice: 200 }],
      paidAmount: 0,
      userId: 1
    });
    assert.throws(() => {
      db.checkoutGroupReservation(futureGrp.groupId, { userId: 1 });
    }, /لم تبدأ إقامة الغرفة/);

    assertDatabaseIntegrity(conn, 'open-contract-and-future-guard');
  }, { businessDate: '2026-08-01' });
});

test('8. Monthly receipts rule: 3 months booked together = 1 single receipt; 1+1+1 month extensions = 3 separate cycle receipts + consolidated total', async () => {
  await withSafeDatabase(async (db, conn) => {
    const day0 = db.getCurrentBusinessDate();
    const rooms = db.getAllRooms();
    for (const rm of rooms.slice(0, 4)) {
      db.updateRoom({ id: rm.id, room_number: rm.room_number, type: rm.type, price_per_night: 200, monthly_price: 3000, status: rm.status });
    }

    const customer = db.addCustomer({
      name: 'عميل المشاريع الهندسية',
      phone: '0558889990'
    });
    assert.equal(customer.name, 'عميل المشاريع الهندسية');

    // Scenario A: 3 months booked TOGETHER upfront (2 rooms x 3 months x 3,000 = 18,000) => ONE single billing cycle / receipt
    const grp3Together = db.createGroupReservation({
      guestId: customer.id,
      bookingType: 'حجز شهري',
      checkInDate: day0,
      monthsCount: 3,
      rooms: [
        { roomId: rooms[0].id, monthlyPrice: 3000 },
        { roomId: rooms[1].id, monthlyPrice: 3000 }
      ],
      paidAmount: 18000,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });
    const invTogether = db.getGroupInvoiceData(grp3Together.groupId);
    assert.ok(invTogether.invoiceNumber.startsWith('SND-GRP-'));
    assert.equal(invTogether.billingCycles.length, 1, '3 months booked together must produce 1 single receipt cycle');
    assert.equal(invTogether.billingCycles[0].monthsCount, 3);
    assert.equal(invTogether.billingCycles[0].netAmount, 18000);
    assert.equal(invTogether.billingCycles[0].paidAmount, 18000);
    assert.equal(invTogether.billingCycles[0].remainingBalance, 0);

    // Scenario B: 1 month, THEN extend 1 month, THEN extend 1 month (2 rooms x 3,000/mo) => 3 separate cycle receipts + 18,000 consolidated total
    const grpMonthlySeq = db.createGroupReservation({
      guestId: customer.id,
      bookingType: 'حجز شهري',
      checkInDate: day0,
      monthsCount: 1,
      rooms: [
        { roomId: rooms[2].id, monthlyPrice: 3000 },
        { roomId: rooms[3].id, monthlyPrice: 3000 }
      ],
      paidAmount: 6000,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });

    const ext2 = db.extendGroupReservation({
      groupId: grpMonthlySeq.groupId,
      extendMonths: 1,
      additionalPaidAmount: 6000,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });
    assert.equal(ext2.success, true);
    assert.equal(ext2.cycleIndex, 2);
    assert.equal(ext2.totalAddedCost, 6000);

    const ext3 = db.extendGroupReservation({
      groupId: grpMonthlySeq.groupId,
      extendMonths: 1,
      additionalPaidAmount: 3000, // Partial payment on Month 3
      paymentMethod: 'نقداً',
      userId: 1
    });
    assert.equal(ext3.success, true);
    assert.equal(ext3.cycleIndex, 3);
    assert.equal(ext3.totalAddedCost, 6000);

    const invSeq = db.getGroupInvoiceData(grpMonthlySeq.groupId);
    assert.equal(invSeq.billingCycles.length, 3, 'Month-by-month extensions must produce 3 separate cycle receipts');
    assert.equal(invSeq.billingCycles[0].title, 'الشهر 1');
    assert.equal(invSeq.billingCycles[0].paidAmount, 6000);
    assert.equal(invSeq.billingCycles[0].remainingBalance, 0);
    assert.equal(invSeq.billingCycles[1].title, 'الشهر 2');
    assert.equal(invSeq.billingCycles[1].paidAmount, 6000);
    assert.equal(invSeq.billingCycles[1].remainingBalance, 0);
    assert.equal(invSeq.billingCycles[2].title, 'الشهر 3');
    assert.equal(invSeq.billingCycles[2].paidAmount, 3000);
    assert.equal(invSeq.billingCycles[2].remainingBalance, 3000);

    // Consolidated totals across all 3 cycles
    assert.equal(invSeq.financials.grandTotal, 18000);
    assert.equal(invSeq.financials.totalPaid, 15000);
    assert.equal(invSeq.financials.remainingBalance, 3000);

    assertDatabaseIntegrity(conn, 'monthly-cycles-together-vs-sequential');
  }, { businessDate: '2026-08-01' });
});


test('9. Monthly 2-month booking leaving after 1 full month in actual mode charges 1 monthlyRate per room (NOT 30 x dailyRate) and refunds Month 2', async () => {
  await withSafeDatabase(async (db, conn) => {
    const day0 = db.getCurrentBusinessDate(); // 2026-08-01
    const rooms = db.getAllRooms().slice(0, 2);
    for (const rm of rooms) {
      db.updateRoom({ id: rm.id, room_number: rm.room_number, type: rm.type, price_per_night: 200, monthly_price: 3000, status: rm.status });
    }
    const customer = db.addCustomer({ name: 'عميل الشهرين المبكرة', phone: '0559100200' });

    // 2 rooms x 2 months x 3,000 = 12,000 SAR, paid 12,000 upfront
    const created = db.createGroupReservation({
      guestId: customer.id,
      bookingType: 'حجز شهري',
      checkInDate: day0,
      monthsCount: 2,
      rooms: rooms.map((r) => ({ roomId: r.id, monthlyPrice: 3000 })),
      paidAmount: 12000,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });
    assert.equal(created.grandTotal, 12000);

    // Advance exactly 1 calendar month: 2026-08-01 -> 2026-09-01 (31 days)
    advanceBusinessDate(db, conn, 31);
    assert.equal(db.getCurrentBusinessDate(), '2026-09-01');

    // Preview in 'actual' mode -> 1 full month x 3,000 x 2 rooms = 6,000 SAR (NOT 31 * 200 * 2 = 12,400!)
    const prev = db.previewGroupCheckout(created.groupId, { settlementMode: 'actual' });
    assert.equal(prev.hasMonthlyEarlyCheckout, true);
    assert.equal(prev.originalContractTotal, 12000);
    assert.equal(prev.actualStayTotal, 6000);
    assert.equal(prev.adjustedActiveTotal, 6000);
    assert.equal(prev.refundDueFromOverpayment, 6000);
    assert.equal(prev.netDueAtCheckout, 0);

    const out = db.checkoutGroupReservation(created.groupId, {
      settlementMode: 'actual',
      settlementReason: 'انتهاء المشروع بعد شهر واحد بالاتفاق',
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });
    assert.equal(out.success, true);
    assert.equal(out.adjustedActiveTotal, 6000);
    assert.equal(out.refundedAmount, 6000);

    const detail = db.getReservationGroupById(created.groupId);
    assert.equal(detail.financials.grandTotal, 6000);
    assert.equal(detail.financials.totalPaid, 6000);
    assert.equal(detail.financials.remainingBalance, 0);

    assertDatabaseIntegrity(conn, 'monthly-2m-to-1m-actual-smart-calc');
  }, { businessDate: '2026-08-01' });
});

test('10. Monthly partial-month actual mode charges daily rate for remainder days capped at 1 full monthly rate', async () => {
  await withSafeDatabase(async (db, conn) => {
    const day0 = db.getCurrentBusinessDate(); // 2026-08-01
    const rooms = db.getAllRooms().slice(0, 2);
    // Room 0: monthly=3000, daily=200 (5 remainder days = 1000 < 3000; 20 days = 4000 -> capped at 3000!)
    db.updateRoom({ id: rooms[0].id, room_number: rooms[0].room_number, type: rooms[0].type, price_per_night: 200, monthly_price: 3000, status: rooms[0].status });
    db.updateRoom({ id: rooms[1].id, room_number: rooms[1].room_number, type: rooms[1].type, price_per_night: 200, monthly_price: 3000, status: rooms[1].status });

    const customer = db.addCustomer({ name: 'عميل الأيام المتبقية', phone: '0559100201' });

    // Case A: 1 month booking (3,000), leave after 20 days -> 20 * 200 = 4,000 capped at 3,000!
    const grpA = db.createGroupReservation({
      guestId: customer.id,
      bookingType: 'حجز شهري',
      checkInDate: day0,
      monthsCount: 1,
      rooms: [{ roomId: rooms[0].id, monthlyPrice: 3000 }],
      paidAmount: 3000,
      paymentMethod: 'نقداً',
      userId: 1
    });

    // Case B: 2 month booking (6,000), leave after 1 month + 5 days -> 3,000 + (5 * 200) = 4,000!
    const grpB = db.createGroupReservation({
      guestId: customer.id,
      bookingType: 'حجز شهري',
      checkInDate: day0,
      monthsCount: 2,
      rooms: [{ roomId: rooms[1].id, monthlyPrice: 3000 }],
      paidAmount: 6000,
      paymentMethod: 'نقداً',
      userId: 1
    });

    // Advance 20 days (2026-08-21)
    advanceBusinessDate(db, conn, 20);
    const prevA = db.previewGroupCheckout(grpA.groupId, { settlementMode: 'actual' });
    assert.equal(prevA.actualStayTotal, 3000, '20 days x 200 = 4000 must be capped at 1 full monthlyRate (3000)');
    assert.equal(prevA.refundDueFromOverpayment, 0);

    // Advance another 16 days -> total 36 days = 2026-09-06 (1 full calendar month 2026-08-01..2026-09-01 + 5 partial days!)
    advanceBusinessDate(db, conn, 16);
    assert.equal(db.getCurrentBusinessDate(), '2026-09-06');
    const prevB = db.previewGroupCheckout(grpB.groupId, { settlementMode: 'actual' });
    assert.equal(prevB.actualStayTotal, 4000, '1 full month (3000) + 5 partial days x 200 (1000) = 4000');
    assert.equal(prevB.refundDueFromOverpayment, 2000);

    assertDatabaseIntegrity(conn, 'monthly-partial-remainder-capped');
  }, { businessDate: '2026-08-01' });
});

test('11. Custom agreed settlement amount (custom mode) is Admin-only via IPC, supports refund & collection, and persists audit fields', async () => {
  await withSafeDatabase(async (db, conn) => {
    const ipcMain = new FakeIpcMain();
    const deps = createFakeDeps();
    registerAllIpcHandlers(ipcMain, deps);

    const day0 = db.getCurrentBusinessDate();
    const rooms = db.getAllRooms().slice(0, 2);
    const customer = db.addCustomer({ name: 'عميل التسوية المخصصة', phone: '0559100202' });

    // 2 rooms x 2 months x 3,000 = 12,000 SAR, paid 8,000 upfront
    const created = db.createGroupReservation({
      guestId: customer.id,
      bookingType: 'حجز شهري',
      checkInDate: day0,
      monthsCount: 2,
      rooms: rooms.map((r) => ({ roomId: r.id, monthlyPrice: 3000 })),
      paidAmount: 8000,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });

    advanceBusinessDate(db, conn, 15);

    // A. Non-Admin (Staff) tries custom mode (7,000) -> IPC strips custom mode & enforces contract (12,000)!
    deps.session.currentUser = { id: 2, username: 'staff', role: 'User' };
    const staffPrev = await ipcMain.invoke('groups:checkout-preview', {}, created.groupId, {
      settlementMode: 'custom',
      customTotalAmount: 7000
    });
    assert.equal(staffPrev.success, true);
    assert.equal(staffPrev.data.canUseCustomSettlement, false);
    assert.equal(staffPrev.data.settlementMode, 'contract');
    assert.equal(staffPrev.data.adjustedActiveTotal, 12000);

    // B. Admin without reason -> rejected cleanly
    deps.session.currentUser = { id: 1, username: 'admin', role: 'Admin' };
    const noReason = await ipcMain.invoke('groups:checkout', {}, created.groupId, {
      settlementMode: 'custom',
      customTotalAmount: 7000,
      settlementReason: ''
    });
    assert.equal(noReason.success, false);
    assert.match(noReason.error, /سبب التسوية مطلوب/);

    // C. Admin previews custom = 7,000 (paid was 8,000 -> auto-refund 1,000 SAR!)
    const adminPrev = await ipcMain.invoke('groups:checkout-preview', {}, created.groupId, {
      settlementMode: 'custom',
      customTotalAmount: 7000
    });
    assert.equal(adminPrev.success, true);
    assert.equal(adminPrev.data.settlementMode, 'custom');
    assert.equal(adminPrev.data.originalContractTotal, 12000);
    assert.equal(adminPrev.data.adjustedActiveTotal, 7000);
    assert.equal(adminPrev.data.refundDueFromOverpayment, 1000);
    assert.equal(adminPrev.data.netDueAtCheckout, 0);

    // Execute Admin custom checkout
    const adminOut = await ipcMain.invoke('groups:checkout', {}, created.groupId, {
      settlementMode: 'custom',
      customTotalAmount: 7000,
      settlementReason: 'اتفاق خاص مع الشركة على إنهاء العقد مبكراً بمبلغ 7000 ريال',
      paymentMethod: 'تحويل بنكي'
    });
    assert.equal(adminOut.success, true);
    assert.equal(adminOut.settlementMode, 'custom');
    assert.equal(adminOut.adjustedActiveTotal, 7000);
    assert.equal(adminOut.refundedAmount, 1000);

    const detail = db.getReservationGroupById(created.groupId);
    assert.equal(detail.financials.grandTotal, 7000);
    assert.equal(detail.financials.totalPaid, 7000);
    assert.equal(detail.financials.remainingBalance, 0);
    for (const r of detail.rooms) {
      assert.equal(r.checkout_policy, 'custom');
      assert.equal(r.original_calculated_charge, 6000);
      assert.equal(r.total_price, 3500);
    }

    assertDatabaseIntegrity(conn, 'custom-agreed-settlement-admin-rbac');
  }, { businessDate: '2026-08-01' });
});

test('12. Group extend preview & resilient date fallback when group.check_out_date is blank', async () => {
  await withSafeDatabase(async (db, conn) => {
    const day0 = db.getCurrentBusinessDate(); // 2026-08-01
    const rooms = db.getAllRooms().slice(0, 2);
    const customer = db.addCustomer({ name: 'عميل التمديد المرن', phone: '0559100203' });

    const created = db.createGroupReservation({
      guestId: customer.id,
      bookingType: 'حجز شهري',
      checkInDate: day0,
      monthsCount: 1,
      rooms: rooms.map((r) => ({ roomId: r.id, monthlyPrice: 2500 })),
      paidAmount: 5000,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });

    // Simulate legacy / blank reservation_groups.check_out_date
    conn.db.run("UPDATE reservation_groups SET check_out_date = '' WHERE id = ?", [created.groupId]);

    const prev = db.previewGroupExtend({ groupId: created.groupId, extendMonths: 1 });
    assert.equal(prev.currentCheckOutDate, '2026-09-01');
    assert.equal(prev.newCheckOutDate, '2026-10-01');
    assert.equal(prev.extendedRoomsCount, 2);
    assert.equal(prev.totalAddedCost, 5000);
    assert.equal(prev.newGroupTotal, 10000);
    assert.equal(prev.remainingAfterExtend, 5000);

    const ext = db.extendGroupReservation({
      groupId: created.groupId,
      extendMonths: 1,
      additionalPaidAmount: 5000,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });
    assert.equal(ext.success, true);
    assert.equal(ext.newCheckOutDate, '2026-10-01');
    assert.equal(ext.totalAddedCost, 5000);

    // Invalid past date rejected cleanly
    assert.throws(() => {
      db.previewGroupExtend({ groupId: created.groupId, newCheckOutDate: '2026-09-15' });
    }, /يجب أن يكون بعد تاريخ المغادرة الحالي/);

    assertDatabaseIntegrity(conn, 'group-extend-preview-and-fallback');
  }, { businessDate: '2026-08-01' });
});

test('13. Shift Audit Report consolidates a 3-room corporate group into ONE payment, ONE booking, and ONE deposit row under Company Name with exact KPIs and search', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');

  await withSafeDatabase(async (db, conn) => {
    const day0 = db.getCurrentBusinessDate();
    const rooms = db.getAllRooms().slice(0, 3);
    const customer = db.addCustomer({ name: 'عائلة الرواد', phone: '0559100204' });

    // Create 3-room multi-room booking with 3 distinct occupant names, 1 lump-sum payment (6,000 cash), 1 lump-sum deposit (900 cash)
    const created = db.createGroupReservation({
      guestId: customer.id,
      bookingType: 'حجز شهري',
      checkInDate: day0,
      monthsCount: 1,
      rooms: [
        { roomId: rooms[0].id, monthlyPrice: 2000, guestName: 'أحمد علي', guestPhone: '0550001111' },
        { roomId: rooms[1].id, monthlyPrice: 2000, guestName: 'محمد حسن', guestPhone: '0550002222' },
        { roomId: rooms[2].id, monthlyPrice: 2000, guestName: 'خالد سعيد', guestPhone: '0550003333' }
      ],
      paidAmount: 6000,
      depositAmount: 900,
      paymentMethod: 'نقداً',
      userId: 1
    });

    const audit = db.getShiftAuditReport(day0, day0);

    // Financial KPIs exact with zero double-counting
    assert.equal(audit.financials.totalRevenue, 6000);
    assert.equal(audit.financials.cashTotal, 6000);
    assert.equal(audit.financials.depositCashCollected, 900);
    assert.equal(audit.financials.expectedCashInDrawer, 6900);
    assert.equal(audit.financials.expectedTotal, 6000);
    assert.equal(audit.financials.outstandingTotal, 0);

    // Consolidated tables: 1 payment row, 1 booking row, 1 deposit row (NOT 3 each!)
    assert.equal(audit.payments.length, 1, '3-room lump-sum group payment must appear as ONE consolidated receipt row');
    assert.equal(audit.payments[0].is_multi_room_group, true);
    assert.equal(audit.payments[0].group_owner_name, 'عائلة الرواد');
    assert.equal(audit.payments[0].guest_name, 'عائلة الرواد');
    assert.equal(audit.payments[0].receipt_number, created.masterReceiptNumber);
    assert.equal(audit.payments[0].amount, 6000);
    assert.equal(audit.payments[0].rooms_count, 3);
    assert.equal(audit.movements.totalPaymentsCount, 1);

    assert.equal(audit.transactions.length, 1, '3-room group must appear as ONE consolidated booking row');
    assert.equal(audit.transactions[0].is_multi_room_group, true);
    assert.equal(audit.transactions[0].group_owner_name, 'عائلة الرواد');
    assert.equal(audit.transactions[0].group_code, created.groupCode);
    assert.equal(audit.transactions[0].total_price, 6000);
    assert.equal(audit.transactions[0].paid_amount, 6000);
    assert.equal(audit.transactions[0].deposit_ledger_balance, 900);
    assert.equal(audit.transactions[0].rooms_count, 3);
    assert.equal(audit.transactions[0].payment_status, 'مدفوع بالكامل');
    assert.equal(audit.movements.totalReservationsToday, 1);

    assert.equal(audit.depositMovements.length, 1, '3-room lump-sum deposit must appear as ONE consolidated deposit row');
    assert.equal(audit.depositMovements[0].is_multi_room_group, true);
    assert.equal(audit.depositMovements[0].group_owner_name, 'عائلة الرواد');
    assert.equal(audit.depositMovements[0].amount, 900);
    assert.equal(audit.depositMovements[0].rooms_count, 3);

    // Verify filterShiftAuditReport matches by company name, employee name, group code, master receipt, and room number
    const windowObj = {};
    const appCode = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/dashboard-app.js'), 'utf8');
    vm.runInNewContext(appCode, { window: windowObj, console, Intl, Date, Math, String, Number, Boolean, Map });
    const { filterShiftAuditReport } = windowObj.DashboardApp.Helpers;

    const byCompany = filterShiftAuditReport(audit, { query: 'الرواد', field: 'all' });
    assert.equal(byCompany.payments.length, 1);
    assert.equal(byCompany.transactions.length, 1);
    assert.equal(byCompany.depositMovements.length, 1);

    const byEmployee = filterShiftAuditReport(audit, { query: 'محمد حسن', field: 'name' });
    assert.equal(byEmployee.payments.length, 1);
    assert.equal(byEmployee.transactions.length, 1);

    const byMasterReceipt = filterShiftAuditReport(audit, { query: created.masterReceiptNumber, field: 'receipt' });
    assert.equal(byMasterReceipt.payments.length, 1);
    assert.equal(byMasterReceipt.transactions.length, 1);

    const byRoom = filterShiftAuditReport(audit, { query: String(rooms[1].room_number), field: 'room' });
    assert.equal(byRoom.payments.length, 1);
    assert.equal(byRoom.transactions.length, 1);
    assert.equal(byRoom.depositMovements.length, 1);

    assertDatabaseIntegrity(conn, 'shift-audit-corporate-consolidation');
  }, { businessDate: '2026-08-01' });
});
