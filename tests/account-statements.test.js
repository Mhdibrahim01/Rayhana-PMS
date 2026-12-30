'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { withSafeDatabase, assertDatabaseIntegrity } = require('./helpers/safe-temp-db');
const { FakeIpcMain, createFakeDeps } = require('./helpers/fake-ipc');
const { registerAllIpcHandlers } = require('../ipc');

function advanceDays(db, days) {
  let cur = db.getCurrentBusinessDate();
  for (let i = 0; i < days; i++) {
    const res = db.runNightAudit(1, cur);
    assert.equal(res.success, true);
    cur = res.currentBusinessDate;
  }
  return cur;
}

function round2(v) {
  const n = Number(v || 0);
  const r = Math.round((n + Number.EPSILON) * 100) / 100;
  return r === 0 ? 0 : r;
}

function assertLedgerInvariants(stmt, label) {
  const s = stmt.summary;
  assert.equal(
    round2(s.openingBalance + s.periodDebits - s.periodCredits),
    round2(s.closingBalance),
    `${label}: opening + debits - credits must equal closingBalance`
  );
  assert.equal(
    round2(s.openingBalance + s.periodCharges - s.netPaidInPeriod),
    round2(s.closingBalance),
    `${label}: opening + charges - netPaidInPeriod must equal closingBalance`
  );
  assert.equal(
    round2(s.periodPayments - s.periodRefunds),
    round2(s.netPaidInPeriod),
    `${label}: payments - refunds must equal netPaidInPeriod`
  );

  let running = round2(s.openingBalance);
  for (const row of stmt.ledgerEntries) {
    assert.notEqual(row.paymentMethod, 'تسوية داخلية', `${label}: internal transfer must never leak into statement`);
    if (row.isOpeningRow) {
      assert.equal(round2(row.runningBalance), running, `${label}: opening row runningBalance mismatch`);
    } else {
      running = round2(running + round2(row.debit || 0) - round2(row.credit || 0));
      assert.equal(round2(row.runningBalance), running, `${label}: runningBalance drift on ${row.ref}`);
    }
  }
  assert.equal(running, round2(s.closingBalance), `${label}: final row runningBalance must equal closingBalance`);
}

test('1. Unified Customer Account Statement combines owned multi-room groups AND single-room bookings with zero double-counting, early checkout refund, extension, opening balance & cancelled toggle', async () => {
  await withSafeDatabase(async (db, conn) => {
    const rooms = db.getAllRooms();
    for (let i = 0; i < 6; i++) {
      db.updateRoom({ id: rooms[i].id, room_number: rooms[i].room_number, type: rooms[i].type, price_per_night: 200, monthly_price: 3000, status: rooms[i].status });
    }
    const customer = db.addCustomer({ name: 'أبو خالد الشمري', phone: '0551112223', id_number: '1011223344', nationality: 'سعودي' });

    // Group 1 on 2026-08-01: 2 rooms x 5 nights x 200 = 2,000, paid 2,000 cash + 200 deposit
    const g1 = db.createGroupReservation({
      guestId: customer.id,
      bookingType: 'عادي',
      checkInDate: '2026-08-01',
      checkOutDate: '2026-08-06',
      rooms: [{ roomId: rooms[0].id, customNightlyPrice: 200 }, { roomId: rooms[1].id, customNightlyPrice: 200 }],
      paidAmount: 2000,
      depositAmount: 200,
      paymentMethod: 'نقداً',
      userId: 1
    });

    // Advance to 2026-08-03 -> early checkout after 2 nights (800 final, refunds 1,200 + 200 deposit)
    advanceDays(db, 2);
    assert.equal(db.getCurrentBusinessDate(), '2026-08-03');
    const g1Out = db.checkoutGroupReservation(g1.groupId, { depositAction: 'refund', paymentMethod: 'نقداً', userId: 1 });
    assert.equal(g1Out.adjustedActiveTotal, 800);
    assert.equal(g1Out.refundedAmount, 1200);

    // Advance to 2026-08-10 -> Group 2: 2 rooms monthly x 1 mo x 3,000 = 6,000, paid 4,000 transfer + 500 held deposit
    advanceDays(db, 7);
    assert.equal(db.getCurrentBusinessDate(), '2026-08-10');
    const g2 = db.createGroupReservation({
      guestId: customer.id,
      bookingType: 'حجز شهري',
      checkInDate: '2026-08-10',
      monthsCount: 1,
      rooms: [{ roomId: rooms[2].id, monthlyPrice: 3000 }, { roomId: rooms[3].id, monthlyPrice: 3000 }],
      paidAmount: 4000,
      depositAmount: 500,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });

    // Single-room booking on 2026-08-12: 2 nights x 200 = 400, paid 400 cash, checked out on time 2026-08-14
    advanceDays(db, 2);
    const single1 = db.createReservation({
      guestName: customer.name, guestPhone: customer.phone, guestIdNumber: customer.id_number, guestNationality: customer.nationality,
      roomId: rooms[5].id, bookingType: 'عادي', checkInDate: '2026-08-12', checkOutDate: '2026-08-14',
      totalPrice: 400, paidAmount: 400, paymentMethod: 'نقداً', userId: 1
    });
    assert.ok(single1.reservationId > 0);
    advanceDays(db, 2); // 2026-08-14
    db.checkoutReservation(single1.reservationId, { paymentMethod: 'نقداً', userId: 1 });

    // Advance to 2026-09-10 (27 days) -> Extend Group 2 by +1 month (+6,000), pay 3,000 transfer
    advanceDays(db, 27);
    assert.equal(db.getCurrentBusinessDate(), '2026-09-10');
    db.extendGroupReservation({
      groupId: g2.groupId,
      extendMonths: 1,
      additionalPaidAmount: 3000,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });

    // Advance to 2026-09-15 -> Group 3 created & cancelled same day after 500 payment (full refund -> net 0)
    advanceDays(db, 5);
    assert.equal(db.getCurrentBusinessDate(), '2026-09-15');
    const g3 = db.createGroupReservation({
      guestId: customer.id,
      bookingType: 'عادي',
      checkInDate: '2026-09-15',
      checkOutDate: '2026-09-17',
      rooms: [{ roomId: rooms[4].id, customNightlyPrice: 250 }],
      paidAmount: 500,
      paymentMethod: 'نقداً',
      userId: 1
    });
    db.cancelGroupReservation({ groupId: g3.groupId, userId: 1, reason: 'إلغاء من العميل' });

    // A. All-time statement (cancelled hidden by default)
    const allStmt = db.getGuestAccountStatement(customer.id);
    assert.equal(allStmt.statementType, 'guest');
    assert.equal(allStmt.entity.name, 'أبو خالد الشمري');
    assert.equal(allStmt.meta.cancelledCount, 1);
    assert.equal(allStmt.meta.ownedGroupsCount, 3);
    assert.equal(allStmt.bookingsSummary.length, 3, '2 non-cancelled multi-room groups + 1 single-room stay (zero child-room duplication)');
    assert.equal(allStmt.summary.roomsCount, 5, '2 + 2 + 1 = 5 rooms across 3 bookings');
    assert.equal(allStmt.summary.openingBalance, 0);
    assert.equal(allStmt.summary.periodCharges, 13200); // 800 + 6000 + 400 + 6000
    assert.equal(allStmt.summary.periodPayments, 9400); // 2000 + 4000 + 400 + 3000
    assert.equal(allStmt.summary.periodRefunds, 1200);
    assert.equal(allStmt.summary.netPaidInPeriod, 8200);
    assert.equal(allStmt.summary.closingBalance, 5000);
    assert.equal(allStmt.summary.heldDepositBalance, 500);
    assertLedgerInvariants(allStmt, 'unified-customer-all-time');

    // Verify consolidated receipts: 3 GREC-... master receipts + 1 REC-... individual receipt
    const paymentRows = allStmt.ledgerEntries.filter((e) => e.entryType === 'payment');
    assert.equal(paymentRows.length, 4);
    assert.equal(paymentRows.filter((r) => r.ref.startsWith('GREC-')).length, 3);
    assert.equal(paymentRows.filter((r) => r.ref.startsWith('REC-')).length, 1);

    // B. Filtered statement for September ONLY (2026-09-01 .. 2026-09-30) -> Opening Balance = 2,000!
    const sepStmt = db.getGuestAccountStatement(customer.id, { startDate: '2026-09-01', endDate: '2026-09-30' });
    assert.equal(sepStmt.period.isAllTime, false);
    assert.equal(sepStmt.summary.openingBalance, 2000, 'Carry-forward from Aug: 800-800 + 6000-4000 + 400-400 = 2000');
    assert.equal(sepStmt.ledgerEntries[0].isOpeningRow, true);
    assert.equal(sepStmt.ledgerEntries[0].runningBalance, 2000);
    assert.equal(sepStmt.summary.periodCharges, 6000);
    assert.equal(sepStmt.summary.periodPayments, 3000);
    assert.equal(sepStmt.summary.periodRefunds, 0);
    assert.equal(sepStmt.summary.closingBalance, 5000);
    assertLedgerInvariants(sepStmt, 'unified-customer-september-filtered');

    // C. Include cancelled toggle shows Group 3 without distorting closing balance (still 5,000)
    const withCancelled = db.getGuestAccountStatement(customer.id, { includeCancelled: true });
    assert.equal(withCancelled.bookingsSummary.length, 4);
    assert.equal(withCancelled.summary.closingBalance, 5000);
    assertLedgerInvariants(withCancelled, 'unified-customer-with-cancelled');

    assertDatabaseIntegrity(conn, 'unified-customer-account-statement');
  }, { businessDate: '2026-08-01' });
});

test('2. Guest Account Statement isolates stays where guest was occupant inside another customer group by default, and reconciles early checkout refund, late fee & deposit apply', async () => {
  await withSafeDatabase(async (db, conn) => {
    const rooms = db.getAllRooms();
    db.updateRoom({ id: rooms[0].id, room_number: rooms[0].room_number, type: rooms[0].type, price_per_night: 200, monthly_price: 2500, status: rooms[0].status });
    db.updateRoom({ id: rooms[1].id, room_number: rooms[1].room_number, type: rooms[1].type, price_per_night: 300, monthly_price: 3000, status: rooms[1].status });
    db.updateRoom({ id: rooms[2].id, room_number: rooms[2].room_number, type: rooms[2].type, price_per_night: 250, monthly_price: 2500, status: rooms[2].status });
    db.updateRoom({ id: rooms[3].id, room_number: rooms[3].room_number, type: rooms[3].type, price_per_night: 200, monthly_price: 4000, status: rooms[3].status });

    const guest = db.addCustomer({ name: 'سالم بن عبدالله', phone: '0557778889', id_number: '1020304050', nationality: 'سعودي' });
    const hostCustomer = db.addCustomer({ name: 'فهد المضيف', phone: '0550009998', id_number: '1099887766', nationality: 'سعودي' });

    // Stay 1 (2026-08-01): Daily 3 nights x 200 = 600, paid 600 -> early checkout 2026-08-02 (1 night = 200, refund 400)
    const s1 = db.createReservation({
      guestName: guest.name, guestPhone: guest.phone, guestIdNumber: guest.id_number, guestNationality: guest.nationality,
      roomId: rooms[0].id, bookingType: 'عادي', checkInDate: '2026-08-01', checkOutDate: '2026-08-04',
      totalPrice: 600, paidAmount: 600, paymentMethod: 'نقداً', userId: 1
    });
    advanceDays(db, 1); // 2026-08-02
    db.checkoutReservation(s1.reservationId, { settleMode: 'refund', paymentMethod: 'نقداً', userId: 1 });

    // Stay 2 (2026-08-05): Daily 2 nights x 300 = 600, paid 300 + deposit 200; checkout 2026-08-07 with 100 late fee + deposit apply (200) + 200 cash -> total 700, paid 700
    advanceDays(db, 3); // 2026-08-05
    const s2 = db.createReservation({
      guestName: guest.name, guestPhone: guest.phone, guestIdNumber: guest.id_number, guestNationality: guest.nationality,
      roomId: rooms[1].id, bookingType: 'عادي', checkInDate: '2026-08-05', checkOutDate: '2026-08-07',
      totalPrice: 600, paidAmount: 300, depositAmount: 200, paymentMethod: 'نقداً', userId: 1
    });
    advanceDays(db, 2); // 2026-08-07
    db.checkoutReservation(s2.reservationId, {
      settleMode: 'collect',
      collectAmount: 200,
      lateCheckoutFee: 100,
      depositDisposition: 'apply',
      paymentMethod: 'نقداً',
      userId: 1
    });

    // Stay 3 (2026-08-10): Monthly 1 mo = 2,500, paid 1,000, still active -> remaining 1,500
    advanceDays(db, 3); // 2026-08-10
    db.createReservation({
      guestName: guest.name, guestPhone: guest.phone, guestIdNumber: guest.id_number, guestNationality: guest.nationality,
      roomId: rooms[2].id, bookingType: 'حجز شهري', checkInDate: '2026-08-10', monthsCount: 1,
      totalPrice: 2500, paidAmount: 1000, depositAmount: 300, paymentMethod: 'تحويل بنكي', userId: 1
    });

    // Stay 4 (2026-08-12): Guest stays as occupant in another customer's multi-room group (4,000 unpaid on hostCustomer's bill)
    advanceDays(db, 2); // 2026-08-12
    db.createGroupReservation({
      guestId: hostCustomer.id,
      bookingType: 'حجز شهري',
      checkInDate: '2026-08-12',
      monthsCount: 1,
      rooms: [{ roomId: rooms[3].id, monthlyPrice: 4000, guestName: guest.name, guestPhone: guest.phone, guestIdNumber: guest.id_number }],
      paidAmount: 0,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });

    // A. Default Guest Statement (excludes stays booked under another customer's group!)
    const gStmt = db.getGuestAccountStatement(guest.id);
    assert.equal(gStmt.statementType, 'guest');
    assert.equal(gStmt.entity.name, 'سالم بن عبدالله');
    assert.equal(gStmt.meta.otherGroupStaysCount, 1);
    assert.equal(gStmt.bookingsSummary.length, 3);
    assert.equal(gStmt.summary.openingBalance, 0);
    assert.equal(gStmt.summary.periodCharges, 3400); // 200 + 700 + 2500
    assert.equal(gStmt.summary.periodPayments, 2300); // 600 + 300 + 200 (dep apply) + 200 + 1000
    assert.equal(gStmt.summary.periodRefunds, 400);
    assert.equal(gStmt.summary.netPaidInPeriod, 1900);
    assert.equal(gStmt.summary.closingBalance, 1500);
    assert.equal(gStmt.summary.heldDepositBalance, 300);
    assertLedgerInvariants(gStmt, 'guest-all-time');

    // B. Filtered period (2026-08-08 .. 2026-08-31): Stays 1 & 2 settled -> opening = 0, charges = 2500, paid = 1000, closing = 1500
    const gFilt = db.getGuestAccountStatement(guest.id, { startDate: '2026-08-08', endDate: '2026-08-31' });
    assert.equal(gFilt.summary.openingBalance, 0);
    assert.equal(gFilt.summary.periodCharges, 2500);
    assert.equal(gFilt.summary.periodPayments, 1000);
    assert.equal(gFilt.summary.closingBalance, 1500);
    assertLedgerInvariants(gFilt, 'guest-filtered');

    // C. When includeOtherGroupStays = true, Stay 4 (4,000) is included for visibility
    const gWithOther = db.getGuestAccountStatement(guest.id, { includeOtherGroupStays: true });
    assert.equal(gWithOther.bookingsSummary.length, 4);
    assert.equal(gWithOther.summary.closingBalance, 5500);
    assertLedgerInvariants(gWithOther, 'guest-with-other-group-stays');

    assertDatabaseIntegrity(conn, 'guest-account-statement');
  }, { businessDate: '2026-08-01' });
});

test('3. IPC handler guests:get-statement enforces session authentication and allows Admin + Staff', async () => {
  await withSafeDatabase(async (db) => {
    const ipcMain = new FakeIpcMain();
    const deps = createFakeDeps();
    registerAllIpcHandlers(ipcMain, deps);

    const guest = db.addCustomer({ name: 'عميل اختبار IPC', phone: '0554321234' });

    // Unauthenticated rejected
    deps.session.currentUser = null;
    const u1 = await ipcMain.invoke('guests:get-statement', {}, { guestId: guest.id });
    assert.equal(u1.success, false);

    // Staff (User) allowed
    deps.session.currentUser = { id: 2, username: 'staff', role: 'User' };
    const s1 = await ipcMain.invoke('guests:get-statement', {}, { guestId: guest.id });
    assert.equal(s1.success, true);
    assert.equal(s1.data.entity.name, 'عميل اختبار IPC');

    // Admin allowed with date range
    deps.session.currentUser = { id: 1, username: 'admin', role: 'Admin' };
    const a1 = await ipcMain.invoke('guests:get-statement', {}, { guestId: guest.id, startDate: '2026-08-01', endDate: '2026-08-31' });
    assert.equal(a1.success, true);
    assert.equal(a1.data.summary.closingBalance, 0);
  }, { businessDate: '2026-08-01' });
});
