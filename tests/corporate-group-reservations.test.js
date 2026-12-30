'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { withSafeDatabase, assertDatabaseIntegrity } = require('./helpers/safe-temp-db');
const { FakeIpcMain, createFakeDeps } = require('./helpers/fake-ipc');
const { registerAllIpcHandlers } = require('../ipc');

function addDays(isoDate, days) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

test('universal 5-room group booking, exact halala lump-sum payments, zero double-counting in reports & night audit, and consolidated invoice', async () => {
  await withSafeDatabase(async (db, conn) => {
    const today = db.getCurrentBusinessDate();
    const checkOut = addDays(today, 2); // 2 nights
    const rooms = db.getAllRooms().slice(0, 5);
    assert.equal(rooms.length, 5, 'Default DB should have at least 5 rooms');

    // 1. Primary Customer (no company required!)
    const primaryCustomer = db.addCustomer({
      name: 'خالد بن سعود العتيبي',
      phone: '0551234567',
      id_number: '1010456789',
      nationality: 'سعودي'
    });
    assert.ok(primaryCustomer.id > 0);

    // 2. Book 5 rooms under 1 multi-room group with custom rates, group discount, initial partial payment & lump-sum deposit
    const created = db.createGroupReservation({
      guestId: primaryCustomer.id,
      bookingType: 'عادي',
      checkInDate: today,
      checkOutDate: checkOut,
      rooms: rooms.map((rm, idx) => ({
        roomId: rm.id,
        customNightlyPrice: 200, // 2 nights * 200 = 400 per room -> 2,000 gross for 5 rooms
        guestName: `مقيم غرفة ${idx + 1}`,
        guestPhone: `055000000${idx + 1}`,
        guestNationality: 'سعودي'
      })),
      groupDiscountAmount: 100, // net grand total = 1,900 SAR
      groupDiscountReason: 'خصم حجز 5 غرف',
      paidAmount: 1000, // partial payment across 5 rooms
      depositAmount: 500, // lump-sum deposit across 5 rooms
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });

    assert.equal(created.success, true);
    assert.equal(created.primaryGuestId, primaryCustomer.id);
    assert.equal(created.roomsCount, 5);
    assert.equal(created.reservationIds.length, 5);
    assert.equal(created.grandTotal, 1900);
    assert.equal(created.paidAmount, 1000);
    assert.equal(created.remainingBalance, 900);
    assert.ok(created.groupCode.startsWith('GRP-'));
    assert.ok(created.masterReceiptNumber.startsWith('GREC-'));

    // Verify all 5 rooms are now Occupied
    const updatedRooms = db.getAllRooms().filter((r) => rooms.some((x) => x.id === r.id));
    assert.equal(updatedRooms.every((r) => r.status === 'مشغولة'), true);

    // Verify Reservations page 'groups' filter & summary count
    const groupsPage = db.getReservationsPage({ status: 'groups' });
    assert.equal(groupsPage.total, 5);
    assert.equal(groupsPage.summary.groupsCount, 5);

    // 3. Verify Consolidated Invoice Data
    const inv = db.getGroupInvoiceData(created.groupId);
    assert.equal(inv.rooms.length, 5);
    assert.equal(inv.primaryGuest.name, 'خالد بن سعود العتيبي');
    assert.equal(inv.primaryGuest.id_number, '1010456789');
    assert.equal(inv.financials.grossSubtotal, 2000);
    assert.equal(inv.financials.totalDiscount, 100);
    assert.equal(inv.financials.grandTotal, 1900);
    assert.equal(inv.financials.totalPaid, 1000);
    assert.equal(inv.financials.remainingBalance, 900);
    assert.equal(inv.financials.totalDeposit, 500);
    assert.equal(inv.groupPayments.length, 1);

    // 4. Verify ZERO double-counting in Shift Audit, Current Shift Summary, Monthly Revenue & Dashboard Stats
    const shiftSummary = db.getCurrentShiftRevenueSummary();
    assert.equal(shiftSummary.totalRevenue, 1000);
    assert.equal(shiftSummary.transferTotal, 1000);

    const shiftAudit = db.getShiftAuditReport(today, today);
    assert.equal(shiftAudit.financials.totalRevenue, 1000);
    assert.equal(shiftAudit.financials.transferTotal, 1000);
    assert.equal(shiftAudit.financials.depositActivity.collected, 500);
    assert.equal(shiftAudit.payments.every((p) => p.group_id === created.groupId && p.group_owner_name === primaryCustomer.name), true);

    const stats = db.getDashboardStats();
    assert.equal(stats.totalRevenue, 1900);
    assert.equal(stats.collectedRevenue, 1000);

    // 5. Add a tricky-rounding lump-sum payment (333.33 SAR across 5 rooms)
    const pay2 = db.addGroupPayment({
      groupId: created.groupId,
      amount: 333.33,
      paymentMethod: 'نقداً',
      userId: 1,
      notes: 'دفعة ثانية كاش'
    });
    assert.equal(pay2.success, true);
    assert.equal(pay2.newTotalPaid, 1333.33);
    assert.equal(pay2.remainingBalance, 566.67);

    const shiftAfterPay2 = db.getCurrentShiftRevenueSummary();
    assert.equal(shiftAfterPay2.totalRevenue, 1333.33);
    assert.equal(shiftAfterPay2.cashTotal, 333.33);
    assert.equal(shiftAfterPay2.transferTotal, 1000);

    // Reject overpayment strictly
    assert.throws(() => {
      db.addGroupPayment({ groupId: created.groupId, amount: 600, paymentMethod: 'نقداً', userId: 1 });
    }, /يتجاوز الرصيد المتبقي/);

    // 6. Night Audit must match exact collected revenue (zero double counting)
    const auditRes = db.runNightAudit(1, today);
    assert.equal(auditRes.success, true);
    assert.equal(auditRes.audit.payment_net, 1333.33);

    // Advance one more night audit to reach scheduled checkout date (2 full nights consumed)
    const auditRes2 = db.runNightAudit(1, auditRes.currentBusinessDate);
    assert.equal(auditRes2.success, true);

    // 7. Full Group Checkout with deposit applied + remaining settled in card
    const preview = db.previewGroupCheckout(created.groupId, { depositAction: 'apply' });
    assert.equal(preview.activeRoomsCount, 5);
    assert.equal(preview.depositApplied, 500);
    assert.equal(preview.netDueAtCheckout, 66.67);

    const checkoutRes = db.checkoutGroupReservation(created.groupId, {
      depositAction: 'apply',
      paymentMethod: 'بطاقة / مدى',
      paidNow: 66.67,
      userId: 1
    });
    assert.equal(checkoutRes.success, true);
    assert.equal(checkoutRes.status, 'مكتمل');
    assert.equal(checkoutRes.checkedOutRoomsCount, 5);
    assert.equal(checkoutRes.remainingBalance, 0);

    // Verify all 5 rooms are now Cleaning ('تنظيف')
    const roomsAfterCheckout = db.getAllRooms().filter((r) => rooms.some((x) => x.id === r.id));
    assert.equal(roomsAfterCheckout.every((r) => r.status === 'تنظيف'), true);

    assertDatabaseIntegrity(conn, 'universal-5-room-full-lifecycle');
  }, { businessDate: '2026-08-01' });
});

test('atomic rollback when 1 of 5 rooms has a booking conflict leaves zero partial rows', async () => {
  await withSafeDatabase(async (db, conn) => {
    const today = db.getCurrentBusinessDate();
    const checkOut = addDays(today, 3);
    const rooms = db.getAllRooms().slice(0, 5);

    db.createReservation({
      guestName: 'نزيل فردي مسبق',
      guestPhone: '0501112223',
      roomId: rooms[3].id,
      checkInDate: today,
      checkOutDate: checkOut,
      totalPrice: 600,
      paidAmount: 0,
      userId: 1
    });

    assert.throws(() => {
      db.createGroupReservation({
        primaryGuest: { name: 'عميل الاختبار الذري', phone: '0559998887' },
        bookingType: 'عادي',
        checkInDate: today,
        checkOutDate: checkOut,
        rooms: rooms.map((rm) => ({ roomId: rm.id, customNightlyPrice: 200 })),
        paidAmount: 500,
        userId: 1
      });
    }, /محجوزة بالفعل/);

    assert.equal(db.getAllReservationGroups().length, 0);
    assert.equal(db.getAllReservations().length, 1);
    assert.equal(conn.queryOne('SELECT COUNT(*) AS c FROM group_payments').c, 0);
    assertDatabaseIntegrity(conn, 'atomic-rollback');
  }, { businessDate: '2026-08-01' });
});

test('exact halala allocator splits 1000 SAR across 3 equal rooms without penny drift', () => {
  const db = require('../db');
  const res = db.distributeAmountAcrossItems(1000, [
    { id: 1, weight: 500, cap: 500 },
    { id: 2, weight: 500, cap: 500 },
    { id: 3, weight: 500, cap: 500 }
  ]);
  const amounts = res.map((x) => x.allocated);
  const sum = Math.round(amounts.reduce((a, b) => a + b, 0) * 100) / 100;
  assert.equal(sum, 1000);
  assert.deepEqual(amounts.sort((a, b) => a - b), [333.33, 333.33, 333.34]);
});

test('multi-room group extend, add room, deferred credit checkout, and same-day group cancel', async () => {
  await withSafeDatabase(async (db, conn) => {
    const today = db.getCurrentBusinessDate();
    const rooms = db.getAllRooms();
    const customer = db.addCustomer({ name: 'عائلة الدوسري', phone: '0544443332' });

    const g1 = db.createGroupReservation({
      guestId: customer.id,
      bookingType: 'عادي',
      checkInDate: today,
      checkOutDate: addDays(today, 2),
      rooms: [
        { roomId: rooms[0].id, customNightlyPrice: 150 },
        { roomId: rooms[1].id, customNightlyPrice: 150 }
      ],
      paidAmount: 200,
      userId: 1
    });
    assert.equal(g1.grandTotal, 600);

    const added = db.addRoomsToGroup(g1.groupId, [{ roomId: rooms[2].id, customNightlyPrice: 150 }], { userId: 1 });
    assert.equal(added.success, true);
    let detail = db.getReservationGroupById(g1.groupId);
    assert.equal(detail.rooms.length, 3);
    assert.equal(detail.financials.grandTotal, 900);

    const ext = db.extendGroupReservation({
      groupId: g1.groupId,
      newCheckOutDate: addDays(today, 3),
      additionalPaidAmount: 350,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });
    assert.equal(ext.success, true);
    assert.equal(ext.totalAddedCost, 450);
    detail = db.getReservationGroupById(g1.groupId);
    assert.equal(detail.financials.grandTotal, 1350);
    assert.equal(detail.financials.totalPaid, 550);
    assert.equal(detail.financials.remainingBalance, 800);

    let curDate = db.getCurrentBusinessDate();
    for (let d = 0; d < 3; d++) {
      const na = db.runNightAudit(1, curDate);
      curDate = na.currentBusinessDate;
    }

    assert.throws(() => {
      db.checkoutGroupReservation(g1.groupId, { paidNow: 0, allowDeferredBalance: false, userId: 1 });
    }, /لا يمكن إتمام مغادرة المجموعة/);

    const deferredOut = db.checkoutGroupReservation(g1.groupId, {
      paidNow: 0,
      allowDeferredBalance: true,
      userId: 1
    });
    assert.equal(deferredOut.success, true);
    assert.equal(deferredOut.status, 'مكتمل');
    assert.equal(deferredOut.deferredBalance, 800);

    const settleLater = db.addGroupPayment({
      groupId: g1.groupId,
      amount: 800,
      paymentMethod: 'تحويل بنكي',
      userId: 1,
      notes: 'تحويل سداد فاتورة آجلة'
    });
    assert.equal(settleLater.remainingBalance, 0);

    const g2 = db.createGroupReservation({
      guestId: customer.id,
      bookingType: 'عادي',
      checkInDate: curDate,
      checkOutDate: addDays(curDate, 2),
      rooms: [
        { roomId: rooms[3].id, customNightlyPrice: 200 },
        { roomId: rooms[4].id, customNightlyPrice: 200 }
      ],
      paidAmount: 400,
      depositAmount: 200,
      paymentMethod: 'نقداً',
      userId: 1
    });

    const cancelRes = db.cancelGroupReservation({ groupId: g2.groupId, userId: 1, reason: 'إلغاء من العميل' });
    assert.equal(cancelRes.success, true);
    assert.equal(cancelRes.status, 'ملغي');
    assert.equal(cancelRes.refundedAmount, 400);
    assert.equal(cancelRes.refundedDeposits, 200);
    assert.equal(db.getAllRooms().find((r) => r.id === rooms[3].id).status, 'متاحة');
    assert.equal(db.getAllRooms().find((r) => r.id === rooms[4].id).status, 'متاحة');

    assertDatabaseIntegrity(conn, 'group-extend-add-deferred-cancel');
  }, { businessDate: '2026-08-01' });
});

test('IPC handlers enforce session authentication for multi-room groups without any company dependency', async () => {
  await withSafeDatabase(async (db) => {
    const ipcMain = new FakeIpcMain();
    const deps = createFakeDeps();
    registerAllIpcHandlers(ipcMain, deps);

    const unauth = await ipcMain.invoke('groups:create', {}, {});
    assert.equal(unauth.success, false);

    deps.session.currentUser = { id: 1, username: 'admin', role: 'Admin' };
    const rooms = db.getAllRooms().slice(0, 2);
    const today = db.getCurrentBusinessDate();
    const grpRes = await ipcMain.invoke('groups:create', {}, {
      primaryGuest: { name: 'سعد المحمد', phone: '0509876543', idNumber: '1044556677', nationality: 'سعودي' },
      bookingType: 'عادي',
      checkInDate: today,
      checkOutDate: addDays(today, 1),
      rooms: rooms.map((r) => ({ roomId: r.id, customNightlyPrice: 250 })),
      paidAmount: 500
    });
    assert.equal(grpRes.success, true);
    assert.equal(grpRes.roomsCount, 2);
    assert.ok(grpRes.primaryGuestId > 0);

    const invRes = await ipcMain.invoke('groups:get-invoice-data', {}, grpRes.groupId);
    assert.equal(invRes.success, true);
    assert.equal(invRes.data.primaryGuest.name, 'سعد المحمد');
    assert.equal(invRes.data.financials.grandTotal, 500);
    assert.equal(invRes.data.financials.remainingBalance, 0);
  }, { businessDate: '2026-08-01' });
});

test('monthly multi-room group creates monthly stay periods and allocates lump-sum payments cleanly', async () => {
  await withSafeDatabase(async (db, conn) => {
    const today = db.getCurrentBusinessDate();
    const rooms = db.getAllRooms().slice(0, 2);
    for (const rm of rooms) {
      db.updateRoom({ id: rm.id, room_number: rm.room_number, type: rm.type, price_per_night: rm.price_per_night, monthly_price: 3000, status: rm.status });
    }

    const created = db.createGroupReservation({
      primaryGuest: { name: 'عائلة القحطاني', phone: '0552020334', nationality: 'سعودي' },
      bookingType: 'حجز شهري',
      checkInDate: today,
      monthsCount: 2,
      rooms: rooms.map((r) => ({ roomId: r.id, monthlyPrice: 3000 })),
      paidAmount: 6000,
      paymentMethod: 'تحويل بنكي',
      userId: 1
    });

    assert.equal(created.success, true);
    assert.equal(created.grandTotal, 12000);
    assert.equal(created.paidAmount, 6000);
    assert.equal(created.remainingBalance, 6000);

    for (const resId of created.reservationIds) {
      const periods = db.getMonthlyBillingPeriods(resId);
      assert.equal(periods.length, 2, 'Each monthly child room should have 2 billing periods');
    }

    const pay2 = db.addGroupPayment({ groupId: created.groupId, amount: 6000, paymentMethod: 'تحويل بنكي', userId: 1 });
    assert.equal(pay2.remainingBalance, 0);
    assertDatabaseIntegrity(conn, 'monthly-multi-room-group');
  }, { businessDate: '2026-08-01' });
});

test('staggered single-room checkout inside a multi-room group syncs group status accurately and exposes group metadata on room cards', async () => {
  await withSafeDatabase(async (db, conn) => {
    const today = db.getCurrentBusinessDate();
    const rooms = db.getAllRooms().slice(0, 3);

    const created = db.createGroupReservation({
      primaryGuest: { name: 'ماجد الحربي', phone: '0551112233' },
      bookingType: 'عادي',
      checkInDate: today,
      checkOutDate: addDays(today, 2),
      rooms: rooms.map((r) => ({ roomId: r.id, customNightlyPrice: 200 })),
      paidAmount: 1200,
      userId: 1
    });

    const roomWithActive = db.getAllRooms().find((r) => r.id === rooms[0].id);
    assert.equal(roomWithActive.active_reservations[0].group_id, created.groupId);
    assert.equal(roomWithActive.active_reservations[0].group_owner_name, 'ماجد الحربي');

    db.checkoutReservation(created.reservationIds[0], { userId: 1, settleMode: 'refund', paymentMethod: 'نقداً' });
    let detail = db.getReservationGroupById(created.groupId);
    assert.equal(detail.group.status, 'مؤكد', 'Group remains active while 2 rooms are still occupied');
    assert.equal(detail.financials.completedRoomsCount, 1);
    assert.equal(detail.financials.activeRoomsCount, 2);

    const out = db.checkoutGroupReservation(created.groupId, { userId: 1 });
    assert.equal(out.checkedOutRoomsCount, 2);
    assert.equal(out.status, 'مكتمل');

    detail = db.getReservationGroupById(created.groupId);
    assert.equal(detail.group.status, 'مكتمل');
    assert.equal(detail.financials.completedRoomsCount, 3);
    assertDatabaseIntegrity(conn, 'staggered-group-checkout');
  }, { businessDate: '2026-08-01' });
});

test('zero-loss migration upgrades legacy companies DB (company_id NOT NULL) to primary_guest_id without losing a single halala', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rayhana-legacy-mig-'));
  const dbPath = path.join(tmpDir, 'legacy.sqlite');
  const db = require('../db');
  const conn = require('../db/connection');

  try {
    // 1. Initialize a clean DB, then downgrade `reservation_groups` to the exact legacy v2.1.0 schema (company_id NOT NULL, no primary_guest_id)
    await db.init(dbPath);
    const rooms = db.getAllRooms().slice(0, 2);
    conn.db.run('PRAGMA foreign_keys = OFF;');
    conn.db.run('DROP TABLE reservation_groups;');
    conn.db.run(`
      CREATE TABLE reservation_groups (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        group_code TEXT UNIQUE NOT NULL,
        company_id INTEGER NOT NULL,
        booking_type TEXT NOT NULL DEFAULT 'عادي',
        check_in_date TEXT NOT NULL,
        check_out_date TEXT,
        group_discount_amount REAL NOT NULL DEFAULT 0,
        group_discount_reason TEXT,
        status TEXT NOT NULL DEFAULT 'مؤكد',
        notes TEXT,
        created_business_date TEXT,
        user_id INTEGER,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY(company_id) REFERENCES companies(id),
        FOREIGN KEY(user_id) REFERENCES users(id)
      );
    `);
    conn.db.run("INSERT INTO companies (id, name, phone, address) VALUES (7, 'شركة قديمة للترحيل', '0557770001', 'الخبر');");
    conn.db.run("INSERT INTO guests (id, name, phone, id_number, nationality) VALUES (50, 'مقيم قديم', '0557770002', '1055667788', 'سعودي');");
    conn.db.run(`
      INSERT INTO reservation_groups (id, group_code, company_id, booking_type, check_in_date, check_out_date, status, created_business_date, user_id)
      VALUES (10, 'GRP-2026-0099', 7, 'عادي', '2026-08-01', '2026-08-03', 'مؤكد', '2026-08-01', 1);
    `);
    conn.db.run(`
      INSERT INTO reservations (id, guest_id, room_id, group_id, company_id, check_in_date, check_out_date, total_price, paid_amount, payment_method, payment_status, status, booking_type, custom_nightly_price, created_business_date)
      VALUES
        (101, 50, ${rooms[0].id}, 10, 7, '2026-08-01', '2026-08-03', 400, 400, 'نقداً', 'مدفوع بالكامل', 'مؤكد', 'عادي', 200, '2026-08-01'),
        (102, 50, ${rooms[1].id}, 10, 7, '2026-08-01', '2026-08-03', 400, 200, 'نقداً', 'مدفوع جزئياً', 'مؤكد', 'عادي', 200, '2026-08-01');
    `);
    conn.db.run(`
      INSERT INTO group_payments (id, master_receipt_number, group_id, amount, payment_method, payment_type, business_date, user_id, notes)
      VALUES (20, 'GREC-2026-0010-01', 10, 600, 'نقداً', 'advance_payment', '2026-08-01', 1, 'دفعة قديمة');
    `);
    conn.db.run(`
      INSERT INTO payments (receipt_number, reservation_id, group_payment_id, amount, payment_method, payment_type, business_date, user_id, notes)
      VALUES
        ('REC-101-1', 101, 20, 400, 'نقداً', 'advance_payment', '2026-08-01', 1, 'دفعة قديمة'),
        ('REC-102-1', 102, 20, 200, 'نقداً', 'advance_payment', '2026-08-01', 1, 'دفعة قديمة');
    `);
    conn.db.run("UPDATE hotel_business_state SET current_business_date = '2026-08-01' WHERE id = 1;");
    conn.db.run('PRAGMA foreign_keys = ON;');
    conn.saveToFile();
    db.close();

    // 2. Re-open with new code -> automatic zero-loss migration runs!
    await db.init(dbPath);
    const rgCols = conn.queryAll('PRAGMA table_info("reservation_groups")');
    assert.ok(rgCols.some((c) => c.name === 'primary_guest_id'), 'primary_guest_id column must exist after migration');
    assert.equal(rgCols.find((c) => c.name === 'company_id').notnull, 0, 'company_id must be nullable after migration');

    const migrated = db.getReservationGroupById(10);
    assert.ok(migrated);
    assert.ok(migrated.group.primary_guest_id > 0, 'Legacy corporate group must be backfilled with a valid primary_guest_id');
    assert.equal(migrated.primaryGuest.name, 'شركة قديمة للترحيل');
    assert.equal(migrated.financials.grandTotal, 800);
    assert.equal(migrated.financials.totalPaid, 600);
    assert.equal(migrated.financials.remainingBalance, 200);

    // 3. Account statement on the auto-migrated guest reflects the legacy group accurately!
    const stmt = db.getGuestAccountStatement(migrated.group.primary_guest_id);
    assert.equal(stmt.summary.closingBalance, 200);

    // 4. Creating a brand-new guest-owned multi-room group on the migrated DB succeeds with company_id = NULL
    const extraRoom = db.getAllRooms().find((r) => r.id !== rooms[0].id && r.id !== rooms[1].id);
    const freshGrp = db.createGroupReservation({
      primaryGuest: { name: 'عميل جديد بعد الترحيل', phone: '0551110009' },
      bookingType: 'عادي',
      checkInDate: db.getCurrentBusinessDate(),
      checkOutDate: addDays(db.getCurrentBusinessDate(), 1),
      rooms: [{ roomId: extraRoom.id, customNightlyPrice: 200 }],
      paidAmount: 200,
      userId: 1
    });
    assert.equal(freshGrp.success, true);

    assertDatabaseIntegrity(conn, 'legacy-companies-zero-loss-migration');
  } finally {
    try { db.close(); } catch (_) {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
