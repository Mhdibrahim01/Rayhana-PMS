/**
 * نظام أحمد لإدارة الفنادق (Ahmed Hotel ERP)
 * Reports, Analytics, Daily Shifts & Checkouts Module
 */

const { db, queryOne, queryAll, roundMoney, getLocalDateString, getCurrentBusinessDate } = require('./connection');

/**
 * Queries reservations where check_out_date strictly equals today's date.
 * Strictly joins Guests and Rooms tables.
 */
function getTodayCheckouts(targetDate) {
  const today = targetDate || getCurrentBusinessDate();
  const sql = `
    SELECT 
      r.id,
      r.guest_id,
      r.room_id,
      r.check_in_date,
      r.check_out_date,
      r.total_price,
      r.paid_amount,
      COALESCE((SELECT SUM(amount) FROM payments WHERE reservation_id = r.id), r.paid_amount) AS ledger_paid_amount,
      r.payment_status,
      r.booking_type,
      r.status,
      r.checked_out_at,
      r.created_at,
      r.custom_nightly_price,
      r.discount_amount,
      strftime('%H:%M', r.created_at, 'localtime') AS booking_time,
      strftime('%H:%M', r.checked_out_at, 'localtime') AS checkout_time,
      g.name AS guest_name,
      g.phone AS guest_phone,
      g.id_number AS guest_id_number,
      rm.room_number,
      rm.type AS room_type,
      rm.status AS room_status,
      rm.price_per_night,
      r.group_id,
      rg.group_code,
      rg.primary_guest_id AS group_primary_guest_id,
      COALESCE(pg.name, c.name, g.name) AS group_owner_name
    FROM reservations r
    JOIN guests g ON r.guest_id = g.id
    JOIN rooms rm ON r.room_id = rm.id
    LEFT JOIN reservation_groups rg ON r.group_id = rg.id
    LEFT JOIN guests pg ON rg.primary_guest_id = pg.id
    LEFT JOIN companies c ON COALESCE(r.company_id, rg.company_id) = c.id
    WHERE (DATE(r.check_out_date) = DATE(?) AND r.status != 'ملغي')
       OR (r.status = 'مؤكد' AND DATE(r.check_out_date) < DATE(?))
    ORDER BY rm.room_number ASC
  `;
  return queryAll(sql, [today, today]);
}

/**
 * Analytics Data: Monthly Revenue (Expected vs Collected)
 * Returns month-by-month financial summary:
 * - expected: SUM(total_price) for reservations created in each hotel business month
 * - collected: SUM(payments.amount) grouped by the payment's hotel business month
 */
function getMonthlyRevenue() {
  const sql = `
    WITH expected_monthly AS (
      SELECT 
        strftime('%Y-%m', created_business_date) AS month,
        SUM(total_price) AS expected
      FROM reservations
      WHERE status != 'ملغي'
        AND created_at IS NOT NULL
        AND created_at != ''
      GROUP BY month
    ),
    collected_monthly AS (
      SELECT 
        strftime('%Y-%m', p.business_date) AS month,
        SUM(p.amount) AS collected
      FROM payments p
      WHERE p.business_date IS NOT NULL
        AND p.business_date != ''
        AND p.payment_method NOT IN ('من التأمين', 'تسوية داخلية')
      GROUP BY month
    ),
    all_months AS (
      SELECT month FROM expected_monthly WHERE month IS NOT NULL
      UNION
      SELECT month FROM collected_monthly WHERE month IS NOT NULL
    )
    SELECT 
      m.month,
      COALESCE(e.expected, 0) AS expected,
      COALESCE(c.collected, 0) AS collected
    FROM all_months m
    LEFT JOIN expected_monthly e ON m.month = e.month
    LEFT JOIN collected_monthly c ON m.month = c.month
    ORDER BY m.month ASC
  `;
  const rows = queryAll(sql);
  return rows.map(r => ({
    month: r.month,
    expected: roundMoney(r.expected || 0),
    collected: roundMoney(r.collected || 0)
  }));
}

/**
 * Dashboard KPIs & Summary
 */
function getDashboardStats() {
  // Removed autoUpdateRoomStatuses() — this function is read-only.
  // Room status updates are triggered explicitly by the scheduler or
  // by operations that change reservation state, not by a stats query.
  const totalRooms = queryOne("SELECT COUNT(*) AS c FROM rooms")?.c || 0;
  const availableRooms = queryOne("SELECT COUNT(*) AS c FROM rooms WHERE status = 'متاحة'")?.c || 0;
  const occupiedRooms = queryOne("SELECT COUNT(*) AS c FROM rooms WHERE status = 'مشغولة'")?.c || 0;
  const reservedRooms = queryOne("SELECT COUNT(*) AS c FROM rooms WHERE status = 'محجوزة'")?.c || 0;
  const cleaningRooms = queryOne("SELECT COUNT(*) AS c FROM rooms WHERE status = 'تنظيف'")?.c || 0;

  const totalReservations = queryOne("SELECT COUNT(*) AS c FROM reservations")?.c || 0;
  const activeReservations = queryOne("SELECT COUNT(*) AS c FROM reservations WHERE status = 'مؤكد'")?.c || 0;
  const totalRevenue = roundMoney(queryOne("SELECT SUM(total_price) AS sum FROM reservations WHERE status != 'ملغي'")?.sum || 0);
  const collectedRevenue = roundMoney(queryOne("SELECT SUM(amount) AS sum FROM payments WHERE payment_method NOT IN ('من التأمين', 'تسوية داخلية')")?.sum || 0);
  const totalGuests = queryOne("SELECT COUNT(*) AS c FROM guests")?.c || 0;

  return {
    totalRooms,
    availableRooms,
    occupiedRooms,
    reservedRooms,
    cleaningRooms,
    totalReservations,
    activeReservations,
    totalRevenue,
    collectedRevenue,
    totalGuests
  };
}

/** Minimal current-business-day revenue summary for the overview KPI. */
function getCurrentShiftRevenueSummary() {
  const date = getCurrentBusinessDate();
  const row = queryOne(`
    SELECT
      COALESCE(SUM(amount), 0) AS totalRevenue,
      COALESCE(SUM(CASE
        WHEN payment_method NOT IN ('بطاقة / مدى', 'شبكة / مدى', 'شبكة', 'تحويل بنكي') THEN amount
        ELSE 0
      END), 0) AS cashTotal,
      COALESCE(SUM(CASE WHEN payment_method IN ('بطاقة / مدى', 'شبكة / مدى', 'شبكة') THEN amount ELSE 0 END), 0) AS cardTotal,
      COALESCE(SUM(CASE WHEN payment_method = 'تحويل بنكي' THEN amount ELSE 0 END), 0) AS transferTotal
    FROM payments
    WHERE business_date = ? AND payment_method NOT IN ('من التأمين', 'تسوية داخلية')
  `, [date]);

  return {
    date,
    totalRevenue: roundMoney(row?.totalRevenue || 0),
    cashTotal: roundMoney(row?.cashTotal || 0),
    cardTotal: roundMoney(row?.cardTotal || 0),
    transferTotal: roundMoney(row?.transferTotal || 0)
  };
}

/**
 * Shift Audit & Night Closing Report Data Provider
 * Supports date ranges (startDate, endDate) with day-by-day trend breakdown.
 * If endDate is omitted or same as startDate, behaves as exact single-day report.
 * Uses each ledger row's persisted hotel business_date for daily collections while
 * retaining the real transaction timestamp for the audit detail rows.
 */
function getShiftAuditReport(startDate, endDate) {
  const today = getCurrentBusinessDate();
  const start = (startDate && typeof startDate === 'string' && startDate.trim() !== '') ? startDate.trim() : today;
  const end = (endDate && typeof endDate === 'string' && endDate.trim() !== '') ? endDate.trim() : start;

  const dateFrom = start <= end ? start : end;
  const dateTo = start <= end ? end : start;
  const isRange = dateFrom !== dateTo;

  // 1. Query actual ledger payments collected in date range
  const paymentsInRange = queryAll(`
    SELECT 
      p.id,
      p.receipt_number,
      p.reservation_id,
      p.amount,
      p.payment_method,
      p.payment_type,
      p.payment_date,
      p.created_at,
      p.business_date,
      p.notes,
      p.group_payment_id,
      gp.master_receipt_number,
      gp.notes AS master_notes,
      r.id AS res_id,
      r.status AS res_status,
      r.group_id,
      rg.group_code,
      COALESCE(pg.name, c.name, g.name) AS group_owner_name,
      g.name AS guest_name,
      rm.room_number,
      rm.type AS room_type,
      u.username AS staff_username
    FROM payments p
    JOIN reservations r ON p.reservation_id = r.id
    JOIN guests g ON r.guest_id = g.id
    JOIN rooms rm ON r.room_id = rm.id
    LEFT JOIN group_payments gp ON p.group_payment_id = gp.id
    LEFT JOIN reservation_groups rg ON r.group_id = rg.id
    LEFT JOIN guests pg ON rg.primary_guest_id = pg.id
    LEFT JOIN companies c ON COALESCE(r.company_id, rg.company_id) = c.id
    LEFT JOIN users u ON p.user_id = u.id
    WHERE p.business_date BETWEEN ? AND ?
      AND p.payment_method NOT IN ('من التأمين', 'تسوية داخلية')
    ORDER BY p.id DESC
  `, [dateFrom, dateTo]);

  let totalRevenue = 0;
  let cashTotal = 0;
  let cashCollected = 0;
  let cashRefunded = 0;
  let lateCheckoutFeesCollected = 0;
  let cardTotal = 0;
  let transferTotal = 0;
  let otherTotal = 0;

  for (const p of paymentsInRange) {
    const amt = roundMoney(p.amount || 0);
    totalRevenue += amt;

    const method = String(p.payment_method || '').trim();
    if (method === 'نقداً' || /نقد/i.test(method)) {
      cashTotal += amt;
      if (amt > 0) cashCollected += amt;
      else if (amt < 0) cashRefunded += Math.abs(amt);
    } else if (method === 'بطاقة / مدى' || method === 'شبكة / مدى' || method === 'شبكة' || /مدى|بطاق|شبك|card|visa|master/i.test(method)) {
      cardTotal += amt;
    } else if (method === 'تحويل بنكي' || /تحويل|بنك|transfer/i.test(method)) {
      transferTotal += amt;
    } else {
      otherTotal += amt;
    }
  }

  totalRevenue = roundMoney(totalRevenue);
  cashTotal = roundMoney(cashTotal);
  cashCollected = roundMoney(cashCollected);
  cashRefunded = roundMoney(cashRefunded);
  lateCheckoutFeesCollected = roundMoney(paymentsInRange
    .filter(p => p.payment_type === 'late_checkout_fee' && Number(p.amount) > 0)
    .reduce((total, p) => total + Number(p.amount || 0), 0));
  cardTotal = roundMoney(cardTotal);
  transferTotal = roundMoney(transferTotal);
  otherTotal = roundMoney(otherTotal);

  // 2. Reservations active, created, checked-in, or checked-out in date range
  // Operational movements in range: Created, Check-in, Check-out, Payment transaction, or Deposit movement.
  // Inactive stay-overs from prior days with no activity within this range are excluded.
  const reservationsInRange = queryAll(`
    SELECT r.*,
      COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.reservation_id = r.id), r.paid_amount) AS ledger_paid_amount,
      g.name AS guest_name, rm.room_number, rm.type AS room_type,
      rg.group_code, rg.status AS group_status, rg.check_in_date AS group_check_in_date,
      rg.check_out_date AS group_check_out_date, rg.booking_type AS group_booking_type,
      COALESCE(pg.name, c.name, g.name) AS group_owner_name,
      COALESCE((SELECT SUM(CASE WHEN dm.movement_type IN ('collected', 'reconciled') THEN dm.amount ELSE -dm.amount END) FROM deposit_movements dm WHERE dm.reservation_id = r.id), 0) AS deposit_ledger_balance,
      CASE WHEN NOT EXISTS (SELECT 1 FROM deposit_movements dm WHERE dm.reservation_id = r.id) AND r.deposit_amount > 0 THEN 1 ELSE 0 END AS deposit_legacy_unreconciled
    FROM reservations r
    JOIN guests g ON r.guest_id = g.id
    JOIN rooms rm ON r.room_id = rm.id
    LEFT JOIN reservation_groups rg ON r.group_id = rg.id
    LEFT JOIN guests pg ON rg.primary_guest_id = pg.id
    LEFT JOIN companies c ON COALESCE(r.company_id, rg.company_id) = c.id
    WHERE (
       (r.created_business_date BETWEEN ? AND ?)
       OR (r.check_in_date BETWEEN ? AND ? AND r.status != 'ملغي')
       OR (r.check_out_date != 'مفتوح' AND r.check_out_date BETWEEN ? AND ? AND r.status = 'مكتمل')
       OR EXISTS (SELECT 1 FROM payments p WHERE p.reservation_id = r.id AND p.business_date BETWEEN ? AND ?)
       OR EXISTS (SELECT 1 FROM deposit_movements dm WHERE dm.reservation_id = r.id AND dm.business_date BETWEEN ? AND ?)
       OR EXISTS (SELECT 1 FROM reservation_events ev WHERE ev.entity_type = 'reservation' AND ev.entity_id = r.id AND ev.business_date BETWEEN ? AND ?)
       OR EXISTS (SELECT 1 FROM reservation_transfers rt WHERE rt.reservation_id = r.id AND rt.transfer_business_date BETWEEN ? AND ?)
    )
    ORDER BY r.id DESC
  `, [dateFrom, dateTo, dateFrom, dateTo, dateFrom, dateTo, dateFrom, dateTo, dateFrom, dateTo, dateFrom, dateTo, dateFrom, dateTo]);

  let expectedTotal = 0;
  let outstandingTotal = 0;
  for (const r of reservationsInRange) {
    if (r.status === 'ملغي') continue;
    const price = roundMoney(r.total_price || 0);
    const paid = roundMoney(r.ledger_paid_amount ?? r.paid_amount ?? 0);
    expectedTotal += price;
    outstandingTotal += Math.max(0, roundMoney(price - paid));
  }
  expectedTotal = roundMoney(expectedTotal);
  outstandingTotal = roundMoney(outstandingTotal);

  const depositMovements = queryAll(`
    SELECT dm.id, dm.reservation_id, dm.movement_type, dm.amount, dm.payment_method,
      dm.movement_date, dm.created_at, dm.business_date, dm.reason, g.name AS guest_name, rm.room_number,
      COALESCE(dm.group_id, r.group_id) AS group_id,
      rg.group_code,
      COALESCE(pg.name, c.name, g.name) AS group_owner_name,
      u.username AS staff_username
    FROM deposit_movements dm
    JOIN reservations r ON r.id = dm.reservation_id
    JOIN guests g ON g.id = r.guest_id
    JOIN rooms rm ON rm.id = r.room_id
    LEFT JOIN reservation_groups rg ON COALESCE(dm.group_id, r.group_id) = rg.id
    LEFT JOIN guests pg ON rg.primary_guest_id = pg.id
    LEFT JOIN companies c ON COALESCE(r.company_id, rg.company_id) = c.id
    LEFT JOIN users u ON u.id = dm.user_id
    WHERE dm.business_date BETWEEN ? AND ?
    ORDER BY dm.id DESC
  `, [dateFrom, dateTo]);
  const depositActivity = { collected: 0, refunded: 0, applied: 0, retained: 0 };
  let depositCashCollected = 0;
  let depositCashRefunded = 0;
  let depositCashRetained = 0;
  for (const movement of depositMovements) {
    depositActivity[movement.movement_type] = roundMoney((depositActivity[movement.movement_type] || 0) + Number(movement.amount || 0));
    if (movement.payment_method === 'نقداً') {
      const amount = roundMoney(movement.amount || 0);
      if (movement.movement_type === 'collected') depositCashCollected += amount;
      else if (movement.movement_type === 'refunded') depositCashRefunded += amount;
      else if (movement.movement_type === 'retained') depositCashRetained += amount;
    }
  }
  depositCashCollected = roundMoney(depositCashCollected);
  depositCashRefunded = roundMoney(depositCashRefunded);
  depositCashRetained = roundMoney(depositCashRetained);
  // Net cash held from deposits in the cash drawer (collected minus refunded to guest)
  const netCashDeposit = roundMoney(depositCashCollected - depositCashRefunded);

  // 3. Room Transfers in date range
  const transfersInRange = queryAll(`
    SELECT 
      t.id,
      t.reservation_id,
      t.transfer_business_date,
      t.transfer_timestamp,
      t.segment_start_date,
      t.segment_end_date,
      t.segment_nights,
      t.pinned_rate,
      t.from_rate,
      t.segment_revenue,
      t.transfer_mode,
      t.reason_category,
      t.reason_details,
      r.guest_id,
      r.booking_type,
      r.check_in_date,
      r.check_out_date,
      r.custom_nightly_price,
      r.monthly_rate_snapshot,
      r.total_price,
      g.name AS guest_name,
      from_rm.room_number AS from_room_number,
      from_rm.type AS from_room_type,
      from_rm.monthly_price AS from_room_monthly_price,
      from_rm.price_per_night AS from_room_price_per_night,
      to_rm.room_number AS to_room_number,
      to_rm.type AS to_room_type,
      to_rm.price_per_night AS to_room_price_per_night,
      to_rm.monthly_price AS to_room_monthly_price,
      u.username AS staff_username
    FROM reservation_transfers t
    JOIN reservations r ON t.reservation_id = r.id
    JOIN guests g ON r.guest_id = g.id
    JOIN rooms from_rm ON t.from_room_id = from_rm.id
    JOIN rooms to_rm ON t.to_room_id = to_rm.id
    LEFT JOIN users u ON t.user_id = u.id
    WHERE t.transfer_business_date BETWEEN ? AND ?
    ORDER BY t.id DESC
  `, [dateFrom, dateTo]);

  // 4. Movements (Check-ins & Check-outs in range)
  const checkinsInRange = queryOne(`
    SELECT COUNT(*) AS count 
    FROM reservations 
    WHERE check_in_date BETWEEN ? AND ? 
      AND status != 'ملغي'
  `, [dateFrom, dateTo])?.count || 0;

  const checkoutsInRange = queryOne(`
    SELECT COUNT(*) AS count 
    FROM reservations 
    WHERE check_out_date != 'مفتوح' 
      AND check_out_date BETWEEN ? AND ?
      AND status = 'مكتمل'
  `, [dateFrom, dateTo])?.count || 0;

  // 4. Room status distribution (CURRENT real-time snapshot, not historical)
  const allRooms = queryAll("SELECT status FROM rooms");
  const totalRooms = allRooms.length;
  const occupiedCount = allRooms.filter(r => r.status === 'مشغولة').length;
  const availableCount = allRooms.filter(r => r.status === 'متاحة').length;
  const cleaningCount = allRooms.filter(r => r.status === 'تنظيف').length;
  const maintenanceCount = allRooms.filter(r => r.status === 'صيانة').length;
  const occupancyRate = totalRooms > 0 ? Math.round((occupiedCount / totalRooms) * 100) : 0;

  // 5. Day-by-Day Breakdown Array (mini trend for range)
  const revByDate = {};
  for (const p of paymentsInRange) {
    const pDate = p.business_date || '';
    if (pDate) {
      revByDate[pDate] = roundMoney((revByDate[pDate] || 0) + Number(p.amount || 0));
    }
  }

  const checkinsByDayRows = queryAll(`
    SELECT check_in_date AS d, COUNT(*) AS count
    FROM reservations
    WHERE check_in_date BETWEEN ? AND ?
      AND status != 'ملغي'
    GROUP BY check_in_date
  `, [dateFrom, dateTo]);
  const checkinsByDay = {};
  for (const r of checkinsByDayRows) {
    checkinsByDay[r.d] = r.count;
  }

  const checkoutsByDayRows = queryAll(`
    SELECT check_out_date AS d, COUNT(*) AS count
    FROM reservations
    WHERE check_out_date != 'مفتوح'
      AND check_out_date BETWEEN ? AND ?
      AND status = 'مكتمل'
    GROUP BY check_out_date
  `, [dateFrom, dateTo]);
  const checkoutsByDay = {};
  for (const r of checkoutsByDayRows) {
    checkoutsByDay[r.d] = r.count;
  }

  const dailyBreakdown = [];
  const startD = new Date(dateFrom + 'T00:00:00');
  const endD = new Date(dateTo + 'T00:00:00');
  let cur = new Date(startD);
  while (cur <= endD) {
    const yyyy = cur.getFullYear();
    const mm = String(cur.getMonth() + 1).padStart(2, '0');
    const dd = String(cur.getDate()).padStart(2, '0');
    const dStr = `${yyyy}-${mm}-${dd}`;

    dailyBreakdown.push({
      date: dStr,
      check_ins_count: checkinsByDay[dStr] || 0,
      check_outs_count: checkoutsByDay[dStr] || 0,
      revenue: roundMoney(revByDate[dStr] || 0)
    });

    cur.setDate(cur.getDate() + 1);
  }

  const sortRoomNumbersNaturally = (arr) => Array.from(new Set(arr.filter(Boolean).map(String))).sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
  );

  // Consolidate multi-room group payments sharing the same master group_payment_id into ONE receipt under the primary customer name
  const consolidatedPayments = [];
  const paymentGroupMap = new Map();
  for (const p of paymentsInRange) {
    if (p.group_payment_id && p.group_id) {
      const key = `gp_${p.group_payment_id}`;
      let entry = paymentGroupMap.get(key);
      if (!entry) {
        const ownerName = p.group_owner_name || p.guest_name;
        entry = {
          ...p,
          is_multi_room_group: true,
          receipt_number: p.master_receipt_number || p.receipt_number,
          guest_name: ownerName,
          group_owner_name: ownerName,
          amount: 0,
          notes: p.master_notes || p.notes || '',
          _rooms: [],
          _guests: [],
          reservation_ids: []
        };
        paymentGroupMap.set(key, entry);
        consolidatedPayments.push(entry);
      }
      entry.amount = roundMoney(entry.amount + Number(p.amount || 0));
      if (p.room_number) entry._rooms.push(String(p.room_number));
      if (p.guest_name) entry._guests.push(String(p.guest_name));
      if (p.reservation_id && !entry.reservation_ids.includes(p.reservation_id)) {
        entry.reservation_ids.push(p.reservation_id);
      }
    } else {
      consolidatedPayments.push(p);
    }
  }
  for (const entry of paymentGroupMap.values()) {
    const rooms = sortRoomNumbersNaturally(entry._rooms);
    const guests = Array.from(new Set(entry._guests.filter(Boolean)));
    entry.room_number = rooms.join('، ');
    entry.rooms_count = rooms.length;
    entry.guest_names = guests;
    delete entry._rooms;
    delete entry._guests;
  }

  // Consolidate multi-room group reservations sharing the same group_id into ONE consolidated booking row
  const consolidatedTransactions = [];
  const txGroupMap = new Map();
  for (const r of reservationsInRange) {
    if (r.group_id) {
      const key = `grp_${r.group_id}`;
      let entry = txGroupMap.get(key);
      if (!entry) {
        const ownerName = r.group_owner_name || r.guest_name;
        entry = {
          ...r,
          id: r.group_id,
          is_multi_room_group: true,
          guest_name: ownerName,
          group_owner_name: ownerName,
          booking_type: r.group_booking_type || r.booking_type,
          status: r.group_status || r.status,
          check_in_date: r.group_check_in_date || r.check_in_date,
          check_out_date: r.group_check_out_date || r.check_out_date,
          total_price: 0,
          paid_amount: 0,
          ledger_paid_amount: 0,
          deposit_ledger_balance: 0,
          _rooms: [],
          _guests: [],
          _methods: [],
          reservation_ids: []
        };
        txGroupMap.set(key, entry);
        consolidatedTransactions.push(entry);
      }
      if (r.status !== 'ملغي') {
        entry.total_price = roundMoney(entry.total_price + Number(r.total_price || 0));
      }
      const rPaid = roundMoney(r.ledger_paid_amount ?? r.paid_amount ?? 0);
      entry.paid_amount = roundMoney(entry.paid_amount + rPaid);
      entry.ledger_paid_amount = entry.paid_amount;
      entry.deposit_ledger_balance = roundMoney(entry.deposit_ledger_balance + Number(r.deposit_ledger_balance || 0));
      if (r.room_number) entry._rooms.push(String(r.room_number));
      if (r.guest_name) entry._guests.push(String(r.guest_name));
      if (r.payment_method) entry._methods.push(String(r.payment_method));
      if (r.id && !entry.reservation_ids.includes(r.id)) {
        entry.reservation_ids.push(r.id);
      }
      if (r.check_in_date && (!entry.check_in_date || r.check_in_date < entry.check_in_date)) {
        entry.check_in_date = r.check_in_date;
      }
      if (r.check_out_date && r.check_out_date !== 'مفتوح' && (!entry.check_out_date || r.check_out_date > entry.check_out_date)) {
        entry.check_out_date = r.check_out_date;
      }
    } else {
      consolidatedTransactions.push(r);
    }
  }
  for (const entry of txGroupMap.values()) {
    const rooms = sortRoomNumbersNaturally(entry._rooms);
    const guests = Array.from(new Set(entry._guests.filter(Boolean)));
    const methods = Array.from(new Set(entry._methods.filter(Boolean)));
    entry.room_number = rooms.join('، ');
    entry.rooms_count = rooms.length;
    entry.guest_names = guests;
    if (methods.length > 0) entry.payment_method = methods.join(' / ');
    if (entry.status === 'ملغي') {
      entry.payment_status = 'ملغي';
    } else if (roundMoney(entry.paid_amount - entry.total_price) > 0.005) {
      entry.payment_status = 'رصيد دائن';
    } else if (roundMoney(entry.total_price - entry.paid_amount) <= 0.005 && (entry.total_price > 0 || entry.paid_amount > 0 || entry.status === 'مكتمل')) {
      entry.payment_status = 'مدفوع بالكامل';
    } else if (entry.paid_amount > 0.005) {
      entry.payment_status = 'مدفوع جزئياً';
    } else {
      entry.payment_status = 'غير مدفوع';
    }
    delete entry._rooms;
    delete entry._guests;
    delete entry._methods;
  }

  // Consolidate multi-room group deposit movements from the same batch into ONE row
  const consolidatedDeposits = [];
  const depGroupMap = new Map();
  for (const d of depositMovements) {
    if (d.group_id) {
      const key = `dep_${d.group_id}|${d.movement_type}|${d.payment_method || ''}|${d.business_date || ''}|${d.reason || ''}`;
      let entry = depGroupMap.get(key);
      if (!entry) {
        const ownerName = d.group_owner_name || d.guest_name;
        entry = {
          ...d,
          is_multi_room_group: true,
          guest_name: ownerName,
          group_owner_name: ownerName,
          amount: 0,
          _rooms: [],
          _guests: [],
          reservation_ids: []
        };
        depGroupMap.set(key, entry);
        consolidatedDeposits.push(entry);
      }
      entry.amount = roundMoney(entry.amount + Number(d.amount || 0));
      if (d.room_number) entry._rooms.push(String(d.room_number));
      if (d.guest_name) entry._guests.push(String(d.guest_name));
      if (d.reservation_id && !entry.reservation_ids.includes(d.reservation_id)) {
        entry.reservation_ids.push(d.reservation_id);
      }
    } else {
      consolidatedDeposits.push(d);
    }
  }
  for (const entry of depGroupMap.values()) {
    const rooms = sortRoomNumbersNaturally(entry._rooms);
    const guests = Array.from(new Set(entry._guests.filter(Boolean)));
    entry.room_number = rooms.join('، ');
    entry.rooms_count = rooms.length;
    entry.guest_names = guests;
    delete entry._rooms;
    delete entry._guests;
  }

  return {
    date: isRange ? `${dateFrom} إلى ${dateTo}` : dateFrom,
    startDate: dateFrom,
    endDate: dateTo,
    isRange,
    financials: {
      totalRevenue,
      cashTotal,
      cashCollected,
      cashRefunded,
      lateCheckoutFeesCollected,
      cardTotal,
      transferTotal,
      otherTotal,
      depositTotal: roundMoney(depositActivity.collected - depositActivity.refunded),
      depositActivity,
      depositCashCollected,
      depositCashRefunded,
      depositCashRetained,
      netCashDeposit,
      expectedCashInDrawer: roundMoney(cashTotal + netCashDeposit),
      expectedTotal,
      outstandingTotal
    },
    expectedTotal,
    outstandingTotal,
    movements: {
      checkinsToday: checkinsInRange,
      checkoutsToday: checkoutsInRange,
      totalCheckins: checkinsInRange,
      totalCheckouts: checkoutsInRange,
      totalReservationsToday: consolidatedTransactions.length,
      totalPaymentsCount: consolidatedPayments.length,
      totalTransfersToday: transfersInRange.length,
      totalTransfers: transfersInRange.length
    },
    rooms: {
      totalRooms,
      occupiedCount,
      availableCount,
      cleaningCount,
      maintenanceCount,
      occupancyRate
    },
    dailyBreakdown,
    payments: consolidatedPayments,
    depositMovements: consolidatedDeposits,
    transfers: transfersInRange,
    transactions: consolidatedTransactions
  };
}

module.exports = {
  getTodayCheckouts,
  getMonthlyRevenue,
  getDashboardStats,
  getCurrentShiftRevenueSummary,
  getShiftAuditReport
};
